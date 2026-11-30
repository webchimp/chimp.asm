// Historial de la entrada entre sesiones: ~/.local/share/chimp/history (o $XDG_DATA_HOME/chimp/history).
// Una entrada por línea en JSON (así caben las de varias líneas), las últimas 500, archivo 0600. Es un extra:
// si el disco falla, la entrada sigue funcionando con el historial en memoria.
import { appendFileSync, chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { dataDir } from "../config"

export const HISTORY_MAX = 500

/** Lo que la entrada necesita de un historial (InputActions.history). */
export interface InputHistory {
  /** De la más vieja a la más nueva. */
  entries(): string[]
  add(entry: string): void
}

export function historyPath(env: Record<string, string | undefined> = process.env): string {
  return join(dataDir(env), "history")
}

/** Las entradas válidas del archivo (líneas que no son una cadena JSON se ignoran). */
function readLines(path: string): string[] {
  let raw = ""
  try {
    raw = readFileSync(path, "utf8")
  } catch {
    return []
  }
  const out: string[] = []
  for (const line of raw.split("\n")) {
    if (!line) continue
    try {
      const v: unknown = JSON.parse(line)
      if (typeof v === "string" && v.trim()) out.push(v)
    } catch {
      // línea rota (p. ej. una escritura cortada): se salta
    }
  }
  return out
}

export class HistoryFile implements InputHistory {
  private list: string[]
  /** Líneas en el archivo (para saber cuándo recortarlo sin leerlo en cada entrada). */
  private fileLines: number
  private chmodded = false

  constructor(
    readonly path: string = historyPath(),
    readonly max: number = HISTORY_MAX,
  ) {
    const all = readLines(path)
    this.fileLines = all.length
    this.list = all.slice(-max)
  }

  entries(): string[] {
    return this.list.slice()
  }

  add(entry: string): void {
    if (!entry.trim() || this.list.at(-1) === entry) return
    this.list.push(entry)
    if (this.list.length > this.max) this.list.splice(0, this.list.length - this.max)
    try {
      mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 })
      appendFileSync(this.path, JSON.stringify(entry) + "\n", { mode: 0o600 })
      // `mode` solo aplica al crearlo: un archivo viejo con otros permisos también queda en 0600
      if (!this.chmodded) chmodSync(this.path, 0o600)
      this.chmodded = true
      this.fileLines++
      // se recorta con holgura (no en cada entrada); se relee para no perder lo que agregó otra sesión abierta
      if (this.fileLines > this.max + Math.max(10, Math.floor(this.max / 10))) this.compact()
    } catch {
      // sin disco o sin permisos: el historial de esta sesión sigue en memoria
    }
  }

  private compact(): void {
    const keep = readLines(this.path).slice(-this.max)
    const tmp = `${this.path}.${process.pid}.tmp`
    writeFileSync(tmp, keep.map((e) => JSON.stringify(e) + "\n").join(""), { mode: 0o600 })
    chmodSync(tmp, 0o600)
    renameSync(tmp, this.path)
    this.fileLines = keep.length
  }
}
