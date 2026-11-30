"""--serve of build/asm-moe on the synthetic forward model (special tokens 260 <|endoftext|>,
261 <|im_start|>, 262 <|im_end|>, 263 <think>, 264 </think>; EOS 262 and 260): exact event
grammar, FEED / GEN / TRUNC / RESET / TOKENIZE / INFO / QUIT and errors."""
import subprocess
import threading
import time

import pytest

from conftest import REPO
import synth
from asmbin_tokenizer import encode_qwen, encode_special, token_byte_table
from export_gguf import export
from serve_client import BIN, Serve

EOS = (262, 260)


@pytest.fixture(scope="module")
def servem(tmp_path_factory):
    subprocess.run(["make", "-s", "moe"], cwd=REPO, check=True)
    d = tmp_path_factory.mktemp("serve")
    s = synth.make_forward_model(str(d))
    path = str(d / "serve.asmbin")
    export(s["gguf"], s["tokenizer"], path, expect="none")
    return s, path, token_byte_table(s["tokenizer"], synth.VOCAB_SIZE)


def prompt_run(path, text, n, *extra):
    """-p --raw of the same text: the reference for FEED + GEN."""
    p = subprocess.run([BIN, "-m", path, "-p", text, "--raw", "-n", str(n), "--ctx", "256", "-t", "1", *extra],
                       capture_output=True, timeout=120)
    assert p.returncode == 0, p.stderr.decode()
    return p.stdout


def test_ready_info_quit(servem):
    s, path, table = servem
    with Serve(path, "--ctx", "128", "-t", "2") as e:
        assert (e.ctx, e.vocab, e.threads) == (128, synth.VOCAB_SIZE, 2)
        assert e.info() == dict(pos=0, ctx=128, vocab=synth.VOCAB_SIZE, threads=2, gen=0)
        assert e.quit() == 0
        assert e.p.stdout.read() == b""                  # nothing after QUIT


def test_default_context_and_eof(servem):
    s, path, table = servem
    with Serve(path, "-t", "1") as e:
        assert e.ctx == 32768
        e.p.stdin.close()                                # end of stdin = QUIT
        assert e.p.wait(timeout=60) == 0
        assert e.err() == ""                             # nothing on stderr either


def test_feed_then_gen_is_the_prompt_mode(servem):
    """FEED + GEN greedy = -p --raw greedy; with a seed, = -p --raw --temp --top-p --seed."""
    s, path, table = servem
    with Serve(path, "--ctx", "256", "-t", "1") as e:
        assert e.feed(b"hello hell") == ("FED", 3, 3)
        toks, end = e.gen(8)
        assert end[:4] == ("END", "limit", 8, 11)
        assert all(b == table[t] for t, b in toks)
        text = b"".join(b for t, b in toks)
        assert text + b"\n" == prompt_run(path, "hello hell", 8, "--temp", "0")
        assert e.info()["pos"] == 3 + len(toks)          # every emitted token is in the cache
        assert e.reset() == ("OK", 0)
        assert e.feed(b"hello hell") == ("FED", 3, 3)
        toks, end = e.gen(12, "0.9", "0.95", 7)
        text = b"".join(b for t, b in toks if t not in EOS)
        assert text + b"\n" == prompt_run(path, "hello hell", len(toks), "--temp", "0.9", "--top-p", "0.95",
                                          "--seed", "7")


def test_gen_continues_from_the_cache(servem):
    """GEN 4 twice = GEN 8 (greedy): the last token of the first GEN is already in the cache."""
    s, path, table = servem
    with Serve(path, "--ctx", "256", "-t", "1") as e:
        e.feed(b"hello hell")
        a, end_a = e.gen(4)
        b, end_b = e.gen(4)
    with Serve(path, "--ctx", "256", "-t", "1") as e:
        e.feed(b"hello hell")
        c, end_c = e.gen(8)
    assert end_a[1] == end_b[1] == end_c[1] == "limit"   # greedy from "hello hell": EOS comes at 182
    assert [t for t, _ in a + b] == [t for t, _ in c] and end_b[3] == end_c[3] == 11


def test_trunc_and_refeed_reproduce_the_same_tokens(servem):
    s, path, table = servem
    user, asst = b"<|im_start|>user\nhello<|im_end|>\n", b"<|im_start|>assistant\n"
    nu, na = len(encode_special(s["tokenizer"], user)), len(encode_special(s["tokenizer"], asst))
    with Serve(path, "--ctx", "256", "-t", "2") as e:
        assert e.feed(user) == ("FED", nu, nu)
        assert e.feed(asst) == ("FED", na, nu + na)
        first, end1 = e.gen(10, "0.8", "0.9", 42)
        assert e.trunc(nu) == ("OK", nu)
        assert e.info()["gen"] == 0
        assert e.gen(3) == (None, ("ERR", "STATE"))      # no logits for position nu - 1 anymore
        assert e.feed(asst) == ("FED", na, nu + na)
        again, end2 = e.gen(10, "0.8", "0.9", 42)
        assert again == first and end2[:4] == end1[:4]
        assert e.reset() == ("OK", 0)
        e.feed(b"<|im_start|>user\nhello<|im_end|>\n<|im_start|>assistant\n")
        third, end3 = e.gen(10, "0.8", "0.9", 42)
        assert third == first and end3[3] == end1[3]


def test_trunc_rules(servem):
    s, path, table = servem
    with Serve(path, "--ctx", "64", "-t", "1") as e:
        assert e.trunc(0) == ("OK", 0)
        assert e.trunc(1) == ("ERR", "ARG")              # above the current position
        e.feed(b"hello hell")
        assert e.trunc(3) == ("OK", 3) and e.info()["gen"] == 1   # no-op keeps the logits
        assert e.trunc(4) == ("ERR", "ARG")
        assert e.trunc(2) == ("OK", 2) and e.info()["gen"] == 0
        assert e.info()["pos"] == 2


def test_feed_parses_special_tokens(servem):
    s, path, table = servem
    texts = [b"<|im_start|>user\nhola<|im_end|>\n<|im_start|>assistant\n<think>\n\n</think>\n\n",
             b"<|im_start", b"x<|im_end|><|im_end|>y", b"<<|im_end|>>", b"</think><think>",
             b"he\xffllo<think>\xe0\x83", b"<|endoftext|>", b"no specials here", b""]
    with Serve(path, "--ctx", "64", "-t", "1") as e:
        for t in texts:
            assert e.tokenize(t) == ("TOKS", encode_special(s["tokenizer"], t)), t
        assert e.tokenize(texts[0])[1][:2] == [261] + encode_qwen(s["tokenizer"], "user")[:1]
        assert e.info()["pos"] == 0                      # TOKENIZE does not touch the cache


def test_payload_is_binary_and_may_arrive_in_pieces(servem):
    s, path, table = servem
    data = b"a\nb\x00c\r\n\xff<think>FEED 3\nINFO\n"
    with Serve(path, "--ctx", "64", "-t", "1") as e:
        head = b"TOKENIZE %d\n" % len(data)
        whole = head + data
        for i in range(0, len(whole), 5):
            e.send(whole[i:i + 5])
            time.sleep(0.02)
        assert e.answer() == ("TOKS", encode_special(s["tokenizer"], data))
        assert e.feed(data)[0] == "FED"
        assert e.info()["pos"] == len(encode_special(s["tokenizer"], data))


def test_feed_that_does_not_fit(servem):
    s, path, table = servem
    with Serve(path, "--ctx", "16", "-t", "1") as e:
        n = len(encode_special(s["tokenizer"], b"x" * 20))
        assert e.feed(b"x" * 20) == ("ERR", f"CTX {n} 16")
        assert e.info()["pos"] == 0
        assert e.feed(b"hello hell") == ("FED", 3, 3)
        assert e.feed(b"x" * 14) == ("ERR", "CTX 14 13")
        assert e.feed(b"x" * 13) == ("FED", 13, 16)
        assert e.feed(b"") == ("FED", 0, 16)             # empty text: nothing to do, not an error


def test_gen_stops(servem):
    s, path, table = servem
    with Serve(path, "--ctx", "256", "-t", "1") as e:
        e.feed(b"hello hell")
        toks, end = e.gen(8)
        assert end[1] in ("limit", "eos")
        ids = [t for t, _ in toks]
        e.trunc(3)
        e.feed(b" ")
        e.trunc(3)                                       # back to the same state, logits invalid
        assert e.gen(2)[1] == ("ERR", "STATE")
        e.reset()
        e.feed(b"hello hell")
        k = max(i for i, t in enumerate(ids) if t not in ids[:i] and t not in EOS)
        assert 265 not in ids[:k]
        got, end = e.gen(0, stops=(265, ids[k]))
        assert [t for t, _ in got] == ids[:k + 1] and end[1] == "stop"   # the stop token is emitted
        assert e.info()["pos"] == 3 + k + 1                                # and kept in the cache


def test_gen_fills_the_context(servem):
    s, path, table = servem
    with Serve(path, "--ctx", "6", "-t", "1") as e:
        e.feed(b"hello hell")
        toks, end = e.gen(0)
        assert end[1:4] == ("ctx", 3, 6) and len(toks) == 3
        assert e.gen(5)[1][:4] == ("END", "ctx", 0, 6)   # full: ends before sampling


@pytest.mark.parametrize("line,err", [
    (b"", "CMD"), (b"FOO", "CMD"), (b"feed 3", "CMD"), (b"FEED", "CMD"), (b"FEED x", "CMD"),
    (b"FEED -1", "CMD"), (b"FEED  3", "CMD"), (b"FEED 3 4", "CMD"), (b"GEN", "CMD"), (b"GEN 5 0 1 0", "CMD"),
    (b"GEN 5 0 1 0 1", "CMD"), (b"GEN 5 0 1 0 0 7", "CMD"), (b"GEN 5 -1 1 0 0", "CMD"),
    (b"GEN 5 0.5x 1 0 0", "CMD"), (b"GEN 5 1e3 1 0 0", "CMD"), (b"GEN 5 11 1 0 0", "ARG"),
    (b"GEN 5 0.5 0 0 0", "ARG"), (b"GEN 5 0.5 1.5 0 0", "ARG"), (b"GEN 5 0 1 0 1 266", "ARG"),
    (b"GEN 5 0 1 0 17", "ARG"), (b"GEN 1234567890123456789 0 1 0 0", "CMD"),
    (b"TRUNC", "CMD"), (b"TRUNC 1 2", "CMD"), (b"TRUNC 5", "ARG"), (b"RESET 0", "CMD"),
    (b"INFO x", "CMD"), (b"QUIT now", "CMD"), (b"TOKENIZE", "CMD"), (b"X" * 5000, "CMD"),
    (b"INFO\x00", "CMD"), (b"GEN 5 0 1 0 0", "STATE"),
])
def test_malformed_lines_answer_err_and_go_on(servem, line, err):
    s, path, table = servem
    with Serve(path, "--ctx", "64", "-t", "1") as e:
        e.send(line + b"\n")
        assert e.answer() == ("ERR", err)
        assert e.info()["pos"] == 0                      # still alive and in sync
        assert e.feed(b"hello")[0] == "FED"


def test_crlf_lines(servem):
    s, path, table = servem
    with Serve(path, "--ctx", "64", "-t", "1") as e:
        e.send(b"FEED 5\r\nhello")
        assert e.answer() == ("FED", 1, 1)
        e.send(b"INFO\r\n")
        assert e.answer()[1]["pos"] == 1


def test_payload_too_big_is_dropped(servem):
    s, path, table = servem
    with Serve(path, "--ctx", "64", "-t", "1") as e:
        big = b"y" * (1048576 + 1)
        t = threading.Thread(target=e.send, args=(b"FEED %d\n" % len(big) + big,))
        t.start()
        assert e.answer() == ("ERR", "BIG 1048576")
        t.join()
        assert e.info()["pos"] == 0
        assert e.feed(b"hello") == ("FED", 1, 1)


def test_payload_of_the_maximum_size(servem):
    s, path, table = servem
    with Serve(path, "--ctx", "64", "-t", "1") as e:
        data = b"ab\n" * (1048576 // 3) + b"c"
        t = threading.Thread(target=e.send, args=(b"TOKENIZE %d\n" % len(data) + data,))
        t.start()
        kind, ids = e.answer()
        t.join()
        # "ab" -> 97, 98 and "\n" -> 10 (no merges, byte tokens = byte values), then "c"
        assert kind == "TOKS" and len(ids) == 1048576 and ids[:4] == [97, 98, 10, 97] and ids[-1] == 99


def test_same_output_for_any_thread_count(servem):
    s, path, table = servem
    outs = set()
    for t in ("1", "3", "8"):
        with Serve(path, "--ctx", "128", "-t", t) as e:
            e.feed(b"<|im_start|>user\nhello<|im_end|>\n<|im_start|>assistant\n")
            toks, end = e.gen(20, "0.9", "0.95", 11)
            outs.add(tuple(toks))
    assert len(outs) == 1


@pytest.mark.parametrize("args", [["-p", "x"], ["--chat"], ["--raw"], ["--bench"], ["--dump", "x.dump"],
                                  ["--tokenize", "x"], ["--info"], ["-n", "3"], ["--no-think"], ["--temp", "0.5"],
                                  ["--top-p", "0.5"], ["--seed", "3"]])
def test_serve_rejects_other_options(args):
    p = subprocess.run([BIN, "-m", "/no/existe.asmbin", "--serve", *args], capture_output=True, timeout=60)
    assert p.returncode == 1 and "--serve solo se combina con -t y --ctx" in p.stderr.decode()
    assert p.stdout == b""


def test_serve_accepts_ctx_and_threads_before_opening_the_model():
    p = subprocess.run([BIN, "-m", "/no/existe.asmbin", "--serve", "-t", "2", "--ctx", "1024"],
                       capture_output=True, timeout=60)
    assert p.returncode == 3 and "no se pudo abrir" in p.stderr.decode() and p.stdout == b""
