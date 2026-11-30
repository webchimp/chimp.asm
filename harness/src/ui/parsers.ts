// Gramáticas de Tree-sitter extra para resaltar código (OpenTUI trae JS/TS/TSX, Markdown y Zig).
// chimp funciona sin red: las gramáticas (wasm + highlights.scm, versiones fijas) viven en
// harness/assets/grammars/<filetype>/ y se bajan una sola vez con `bun run fetch-grammars`
// (scripts/fetch-grammars.ts). Solo se registran las que están en disco; sin ellas el código se ve sin colores.
import { addDefaultParsers, type FiletypeParserOptions } from "@opentui/core"
import { existsSync } from "node:fs"
import { join } from "node:path"

/** Carpeta de las gramáticas incluidas en el repositorio. */
export const GRAMMAR_DIR = join(import.meta.dir, "..", "..", "assets", "grammars")

export interface GrammarSpec {
  filetype: string
  /** Repositorio de github.com/tree-sitter. */
  repo: string
  /** Etiqueta de la release (wasm) y del árbol (highlights.scm). */
  version: string
  aliases: string[]
}

export const GRAMMARS: GrammarSpec[] = [
  { filetype: "python", repo: "tree-sitter-python", version: "v0.23.6", aliases: ["py"] },
  { filetype: "bash", repo: "tree-sitter-bash", version: "v0.23.3", aliases: ["sh", "shell", "zsh"] },
  { filetype: "json", repo: "tree-sitter-json", version: "v0.24.8", aliases: [] },
  { filetype: "rust", repo: "tree-sitter-rust", version: "v0.23.2", aliases: ["rs"] },
  { filetype: "c", repo: "tree-sitter-c", version: "v0.23.4", aliases: ["h"] },
]

/** De dónde se bajan (solo scripts/fetch-grammars.ts usa la red). */
export function grammarUrls(g: GrammarSpec): { wasm: string; highlights: string } {
  return {
    wasm: `https://github.com/tree-sitter/${g.repo}/releases/download/${g.version}/${g.repo}.wasm`,
    highlights: `https://raw.githubusercontent.com/tree-sitter/${g.repo}/${g.version}/queries/highlights.scm`,
  }
}

/** Dónde quedan en disco. */
export function grammarFiles(g: GrammarSpec, dir = GRAMMAR_DIR): { wasm: string; highlights: string } {
  return { wasm: join(dir, g.filetype, `${g.repo}.wasm`), highlights: join(dir, g.filetype, "highlights.scm") }
}

/** Las opciones de OpenTUI para cada gramática, con rutas locales (nunca URLs: sin red en tiempo de ejecución). */
export const EXTRA_GRAMMARS: FiletypeParserOptions[] = GRAMMARS.map((g) => {
  const f = grammarFiles(g)
  return { filetype: g.filetype, aliases: g.aliases, wasm: f.wasm, queries: { highlights: [f.highlights] } }
})

/** Las gramáticas cuyos dos archivos están en `dir`. */
export function availableGrammars(dir = GRAMMAR_DIR): FiletypeParserOptions[] {
  return GRAMMARS.filter((g) => {
    const f = grammarFiles(g, dir)
    return existsSync(f.wasm) && existsSync(f.highlights)
  }).map((g) => {
    const f = grammarFiles(g, dir)
    return { filetype: g.filetype, aliases: g.aliases, wasm: f.wasm, queries: { highlights: [f.highlights] } }
  })
}

/** Registra las gramáticas locales; llamar antes del primer render con <code>/<markdown> (el cliente de
 * Tree-sitter las lee al iniciarse). Devuelve los tipos registrados. */
export function registerGrammars(dir = GRAMMAR_DIR): string[] {
  const list = availableGrammars(dir)
  if (list.length) addDefaultParsers(list)
  return list.map((g) => g.filetype)
}
