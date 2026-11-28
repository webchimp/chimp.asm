import os
import subprocess

import pytest

from conftest import REPO, real_path
import asmbin
import llama_cpp
from asmbin_tokenizer import encode_qwen
from test_loader import parse_info

BIN = os.path.join(REPO, "build", "asm-moe")


def test_real_info():
    ASMBIN = real_path("ASMBIN")
    p = subprocess.run([BIN, "-m", ASMBIN, "--info"], capture_output=True, text=True)
    assert p.returncode == 0, p.stderr
    kv, layers = parse_info(p.stdout)
    expect = dict(dim=2048, n_layers=48, n_heads=32, n_kv_heads=4, head_dim=128, vocab_size=151936,
                  n_experts=128, n_experts_used=8, expert_ff=768, eos_1=151645, eos_2=151643,
                  token_embd_type=12, output_type=14)
    for k, v in expect.items():
        assert kv[k] == v, k
    assert kv["file_size"] == os.path.getsize(ASMBIN)
    v_types = [l[asmbin.LAYER_TENSORS.index("attn_v")] for l in layers]
    d_types = [l[asmbin.LAYER_TENSORS.index("ffn_down_exps")] for l in layers]
    assert sorted(set(v_types)) == [12, 14] and v_types.count(14) == 24
    assert sorted(set(d_types)) == [12, 14] and d_types.count(14) == 24
    for l in layers:
        for slot in ("attn_norm", "attn_q_norm", "attn_k_norm", "ffn_norm", "ffn_gate_inp"):
            assert l[asmbin.LAYER_TENSORS.index(slot)] == 0

TEXTS = [
    "Hello world", "Explain how a CPU cache works.", "¿Qué onda? Ñandú y café ☕",
    "def f(x):\n    return x * 2\n\n\nprint(f(21))", "hello  world   with    spaces", "  leading spaces",
    "The year 2024 has 365 days and pi is 3.14159.", "It's I'LL we've they'd", "中文测试，你好世界。",
    "a\n\nb\r\nc\t\td", "x=1;y=22;z=333;w=4444", "!!!??? ... ---",
]


@pytest.mark.parametrize("text", TEXTS)
def test_real_tokenize(text):
    """--tokenize = llama-tokenize (same GGUF, pre-tokenizer qwen2) = the Python oracle."""
    ASMBIN = real_path("ASMBIN")
    TOKJSON = real_path("TOKJSON")
    GGUF = real_path("GGUF")
    LLAMA_BIN = real_path("LLAMA_BIN")
    p = subprocess.run([BIN, "-m", ASMBIN, "--tokenize", text], capture_output=True, text=True, timeout=120)
    assert p.returncode == 0, p.stderr
    got = [int(x) for x in p.stdout.strip()[len("tokens="):].split(",")]
    assert got == llama_cpp.tokenize(LLAMA_BIN, GGUF, text)
    assert got == encode_qwen(TOKJSON, text)


def test_real_chat_template_matches_gguf():
    """llama_cpp.chat_prompt (= chat_build of moe/chat.asm) follows tokenizer.chat_template: the
    pieces it uses are in the template, and if jinja2 is installed the rendering is identical."""
    from gguf import GGUFReader
    field = GGUFReader(real_path("GGUF")).fields["tokenizer.chat_template"]
    src = bytes(field.parts[field.data[0]]).decode("utf-8")
    for piece in [r"{{- '<|im_start|>' + message.role + '\n' + message.content + '<|im_end|>' + '\n' }}",
                  r"{{- '<|im_start|>assistant\n' }}",
                  r"{%- if enable_thinking is defined and enable_thinking is false %}",
                  r"{{- '<think>\n\n</think>\n\n' }}"]:
        assert piece in src, piece
    try:
        import jinja2
    except ImportError:
        return                                  # jinja2 is optional (not in the venv)
    tmpl = jinja2.Environment().from_string(src)
    for think in (True, False):
        extra = {} if think else {"enable_thinking": False}
        got = tmpl.render(messages=[{"role": "user", "content": "Hola"}], add_generation_prompt=True, **extra)
        assert got == llama_cpp.chat_prompt("Hola", think)


def test_real_tokenizer_json_matches_gguf():
    """The converter check (verify_tokenizer, padding ids included) holds for the real files."""
    from gguf import GGUFReader
    from asmbin_tokenizer import load_tokenizer_json
    from export_gguf import verify_tokenizer
    verify_tokenizer(load_tokenizer_json(real_path("TOKJSON")), GGUFReader(real_path("GGUF")))
