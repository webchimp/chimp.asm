#!/usr/bin/env python3
"""NumPy reference forward of Qwen3-MoE (design spec section 5) for validation level 2.

Weights are read from the GGUF (gguf.GGUFReader + gguf.quants.dequantize), never from the
.asmbin, so loader and offset bugs in the engine show up as mismatches. Activations go
through Q8_K at the same points as the engine (bit-exact quantize_row_q8_K_ref) and k / v
through f16 like the KV cache (kv16); everything else runs in float64.

Two modes are computed in one pass over the layers:
  forced - every layer starts from the engine's own input taken from the dump (teacher
           forcing): a mismatch points at the exact layer that is wrong. This is the strict
           level-2 criterion on the real model.
  free   - the reference runs on its own from the embeddings. On the real model the tiny
           Q8_K rounding differences grow over 48 layers (measured: cos(x_moe) ~0.99,
           cos(logits) ~0.98 after 20 tokens with a correct engine), so there it is only
           reported; on the synthetic model it must pass too.
Uso: python tools/ref_numpy.py --gguf MODELO.gguf --dump salida.dump [--no-attn] [--no-moe]
     [--strict forced,free]
Salida: 0 si pasa, 1 si hay fallas, 2 si el dump no se puede leer o no corresponde al modelo.
"""
import argparse
import os
import sys

import numpy as np
from gguf import GGMLQuantizationType as QT
from gguf import GGUFReader
from gguf.quants import dequantize

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import moe_dump  # noqa: E402
from export_gguf import read_dims  # noqa: E402
from kquants_ref import dequant_q8_k, quantize_q8_k_ref  # noqa: E402

COS_MIN = 0.9999        # spec 10, level 2
SEL_MARGIN = 1e-4       # 8th-9th probability margin below which a different choice is a warning
W_TOL = 1e-4            # router weights, absolute
LOGIT_MARGIN = 1e-3     # top1-top2 logit margin below which a different argmax is a warning
OUT_CHUNK = 16384       # rows of `output` dequantized at a time
EXIT_INPUT = 2          # main(): dump unreadable or not matching the model (1 = level 2 failed)


def q8k(x):
    """Q8_K round trip of one vector (what the engine feeds to every K-quant matmul)."""
    x32 = np.asarray(x, dtype=np.float32)
    return dequant_q8_k(quantize_q8_k_ref(x32), x32.size)


def q8k_rows(X):
    return np.stack([q8k(r) for r in X])


def kv16(x):
    """The f16 KV cache (kv_store): k (after QK-Norm and RoPE) and v are computed in f32 and
    stored as f16, round to nearest even; attention reads them back exactly."""
    return np.asarray(x, dtype=np.float32).astype(np.float16).astype(np.float64)


def rmsnorm(x, w, eps):
    x = np.asarray(x, dtype=np.float64)
    return x / np.sqrt(np.mean(x * x, axis=-1, keepdims=True) + eps) * w


def silu(x):
    with np.errstate(over="ignore"):
        return x / (1.0 + np.exp(-x))


def softmax(x):
    e = np.exp(x - np.max(x, axis=-1, keepdims=True))
    return e / e.sum(axis=-1, keepdims=True)


def rope(x, pos, theta):
    """NeoX RoPE on (..., head_dim): rotates the halves (x1, x2) by pos * theta^(-2i/head_dim)."""
    hd = x.shape[-1]
    half = hd // 2
    ang = pos * theta ** (-2.0 * np.arange(half, dtype=np.float64) / hd)
    c, s = np.cos(ang), np.sin(ang)
    x1, x2 = x[..., :half], x[..., half:]
    return np.concatenate([x1 * c - x2 * s, x2 * c + x1 * s], axis=-1)


def topk(probs, k):
    """(indices of the k largest probs in descending order, ties -> lower index;
    margin = k-th minus (k+1)-th probability, inf when k == len(probs))."""
    order = np.argsort(-probs, kind="stable")
    margin = float(probs[order[k - 1]] - probs[order[k]]) if k < probs.size else np.inf
    return order[:k], margin


def cos(a, b):
    a = np.asarray(a, dtype=np.float64).ravel()
    b = np.asarray(b, dtype=np.float64).ravel()
    na, nb = np.linalg.norm(a), np.linalg.norm(b)
    if na == 0.0 and nb == 0.0:
        return 1.0
    if na == 0.0 or nb == 0.0:
        return 0.0
    return float(a @ b / (na * nb))


class Model:
    def __init__(self, gguf_path):
        self.reader = GGUFReader(gguf_path)
        self.d = read_dims(self.reader)
        self.t = {t.name: t for t in self.reader.tensors}

    def mat(self, name, expert=None):
        """Dequantized tensor as float64 (rows, K); `expert` selects one slice of a 3-D tensor."""
        t = self.t[name]
        data = np.asarray(t.data if expert is None else t.data[expert])
        if t.tensor_type == QT.F32:
            return data.astype(np.float64)
        return dequantize(data, t.tensor_type).astype(np.float64)

    def embed(self, tokens):
        t = self.t["token_embd.weight"]
        rows = np.asarray(t.data[np.asarray(tokens, dtype=np.int64)])
        return dequantize(rows, t.tensor_type).astype(np.float64)

    def logits(self, X):
        """X: (n, dim) final residuals -> (n, vocab) logits (output_norm, Q8_K, output)."""
        xq = q8k_rows(rmsnorm(X, self.mat("output_norm.weight"), self.d["rms_eps"]))
        t = self.t["output.weight"]
        V = int(t.data.shape[0])
        out = np.empty((X.shape[0], V))
        for r0 in range(0, V, OUT_CHUNK):
            W = dequantize(np.asarray(t.data[r0:r0 + OUT_CHUNK]), t.tensor_type).astype(np.float64)
            out[:, r0:r0 + W.shape[0]] = xq @ W.T
        return out


class Layer:
    """Lazily dequantized dense weights of one layer (experts are not cached)."""

    def __init__(self, m, l):
        self.m, self.p, self._cache = m, f"blk.{l}.", {}

    def w(self, name):
        if name not in self._cache:
            self._cache[name] = self.m.mat(self.p + name + ".weight")
        return self._cache[name]

    def expert(self, name, e):
        return self.m.mat(self.p + name + ".weight", int(e))


def attn_block(L, d, X):
    """X: (T, dim) residuals of positions 0..T-1 -> X + Wo * attention (causal)."""
    T = X.shape[0]
    H, KV, hd, eps = d["n_heads"], d["n_kv_heads"], d["head_dim"], d["rms_eps"]
    xq = q8k_rows(rmsnorm(X, L.w("attn_norm"), eps))
    q = rmsnorm((xq @ L.w("attn_q").T).reshape(T, H, hd), L.w("attn_q_norm"), eps)
    k = rmsnorm((xq @ L.w("attn_k").T).reshape(T, KV, hd), L.w("attn_k_norm"), eps)
    v = kv16((xq @ L.w("attn_v").T).reshape(T, KV, hd))
    for t in range(T):
        q[t] = rope(q[t], t, d["rope_theta"])
        k[t] = kv16(rope(k[t], t, d["rope_theta"]))
    g = H // KV
    att = np.empty((T, H, hd))
    for t in range(T):
        for h in range(H):
            s = k[: t + 1, h // g] @ q[t, h] / np.sqrt(hd)
            att[t, h] = softmax(s) @ v[: t + 1, h // g]
    return X + q8k_rows(att.reshape(T, H * hd)) @ L.w("attn_output").T


def route(L, d, X, engine_idx=None):
    """Router of the MoE block for every row of X (T, dim).
    Returns xb, idx (T, k), w (T, k), margin (T,), adopted (T,), own (T, k): adopted[t] means the
    reference took the engine's experts because its own choice (own[t]) differed with a
    margin < SEL_MARGIN."""
    k = d["n_experts_used"]
    xb = rmsnorm(X, L.w("ffn_norm"), d["rms_eps"])
    probs = softmax(xb @ L.w("ffn_gate_inp").T)
    T = X.shape[0]
    idx = np.zeros((T, k), dtype=np.int64)
    w = np.zeros((T, k))
    margin = np.zeros(T)
    adopted = np.zeros(T, dtype=bool)
    own = np.zeros((T, k), dtype=np.int64)
    for t in range(T):
        sel, margin[t] = topk(probs[t], k)
        own[t] = sel
        if engine_idx is not None and 0 <= engine_idx[t].min() and engine_idx[t].max() < probs.shape[1] \
                and set(sel.tolist()) != set(engine_idx[t].tolist()) \
                and margin[t] < SEL_MARGIN:
            sel, adopted[t] = np.asarray(engine_idx[t], dtype=np.int64), True
        idx[t] = sel
        w[t] = probs[t, sel] / probs[t, sel].sum()          # norm_topk_prob (spec 2)
    return xb, idx, w, margin, adopted, own


def moe_blocks(L, states):
    """states: dicts with X_att (T, dim), xb, idx, w. Adds X_moe = X_att + sum_i w_i * y_i,
    summed in slot order like the engine. Each expert is dequantized once for all states."""
    for s in states:
        s["xq"] = q8k_rows(s["xb"])
        s["Y"] = np.zeros((*s["idx"].shape, s["X_att"].shape[1]))
    for e in sorted({int(e) for s in states for e in s["idx"].ravel()}):
        Wg = L.expert("ffn_gate_exps", e)
        Wu = L.expert("ffn_up_exps", e)
        Wd = L.expert("ffn_down_exps", e)
        for s in states:
            for t, i in zip(*np.nonzero(s["idx"] == e)):
                x = s["xq"][t]
                s["Y"][t, i] = Wd @ q8k(silu(Wg @ x) * (Wu @ x))
    for s in states:
        X = s["X_att"].copy()
        for i in range(s["idx"].shape[1]):
            X += s["w"][:, i, None] * s["Y"][:, i]
        s["X_moe"] = X


def check_dump_header(d, dump):
    """Raise ValueError (Spanish) when the dump header does not match the model dimensions."""
    for key, mk in (("dim", "dim"), ("n_layers", "n_layers"), ("n_used", "n_experts_used"),
                    ("vocab", "vocab_size"), ("n_experts", "n_experts")):
        if int(dump[key]) != int(d[mk]):
            raise ValueError(f"el dump no corresponde al modelo: {mk} {dump[key]} != {d[mk]}")


def forward(m, tokens, attn=True, moe=True, engine=None, logits_at=None):
    """Reference forward of `tokens` at positions 0..T-1.
    attn/moe=False turn the block into the identity (to validate a partial engine).
    engine: dump from moe_dump.read() with the same tokens; adds the "forced" mode and the
    tie rule. logits_at: positions that get logits (default: where the dump has them,
    otherwise the last one).
    Returns {mode: dict(x_att (T,L,D), x_moe (T,L,D), idx (T,L,k), w (T,L,k),
    margin (T,L), adopted (T,L), logits {t: (V,)})}."""
    d = m.d
    T, Ln, D, k = len(tokens), d["n_layers"], d["dim"], d["n_experts_used"]
    if engine is not None:
        check_dump_header(d, engine)
        recs = engine["records"]
        E_att = np.stack([r["x_att"] for r in recs]).astype(np.float64)
        E_moe = np.stack([r["x_moe"] for r in recs]).astype(np.float64)
        E_idx = np.stack([r["idx"] for r in recs]).astype(np.int64)
        if logits_at is None:
            logits_at = [t for t, r in enumerate(recs) if r["logits"] is not None]
    if logits_at is None:
        logits_at = [T - 1]
    modes = ["free"] + (["forced"] if engine is not None else [])
    res = {md: dict(x_att=np.zeros((T, Ln, D)), x_moe=np.zeros((T, Ln, D)),
                    idx=np.zeros((T, Ln, k), dtype=np.int64), w=np.zeros((T, Ln, k)),
                    margin=np.full((T, Ln), np.inf), adopted=np.zeros((T, Ln), dtype=bool),
                    own=np.zeros((T, Ln, k), dtype=np.int64),
                    logits={}) for md in modes}
    x0 = m.embed(tokens)
    X = {"free": x0}
    for l in range(Ln):
        L = Layer(m, l)
        if engine is not None:
            X["forced"] = x0 if l == 0 else E_moe[:, l - 1]
        states = []
        for md in modes:
            Xa = attn_block(L, d, X[md]) if attn else X[md].copy()
            res[md]["x_att"][:, l] = Xa
            Xin = Xa if md == "free" else E_att[:, l]
            if moe:
                xb, idx, w, margin, adopted, own = route(L, d, Xin, None if engine is None else E_idx[:, l])
                r = res[md]
                r["idx"][:, l], r["w"][:, l], r["margin"][:, l] = idx, w, margin
                r["adopted"][:, l], r["own"][:, l] = adopted, own
                states.append(dict(md=md, X_att=Xin, xb=xb, idx=idx, w=w))
            else:
                res[md]["x_moe"][:, l] = Xin
        if moe:
            moe_blocks(L, states)
            for s in states:
                res[s["md"]]["x_moe"][:, l] = s["X_moe"]
        X["free"] = res["free"]["x_moe"][:, l]
    for md in modes:
        Xf = res[md]["x_moe"][:, Ln - 1] if md == "free" else E_moe[:, Ln - 1]
        if logits_at:
            lg = m.logits(Xf[logits_at])
            res[md]["logits"] = {t: lg[i] for i, t in enumerate(logits_at)}
    return res


def ref_shape(ref, axis, key="x_att"):
    for r in ref.values():
        return int(r[key].shape[axis])
    return None


def compare(dump, ref, check_moe=True, strict=None):
    """Level-2 criteria for every mode in `ref`. Returns (failures, warnings, stats):
    failures and warnings only list the modes in `strict` (default: "forced" when present,
    else "free"); stats[mode] holds, for every mode, the minimum cosines, the largest expert
    the engine used and the number of failures that mode would have (n_fail)."""
    if strict is None:
        strict = ("forced",) if "forced" in ref else ("free",)
    fails, warns, stats = [], [], {}
    recs = dump["records"]
    for key, got in (("n_layers", ref_shape(ref, 1)), ("n_used", ref_shape(ref, 2, "idx"))):
        if got is not None and int(dump[key]) != got:
            raise ValueError(f"el dump no corresponde a la referencia: {key} {dump[key]} != {got}")
    for t, rec in enumerate(recs):
        if rec["pos"] != t:
            fails.append(f"registro {t}: pos={rec['pos']}, se esperaba {t}")
    for md, r in ref.items():
        f_md, w_md = [], []
        st = dict(cos_att=1.0, cos_moe=1.0, cos_logits=1.0, max_expert=-1)
        for t, rec in enumerate(recs):
            for l in range(dump["n_layers"]):
                where = f"[{md}] token {t} capa {l}"
                c = cos(rec["x_att"][l], r["x_att"][t, l])
                st["cos_att"] = min(st["cos_att"], c)
                if not c > COS_MIN:
                    f_md.append(f"{where}: cos(x_att) = {c:.7f}")
                if check_moe:
                    e_idx = [int(e) for e in rec["idx"][l]]
                    st["max_expert"] = max(st["max_expert"], max(e_idx))
                    r_idx = [int(e) for e in r["idx"][t, l]]
                    if min(e_idx) < 0 or max(e_idx) >= dump["n_experts"]:
                        f_md.append(f"{where}: experto del motor fuera de rango {sorted(e_idx)} "
                                    f"(n_experts = {dump['n_experts']})")
                    elif r["adopted"][t, l]:
                        w_md.append(f"{where}: expertos distintos con margen {r['margin'][t, l]:.2e} "
                                    f"(motor {sorted(e_idx)}, ref {sorted(int(e) for e in r['own'][t, l])})")
                    elif set(e_idx) != set(r_idx):
                        f_md.append(f"{where}: expertos motor {sorted(e_idx)} != ref {sorted(r_idx)} "
                                    f"(margen {r['margin'][t, l]:.2e})")
                    else:
                        ew = dict(zip(e_idx, rec["w"][l].astype(np.float64)))
                        dw = max(abs(ew[e] - wr) for e, wr in zip(r_idx, r["w"][t, l]))
                        if not dw < W_TOL:
                            f_md.append(f"{where}: pesos del enrutador difieren en {dw:.2e}")
                c = cos(rec["x_moe"][l], r["x_moe"][t, l])
                st["cos_moe"] = min(st["cos_moe"], c)
                if not c > COS_MIN:
                    f_md.append(f"{where}: cos(x_moe) = {c:.7f}")
            if rec["logits"] is not None:
                if t not in r["logits"]:
                    f_md.append(f"[{md}] token {t}: el motor tiene logits y la referencia no")
                    continue
                rl = r["logits"][t]
                c = cos(rec["logits"], rl)
                st["cos_logits"] = min(st["cos_logits"], c)
                if not c > COS_MIN:
                    f_md.append(f"[{md}] token {t}: cos(logits) = {c:.7f}")
                ea, ra = int(np.argmax(rec["logits"])), int(np.argmax(rl))
                if ea != ra:
                    top2 = np.sort(rl)[-2:]
                    msg = (f"[{md}] token {t}: argmax motor {ea} != ref {ra} "
                           f"(margen ref {top2[1] - top2[0]:.2e})")
                    (w_md if top2[1] - top2[0] < LOGIT_MARGIN else f_md).append(msg)
        st["n_fail"] = len(f_md)
        stats[md] = st
        if md in strict:
            fails += f_md
            warns += w_md
    return fails, warns, stats


def main():
    ap = argparse.ArgumentParser(description="Validación nivel 2: --dump del motor contra NumPy")
    ap.add_argument("--gguf", required=True)
    ap.add_argument("--dump", required=True)
    ap.add_argument("--no-attn", action="store_true", help="la atención es la identidad")
    ap.add_argument("--no-moe", action="store_true", help="el bloque MoE es la identidad")
    ap.add_argument("--strict", default="forced", help="modos que deben pasar (forced,free)")
    a = ap.parse_args()
    strict = tuple(x for x in a.strict.split(",") if x)
    try:
        dump = moe_dump.read(a.dump)
        m = Model(a.gguf)
        tokens = [r["token"] for r in dump["records"]]
        ref = forward(m, tokens, attn=not a.no_attn, moe=not a.no_moe, engine=dump)
        fails, warns, stats = compare(dump, ref, check_moe=not a.no_moe, strict=strict)
    except (ValueError, moe_dump.DumpError) as e:
        print(f"error: {e}", file=sys.stderr)
        sys.exit(EXIT_INPUT)
    except OSError as e:
        print(f"error: no se pudo leer {e.filename}: {e.strerror}", file=sys.stderr)
        sys.exit(EXIT_INPUT)
    print(f"tokens={len(tokens)} capas={dump['n_layers']} estrictos={','.join(strict)}")
    for md, st in stats.items():
        print(f"  {md:6s} cos_min x_att={st['cos_att']:.7f} x_moe={st['cos_moe']:.7f} "
              f"logits={st['cos_logits']:.7f} experto_max={st['max_expert']} fallas={st['n_fail']}")
    for w in warns:
        print("AVISO:", w)
    for f in fails[:40]:
        print("FALLA:", f)
    print(f"{len(fails)} fallas, {len(warns)} avisos")
    sys.exit(1 if fails else 0)


if __name__ == "__main__":
    main()
