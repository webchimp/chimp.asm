#!/usr/bin/env python3
"""Genera moe/unicode_ranges.inc: clases Unicode de los code points >= 0x80 para el
pre-tokenizador de Qwen2 (moe/pretok.asm). Clase 1 = \\p{L}, 2 = \\p{N}, 3 = espacio
(propiedad White_Space); lo que no aparece en la tabla es "otro".
Uso: python tools/gen_unicode_ranges.py [--check]
--check no escribe nada: falla (código 1) si el archivo no coincide con lo generado."""
import os
import sys
import unicodedata

REPO = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT = os.path.join(REPO, "moe", "unicode_ranges.inc")

# White_Space de Unicode fuera de ASCII (PropList.txt)
WHITE_SPACE = {0x85, 0xA0, 0x1680, *range(0x2000, 0x200B), 0x2028, 0x2029, 0x202F, 0x205F, 0x3000}
CLS_L, CLS_N, CLS_WS = 1, 2, 3


def cls(cp):
    if cp in WHITE_SPACE:
        return CLS_WS
    cat = unicodedata.category(chr(cp))
    if cat[0] == "L":
        return CLS_L
    if cat[0] == "N":
        return CLS_N
    return 0


def ranges():
    out = []
    for cp in range(0x80, 0x110000):
        k = cls(cp)
        if k == 0:
            continue
        if out and out[-1][2] == k and out[-1][1] == cp - 1:
            out[-1][1] = cp
        else:
            out.append([cp, cp, k])
    return out


def render():
    r = ranges()
    lines = [
        "; unicode_ranges.inc — GENERADO por tools/gen_unicode_ranges.py; no editar a mano.",
        f"; Unicode {unicodedata.unidata_version} (unicodedata de Python). Rangos [inicio, fin] de code",
        "; points >= 0x80 ordenados por inicio: clase 1 = \\p{L}, 2 = \\p{N}, 3 = White_Space.",
        f"%define UCLS_N {len(r)}",
        "ucls_ranges:",
    ]
    lines += [f"    dd 0x{a:06X}, 0x{b:06X}, {k}" for a, b, k in r]
    return "\n".join(lines) + "\n"


def main():
    text = render()
    if "--check" in sys.argv[1:]:
        try:
            with open(OUT, encoding="utf-8") as f:
                same = f.read() == text
        except OSError:
            same = False
        if not same:
            sys.exit(f"error: {OUT} no coincide con lo generado; corre tools/gen_unicode_ranges.py")
        return
    with open(OUT, "w", encoding="utf-8", newline="\n") as f:
        f.write(text)
    print(f"{OUT}: {text.count(chr(10)) - 5} rangos")


if __name__ == "__main__":
    main()
