# Entorno de llm-asm-moe. Uso (bash o zsh, desde cualquier carpeta): source tools/env.sh
# REPO sale de la ubicación de este archivo. MODELS, GGUF, TOKJSON, ASMBIN, VENV, NASM y
# LLAMA_BIN se pueden fijar antes de cargarlo; si no, se usan los valores de abajo.
_env_sh=""
if [ -n "${BASH_SOURCE:-}" ]; then
    _env_sh="${BASH_SOURCE[0]}"
elif [ -n "${ZSH_VERSION:-}" ]; then
    eval '_env_sh="${(%):-%x}"'
fi
if [ -n "$_env_sh" ]; then
    REPO=$(CDPATH= cd -- "$(dirname -- "$_env_sh")/.." && pwd)
elif [ -z "${REPO:-}" ] && [ -f "$PWD/tools/env.sh" ]; then
    REPO=$PWD                                   # otro shell: cargado desde la raíz del repo
fi
unset _env_sh
export REPO
[ -n "$REPO" ] || echo "aviso: no se pudo deducir REPO; carga tools/env.sh con bash o zsh, o exporta REPO" >&2

export MODELS="${MODELS:-$HOME/models/qwen3-30b-a3b}"
export GGUF="${GGUF:-$MODELS/Qwen3-30B-A3B-Q4_K_M.gguf}"
export TOKJSON="${TOKJSON:-$MODELS/tokenizer.json}"
export ASMBIN="${ASMBIN:-$MODELS/qwen3-30b-a3b-q4km.asmbin}"

# nasm: el del PATH (make usa "nasm") salvo que haya uno extraído de un .deb en ~/.local/nasm-pkg
[ -n "${NASM:-}" ] || unset NASM
if [ -z "${NASM:-}" ] && [ -x "$HOME/.local/nasm-pkg/root/usr/bin/nasm" ]; then
    export NASM="$HOME/.local/nasm-pkg/root/usr/bin/nasm"
fi

# llama.cpp b12818 precompilado (CPU): solo para el nivel 3 y el benchmark
if [ -z "${LLAMA_BIN:-}" ] || [ ! -x "$LLAMA_BIN/llama-server" ]; then
    unset LLAMA_BIN
    _llama_server=$(find "$HOME/opt/llama-b12818" -name llama-server -type f 2>/dev/null | head -1)
    if [ -n "$_llama_server" ]; then
        export LLAMA_BIN="${_llama_server%/*}"
    else
        echo "aviso: no se encontró llama.cpp en ~/opt/llama-b12818 (LLAMA_BIN sin definir)" >&2
    fi
    unset _llama_server
fi

export VENV="${VENV:-$HOME/venvs/llm-asm-moe}"
if [ -f "$VENV/bin/activate" ]; then
    . "$VENV/bin/activate"
else
    echo "aviso: no existe el venv $VENV (ver README: python3 -m venv ...)" >&2
fi
