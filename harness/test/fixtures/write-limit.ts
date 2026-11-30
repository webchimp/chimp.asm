// Se corre con `ulimit -f 1` (1 KiB) y SIGXFSZ ignorada (ver tools-fix2.test.ts): escribir más de 1 KiB falla
// con EFBIG, igual que un disco lleno. Imprime un JSON con lo que devolvió cada herramienta y cómo quedó el archivo.
import { chmodSync, existsSync, linkSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { ToolRegistry } from "../../src/tools/registry"

const dir = process.argv[2]!
const reg = new ToolRegistry()
const ctx = { cwd: dir, signal: new AbortController().signal, maxOutputChars: 20000, bashTimeoutMs: 1000 }
const big = "N".repeat(4096) + "\n"
const read = (p: string) => (existsSync(join(dir, p)) ? readFileSync(join(dir, p), "utf8") : null)
const out: Record<string, unknown> = {}

writeFileSync(join(dir, "precious.txt"), "IMPORTANT ORIGINAL CONTENT\n")
out.write = { r: await reg.run("write_file", { path: "precious.txt", content: big }, ctx), after: read("precious.txt") }

writeFileSync(join(dir, "precious2.txt"), "keep me\nline2\n")
const r2 = await reg.run("edit_file", { path: "precious2.txt", old_string: "keep me", new_string: "X".repeat(3000) }, ctx)
out.edit = { r: r2, after: read("precious2.txt") }

writeFileSync(join(dir, "hl.txt"), "hardlinked original\n")
linkSync(join(dir, "hl.txt"), join(dir, "hl2.txt"))
out.hardlink = { r: await reg.run("write_file", { path: "hl.txt", content: big }, ctx), after: read("hl2.txt") }

out.fresh = { r: await reg.run("write_file", { path: "fresh.txt", content: big }, ctx), exists: existsSync(join(dir, "fresh.txt")) }

// Carpeta sin escritura: el temporal no se puede crear (EACCES) y se escribe en el sitio; el crecimiento falla primero.
if (process.getuid?.() !== 0) {
  mkdirSync(join(dir, "ro"))
  writeFileSync(join(dir, "ro", "f.txt"), "ro original\n")
  chmodSync(join(dir, "ro"), 0o555)
  out.roDir = { r: await reg.run("write_file", { path: "ro/f.txt", content: big }, ctx), after: read("ro/f.txt") }
  chmodSync(join(dir, "ro"), 0o755)
}

out.leftovers = readdirSync(dir).filter((n) => n.endsWith(".tmp"))
console.log(JSON.stringify(out))
