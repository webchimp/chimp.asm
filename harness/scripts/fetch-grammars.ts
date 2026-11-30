#!/usr/bin/env bun
// Baja las gramáticas extra de Tree-sitter (versiones fijas de src/ui/parsers.ts) a assets/grammars/ para
// que chimp resalte Python, Bash, JSON, Rust y C sin red. Los archivos se commitean; este script solo hace
// falta para cambiar de versión. Cada carpeta lleva la licencia de su gramática y manifest.json las URLs y
// los SHA-256. Uso: bun run fetch-grammars  (o: bun scripts/fetch-grammars.ts [DIR])
import { createHash } from "node:crypto"
import { mkdirSync, renameSync, writeFileSync } from "node:fs"
import { dirname, join, relative } from "node:path"
import { GRAMMAR_DIR, GRAMMARS, grammarFiles, grammarUrls } from "../src/ui/parsers"

const dir = process.argv[2] ?? GRAMMAR_DIR

async function get(url: string): Promise<Buffer> {
  const r = await fetch(url, { redirect: "follow" })
  if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`)
  return Buffer.from(await r.arrayBuffer())
}

function save(path: string, data: Buffer) {
  mkdirSync(dirname(path), { recursive: true })
  const tmp = `${path}.${process.pid}.tmp`
  writeFileSync(tmp, data)
  renameSync(tmp, path)
}

const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex")
const manifest: Record<string, { version: string; wasm: { url: string; sha256: string; bytes: number }; highlights: { url: string; sha256: string; bytes: number } }> = {}
let total = 0
for (const g of GRAMMARS) {
  const urls = grammarUrls(g)
  const files = grammarFiles(g, dir)
  const wasm = await get(urls.wasm)
  // un .wasm empieza con "\0asm"
  if (wasm.subarray(0, 4).toString("latin1") !== "\0asm") throw new Error(`${urls.wasm}: not a WebAssembly module`)
  const hl = await get(urls.highlights)
  if (!hl.toString("utf8").includes("@")) throw new Error(`${urls.highlights}: does not look like a highlights query`)
  // la licencia (MIT) de cada gramática viaja con ella
  const license = await get(`https://raw.githubusercontent.com/tree-sitter/${g.repo}/${g.version}/LICENSE`)
  save(files.wasm, wasm)
  save(files.highlights, hl)
  save(join(dirname(files.wasm), "LICENSE"), license)
  manifest[g.filetype] = {
    version: g.version,
    wasm: { url: urls.wasm, sha256: sha(wasm), bytes: wasm.length },
    highlights: { url: urls.highlights, sha256: sha(hl), bytes: hl.length },
  }
  total += wasm.length + hl.length
  console.log(`${g.filetype.padEnd(7)} ${g.version.padEnd(8)} ${relative(dir, files.wasm)} ${(wasm.length / 1024).toFixed(0)} KB · highlights ${(hl.length / 1024).toFixed(1)} KB`)
}
writeFileSync(join(dir, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n")
console.log(`total ${(total / 1048576).toFixed(2)} MB in ${dir}`)
