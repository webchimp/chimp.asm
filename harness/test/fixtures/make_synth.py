"""Construye el modelo sintético de las pruebas del motor (tests/tools/synth.py) como .asmbin para
la prueba de integración del harness. Uso (con tools/env.sh cargado):
    python3 harness/test/fixtures/make_synth.py DIRECTORIO [--qwen-specials]
Sin opciones escribe DIRECTORIO/chat.asmbin: el modelo de tests/tools/test_cli.py, con 5 tokens
especiales (260 <|endoftext|>, 261 <|im_start|>, 262 <|im_end|>, 263 <think>, 264 </think>).
Con --qwen-specials escribe DIRECTORIO/chat-qwen.asmbin: el mismo modelo con los 26 especiales de
Qwen3 (ids 260-285: los 5 de arriba en el mismo orden y luego los otros 21 en el orden de Qwen3), para
probar <tool_call>/<tool_response> marcados contra el motor real. Imprime la ruta del .asmbin."""
import os
import sys

REPO = os.environ.get("CHIMP_REPO") or os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "..", ".."))
sys.path.insert(0, os.path.join(REPO, "tools"))
sys.path.insert(0, os.path.join(REPO, "tests", "tools"))

import synth  # noqa: E402
from export_gguf import export  # noqa: E402

# Los 26 especiales de Qwen3 en su orden (151643-151668), como SPECIAL_TEXTS de harness/src/agent/template.ts.
QWEN3_SPECIALS = [
    "<|endoftext|>", "<|im_start|>", "<|im_end|>", "<|object_ref_start|>", "<|object_ref_end|>",
    "<|box_start|>", "<|box_end|>", "<|quad_start|>", "<|quad_end|>", "<|vision_start|>",
    "<|vision_end|>", "<|vision_pad|>", "<|image_pad|>", "<|video_pad|>", "<tool_call>",
    "</tool_call>", "<|fim_prefix|>", "<|fim_middle|>", "<|fim_suffix|>", "<|fim_pad|>",
    "<|repo_name|>", "<|file_sep|>", "<tool_response>", "</tool_response>", "<think>", "</think>",
]

args = [a for a in sys.argv[1:] if not a.startswith("--")]
qwen = "--qwen-specials" in sys.argv[1:]
if len(args) != 1 or any(a.startswith("--") and a != "--qwen-specials" for a in sys.argv[1:]):
    sys.exit("usage: make_synth.py DIR [--qwen-specials]")

out = os.path.abspath(args[0])
name = "chat-qwen" if qwen else "chat"
work = os.path.join(out, name + ".build")
os.makedirs(work, exist_ok=True)
if qwen:
    # synth lee SPECIAL y VOCAB_SIZE al construir: los primeros 5 no cambian (EOS_ID 262 sigue siendo
    # <|im_end|>); el motor toma como especial todo id >= <|endoftext|> que tenga bytes (moe/special.asm).
    first = list(synth.SPECIAL)
    synth.SPECIAL = first + [s for s in QWEN3_SPECIALS if s not in first]
    synth.VOCAB_SIZE = 260 + len(synth.SPECIAL) + 1  # + 1 de relleno, como el original
s = synth.make_forward_model(work)
path = os.path.join(out, name + ".asmbin")
export(s["gguf"], s["tokenizer"], path, expect="none")
print(path)
