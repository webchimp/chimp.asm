"""Python driver of `build/asm-moe --serve` for the tests (protocol: moe/serve.asm and the agent
spec, section 3). Every reader checks the exact grammar of the events it gets."""
import os
import re
import signal
import subprocess
import tempfile

from conftest import REPO

BIN = os.path.join(REPO, "build", "asm-moe")

READY_RE = re.compile(rb"READY ctx=(\d+) vocab=(\d+) threads=(\d+)\n\Z")
INFO_RE = re.compile(rb"INFO pos=(\d+) ctx=(\d+) vocab=(\d+) threads=(\d+) gen=([01]) batch=(\d+) kvfmt=(\d+) "
                     rb"model=(\d+)\n\Z")
INFO_KEYS = ("pos", "ctx", "vocab", "threads", "gen", "batch", "kvfmt", "model")


def info_core(d):
    """The five fields INFO had before sub-project 3 (pos, ctx, vocab, threads, gen)."""
    return {k: d[k] for k in INFO_KEYS[:5]}
FED_RE = re.compile(rb"FED (\d+) (\d+)\n\Z")
OK_RE = re.compile(rb"OK (\d+)\n\Z")
TOK_RE = re.compile(rb"TOK (\d+) (\d+)\n\Z")
END_RE = re.compile(rb"END (eos|stop|limit|ctx|int) (\d+) (\d+) (\d+)\n\Z")
TOKS_RE = re.compile(rb"TOKS (\d+)((?: \d+)*)\n\Z")
ERR_RE = re.compile(rb"ERR (CMD|ARG|STATE|INT|FORMAT|MODEL|IO \d+|CTX \d+ \d+|BIG \d+)\n\Z")
SAVED_RE = re.compile(rb"SAVED (\d+) (\d+) (\d+)\n\Z")
LOADED_RE = re.compile(rb"LOADED (\d+) (\d+)\n\Z")


class ProtocolError(AssertionError):
    pass


class Serve:
    """One `asm-moe --serve` process. stderr goes to a temporary file (err())."""

    def __init__(self, model, *args, timeout=600, cwd=None):
        self.timeout = timeout
        self.log = tempfile.TemporaryFile()
        self.p = subprocess.Popen([BIN, "-m", model, "--serve", *args], stdin=subprocess.PIPE,
                                  stdout=subprocess.PIPE, stderr=self.log, cwd=cwd)
        try:
            m = READY_RE.match(self.line())
            if not m:
                raise ProtocolError(f"sin READY: {self.err()}")
        except BaseException:
            self.p.kill()                                # no __exit__ yet: don't leave 18 GB behind
            self.p.wait()
            raise
        self.ctx, self.vocab, self.threads = (int(x) for x in m.groups())

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        self.close()

    def close(self):
        if self.p.poll() is None:
            try:
                self.p.stdin.close()
            except OSError:
                pass
            try:
                self.p.wait(timeout=60)
            except subprocess.TimeoutExpired:
                self.p.kill()
                self.p.wait()
        self.p.stdout.close()
        self.log.close()

    def err(self):
        self.log.flush()
        self.log.seek(0)
        return self.log.read().decode("utf-8", "replace")

    # --- raw I/O ---
    def send(self, data: bytes):
        self.p.stdin.write(data)
        self.p.stdin.flush()

    def line(self) -> bytes:
        s = self.p.stdout.readline()
        if not s.endswith(b"\n"):
            raise ProtocolError(f"fin de la salida (código {self.p.poll()}): {s!r} {self.err()}")
        return s

    def read(self, n) -> bytes:
        data = self.p.stdout.read(n) if n else b""
        if len(data) != n:
            raise ProtocolError(f"faltan bytes: {len(data)} de {n}")
        return data

    def sigint(self):
        self.p.send_signal(signal.SIGINT)

    # --- commands ---
    def expect(self, regex, s):
        m = regex.match(s)
        if not m:
            raise ProtocolError(f"evento inesperado {s!r}")
        return m

    def answer(self):
        """Next one-line answer: ('ERR', 'CTX 5 3'), ('FED', k, pos), ('OK', pos), ('TOKS', [ids]),
        ('INFO', dict), ('SAVED', count, bytes, hash) or ('LOADED', count, hash)."""
        s = self.line()
        if s.startswith(b"ERR "):
            return ("ERR", self.expect(ERR_RE, s).group(1).decode())
        if s.startswith(b"FED "):
            k, pos = self.expect(FED_RE, s).groups()
            return ("FED", int(k), int(pos))
        if s.startswith(b"OK "):
            return ("OK", int(self.expect(OK_RE, s).group(1)))
        if s.startswith(b"TOKS "):
            k, rest = self.expect(TOKS_RE, s).groups()
            ids = [int(x) for x in rest.split()]
            if len(ids) != int(k):
                raise ProtocolError(f"TOKS {k} con {len(ids)} ids")
            return ("TOKS", ids)
        if s.startswith(b"INFO "):
            g = [int(x) for x in self.expect(INFO_RE, s).groups()]
            return ("INFO", dict(zip(INFO_KEYS, g)))
        if s.startswith(b"SAVED "):
            return ("SAVED", *(int(x) for x in self.expect(SAVED_RE, s).groups()))
        if s.startswith(b"LOADED "):
            return ("LOADED", *(int(x) for x in self.expect(LOADED_RE, s).groups()))
        raise ProtocolError(f"evento inesperado {s!r}")

    def feed(self, data: bytes):
        self.send(b"FEED %d\n" % len(data) + data)
        return self.answer()

    def tokenize(self, data: bytes):
        self.send(b"TOKENIZE %d\n" % len(data) + data)
        return self.answer()

    def mfeed(self, data: bytes):
        """FEED with marked special tokens: only "\\x00" + a special token's text is that token."""
        self.send(b"MFEED %d\n" % len(data) + data)
        return self.answer()

    def mtokenize(self, data: bytes):
        self.send(b"MTOKENIZE %d\n" % len(data) + data)
        return self.answer()

    def trunc(self, pos):
        self.send(b"TRUNC %d\n" % pos)
        return self.answer()

    def reset(self):
        self.send(b"RESET\n")
        return self.answer()

    def save(self, count, path):
        p = os.fsencode(path) if not isinstance(path, bytes) else path
        self.send(b"SAVE %d %d\n" % (count, len(p)) + p)
        return self.answer()

    def load(self, path):
        p = os.fsencode(path) if not isinstance(path, bytes) else path
        self.send(b"LOAD %d\n" % len(p) + p)
        return self.answer()

    def info(self):
        self.send(b"INFO\n")
        a = self.answer()
        if a[0] != "INFO":
            raise ProtocolError(f"INFO -> {a}")
        return a[1]

    def gen_cmd(self, max_tokens=0, temp="0", top_p="1", seed=0, stops=()):
        return b"GEN %d %s %s %d %d%s\n" % (max_tokens, temp.encode(), top_p.encode(), seed, len(stops),
                                           b"".join(b" %d" % s for s in stops))

    def gen(self, max_tokens=0, temp="0", top_p="1", seed=0, stops=(), on_tok=None):
        """-> (tokens [(id, bytes)], ('END', reason, n, pos, ms)) or (None, ('ERR', ...)).
        on_tok(i, id) is called after the i-th TOK event (from 0)."""
        self.send(self.gen_cmd(max_tokens, temp, top_p, seed, stops))
        return self.read_gen(on_tok)

    def read_gen(self, on_tok=None):
        toks = []
        while True:
            s = self.line()
            if s.startswith(b"TOK "):
                tid, n = (int(x) for x in self.expect(TOK_RE, s).groups())
                toks.append((tid, self.read(n)))
                if on_tok:
                    on_tok(len(toks) - 1, tid)
                continue
            if s.startswith(b"END "):
                reason, n, pos, ms = self.expect(END_RE, s).groups()
                if int(n) != len(toks):
                    raise ProtocolError(f"END dice {int(n)} tokens y llegaron {len(toks)}")
                return toks, ("END", reason.decode(), int(n), int(pos), int(ms))
            if s.startswith(b"ERR ") and not toks:
                return None, ("ERR", self.expect(ERR_RE, s).group(1).decode())
            raise ProtocolError(f"evento inesperado en GEN: {s!r}")

    def quit(self):
        self.send(b"QUIT\n")
        return self.p.wait(timeout=60)
