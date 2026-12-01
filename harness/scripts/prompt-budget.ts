// El preámbulo local (prompt de sistema + herramientas) en forma llana, para medirlo con el tokenizador real
// (llama-tokenize -m $GGUF, solo el vocabulario). Uso: bun scripts/prompt-budget.ts [SALIDA] (por omisión /tmp).
// Escribe dos: local-preamble.txt (el de siempre) y local-preamble-web.txt (con web_fetch y web_search, el de
// web.inLocal: true).
import { mkdirSync, writeFileSync } from "node:fs"
import { systemPrompt } from "../src/agent/prompt"
import { renderSystem } from "../src/agent/template"
import { ALL_TOOLS, ToolRegistry } from "../src/tools/registry"
import { makeWebFetchTool } from "../src/tools/web-fetch"
import { makeWebSearchTool, SEARCH_DEFAULTS } from "../src/tools/web-search"

/** `web`: con web_fetch y web_search en el motor local (web.inLocal); la salida a la red nunca se usa aquí. */
export function localPreamble(o: { web?: boolean } = {}): string {
  const egress = () => Promise.reject(new Error("no network in the prompt budget"))
  const web = o.web ? [makeWebFetchTool({ egress }), makeWebSearchTool({ egress, braveKey: () => undefined, settings: () => SEARCH_DEFAULTS })] : []
  const reg = new ToolRegistry([...ALL_TOOLS, ...web], { variant: "short" })
  return renderSystem(systemPrompt({ kind: "local", tools: reg.specs().map((t) => t.name) }), reg.specs())
}

if (import.meta.main) {
  const out = process.argv[2] ?? "/tmp"
  mkdirSync(out, { recursive: true })
  const text = localPreamble()
  writeFileSync(`${out}/local-preamble.txt`, text)
  const web = localPreamble({ web: true })
  writeFileSync(`${out}/local-preamble-web.txt`, web)
  console.log(`chars=${text.length} web=${web.length}`)
}
