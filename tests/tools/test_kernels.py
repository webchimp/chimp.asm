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
OP_QUANT, OP_DQ4, OP_MATMUL, OP_GEMV, OP_RANGE, OP_ROUTER, OP_JOB, OP_POOL = 1, 2, 3, 4, 5, 6, 7, 8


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
            for i in range(16):                  # every row read, not only the first
                row = w[i * rb:(i + 1) * rb]
                dq = np.frombuffer(run_op(OP_DQ4, QT.Q4_K, k, 1, row), dtype=np.float32)
                dref = dequantize(np.frombuffer(row, np.uint8).reshape(1, -1), QT.Q4_K).reshape(k)
                assert np.max(np.abs(dq - dref)) <= 1e-6 * np.max(np.abs(dref)), (name, i)


def test_quantize_q8_k_ties_and_signs():
    """x.5 ties after scaling (round half to even) and +a / -a with the same |x| (the first
    one sets the sign of d)."""
    x = np.zeros(512, dtype=np.float32)
    x[0], x[1] = -127.0, 127.0                       # same |x|: the first (-127) wins
    x[2:12] = np.arange(10, dtype=np.float32) + 0.5  # exact .5 ties at scale 1
    x[256], x[300] = 3.0, -3.0
    x[257:267] = -(np.arange(10, dtype=np.float32) * 0.3 + 0.15)
    assert run_op(OP_QUANT, 0, 512, 1, x.tobytes()) == quantize_q8_k_ref(x)


@pytest.mark.parametrize("qt", [QT.Q4_K, QT.Q6_K])
def test_k_zero(qt):
    """K = 0: every row in [r0, r1) must be written as 0.0 (OP_RANGE pre-fills the output
    with the sentinel, so a kernel that skips the store is caught)."""
    assert run_op(OP_QUANT, 0, 0, 1, b"") == b""
    for r0, r1 in ((0, 3), (1, 2)):
        bits = np.frombuffer(run_op(OP_RANGE, qt, 0, 3, struct.pack("<2I", r0, r1)), dtype=np.uint32)
        expect = [0 if r0 <= i < r1 else SENTINEL for i in range(3)]      # 0 = bits of +0.0
        assert bits.tolist() == expect, [hex(b) for b in bits]


def test_harness_exit_codes():
    assert subprocess.run([BIN], input=b"\0" * 8, capture_output=True).returncode == 2   # < 16 B
    assert subprocess.run([BIN], input=struct.pack("<4I", 99, 0, 0, 0),
                          capture_output=True).returncode == 1                          # unknown op


@pytest.mark.parametrize("qt,gen,d_off", [(QT.Q4_K, random_q4_k_rows, 0), (QT.Q6_K, random_q6_k_rows, 208)])
def test_matmul_negative_d(qt, gen, d_off):
    k, nrows = 512, 9
    rng = np.random.default_rng(1000 + d_off)
    x = rng.normal(0, 1, size=k).astype(np.float32)
    w = bytearray(gen(rng, nrows, k))
    blk = 144 if qt == QT.Q4_K else 210
    for b in range(0, len(w), blk):
        w[b + d_off + 1] |= 0x80                     # sign bit of the f16 d
    w = bytes(w)
    out = np.frombuffer(run_op(OP_MATMUL, qt, k, nrows, x.tobytes() + w), dtype=np.float32)
    ref, scale = ref_matmul(w, qt, k, nrows, x)
    assert np.any(ref != 0)
    assert_close(out, ref, scale)


def ref_router(logits, k, normalize):
    p = np.exp(logits.astype(np.float64) - logits.max())
    p /= p.sum()
    idx = np.argsort(-p, kind="stable")[:k]
    w = p[idx] / p[idx].sum() if normalize else p[idx]
    return idx, w


def run_router(logits, k, normalize):
    out = run_op(OP_ROUTER, normalize, logits.size, k, logits.astype(np.float32).tobytes())
    assert len(out) == 8 * k
    return np.frombuffer(out[:4 * k], np.uint32), np.frombuffer(out[4 * k:], np.float32)


@pytest.mark.parametrize("n,k,norm", [(128, 8, 1), (128, 8, 0), (16, 4, 1), (5, 5, 1)])
def test_router_topk(n, k, norm):
    rng = np.random.default_rng(900 + n + k + norm)
    logits = rng.normal(0, 2, size=n).astype(np.float32)
    idx, w = run_router(logits, k, norm)
    ridx, rw = ref_router(logits, k, norm)
    assert idx.tolist() == ridx.tolist()
    np.testing.assert_allclose(w, rw, rtol=1e-5, atol=1e-7)


def test_router_ties_go_to_lower_index():
    idx, w = run_router(np.array([1, 3, 3, 2, 3, 0, 3, 1], np.float32), 3, 1)
    assert idx.tolist() == [1, 2, 4]
    np.testing.assert_allclose(w, [1 / 3] * 3, rtol=1e-6)
    idx, w = run_router(np.zeros(16, np.float32), 4, 1)
    assert idx.tolist() == [0, 1, 2, 3]
    np.testing.assert_allclose(w, [0.25] * 4, rtol=1e-6)


# (type, K, rows) of the segments of the job test: mixed types and K, 24 rows in total
JOB_SEGS = [(QT.Q4_K, 256, 5), (QT.Q6_K, 768, 7), (QT.Q4_K, 512, 3), (QT.Q6_K, 256, 9)]
JOB_TOTAL = sum(r for _, _, r in JOB_SEGS)


def job_payload(g0, g1):
    rng = np.random.default_rng(800)
    body, refs, scales = b"", [], []
    for qt, k, rows in JOB_SEGS:
        x = rng.normal(0, 1, size=k).astype(np.float32)
        w = (random_q4_k_rows if qt == QT.Q4_K else random_q6_k_rows)(rng, rows, k)
        body += struct.pack("<4I", int(qt), k, rows, 0) + x.tobytes() + w
        r, s = ref_matmul(w, qt, k, rows, x)
        refs.append(r)
        scales.append(s)
    return struct.pack("<2I", g0, g1) + body, np.concatenate(refs), np.concatenate(scales)


@pytest.mark.parametrize("g0,g1", [(0, 24), (0, 5), (5, 12), (3, 9), (11, 16), (2, 22),
                                   (23, 24), (7, 7), (0, 0), (12, 15)])
def test_job_run_range(g0, g1):
    payload, ref, scale = job_payload(g0, g1)
    raw = run_op(OP_JOB, 0, 0, len(JOB_SEGS), payload)
    assert len(raw) == JOB_TOTAL * 4
    bits = np.frombuffer(raw, dtype=np.uint32)
    out = np.frombuffer(raw, dtype=np.float32)
    outside = np.ones(JOB_TOTAL, dtype=bool)
    outside[g0:g1] = False
    assert np.all(bits[outside] == SENTINEL), "se escribieron filas fuera de [g0, g1)"
    if g1 > g0:
        assert_close(out[g0:g1], ref[g0:g1], scale[g0:g1])


@pytest.mark.parametrize("threads", [1, 2, 3, 8, 13, 64])
def test_job_pool_matches_serial(threads):
    payload, _, _ = job_payload(0, JOB_TOTAL)
    serial = run_op(OP_JOB, 0, 0, len(JOB_SEGS), payload)
    assert run_op(OP_JOB, threads, 0, len(JOB_SEGS), payload) == serial


@pytest.mark.parametrize("n,expect", [(1, 1), (2, 2), (8, 8), (64, 64), (65, 64), (0, 1)])
def test_pool_size(n, expect):
    out = run_op(OP_POOL, n, 0, 0, b"")
    assert struct.unpack("<Q", out)[0] == expect


OP_F16 = 12


def run_f16(a, x, alpha):
    """op 12 -> (x16 as float16[n], dot as float32, y = a + alpha * x16 as float32[n])."""
    n = a.size
    out = run_op(OP_F16, 0, n, 1, a.astype(np.float32).tobytes() + x.astype(np.float32).tobytes()
                 + np.float32(alpha).tobytes())
    assert len(out) == 6 * n + 4
    return (np.frombuffer(out[:2 * n], dtype=np.float16), np.frombuffer(out[2 * n:2 * n + 4], np.float32)[0],
            np.frombuffer(out[2 * n + 4:], dtype=np.float32))


@pytest.mark.parametrize("n", [32, 128, 256])
def test_f16_cache_kernels(n):
    """f16_store_row = numpy astype(float16) bit for bit (round to nearest even, subnormals,
    underflow); dot_f32_f16 and saxpy_f16 read the f16 values back exactly."""
    rng = np.random.default_rng(1200 + n)
    a = rng.normal(0, 1, size=n).astype(np.float32)
    x = (rng.normal(0, 1, size=n) * rng.uniform(0.01, 30)).astype(np.float32)
    x[:4] = [-1e-6, 3e-8, 0.0, 1.0 + 2.0 ** -11]           # subnormal, underflow, zero, tie -> 1.0
    x16, dot, y = run_f16(a, x, -0.37)
    assert x16.tobytes() == x.astype(np.float16).tobytes() and x16[3] == 1.0
    xs = x16.astype(np.float64)
    ref, scale = a.astype(np.float64) @ xs, np.abs(a).astype(np.float64) @ np.abs(xs)
    assert abs(dot - ref) <= 1e-6 * scale
    np.testing.assert_allclose(y, a + np.float32(-0.37) * xs, rtol=1e-6, atol=1e-6)


def test_f16_store_overflow_is_inf():
    x = np.full(32, 70000.0, dtype=np.float32)
    x[1::2] = -70000.0
    x16, _, _ = run_f16(np.zeros(32, np.float32), x, 1.0)
    with np.errstate(over="ignore"):
        assert x16.tobytes() == x.astype(np.float16).tobytes() and np.all(np.isinf(x16))
