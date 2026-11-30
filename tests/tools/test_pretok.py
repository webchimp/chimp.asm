"""Qwen2 pre-tokenizer (moe/pretok.asm) through op 11 of build/test_kernels: chunk ends must be
those of qwen_pretokenize (tools/asmbin_tokenizer.py), and moe/unicode_ranges.inc must be what
tools/gen_unicode_ranges.py generates."""
import os
import struct
import subprocess
import sys

import numpy as np
import pytest

from conftest import REPO
from asmbin_tokenizer import qwen_pretokenize, utf8_code_points

BIN = os.path.join(REPO, "build", "test_kernels")
OP_PRETOK = 11


@pytest.fixture(scope="module", autouse=True)
def build():
    subprocess.run(["make", "-s", "test-kernels"], cwd=REPO, check=True)


def chunk_ends(data: bytes):
    p = subprocess.run([BIN], input=struct.pack("<4I", OP_PRETOK, 0, len(data), 0) + data,
                       capture_output=True, check=True, timeout=60)
    return np.frombuffer(p.stdout, np.uint32).tolist()


def oracle_ends(text: str):
    ends, pos = [], 0
    for chunk in qwen_pretokenize(text):
        pos += len(chunk.encode("utf-8"))
        ends.append(pos)
    return ends


CASES = [
    "Hello world", "hello  world   with    spaces", "  leading", "trailing   ", " ",
    "def f(x):\n    return x * 2\n\n\nprint(f(21))", "It's I'LL we've they'd 'x 'Re",
    "¿Qué onda? ¡Hola! Ñandú y café ☕ — “comillas”", "中文测试，你好世界。", "a\n\nb\r\nc\t\td",
    "x=1;y=22;z=333", "!!!??? ... ---\n\n", "tab\there", "x" + chr(0x2009) + "y",
    "nbsp" + chr(0xA0) + "word" + chr(0x3000) + "ideo", "line" + chr(0x2028) + "sep",
    "é combining", "² ½ Ⅻ ٣", "😀 emoji😀x", "'", "'s", "\n", "\r\n\r\n  \n", "a ,b", " .\n",
]


@pytest.mark.parametrize("text", CASES)
def test_chunks_match_oracle(text):
    assert chunk_ends(text.encode("utf-8")) == oracle_ends(text), qwen_pretokenize(text)


def test_random_strings_match_oracle():
    alphabet = list("abcXYZ019 \t\n\r'.,!-_(){}") + ["é", "ñ", "Ω", "中", "²", "😀", "—", "¿", "٣"]
    alphabet += [chr(c) for c in (0xA0, 0x3000, 0x2003, 0x2028, 0x301)]   # spaces, combining mark
    rng = np.random.default_rng(2026)
    for _ in range(300):
        text = "".join(rng.choice(alphabet, size=int(rng.integers(1, 40))))
        assert chunk_ends(text.encode("utf-8")) == oracle_ends(text), repr(text)


def test_invalid_utf8_is_one_byte_other():
    assert chunk_ends(b"\xff\xfeabc") == [2, 5]           # two "other" bytes, then letters
    assert chunk_ends(b"a\xc3") == [1, 2]                 # truncated sequence at the end
    assert chunk_ends(b"\xe4\xb8x") == [2, 3]             # bad continuation: 2 others, then 'x'
    assert chunk_ends(b"\xe0\x83\xa9abc") == [3, 6]       # overlong letter: 3 others, not 1 letter
    assert chunk_ends(b"\xf0\x80\x83\xa9z") == [4, 5]     # the same in 4 bytes
    assert chunk_ends(b"\xf4\x90\x80\x80") == [4]         # > U+10FFFF: 4 others


def oracle_ends_bytes(data: bytes):
    """Chunk ends in bytes of `data` for the oracle: llama.cpp's decoding (an invalid sequence is
    one byte -> U+FFFD), qwen_pretokenize of that text, then back to byte offsets."""
    cps = utf8_code_points(data)
    ends, i, pos = [], 0, 0
    for chunk in qwen_pretokenize("".join(c for c, _ in cps)):
        pos += sum(n for _, n in cps[i:i + len(chunk)])
        i += len(chunk)
        ends.append(pos)
    return ends


INVALID = [b"\xe0\x83\xa9abc", b"\xf0\x80\x83\xa9z", b"\xed\xa0\x80abc", b" \xed\xbf\xbf!", b"\xc0\xafx",
           b"\xc2\xa0\xff\xff word", b"'\xffs", b"\xff's", b"1\xff2", b"\xff\r\n\r\n", b"  \xf5\x80  x",
           b"\xf0\x9f\x98\x80\xf0\x9f\x98", b"\xe2\x80\xa8\xe2\x80"]


@pytest.mark.parametrize("data", INVALID, ids=lambda d: d.hex())
def test_invalid_utf8_matches_oracle(data):
    assert chunk_ends(data) == oracle_ends_bytes(data)


def test_random_bytes_match_oracle():
    pieces = [b"a", b"Z", b"1", b" ", b"\t", b"\n", b"\r", b"'", b"s", b".", b"\xc3\xa9", b"\xe4\xb8\xad",
              b"\xf0\x9f\x98\x80", b"\xc2\xa0", b"\xe3\x80\x80", b"\x80", b"\xbf", b"\xc0", b"\xc1", b"\xc3",
              b"\xe0", b"\xe0\x80", b"\xed\xa0", b"\xf0", b"\xf0\x8f", b"\xf4\x90", b"\xf5", b"\xf8", b"\xff"]
    rng = np.random.default_rng(2027)
    for _ in range(300):
        data = b"".join(pieces[i] for i in rng.integers(0, len(pieces), size=int(rng.integers(1, 30))))
        assert chunk_ends(data) == oracle_ends_bytes(data), data.hex()


def test_unicode_table_is_current():
    import unicodedata
    if unicodedata.unidata_version != "14.0.0":
        pytest.skip(f"moe/unicode_ranges.inc se generó con Unicode 14.0.0 y este Python trae "
                    f"{unicodedata.unidata_version}: la diferencia no es un error (usa Python 3.11)")
    p = subprocess.run([sys.executable, os.path.join(REPO, "tools", "gen_unicode_ranges.py"), "--check"],
                       capture_output=True, text=True, timeout=120)
    assert p.returncode == 0, p.stderr


def test_encode_special_on_the_synthetic_vocabulary(tmp_path):
    """encode_special (oracle of FEED / TOKENIZE of --serve): the added tokens of tokenizer.json
    (synthetic: 260-264) become their ids, leftmost and longest first; every piece between them
    is encode_qwen on its own."""
    import synth
    from asmbin_tokenizer import encode_qwen, encode_special, special_tokens
    tok = str(tmp_path / "tokenizer.json")
    synth._tokenizer(tok, False)
    assert special_tokens(tok) == {b"<|endoftext|>": 260, b"<|im_start|>": 261, b"<|im_end|>": 262,
                                   b"<think>": 263, b"</think>": 264}
    assert encode_special(tok, "<|im_start|>hello<think>") == [261, 259, 263]
    assert encode_special(tok, b"he\xffllo</think>") == encode_qwen(tok, b"he\xffllo") + [264]
    assert encode_special(tok, "<|im_start") == encode_qwen(tok, "<|im_start")
    assert encode_special(tok, "a<|im_end|><|im_end|>b") == [97, 262, 262, 98]
    assert encode_special(tok, "<<|im_end|>>") == [60, 262, 62]
    assert encode_special(tok, "hello hell") == encode_qwen(tok, "hello hell") == [259, 32, 258]
    assert encode_special(tok, "") == []
