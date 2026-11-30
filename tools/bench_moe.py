#!/usr/bin/env python3
"""Generation speed of build/asm-moe (M4) with --bench, same thread counts as llama-bench.
Each run: prompt "Hola", then N generation forward passes (EOS ignored), prefill excluded.
Uso: python tools/bench_moe.py --model $ASMBIN [-t 4,6,8,12] [-r 3] [-n 64]
Imprime una tabla markdown: hilos | tok/s (media ± desviación estándar de r corridas);
el valor y la línea "bench:" de cada corrida van a stderr."""
import argparse
import os
import statistics
import subprocess
import sys

REPO = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
BIN = os.path.join(REPO, "build", "asm-moe")
PP_SEED = 0x9E3779B97F4A7C15


def pp_ids(vocab, n):
    """The ids of `asm-moe --bench-pp` (xorshift64* 12/25/27, multiplier 0x2545F4914F6CDD1D,
    id = ((r >> 32) * vocab) >> 32): uniform in [0, vocab), like llama-bench's random prompt."""
    x, out, m = PP_SEED, [], (1 << 64) - 1
    for _ in range(n):
        x ^= x >> 12
        x ^= (x << 25) & m
        x ^= x >> 27
        r = (x * 0x2545F4914F6CDD1D) & m
        out.append(((r >> 32) * vocab) >> 32)
    return out


def tok_s(model, threads, n):
    p = subprocess.run([BIN, "-m", model, "-p", "Hola", "-n", str(n + 1), "--ctx", str(n + 16),
                        "-t", str(threads), "--bench", "--raw", "--temp", "0"], capture_output=True, text=True, timeout=1800)
    if p.returncode != 0:
        sys.exit(f"error: asm-moe falló con -t {threads} (código {p.returncode}): {p.stderr}")
    line = next((l for l in p.stderr.splitlines() if l.startswith("bench: ")), None)
    if line is None:
        sys.exit(f"error: asm-moe con -t {threads} no imprimió la línea 'bench: ':\n{p.stderr}")
    try:
        kv = dict(f.split("=", 1) for f in line[len("bench: "):].split())
        forwards, value = int(kv["forwards"]), float(kv["tok_s"])
    except (KeyError, ValueError):
        sys.exit(f"error: no se pudo leer la línea de --bench: {line!r}")
    if forwards != n:
        sys.exit(f"error: se esperaban {n} forward passes y asm-moe hizo {forwards}: {line!r}")
    print(f"  -t {threads}: {value:.2f} tok/s ({line})", file=sys.stderr, flush=True)
    return value


def main():
    ap = argparse.ArgumentParser(description="tok/s de asm-moe con --bench")
    ap.add_argument("--model", required=True)
    ap.add_argument("-t", default="4,6,8,12", help="hilos, separados por comas")
    ap.add_argument("-r", type=int, default=3, help="repeticiones por número de hilos")
    ap.add_argument("-n", type=int, default=64, help="forward passes de generación por corrida")
    a = ap.parse_args()
    threads = [int(x) for x in a.t.split(",")]
    tok_s(a.model, threads[0], 8)                    # calentamiento: page cache del modelo
    print(f"| hilos | tok/s (tg{a.n}, {a.r} corridas) |")
    print("| ---: | ---: |")
    for t in threads:
        v = [tok_s(a.model, t, a.n) for _ in range(a.r)]
        sd = statistics.stdev(v) if len(v) > 1 else 0.0
        print(f"| {t} | {statistics.mean(v):.2f} ± {sd:.2f} |", flush=True)


if __name__ == "__main__":
    main()
