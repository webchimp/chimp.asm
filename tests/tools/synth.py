"""Tiny synthetic Qwen3-MoE GGUF + tokenizer.json for converter and loader tests."""
import json
import os

import numpy as np
from gguf import GGMLQuantizationType as QT
from gguf import GGUFWriter

from asmbin_tokenizer import bytes_to_unicode
from kquants_ref import centered_q4_k_rows, centered_q6_k_rows

DIMS = dict(dim=256, n_layers=2, n_heads=2, n_kv_heads=1, head_dim=128,
            n_experts=4, n_experts_used=2, expert_ff=256)
# Forward-pass model: K dims multiple of 256, GQA 4/2, 16 experts (4 used).
FWD_DIMS = dict(dim=256, n_layers=3, n_heads=4, n_kv_heads=2, head_dim=64,
                n_experts=16, n_experts_used=4, expert_ff=256)
# Second forward model, non-square: q_dim = 512 > dim, GQA ratio 4, expert_ff = 3 Q8_K blocks,
# odd n_experts_used. Swapping dim / q_dim / expert_ff anywhere breaks shapes or level 2.
FWD_DIMS2 = dict(dim=256, n_layers=3, n_heads=8, n_kv_heads=2, head_dim=64,
                 n_experts=12, n_experts_used=3, expert_ff=768)
MERGES = [("h", "e"), ("l", "l"), ("he", "ll"), ("hell", "o")]
SPECIAL = ["<|endoftext|>", "<|im_start|>", "<|im_end|>", "<think>", "</think>"]   # ids 260-264
VOCAB_SIZE = 266                            # 256 bytes + 4 merges + 5 special + 1 pad
PLAN2_VOCAB = 264                           # rows drawn as in Plan 2 (make_forward_model)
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


def _writer(gguf_path, d, tokens, llama_keys=False):
    w = GGUFWriter(gguf_path, "qwen3moe")
    if llama_keys:                          # what llama.cpp also needs to load the file
        w.add_uint32("qwen3moe.context_length", 4096)
        w.add_uint32("qwen3moe.feed_forward_length", d["expert_ff"])
        w.add_uint32("qwen3moe.attention.value_length", d["head_dim"])
        w.add_string("tokenizer.ggml.model", "gpt2")
        w.add_string("tokenizer.ggml.pre", "qwen2")
    w.add_uint32("qwen3moe.block_count", d["n_layers"])
    w.add_uint32("qwen3moe.embedding_length", d["dim"])
    w.add_uint32("qwen3moe.attention.head_count", d["n_heads"])
    w.add_uint32("qwen3moe.attention.head_count_kv", d["n_kv_heads"])
    w.add_uint32("qwen3moe.attention.key_length", d["head_dim"])
    w.add_uint32("qwen3moe.expert_count", d["n_experts"])
    w.add_uint32("qwen3moe.expert_used_count", d["n_experts_used"])
    w.add_uint32("qwen3moe.expert_feed_forward_length", d["expert_ff"])
    w.add_float32("qwen3moe.attention.layer_norm_rms_epsilon", 1e-6)
    w.add_float32("qwen3moe.rope.freq_base", 1e6)
    w.add_array("tokenizer.ggml.tokens", tokens)
    w.add_array("tokenizer.ggml.merges", [f"{a} {b}" for a, b in MERGES])
    w.add_uint32("tokenizer.ggml.eos_token_id", EOS_ID)
    return w


def make_synthetic(dirpath, bad_type=False, bad_token=False):
    """Returns dict(gguf=path, tokenizer=path, raw={name: bytes}, types={name: QT})."""
    rng = np.random.default_rng(7)
    D, L, H, KV, hd = DIMS["dim"], DIMS["n_layers"], DIMS["n_heads"], DIMS["n_kv_heads"], DIMS["head_dim"]
    E, EU, F = DIMS["n_experts"], DIMS["n_experts_used"], DIMS["expert_ff"]
    tok_path = os.path.join(dirpath, "tokenizer.json")
    gguf_path = os.path.join(dirpath, "synthetic.gguf")
    tokens = _tokenizer(tok_path, bad_token)

    w = _writer(gguf_path, DIMS, tokens)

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


def make_forward_model(dirpath, seed=11, dims=FWD_DIMS, llama_keys=False):
    """Well-conditioned tiny Qwen3-MoE for forward-pass tests: real Q4_K / Q6_K / F32 tensors
    with ~zero-mean weights of std ~1/sqrt(K), so every block keeps activations O(1).
    attn_v and ffn_down_exps alternate Q6_K / Q4_K between layers.
    Returns dict(gguf=path, tokenizer=path, dims=dims)."""
    d = dims
    rng = np.random.default_rng(seed)
    rng_extra = np.random.default_rng(seed + 1000)
    D, L, H, KV, hd = d["dim"], d["n_layers"], d["n_heads"], d["n_kv_heads"], d["head_dim"]
    E, F = d["n_experts"], d["expert_ff"]
    tok_path = os.path.join(dirpath, "tokenizer.json")
    gguf_path = os.path.join(dirpath, "forward.gguf")
    w = _writer(gguf_path, d, _tokenizer(tok_path, False), llama_keys)

    def add_q(name, qtype, k, lead_shape, sigma):
        gen = centered_q4_k_rows if qtype == QT.Q4_K else centered_q6_k_rows
        nrows = int(np.prod(lead_shape))
        if name in ("token_embd.weight", "output.weight"):
            # rows of <think> / </think> come from their own generator, so every other
            # weight keeps the draws of Plan 2 (whose free-mode level 2 passes strictly)
            raw = gen(rng, PLAN2_VOCAB, k, sigma) + gen(rng_extra, nrows - PLAN2_VOCAB, k, sigma)
        else:
            raw = gen(rng, nrows, k, sigma)
        arr = np.frombuffer(raw, dtype=np.uint8).reshape(*lead_shape, -1)
        w.add_tensor(name, arr, raw_dtype=qtype)

    def add_f32(name, shape, mean, std):
        w.add_tensor(name, rng.normal(mean, std, size=shape).astype(np.float32))

    add_q("token_embd.weight", QT.Q4_K, D, (VOCAB_SIZE,), 1.0)
    add_f32("output_norm.weight", (D,), 1.0, 0.1)
    add_q("output.weight", QT.Q6_K, D, (VOCAB_SIZE,), D ** -0.5)
    for l in range(L):
        p = f"blk.{l}."
        q6_v = l % 2 == 0
        add_f32(p + "attn_norm.weight", (D,), 1.0, 0.1)
        add_q(p + "attn_q.weight", QT.Q4_K, D, (H * hd,), D ** -0.5)
        add_q(p + "attn_k.weight", QT.Q4_K, D, (KV * hd,), D ** -0.5)
        add_q(p + "attn_v.weight", QT.Q6_K if q6_v else QT.Q4_K, D, (KV * hd,), D ** -0.5)
        add_f32(p + "attn_q_norm.weight", (hd,), 1.0, 0.1)
        add_f32(p + "attn_k_norm.weight", (hd,), 1.0, 0.1)
        add_q(p + "attn_output.weight", QT.Q4_K, H * hd, (D,), (H * hd) ** -0.5)
        add_f32(p + "ffn_norm.weight", (D,), 1.0, 0.1)
        add_f32(p + "ffn_gate_inp.weight", (E, D), 0.0, 2.0 * D ** -0.5)
        add_q(p + "ffn_gate_exps.weight", QT.Q4_K, D, (E, F), D ** -0.5)
        add_q(p + "ffn_up_exps.weight", QT.Q4_K, D, (E, F), D ** -0.5)
        add_q(p + "ffn_down_exps.weight", QT.Q4_K if q6_v else QT.Q6_K, F, (E, D), F ** -0.5)

    w.write_header_to_file()
    w.write_kv_data_to_file()
    w.write_tensors_to_file()
    w.close()
    return {"gguf": gguf_path, "tokenizer": tok_path, "dims": d}
