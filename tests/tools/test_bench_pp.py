"""--bench-pp, --depth and --profile of build/asm-moe on the synthetic forward model (prefill spec 10.4)."""
import os
import re
import subprocess

import pytest

from conftest import REPO
import moe_dump
import synth
from bench_moe import pp_ids
from export_gguf import export

BIN = os.path.join(REPO, "build", "asm-moe")
LINE = re.compile(r"bench-pp: n=(\d+) depth=(\d+) batch=(\d+) threads=(\d+) ms=(\d+) tok_s=(\d+\.\d\d)$")
PROF = re.compile(r"prof: emb=(\d+\.\d\d) row=(\d+\.\d\d) qkv=(\d+\.\d\d) attn=(\d+\.\d\d) wo=(\d+\.\d\d) "
                  r"router=(\d+\.\d\d) gu=(\d+\.\d\d) down=(\d+\.\d\d) out=(\d+\.\d\d) ms$")


@pytest.fixture(scope="module")
def ppm(tmp_path_factory):
    subprocess.run(["make", "-s", "moe"], cwd=REPO, check=True)
    d = tmp_path_factory.mktemp("pp")
    s = synth.make_forward_model(str(d))
    path = str(d / "pp.asmbin")
    export(s["gguf"], s["tokenizer"], path, expect="none")
    return path


def run(path, *args, timeout=120):
    return subprocess.run([BIN, "-m", path, *args], capture_output=True, timeout=timeout)


def bench_line(p):
    """-> [n, depth, batch, threads, ms, tok_s] of the single bench-pp line."""
    assert p.returncode == 0, p.stderr.decode()
    lines = [l for l in p.stderr.decode().splitlines() if l.startswith("bench-pp: ")]
    assert len(lines) == 1, p.stderr.decode()
    m = LINE.match(lines[0])
    assert m, lines[0]
    return [int(x) for x in m.groups()[:5]] + [float(m.group(6))]


def test_pp_ids_reference():
    ids = pp_ids(266, 1000)
    assert ids[:3] == pp_ids(266, 3) and all(0 <= i < 266 for i in ids)
    assert len(set(ids)) > 200
    assert pp_ids(151936, 4) != pp_ids(266, 4)


def test_bench_pp_line(ppm):
    n, d, b, t, ms, ts = bench_line(run(ppm, "--bench-pp", "40", "-t", "2"))
    assert (n, d, b, t) == (40, 0, 1, 2)
    assert ts > 0 and ts >= n * 1000.0 / (ms + 1) - 0.01
    assert ms == 0 or ts <= n * 1000.0 / ms + 0.01


def test_bench_pp_dump_has_the_ids(ppm, tmp_path):
    dump = tmp_path / "pp.dump"
    n, d, *_ = bench_line(run(ppm, "--bench-pp", "20", "--depth", "5", "-t", "1", "--dump", str(dump)))
    assert (n, d) == (20, 5)
    recs = moe_dump.read(str(dump))["records"]
    assert [r["token"] for r in recs] == pp_ids(synth.VOCAB_SIZE, 25)
    assert [r["pos"] for r in recs] == list(range(25))
    assert [i for i, r in enumerate(recs) if r["logits"] is not None] == [4, 24]


@pytest.mark.parametrize("threads", [2, 3, 8])
def test_bench_pp_dump_same_for_any_thread_count(ppm, tmp_path, threads):
    a, b = tmp_path / "a.dump", tmp_path / "b.dump"
    bench_line(run(ppm, "--bench-pp", "30", "--depth", "3", "-t", "1", "--dump", str(a)))
    bench_line(run(ppm, "--bench-pp", "30", "--depth", "3", "-t", str(threads), "--dump", str(b)))
    assert a.read_bytes() == b.read_bytes()


def test_profile_line(ppm):
    p = run(ppm, "--bench-pp", "16", "-t", "2", "--profile")
    n, d, b, t, ms, ts = bench_line(p)
    lines = [l for l in p.stderr.decode().splitlines() if l.startswith("prof: ")]
    assert len(lines) == 1, p.stderr.decode()
    m = PROF.match(lines[0])
    assert m, lines[0]
    assert sum(float(x) for x in m.groups()) <= ms + 1.2      # only the timed feed is profiled (rounding)
    assert "prof:" not in run(ppm, "--bench-pp", "16", "-t", "2").stderr.decode()


def test_default_context_is_n_plus_depth(ppm):
    bench_line(run(ppm, "--bench-pp", "10", "--depth", "6"))
    p = run(ppm, "--bench-pp", "10", "--depth", "6", "--ctx", "15")
    assert p.returncode == 1 and "no cabe" in p.stderr.decode()


@pytest.mark.parametrize("args,msg", [
    (["--depth", "4"], "--depth y --profile solo se usan con --bench-pp"),
    (["--profile"], "--depth y --profile solo se usan con --bench-pp"),
    (["--bench-pp", "4", "-p", "x"], "--bench-pp solo se combina con"),
    (["--bench-pp", "4", "--chat"], "--bench-pp solo se combina con"),
    (["--bench-pp", "4", "--bench"], "--bench-pp solo se combina con"),
    (["--bench-pp", "4", "--temp", "0.5"], "--bench-pp solo se combina con"),
    (["--bench-pp", "4", "--info"], "--bench-pp solo se combina con"),
    (["--bench-pp", "1048576", "--depth", "1"], "no cabe"),
])
def test_bench_pp_usage_errors(args, msg):
    p = subprocess.run([BIN, "-m", "/no/existe.asmbin", *args], capture_output=True, timeout=60)
    assert p.returncode == 1 and msg in p.stderr.decode(), p.stderr.decode()


def test_bench_pp_zero_is_a_usage_error():
    p = subprocess.run([BIN, "-m", "/no/existe.asmbin", "--bench-pp", "0"], capture_output=True, timeout=60)
    assert p.returncode == 1 and "uso:" in p.stderr.decode()
