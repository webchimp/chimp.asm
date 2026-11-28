#!/usr/bin/env python3
"""Convert a Qwen3-MoE GGUF (Q4_K / Q6_K / F32 tensors) into an .asmbin v3 file.

Quantized blocks are copied byte for byte; only the container changes.
See docs/superpowers/specs/2026-11-27-qwen3-moe-asm-design.md, section 4.
"""
import argparse
import os
import sys
import time

import numpy as np
from gguf import GGMLQuantizationType as QT
from gguf import GGUFReader

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from asmbin import (FLAG_NORM_TOPK_PROB, FLAG_QK_NORM, HEADER_SIZE, LAYER_TENSORS,  # noqa: E402
                    TT_ENTRY_SIZE, align64, pack_header, pack_tensor_table)
from asmbin_tokenizer import HT_MASK, build_tokenizer_blob, load_tokenizer_json  # noqa: E402

ARCH = "qwen3moe"
QK_K = 256
BLOCK_BYTES = {QT.Q4_K: 144, QT.Q6_K: 210}
F32_TENSORS = {"attn_norm", "attn_q_norm", "attn_k_norm", "ffn_norm", "ffn_gate_inp", "output_norm"}
EXPECT = {
    "qwen3-30b-a3b": dict(dim=2048, n_layers=48, n_heads=32, n_kv_heads=4, head_dim=128,
                          vocab_size=151936, n_experts=128, n_experts_used=8, expert_ff=768),
}


class ExportError(Exception):
    pass


def meta(reader, key):
    field = reader.get_field(key)
    if field is None:
        raise ExportError(f"falta el metadato '{key}' en el GGUF")
    return field.contents()


def read_dims(reader) -> dict:
    a = ARCH
    return dict(
        dim=int(meta(reader, f"{a}.embedding_length")),
        n_layers=int(meta(reader, f"{a}.block_count")),
        n_heads=int(meta(reader, f"{a}.attention.head_count")),
        n_kv_heads=int(meta(reader, f"{a}.attention.head_count_kv")),
        head_dim=int(meta(reader, f"{a}.attention.key_length")),
        vocab_size=len(meta(reader, "tokenizer.ggml.tokens")),
        n_experts=int(meta(reader, f"{a}.expert_count")),
        n_experts_used=int(meta(reader, f"{a}.expert_used_count")),
        expert_ff=int(meta(reader, f"{a}.expert_feed_forward_length")),
        rms_eps=float(meta(reader, f"{a}.attention.layer_norm_rms_epsilon")),
        rope_theta=float(meta(reader, f"{a}.rope.freq_base")),
        eos_1=int(meta(reader, "tokenizer.ggml.eos_token_id")),
    )


def expected_shapes(d):
    """GGUF shapes in ne order (ne0 = row length K)."""
    D, H, KV, hd = d["dim"], d["n_heads"], d["n_kv_heads"], d["head_dim"]
    E, F, V = d["n_experts"], d["expert_ff"], d["vocab_size"]
    layer = {
        "attn_norm": (D,), "attn_q": (D, H * hd), "attn_k": (D, KV * hd), "attn_v": (D, KV * hd),
        "attn_q_norm": (hd,), "attn_k_norm": (hd,), "attn_output": (H * hd, D), "ffn_norm": (D,),
        "ffn_gate_inp": (D, E), "ffn_gate_exps": (D, F, E), "ffn_up_exps": (D, F, E),
        "ffn_down_exps": (F, D, E),
    }
    glob = {"token_embd": (D, V), "output_norm": (D,), "output": (D, V)}
    return layer, glob


def row_bytes(t) -> int:
    k = int(t.shape[0])
    if t.tensor_type == QT.F32:
        return 4 * k
    if k % QK_K:
        raise ExportError(f"{t.name}: ne0={k} no es múltiplo de {QK_K}")
    return k // QK_K * BLOCK_BYTES[t.tensor_type]


def check_tensor(t, shape, short_name):
    allowed = {QT.F32} if short_name in F32_TENSORS else {QT.Q4_K, QT.Q6_K}
    if t.tensor_type not in allowed:
        want = "/".join(sorted(a.name for a in allowed))
        raise ExportError(f"{t.name}: tipo {t.tensor_type.name} no soportado (se esperaba {want})")
    got = tuple(int(x) for x in t.shape)
    if got != shape:
        raise ExportError(f"{t.name}: dims {got}, se esperaba {shape}")
    rows = int(np.prod(shape[1:], dtype=np.int64)) if len(shape) > 1 else 1
    if int(t.n_bytes) != row_bytes(t) * rows:
        raise ExportError(f"{t.name}: {t.n_bytes} bytes, se esperaban {row_bytes(t) * rows}")


def verify_tokenizer(tok, reader):
    """Every GGUF token equals tokenizer.json; ids that tokenizer.json does not define must be the
    GGUF padding "[PAD<id>]", and tokenizer.json may not define ids beyond the GGUF vocabulary."""
    gg_tokens = meta(reader, "tokenizer.ggml.tokens")
    for tid, got in enumerate(gg_tokens):
        piece = tok["id_to_piece"].get(tid, f"[PAD{tid}]")
        if got != piece:
            raise ExportError(f"tokenizer.json no coincide con el GGUF en el token {tid}: {piece!r} vs {got!r}")
    extra = [tid for tid in tok["id_to_piece"] if tid >= len(gg_tokens)]
    if extra:
        raise ExportError(f"tokenizer.json define el token {min(extra)}, fuera del vocabulario del GGUF "
                          f"({len(gg_tokens)} tokens)")
    if list(meta(reader, "tokenizer.ggml.merges")) != tok["merges"]:
        raise ExportError("las merges de tokenizer.json no coinciden con tokenizer.ggml.merges")


def export(gguf_path, tok_json, out_path, max_seq_len=8192, expect="qwen3-30b-a3b"):
    t0 = time.time()
    reader = GGUFReader(gguf_path)
    arch = meta(reader, "general.architecture")
    if arch != ARCH:
        raise ExportError(f"arquitectura '{arch}', se esperaba '{ARCH}'")
    d = read_dims(reader)
    if expect != "none":
        for k, v in EXPECT[expect].items():
            if d[k] != v:
                raise ExportError(f"{k}={d[k]}, se esperaba {v} para {expect}")

    tok = load_tokenizer_json(tok_json)
    verify_tokenizer(tok, reader)
    eos_2 = tok["special"].get("<|endoftext|>")
    if eos_2 is None:
        raise ExportError("tokenizer.json no define <|endoftext|>")

    tensors = {t.name: t for t in reader.tensors}
    layer_shapes, glob_shapes = expected_shapes(d)

    def get(name):
        if name not in tensors:
            raise ExportError(f"falta el tensor {name}")
        return tensors[name]

    order = []
    for g in ("token_embd", "output_norm", "output"):
        t = get(f"{g}.weight")
        check_tensor(t, glob_shapes[g], g)
        order.append(t)
    for l in range(d["n_layers"]):
        for n in LAYER_TENSORS:
            t = get(f"blk.{l}.{n}.weight")
            check_tensor(t, layer_shapes[n], n)
            order.append(t)

    tok_blob = build_tokenizer_blob(tok_json, d["vocab_size"])
    off_tok = HEADER_SIZE
    off_tt = align64(off_tok + len(tok_blob))
    cur = align64(off_tt + d["n_layers"] * len(LAYER_TENSORS) * TT_ENTRY_SIZE)
    offsets = {}
    for t in order:
        offsets[t.name] = cur
        cur = align64(cur + int(t.n_bytes))
    file_size = cur

    table = []
    for l in range(d["n_layers"]):
        row = []
        for n in LAYER_TENSORS:
            t = tensors[f"blk.{l}.{n}.weight"]
            row.append((offsets[t.name], int(t.tensor_type), row_bytes(t)))
        table.append(row)

    hdr = dict(d, max_seq_len=max_seq_len, eos_2=eos_2, ht_mask=HT_MASK,
               flags=FLAG_QK_NORM | FLAG_NORM_TOPK_PROB, off_tokenizer=off_tok,
               off_tensor_table=off_tt, off_token_embd=offsets["token_embd.weight"],
               token_embd_type=int(tensors["token_embd.weight"].tensor_type),
               off_output=offsets["output.weight"],
               output_type=int(tensors["output.weight"].tensor_type),
               off_output_norm=offsets["output_norm.weight"], file_size=file_size)

    tmp = out_path + ".tmp"
    try:
        with open(tmp, "wb") as f:
            f.write(pack_header(hdr))
            f.write(tok_blob)
            f.seek(off_tt)
            f.write(pack_tensor_table(table))
            for t in order:
                f.seek(offsets[t.name])
                f.write(memoryview(np.ascontiguousarray(t.data)).cast("B"))
            f.truncate(file_size)
        os.replace(tmp, out_path)
    except BaseException:
        if os.path.exists(tmp):
            os.remove(tmp)
        raise

    n_q6 = sum(1 for t in order if t.tensor_type == QT.Q6_K)
    print(f"  Capas        : {d['n_layers']}  dim={d['dim']}  expertos={d['n_experts']} (usa {d['n_experts_used']})")
    print(f"  Tensores     : {len(order)} ({n_q6} en Q6_K)")
    print(f"  off_tokenizer: {off_tok:,}   off_tabla: {off_tt:,}")
    print(f"  Tamaño total : {file_size:,} bytes ({file_size / 2**30:.2f} GiB)")
    print(f"  Tiempo       : {time.time() - t0:.1f} s")


def main():
    ap = argparse.ArgumentParser(description="GGUF Qwen3-MoE (Q4_K_M) -> .asmbin v3")
    ap.add_argument("--gguf", required=True)
    ap.add_argument("--tokenizer", required=True, help="tokenizer.json del modelo")
    ap.add_argument("--out", required=True)
    ap.add_argument("--max-seq-len", type=int, default=8192)
    ap.add_argument("--expect", default="qwen3-30b-a3b", choices=[*EXPECT, "none"])
    a = ap.parse_args()
    try:
        export(a.gguf, a.tokenizer, a.out, a.max_seq_len, a.expect)
    except ExportError as e:
        print(f"ERROR: {e}", file=sys.stderr)
        sys.exit(1)


if __name__ == "__main__":
    main()
