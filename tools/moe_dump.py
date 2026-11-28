"""Reader/writer for the --dump file of build/asm-moe (validation level 2, spec section 10).

Layout (little endian):
  header, 32 B : magic b"MOED", u32 version = 1, u32 dim, u32 n_layers, u32 n_experts_used,
                 u32 vocab_size, u32 n_experts, u32 0
  one record per forward pass (one token):
    16 B        : u32 token, u32 pos, u32 has_logits, u32 0
    per layer   : f32 x_att[dim], u32 idx[n_experts_used], f32 w[n_experts_used], f32 x_moe[dim]
    has_logits  : f32 logits[vocab_size]
x_att = residual after attention, idx/w = experts chosen by the router and their weights,
x_moe = residual after the MoE block.
"""
import struct

import numpy as np

MAGIC = b"MOED"
VERSION = 1
HEADER = struct.Struct("<4s7I")
RECORD = struct.Struct("<4I")


class DumpError(Exception):
    pass


def read(path):
    with open(path, "rb") as f:
        buf = f.read()
    if len(buf) < HEADER.size:
        raise DumpError(f"{path}: dump demasiado corto")
    magic, version, dim, n_layers, n_used, vocab, n_experts, _ = HEADER.unpack_from(buf, 0)
    if magic != MAGIC or version != VERSION:
        raise DumpError(f"{path}: no es un dump v{VERSION} ({magic!r}, v{version})")
    layer_bytes = 8 * dim + 8 * n_used
    off, records = HEADER.size, []
    while off < len(buf):
        if off + RECORD.size > len(buf):
            raise DumpError(f"{path}: encabezado de registro truncado")
        token, pos, has_logits, _ = RECORD.unpack_from(buf, off)
        off += RECORD.size
        need = n_layers * layer_bytes + (4 * vocab if has_logits else 0)
        if off + need > len(buf):
            raise DumpError(f"{path}: registro {len(records)} truncado")
        x_att = np.empty((n_layers, dim), np.float32)
        x_moe = np.empty((n_layers, dim), np.float32)
        idx = np.empty((n_layers, n_used), np.uint32)
        w = np.empty((n_layers, n_used), np.float32)
        for l in range(n_layers):
            x_att[l] = np.frombuffer(buf, np.float32, dim, off)
            off += 4 * dim
            idx[l] = np.frombuffer(buf, np.uint32, n_used, off)
            off += 4 * n_used
            w[l] = np.frombuffer(buf, np.float32, n_used, off)
            off += 4 * n_used
            x_moe[l] = np.frombuffer(buf, np.float32, dim, off)
            off += 4 * dim
        logits = None
        if has_logits:
            logits = np.frombuffer(buf, np.float32, vocab, off).copy()
            off += 4 * vocab
        records.append(dict(token=token, pos=pos, x_att=x_att, idx=idx, w=w, x_moe=x_moe,
                            logits=logits))
    return dict(dim=dim, n_layers=n_layers, n_used=n_used, vocab=vocab, n_experts=n_experts,
                records=records)


def write(path, d):
    """Inverse of read(); the tests use it to build dumps by hand."""
    with open(path, "wb") as f:
        f.write(HEADER.pack(MAGIC, VERSION, d["dim"], d["n_layers"], d["n_used"], d["vocab"],
                            d["n_experts"], 0))
        for r in d["records"]:
            f.write(RECORD.pack(r["token"], r["pos"], 0 if r["logits"] is None else 1, 0))
            for l in range(d["n_layers"]):
                f.write(np.asarray(r["x_att"][l], np.float32).tobytes())
                f.write(np.asarray(r["idx"][l], np.uint32).tobytes())
                f.write(np.asarray(r["w"][l], np.float32).tobytes())
                f.write(np.asarray(r["x_moe"][l], np.float32).tobytes())
            if r["logits"] is not None:
                f.write(np.asarray(r["logits"], np.float32).tobytes())
