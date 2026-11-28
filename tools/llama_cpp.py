"""Wrappers around the precompiled llama.cpp binaries ($LLAMA_BIN): llama-tokenize (token ids of
a text). Validation level 3 (tools/compare.py) adds llama-server here."""
import ast
import os
import subprocess


class LlamaError(Exception):
    pass


def check_bin(llama_bin, name):
    if not llama_bin:
        raise LlamaError("falta $LLAMA_BIN (corre 'source tools/env.sh'; llama.cpp va en ~/opt/llama-b12818)")
    path = os.path.join(llama_bin, name)
    if not os.access(path, os.X_OK):
        raise LlamaError(f"no existe o no es ejecutable: {path}")
    return path


def tokenize(llama_bin, gguf, text, special=False):
    """Token ids of `text` with llama-tokenize. special=True parses <|im_start|> etc."""
    args = [check_bin(llama_bin, "llama-tokenize"), "-m", gguf, "-p", text, "--ids", "--log-disable"]
    if not special:
        args.append("--no-parse-special")
    p = subprocess.run(args, capture_output=True, text=True, timeout=600)
    lines = [ln for ln in p.stdout.splitlines() if ln.startswith("[")]
    if p.returncode != 0 or not lines:
        raise LlamaError(f"llama-tokenize falló (código {p.returncode}): {p.stderr[-1000:]}")
    return list(ast.literal_eval(lines[-1]))
