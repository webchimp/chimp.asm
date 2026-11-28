import os
import struct
import subprocess

import numpy as np
import pytest
from gguf import GGMLQuantizationType as QT
from gguf.quants import dequantize

from conftest import REPO, real_path
from kquants_ref import (dequant_q8_k, quantize_q8_k_ref, random_q4_k_rows,
                         random_q6_k_rows, row_bytes)

BIN = os.path.join(REPO, "build", "test_kernels")
OP_QUANT, OP_DQ4, OP_MATMUL, OP_GEMV, OP_RANGE = 1, 2, 3, 4, 5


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


@pytest.mark.parametrize("k,nrows", [(256, 1), (768, 37), (2048, 64), (4096, 5)])
def test_matmul_q4_k(k, nrows):
    rng = np.random.default_rng(200 + k)
    x = rng.normal(0, 1, size=k).astype(np.float32)
    w = random_q4_k_rows(rng, nrows, k)
    out = np.frombuffer(run_op(OP_MATMUL, QT.Q4_K, k, nrows, x.tobytes() + w), dtype=np.float32)
    ref, scale = ref_matmul(w, QT.Q4_K, k, nrows, x)
    assert_close(out, ref, scale)


@pytest.mark.parametrize("k,nrows", [(256, 1), (768, 37), (2048, 64), (4096, 5)])
def test_matmul_q6_k(k, nrows):
    rng = np.random.default_rng(300 + k)
    x = rng.normal(0, 1, size=k).astype(np.float32)
    w = random_q6_k_rows(rng, nrows, k)
    out = np.frombuffer(run_op(OP_MATMUL, QT.Q6_K, k, nrows, x.tobytes() + w), dtype=np.float32)
    ref, scale = ref_matmul(w, QT.Q6_K, k, nrows, x)
    assert_close(out, ref, scale)


def test_matmul_unknown_type_is_nan():
    k, nrows = 256, 3
    x = np.ones(k, dtype=np.float32)
    out = np.frombuffer(run_op(OP_MATMUL, 2, k, nrows, x.tobytes() + bytes(nrows * 144)), dtype=np.float32)
    assert np.all(np.isnan(out))


SENTINEL = 0x7FC0DEAD


@pytest.mark.parametrize("qt,gen,seed", [(QT.Q4_K, random_q4_k_rows, 600), (QT.Q6_K, random_q6_k_rows, 700)])
@pytest.mark.parametrize("r0,r1", [(5, 30), (0, 17), (20, 37), (12, 12), (0, 0), (37, 37), (0, 37), (36, 37)])
def test_matmul_range(qt, gen, seed, r0, r1):
    k, nrows = 768, 37
    rng = np.random.default_rng(seed + r0 * 100 + r1)
    x = rng.normal(0, 1, size=k).astype(np.float32)
    w = gen(rng, nrows, k)
    payload = struct.pack("<2I", r0, r1) + x.tobytes() + w
    raw = run_op(OP_RANGE, qt, k, nrows, payload)
    assert len(raw) == nrows * 4
    bits = np.frombuffer(raw, dtype=np.uint32)
    out = np.frombuffer(raw, dtype=np.float32)
    outside = np.ones(nrows, dtype=bool)
    outside[r0:r1] = False
    assert np.all(bits[outside] == SENTINEL), "se escribieron filas fuera de [r0, r1)"
    if r1 > r0:
        ref, scale = ref_matmul(w, qt, k, nrows, x)
        assert_close(out[r0:r1], ref[r0:r1], scale[r0:r1])


def test_gemv_f32():
    rng = np.random.default_rng(400)
    k, nrows = 2048, 128                     # router shape
    x = rng.normal(0, 1, size=k).astype(np.float32)
    w = rng.normal(0, 0.05, size=(nrows, k)).astype(np.float32)
    out = np.frombuffer(run_op(OP_GEMV, 0, k, nrows, x.tobytes() + w.tobytes()), dtype=np.float32)
    ref = w.astype(np.float64) @ x.astype(np.float64)
    assert_close(out, ref, np.abs(w).astype(np.float64) @ np.abs(x).astype(np.float64))


def test_real_gguf_rows():
    GGUF = real_path("GGUF")
    from gguf import GGUFReader
    r = GGUFReader(GGUF)
    by = {t.name: t for t in r.tensors}
    names = ["blk.0.attn_q.weight", "blk.0.attn_output.weight", "output.weight", "token_embd.weight"]
    for kind in ("attn_v", "ffn_down_exps"):
        for qt in (QT.Q4_K, QT.Q6_K):
            found = next((n for n, t in by.items()
                          if n.endswith(f".{kind}.weight") and t.tensor_type == qt), None)
            assert found is not None, f"el GGUF no tiene ningun tensor *.{kind}.weight de tipo {qt.name}"
            names.append(found)
    rng = np.random.default_rng(500)
    for name in names:
        t = by[name]
        k = int(t.shape[0])
        rb = row_bytes(t.tensor_type, k)
        w = np.asarray(t.data).reshape(-1)[: 16 * rb].tobytes()
        x = rng.normal(0, 1, size=k).astype(np.float32)
        out = np.frombuffer(run_op(OP_MATMUL, t.tensor_type, k, 16, x.tobytes() + w), dtype=np.float32)
        ref, scale = ref_matmul(w, t.tensor_type, k, 16, x)
        assert_close(out, ref, scale)
        if t.tensor_type == QT.Q4_K:
            row = w[:rb]
            dq = np.frombuffer(run_op(OP_DQ4, QT.Q4_K, k, 1, row), dtype=np.float32)
            dref = dequantize(np.frombuffer(row, np.uint8).reshape(1, -1), QT.Q4_K).reshape(k)
            assert np.max(np.abs(dq - dref)) <= 1e-6 * np.max(np.abs(dref)), name
