// El preámbulo local (prompt de sistema + herramientas) en forma llana, para medirlo con el tokenizador real
// (llama-tokenize -m $GGUF, solo el vocabulario). Uso: bun scripts/prompt-budget.ts [SALIDA] (por omisión /tmp).
import { mkdirSync, writeFileSync } from "node:fs"
import { systemPrompt } from "../src/agent/prompt"
import { renderSystem } from "../src/agent/template"
import { ToolRegistry } from "../src/tools/registry"

export function localPreamble(): string {
  const reg = new ToolRegistry(undefined, { variant: "short" })
  return renderSystem(systemPrompt({ kind: "local", tools: reg.specs().map((t) => t.name) }), reg.specs())
}

if (import.meta.main) {
  const out = process.argv[2] ?? "/tmp"
  mkdirSync(out, { recursive: true })
  const text = localPreamble()
  writeFileSync(`${out}/local-preamble.txt`, text)
  console.log(`chars=${text.length}`)
}
