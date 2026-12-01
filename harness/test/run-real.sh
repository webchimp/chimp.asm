#!/usr/bin/env bash
# Pruebas de integración contra el motor real con el modelo sintético (rápidas, sin el modelo grande).
# Uso desde cualquier carpeta en WSL: bash harness/test/run-real.sh [argumentos extra de bun test]
# Compila el motor, arma en un temporal los dos modelos sintéticos (5 especiales y los 26 de Qwen3) y corre
# test/real-engine.test.ts, la parte de motor real de test/engine-marked.test.ts y test/screenshot-real.test.ts (con el
# navegador sin ventana real).
HARNESS=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
source "$HARNESS/../tools/env.sh"
set -euo pipefail
export PATH="$HOME/.bun/bin:$PATH"
make -s -C "$REPO" moe
SYNTH=$(mktemp -d /tmp/chimp-synth.XXXXXX)
trap 'rm -rf "$SYNTH"' EXIT
python3 "$HARNESS/test/fixtures/make_synth.py" "$SYNTH" > /dev/null
python3 "$HARNESS/test/fixtures/make_synth.py" "$SYNTH" --qwen-specials > /dev/null
export CHIMP_SYNTH_ASMBIN="$SYNTH/chat.asmbin"
export CHIMP_SYNTH_QWEN_ASMBIN="$SYNTH/chat-qwen.asmbin"
export CHIMP_SYNTH_MODEL="$CHIMP_SYNTH_ASMBIN"
cd "$HARNESS"
# Falla si bun falla, si no corrió ninguna prueba o si se saltó alguna (los describe de motor real se saltan solos
# cuando falta el motor, --serve o el modelo: aquí eso es un error, no un verde).
OUT="$SYNTH/bun-output.txt"
set +e
# screenshot-real.test.ts (Task 49) usa el navegador sin ventana (browser.path, CHIMP_BROWSER, ~/.cache/chimp/browser o el
# PATH): sin navegador se salta, y aquí eso es una falla
bun test --timeout 120000 test/real-engine.test.ts test/engine-marked.test.ts test/screenshot-real.test.ts "$@" 2>&1 | tee "$OUT"
status=${PIPESTATUS[0]}
set -e
[ "$status" -eq 0 ] || exit "$status"
# bun escribe " N pass", " N skip", " N fail" al final, y "(skip) ..." por cada prueba saltada
PASS=$(sed -n 's/^ *\([0-9][0-9]*\) pass$/\1/p' "$OUT" | tail -1)
SKIP=$(grep -c '^(skip)' "$OUT" || true)
if [ "${PASS:-0}" -le 0 ]; then
  echo "run-real.sh: FAIL: bun test ran no passing tests (pass=${PASS:-none})" >&2
  exit 1
fi
if [ "$SKIP" -gt 0 ] || grep -Eq '^ *[0-9]+ skip$' "$OUT"; then
  echo "run-real.sh: FAIL: $SKIP test(s) were skipped (engine, --serve or synthetic models missing?)" >&2
  exit 1
fi
# Presupuesto del prompt local con el tokenizador real (solo el vocabulario del GGUF; ligero)
if [ -n "${GGUF:-}" ] && [ -x "${LLAMA_BIN:-}/llama-tokenize" ]; then
  bun "$HARNESS/scripts/prompt-budget.ts" "$SYNTH" > /dev/null
  # el de siempre, el de web.inLocal (con web_fetch y web_search), el de 10 skills (Task 36), el de screenshot (Task 49) y
  # el de todo junto: los cinco caben
  for kind in "" "-web" "-skills" "-browser" "-all"; do
    # `|| true`: con set -e y pipefail, un llama-tokenize que falla abortaría aquí sin mensaje; así lo dice la guarda de abajo
    n=$(timeout 120 "$LLAMA_BIN/llama-tokenize" -m "$GGUF" --file "$SYNTH/local-preamble$kind.txt" --ids --log-disable 2>/dev/null | tail -1 | tr -cd ',' | wc -c || true)
    n=$((n + 1))
    case "$kind" in
      -web) what="local preamble with web_fetch and web_search" ;;
      -skills) what="local preamble with the skill tool and 10 skills" ;;
      -browser) what="local preamble with screenshot" ;;
      -all) what="local preamble with screenshot and 10 skills" ;;
      *) what="local preamble" ;;
    esac
    # sin ids (llama-tokenize no leyó el GGUF) no hay medición: no es un verde
    if [ "$n" -lt 100 ]; then
      echo "run-real.sh: FAIL: llama-tokenize returned $n ids for the $what" >&2
      exit 1
    fi
    if [ "$n" -gt 1500 ]; then
      echo "run-real.sh: FAIL: the $what is $n tokens (limit 1500)" >&2
      exit 1
    fi
    echo "run-real.sh: $what $n tokens (limit 1500)"
  done
else
  echo "run-real.sh: FAIL: GGUF or llama-tokenize missing; cannot measure the local preamble" >&2
  exit 1
fi
echo "run-real.sh: OK ($PASS pass, 0 skip)"
