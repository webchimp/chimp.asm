"""Constants and (un)packing helpers for the .asmbin v3 container (design spec, section 4)."""
import struct

MAGIC = b"ASML"
VERSION_V3 = 3
HEADER_SIZE = 256
TT_ENTRY_SIZE = 16
FLAG_QK_NORM = 1
FLAG_NORM_TOPK_PROB = 2
TYPE_F32, TYPE_Q4_K, TYPE_Q6_K = 0, 12, 14

LAYER_TENSORS = [
    "attn_norm", "attn_q", "attn_k", "attn_v", "attn_q_norm", "attn_k_norm",
    "attn_output", "ffn_norm", "ffn_gate_inp", "ffn_gate_exps", "ffn_up_exps", "ffn_down_exps",
]

# (name, struct format, byte offset) — magic and version live at offsets 0 and 4.
HEADER_FIELDS = [
    ("dim", "I", 8), ("n_layers", "I", 12), ("n_heads", "I", 16), ("n_kv_heads", "I", 20),
    ("head_dim", "I", 24), ("vocab_size", "I", 28), ("n_experts", "I", 32),
    ("n_experts_used", "I", 36), ("expert_ff", "I", 40), ("max_seq_len", "I", 44),
    ("rms_eps", "f", 48), ("rope_theta", "f", 52), ("eos_1", "I", 56), ("eos_2", "I", 60),
    ("ht_mask", "I", 64), ("flags", "I", 68), ("off_tokenizer", "Q", 72),
    ("off_tensor_table", "Q", 80), ("off_token_embd", "Q", 88), ("token_embd_type", "I", 96),
    ("off_output", "Q", 104), ("output_type", "I", 112), ("off_output_norm", "Q", 120),
    ("file_size", "Q", 128),
]


def align64(n: int) -> int:
    return (n + 63) & ~63


def pack_header(h: dict) -> bytes:
    buf = bytearray(HEADER_SIZE)
    struct.pack_into("<4sI", buf, 0, MAGIC, VERSION_V3)
    for name, fmt, off in HEADER_FIELDS:
        struct.pack_into("<" + fmt, buf, off, h[name])
    return bytes(buf)


def read_header(buf) -> dict:
    magic, version = struct.unpack_from("<4sI", buf, 0)
    h = {"magic": magic, "version": version}
    for name, fmt, off in HEADER_FIELDS:
        h[name] = struct.unpack_from("<" + fmt, buf, off)[0]
    return h


def pack_tensor_table(table) -> bytes:
    """table[layer][slot] = (offset, type, row_bytes)."""
    return b"".join(struct.pack("<QII", *entry) for layer in table for entry in layer)


def read_tensor_table(buf, off: int, n_layers: int):
    n = len(LAYER_TENSORS)
    return [
        [struct.unpack_from("<QII", buf, off + (l * n + t) * TT_ENTRY_SIZE) for t in range(n)]
        for l in range(n_layers)
    ]
