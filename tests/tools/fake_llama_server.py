"""Stand-in for llama-server in the tests of tools/llama_cpp.py (no model, no llama.cpp).
Takes llama-server's arguments (only --port matters). FAKE_MODE:
  ok    : /health -> {"status": "ok"}; POST /completion stores the body in $FAKE_BODY and answers
          the JSON of $FAKE_RESPONSE
  never : /health -> 503 {"status": "loading"} forever
  spam  : 300 KB on stderr first (a PIPE nobody reads blocks at 64 KB), then as "ok"
  die   : one line on stderr, sleep $FAKE_DELAY seconds, exit 3"""
import json
import os
import sys
import time
from http.server import BaseHTTPRequestHandler, HTTPServer

args = sys.argv[1:]
port = int(args[args.index("--port") + 1])
mode = os.environ.get("FAKE_MODE", "ok")
if mode == "die":
    sys.stderr.write("fake: no se pudo cargar el modelo\n")
    sys.stderr.flush()
    time.sleep(float(os.environ.get("FAKE_DELAY", "0")))
    sys.exit(3)
if mode == "spam":
    sys.stderr.write("x" * 300000 + "\nfin del spam\n")
    sys.stderr.flush()


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def send(self, code, obj):
        data = json.dumps(obj).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        if mode == "never":
            self.send(503, {"status": "loading"})
        else:
            self.send(200, {"status": "ok"})

    def do_POST(self):
        body = self.rfile.read(int(self.headers["Content-Length"]))
        with open(os.environ["FAKE_BODY"], "wb") as f:
            f.write(body)
        with open(os.environ["FAKE_RESPONSE"], encoding="utf-8") as f:
            self.send(200, json.load(f))


HTTPServer(("127.0.0.1", port), Handler).serve_forever()
