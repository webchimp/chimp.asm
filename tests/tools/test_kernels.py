import os
import struct
import subprocess

import numpy as np
import pytest
from gguf import GGMLQuantizationType as QT
from gguf.quants import dequantize

from conftest import REPO
from kquants_ref import (dequant_q8_k, quantize_q8_k_ref, random_q4_k_rows,
                         random_q6_k_rows, row_bytes)

BIN = os.path.join(REPO, "build", "test_kernels")
OP_QUANT, OP_DQ4, OP_MATMUL, OP_GEMV = 1, 2, 3, 4


@pytest.fixture(scope="session", autouse=True)
def build():
    subprocess.run(["make", "-s", "test-kernels"], cwd=REPO, check=True)


def run_op(op, qtype, k, nrows, payload):
    p = subprocess.run([BIN], input=struct.pack("<4I", op, int(qtype), k, nrows) + payload,
                       capture_output=True, check=True)
    return p.stdout


def ref_matmul(w_bytes, qtype, k, nrows, x):
    W = dequantize(np.frombuffer(w_bytes, np.uint8).reshape(nrows, -1), qtype).astype(np.float64)
    xq = dequant_q8_k(quantize_q8_k_ref(x), k)
    return W @ xq, np.abs(W) @ np.abs(xq)


def assert_close(out, ref, scale, tol=1e-5):
    err = np.abs(out.astype(np.float64) - ref)
    assert np.all(err <= tol * scale + 1e-30), f"max rel err {np.max(err / (scale + 1e-30)):.3e}"


@pytest.mark.parametrize("k", [256, 768, 2048, 4096])
def test_quantize_q8_k(k):
    rng = np.random.default_rng(k)
    x = (rng.normal(0, 1, size=k) * rng.uniform(0.01, 50)).astype(np.float32)
    x[0:256] = 0.0 if k >= 512 else x[0:256]                 # all-zero block
    if k >= 768:
        x[300] = -abs(x[256:512]).max() * 3                  # negative max-abs in block 1
    out = run_op(OP_QUANT, 0, k, 1, x.tobytes())
    assert out == quantize_q8_k_ref(x)


@pytest.mark.parametrize("k", [256, 2048])
def test_dequant_row_q4_k(k):
    rng = np.random.default_rng(100 + k)
    row = random_q4_k_rows(rng, 1, k)
    out = np.frombuffer(run_op(OP_DQ4, QT.Q4_K, k, 1, row), dtype=np.float32)
    ref = dequantize(np.frombuffer(row, np.uint8).reshape(1, -1), QT.Q4_K).reshape(k)
    assert np.max(np.abs(out - ref)) <= 1e-6 * np.max(np.abs(ref))
