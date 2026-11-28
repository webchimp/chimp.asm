"""NumPy references for K-quant kernels (mirrors llama.cpp ggml-quants.c)."""
import numpy as np
from gguf import GGMLQuantizationType as QT

QK_K = 256
BLOCK_BYTES = {QT.Q4_K: 144, QT.Q6_K: 210}
Q8K_BYTES = 292


def row_bytes(qtype, k):
    return k // QK_K * BLOCK_BYTES[qtype]


def quantize_q8_k_ref(x):
    """Bit-exact float32 replica of quantize_row_q8_K_ref (bsums zeroed for all-zero blocks)."""
    x = np.asarray(x, dtype=np.float32)
    assert x.size % QK_K == 0
    out = bytearray()
    for blk in x.reshape(-1, QK_K):
        ax = np.abs(blk)
        amax = ax.max()
        if amax == 0:
            out += np.float32(0).tobytes() + bytes(QK_K) + bytes(32)
            continue
        mx = blk[int(np.argmax(ax))]                       # first max |x|, keeps its sign
        iscale = np.float32(-127.0) / np.float32(mx)
        q = np.minimum(np.rint(iscale * blk), 127).astype(np.int8)
        bsums = q.reshape(16, 16).astype(np.int32).sum(axis=1).astype(np.int16)
        d = np.float32(1.0) / iscale
        out += d.tobytes() + q.tobytes() + bsums.astype("<i2").tobytes()
    return bytes(out)


def dequant_q8_k(buf, k):
    nb = k // QK_K
    a = np.frombuffer(buf, dtype=np.uint8).reshape(nb, Q8K_BYTES)
    d = a[:, 0:4].copy().view("<f4").astype(np.float64)
    qs = a[:, 4:260].copy().view(np.int8).astype(np.float64)
    return (d * qs).reshape(k)


def _f16_bytes(vals):
    return np.asarray(vals, dtype=np.float16).view(np.uint8).reshape(*np.shape(vals), 2)


def random_q4_k_rows(rng, nrows, k):
    nb = k // QK_K
    blk = np.zeros((nrows, nb, 144), dtype=np.uint8)
    blk[..., 0:2] = _f16_bytes(rng.uniform(1e-3, 2e-2, size=(nrows, nb)))   # d
    blk[..., 2:4] = _f16_bytes(rng.uniform(1e-3, 2e-2, size=(nrows, nb)))   # dmin
    blk[..., 4:144] = rng.integers(0, 256, size=(nrows, nb, 140), dtype=np.uint8)
    return blk.tobytes()


def random_q6_k_rows(rng, nrows, k):
    nb = k // QK_K
    blk = np.zeros((nrows, nb, 210), dtype=np.uint8)
    blk[..., 0:192] = rng.integers(0, 256, size=(nrows, nb, 192), dtype=np.uint8)  # ql, qh
    blk[..., 192:208] = rng.integers(-128, 128, size=(nrows, nb, 16)).astype(np.int8).view(np.uint8)
    blk[..., 208:210] = _f16_bytes(rng.uniform(1e-4, 5e-3, size=(nrows, nb)))      # d
    return blk.tobytes()
