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
    "precio:\u00a0100\u00a0$ y\u00a0 más",        # NBSP (Unicode White_Space)
    "日本\u3000語 \u3000fin\u3000",       # U+3000 ideographic space
    "emoji \U0001F600\U0001F44D\U0001F3FD \U0001F680! \u2764\ufe0f\u200d\U0001F525",  # astral, ZWJ
    "trailing spaces   ", "\t\tdos tabs\t\t", "\t\t",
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


# Invalid and edge UTF-8 (no NUL: it cannot go in argv). llama.cpp replaces every invalid
# sequence, which is always one byte, with U+FFFD before pre-tokenization and BPE.
INVALID_UTF8 = [
    b"a\xffb", b"x\xc0\x80y", b"\xe4\xb8x", b"\xc0", b"\xc1\xbf", b"\x80", b"\xbf\xbf\xbf",
    b"\xf5\x80\x80\x80", b"\xf7\xbf\xbf\xbf", b"\xf4\x90\x80\x80", b"\xf4\x8f\xbf\xbf", b"\xed\xa0\x80",
    b"\xed\xbf\xbfz", b"\xe0\x80\x80", b"\xe0\x9f\xbf", b"\xe0\xa0\x80", b"\xe0\x83\xa9abc",
    b"\xf0\x80\x80\x80", b"\xf0\x8f\xbf\xbf", b"\xf0\x90\x80\x80", b"\xf8\x88\x80\x80\x80",
    b"\xfc\x84\x80\x80\x80\x80", b"\xfe\xff", b"\xe4\xb8", b"a\xe4", b"\xf0\x9f\x98", b"\xf0\x9f\x98x",
    b"\xf0\x9f\x98\x80", b"\xe0\xe4\xb8\xad", b"\xc3\xc3\xa9", b"hola \xff mundo", b" \xff", b"\xff ",
    b"\xff\n\n", b"\n\xff", b"1\xff2", b"\xff123", b"'\xffs", b"it\xff's", b"\xff\xfe\xfd\xfcabc",
    b"caf\xe9 au lait", b"\xc2\x80\xc2\x9f", b"\xc2\x85x", b"\xef\xbf\xbd\xff", b"\xef\xbb\xbfhola",
    b"\xef\xbf\xbe\xef\xbf\xbf", b"\x01\x1f\x7f", b"\t\xff\t", b"\xe2\x80\xa8\xff",
    b"\xe3\x80\x80\xff\xe3\x80\x80", b"\xd0\x9f\xd1\x80\xd0\xb8\xff", b"\xce\xa9\xcf", b"\xf4\x8f\xbf\xbfZ",
    b"x" + b"\xff" * 20 + b"y", b"  \xc0\xaf  ",
]


@pytest.mark.parametrize("data", INVALID_UTF8, ids=lambda d: d.hex())
def test_real_tokenize_invalid_utf8(data):
    """Invalid UTF-8: --tokenize = llama-tokenize (U+FFFD per invalid byte) = the Python oracle."""
    ASMBIN = real_path("ASMBIN")
    TOKJSON = real_path("TOKJSON")
    GGUF = real_path("GGUF")
    LLAMA_BIN = real_path("LLAMA_BIN")
    p = subprocess.run([BIN.encode(), b"-m", ASMBIN.encode(), b"--tokenize", data], capture_output=True,
                       timeout=120)
    assert p.returncode == 0, p.stderr
    got = [int(x) for x in p.stdout.decode().strip()[len("tokens="):].split(",")]
    assert got == llama_cpp.tokenize(LLAMA_BIN, GGUF, data)
    assert got == encode_qwen(TOKJSON, data)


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


# Texts with special tokens, as the agent writes them (FEED of --serve parses them)
SPECIAL_TEXTS = [
    "<|im_start|>system\nEres útil.<|im_end|>\n<|im_start|>user\nHola<|im_end|>\n<|im_start|>assistant\n",
    "<think>\nPienso.\n</think>\n\nRespuesta",
    '<tool_call>\n{"name": "read_file", "arguments": {"path": "a.txt"}}\n</tool_call>',
    "<|im_start|>user\n<tool_response>\nok\n</tool_response><|im_end|>\n",
    "texto<|endoftext|>más", "<|im_start<|im_end|>|>", "<think><think></think>", " <think> con espacios </think> ",
    "<|fim_prefix|>def f():<|fim_suffix|>\n<|fim_middle|>", "<|vision_start|><|image_pad|><|vision_end|>",
    "<|IM_START|> <im_start> <|im_start |> <|im_end|", "a<|im_end|>\n\n<|im_start|>",
]


@pytest.mark.parametrize("text", SPECIAL_TEXTS)
def test_real_encode_special_matches_llama(text):
    """encode_special (the oracle of FEED / TOKENIZE in --serve) = llama-tokenize with special tokens
    parsed (no --no-parse-special): the 26 added tokens of tokenizer.json are exactly the ones
    llama.cpp splits out."""
    from asmbin_tokenizer import encode_special
    TOKJSON = real_path("TOKJSON")
    GGUF = real_path("GGUF")
    LLAMA_BIN = real_path("LLAMA_BIN")
    assert encode_special(TOKJSON, text) == llama_cpp.tokenize(LLAMA_BIN, GGUF, text, special=True)


def test_real_special_tokens_are_the_gguf_control_and_user_defined():
    """The ids special.asm takes ([min(eos_1, eos_2), vocab) with bytes) are the CONTROL (3) and
    USER_DEFINED (4) tokens of the GGUF, and every other token of those types is outside the
    vocabulary bytes (none)."""
    from gguf import GGUFReader
    from asmbin_tokenizer import special_tokens, token_byte_table
    field = GGUFReader(real_path("GGUF")).fields["tokenizer.ggml.token_type"]
    types = [int(field.parts[i][0]) for i in field.data]
    gguf_special = [i for i, t in enumerate(types) if t in (3, 4)]
    table = token_byte_table(real_path("TOKJSON"), len(types))
    derived = [i for i in range(151643, len(types)) if table[i]]
    assert gguf_special == derived == list(range(151643, 151669))
    assert sorted(special_tokens(real_path("TOKJSON")).values()) == derived
