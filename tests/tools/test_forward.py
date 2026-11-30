"""Forward pass of build/asm-moe on the synthetic model (validation level 2) and the -p CLI."""
import os
import shutil
import struct
import subprocess

import numpy as np
import pytest

from conftest import REPO
import moe_dump
import ref_numpy as R
import synth
from asmbin_tokenizer import token_byte_table
from export_gguf import export

BIN = os.path.join(REPO, "build", "asm-moe")
PROMPT = "hello hell"                     # tokens 259, 32, 258
PROMPT_TOKENS = [259, 32, 258]


# "square": dim = q_dim = expert_ff = 256. "wide": q_dim 512 > dim, GQA 4, expert_ff 768
# (3 Q8_K blocks) and 3 of 12 experts, so dim / q_dim / expert_ff swaps show up.
FWD_MODELS = {"square": synth.FWD_DIMS, "wide": synth.FWD_DIMS2}


@pytest.fixture(scope="module", params=list(FWD_MODELS))
def fwd(request, tmp_path_factory):
    subprocess.run(["make", "-s", "moe"], cwd=REPO, check=True)
    d = tmp_path_factory.mktemp("fwdeng_" + request.param)
    s = synth.make_forward_model(str(d), dims=FWD_MODELS[request.param])
    path = str(d / "forward.asmbin")
    export(s["gguf"], s["tokenizer"], path, expect="none")
    return s, path, R.Model(s["gguf"]), token_byte_table(s["tokenizer"], synth.VOCAB_SIZE)


def gen(path, prompt=PROMPT, n=6, ctx=64, threads=1, dump=None, extra=("--raw",)):
    """-p run; raw (no chat template) unless `extra` says otherwise."""
    args = [BIN, "-m", path, "-p", prompt, "-n", str(n), "--ctx", str(ctx), "-t", str(threads), *extra]
    if dump:
        args += ["--dump", str(dump)]
    return subprocess.run(args, capture_output=True, timeout=120)


def printed_tokens(d, n):
    """Tokens the engine must print: argmax of every logits record, up to EOS or n."""
    out = []
    for r in d["records"]:
        if r["logits"] is not None:
            t = int(np.argmax(r["logits"]))
            if t in (262, 260) or len(out) == n:
                break
            out.append(t)
    return out


@pytest.fixture(scope="module")
def run6(fwd, tmp_path_factory):
    s, path, m, table = fwd
    dump = tmp_path_factory.mktemp("dump") / "run6.dump"
    p = gen(path, n=6, dump=dump)
    assert p.returncode == 0, p.stderr.decode()
    return p, moe_dump.read(str(dump)), dump.read_bytes()   # -t 1


def test_dump_layout(fwd, run6):
    s, path, m, table = fwd
    p, d, _ = run6
    dims = s["dims"]
    assert (d["dim"], d["n_layers"], d["n_used"], d["vocab"], d["n_experts"]) == \
        (dims["dim"], dims["n_layers"], dims["n_experts_used"], synth.VOCAB_SIZE, dims["n_experts"])
    recs = d["records"]
    assert [r["token"] for r in recs[:3]] == PROMPT_TOKENS
    assert [r["pos"] for r in recs] == list(range(len(recs)))
    assert [r["logits"] is not None for r in recs[:3]] == [False, False, True]
    assert all(r["logits"] is not None for r in recs[3:])
    for t in range(3, len(recs)):          # each generated token is the previous argmax
        assert recs[t]["token"] == int(np.argmax(recs[t - 1]["logits"]))


def test_level2_synthetic(fwd, run6):
    s, path, m, table = fwd
    p, d, _ = run6
    tokens = [r["token"] for r in d["records"]]
    ref = R.forward(m, tokens, engine=d)
    fails, warns, stats = R.compare(d, ref, strict=("forced", "free"))
    print(stats, warns)
    assert fails == [], "\n".join(fails[:20])
    assert stats["free"]["max_expert"] == s["dims"]["n_experts"] - 1   # last expert used


def test_stdout_is_greedy_text(fwd, run6):
    s, path, m, table = fwd
    p, d, _ = run6
    toks = printed_tokens(d, 6)
    assert p.stdout == b"".join(table[t] for t in toks) + b"\n"


def patched(src, dst, off, value):
    shutil.copy(src, dst)
    with open(dst, "r+b") as f:
        f.seek(off)
        f.write(struct.pack("<I", value))
    return str(dst)


def test_stops_at_eos(fwd, run6, tmp_path):
    s, path, m, table = fwd
    p, d, _ = run6
    toks = printed_tokens(d, 6)
    assert toks, "el modelo sintético generó EOS de inmediato"
    for off in (56, 60):                   # H3_EOS_1, H3_EOS_2
        q = gen(patched(path, tmp_path / f"eos{off}.asmbin", off, toks[0]), n=6)
        assert q.returncode == 0 and q.stdout == b"\n"
    new = next((i for i in range(1, len(toks)) if toks[i] not in toks[:i]), None)
    assert new is not None, f"el modelo debe permitir probar EOS a media generación: {toks}"
    q = gen(patched(path, tmp_path / "eos_mid.asmbin", 56, toks[new]), n=6)
    assert q.returncode == 0 and q.stdout == b"".join(table[t] for t in toks[:new]) + b"\n"


def test_context_full(fwd, run6):
    s, path, m, table = fwd
    p, d, _ = run6
    toks = printed_tokens(d, 6)
    q = gen(path, n=10, ctx=4)             # 3 prompt tokens + 1 generated fill 4 positions
    assert q.returncode == 0
    assert q.stdout == b"".join(table[t] for t in toks[:2]) + b"\n"
    assert "se llenó el contexto" in q.stderr.decode()


def test_prompt_has_no_default_limit(fwd, tmp_path):
    """-p without -n has no token limit (like --chat and llama-cli -n -1): it stops at EOS or when
    the context is full; with --ctx 400 that is well past the old default of 256 tokens, and the
    output is that of a huge -n."""
    s, path, m, table = fwd
    dump = tmp_path / "nolimit.dump"
    q = subprocess.run([BIN, "-m", path, "-p", PROMPT, "--ctx", "400", "-t", "2", "--raw", "--dump", str(dump)],
                       capture_output=True, timeout=120)
    assert q.returncode == 0, q.stderr.decode()
    assert q.stdout == gen(path, n=9999999, ctx=400, threads=2).stdout
    recs = moe_dump.read(str(dump))["records"]
    if "se llenó el contexto (400 tokens)" in q.stderr.decode():
        assert len(recs) == 400
    else:
        assert int(np.argmax(recs[-1]["logits"])) in (262, 260)
    assert len(recs) - len(PROMPT_TOKENS) > 256 or int(np.argmax(recs[-1]["logits"])) in (262, 260)


def test_prompt_errors(fwd, tmp_path):
    s, path, m, table = fwd
    q = gen(path, ctx=2)
    assert q.returncode == 1 and "no cabe" in q.stderr.decode()
    q = gen(path, prompt="")
    assert q.returncode == 1 and "vacío" in q.stderr.decode()
    q = gen(path, dump=tmp_path / "no" / "existe" / "x.dump")
    assert q.returncode == 3 and "--dump" in q.stderr.decode()


@pytest.mark.parametrize("flag,value", [("-n", "0"), ("--ctx", "0"), ("-t", "0"),
                                        ("-n", "12x"), ("--ctx", "abc"), ("--ctx", "1048577"),
                                        ("-n", "12345678"), ("-t", "00000008"),
                                        ("--ctx", "18446744073709551617")])   # would wrap to 1
def test_bad_numbers(fwd, flag, value):
    """Numeric values: 1..7 digits only (no u64 wrap-around), then each option's range."""
    s, path, m, table = fwd
    q = subprocess.run([BIN, "-m", path, "-p", PROMPT, flag, value], capture_output=True, timeout=60)
    assert q.returncode == 1 and "uso:" in q.stderr.decode()


def test_seven_digits_accepted(fwd):
    s, path, m, table = fwd
    q = gen(path, n=9999999, ctx=8)        # 7 digits are fine; stops when the context is full
    assert q.returncode == 0 and "se llenó el contexto" in q.stderr.decode()


@pytest.mark.parametrize("args", [["--bogus"], ["-p", PROMPT, "--bogus"], ["-p"], ["-p", PROMPT, "-n"]])
def test_bad_args(fwd, args):
    """Unknown option or an option missing its value (at the end of argv) -> usage, exit 1."""
    s, path, m, table = fwd
    q = subprocess.run([BIN, "-m", path, *args], capture_output=True, timeout=60)
    assert q.returncode == 1 and "uso:" in q.stderr.decode()


@pytest.mark.parametrize("threads", [2, 3, 5, 8, 12])
def test_threads_bit_identical(fwd, run6, tmp_path, threads):
    """Spec 10, determinism: same stdout and byte-identical dump for any thread count."""
    s, path, m, table = fwd
    p1, d1, raw1 = run6                   # the -t 1 run of the fixture
    dump = tmp_path / f"t{threads}.dump"
    q = gen(path, n=6, threads=threads, dump=dump)
    assert q.returncode == 0, q.stderr.decode()
    assert q.stdout == p1.stdout
    assert dump.read_bytes() == raw1


def bench(path, dump=None):
    """--bench -n 9 -t 2 -> (process, {key: value} of the single "bench: " line)."""
    args = [BIN, "-m", path, "-p", PROMPT, "-n", "9", "--ctx", "64", "-t", "2", "--bench", "--raw"]
    if dump:
        args += ["--dump", str(dump)]
    q = subprocess.run(args, capture_output=True, timeout=120)
    assert q.returncode == 0, q.stderr.decode()
    line = [l for l in q.stderr.decode().splitlines() if l.startswith("bench: ")]
    assert len(line) == 1, q.stderr.decode()
    kv = dict(f.split("=") for f in line[0][len("bench: "):].split())
    assert kv["prompt"] == "3" and kv["forwards"] == "8"     # -n 9 -> 8 forwards
    assert kv["threads"] == "2"
    # ms is truncated: ms <= elapsed < ms + 1, and tok_s = forwards / elapsed with 2 decimals.
    f, ms, ts = int(kv["forwards"]), int(kv["ms"]), float(kv["tok_s"])
    assert ts > 0 and ts >= f * 1000.0 / (ms + 1) - 0.01, kv
    assert ms == 0 or ts <= f * 1000.0 / ms + 0.01, kv
    return q, kv


def test_bench_line(fwd):
    s, path, m, table = fwd
    bench(path)


def test_bench_ignores_eos(fwd, run6, tmp_path):
    """--bench runs a fixed length: EOS_1 = the first generated token does not stop it."""
    s, path, m, table = fwd
    p, d, _ = run6
    toks = printed_tokens(d, 6)
    eos = patched(path, tmp_path / "eos_bench.asmbin", 56, toks[0])
    dump = tmp_path / "bench.dump"
    q, kv = bench(eos, dump=dump)
    greedy = [int(np.argmax(r["logits"])) for r in moe_dump.read(str(dump))["records"]
              if r["logits"] is not None]
    assert len(greedy) == 9 and greedy[:len(toks)] == toks
    assert q.stdout == b"".join(table[t] for t in greedy) + b"\n"   # 9 tokens, EOS included


import hashlib

# sha256 of the -t 1 dump of run6 (-p "hello hell" --raw -n 6 --ctx 64) for each synthetic model, measured
# at 5f05778, before sub-project 3. The batched prefill must keep every bit (prefill spec, section 2): this
# value never changes in that sub-project. If it does, the equivalence is broken.
GOLDEN_DUMP_SHA256 = {"square": "0737c0b4724103b611b8143e2a3f752c9c34c5241e1f498b450830a223e6d429",
                      "wide": "c249e2775fa852e761e4c78926120bdc1dbd56064fdca2ae90b09f9ac0132810"}


def test_dump_golden(fwd, run6, request):
    name = request.node.callspec.params["fwd"]
    p, d, raw = run6
    got = hashlib.sha256(raw).hexdigest()
    assert GOLDEN_DUMP_SHA256.get(name) == got, f"{name}: {got}"
