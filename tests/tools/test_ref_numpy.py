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
            kc[l].append(R.rope(kk, pos, theta))
            vc[l].append((W("attn_v") @ xq).reshape(KV, hd))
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
