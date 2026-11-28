"""sample_logits (moe/sample.asm) through op 10 of build/test_kernels: greedy, and an exact
replica in Python of temperature + top-p with the same xorshift64* stream. The replica takes
the probabilities the engine computed (softmax_avx2 uses a fast exp), so every draw must match."""
import os
import struct
import subprocess

import numpy as np
import pytest

from conftest import REPO

BIN = os.path.join(REPO, "build", "test_kernels")
OP_SAMPLE = 10
M64 = (1 << 64) - 1


@pytest.fixture(scope="module", autouse=True)
def build():
    subprocess.run(["make", "-s", "test-kernels"], cwd=REPO, check=True)


def run_sample(logits, temp, top_p, seed, draws):
    n = len(logits)
    payload = struct.pack("<ffQ", temp, top_p, seed) + np.asarray(logits, np.float32).tobytes()
    p = subprocess.run([BIN], input=struct.pack("<4I", OP_SAMPLE, 0, n, draws) + payload,
                       capture_output=True, check=True, timeout=60)
    toks = np.frombuffer(p.stdout[:4 * draws], np.uint32)
    probs = np.frombuffer(p.stdout[4 * draws:4 * (draws + n)], np.float32)
    return toks.tolist(), probs


def splitmix64(seed):
    z = (seed + 0x9E3779B97F4A7C15) & M64
    z = ((z ^ (z >> 30)) * 0xBF58476D1CE4E5B9) & M64
    z = ((z ^ (z >> 27)) * 0x94D049BB133111EB) & M64
    z ^= z >> 31
    return z or 1


def next_u(state):
    x = state
    x ^= x >> 12
    x ^= (x << 25) & M64
    x ^= x >> 27
    return x, (((x * 0x2545F4914F6CDD1D) & M64) >> 11) * 2.0 ** -53


def seqsum(values):
    acc = 0.0
    for v in values:
        acc += float(v)
    return acc


def ref_pick(probs, top_p, u):
    n = len(probs)
    bits = probs.view(np.uint32)
    top = float(np.float32(top_p))
    c = 0.0 if top >= 1.0 or n == 1 else (1.0 - top) / (n - 1)
    cand = [i for i in range(n) if float(probs[i]) >= c]
    if seqsum(probs[cand]) < top:
        cand = list(range(n))

    def mass(t):
        return seqsum(probs[i] for i in cand if bits[i] >= t)

    lo = 0
    if top < 1.0:
        hi = max(int(bits[i]) for i in cand)
        while lo < hi:
            mid = lo + (hi - lo + 1) // 2
            if mass(mid) >= top:
                lo = mid
            else:
                hi = mid - 1
    kept = [i for i in cand if bits[i] >= lo]
    target = u * mass(lo)
    acc = 0.0
    for i in kept:
        acc += float(probs[i])
        if acc > target:
            return i
    return kept[-1]


def test_greedy_is_argmax_and_ignores_seed():
    rng = np.random.default_rng(1)
    logits = rng.normal(0, 3, 1000).astype(np.float32)
    logits[517] = logits.max()                     # tie: the lower id wins
    toks, _ = run_sample(logits, 0.0, 0.9, 5, 4)
    assert toks == [int(np.argmax(logits))] * 4


@pytest.mark.parametrize("temp,top_p,seed", [(1.0, 1.0, 1), (0.7, 0.9, 42), (0.6, 0.95, 7),
                                             (1.5, 0.5, 9999999), (0.3, 0.8, 3)])
def test_matches_python_replica(temp, top_p, seed):
    rng = np.random.default_rng(seed)
    n = 3000
    logits = (rng.normal(0, 2.5, n)).astype(np.float32)
    toks, probs = run_sample(logits, temp, top_p, seed, 64)
    ref_probs = np.exp((logits / np.float32(temp)).astype(np.float64) - logits.max() / temp)
    ref_probs /= ref_probs.sum()
    assert np.allclose(probs, ref_probs, rtol=1e-4, atol=1e-9)    # the engine's softmax
    state = splitmix64(seed)
    want = []
    for _ in range(64):
        state, u = next_u(state)
        want.append(ref_pick(probs, top_p, u))
    assert toks == want


def test_top_p_keeps_only_the_nucleus():
    logits = np.full(500, -20.0, np.float32)
    logits[[10, 20, 30]] = [3.0, 2.5, 2.0]          # ~0.51, 0.31, 0.19 of the mass
    toks, _ = run_sample(logits, 1.0, 0.7, 11, 400)
    assert set(toks) == {10, 20}                    # 10 alone has < 0.7; 10 + 20 is enough
    share = toks.count(10) / len(toks)
    assert 0.55 < share < 0.70                      # 0.51 / 0.82 = 0.62 after renormalizing


def test_seed_reproducible_and_seeds_differ():
    logits = np.random.default_rng(5).normal(0, 1, 2000).astype(np.float32)
    a, _ = run_sample(logits, 1.0, 1.0, 123, 32)
    b, _ = run_sample(logits, 1.0, 1.0, 123, 32)
    c, _ = run_sample(logits, 1.0, 1.0, 124, 32)
    assert a == b and a != c


def test_single_token_vocabulary():
    toks, probs = run_sample(np.array([1.5], np.float32), 0.8, 0.9, 1, 3)
    assert toks == [0, 0, 0] and probs[0] == 1.0
