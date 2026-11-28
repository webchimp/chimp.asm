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


def ref_pick_np(probs, top_p, u):
    """ref_pick with numpy: np.add.accumulate is a sequential double sum in index order,
    and adding +0.0 for the ids left out leaves it unchanged. Fast enough for n = 151936."""
    n = len(probs)
    p64 = probs.astype(np.float64)
    bits = probs.view(np.uint32)
    top = float(np.float32(top_p))
    c = 0.0 if top >= 1.0 or n == 1 else (1.0 - top) / (n - 1)
    cand = p64 >= c
    if c > 0.0 and np.add.accumulate(np.where(cand, p64, 0.0))[-1] < top:
        cand = p64 >= 0.0
    pc, bc, ids = p64[cand], bits[cand], np.flatnonzero(cand)

    def mass(t):
        return np.add.accumulate(np.where(bc >= t, pc, 0.0))[-1]

    lo = 0
    if top < 1.0:
        hi = int(bc.max())
        while lo < hi:
            mid = lo + (hi - lo + 1) // 2
            if mass(mid) >= top:
                lo = mid
            else:
                hi = mid - 1
    keep = bc >= lo
    acc = np.add.accumulate(pc[keep])
    over = np.flatnonzero(acc > u * mass(lo))
    return int(ids[keep][over[0]] if len(over) else ids[keep][-1])


def draws_of(seed, k):
    state, us = splitmix64(seed), []
    for _ in range(k):
        state, u = next_u(state)
        us.append(u)
    return us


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


def test_numpy_replica_matches_the_loop_replica():
    rng = np.random.default_rng(21)
    for sd, top_p in [(2.5, 0.9), (0.0, 0.5), (8.0, 0.99999994), (1.0, 1.0)]:
        logits = rng.normal(0, sd, 700).astype(np.float32) if sd else np.zeros(700, np.float32)
        _, probs = run_sample(logits, 1.0, top_p, 1, 1)
        for u in draws_of(int(sd * 1000) + 3, 16):
            assert ref_pick_np(probs, top_p, u) == ref_pick(probs, top_p, u)


@pytest.mark.parametrize("dist,temp,top_p", [("normal1", 1.0, 0.9), ("normal1", 0.7, 0.95),
                                             ("flat", 1.0, 0.9), ("peaked4", 1.0, 0.9),
                                             ("peaked4", 1.0, 0.99999994), ("wide8", 1.0, 0.9999),
                                             ("normal1", 1.0, 1.0)])
def test_full_vocabulary_matches_replica(dist, temp, top_p):
    """n = 151936: the 16-wide exact sums and the 8-threshold search land on the replica."""
    rng = np.random.default_rng(len(dist) * 7 + int(top_p * 100))
    n = 151936
    logits = {"normal1": lambda: rng.normal(0, 1, n), "flat": lambda: np.zeros(n),
              "peaked4": lambda: rng.normal(0, 4, n), "wide8": lambda: rng.normal(0, 8, n)}[dist]()
    logits = logits.astype(np.float32)
    seed = 77 + int(temp * 10)
    toks, probs = run_sample(logits, temp, top_p, seed, 8)
    assert toks == [ref_pick_np(probs, top_p, u) for u in draws_of(seed, 8)]


@pytest.mark.parametrize("n,top_p", [(5000, 0.9), (5000, 0.5), (151936, 0.95)])
def test_draws_stay_in_stable_sorted_nucleus(n, top_p):
    """Independent of the replica: with no ties, every draw is inside the smallest prefix
    of a stable descending sort whose cumulative probability reaches top_p."""
    rng = np.random.default_rng(n + int(top_p * 100))
    logits = rng.permutation(np.linspace(-6.0, 6.0, n)).astype(np.float32)  # p ratios >= 1 + 7e-5
    seen = set()
    for seed in (1, 2, 3, 4):
        toks, probs = run_sample(logits, 1.0, top_p, seed, 100)
        assert len(np.unique(probs)) == n                       # tie-free
        order = np.argsort(-probs.astype(np.float64), kind="stable")
        cum = np.cumsum(probs[order].astype(np.float64))
        k = int(np.searchsorted(cum, float(np.float32(top_p)))) + 1
        assert set(toks) <= set(order[:k].tolist())
        seen |= set(toks)
    assert len(seen) > 20


def test_tiny_temperature_is_greedy():
    """temp < 1e-6 is greedy (logits / temp would overflow to inf and give NaN probs)."""
    logits = np.random.default_rng(8).normal(0, 3, 4000).astype(np.float32)
    for temp in (9e-7, 1e-20, 1e-37, 1e-45):
        toks, _ = run_sample(logits, temp, 0.9, 3, 4)
        assert toks == [int(np.argmax(logits))] * 4


def test_no_candidate_falls_back_to_greedy():
    """Every probability NaN (a +inf logit) or top_p NaN: argmax of the logits."""
    logits = np.random.default_rng(9).normal(0, 1, 3000).astype(np.float32)
    inf = logits.copy()
    inf[1234] = np.inf
    toks, probs = run_sample(inf, 1.0, 0.9, 5, 3)
    assert np.isnan(probs).all() and toks == [1234] * 3
    toks, _ = run_sample(logits, 1.0, float("nan"), 5, 3)
    assert toks == [int(np.argmax(logits))] * 3
