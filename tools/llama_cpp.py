"""Wrappers around the precompiled llama.cpp binaries ($LLAMA_BIN) for validation level 3:
llama-tokenize (token ids of a text) and llama-server (greedy completion from token ids, with
the top-2 log-probabilities of every generated token)."""
import ast
import json
import os
import socket
import subprocess
import tempfile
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


def check_port_free(host, port):
    """LlamaError if something already listens on host:port (a llama-server left running would
    answer /health instead of ours). SO_REUSEADDR, as llama-server, so TIME_WAIT does not count."""
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        try:
            s.bind((host, port))
        except OSError as e:
            raise LlamaError(f"el puerto {port} ya está en uso ({e.strerror}); ¿quedó un llama-server corriendo? "
                             f"revisa con 'pgrep -a llama-server'") from None


# Sampler settings pinned in every /completion request so that only top-k 1 decides (greedy),
# whatever the server defaults are: no penalties, no DRY, no mirostat, only the top_k sampler.
NEUTRAL = dict(temperature=0.0, top_k=1, repeat_penalty=1.0, presence_penalty=0.0, frequency_penalty=0.0,
               dry_multiplier=0.0, mirostat=0, samplers=["top_k"])


class Server:
    """llama-server with one slot on 127.0.0.1:port; use as a context manager. If startup fails in
    any way (exit, timeout, Ctrl-C) the process is terminated: no orphan with 18.6 GB loaded.
    Its stderr goes to a temporary file (a PIPE nobody reads would block it at 64 KB)."""

    def __init__(self, llama_bin, gguf, threads, port=8099, ctx=1024, extra=(), startup_timeout=900):
        self.args = [check_bin(llama_bin, "llama-server"), "-m", gguf, "-t", str(threads), "-c", str(ctx),
                     "-np", "1", "--host", "127.0.0.1", "--port", str(port), *extra]
        self.port = port
        self.url = f"http://127.0.0.1:{port}"
        self.startup_timeout = startup_timeout
        self.proc = None
        self.log = None

    def log_tail(self, n=2000):
        if self.log is None:
            return ""
        self.log.flush()
        self.log.seek(0, os.SEEK_END)
        size = self.log.tell()
        self.log.seek(max(0, size - n))
        return self.log.read().decode("utf-8", "replace")

    def __enter__(self):
        check_port_free("127.0.0.1", self.port)
        self.log = tempfile.TemporaryFile()
        try:
            self.proc = subprocess.Popen(self.args, stdout=subprocess.DEVNULL, stderr=self.log)
            self._wait_ready()
        except BaseException:
            self.__exit__(None, None, None)
            raise
        return self

    def _wait_ready(self):
        deadline = time.time() + self.startup_timeout
        while time.time() < deadline:
            if self.proc.poll() is not None:
                raise LlamaError(f"llama-server terminó (código {self.proc.returncode}): {self.log_tail()}")
            try:
                with urllib.request.urlopen(self.url + "/health", timeout=5) as r:
                    ok = json.load(r).get("status") == "ok"
            except (urllib.error.URLError, OSError, ValueError):
                ok = False
            if ok:
                if self.proc.poll() is not None:
                    raise LlamaError(f"respondió /health en el puerto {self.port} pero nuestro llama-server "
                                     f"ya terminó (código {self.proc.returncode}): {self.log_tail()}")
                return
            time.sleep(2)
        raise LlamaError(f"llama-server no respondió en {self.startup_timeout:g} s: {self.log_tail()}")

    def __exit__(self, *exc):
        if self.proc is not None and self.proc.poll() is None:
            self.proc.terminate()
            try:
                self.proc.wait(timeout=60)
            except subprocess.TimeoutExpired:
                self.proc.kill()
                self.proc.wait()
        if self.log is not None:
            self.log.close()
            self.log = None

    def complete(self, ids, n):
        """Greedy completion of the prompt `ids`: up to n tokens (stops at EOS). Returns a list of
        (token id, [(id, logprob) of the top 2]) per generated token. Checks that the server took
        the pinned sampler settings (when it echoes them) and that every token is its own top-1."""
        body = dict(prompt=list(ids), n_predict=n, n_probs=2, cache_prompt=False, return_tokens=True,
                    post_sampling_probs=False, **NEUTRAL)
        req = urllib.request.Request(self.url + "/completion", data=json.dumps(body).encode(),
                                     headers={"Content-Type": "application/json"})
        with urllib.request.urlopen(req, timeout=1800) as r:
            res = json.load(r)
        return parse_completion(res)


def parse_completion(res):
    """complete() on the JSON answer of /completion (see there)."""
    gs = res.get("generation_settings", {})
    for k, v in NEUTRAL.items():
        if k in gs and gs[k] != v:
            raise LlamaError(f"llama-server no aplicó {k}={v!r} (usó {gs[k]!r})")
    out = []
    for k, step in enumerate(res["completion_probabilities"]):
        top = [(t["id"], t["logprob"]) for t in step["top_logprobs"]]
        best = max(lp for _, lp in top)
        if not any(t == step["id"] and lp == best for t, lp in top):
            raise LlamaError(f"llama-server no eligió su top-1 en el token {k}: id={step['id']}, top={top}")
        out.append((step["id"], top))
    if [t for t, _ in out] != list(res["tokens"]):
        raise LlamaError("llama-server: 'tokens' y 'completion_probabilities' no coinciden")
    return out
