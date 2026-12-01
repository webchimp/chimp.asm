// Otro asm-moe --serve del mismo usuario (spec SP5 §8.8; lección de la primera prueba: dos motores compitiendo por la CPU
// y por la memoria). Solo avisa: nunca lo mata ni le manda nada.
// - Solo se lee el cmdline de los procesos del mismo uid: primero `status` (la línea Uid, el real) y, si no es nuestro, se
//   sigue sin abrir su cmdline.
// - Tolera carreras: un proceso que termina entre readdir y la lectura (o que no se deja leer) simplemente no cuenta.
import { readdirSync, readFileSync } from "node:fs"
import { basename, join } from "node:path"

export function findOtherEngines(o: { procDir?: string; uid: number; selfPids: number[] }): { pid: number; cmd: string }[] {
  const dir = o.procDir ?? "/proc"
  const out: { pid: number; cmd: string }[] = []
  let entries: string[]
  try {
    entries = readdirSync(dir)
  } catch {
    // sin /proc (otro sistema): nada que avisar
    return out
  }
  for (const e of entries) {
    if (!/^\d+$/.test(e)) continue
    const pid = Number(e)
    if (o.selfPids.includes(pid)) continue
    try {
      const uid = /^Uid:\s+(\d+)/m.exec(readFileSync(join(dir, e, "status"), "utf8"))
      if (!uid || Number(uid[1]) !== o.uid) continue
      const argv = readFileSync(join(dir, e, "cmdline"), "utf8").split("\0").filter(Boolean)
      if (argv.length === 0 || basename(argv[0]!) !== "asm-moe" || !argv.includes("--serve")) continue
      out.push({ pid, cmd: argv.join(" ") })
    } catch {
      // el proceso terminó o no se puede leer
    }
  }
  return out.sort((a, b) => a.pid - b.pid)
}
