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


def _pack_q4_k_scales(sc, mn):
    """sc, mn: (..., 8) 6-bit scales and mins -> (..., 12) packed bytes (inverse of
    get_scale_min_k4 in ggml-quants.c)."""
    sc = np.asarray(sc, dtype=np.uint8)
    mn = np.asarray(mn, dtype=np.uint8)
    out = np.zeros((*sc.shape[:-1], 12), dtype=np.uint8)
    out[..., 0:4] = sc[..., 0:4] | ((sc[..., 4:8] >> 4) << 6)
    out[..., 4:8] = mn[..., 0:4] | ((mn[..., 4:8] >> 4) << 6)
    out[..., 8:12] = (sc[..., 4:8] & 0x0F) | ((mn[..., 4:8] & 0x0F) << 4)
    return out


def centered_q4_k_rows(rng, nrows, k, sigma):
    """Q4_K rows whose weights are ~zero-mean with std ~sigma: scales in 1..8,
    min = rint(7.5 * scale), d = dmin = sigma / 23.3, so w = d * (sc * q - min), q in 0..15."""
    nb = k // QK_K
    blk = np.zeros((nrows, nb, 144), dtype=np.uint8)
    d = np.full((nrows, nb), sigma / 23.3)
    blk[..., 0:2] = _f16_bytes(d)
    blk[..., 2:4] = _f16_bytes(d)
    sc = rng.integers(1, 9, size=(nrows, nb, 8))
    blk[..., 4:16] = _pack_q4_k_scales(sc, np.rint(7.5 * sc))
    blk[..., 16:144] = rng.integers(0, 256, size=(nrows, nb, 128), dtype=np.uint8)
    return blk.tobytes()


def centered_q6_k_rows(rng, nrows, k, sigma):
    """Q6_K rows with w = d * sc * (q - 32), q uniform in 0..63, sc uniform in -127..127 and
    d = sigma / 1354, so the weights are ~zero-mean with std ~sigma."""
    nb = k // QK_K
    blk = np.zeros((nrows, nb, 210), dtype=np.uint8)
    blk[..., 0:192] = rng.integers(0, 256, size=(nrows, nb, 192), dtype=np.uint8)
    blk[..., 192:208] = rng.integers(-127, 128, size=(nrows, nb, 16)).astype(np.int8).view(np.uint8)
    blk[..., 208:210] = _f16_bytes(np.full((nrows, nb), sigma / 1354.0))
    return blk.tobytes()
