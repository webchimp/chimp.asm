"""--serve on the real model (agent spec, section 3.5): special tokens of FEED / TOKENIZE against
llama-tokenize and the Python oracle, and FEED of the chat template + greedy GEN = -p greedy.
Heavy (two pre-loads of ~18.6 GB): run it alone."""
import os
import subprocess

from conftest import REPO, heavy, real_path
import llama_cpp
from asmbin_tokenizer import encode_special, special_tokens
from serve_client import Serve
from test_real_model import SPECIAL_TEXTS

BIN = os.path.join(REPO, "build", "asm-moe")
EOS = (151645, 151643)
QUESTION = "¿Cuál es la capital de Francia? Responde en una frase."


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
        for content, tid in spec.items():
            assert e.tokenize(content) == ("TOKS", [tid]), content
        prompt = llama_cpp.chat_prompt(QUESTION, think=False).encode()
        n = len(llama_cpp.tokenize(LLAMA_BIN, GGUF, prompt.decode(), special=True))
        assert e.feed(prompt) == ("FED", n, n)
        toks, end = e.gen(16)
        assert end[1] in ("limit", "eos") and end[3] == n + len(toks)
        assert e.quit() == 0
    p = subprocess.run([BIN, "-m", ASMBIN, "-p", QUESTION, "--no-think", "--temp", "0", "-n", "16",
                        "--ctx", "4096", "-t", "8"], capture_output=True, timeout=1800)
    assert p.returncode == 0, p.stderr.decode()
    text = b"".join(b for t, b in toks if t not in EOS)
    assert text + b"\n" == p.stdout
    assert b"Par" in text
