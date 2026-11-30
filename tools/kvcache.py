"""FNV-1a 64, model identity and the .kvc prefix-cache file of asm-moe (prefill spec, section 10). Oracle for
moe/kvfile.asm: the same bytes in the same order."""
import os
import struct

from asmbin import HEADER_SIZE, read_header, read_tensor_table

FNV_OFFSET = 0xCBF29CE484222325
FNV_PRIME = 0x100000001B3
MASK64 = (1 << 64) - 1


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
