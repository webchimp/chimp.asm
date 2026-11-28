import os
import shutil
import subprocess

import pytest

from conftest import REPO
import asmbin
import synth
from asmbin_tokenizer import encode_like_asm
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
    for text in ["hello hell", "hhello", "xyz", "héllo"]:
        p = run("-m", path, "--tokenize", text)
        assert p.returncode == 0, p.stderr
        got = [int(x) for x in p.stdout.strip()[len("tokens="):].split(",")]
        assert got == encode_like_asm(s["tokenizer"], text), text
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
