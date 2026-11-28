# Entorno de llm-asm-moe. Uso: source /mnt/d/Work/llm-asm-moe/tools/env.sh
export REPO=/mnt/d/Work/llm-asm-moe
export MODELS="$HOME/models/qwen3-30b-a3b"
export GGUF="$MODELS/Qwen3-30B-A3B-Q4_K_M.gguf"
export TOKJSON="$MODELS/tokenizer.json"
export ASMBIN="$MODELS/qwen3-30b-a3b-q4km.asmbin"
export NASM="$HOME/.local/nasm-pkg/root/usr/bin/nasm"
export VENV="$HOME/venvs/llm-asm-moe"
_llama_server=$(find "$HOME/opt/llama-b12818" -name llama-server -type f 2>/dev/null | head -1)
export LLAMA_BIN="${_llama_server%/*}"
unset _llama_server
[ -n "$LLAMA_BIN" ] || echo "aviso: no se encontró llama.cpp en ~/opt/llama-b12818 (LLAMA_BIN vacío)" >&2
if [ -f "$VENV/bin/activate" ]; then . "$VENV/bin/activate"; fi
