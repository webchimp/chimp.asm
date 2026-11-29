"""Determinism on the real model (spec 10): -t 1, 8 and 12 give the same text and a
byte-identical --dump. Heavy (three runs with the pre-carga (madvise POPULATE_READ) of ~18.6 GB):
run it alone."""
import os
import subprocess

from conftest import REPO, heavy, real_path

BIN = os.path.join(REPO, "build", "asm-moe")


def test_real_threads_bit_identical(tmp_path):
    heavy()
    ASMBIN = real_path("ASMBIN")
    outs = {}
    for t in (1, 8, 12):
        dump = tmp_path / f"t{t}.dump"
        p = subprocess.run([BIN, "-m", ASMBIN, "-p", "Hola, ¿cómo estás?", "-n", "6", "--ctx", "32",
                            "-t", str(t), "--raw", "--dump", str(dump)], capture_output=True, timeout=1200)
        assert p.returncode == 0, p.stderr.decode()
        outs[t] = (p.stdout, dump.read_bytes())
    assert outs[1][0] == outs[8][0] == outs[12][0]
    assert outs[1][1] == outs[8][1] == outs[12][1]
