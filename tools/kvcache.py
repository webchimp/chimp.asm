"""FNV-1a 64, model identity and the .kvc prefix-cache file of asm-moe (prefill spec, section 10). Oracle for
moe/kvfile.asm: the same bytes in the same order."""
import os
import struct

from asmbin import HEADER_SIZE, read_header, read_tensor_table

FNV_OFFSET = 0xCBF29CE484222325
FNV_PRIME = 0x100000001B3
MASK64 = (1 << 64) - 1

MAGIC = b"CKVC"
VERSION = 1
HDR = 4096
# offset -> (name, struct format) of the .kvc header (prefill spec 10.3)
HEADER_FIELDS = [
    ("model", "Q", 8), ("asmbin_size", "Q", 16), ("kvfmt", "I", 24), ("n_layers", "I", 28),
    ("n_kv_heads", "I", 32), ("head_dim", "I", 36), ("vocab", "I", 40), ("elem", "I", 44), ("count", "Q", 48),
    ("ids_hash", "Q", 56), ("off_ids", "Q", 64), ("off_k", "Q", 72), ("off_v", "Q", 80), ("file_size", "Q", 88),
]


def fnv1a64(data, h=FNV_OFFSET):
    for b in bytes(data):
        h ^= b
        h = (h * FNV_PRIME) & MASK64
    return h


def ids_hash(ids):
    return fnv1a64(struct.pack(f"<{len(ids)}I", *ids))


def model_identity(path):
    """FNV-1a 64 of: the 256-byte header, the whole tensor table, the first min(64, size - offset) bytes of every
    tensor (table order, then token_embd, output, output_norm) and the last min(4096, size) bytes of the file."""
    size = os.path.getsize(path)
    with open(path, "rb") as f:
        hdr = f.read(HEADER_SIZE)
        h = read_header(hdr)
        f.seek(h["off_tensor_table"])
        tt = f.read(h["n_layers"] * 12 * 16)
        x = fnv1a64(tt, fnv1a64(hdr))
        table = read_tensor_table(tt, 0, h["n_layers"])
        offs = [e[0] for layer in table for e in layer] + [h["off_token_embd"], h["off_output"], h["off_output_norm"]]
        for o in offs:
            f.seek(o)
            x = fnv1a64(f.read(min(64, size - o)), x)
        tail = min(4096, size)
        f.seek(size - tail)
        x = fnv1a64(f.read(tail), x)
    return x


def align4096(n):
    return (n + 4095) & ~4095


def pack_header(f):
    """4096-byte header from the fields (magic and version fixed); bytes 96..103 = FNV-1a 64 of bytes 0..95."""
    buf = bytearray(HDR)
    struct.pack_into("<4sI", buf, 0, f.get("magic", MAGIC), f.get("version", VERSION))
    for name, fmt, off in HEADER_FIELDS:
        struct.pack_into("<" + fmt, buf, off, f[name])
    struct.pack_into("<Q", buf, 96, f.get("hdr_hash", fnv1a64(bytes(buf[:96]))))
    return bytes(buf)


def read_kvc(path):
    with open(path, "rb") as fh:
        data = fh.read()
    magic, version = struct.unpack_from("<4sI", data, 0)
    f = {"magic": magic, "version": version}
    for name, fmt, off in HEADER_FIELDS:
        f[name] = struct.unpack_from("<" + fmt, data, off)[0]
    f["hdr_hash"] = struct.unpack_from("<Q", data, 96)[0]
    n = f["count"]
    f["ids"] = list(struct.unpack_from(f"<{n}I", data, f["off_ids"])) if n else []
    kv = f["n_layers"] * f["n_kv_heads"] * n * f["head_dim"] * 2
    f["k"] = data[f["off_k"]:f["off_k"] + kv]
    f["v"] = data[f["off_v"]:f["off_v"] + kv]
    f["size"] = len(data)
    return f


def rewrite(path, dst, ids=None, **changes):
    """Copy of a .kvc with header fields changed (and the header hash recomputed unless hdr_hash= is given);
    ids= replaces the ids in place (same count)."""
    with open(path, "rb") as fh:
        data = bytearray(fh.read())
    f = read_kvc(path)
    if ids is not None:
        struct.pack_into(f"<{len(ids)}I", data, f["off_ids"], *ids)
    f.pop("hdr_hash", None)                            # the old hash would make every rewrite fail on it
    f.update(changes)
    data[:HDR] = pack_header(f)
    with open(dst, "wb") as fh:
        fh.write(data)
    return str(dst)
