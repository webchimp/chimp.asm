"""Tokenizer blob for .asmbin files (copied from scripts/export_weights.py) plus a Python
re-implementation of shared/tokenizer.asm's greedy lowest-rank BPE, used as a test oracle."""
import json
import struct

import numpy as np

TOK_HEADER_SIZE = 64
HT_BITS = 19
HT_SIZE = 1 << HT_BITS
HT_MASK = HT_SIZE - 1
FIB_MULT = 0x9E3779B97F4A7C15


def align64(n: int) -> int:
    return (n + 63) & ~63


def bytes_to_unicode():
    bs = (
        list(range(ord("!"), ord("~") + 1))
        + list(range(ord("¡"), ord("¬") + 1))
        + list(range(ord("®"), ord("ÿ") + 1))
    )
    cs = bs[:]
    n = 0
    for b in range(256):
        if b not in bs:
            bs.append(b)
            cs.append(256 + n)
            n += 1
    return dict(zip(bs, [chr(c) for c in cs]))


def _token_raw(tj, vocab_size: int) -> list:
    """Raw bytes of every token id of a parsed tokenizer.json (b"" for unused ids)."""
    u2b = {v: k for k, v in bytes_to_unicode().items()}
    tok_raw = [b""] * vocab_size
    for piece, tid in tj["model"]["vocab"].items():
        if tid < vocab_size:
            tok_raw[tid] = bytes(u2b[ch] for ch in piece)
    for at in tj.get("added_tokens", []):
        if at["id"] < vocab_size:
            tok_raw[at["id"]] = at["content"].encode("utf-8")
    return tok_raw


def token_byte_table(tok_json_path: str, vocab_size: int) -> list:
    """What tok_write_stdout prints for each token id."""
    with open(tok_json_path, "r", encoding="utf-8") as f:
        return _token_raw(json.load(f), vocab_size)


def build_tokenizer_blob(tok_json_path: str, vocab_size: int) -> bytes:
    with open(tok_json_path, "r", encoding="utf-8") as f:
        tj = json.load(f)

    vocab = tj["model"]["vocab"]
    merges = tj["model"]["merges"]

    b2u = bytes_to_unicode()

    byte_to_tok = np.array([vocab[b2u[b]] for b in range(256)], dtype=np.uint32)

    tok_raw = _token_raw(tj, vocab_size)

    tok_offsets = np.zeros(vocab_size + 1, dtype=np.uint32)
    chunks = []
    cur = 0
    for tid in range(vocab_size):
        b = tok_raw[tid]
        tok_offsets[tid] = cur
        chunks.append(b)
        cur += len(b)
    tok_offsets[vocab_size] = cur
    tok_bytes = b"".join(chunks)

    ht_keys = np.zeros(HT_SIZE, dtype=np.uint64)
    ht_merged = np.zeros(HT_SIZE, dtype=np.uint32)
    ht_rank = np.full(HT_SIZE, 0xFFFFFFFF, dtype=np.uint32)

    max_probe = 0
    total_probes = 0
    for rank, m in enumerate(merges):
        if isinstance(m, list):
            a, b = m[0], m[1]
        else:
            a, b = m.split(" ")
        ia = vocab[a]
        ib = vocab[b]
        ic = vocab[a + b]
        key = (ia << 32) | ib
        slot = ((key * FIB_MULT) & 0xFFFFFFFFFFFFFFFF) >> (64 - HT_BITS)
        probes = 1
        while ht_rank[slot] != 0xFFFFFFFF:
            slot = (slot + 1) & HT_MASK
            probes += 1
        ht_keys[slot] = key
        ht_merged[slot] = ic
        ht_rank[slot] = rank
        total_probes += probes
        if probes > max_probe:
            max_probe = probes

    print(
        f"Tokenizer: {len(merges)} merges in {HT_SIZE} slots "
        f"(load={len(merges)/HT_SIZE:.3f}, avg_probe={total_probes/max(len(merges), 1):.2f}, max_probe={max_probe}), "
        f"tok_bytes={len(tok_bytes):,} B"
    )

    ht_dtype = np.dtype([("key", "<u8"), ("merged_id", "<u4"), ("rank", "<u4")])
    ht_arr = np.empty(HT_SIZE, dtype=ht_dtype)
    ht_arr["key"] = ht_keys
    ht_arr["merged_id"] = ht_merged
    ht_arr["rank"] = ht_rank
    ht_bytes = ht_arr.tobytes()

    off_byte_to_tok = TOK_HEADER_SIZE
    off_tok_offsets = align64(off_byte_to_tok + byte_to_tok.nbytes)
    off_tok_bytes = align64(off_tok_offsets + tok_offsets.nbytes)
    off_merge_ht = align64(off_tok_bytes + len(tok_bytes))
    total_tok_size = align64(off_merge_ht + len(ht_bytes))

    buf = bytearray(total_tok_size)
    struct.pack_into("<QQQQ", buf, 0, off_byte_to_tok, off_tok_offsets, off_tok_bytes, off_merge_ht)
    buf[off_byte_to_tok : off_byte_to_tok + byte_to_tok.nbytes] = byte_to_tok.tobytes()
    buf[off_tok_offsets : off_tok_offsets + tok_offsets.nbytes] = tok_offsets.tobytes()
    buf[off_tok_bytes : off_tok_bytes + len(tok_bytes)] = tok_bytes
    buf[off_merge_ht : off_merge_ht + len(ht_bytes)] = ht_bytes
    return bytes(buf)


def _merge_str(m) -> str:
    return " ".join(m) if isinstance(m, list) else m


def load_tokenizer_json(path: str) -> dict:
    with open(path, "r", encoding="utf-8") as f:
        tj = json.load(f)
    vocab = tj["model"]["vocab"]
    id_to_piece = {tid: piece for piece, tid in vocab.items()}
    special = {}
    for at in tj.get("added_tokens", []):
        id_to_piece[at["id"]] = at["content"]
        special[at["content"]] = at["id"]
    merges = [_merge_str(m) for m in tj["model"]["merges"]]
    return {"id_to_piece": id_to_piece, "merges": merges, "special": special}


def encode_like_asm(tok_json_path: str, text: str) -> list:
    """Same algorithm as tok_encode_bpe: map bytes to base tokens, then repeatedly merge the
    adjacent pair with the lowest rank (leftmost wins ties) until no pair is mergeable."""
    with open(tok_json_path, "r", encoding="utf-8") as f:
        tj = json.load(f)
    vocab = tj["model"]["vocab"]
    b2u = bytes_to_unicode()
    ranks = {}
    for rank, m in enumerate(tj["model"]["merges"]):
        a, b = m if isinstance(m, list) else m.split(" ")
        ranks.setdefault((vocab[a], vocab[b]), (rank, vocab[a + b]))
    toks = [vocab[b2u[b]] for b in text.encode("utf-8")]
    while len(toks) >= 2:
        best = None
        for i in range(len(toks) - 1):
            hit = ranks.get((toks[i], toks[i + 1]))
            if hit is not None and (best is None or hit[0] < best[0]):
                best = (hit[0], i, hit[1])
        if best is None:
            break
        _, i, merged = best
        toks[i : i + 2] = [merged]
    return toks
