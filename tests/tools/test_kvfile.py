"""INFO, model identity, SAVE / LOAD of the KV cache (.kvc) on the synthetic forward models (prefill spec,
sections 10 and 13)."""
import os
import shutil
import subprocess

import pytest

from conftest import REPO
import kvcache
import synth
from export_gguf import export
from serve_client import Serve


@pytest.fixture(scope="module")
def kvm(tmp_path_factory):
    """(tokenizer.json, model A, model B: same dims, other weights, model W: other dims)."""
    subprocess.run(["make", "-s", "moe"], cwd=REPO, check=True)
    out = []
    for name, seed, dims in (("a", 11, synth.FWD_DIMS), ("b", 12, synth.FWD_DIMS), ("w", 11, synth.FWD_DIMS2)):
        d = tmp_path_factory.mktemp("kv" + name)
        s = synth.make_forward_model(str(d), seed=seed, dims=dims)
        path = str(d / f"{name}.asmbin")
        export(s["gguf"], s["tokenizer"], path, expect="none")
        out.append(path)
    return (s["tokenizer"], *out)


def test_fnv_vectors():
    assert kvcache.fnv1a64(b"") == 0xCBF29CE484222325
    assert kvcache.fnv1a64(b"a") == 0xAF63DC4C8601EC8C
    assert kvcache.ids_hash([0x61]) == kvcache.fnv1a64(b"a\x00\x00\x00")


def test_info_has_batch_kvfmt_and_the_model_identity(kvm):
    tok, a, b, w = kvm
    ids = set()
    for path in (a, b, w):
        with Serve(path, "--ctx", "64", "-t", "1") as e:
            i = e.info()
        assert (i["batch"], i["kvfmt"]) == (1, 1)
        assert i["model"] == kvcache.model_identity(path)
        ids.add(i["model"])
    assert len(ids) == 3


def test_identity_sees_one_byte_of_a_tensor(kvm, tmp_path):
    tok, a, b, w = kvm
    import asmbin
    with open(a, "rb") as f:
        hdr = asmbin.read_header(f.read(asmbin.HEADER_SIZE))
        f.seek(hdr["off_tensor_table"])
        table = asmbin.read_tensor_table(f.read(hdr["n_layers"] * 192), 0, hdr["n_layers"])
    off = table[1][asmbin.LAYER_TENSORS.index("ffn_down_exps")][0] + 10
    c = tmp_path / "c.asmbin"
    shutil.copy(a, c)
    with open(c, "r+b") as f:
        f.seek(off)
        v = f.read(1)[0]
        f.seek(off)
        f.write(bytes([v ^ 0x01]))
    assert kvcache.model_identity(str(c)) != kvcache.model_identity(a)
    with Serve(str(c), "--ctx", "64", "-t", "1") as e:
        assert e.info()["model"] == kvcache.model_identity(str(c))
