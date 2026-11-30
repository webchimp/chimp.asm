// Gramáticas de Tree-sitter extra para resaltar código (OpenTUI trae JS/TS/TSX, Markdown y Zig).
// Se descargan la primera vez que se usan y quedan en caché (<dataPath>/tree-sitter); sin red, el
// código se ve sin colores.
import { addDefaultParsers, type FiletypeParserOptions } from "@opentui/core"

const GH = "https://github.com/tree-sitter"
const RAW = "https://raw.githubusercontent.com/tree-sitter"

function grammar(filetype: string, repo: string, version: string, aliases: string[] = []): FiletypeParserOptions {
  return {
    filetype,
    aliases,
    wasm: `${GH}/${repo}/releases/download/${version}/${repo}.wasm`,
    queries: { highlights: [`${RAW}/${repo}/${version}/queries/highlights.scm`] },
  }
}

export const EXTRA_GRAMMARS: FiletypeParserOptions[] = [
  grammar("python", "tree-sitter-python", "v0.23.6", ["py"]),
  grammar("bash", "tree-sitter-bash", "v0.23.3", ["sh", "shell", "zsh"]),
  grammar("json", "tree-sitter-json", "v0.24.8"),
  grammar("rust", "tree-sitter-rust", "v0.23.2", ["rs"]),
  grammar("c", "tree-sitter-c", "v0.23.4", ["h"]),
]

export function registerGrammars(): void {
  addDefaultParsers(EXTRA_GRAMMARS)
}
