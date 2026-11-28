import os
import subprocess
import sys

import pytest

from conftest import REPO
import asmbin
import synth
from asmbin_tokenizer import build_tokenizer_blob

EXPORT = os.path.join(REPO, "tools", "export_gguf.py")


def run_export(gguf, tok, out, *extra):
    return subprocess.run([sys.executable, EXPORT, "--gguf", gguf, "--tokenizer", tok, "--out", out, *extra],
                          capture_output=True, text=True)


@pytest.fixture(scope="module")
def exported(tmp_path_factory):
    d = tmp_path_factory.mktemp("synth")
    s = synth.make_synthetic(str(d))
    out = str(d / "synthetic.asmbin")
    p = run_export(s["gguf"], s["tokenizer"], out, "--expect", "none")
    assert p.returncode == 0, p.stderr
    with open(out, "rb") as f:
        buf = f.read()
    return s, out, buf


def test_header(exported):
    s, out, buf = exported
    h = asmbin.read_header(buf)
    assert h["magic"] == b"ASML" and h["version"] == 3
    for k, v in synth.DIMS.items():
        assert h[k] == v, k
    assert h["vocab_size"] == synth.VOCAB_SIZE
    assert h["max_seq_len"] == 8192
    assert h["eos_1"] == 262 and h["eos_2"] == 260
    assert h["flags"] == asmbin.FLAG_QK_NORM | asmbin.FLAG_NORM_TOPK_PROB
    assert abs(h["rms_eps"] - 1e-6) < 1e-12 and h["rope_theta"] == 1e6
    assert h["file_size"] == os.path.getsize(out) == len(buf)
    assert h["off_tokenizer"] == asmbin.HEADER_SIZE
    assert h["token_embd_type"] == 12 and h["output_type"] == 14


def test_tokenizer_blob(exported):
    s, out, buf = exported
    h = asmbin.read_header(buf)
    blob = build_tokenizer_blob(s["tokenizer"], synth.VOCAB_SIZE)
    assert buf[h["off_tokenizer"]: h["off_tokenizer"] + len(blob)] == blob
    assert h["off_tensor_table"] >= h["off_tokenizer"] + len(blob)


def test_tensors_copied_verbatim(exported):
    s, out, buf = exported
    h = asmbin.read_header(buf)
    table = asmbin.read_tensor_table(buf, h["off_tensor_table"], synth.DIMS["n_layers"])
    for l, layer in enumerate(table):
        for slot, (off, typ, rb) in enumerate(layer):
            name = f"blk.{l}.{asmbin.LAYER_TENSORS[slot]}.weight"
            data = s["raw"][name]
            assert off % 64 == 0, name
            assert typ == int(s["types"][name]), name
            assert buf[off: off + len(data)] == data, name
            assert len(data) % rb == 0, name
    for name, key in (("token_embd.weight", "off_token_embd"), ("output.weight", "off_output"),
                      ("output_norm.weight", "off_output_norm")):
        off = h[key]
        assert off % 64 == 0
        assert buf[off: off + len(s["raw"][name])] == s["raw"][name]


def test_row_bytes(exported):
    s, out, buf = exported
    h = asmbin.read_header(buf)
    table = asmbin.read_tensor_table(buf, h["off_tensor_table"], synth.DIMS["n_layers"])
    rb = {name: e[2] for name, e in zip(asmbin.LAYER_TENSORS, table[0])}
    assert rb["attn_norm"] == 256 * 4
    assert rb["attn_q"] == 144          # K=256 -> 1 Q4_K block
    assert rb["attn_v"] == 210          # layer 0 attn_v is Q6_K
    assert rb["ffn_gate_inp"] == 256 * 4
    assert rb["ffn_down_exps"] == 144   # K=expert_ff=256


def test_rejects_unsupported_type(tmp_path):
    s = synth.make_synthetic(str(tmp_path), bad_type=True)
    out = str(tmp_path / "bad.asmbin")
    p = run_export(s["gguf"], s["tokenizer"], out, "--expect", "none")
    assert p.returncode == 1
    assert "F16" in p.stderr and "blk.0.attn_q.weight" in p.stderr
    assert not os.path.exists(out) and not os.path.exists(out + ".tmp")


def test_rejects_tokenizer_mismatch(tmp_path):
    s = synth.make_synthetic(str(tmp_path), bad_token=True)
    p = run_export(s["gguf"], s["tokenizer"], str(tmp_path / "x.asmbin"), "--expect", "none")
    assert p.returncode == 1
    assert "token 65" in p.stderr


def test_expect_30b_rejects_small_model(tmp_path):
    s = synth.make_synthetic(str(tmp_path))
    p = run_export(s["gguf"], s["tokenizer"], str(tmp_path / "x.asmbin"))
    assert p.returncode == 1
    assert "dim=256, se esperaba 2048" in p.stderr
