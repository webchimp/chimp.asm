import os
import shutil
import struct
import subprocess

import pytest

from conftest import REPO
import asmbin
import synth
from asmbin_tokenizer import encode_qwen
from export_gguf import export

BIN = os.path.join(REPO, "build", "asm-moe")


@pytest.fixture(scope="module")
def model(tmp_path_factory):
    subprocess.run(["make", "-s", "moe"], cwd=REPO, check=True)
    d = tmp_path_factory.mktemp("loader")
    s = synth.make_synthetic(str(d))
    out = str(d / "synthetic.asmbin")
    export(s["gguf"], s["tokenizer"], out, expect="none")
    return s, out


def run(*args):
    return subprocess.run([BIN, *args], capture_output=True, text=True)


def parse_info(stdout):
    kv, layers = {}, []
    for line in stdout.splitlines():
        if line.startswith("layer="):
            left, right = line.split(" types=")
            layers.append([int(x) for x in right.split(",")])
            assert int(left[len("layer="):]) == len(layers) - 1
        else:
            k, v = line.split("=", 1)
            kv[k] = int(v)
    return kv, layers


def test_info_matches_file(model):
    s, path = model
    p = run("-m", path, "--info")
    assert p.returncode == 0, p.stderr
    kv, layers = parse_info(p.stdout)
    with open(path, "rb") as f:
        buf = f.read()
    h = asmbin.read_header(buf)
    keys = ["dim", "n_layers", "n_heads", "n_kv_heads", "head_dim", "vocab_size", "n_experts",
            "n_experts_used", "expert_ff", "max_seq_len", "eos_1", "eos_2", "flags",
            "token_embd_type", "output_type", "file_size"]
    assert kv["version"] == 3
    for k in keys:
        assert kv[k] == h[k], k
    table = asmbin.read_tensor_table(buf, h["off_tensor_table"], h["n_layers"])
    assert layers == [[e[1] for e in layer] for layer in table]


def test_tokenize_matches_reference(model):
    s, path = model
    for text in ["hello hell", "hhello", "xyz", "héllo", "hello  hello", "  hell\n\nhello", "it's hello",
                 "x=hello;1234", "hello\r\n  hello"]:
        p = run("-m", path, "--tokenize", text)
        assert p.returncode == 0, p.stderr
        got = [int(x) for x in p.stdout.strip()[len("tokens="):].split(",")]
        assert got == encode_qwen(s["tokenizer"], text), text
    assert run("-m", path, "--tokenize", "hello hell").stdout.strip() == "tokens=259,32,258"


def test_missing_file():
    p = run("-m", "/nonexistent/model.asmbin", "--info")
    assert p.returncode == 3
    assert "no se pudo abrir" in p.stderr


def test_bad_magic(model, tmp_path):
    s, path = model
    bad = tmp_path / "bad.asmbin"
    shutil.copy(path, bad)
    with open(bad, "r+b") as f:
        f.write(b"XXXX")
    assert run("-m", str(bad), "--info").returncode == 4


def test_bad_version(model, tmp_path):
    s, path = model
    bad = tmp_path / "v2.asmbin"
    shutil.copy(path, bad)
    with open(bad, "r+b") as f:
        f.seek(4)
        f.write((2).to_bytes(4, "little"))
    p = run("-m", str(bad), "--info")
    assert p.returncode == 4
    assert "no es un .asmbin v3" in p.stderr


def test_truncated(model, tmp_path):
    s, path = model
    bad = tmp_path / "trunc.asmbin"
    shutil.copy(path, bad)
    os.truncate(bad, os.path.getsize(path) - 64)
    assert run("-m", str(bad), "--info").returncode == 4


def test_usage():
    assert run().returncode == 1
    assert run("--bogus").returncode == 1


def patched(src, dst, edits):
    """Copy src to dst and apply edits = [(offset, struct format, value)]."""
    shutil.copy(src, dst)
    with open(dst, "r+b") as f:
        for off, fmt, val in edits:
            f.seek(off)
            f.write(struct.pack("<" + fmt, val))
    return str(dst)


def bad_cases(path):
    """Crafted corruptions that model3_init must reject with exit code 4."""
    with open(path, "rb") as f:
        buf = f.read()
    h = asmbin.read_header(buf)
    L = h["n_layers"]
    table = asmbin.read_tensor_table(buf, h["off_tensor_table"], L)

    def desc(layer, slot):
        i = layer * len(asmbin.LAYER_TENSORS) + asmbin.LAYER_TENSORS.index(slot)
        return h["off_tensor_table"] + i * asmbin.TT_ENTRY_SIZE

    k_off, k_type, k_rb = table[0][asmbin.LAYER_TENSORS.index("attn_k")]
    last_off = table[L - 1][asmbin.LAYER_TENSORS.index("ffn_down_exps")][0]
    tok = h["off_tokenizer"]
    rel_b2t, rel_offs, _, rel_ht = struct.unpack_from("<4Q", buf, tok)
    b2t, offs, ht = tok + rel_b2t, tok + rel_offs, tok + rel_ht
    slot = next(i for i in range(1 << 19)
                if struct.unpack_from("<I", buf, ht + 16 * i + 12)[0] != 0xFFFFFFFF)   # first merge
    off2 = struct.unpack_from("<I", buf, offs + 8)[0]
    return {
        "flags_qk_only": [(68, "I", 1)],
        "b2t_out_of_vocab": [(b2t + 4 * 65, "I", h["vocab_size"])],
        "offsets_not_0": [(offs, "I", 1)],
        "offsets_decrease": [(offs + 4, "I", off2 + 1)],
        "ht_merged_out_of_vocab": [(ht + 16 * slot + 8, "I", h["vocab_size"])],
        "ht_left_out_of_vocab": [(ht + 16 * slot + 4, "I", h["vocab_size"])],
        "ht_right_out_of_vocab": [(ht + 16 * slot, "I", h["vocab_size"])],
        "ht_mask": [(64, "I", 1023)],
        "n_heads_0": [(16, "I", 0)],
        "n_kv_heads_0": [(20, "I", 0)],
        "head_dim_0": [(24, "I", 0)],
        "kv_gt_heads": [(20, "I", h["n_heads"] + 1)],
        "expert_ff_0": [(40, "I", 0)],
        "used_gt_experts": [(36, "I", h["n_experts"] + 1)],
        "eos_out_of_vocab": [(56, "I", h["vocab_size"])],
        "embd_type_q6k": [(96, "I", 14)],
        "output_type_q4k": [(112, "I", 12)],
        # Q4_K in an F32 slot with the row_bytes Q4_K would have (K = dim): only the slot-type
        # rule can reject it.
        "f32_slot_quant": [(desc(0, "attn_norm") + 8, "I", 12),
                           (desc(0, "attn_norm") + 12, "I", h["dim"] // 256 * 144)],
        "dim_not_256": [(8, "I", h["dim"] + 128)],
        "head_dim_48": [(24, "I", 48)],
        "max_seq_0": [(44, "I", 0)],
        "eos2_out_of_vocab": [(60, "I", h["vocab_size"])],
        "vocab_0": [(28, "I", 0)],
        "q_slot_q6k": [(desc(0, "attn_q") + 8, "I", 14),
                       (desc(0, "attn_q") + 12, "I", h["dim"] // 256 * 210)],
        "row_bytes": [(desc(0, "attn_k") + 12, "I", k_rb + 144)],
        "misaligned": [(desc(0, "attn_k"), "Q", k_off + 8)],
        "extent": [(desc(L - 1, "ffn_down_exps"), "Q", last_off + 64)],
        "ht_outside": [(tok + 24, "Q", h["file_size"] - tok - 64)],
    }


CASES = ["flags_qk_only", "b2t_out_of_vocab", "offsets_not_0", "offsets_decrease",
         "ht_merged_out_of_vocab", "ht_left_out_of_vocab", "ht_right_out_of_vocab", "ht_mask", "n_heads_0", "n_kv_heads_0", "head_dim_0", "kv_gt_heads", "expert_ff_0",
         "used_gt_experts", "eos_out_of_vocab", "embd_type_q6k", "output_type_q4k",
         "f32_slot_quant", "q_slot_q6k", "row_bytes", "misaligned", "extent", "ht_outside",
         "dim_not_256", "head_dim_48", "max_seq_0", "eos2_out_of_vocab", "vocab_0"]


@pytest.mark.parametrize("case", CASES)
def test_rejects_crafted(model, tmp_path, case):
    s, path = model
    bad = patched(path, tmp_path / f"{case}.asmbin", bad_cases(path)[case])
    p = run("-m", bad, "--info")
    assert p.returncode == 4, (case, p.stdout[-200:], p.stderr)
    assert "no es un .asmbin v3" in p.stderr


def test_info_and_tokenize_together(model):
    s, path = model
    p = run("-m", path, "--info", "--tokenize", "hello hell")
    assert p.returncode == 0, p.stderr
    assert p.stdout.startswith("version=3\n")
    assert p.stdout.rstrip().endswith("tokens=259,32,258")


def test_missing_values(model):
    s, path = model
    assert run("-m").returncode == 1
    assert run("-m", path, "--tokenize").returncode == 1


def test_usage_text():
    p = run()
    assert p.returncode == 1 and "uso:" in p.stderr
