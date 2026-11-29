"""-p with the chat template, sampling from the CLI and argument validation of build/asm-moe on
the synthetic forward model (special tokens 260 <|endoftext|>, 261 <|im_start|>, 262 <|im_end|>,
263 <think>, 264 </think>)."""
import os
import shutil
import subprocess

import pytest

from conftest import REPO
import moe_dump
import synth
from asmbin_tokenizer import encode_qwen
from export_gguf import export

BIN = os.path.join(REPO, "build", "asm-moe")
IM_START, IM_END, THINK, THINK_END, EOS = 261, 262, 263, 264, (262, 260)


@pytest.fixture(scope="module")
def chatm(tmp_path_factory):
    subprocess.run(["make", "-s", "moe"], cwd=REPO, check=True)
    d = tmp_path_factory.mktemp("chat")
    s = synth.make_forward_model(str(d))
    path = str(d / "chat.asmbin")
    export(s["gguf"], s["tokenizer"], path, expect="none")
    return s, path


def run(path, *args, stdin=None, timeout=120):
    return subprocess.run([BIN, "-m", path, *args], input=stdin, capture_output=True, timeout=timeout)


def turn_tokens(tok, text, think=True, pending=None):
    """Python version of chat_build (moe/chat.asm) = the GGUF chat template."""
    enc = lambda t: encode_qwen(tok, t)   # noqa: E731
    t = []
    if pending is not None:
        if pending not in EOS:
            t.append(pending)
        t += [IM_END] + enc("\n")
    user = (b"user\n" if isinstance(text, bytes) else "user\n") + text
    t += [IM_START] + enc(user) + [IM_END] + enc("\n") + [IM_START] + enc("assistant\n")
    if not think:
        t += [THINK] + enc("\n\n") + [THINK_END] + enc("\n\n")
    return t


def test_template_tokens(chatm, tmp_path):
    s, path = chatm
    for think, extra in ((True, []), (False, ["--no-think"])):
        dump = tmp_path / f"t{think}.dump"
        p = run(path, "-p", "hello", "-n", "1", "--ctx", "64", "-t", "1", "--dump", str(dump), *extra)
        assert p.returncode == 0, p.stderr.decode()
        toks = [r["token"] for r in moe_dump.read(str(dump))["records"]]
        assert toks == turn_tokens(s["tokenizer"], "hello", think)


def tokenize(path, data: bytes):
    p = subprocess.run([BIN.encode(), b"-m", path.encode(), b"--tokenize", data], capture_output=True,
                       timeout=120)
    assert p.returncode == 0, p.stderr.decode()
    return [int(x) for x in p.stdout.decode().strip()[len("tokens="):].split(",") if x]


@pytest.mark.parametrize("data", [b"a\xffb", b"x\xc0\x80y", b"\xe4\xb8x", b"\xe0\x83\xa9hello", b"\xed\xa0\x80",
                                  b"\xf4\x90\x80\x80", b"\xf0\x9f\x98\x80", b"hel\xfflo", b"\xef\xbf\xbd\xff",
                                  b" \xff\xfe\n\n\xc3"], ids=lambda d: d.hex())
def test_tokenize_invalid_utf8(chatm, data):
    """Every invalid UTF-8 byte reaches the BPE as EF BF BD (U+FFFD), as in llama.cpp; byte tokens
    of the synthetic vocabulary are the byte values."""
    s, path = chatm
    assert tokenize(path, data) == encode_qwen(s["tokenizer"], data)


def test_tokenize_all_invalid_max_length(chatm):
    """65536 invalid bytes = one chunk of 196608 bytes after the replacement: it fits."""
    s, path = chatm
    assert tokenize(path, b"\xff" * 65536) == [0xEF, 0xBF, 0xBD] * 65536


def test_template_needs_special_tokens(chatm, tmp_path):
    s, path = chatm
    buf = bytearray(open(path, "rb").read())
    i = buf.find(b"</think>")
    assert i > 0
    buf[i:i + 8] = b"</thonk>"
    bad = tmp_path / "nothink.asmbin"
    bad.write_bytes(bytes(buf))
    p = run(str(bad), "-p", "hello", "-n", "1")
    assert p.returncode == 1 and "plantilla de chat" in p.stderr.decode()
    assert run(str(bad), "-p", "hello", "-n", "1", "--raw").returncode == 0


def test_sampling_same_seed_any_threads(chatm):
    """Spec 10: same seed -> byte-identical output for any thread count."""
    s, path = chatm
    outs = set()
    for t in (1, 2, 5, 12):
        p = run(path, "-p", "hello", "-n", "24", "--temp", "0.9", "--top-p", "0.95", "--seed", "7",
                "-t", str(t), "--ctx", "64")
        assert p.returncode == 0, p.stderr.decode()
        outs.add(p.stdout)
    assert len(outs) == 1
    other = run(path, "-p", "hello", "-n", "24", "--temp", "0.9", "--seed", "8", "--ctx", "64")
    greedy = run(path, "-p", "hello", "-n", "24", "--ctx", "64", "--temp", "0")
    assert other.stdout not in outs and greedy.stdout not in outs
    a = run(path, "-p", "hello", "-n", "24", "--temp", "0.9", "--ctx", "64")   # seed from the clock
    b = run(path, "-p", "hello", "-n", "24", "--temp", "0.9", "--ctx", "64")
    assert a.returncode == 0 and a.stdout != b.stdout


def seed_of(p):
    lines = [l for l in p.stderr.decode().splitlines() if l.startswith("semilla=")]
    assert len(lines) <= 1, p.stderr.decode()
    return int(lines[0][len("semilla="):]) if lines else None


@pytest.mark.parametrize("extra,temp,top_p", [([], "0.6", "0.95"), (["--no-think"], "0.7", "0.8")])
def test_prompt_uses_the_mode_sampling_defaults(chatm, extra, temp, top_p):
    """-p samples like --chat: 0.6 / 0.95 with thinking, 0.7 / 0.8 with --no-think, unless --temp /
    --top-p are given; the seed in use goes to stderr as semilla=N."""
    s, path = chatm
    outs = []
    for seed in ("3", "7", "11"):
        a = run(path, "-p", "hello", "-n", "24", "--ctx", "64", "--seed", seed, *extra)
        b = run(path, "-p", "hello", "-n", "24", "--ctx", "64", "--seed", seed, "--temp", temp, "--top-p", top_p,
                *extra)
        assert a.returncode == 0 and a.stdout == b.stdout, a.stderr.decode()
        assert seed_of(a) == int(seed) == seed_of(b)
        outs.append(a.stdout)
    greedy = run(path, "-p", "hello", "-n", "24", "--ctx", "64", "--temp", "0", *extra)
    assert seed_of(greedy) is None and any(o != greedy.stdout for o in outs)


def test_clock_seed_is_reported_and_repeatable(chatm):
    s, path = chatm
    a = run(path, "-p", "hello", "-n", "24", "--ctx", "64")
    seed = seed_of(a)
    assert a.returncode == 0 and 1 <= seed <= 9999999
    b = run(path, "-p", "hello", "-n", "24", "--ctx", "64", "--seed", str(seed))
    assert b.stdout == a.stdout and seed_of(b) == seed


def test_raw_prompt_stays_greedy(chatm):
    s, path = chatm
    a = run(path, "-p", "hello", "-n", "24", "--ctx", "64", "--raw")
    b = run(path, "-p", "hello", "-n", "24", "--ctx", "64", "--raw", "--temp", "0")
    assert a.returncode == 0 and a.stdout == b.stdout and seed_of(a) is None
    c = run(path, "-p", "hello", "-n", "24", "--ctx", "64", "--raw", "--temp", "0.9", "--seed", "5")
    assert seed_of(c) == 5


@pytest.mark.parametrize("args,msg", [
    (["-n", "3"], "requieren -p"),
    (["--ctx", "8"], "requieren -p"),
    (["-t", "2"], "requieren -p"),
    (["--dump", "x.dump"], "requieren -p"),
    (["--bench"], "requieren -p"),
    (["--temp", "0.5"], "requieren -p"),
    (["--top-p", "0.5"], "requieren -p"),
    (["--seed", "3"], "requieren -p"),
    (["--raw"], "requieren -p"),
    (["--no-think"], "requieren -p"),
    (["-p", "x", "--raw", "--no-think"], "--no-think no tiene efecto con --raw"),
    (["-p", "x", "--raw", "--top-p", "0.9"], "--temp mayor que 0"),
    (["-p", "x", "--raw", "--seed", "5"], "--temp mayor que 0"),
    (["-p", "x", "--temp", "0", "--top-p", "0.5"], "--temp mayor que 0"),
    (["-p", "x", "--temp", "0", "--seed", "5"], "--temp mayor que 0"),
    (["-p", ""], "el prompt está vacío"),
    (["-p", "a" * 65537], "demasiado largo"),
    (["--tokenize", "a" * 65537], "demasiado largo"),
])
def test_bad_combinations(args, msg):
    """Rejected before the model is even opened (the model path does not exist)."""
    p = subprocess.run([BIN, "-m", "/no/existe.asmbin", *args], capture_output=True, timeout=60)
    assert p.returncode == 1 and msg in p.stderr.decode(), p.stderr.decode()


@pytest.mark.parametrize("args", [["--temp", "abc"], ["--temp", "11"], ["--temp", "1e3"], ["--temp", "-1"],
                                  ["--temp", "0.5x"], ["--top-p", "0"], ["--top-p", "1.5"], ["--temp"],
                                  ["--seed", "0"], ["--seed", "12345678"]])
def test_bad_float_options(args):
    p = subprocess.run([BIN, "-m", "/no/existe.asmbin", "-p", "x", *args], capture_output=True, timeout=60)
    assert p.returncode == 1 and "uso:" in p.stderr.decode()


def test_threads_clamped_to_cpus(chatm):
    s, path = chatm
    ncpu = len(os.sched_getaffinity(0))
    p = run(path, "-p", "hello", "-n", "3", "-t", "64", "--bench", "--raw")
    assert p.returncode == 0, p.stderr.decode()
    err = p.stderr.decode()
    assert f"aviso: -t 64 pasa de los {ncpu} CPUs disponibles; se usan {ncpu} hilos" in err
    assert f"threads={ncpu} " in err
    if shutil.which("taskset") and ncpu >= 2:
        q = subprocess.run(["taskset", "-c", "0,1", BIN, "-m", path, "-p", "hello", "-n", "3", "-t", "4",
                            "--bench", "--raw"], capture_output=True, timeout=60)
        assert "se usan 2 hilos" in q.stderr.decode() and "threads=2 " in q.stderr.decode()
        r = subprocess.run(["taskset", "-c", "0", BIN, "-m", path, "-p", "hello", "-n", "3", "--bench",
                            "--raw"], capture_output=True, timeout=60)   # default -t 8: no notice
        assert "aviso" not in r.stderr.decode() and "threads=1 " in r.stderr.decode()


@pytest.mark.parametrize("t", ["65", "9999999"])
def test_threads_above_max_are_clamped(chatm, t):
    """Spec 9: -t above 64 is not a usage error; it is clamped to min(CPUs, 64) with the notice."""
    s, path = chatm
    ncpu = len(os.sched_getaffinity(0))
    used = min(ncpu, 64)
    p = run(path, "-p", "hello", "-n", "3", "-t", t, "--bench", "--raw")
    assert p.returncode == 0, p.stderr.decode()
    err = p.stderr.decode()
    if ncpu <= 64:
        assert f"aviso: -t {t} pasa de los {ncpu} CPUs disponibles; se usan {used} hilos" in err
    else:
        assert f"aviso: -t {t} pasa del máximo de 64 hilos; se usan 64 hilos" in err
    assert f"threads={used} " in err


def test_max_ctx_accepted(chatm):
    s, path = chatm
    p = run(path, "-p", "hello", "-n", "2", "--ctx", "1048576", "-t", "1", "--raw")
    assert p.returncode == 0, p.stderr.decode()


def test_stdout_write_error(chatm):
    s, path = chatm
    if not os.path.exists("/dev/full"):
        pytest.skip("no hay /dev/full")
    with open("/dev/full", "wb") as full:
        p = subprocess.run([BIN, "-m", path, "-p", "hello", "-n", "3", "--raw"], stdout=full,
                           stderr=subprocess.PIPE, timeout=60)
    assert p.returncode == 3 and "no se pudo escribir en la salida estándar" in p.stderr.decode()
