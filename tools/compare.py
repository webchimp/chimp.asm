#!/usr/bin/env python3
"""Validación nivel 3 (spec sección 10): asm-moe contra llama.cpp con el mismo GGUF.
  1. Tokenización: --tokenize de cada prompt = llama-tokenize, y los ids con la plantilla de chat
     que usa -p (leídos del --dump) = llama-tokenize del prompt con la plantilla.
  2. Generación greedy de N tokens (32) con -p en asm-moe y llama-server (a partir de los mismos
     ids). Criterio: secuencias idénticas hasta N tokens o hasta EOS. Se tolera la primera
     divergencia, en el paso k, solo como empate numérico: el token de cada motor es el top-2 del
     otro y margen_asm + margen_llama (lo que se movió la diferencia de logits del par) < --tie
     (1.0). Las sumas no son bit a bit iguales y el redondeo Q8_K se amplifica en 48 capas: aun con
     la caché KV en f32, sin flash attention ni repack, los logits difieren ~0.1-0.4.
  3. --bench: tg64 con los mismos hilos en los dos motores, ya calientes; valores por corrida.
Uso: python tools/compare.py --model $ASMBIN --gguf $GGUF [--llama-bin $LLAMA_BIN] [-t 8]
                             [-n 32] [--tie 1.0] [--bench [-r 5]]
Corridas pesadas (~18.6 GB cada motor): nada más pesado en paralelo."""
import argparse
import json
import os
import statistics
import subprocess
import sys
import tempfile

import numpy as np

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import llama_cpp  # noqa: E402
import moe_dump  # noqa: E402
from bench_moe import tok_s  # noqa: E402

REPO = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
BIN = os.path.join(REPO, "build", "asm-moe")
EOS = (151645, 151643)
PROMPTS = [  # (texto, pensamiento)
    ("Explain how a CPU cache works in 3 concise sentences.", False),
    ("Escribe un haiku sobre el mar.", False),
    ("Write a Python function that checks whether a number is prime.", False),
    ("What is 17 * 23?", True),
    ("¿Cuál es la capital de Australia y por qué no es Sídney?", True),
]


class CompareError(Exception):
    pass


def asm_tokenize(model, text):
    p = subprocess.run([BIN, "-m", model, "--tokenize", text], capture_output=True, text=True, timeout=300)
    if p.returncode != 0:
        sys.exit(f"error: asm-moe --tokenize falló: {p.stderr}")
    return [int(x) for x in p.stdout.strip()[len("tokens="):].split(",") if x]


def asm_generate(model, text, think, n, threads):
    """-p greedy with --dump -> (prompt ids, generated ids incl. a final EOS, margins, top-2 ids)."""
    with tempfile.TemporaryDirectory() as d:
        dump = os.path.join(d, "l3.dump")
        args = [BIN, "-m", model, "-p", text, "-n", str(n), "-t", str(threads), "--ctx", "512", "--temp", "0",
                "--dump", dump]
        if not think:
            args.append("--no-think")
        p = subprocess.run(args, capture_output=True, timeout=1800)
        if p.returncode != 0:
            sys.exit(f"error: asm-moe -p falló (código {p.returncode}): {p.stderr.decode()}")
        recs = moe_dump.read(dump)["records"]
    return from_dump(recs, n)


def from_dump(recs, n):
    """Records of a greedy --dump -> (prompt ids, generated ids cut at n / EOS, margins, top-2 ids).
    Checks that greedy was really used: every generated token fed back is the argmax of the
    logits of the record before it."""
    first = next((i for i, r in enumerate(recs) if r["logits"] is not None), None)
    if first is None:
        raise CompareError("el --dump de asm-moe no tiene registros con logits (no generó ningún token)")
    prompt = [r["token"] for r in recs[:first + 1]]
    gen, margins, top2 = [], [], []
    for i in range(first, len(recs)):
        lg = recs[i]["logits"]
        if lg is None:
            raise CompareError(f"el registro {i} del --dump (después del prompt) no tiene logits")
        order = np.argsort(-lg, kind="stable")[:2]
        if i + 1 < len(recs) and recs[i + 1]["token"] != int(order[0]):
            raise CompareError(f"asm-moe no generó en greedy: el token {i + 1} del --dump es "
                               f"{recs[i + 1]['token']}, pero el argmax de los logits anteriores es {int(order[0])}")
        gen.append(int(order[0]))
        margins.append(float(lg[order[0]] - lg[order[1]]))
        top2.append(int(order[1]))
    return prompt, cut(gen, n), margins, top2


def cut(tokens, n):
    """First n tokens, ending at the first EOS (included)."""
    out = []
    for t in tokens[:n]:
        out.append(t)
        if t in EOS:
            break
    return out


def judge(ours, margins, top2, theirs, their_margins, their_top2, tie):
    """First divergence of the two greedy sequences -> ("igual" | "aviso" | "FALLA", detail).
    A divergence at k is a numerical tie ("aviso") when each engine's token is the other's top-2
    and margin_asm + margin_llama (how much the logit difference of the pair moved) < tie."""
    for k in range(min(len(ours), len(theirs))):
        if ours[k] != theirs[k]:
            swing = margins[k] + their_margins[k]
            detail = (f"difieren en el token {k}: asm={ours[k]} llama={theirs[k]} margen asm={margins[k]:.4f}"
                      f" llama={their_margins[k]:.4f}")
            if theirs[k] == top2[k] and ours[k] == their_top2[k] and swing < tie:
                return "aviso", detail + f" (empate: cada uno es el top-2 del otro, {swing:.4f} < {tie})"
            return "FALLA", detail
    if len(ours) != len(theirs):
        return "FALLA", f"largos distintos: asm={len(ours)} llama={len(theirs)}"
    return "igual", f"{len(ours)} tokens idénticos, margen mínimo {min(margins[:len(ours)]):.4f}"


def level3(a):
    fails = 0
    print("## Tokenización")
    for text, think in PROMPTS:
        ours = asm_tokenize(a.model, text)
        theirs = llama_cpp.tokenize(a.llama_bin, a.gguf, text)
        ok = ours == theirs
        fails += not ok
        print(f"- {'igual' if ok else 'FALLA'}: {text!r} ({len(ours)} tokens)")
    runs = []
    for text, think in PROMPTS:
        runs.append(asm_generate(a.model, text, think, a.n, a.threads))
        tmpl = llama_cpp.tokenize(a.llama_bin, a.gguf, llama_cpp.chat_prompt(text, think), special=True)
        ok = runs[-1][0] == tmpl
        fails += not ok
        print(f"- plantilla {'igual' if ok else 'FALLA'}: {text!r} pensamiento={'sí' if think else 'no'}"
              f" ({len(tmpl)} tokens)")
    print(f"\n## Generación greedy ({a.n} tokens, -t {a.threads})")
    with llama_cpp.Server(a.llama_bin, a.gguf, a.threads) as srv:
        for (text, think), (prompt, ours, margins, top2) in zip(PROMPTS, runs):
            steps = srv.complete(prompt, a.n)
            theirs = cut([t for t, _ in steps], a.n)
            their_margins = [top[0][1] - top[1][1] for _, top in steps]   # logprob diff = logit diff
            their_top2 = [top[1][0] for _, top in steps]
            status, detail = judge(ours, margins, top2, theirs, their_margins, their_top2, a.tie)
            fails += status == "FALLA"
            print(f"- {status}: {text!r}: {detail}")
            print(f"    asm  : {ours}")
            print(f"    llama: {theirs}")
    return fails


def llama_bench(a, n, reps):
    exe = llama_cpp.check_bin(a.llama_bin, "llama-bench")
    p = subprocess.run([exe, "-m", a.gguf, "-p", "0", "-n", str(n), "-t", str(a.threads), "-r", str(reps),
                        "-o", "json"], capture_output=True, text=True, timeout=3600)
    if p.returncode != 0:
        sys.exit(f"error: llama-bench falló: {p.stderr[-2000:]}")
    return [float(x) for x in json.loads(p.stdout)[0]["samples_ts"]]


def bench(a):
    print(f"\n## Benchmark tg64, -t {a.threads}, {a.r} corridas por motor (después de calentar)")
    # Los dos archivos (18.6 GB cada uno) no caben juntos en la page cache de 40 GB: cada motor
    # se calienta con dos corridas completas que no se cuentan antes de medirlo.
    llama_bench(a, 64, 2)
    lv = llama_bench(a, 64, a.r)
    for _ in range(2):
        tok_s(a.model, a.threads, 64)
    av = [tok_s(a.model, a.threads, 64) for _ in range(a.r)]
    print("| motor | tok/s por corrida | media ± desv. est. |")
    print("| --- | --- | ---: |")
    for name, v in (("llama.cpp b12818", lv), ("asm-moe", av)):
        print(f"| {name} | {', '.join(f'{x:.2f}' for x in v)} | {statistics.mean(v):.2f} ± "
              f"{statistics.stdev(v) if len(v) > 1 else 0.0:.2f} |")


def main():
    ap = argparse.ArgumentParser(description="Validación nivel 3: asm-moe contra llama.cpp")
    ap.add_argument("--model", required=True, help=".asmbin de asm-moe")
    ap.add_argument("--gguf", required=True, help="el GGUF del que salió el .asmbin")
    ap.add_argument("--llama-bin", default=os.environ.get("LLAMA_BIN", ""))
    ap.add_argument("-t", "--threads", type=int, default=8)
    ap.add_argument("-n", type=int, default=32, help="tokens generados a comparar")
    ap.add_argument("--tie", type=float, default=1.0,
                    help="empate: margen asm + margen llama (logits) por debajo de este valor")
    ap.add_argument("--bench", action="store_true", help="además, tg64 de los dos motores")
    ap.add_argument("-r", type=int, default=5, help="corridas por motor en --bench")
    a = ap.parse_args()
    if a.n < 1:
        ap.error("-n tiene que ser al menos 1")
    if a.r < 1:
        ap.error("-r tiene que ser al menos 1")
    sys.stdout.reconfigure(line_buffering=True)     # progreso visible en corridas largas
    try:
        llama_cpp.check_bin(a.llama_bin, "llama-server")
        fails = level3(a)
        if a.bench:
            bench(a)
    except (llama_cpp.LlamaError, CompareError, moe_dump.DumpError) as e:
        sys.exit(f"error: {e}")
    print(f"\n{fails} fallas")
    sys.exit(1 if fails else 0)


if __name__ == "__main__":
    main()
