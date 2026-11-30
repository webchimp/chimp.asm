#!/usr/bin/env bash
# Pruebas de integración contra el motor real con el modelo sintético (rápidas, sin el modelo grande).
# Uso desde cualquier carpeta en WSL: bash harness/test/run-real.sh [argumentos extra de bun test]
# Compila el motor, arma en un temporal los dos modelos sintéticos (5 especiales y los 26 de Qwen3) y corre
# test/real-engine.test.ts y la parte de motor real de test/engine-marked.test.ts.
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
bun test --timeout 120000 test/real-engine.test.ts test/engine-marked.test.ts "$@" 2>&1 | tee "$OUT"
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
echo "run-real.sh: OK ($PASS pass, 0 skip)"
