"""Validation level 2 on the real model (spec section 10): 16 forward passes, all 48
layers, engine --dump against tools/ref_numpy.py (weights read from the GGUF).
Heavy: pre-carga (madvise POPULATE_READ) of ~18.6 GB plus a few minutes of NumPy. Run it alone."""
import os
import subprocess

import numpy as np

from conftest import REPO, heavy, real_path
import moe_dump
import ref_numpy as R

BIN = os.path.join(REPO, "build", "asm-moe")
PROMPT = "The capital of France is"
N_FORWARD = 16
EOS = (151645, 151643)


def tokenize(asmbin, text):
    p = subprocess.run([BIN, "-m", asmbin, "--tokenize", text], capture_output=True, text=True, check=True,
                       timeout=120)
    return [int(x) for x in p.stdout.strip()[len("tokens="):].split(",")]


def test_real_level2(tmp_path):
    heavy()
    ASMBIN = real_path("ASMBIN")
    GGUF = real_path("GGUF")
    P = len(tokenize(ASMBIN, PROMPT))
    dump = tmp_path / "real.dump"
    p = subprocess.run([BIN, "-m", ASMBIN, "-p", PROMPT, "-n", str(N_FORWARD - P + 1), "--ctx", "64",
                        "-t", "1", "--raw", "--dump", str(dump)], capture_output=True, timeout=1200)
    assert p.returncode == 0, p.stderr.decode()
    d = moe_dump.read(str(dump))
    assert d["n_layers"] == 48
    recs = d["records"]
    last = recs[-1]["logits"]                               # None only on a prompt token
    assert len(recs) == N_FORWARD or (last is not None and int(np.argmax(last)) in EOS), len(recs)
    ref = R.forward(R.Model(GGUF), [r["token"] for r in recs], engine=d)
    fails, warns, stats = R.compare(d, ref)                 # strict: forced, layer by layer
    print(stats)
    print("\n".join(warns))
    assert fails == [], "\n".join(fails[:20])
    assert stats["forced"]["max_expert"] > 100              # addressing of high experts
    # free-running drifts (Q8_K rounding amplified over 48 layers) but must stay close
    assert stats["free"]["cos_logits"] > 0.9
    assert int(np.argmax(ref["free"]["logits"][P - 1])) == int(np.argmax(recs[P - 1]["logits"]))


def test_real_generates_paris():
    heavy()
    ASMBIN = real_path("ASMBIN")
    p = subprocess.run([BIN, "-m", ASMBIN, "-p", PROMPT, "-n", "8", "--ctx", "64", "-t", "1", "--raw"],
                       capture_output=True, timeout=1200)
    assert p.returncode == 0, p.stderr.decode()
    assert b"Paris" in p.stdout
