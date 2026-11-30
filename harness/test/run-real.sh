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
bun test --timeout 120000 test/real-engine.test.ts test/engine-marked.test.ts "$@"
