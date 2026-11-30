"""INFO, model identity, SAVE / LOAD of the KV cache (.kvc) on the synthetic forward models (prefill spec,
sections 10 and 13)."""
import hashlib
import os
import shutil
import stat
import subprocess
import threading

import pytest

from conftest import REPO
import kvcache
import synth
from asmbin_tokenizer import encode_special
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


A_TEXT = b"<|im_start|>system\nhello hell hello<|im_end|>\n"
B_TEXT = b"<|im_start|>user\nhell hello<|im_end|>\n<|im_start|>assistant\n"
# sha256 of the K and V regions of the .kvc of FINGERPRINT_TEXT on model A (-t 1, ctx 256), measured once in
# Task 5. If it changes, a bit of the cached k / v changed: raise KVFMT in moe/moe_constants.inc and this value.
FINGERPRINT_TEXT = b"hello hell " * 20
KVFMT_SHA256 = "47c23d53517494e6f78ab0f6d9c76e0b2aaada3942968dc83674f5511ab2aa01"


def reference(model, texts, n=8, temp="0", top_p="1", seed=0, *args):
    """FEED of every text on a fresh engine, then GEN: the tokens."""
    with Serve(model, "--ctx", "256", "-t", "1", *args) as e:
        for t in texts:
            assert e.feed(t)[0] == "FED"
        toks, end = e.gen(n, temp, top_p, seed)
    return [t for t, _ in toks]


def saved(model, path, texts, count=None, *args):
    with Serve(model, "--ctx", "256", "-t", "1", *args) as e:
        for t in texts:
            e.feed(t)
        pos = e.info()["pos"]
        r = e.save(count or pos, path)
    assert r[0] == "SAVED", r
    return r


def test_save_load_roundtrip_gives_the_same_generation(kvm, tmp_path):
    tok, a, b, w = kvm
    path = str(tmp_path / "p.kvc")
    n = len(encode_special(tok, A_TEXT))
    r = saved(a, path, [A_TEXT])
    assert r[1] == n and r[3] == kvcache.ids_hash(encode_special(tok, A_TEXT))
    assert r[2] == os.path.getsize(path)
    want = reference(a, [A_TEXT, B_TEXT])
    want_t = reference(a, [A_TEXT, B_TEXT], 8, "0.9", "0.95", 7)
    with Serve(a, "--ctx", "256", "-t", "1") as e:
        e.feed(b"hello")
        assert e.load(path) == ("LOADED", n, r[3])
        assert e.info()["pos"] == n and e.info()["gen"] == 0
        assert e.gen(4) == (None, ("ERR", "STATE"))
        e.feed(B_TEXT)
        assert [t for t, _ in e.gen(8)[0]] == want
        assert e.trunc(n)[0] == "OK"
        e.feed(B_TEXT)
        assert [t for t, _ in e.gen(8, "0.9", "0.95", 7)[0]] == want_t


def test_saved_file_layout(kvm, tmp_path):
    tok, a, b, w = kvm
    path = tmp_path / "layout.kvc"
    r = saved(a, str(path), [A_TEXT])
    f = kvcache.read_kvc(str(path))
    ids = encode_special(tok, A_TEXT)
    d = synth.FWD_DIMS
    kv = d["n_layers"] * d["n_kv_heads"] * len(ids) * d["head_dim"] * 2
    assert (f["magic"], f["version"], f["kvfmt"], f["elem"]) == (b"CKVC", 1, 1, 1)
    assert (f["n_layers"], f["n_kv_heads"], f["head_dim"], f["vocab"]) == \
        (d["n_layers"], d["n_kv_heads"], d["head_dim"], synth.VOCAB_SIZE)
    assert f["model"] == kvcache.model_identity(a) and f["asmbin_size"] == os.path.getsize(a)
    assert f["count"] == len(ids) and f["ids"] == ids and f["ids_hash"] == kvcache.ids_hash(ids)
    assert f["off_ids"] == 4096 and f["off_k"] == 4096 + kvcache.align4096(4 * len(ids))
    assert f["off_v"] == f["off_k"] + kvcache.align4096(kv) and f["file_size"] == f["off_v"] + kv == f["size"]
    assert f["hdr_hash"] == kvcache.fnv1a64(path.read_bytes()[:96])
    assert stat.S_IMODE(os.stat(path).st_mode) == 0o600
    assert os.listdir(tmp_path) == ["layout.kvc"]               # no temporary file left


def test_rewrite_recomputes_the_header_hash(kvm, tmp_path):
    """The bad-file cases must reach the check they name (count, offsets, ids), not stop at a stale
    header hash."""
    tok, a, b, w = kvm
    src = str(tmp_path / "src.kvc")
    saved(a, src, [A_TEXT])
    dst = tmp_path / "dst.kvc"
    kvcache.rewrite(src, str(dst), count=0)
    data = dst.read_bytes()
    assert kvcache.read_kvc(str(dst))["hdr_hash"] == kvcache.fnv1a64(data[:96])
    kvcache.rewrite(src, str(dst), count=0, hdr_hash=1)                  # explicit hash still wins
    assert kvcache.read_kvc(str(dst))["hdr_hash"] == 1


@pytest.mark.parametrize("ctx,threads", [(None, "3"), ("256", "2"), ("4096", "1")])
def test_load_with_another_context_and_thread_count(kvm, tmp_path, ctx, threads):
    tok, a, b, w = kvm
    path = str(tmp_path / "p.kvc")
    n = saved(a, path, [A_TEXT])[1]
    want = reference(a, [A_TEXT, B_TEXT])
    need = n + len(encode_special(tok, B_TEXT)) + 8
    with Serve(a, "--ctx", ctx or str(need), "-t", threads) as e:
        assert e.load(path)[:2] == ("LOADED", n)
        e.feed(B_TEXT)
        assert [t for t, _ in e.gen(8)[0]] == want


def test_load_then_trunc_and_feed_the_rest(kvm, tmp_path):
    tok, a, b, w = kvm
    path = str(tmp_path / "ab.kvc")
    na = len(encode_special(tok, A_TEXT))
    saved(a, path, [A_TEXT, B_TEXT])
    want = reference(a, [A_TEXT, B_TEXT])
    with Serve(a, "--ctx", "256", "-t", "2") as e:
        assert e.load(path)[0] == "LOADED"
        assert e.trunc(na) == ("OK", na)
        e.feed(B_TEXT)
        assert [t for t, _ in e.gen(8)[0]] == want


def test_save_a_prefix_of_the_cache(kvm, tmp_path):
    tok, a, b, w = kvm
    path = str(tmp_path / "pre.kvc")
    na = len(encode_special(tok, A_TEXT))
    r = saved(a, path, [A_TEXT, B_TEXT], count=na)
    assert r[1] == na and r[3] == kvcache.ids_hash(encode_special(tok, A_TEXT))
    with Serve(a, "--ctx", "256", "-t", "1") as e:
        assert e.load(path) == ("LOADED", na, r[3])
        e.feed(B_TEXT)
        assert [t for t, _ in e.gen(8)[0]] == reference(a, [A_TEXT, B_TEXT])


def test_save_after_gen_keeps_the_generated_tokens(kvm, tmp_path):
    """The history has the tokens GEN emitted (they are in the cache): SAVE + LOAD reproduces the continuation."""
    tok, a, b, w = kvm
    path = str(tmp_path / "g.kvc")
    with Serve(a, "--ctx", "256", "-t", "1") as e:
        e.feed(A_TEXT)
        first = [t for t, _ in e.gen(5)[0]]
        pos = e.info()["pos"]
        assert e.save(pos, path)[0] == "SAVED"
        e.feed(B_TEXT)
        rest = [t for t, _ in e.gen(6)[0]]
    assert kvcache.read_kvc(path)["ids"] == encode_special(tok, A_TEXT) + first
    with Serve(a, "--ctx", "256", "-t", "1") as e:
        assert e.load(path)[1] == pos
        e.feed(B_TEXT)
        assert [t for t, _ in e.gen(6)[0]] == rest


@pytest.mark.parametrize("other", ["b", "w"])
def test_load_of_another_model_is_err_model_and_keeps_the_cache(kvm, tmp_path, other):
    tok, a, b, w = kvm
    path = str(tmp_path / "a.kvc")
    saved(a, path, [A_TEXT])
    model = b if other == "b" else w
    with Serve(model, "--ctx", "256", "-t", "1") as e:
        e.feed(b"hello hell")
        before = e.info()
        assert e.load(path) == ("ERR", "MODEL")
        assert e.info() == before
        assert e.gen(2)[1][1] == "limit"


def corrupt(kind, src, dst):
    f = kvcache.read_kvc(src)
    data = open(src, "rb").read()
    if kind == "truncated":
        open(dst, "wb").write(data[:-1])
    elif kind == "longer":
        open(dst, "wb").write(data + b"\0")
    elif kind == "short_header":
        open(dst, "wb").write(data[:4000])
    elif kind == "empty":
        open(dst, "wb").write(b"")
    elif kind == "magic":
        kvcache.rewrite(src, dst, magic=b"CKVD")
    elif kind == "version":
        kvcache.rewrite(src, dst, version=2)
    elif kind == "header_byte":
        d = bytearray(data)
        d[50] ^= 1                                     # count changes, the header hash does not
        open(dst, "wb").write(bytes(d))
    elif kind == "count_zero":
        kvcache.rewrite(src, dst, count=0)
    elif kind == "offsets":
        kvcache.rewrite(src, dst, off_k=f["off_k"] + 4096, off_v=f["off_v"] + 4096,
                        file_size=f["file_size"] + 4096)
    elif kind == "id_out_of_vocab":
        ids = f["ids"][:]
        ids[1] = synth.VOCAB_SIZE
        kvcache.rewrite(src, dst, ids=ids, ids_hash=kvcache.ids_hash(ids))
    elif kind == "ids_hash":
        ids = f["ids"][:]
        ids[1] = (ids[1] + 1) % synth.VOCAB_SIZE
        kvcache.rewrite(src, dst, ids=ids)
    return str(dst)


@pytest.mark.parametrize("kind", ["truncated", "longer", "short_header", "empty", "magic", "version", "header_byte",
                                  "count_zero", "offsets", "id_out_of_vocab", "ids_hash"])
def test_bad_files_are_err_format_and_keep_the_cache(kvm, tmp_path, kind):
    tok, a, b, w = kvm
    src = str(tmp_path / "ok.kvc")
    saved(a, src, [A_TEXT])
    bad = corrupt(kind, src, tmp_path / "bad.kvc")
    with Serve(a, "--ctx", "256", "-t", "1") as e:
        e.feed(b"hello hell")
        before = e.info()
        assert e.load(bad) == ("ERR", "FORMAT")
        assert e.info() == before                      # pos and gen untouched
        assert e.gen(2)[1][1] == "limit"
    with Serve(a, "--ctx", "256", "-t", "1") as e:      # the model and the good file stay usable
        assert e.load(src)[0] == "LOADED"


def test_err_io(kvm, tmp_path):
    tok, a, b, w = kvm
    with Serve(a, "--ctx", "64", "-t", "1") as e:
        e.feed(b"hello hell")
        assert e.load(str(tmp_path / "missing.kvc")) == ("ERR", "IO 2")
        assert e.load(str(tmp_path)) == ("ERR", "IO 21")              # a directory: EISDIR on the read
        assert e.save(3, str(tmp_path / "no" / "dir.kvc")) == ("ERR", "IO 2")
        # not regular files: never blocks (a FIFO without a writer), never reads a device
        fifo = tmp_path / "fifo.kvc"
        os.mkfifo(fifo)
        assert e.load(str(fifo)) == ("ERR", "FORMAT")
        fifo.unlink()
        assert e.load("/dev/zero") == ("ERR", "FORMAT")
        # SAVE onto a directory: the rename fails, the temporary file (a sibling) is removed
        before = sorted(os.listdir(tmp_path.parent))
        assert e.save(3, str(tmp_path)) == ("ERR", "IO 21")
        assert sorted(os.listdir(tmp_path.parent)) == before
        assert e.info()["pos"] == 3 and e.info()["gen"] == 1
    assert sorted(os.listdir(tmp_path)) == []


def test_save_into_a_read_only_directory_is_err_io_13(kvm, tmp_path):
    if os.geteuid() == 0:
        pytest.skip("root ignores directory permissions")
    tok, a, b, w = kvm
    ro = tmp_path / "ro"
    ro.mkdir()
    ro.chmod(0o500)
    try:
        with Serve(a, "--ctx", "64", "-t", "1") as e:
            e.feed(b"hello hell")
            assert e.save(3, str(ro / "x.kvc")) == ("ERR", "IO 13")
        assert os.listdir(ro) == []
    finally:
        ro.chmod(0o700)


def test_argument_errors(kvm, tmp_path):
    tok, a, b, w = kvm
    p = str(tmp_path / "x.kvc").encode()
    with Serve(a, "--ctx", "8", "-t", "1") as e:
        e.feed(b"hello hell")
        assert e.save(0, p) == ("ERR", "ARG")
        assert e.save(4, p) == ("ERR", "ARG")                         # count > pos
        assert e.save(3, b"") == ("ERR", "ARG")
        assert e.save(3, p[:5] + b"\0" + p[5:]) == ("ERR", "ARG")
        assert e.load(b"") == ("ERR", "ARG")
        e.send(b"SAVE 3 5000\n" + b"x" * 5000)
        assert e.answer() == ("ERR", "BIG 4096")
        e.send(b"LOAD 4097\n" + b"y" * 4097)
        assert e.answer() == ("ERR", "BIG 4096")
        for line in (b"SAVE\n", b"SAVE 3\n", b"SAVE x 3\n", b"SAVE 3 4 5\n", b"LOAD\n", b"LOAD 3 4\n", b"LOAD -1\n"):
            e.send(line)
            assert e.answer() == ("ERR", "CMD"), line
        assert e.info()["pos"] == 3 and e.info()["gen"] == 1
        assert e.save(3, p)[0] == "SAVED"
    with Serve(a, "--ctx", "2", "-t", "1") as e:
        assert e.load(p) == ("ERR", "CTX 3 2")


def test_paths_with_spaces_utf8_and_relative(kvm, tmp_path):
    tok, a, b, w = kvm
    d = tmp_path / "con espacios ñ"
    d.mkdir()
    full = str(d / "caché 1.kvc")
    r = saved(a, full, [A_TEXT])
    with Serve(a, "--ctx", "64", "-t", "1", cwd=str(d)) as e:
        assert e.load("caché 1.kvc") == ("LOADED", r[1], r[3])
        assert e.save(r[1], "otro.kvc")[0] == "SAVED"
    assert (d / "otro.kvc").exists()


def test_second_save_replaces_the_file(kvm, tmp_path):
    tok, a, b, w = kvm
    path = str(tmp_path / "same.kvc")
    saved(a, path, [A_TEXT])
    r = saved(a, path, [B_TEXT])
    assert kvcache.read_kvc(path)["ids"] == encode_special(tok, B_TEXT)
    assert sorted(os.listdir(tmp_path)) == ["same.kvc"] and r[0] == "SAVED"


def test_sigint_during_save_and_load_is_ignored(kvm, tmp_path):
    tok, a, b, w = kvm
    path = str(tmp_path / "s.kvc")
    with Serve(a, "--ctx", "64", "-t", "1") as e:
        e.feed(A_TEXT)
        pos = e.info()["pos"]
        stop = threading.Event()

        def spam():
            while not stop.wait(0.002):
                try:
                    e.sigint()
                except OSError:
                    return
        th = threading.Thread(target=spam)
        th.start()
        try:
            assert e.save(pos, path)[0] == "SAVED"
            assert e.load(path)[0] == "LOADED"
        finally:
            stop.set()
            th.join()
        e.feed(B_TEXT)                                 # the flag was cleared by this FEED
        assert e.gen(3)[1][1] == "limit"


def test_kvfmt_fingerprint(kvm, tmp_path):
    tok, a, b, w = kvm
    path = str(tmp_path / "fp.kvc")
    saved(a, path, [FINGERPRINT_TEXT])
    f = kvcache.read_kvc(path)
    got = hashlib.sha256(f["k"] + f["v"]).hexdigest()
    assert f["kvfmt"] == 1 and got == KVFMT_SHA256, got
