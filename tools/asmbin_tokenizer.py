"""Tokenizer blob for .asmbin files (from scripts/export_weights.py of llm.asm) plus Python
re-implementations of the engine tokenizer used as test oracles: the greedy lowest-rank BPE of
shared/tokenizer.asm (encode_like_asm) and the Qwen2 pre-tokenizer of moe/pretok.asm (encode_qwen)."""
import json
import struct
import unicodedata
from functools import lru_cache

import numpy as np

from asmbin import align64

TOK_HEADER_SIZE = 64
HT_BITS = 19
HT_SIZE = 1 << HT_BITS
HT_MASK = HT_SIZE - 1
FIB_MULT = 0x9E3779B97F4A7C15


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


@lru_cache(maxsize=4)
def _bpe_tables(tok_json_path: str):
    with open(tok_json_path, "r", encoding="utf-8") as f:
        tj = json.load(f)
    vocab = tj["model"]["vocab"]
    b2u = bytes_to_unicode()
    ranks = {}
    for rank, m in enumerate(tj["model"]["merges"]):
        a, b = m if isinstance(m, list) else m.split(" ")
        ranks.setdefault((vocab[a], vocab[b]), (rank, vocab[a + b]))
    return [vocab[b2u[b]] for b in range(256)], ranks


def encode_like_asm(tok_json_path: str, text: str) -> list:
    """Same algorithm as tok_encode_bpe on the whole text (no pre-tokenizer): map bytes to
    base tokens, then repeatedly merge the adjacent pair with the lowest rank (leftmost wins
    ties) until no pair is mergeable."""
    byte_tok, ranks = _bpe_tables(tok_json_path)
    data = text if isinstance(text, bytes) else text.encode("utf-8", "surrogatepass")
    toks = [byte_tok[b] for b in data]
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


# White_Space property of Unicode (the \s of the Qwen2 regex)
_WS = {chr(c) for c in (9, 10, 11, 12, 13, 32, 0x85, 0xA0, 0x1680, 0x2028, 0x2029, 0x202F, 0x205F,
                        0x3000, *range(0x2000, 0x200B))}


def _is_l(c):
    return unicodedata.category(c)[0] == "L"


def _is_n(c):
    return unicodedata.category(c)[0] == "N"


def _is_other(c):
    return not (c in _WS or _is_l(c) or _is_n(c))


def _chunk_end(t, i):
    r"""End of the regex match at i, alternatives in order:
    (?i:'s|'t|'re|'ve|'m|'ll|'d)|[^\r\n\p{L}\p{N}]?\p{L}+|\p{N}| ?[^\s\p{L}\p{N}]+[\r\n]*
    |\s*[\r\n]+|\s+(?!\S)|\s+"""
    n, c = len(t), t[i]
    if c == "'":
        for suf in ("s", "t", "re", "ve", "m", "ll", "d"):
            got = t[i + 1 : i + 1 + len(suf)]
            if got.isascii() and got.lower() == suf:
                return i + 1 + len(suf)
    j = i
    if c not in "\r\n" and not _is_l(c) and not _is_n(c) and i + 1 < n and _is_l(t[i + 1]):
        j = i + 1
    if _is_l(t[j]):
        while j < n and _is_l(t[j]):
            j += 1
        return j
    if _is_n(c):
        return i + 1
    j = i + 1 if c == " " and i + 1 < n and _is_other(t[i + 1]) else i
    if _is_other(t[j]):
        while j < n and _is_other(t[j]):
            j += 1
        while j < n and t[j] in "\r\n":
            j += 1
        return j
    j = i
    while j < n and t[j] in _WS:
        j += 1
    k = max(t.rfind("\r", i, j), t.rfind("\n", i, j))
    if k >= 0:
        return k + 1                    # \s*[\r\n]+
    if j == n or j - i == 1:
        return j                        # \s+(?!\S) at the end, or \s+
    return j - 1                        # \s+(?!\S): the last space goes with the next chunk


def qwen_pretokenize(text: str) -> list:
    """Chunks of the Qwen2 pre-tokenizer (llama.cpp tokenizer.ggml.pre = "qwen2")."""
    out, i = [], 0
    while i < len(text):
        j = _chunk_end(text, i)
        out.append(text[i:j])
        i = j
    return out


def utf8_code_points(data: bytes) -> list:
    """(code point, bytes it takes in `data`) per code point, decoded as llama.cpp's
    unicode_cpts_from_utf8 does (b12818, checked with llama-tokenize): a lead byte C0-DF / E0-EF /
    F0-F7 followed by 1 / 2 / 3 continuation bytes is one code point if the value is not overlong
    (>= 0x80 / 0x800 / 0x10000) and is <= 0x10FFFF (surrogates D800-DFFF are accepted). Anything
    else (stray continuation byte, F8-FF, truncated or overlong sequence, > 0x10FFFF) is an
    invalid sequence of exactly one byte, replaced by U+FFFD; decoding resumes at the next byte."""
    out, i, n = [], 0, len(data)
    while i < n:
        b = data[i]
        if b < 0x80:
            out.append((chr(b), 1))
            i += 1
            continue
        k, cp, low = ((2, b & 0x1F, 0x80) if 0xC0 <= b < 0xE0 else (3, b & 0x0F, 0x800) if 0xE0 <= b < 0xF0
                      else (4, b & 0x07, 0x10000) if 0xF0 <= b < 0xF8 else (0, 0, 0))
        if k and i + k <= n and all(data[i + j] & 0xC0 == 0x80 for j in range(1, k)):
            for j in range(1, k):
                cp = cp << 6 | data[i + j] & 0x3F
            if low <= cp <= 0x10FFFF:
                out.append((chr(cp), k))
                i += k
                continue
        out.append((chr(0xFFFD), 1))
        i += 1
    return out


def utf8_decode_llama(data: bytes) -> str:
    """`data` as text, each invalid UTF-8 sequence (one byte) replaced by U+FFFD (as llama.cpp)."""
    return "".join(c for c, _ in utf8_code_points(data))


def encode_qwen(tok_json_path: str, text) -> list:
    """What tok_encode (moe/pretok.asm) returns: BPE of every pre-tokenizer chunk. `text` may be
    bytes: then invalid UTF-8 becomes U+FFFD first (utf8_decode_llama), as in llama.cpp."""
    if isinstance(text, bytes):
        text = utf8_decode_llama(text)
    return [t for chunk in qwen_pretokenize(text) for t in encode_like_asm(tok_json_path, chunk)]


def special_tokens(tok_json_path: str) -> dict:
    """{bytes: id} of the special tokens that --serve parses in text (moe/special.asm): the
    added tokens of tokenizer.json. In Qwen3 they are ids 151643-151668, the CONTROL and
    USER_DEFINED tokens of the GGUF."""
    with open(tok_json_path, "r", encoding="utf-8") as f:
        tj = json.load(f)
    return {at["content"].encode("utf-8"): at["id"] for at in tj.get("added_tokens", [])}


def encode_special(tok_json_path: str, text) -> list:
    """What tok_encode_special (moe/special.asm, FEED / TOKENIZE of --serve) returns, like
    llama.cpp's tokenize with parse_special: every special token in the text becomes its id
    (leftmost first, the longest one at a position), and each piece between them goes through
    encode_qwen on its own. `text` may be bytes (invalid UTF-8 included)."""
    data = text if isinstance(text, bytes) else text.encode("utf-8", "surrogatepass")
    spec = special_tokens(tok_json_path)
    out, i, start = [], 0, 0
    while i < len(data):
        best = max((s for s in spec if data.startswith(s, i)), key=len, default=None)
        if best is None:
            i += 1
            continue
        if start < i:
            out += encode_qwen(tok_json_path, data[start:i])
        out.append(spec[best])
        i += len(best)
        start = i
    if start < len(data):
        out += encode_qwen(tok_json_path, data[start:])
    return out


def encode_marked(tok_json_path: str, data: bytes) -> list:
    """What tok_encode_special in marked mode (moe/special.asm, MFEED / MTOKENIZE of --serve)
    returns: a special token's text becomes its id only when a single 0x00 byte comes right before
    it; that 0x00 is consumed. The longest special token after the marker wins. A special token's
    text without the marker, and a 0x00 not followed by one, are ordinary text. The text between
    marked special tokens goes through encode_qwen piece by piece, as in encode_special, so with
    every special token marked (and no other special text) the ids are those of encode_special
    of the text without the markers."""
    spec = special_tokens(tok_json_path)
    out, i, start, n = [], 0, 0, len(data)
    while i < n:
        if data[i] != 0:
            i += 1
            continue
        best = max((s for s in spec if data.startswith(s, i + 1)), key=len, default=None)
        if best is None:
            i += 1
            continue
        if start < i:
            out += encode_qwen(tok_json_path, data[start:i])
        out.append(spec[best])
        i += 1 + len(best)
        start = i
    if start < n:
        out += encode_qwen(tok_json_path, data[start:])
    return out
