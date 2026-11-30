"""--serve on the real model (agent spec, section 3.5): special tokens of FEED / TOKENIZE against
llama-tokenize and the Python oracle, MTOKENIZE (marked special tokens: only after a 0x00 byte)
against the oracles and llama-tokenize with and without parse_special, and FEED / MFEED of the chat
template + greedy GEN = -p greedy. Heavy (two pre-loads of ~18.6 GB): run it alone."""
import os
import subprocess

from gguf import GGUFReader

from conftest import REPO, heavy, real_path
import llama_cpp
from asmbin_tokenizer import encode_marked, encode_qwen, encode_special, special_tokens
from serve_client import Serve
from test_real_model import SPECIAL_TEXTS

BIN = os.path.join(REPO, "build", "asm-moe")
EOS = (151645, 151643)
QUESTION = "¿Cuál es la capital de Francia? Responde en una frase."


def mark_all(spec, data: bytes) -> bytes:
    """`data` with a 0x00 before every special token encode_special finds (leftmost, longest)."""
    out, i = [], 0
    while i < len(data):
        best = max((t for t in spec if data.startswith(t, i)), key=len, default=None)
        if best is None:
            out.append(data[i:i + 1])
            i += 1
        else:
            out.append(b"\x00" + best)
            i += len(best)
    return b"".join(out)


def test_real_serve_tokens_and_generation():
    heavy()
    ASMBIN = real_path("ASMBIN")
    GGUF = real_path("GGUF")
    LLAMA_BIN = real_path("LLAMA_BIN")
    TOKJSON = real_path("TOKJSON")
    with Serve(ASMBIN, "--ctx", "4096", "-t", "8") as e:
        assert (e.ctx, e.vocab, e.threads) == (4096, 151936, 8)
        for text in SPECIAL_TEXTS:
            want = llama_cpp.tokenize(LLAMA_BIN, GGUF, text, special=True)
            assert e.tokenize(text.encode()) == ("TOKS", want), text
            assert encode_special(TOKJSON, text) == want, text      # the oracle, too
        spec = special_tokens(TOKJSON)                              # ids 151643-151668, one by one
        assert sorted(spec.values()) == list(range(151643, 151669))
        # MTOKENIZE without markers: plain text (pre-tokenizer + BPE, encode_qwen). llama-tokenize
        # without parse_special agrees only on texts without USER_DEFINED tokens (<think>,
        # <tool_call>, <tool_response> and their ends): it still joins those into one id.
        field = GGUFReader(GGUF).fields["tokenizer.ggml.token_type"]
        user = [c for c, i in spec.items() if int(field.parts[field.data[i]][0]) == 4]
        assert len(user) == 6
        checked = 0
        for content, tid in spec.items():
            assert e.tokenize(content) == ("TOKS", [tid]), content
            assert e.mtokenize(b"\x00" + content) == ("TOKS", [tid]), content
            plain = encode_qwen(TOKJSON, content)
            assert len(plain) > 1 and e.mtokenize(content) == ("TOKS", plain), content
            if content not in user:
                assert plain == llama_cpp.tokenize(LLAMA_BIN, GGUF, content.decode()), content
                checked += 1
        for text in SPECIAL_TEXTS:
            plain = encode_qwen(TOKJSON, text)
            assert e.mtokenize(text.encode()) == ("TOKS", plain), text
            assert encode_marked(TOKJSON, text.encode()) == plain, text
            if not any(u in text.encode() for u in user):
                assert plain == llama_cpp.tokenize(LLAMA_BIN, GGUF, text, special=False), text
                checked += 1
        assert checked == 20 + 7                                    # 20 CONTROL tokens, 7 texts
        for text in SPECIAL_TEXTS:
            marked = mark_all(spec, text.encode())                  # every special marked = TOKENIZE
            want = llama_cpp.tokenize(LLAMA_BIN, GGUF, text, special=True)
            assert e.mtokenize(marked) == ("TOKS", want), marked
            assert encode_marked(TOKJSON, marked) == want, marked
        prompt = llama_cpp.chat_prompt(QUESTION, think=False).encode()
        n = len(llama_cpp.tokenize(LLAMA_BIN, GGUF, prompt.decode(), special=True))
        assert e.feed(prompt) == ("FED", n, n)
        toks, end = e.gen(16)
        assert end[1] in ("limit", "eos") and end[3] == n + len(toks)
        assert e.reset() == ("OK", 0)                               # MFEED of the marked template
        assert e.mfeed(mark_all(spec, prompt)) == ("FED", n, n)
        toks2, end2 = e.gen(16)
        assert toks2 == toks and end2[:4] == end[:4]
        assert e.quit() == 0
    p = subprocess.run([BIN, "-m", ASMBIN, "-p", QUESTION, "--no-think", "--temp", "0", "-n", "16",
                        "--ctx", "4096", "-t", "8"], capture_output=True, timeout=1800)
    assert p.returncode == 0, p.stderr.decode()
    text = b"".join(b for t, b in toks if t not in EOS)
    assert text + b"\n" == p.stdout
    assert b"Par" in text
