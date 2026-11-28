"""Tiny synthetic Qwen3-MoE GGUF + tokenizer.json for converter and loader tests."""
import json
import os

import numpy as np
from gguf import GGMLQuantizationType as QT
from gguf import GGUFWriter

from asmbin_tokenizer import bytes_to_unicode

DIMS = dict(dim=256, n_layers=2, n_heads=2, n_kv_heads=1, head_dim=128,
            n_experts=4, n_experts_used=2, expert_ff=256)
MERGES = [("h", "e"), ("l", "l"), ("he", "ll"), ("hell", "o")]
SPECIAL = ["<|endoftext|>", "<|im_start|>", "<|im_end|>"]   # ids 260, 261, 262
VOCAB_SIZE = 264                                            # 256 bytes + 4 merges + 3 special + 1 pad
EOS_ID = 262
BLOCK = {QT.Q4_K: 144, QT.Q6_K: 210}


def _tokenizer(path, bad_token):
    b2u = bytes_to_unicode()
    vocab = {b2u[b]: b for b in range(256)}
    for i, (a, b) in enumerate(MERGES):
        vocab[a + b] = 256 + i
    added = [{"id": 260 + i, "content": s, "special": True} for i, s in enumerate(SPECIAL)]
    with open(path, "w", encoding="utf-8") as f:
        json.dump({"model": {"type": "BPE", "vocab": vocab,
                             "merges": [f"{a} {b}" for a, b in MERGES]},
                   "added_tokens": added}, f, ensure_ascii=False)
    id_to_piece = {v: k for k, v in vocab.items()}
    for at in added:
        id_to_piece[at["id"]] = at["content"]
    tokens = [id_to_piece.get(i, f"[PAD{i}]") for i in range(VOCAB_SIZE)]
    if bad_token:
        tokens[65] = "Z"          # token 65 is "A" in tokenizer.json
    return tokens


def _qbytes(rng, qtype, k, lead_shape):
    return rng.integers(0, 256, size=(*lead_shape, k // 256 * BLOCK[qtype]), dtype=np.uint8)


def make_synthetic(dirpath, bad_type=False, bad_token=False):
    """Returns dict(gguf=path, tokenizer=path, raw={name: bytes}, types={name: QT})."""
    rng = np.random.default_rng(7)
    D, L, H, KV, hd = DIMS["dim"], DIMS["n_layers"], DIMS["n_heads"], DIMS["n_kv_heads"], DIMS["head_dim"]
    E, EU, F = DIMS["n_experts"], DIMS["n_experts_used"], DIMS["expert_ff"]
    tok_path = os.path.join(dirpath, "tokenizer.json")
    gguf_path = os.path.join(dirpath, "synthetic.gguf")
    tokens = _tokenizer(tok_path, bad_token)

    w = GGUFWriter(gguf_path, "qwen3moe")
    w.add_uint32("qwen3moe.block_count", L)
    w.add_uint32("qwen3moe.embedding_length", D)
    w.add_uint32("qwen3moe.attention.head_count", H)
    w.add_uint32("qwen3moe.attention.head_count_kv", KV)
    w.add_uint32("qwen3moe.attention.key_length", hd)
    w.add_uint32("qwen3moe.expert_count", E)
    w.add_uint32("qwen3moe.expert_used_count", EU)
    w.add_uint32("qwen3moe.expert_feed_forward_length", F)
    w.add_float32("qwen3moe.attention.layer_norm_rms_epsilon", 1e-6)
    w.add_float32("qwen3moe.rope.freq_base", 1e6)
    w.add_array("tokenizer.ggml.tokens", tokens)
    w.add_array("tokenizer.ggml.merges", [f"{a} {b}" for a, b in MERGES])
    w.add_uint32("tokenizer.ggml.eos_token_id", EOS_ID)

    raw, types = {}, {}

    def add_q(name, qtype, k, lead_shape):
        arr = _qbytes(rng, qtype, k, lead_shape)
        w.add_tensor(name, arr, raw_dtype=qtype)
        raw[name], types[name] = arr.tobytes(), qtype

    def add_f32(name, np_shape):
        arr = rng.normal(1.0, 0.1, size=np_shape).astype(np.float32)
        w.add_tensor(name, arr)
        raw[name], types[name] = arr.tobytes(), QT.F32

    add_q("token_embd.weight", QT.Q4_K, D, (VOCAB_SIZE,))
    add_f32("output_norm.weight", (D,))
    add_q("output.weight", QT.Q6_K, D, (VOCAB_SIZE,))
    for l in range(L):
        p = f"blk.{l}."
        add_f32(p + "attn_norm.weight", (D,))
        if bad_type and l == 0:
            arr = rng.normal(size=(H * hd, D)).astype(np.float16)
            w.add_tensor(p + "attn_q.weight", arr)
            raw[p + "attn_q.weight"], types[p + "attn_q.weight"] = arr.tobytes(), QT.F16
        else:
            add_q(p + "attn_q.weight", QT.Q4_K, D, (H * hd,))
        add_q(p + "attn_k.weight", QT.Q4_K, D, (KV * hd,))
        add_q(p + "attn_v.weight", QT.Q6_K if l == 0 else QT.Q4_K, D, (KV * hd,))
        add_f32(p + "attn_q_norm.weight", (hd,))
        add_f32(p + "attn_k_norm.weight", (hd,))
        add_q(p + "attn_output.weight", QT.Q4_K, H * hd, (D,))
        add_f32(p + "ffn_norm.weight", (D,))
        add_f32(p + "ffn_gate_inp.weight", (E, D))
        add_q(p + "ffn_gate_exps.weight", QT.Q4_K, D, (E, F))
        add_q(p + "ffn_up_exps.weight", QT.Q4_K, D, (E, F))
        add_q(p + "ffn_down_exps.weight", QT.Q4_K if l == 0 else QT.Q6_K, F, (E, D))

    w.write_header_to_file()
    w.write_kv_data_to_file()
    w.write_tensors_to_file()
    w.close()
    return {"gguf": gguf_path, "tokenizer": tok_path, "raw": raw, "types": types}
