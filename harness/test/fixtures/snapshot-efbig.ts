// Disco "lleno" (EFBIG con `ulimit -f`, snapshots.test.ts): restore debe dejar el original intacto y sin temporales.
// `prep` respalda 2 MiB y deja el archivo con el contenido del turno (con `link`, además un enlace duro); `run` (bajo el
// ulimit) intenta restaurar con `breakLinks` (siempre por rename) e imprime una línea JSON con el resultado.
import { linkSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { sha256Hex, SnapshotStore } from "../../src/control/snapshots"

const [dir, step, link] = process.argv.slice(2) as [string, string, string | undefined]
const s = new SnapshotStore(join(dir, "snap"), 8 << 20)
const f = join(dir, "proj", "f")
if (step === "prep") {
  writeFileSync(f, new Uint8Array(2 << 20).fill(65))
  const st = s.capture(f)!
  writeFileSync(f, "turn content")
  if (link === "link") linkSync(f, join(dir, "proj", "g"))
  writeFileSync(join(dir, "state.json"), JSON.stringify(st))
} else {
  const st = JSON.parse(readFileSync(join(dir, "state.json"), "utf8"))
  let error = ""
  try {
    s.restore(f, st, sha256Hex("turn content"), { breakLinks: true })
  } catch (e) {
    error = `${(e as Error).constructor.name}: ${(e as Error).message}`
  }
  console.log(JSON.stringify({ error, content: readFileSync(f, "utf8").slice(0, 40), files: readdirSync(join(dir, "proj")).sort() }))
}
