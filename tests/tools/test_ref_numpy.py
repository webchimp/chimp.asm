import subprocess
import sys

import numpy as np
import pytest
from gguf import GGMLQuantizationType as QT
from gguf.quants import dequantize

import asmbin
import moe_dump
import ref_numpy as R
import synth
from asmbin_tokenizer import encode_like_asm, token_byte_table
from export_gguf import export
from kquants_ref import centered_q4_k_rows, centered_q6_k_rows

TOKENS = [259, 32, 258, 104, 101, 33]          # "hello hell" + "he!"


@pytest.fixture(scope="module")
def fwd(tmp_path_factory):
    d = tmp_path_factory.mktemp("fwd")
    s = synth.make_forward_model(str(d))
    return s, R.Model(s["gguf"])


@pytest.mark.parametrize("qt,gen", [(QT.Q4_K, centered_q4_k_rows), (QT.Q6_K, centered_q6_k_rows)])
def test_centered_blocks(qt, gen):
    rng = np.random.default_rng(3)
    sigma = 0.05
    raw = np.frombuffer(gen(rng, 64, 512, sigma), dtype=np.uint8).reshape(64, -1)
    w = dequantize(raw, qt)
    assert w.shape == (64, 512) and np.all(np.isfinite(w))
    assert abs(float(w.mean())) < 0.1 * sigma
    assert 0.7 * sigma < float(w.std()) < 1.3 * sigma


def test_forward_model_exports(fwd, tmp_path):
    s, m = fwd
    out = str(tmp_path / "fwd.asmbin")
    export(s["gguf"], s["tokenizer"], out, expect="none")
    with open(out, "rb") as f:
        h = asmbin.read_header(f.read(asmbin.HEADER_SIZE))
    for k, v in synth.FWD_DIMS.items():
        assert h[k] == v, k
    assert m.d["n_experts"] == 16 and m.d["head_dim"] == 64


def test_token_byte_table(fwd):
    s, m = fwd
    table = token_byte_table(s["tokenizer"], synth.VOCAB_SIZE)
    assert table[259] == b"hello" and table[32] == b" " and table[262] == b"<|im_end|>"
    assert b"".join(table[t] for t in encode_like_asm(s["tokenizer"], "hello hell")) == b"hello hell"


def test_topk_ties_lowest_index():
    idx, margin = R.topk(np.array([0.1, 0.3, 0.3, 0.2, 0.3]), 2)
    assert list(idx) == [1, 2] and margin == 0.0
    idx, margin = R.topk(np.array([0.5, 0.2, 0.3]), 3)
    assert list(idx) == [0, 2, 1] and margin == np.inf


def test_kv16_rounds_like_the_cache():
    """kv16 = f32 -> f16 (round to nearest even) -> float64, as kv_store / the attention read."""
    x = np.array([1.0 + 2.0 ** -11, 1.0 + 3 * 2.0 ** -11, 1e-8, 65504.0, 1 / 3])
    got = R.kv16(x)
    assert got.dtype == np.float64
    assert got.tolist() == [1.0, 1.0 + 2.0 ** -9, 0.0, 65504.0, float(np.float16(1 / 3))]


def naive_forward(m, tokens):
    """Token-by-token forward with an explicit KV cache; independent of the batched code."""
    d = m.d
    H, KV, hd, eps, theta = d["n_heads"], d["n_kv_heads"], d["head_dim"], d["rms_eps"], d["rope_theta"]
    Ln, k = d["n_layers"], d["n_experts_used"]
    kc, vc = [[] for _ in range(Ln)], [[] for _ in range(Ln)]
    out = []
    for pos, tok in enumerate(tokens):
        x = m.embed([tok])[0]
        rec = dict(x_att=[], x_moe=[], idx=[])
        for l in range(Ln):
            p = f"blk.{l}."
            W = lambda n, e=None: m.mat(p + n + ".weight", e)  # noqa: E731
            xq = R.q8k(R.rmsnorm(x, W("attn_norm"), eps))
            q = R.rmsnorm((W("attn_q") @ xq).reshape(H, hd), W("attn_q_norm"), eps)
            kk = R.rmsnorm((W("attn_k") @ xq).reshape(KV, hd), W("attn_k_norm"), eps)
            kc[l].append(R.kv16(R.rope(kk, pos, theta)))
            vc[l].append(R.kv16((W("attn_v") @ xq).reshape(KV, hd)))
            q = R.rope(q, pos, theta)
            Ks, Vs = np.stack(kc[l]), np.stack(vc[l])
            att = np.concatenate([R.softmax(Ks[:, h // (H // KV)] @ q[h] / np.sqrt(hd)) @ Vs[:, h // (H // KV)]
                                  for h in range(H)])
            x = x + W("attn_output") @ R.q8k(att)
            rec["x_att"].append(x.copy())
            xb = R.rmsnorm(x, W("ffn_norm"), eps)
            probs = R.softmax(W("ffn_gate_inp") @ xb)
            idx, _ = R.topk(probs, k)
            wts = probs[idx] / probs[idx].sum()
            xq = R.q8k(xb)
            for i, e in enumerate(idx):
                h = R.silu(W("ffn_gate_exps", e) @ xq) * (W("ffn_up_exps", e) @ xq)
                x = x + wts[i] * (W("ffn_down_exps", e) @ R.q8k(h))
            rec["x_moe"].append(x.copy())
            rec["idx"].append(list(idx))
        rec["logits"] = m.logits(x[None])[0]
        out.append(rec)
    return out


def test_batched_matches_naive(fwd):
    s, m = fwd
    ref = R.forward(m, TOKENS, logits_at=list(range(len(TOKENS))))["free"]
    naive = naive_forward(m, TOKENS)
    for t, rec in enumerate(naive):
        np.testing.assert_allclose(ref["x_att"][t], np.array(rec["x_att"]), rtol=1e-9, atol=1e-9)
        np.testing.assert_allclose(ref["x_moe"][t], np.array(rec["x_moe"]), rtol=1e-9, atol=1e-9)
        assert ref["idx"][t].tolist() == rec["idx"]
        np.testing.assert_allclose(ref["logits"][t], rec["logits"], rtol=1e-9, atol=1e-9)
    used = {int(e) for e in ref["idx"].ravel()}
    assert len(used) > 4                       # the router really spreads over experts


def fake_dump(m, tokens, ref, logits_at):
    d = m.d
    recs = []
    for t, tok in enumerate(tokens):
        recs.append(dict(token=tok, pos=t, x_att=ref["x_att"][t], idx=ref["idx"][t], w=ref["w"][t],
                         x_moe=ref["x_moe"][t], logits=ref["logits"].get(t) if t in logits_at else None))
    return dict(dim=d["dim"], n_layers=d["n_layers"], n_used=d["n_experts_used"],
                vocab=d["vocab_size"], n_experts=d["n_experts"], records=recs)


def test_dump_roundtrip_and_compare(fwd, tmp_path):
    s, m = fwd
    ref = R.forward(m, TOKENS, logits_at=[2, 5])["free"]
    path = str(tmp_path / "fake.dump")
    moe_dump.write(path, fake_dump(m, TOKENS, ref, [2, 5]))
    d = moe_dump.read(path)
    assert [r["token"] for r in d["records"]] == TOKENS
    assert [r["logits"] is not None for r in d["records"]] == [False, False, True, False, False, True]
    res = R.forward(m, TOKENS, engine=d)
    fails, warns, stats = R.compare(d, res)
    assert fails == [], fails[:5]
    assert stats["forced"]["cos_moe"] > 0.999999 and stats["free"]["cos_logits"] > 0.999999

    d["records"][3]["x_moe"][1] *= np.float32(1.01)
    d["records"][3]["x_moe"][1][:8] += np.float32(5.0)
    fails, _, _ = R.compare(d, res)
    assert any("token 3 capa 1: cos(x_moe)" in f for f in fails)

    d = moe_dump.read(path)
    d["records"][1]["idx"][0][0] = (d["records"][1]["idx"][0][0] + 1) % 16
    res = R.forward(m, TOKENS, engine=d)
    fails, warns, _ = R.compare(d, res)
    assert any("token 1 capa 0: expertos" in x for x in fails + warns)


def test_identity_modes(fwd):
    s, m = fwd
    ref = R.forward(m, TOKENS[:3], attn=False, moe=False)["free"]
    emb = m.embed(TOKENS[:3])
    for l in range(m.d["n_layers"]):
        np.testing.assert_array_equal(ref["x_att"][:, l], emb)
        np.testing.assert_array_equal(ref["x_moe"][:, l], emb)


# ---------------------------------------------------------------- forced mode wiring

def test_forced_mode_uses_engine_state(fwd, tmp_path):
    s, m = fwd
    d = m.d
    free = R.forward(m, TOKENS[:4])["free"]
    rng = np.random.default_rng(11)
    dump = fake_dump(m, TOKENS[:4], free, [])
    for r in dump["records"]:                      # internally inconsistent engine state
        r["x_att"] = (r["x_att"] + 0.05 * rng.standard_normal(r["x_att"].shape)).astype(np.float32)
        r["x_moe"] = (r["x_moe"] + 0.05 * rng.standard_normal(r["x_moe"].shape)).astype(np.float32)
    path = str(tmp_path / "pert.dump")
    moe_dump.write(path, dump)
    eng = moe_dump.read(path)
    res = R.forward(m, TOKENS[:4], engine=eng, logits_at=[2])
    E_att = np.stack([r["x_att"] for r in eng["records"]]).astype(np.float64)
    E_moe = np.stack([r["x_moe"] for r in eng["records"]]).astype(np.float64)
    E_idx = np.stack([r["idx"] for r in eng["records"]]).astype(np.int64)
    x0 = m.embed(TOKENS[:4])
    for l in range(d["n_layers"]):
        L = R.Layer(m, l)
        xin = x0 if l == 0 else E_moe[:, l - 1]
        np.testing.assert_allclose(res["forced"]["x_att"][:, l], R.attn_block(L, d, xin), rtol=0, atol=1e-12)
        xb, idx, w, _, _, _ = R.route(L, d, E_att[:, l], E_idx[:, l])
        st = [dict(X_att=E_att[:, l], xb=xb, idx=idx, w=w)]
        R.moe_blocks(L, st)
        np.testing.assert_allclose(res["forced"]["x_moe"][:, l], st[0]["X_moe"], rtol=0, atol=1e-12)
        if l > 0:                                   # layer 0 starts from x0 in both modes
            assert not np.allclose(res["forced"]["x_att"][:, l], res["free"]["x_att"][:, l], atol=1e-6)
        assert not np.allclose(res["forced"]["x_moe"][:, l], res["free"]["x_moe"][:, l], atol=1e-6)
    # the check has teeth: a wrong expectation (free state as input) is detected
    wrong = R.attn_block(R.Layer(m, 1), d, res["free"]["x_moe"][:, 0])
    assert not np.allclose(res["forced"]["x_att"][:, 1], wrong, rtol=0, atol=1e-12)
    # forced logits come from the engine's last-layer residual, not from the reference's
    assert list(res["forced"]["logits"]) == [2] and list(res["free"]["logits"]) == [2]
    np.testing.assert_array_equal(res["forced"]["logits"][2], m.logits(E_moe[2, -1][None])[0])
    assert not np.allclose(res["forced"]["logits"][2], res["free"]["logits"][2], atol=1e-6)


# ---------------------------------------------------------------- independent primitives

def test_rope_neox_complex_formulation():
    rng = np.random.default_rng(5)
    hd, theta, pos = 16, 1e6, 7
    x = rng.standard_normal((3, hd))
    i = np.arange(hd // 2)
    z = x[..., :hd // 2] + 1j * x[..., hd // 2:]
    z = z * np.exp(1j * pos * theta ** (-2.0 * i / hd))
    expect = np.concatenate([z.real, z.imag], axis=-1)
    np.testing.assert_allclose(R.rope(x, pos, theta), expect, rtol=1e-12, atol=1e-12)
    np.testing.assert_allclose(np.linalg.norm(R.rope(x, pos, theta), axis=-1), np.linalg.norm(x, axis=-1),
                               rtol=1e-12)
    q, k = rng.standard_normal(hd), rng.standard_normal(hd)
    base = R.rope(q, 9, theta) @ R.rope(k, 4, theta)
    for sft in (1, 5, 40):
        assert abs(R.rope(q, 9 + sft, theta) @ R.rope(k, 4 + sft, theta) - base) < 1e-9
    assert abs(R.rope(q, 10, theta) @ R.rope(k, 4, theta) - base) > 1e-6     # depends on m - n


def test_rmsnorm_direct_formula():
    rng = np.random.default_rng(6)
    x, w = rng.standard_normal((4, 32)), rng.standard_normal(32)
    eps = 1e-6
    expect = np.array([[x[r, c] / np.sqrt(sum(v * v for v in x[r]) / 32 + eps) * w[c] for c in range(32)]
                       for r in range(4)])
    np.testing.assert_allclose(R.rmsnorm(x, w, eps), expect, rtol=1e-12)


def test_softmax_silu_direct():
    x = np.array([-3.0, 0.5, 2.0, 2.0, 10.0])
    e = np.exp(x)
    np.testing.assert_allclose(R.softmax(x), e / e.sum(), rtol=1e-12)
    np.testing.assert_allclose(R.softmax(x + 1000.0), e / e.sum(), rtol=1e-12)
    np.testing.assert_allclose(R.silu(x), x / (1.0 + np.exp(-x)), rtol=1e-12)
    idx, margin = R.topk(np.array([0.2, 0.2, 0.2, 0.1, 0.3]), 3)
    assert list(idx) == [4, 0, 1] and abs(margin) < 1e-15            # tie at the cut: 0.2 vs 0.2


# ---------------------------------------------------------------- GGUF layout

def test_mat_layout_matches_gguf_shape(fwd):
    s, m = fwd
    names = {}
    for n, t in m.t.items():
        if len(t.shape) == 2:
            names.setdefault(t.tensor_type, n)
    for qt in (QT.Q4_K, QT.Q6_K, QT.F32):
        n = names[qt]
        t = m.t[n]
        assert m.mat(n).shape == tuple(int(v) for v in t.shape[::-1]), (n, t.shape)
    for n in ("blk.0.ffn_gate_exps.weight", "blk.0.ffn_down_exps.weight"):
        t = m.t[n]
        rows_k = tuple(int(v) for v in t.shape[::-1])[1:]
        raw = np.asarray(t.data)
        for e in (0, 15):
            me = m.mat(n, e)
            assert me.shape == rows_k
            np.testing.assert_array_equal(me, dequantize(raw[e], t.tensor_type).astype(np.float64))
        assert not np.array_equal(m.mat(n, 0), m.mat(n, 15))


# ---------------------------------------------------------------- tie / margin warning path

class FakeLayer:
    def __init__(self, n_experts):
        self.n = n_experts

    def w(self, name):
        return np.ones(self.n) if name == "ffn_norm" else np.eye(self.n)


def margin_case(v, engine_sel):
    """route + compare on a hand-built 1-token, 1-layer case: logits = rmsnorm(v)."""
    n, k = len(v), 2
    d = dict(n_experts_used=k, rms_eps=0.0)
    probs = R.softmax(R.rmsnorm(v, np.ones(n), 0.0))
    order = np.argsort(-probs, kind="stable")
    own_margin = probs[order[k - 1]] - probs[order[k]]
    eidx = np.array([engine_sel], dtype=np.int64)
    _, idx, w, margin, adopted, own = R.route(FakeLayer(n), d, np.asarray(v)[None], eidx)
    assert abs(margin[0] - own_margin) < 1e-15
    z = np.zeros((1, 1, n))
    ref = {"forced": dict(x_att=z, x_moe=z, idx=idx[:, None], w=w[:, None], margin=margin[:, None],
                          adopted=adopted[:, None], own=own[:, None], logits={})}
    rec = dict(token=0, pos=0, x_att=np.zeros((1, n)), x_moe=np.zeros((1, n)), idx=eidx.astype(np.uint32),
               w=np.full((1, k), 0.5, np.float32), logits=None)
    dump = dict(dim=n, n_layers=1, n_used=k, vocab=8, n_experts=n, records=[rec])
    return R.compare(dump, ref), adopted[0], own_margin


def test_margin_below_threshold_is_warning():
    v = np.array([1.0, 0.3, 0.3 - 1e-4, -2.0])        # experts 1 and 2 nearly tied for the last slot
    (fails, warns, _), adopted, mg = margin_case(v, [0, 2])
    assert mg < R.SEL_MARGIN and adopted
    assert fails == [] and len(warns) == 1 and "expertos distintos" in warns[0]


def test_margin_above_threshold_is_failure():
    v = np.array([1.0, 0.3, 0.3 - 0.5, -2.0])         # clear gap: engine picking 2 is wrong
    (fails, warns, _), adopted, mg = margin_case(v, [0, 2])
    assert mg >= R.SEL_MARGIN and not adopted
    assert warns == [] and any("expertos motor" in f for f in fails)


# ---------------------------------------------------------------- dump validation

def test_engine_expert_out_of_range_is_failure(fwd, tmp_path):
    s, m = fwd
    ref = R.forward(m, TOKENS[:3], logits_at=[2])["free"]
    path = str(tmp_path / "oob.dump")
    moe_dump.write(path, fake_dump(m, TOKENS[:3], ref, [2]))
    d = moe_dump.read(path)
    d["records"][1]["idx"][2][0] = 16 + 3                 # n_experts = 16
    res = R.forward(m, TOKENS[:3], engine=d)              # must not raise IndexError
    fails, _, stats = R.compare(d, res)
    assert any("token 1 capa 2" in f and "fuera de rango" in f for f in fails)
    assert stats["forced"]["max_expert"] == 19


def test_dump_header_mismatch_raises(fwd, tmp_path):
    s, m = fwd
    ref = R.forward(m, TOKENS[:2], logits_at=[1])["free"]
    path = str(tmp_path / "hdr.dump")
    moe_dump.write(path, fake_dump(m, TOKENS[:2], ref, [1]))
    for key, mk in (("dim", "dim"), ("n_layers", "n_layers"), ("n_used", "n_experts_used"),
                    ("vocab", "vocab_size"), ("n_experts", "n_experts")):
        d = moe_dump.read(path)
        d[key] += 1
        with pytest.raises(ValueError, match=f"el dump no corresponde al modelo: {mk} "):
            R.forward(m, TOKENS[:2], engine=d)


def test_main_reports_bad_input(fwd, tmp_path):
    """ref_numpy.py as a script: unreadable or mismatched dump -> Spanish message, exit 2."""
    s, m = fwd
    garbage = tmp_path / "garbage.dump"
    garbage.write_bytes(b"no es un dump")
    ref = R.forward(m, TOKENS[:2], logits_at=[1])["free"]
    dump = fake_dump(m, TOKENS[:2], ref, [1])
    dump["n_experts"] += 1
    mismatch = str(tmp_path / "mismatch.dump")
    moe_dump.write(mismatch, dump)
    for path, msg in ((str(garbage), "dump demasiado corto"),
                      (mismatch, "el dump no corresponde al modelo: n_experts"),
                      (str(tmp_path / "no-existe.dump"), "no se pudo leer")):
        p = subprocess.run([sys.executable, R.__file__, "--gguf", s["gguf"], "--dump", path],
                           capture_output=True, text=True, timeout=120)
        assert p.returncode == R.EXIT_INPUT == 2, p.stderr
        assert p.stderr.startswith("error: ") and msg in p.stderr and "Traceback" not in p.stderr
