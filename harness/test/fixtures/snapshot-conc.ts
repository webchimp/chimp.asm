// Varias instancias contra el mismo almacén (snapshots.test.ts): `put` guarda un contenido compartido y uno propio y
// relee el compartido; `forget` borra todo lo que no se usó en la gracia. Imprime una línea JSON con las cuentas.
import { SnapshotStore } from "../../src/control/snapshots"

const [root, role, id, ms] = process.argv.slice(2) as [string, string, string, string]
const s = new SnapshotStore(root, 1 << 20)
const end = Date.now() + Number(ms)
let ok = 0
let fail = 0
const errs = new Map<string, number>()
while (Date.now() < end) {
  try {
    if (role === "forget") {
      s.forget(new Set())
      s.objectBytes()
    } else {
      const same = s.put(new TextEncoder().encode("shared content"))
      s.put(new TextEncoder().encode(`mine ${id} ${ok}`))
      s.get(same)
    }
    ok++
  } catch (e) {
    fail++
    const m = (e as Error).message.replace(/[0-9a-f]{12,64}/g, "<sha>")
    errs.set(m, (errs.get(m) ?? 0) + 1)
  }
}
console.log(JSON.stringify({ role, id, ok, fail, errs: [...errs.entries()].slice(0, 5) }))
