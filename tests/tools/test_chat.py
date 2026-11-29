"""--chat of build/asm-moe on the synthetic forward model: turns over one KV cache, /clear,
/think, /no_think, /exit, EOF, full context and long lines (fixture and helpers in test_cli.py)."""
import subprocess
import time

import numpy as np
import pytest

import moe_dump
import ref_numpy as R
import synth
from asmbin_tokenizer import token_byte_table
from test_cli import BIN, EOS, THINK, chatm, run, turn_tokens  # noqa: F401 (chatm is a fixture)


def walk_turns(tok, d, texts, n, think=True):
    """Checks the dump of a greedy chat: every turn starts with its template tokens (closing the
    previous answer), then the greedy answer up to EOS or n printed tokens. Returns the answers."""
    recs = d["records"]
    toks = [r["token"] for r in recs]
    pos, pending, answers = 0, None, []
    for text in texts:
        t = turn_tokens(tok, text, think, pending)
        assert toks[pos:pos + len(t)] == t, text
        pos += len(t)
        out = []
        while True:
            nxt = int(np.argmax(recs[pos - 1]["logits"]))
            if nxt in EOS:
                pending = nxt
                break
            out.append(nxt)
            if len(out) == n:
                pending = nxt
                break
            assert toks[pos] == nxt
            pos += 1
        answers.append(out)
    assert pos == len(toks)
    return answers


def test_chat_turns_keep_the_cache(chatm, tmp_path):
    """Two turns share the KV cache: the dump is exactly template + answer + closing + template +
    answer, and level 2 in forced mode (each layer from the engine's input, attention over every
    earlier position) holds over the whole conversation. Free mode drifts past ~30 tokens on this
    model (Q8_K rounding amplified), so it is not strict here."""
    s, path = chatm
    dump = tmp_path / "chat.dump"
    p = run(path, "--chat", "--temp", "0", "-n", "4", "-t", "2", "--ctx", "128", "--dump", str(dump),
            stdin=b"hello\nhell o\n")
    assert p.returncode == 0, p.stderr.decode()
    d = moe_dump.read(str(dump))
    answers = walk_turns(s["tokenizer"], d, ["hello", "hell o"], 4)
    table = token_byte_table(s["tokenizer"], synth.VOCAB_SIZE)
    assert p.stdout == b"".join(b"".join(table[t] for t in a) + b"\n" for a in answers)
    tokens = [r["token"] for r in d["records"]]
    fails, warns, stats = R.compare(d, R.forward(R.Model(s["gguf"]), tokens, engine=d),
                                    strict=("forced",))
    assert fails == [], "\n".join(fails[:20])
    assert b"> " in p.stderr and b"/clear" in p.stderr        # prompt and banner on stderr


def test_clear_restarts_conversation_and_dump(chatm, tmp_path):
    s, path = chatm
    one = tmp_path / "one.dump"
    q = run(path, "-p", "hello", "-n", "4", "-t", "1", "--ctx", "128", "--temp", "0", "--dump", str(one))
    assert q.returncode == 0, q.stderr.decode()
    dump = tmp_path / "clear.dump"
    p = run(path, "--chat", "--temp", "0", "-n", "4", "-t", "1", "--ctx", "128", "--dump", str(dump),
            stdin=b"hello\nhell\n/clear\nhello\n")
    assert p.returncode == 0, p.stderr.decode()
    lines = p.stdout.split(b"\n")
    assert len(lines) == 4 and lines[3] == b""
    assert lines[0] + b"\n" == q.stdout and lines[2] == lines[0]   # same answer after /clear
    assert dump.read_bytes() == one.read_bytes()                   # the dump restarted at pos 0
    assert "conversación reiniciada" in p.stderr.decode()


def test_think_switches_and_exit(chatm, tmp_path):
    s, path = chatm
    dump = tmp_path / "think.dump"
    p = run(path, "--chat", "--temp", "0", "-n", "2", "-t", "1", "--ctx", "256", "--dump", str(dump),
            stdin=b"/no_think\n  hello  \n/think\nhell\n/exit\nhello\n")
    assert p.returncode == 0, p.stderr.decode()
    toks = [r["token"] for r in moe_dump.read(str(dump))["records"]]
    first = turn_tokens(s["tokenizer"], "hello", think=False)      # spaces trimmed
    assert toks[:len(first)] == first
    assert THINK not in toks[len(first):]                          # /think: no empty block in turn 2
    assert p.stdout.count(b"\n") == 2                              # /exit: the third message is ignored
    err = p.stderr.decode()
    assert "pensamiento desactivado" in err and "pensamiento activado" in err


@pytest.mark.parametrize("start,cmd,given,prompt_args,notice", [
    ([], "/no_think", [], ["--no-think"], "(pensamiento desactivado; temp 0.70, top-p 0.80)"),
    (["--no-think"], "/think", [], [], "(pensamiento activado; temp 0.60, top-p 0.95)"),
    ([], "/no_think", ["--temp", "0.9"], ["--no-think", "--top-p", "0.8"],
     "(pensamiento desactivado; temp 0.90, top-p 0.80)"),
    (["--no-think"], "/think", ["--top-p", "0.5"], ["--temp", "0.6"], "(pensamiento activado; temp 0.60, top-p 0.50)"),
    ([], "/no_think", ["--temp", "0"], ["--no-think", "--temp", "0"], "(pensamiento desactivado; greedy)"),
])
def test_think_switch_sets_mode_sampling(chatm, start, cmd, given, prompt_args, notice):
    """/think and /no_think also switch temperature and top-p to that mode's defaults, except the
    ones given on the command line: the turn after the switch samples exactly like -p in that mode
    with the same seed."""
    s, path = chatm
    seeds = ("3", "7", "11") if given[-1:] != ["0"] else ("1",)
    for seed in seeds:
        sd = [] if given[-1:] == ["0"] else ["--seed", seed]
        c = run(path, "--chat", "-n", "12", "-t", "1", "--ctx", "128", *start, *given, *sd,
                stdin=cmd.encode() + b"\nhello\n")
        p = run(path, "-p", "hello", "-n", "12", "-t", "1", "--ctx", "128", *given, *prompt_args, *sd)
        assert c.returncode == 0 and p.returncode == 0, c.stderr.decode() + p.stderr.decode()
        assert c.stdout == p.stdout, seed
        assert notice in c.stderr.decode()


def test_chat_eof_without_newline_and_empty_lines(chatm):
    s, path = chatm
    p = run(path, "--chat", "--temp", "0", "-n", "3", "-t", "1", "--ctx", "64", stdin=b"\n   \nhello")
    q = run(path, "-p", "hello", "-n", "3", "-t", "1", "--ctx", "64", "--temp", "0")
    assert p.returncode == 0 and p.stdout == q.stdout


def test_chat_context_full_is_not_fatal(chatm):
    s, path = chatm
    n1 = len(turn_tokens(s["tokenizer"], "hello"))
    p = run(path, "--chat", "--temp", "0", "-t", "1", "--ctx", str(n1 + 2),
            stdin=b"hello\nhello\n/clear\nhello\n")
    assert p.returncode == 0, p.stderr.decode()
    err = p.stderr.decode()
    assert "se llenó el contexto" in err and "no cabe en el contexto" in err
    assert err.count("escribe /clear") == 3          # full twice (turns 1 and 3) + no room once
    a = p.stdout.split(b"\n")
    assert len(a) == 3 and a[0] == a[1] != b""       # the turn that did not fit printed nothing


def test_chat_long_line_is_skipped(chatm):
    s, path = chatm
    p = run(path, "--chat", "--temp", "0", "-n", "2", "-t", "1", "--ctx", "64",
            stdin=b"x" * 70000 + b"\nhello\n")
    q = run(path, "-p", "hello", "-n", "2", "-t", "1", "--ctx", "64", "--temp", "0")
    assert p.returncode == 0 and p.stdout == q.stdout
    assert "pasa de 65536 bytes" in p.stderr.decode()


def test_chat_invalid_utf8_message(chatm, tmp_path):
    """A message with invalid UTF-8 gets U+FFFD in its tokens (as llama.cpp); one of 65536 invalid
    bytes (196608 bytes for the BPE) is tokenized without overflowing and reported as too long
    for the context."""
    s, path = chatm
    dump = tmp_path / "bad.dump"
    msg = b"he\xffllo \xe0\x83\xa9"
    p = run(path, "--chat", "--temp", "0", "-n", "1", "-t", "1", "--ctx", "128", "--dump", str(dump),
            stdin=msg + b"\n")
    assert p.returncode == 0, p.stderr.decode()
    toks = [r["token"] for r in moe_dump.read(str(dump))["records"]]
    assert toks == turn_tokens(s["tokenizer"], msg)
    q = run(path, "--chat", "--temp", "0", "-n", "1", "-t", "1", "--ctx", "128",
            stdin=b"\xff" * 65536 + b"\nhello\n")
    assert q.returncode == 0, q.stderr.decode()
    assert "demasiado largo para el contexto (128 tokens) aun vacío; usa un --ctx mayor" in q.stderr.decode()
    assert q.stdout == run(path, "-p", "hello", "-n", "1", "-t", "1", "--ctx", "128", "--temp", "0").stdout


def chat_dump(path, tmp_path, stdin, name, n="4", ctx="128"):
    dump = tmp_path / f"{name}.dump"
    p = run(path, "--chat", "--temp", "0", "-n", n, "-t", "1", "--ctx", ctx, "--dump", str(dump), stdin=stdin)
    assert p.returncode == 0, p.stderr.decode()
    return p, dump.read_bytes()


def test_chat_crlf_and_trailing_cr(chatm, tmp_path):
    """CRLF lines and a "\\r" among the trailing spaces are the same messages as plain LF lines."""
    s, path = chatm
    a, da = chat_dump(path, tmp_path, b"hello\nhell o\n", "lf")
    b, db = chat_dump(path, tmp_path, b"hello\r\nhell o \r\r\n", "crlf")
    assert a.stdout == b.stdout and da == db


def test_chat_line_of_exactly_cap_bytes_before_crlf(chatm):
    """65536 bytes + "\\r\\n" is a message of 65536 bytes (too big for this context), not a line
    over the limit; 65537 bytes is over the limit."""
    s, path = chatm
    p = run(path, "--chat", "--temp", "0", "-n", "1", "-t", "1", "--ctx", "64", stdin=b"x" * 65536 + b"\r\n")
    err = p.stderr.decode()
    assert p.returncode == 0 and "demasiado largo para el contexto" in err and "pasa de 65536" not in err
    p = run(path, "--chat", "--temp", "0", "-n", "1", "-t", "1", "--ctx", "64", stdin=b"x" * 65537 + b"\r\n")
    assert p.returncode == 0 and "pasa de 65536" in p.stderr.decode()


def test_chat_chunked_pipe_splits_a_utf8_character(chatm, tmp_path):
    """Input arriving in pieces (one read() each), with "ñ" split between two writes, is the same
    as all at once."""
    s, path = chatm
    a, da = chat_dump(path, tmp_path, "hñla\nhell\n".encode(), "whole")
    dump = tmp_path / "chunks.dump"
    proc = subprocess.Popen([BIN, "-m", path, "--chat", "--temp", "0", "-n", "4", "-t", "1", "--ctx", "128",
                             "--dump", str(dump)], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                            stderr=subprocess.PIPE)
    for piece in (b"h\xc3", b"\xb1la\nhe", b"ll\n"):
        proc.stdin.write(piece)
        proc.stdin.flush()
        time.sleep(0.3)
    out, err = proc.communicate(timeout=120)
    assert proc.returncode == 0, err.decode()
    assert out == a.stdout and dump.read_bytes() == da


def test_chat_command_with_arguments_is_a_message(chatm, tmp_path):
    s, path = chatm
    p, d = chat_dump(path, tmp_path, b"/clear algo\n", "cmd")
    walk_turns(s["tokenizer"], moe_dump.read(str(tmp_path / "cmd.dump")), ["/clear algo"], 4)
    assert "conversación reiniciada" not in p.stderr.decode() and p.stdout.count(b"\n") == 1


def test_chat_pending_token_survives_a_message_that_does_not_fit(chatm, tmp_path):
    """The answer cut at -n leaves its last token pending; a message that does not fit changes
    nothing, so the next turn still closes the first answer with it."""
    s, path = chatm
    a, da = chat_dump(path, tmp_path, b"hello\nhell\n", "plain")
    b, db = chat_dump(path, tmp_path, b"hello\n" + b"x" * 200 + b"\nhell\n", "big")
    assert "no cabe en el contexto" in b.stderr.decode()
    assert b.stdout == a.stdout and db == da
    walk_turns(s["tokenizer"], moe_dump.read(str(tmp_path / "big.dump")), ["hello", "hell"], 4)


def test_chat_message_too_long_for_an_empty_context(chatm):
    """A message that does not fit even with an empty cache asks for a larger --ctx (/clear would
    not help); one that does not fit after earlier turns still suggests /clear. Neither is fatal."""
    s, path = chatm
    big = b"x" * 1000                                 # 1000 byte tokens > --ctx 64
    p = run(path, "--chat", "--temp", "0", "-n", "2", "-t", "1", "--ctx", "64", stdin=big + b"\nhello\n" + big + b"\n")
    assert p.returncode == 0, p.stderr.decode()
    err = p.stderr.decode()
    assert err.count("aviso: el mensaje es demasiado largo para el contexto (64 tokens) aun vacío; "
                     "usa un --ctx mayor") == 1
    assert err.count("no cabe en el contexto (") == 1 and err.count("escribe /clear") == 1
    q = run(path, "-p", "hello", "-n", "2", "-t", "1", "--ctx", "64", "--temp", "0")
    assert p.stdout == q.stdout                       # only "hello" was answered


def test_chat_needs_special_tokens(chatm, tmp_path):
    s, path = chatm
    buf = bytearray(open(path, "rb").read())
    i = buf.find(b"<|im_start|>")
    buf[i:i + 12] = b"<|im_stort|>"
    bad = tmp_path / "noimstart.asmbin"
    bad.write_bytes(bytes(buf))
    p = run(str(bad), "--chat", stdin=b"hi\n")
    assert p.returncode == 1 and "plantilla de chat" in p.stderr.decode()


def test_chat_sampling_is_reproducible(chatm):
    s, path = chatm
    msgs = b"hello\nhell\n"
    a = run(path, "--chat", "-n", "6", "--seed", "3", "-t", "1", "--ctx", "128", stdin=msgs)
    b = run(path, "--chat", "-n", "6", "--seed", "3", "-t", "4", "--ctx", "128", stdin=msgs)
    assert a.returncode == 0 and a.stdout == b.stdout


@pytest.mark.parametrize("args,msg", [
    (["--chat", "-p", "x"], "--chat no se combina con -p"),
    (["--chat", "--bench"], "--bench solo se usa con -p"),
    (["--chat", "--raw"], "--raw solo se usa con -p"),
    (["--chat", "--temp", "0", "--seed", "2"], "--temp mayor que 0"),
    (["-n", "3"], "requieren -p o --chat"),
])
def test_chat_bad_combinations(args, msg):
    p = subprocess.run([BIN, "-m", "/no/existe.asmbin", *args], capture_output=True, timeout=60)
    assert p.returncode == 1 and msg in p.stderr.decode(), p.stderr.decode()
