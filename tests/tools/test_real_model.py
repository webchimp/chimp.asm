import os
import subprocess

import pytest

from conftest import REPO
import asmbin
from asmbin_tokenizer import encode_like_asm
from test_loader import parse_info

ASMBIN = os.environ.get("ASMBIN", "")
TOKJSON = os.environ.get("TOKJSON", "")
BIN = os.path.join(REPO, "build", "asm-moe")
pytestmark = pytest.mark.skipif(not os.path.exists(ASMBIN), reason="no existe $ASMBIN")


def test_real_info():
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


@pytest.mark.parametrize("text", ["Hello world", "Explain how a CPU cache works.",
                                  "¿Qué onda? Ñandú y café ☕", "def f(x):\n    return x * 2"])
def test_real_tokenize(text):
    p = subprocess.run([BIN, "-m", ASMBIN, "--tokenize", text], capture_output=True, text=True)
    assert p.returncode == 0, p.stderr
    got = [int(x) for x in p.stdout.strip()[len("tokens="):].split(",")]
    assert got == encode_like_asm(TOKJSON, text)
