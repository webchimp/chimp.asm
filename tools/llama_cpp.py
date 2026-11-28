"""Wrappers around the precompiled llama.cpp binaries ($LLAMA_BIN) for validation level 3:
llama-tokenize (token ids of a text) and llama-server (greedy completion from token ids, with
the top-2 log-probabilities of every generated token)."""
import ast
import json
import os
import subprocess
import time
import urllib.error
import urllib.request


class LlamaError(Exception):
    pass


def check_bin(llama_bin, name):
    if not llama_bin:
        raise LlamaError("falta $LLAMA_BIN (corre 'source tools/env.sh'; llama.cpp va en ~/opt/llama-b12818)")
    path = os.path.join(llama_bin, name)
    if not os.access(path, os.X_OK):
        raise LlamaError(f"no existe o no es ejecutable: {path}")
    return path


def chat_prompt(text, think=True):
    """The GGUF chat template (tokenizer.chat_template) for one user message with
    add_generation_prompt=True; enable_thinking=False appends the empty <think> block."""
    s = "<|im_start|>user\n" + text + "<|im_end|>\n<|im_start|>assistant\n"
    return s if think else s + "<think>\n\n</think>\n\n"


def tokenize(llama_bin, gguf, text, special=False):
    """Token ids of `text` with llama-tokenize. special=True parses <|im_start|> etc. `text` may be
    bytes (any bytes, invalid UTF-8 included): then it goes through --stdin, unchanged."""
    args = [check_bin(llama_bin, "llama-tokenize"), "-m", gguf, "--ids", "--log-disable"]
    if isinstance(text, bytes):
        args.append("--stdin")
        data = text
    else:
        args += ["-p", text]
        data = None
    if not special:
        args.append("--no-parse-special")
    p = subprocess.run(args, input=data, capture_output=True, timeout=600)
    out = p.stdout.decode("utf-8", "replace")
    lines = [ln for ln in out.splitlines() if ln.startswith("[")]
    if p.returncode != 0 or not lines:
        raise LlamaError(f"llama-tokenize falló (código {p.returncode}): "
                         f"{p.stderr.decode('utf-8', 'replace')[-1000:]}")
    return list(ast.literal_eval(lines[-1]))


class Server:
    """llama-server with one slot on 127.0.0.1:port; use as a context manager."""

    def __init__(self, llama_bin, gguf, threads, port=8099, ctx=1024, extra=()):
        self.args = [check_bin(llama_bin, "llama-server"), "-m", gguf, "-t", str(threads), "-c", str(ctx),
                     "-np", "1", "--host", "127.0.0.1", "--port", str(port), *extra]
        self.url = f"http://127.0.0.1:{port}"
        self.proc = None

    def __enter__(self):
        self.proc = subprocess.Popen(self.args, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, text=True)
        deadline = time.time() + 900
        while time.time() < deadline:
            if self.proc.poll() is not None:
                raise LlamaError(f"llama-server terminó (código {self.proc.returncode}): "
                                 f"{self.proc.stderr.read()[-2000:]}")
            try:
                with urllib.request.urlopen(self.url + "/health", timeout=5) as r:
                    if json.load(r).get("status") == "ok":
                        return self
            except (urllib.error.URLError, OSError, ValueError):
                pass
            time.sleep(2)
        raise LlamaError("llama-server no respondió en 15 minutos")

    def __exit__(self, *exc):
        self.proc.terminate()
        try:
            self.proc.wait(timeout=60)
        except subprocess.TimeoutExpired:
            self.proc.kill()

    def complete(self, ids, n):
        """Greedy completion of the prompt `ids`: up to n tokens (stops at EOS). Returns a list of
        (token id, [(id, logprob) of the top 2]) per generated token."""
        body = dict(prompt=list(ids), n_predict=n, temperature=0.0, top_k=1, n_probs=2, cache_prompt=False,
                    return_tokens=True, post_sampling_probs=False)
        req = urllib.request.Request(self.url + "/completion", data=json.dumps(body).encode(),
                                     headers={"Content-Type": "application/json"})
        with urllib.request.urlopen(req, timeout=1800) as r:
            res = json.load(r)
        out = []
        for step in res["completion_probabilities"]:
            top = [(t["id"], t["logprob"]) for t in step["top_logprobs"]]
            out.append((step["id"], top))
        if [t for t, _ in out] != list(res["tokens"]):
            raise LlamaError("llama-server: 'tokens' y 'completion_probabilities' no coinciden")
        return out
