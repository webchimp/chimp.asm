#!/usr/bin/env python3
"""Single-thread throughput of the K-quant matmul kernels (op 9 of build/test_kernels).
Rows small enough to stay in cache, so this measures compute, not DRAM.
Uso: python tools/bench_kernels.py"""
import os
import struct
import subprocess
import sys

import numpy as np
from gguf import GGMLQuantizationType as QT

REPO = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(REPO, "tools"))
from kquants_ref import random_q4_k_rows, random_q6_k_rows, row_bytes  # noqa: E402

BIN = os.path.join(REPO, "build", "test_kernels")
K, ROWS, REPS = 2048, 64, 3000


def main():
    rng = np.random.default_rng(1)
    for qt, gen in ((QT.Q4_K, random_q4_k_rows), (QT.Q6_K, random_q6_k_rows)):
        x = rng.normal(0, 1, K).astype(np.float32)
        w = gen(rng, ROWS, K)
        payload = struct.pack("<4I", 9, int(qt), K, ROWS) + struct.pack("<I", REPS) + x.tobytes() + w
        ns = min(struct.unpack("<Q", subprocess.run([BIN], input=payload, capture_output=True,
                                                    check=True).stdout)[0] for _ in range(3))
        print(f"{qt.name}: {ROWS * row_bytes(qt, K) * REPS / ns:6.2f} GB/s de pesos, "
              f"{ROWS * K * REPS / ns:6.2f} Gpesos/s")


if __name__ == "__main__":
    main()
