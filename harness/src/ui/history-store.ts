// Historial de la entrada entre sesiones: ~/.local/share/chimp/history (o $XDG_DATA_HOME/chimp/history).
// Una entrada por línea en JSON (así caben las de varias líneas), las últimas 500, archivo 0600. Es un extra:
// si el disco falla, la entrada sigue funcionando con el historial en memoria.
//
// Varias sesiones abiertas escriben el mismo archivo. Cada escritura (agregar una línea o recortar el archivo) va
// bajo un candado: `history.lock`, creado con O_EXCL ("wx") y borrado al terminar; uno de más de LOCK_STALE_MS es de
// un proceso que murió y se quita. Así un recorte (leer, escribir un temporal, renombrar) no pierde lo que otra
// sesión agregó en medio. Si el candado no llega en LOCK_WAIT_MS, la línea se agrega igual (sin recortar).
// Una línea cortada por un crash no se pega a la siguiente: si el archivo no termina en "\n", se agrega uno antes.
// Las entradas de más de ENTRY_MAX_BYTES quedan solo en memoria; al arrancar se lee como mucho el último READ_MAX_BYTES.
import { chmodSync, closeSync, fstatSync, mkdirSync, openSync, readSync, renameSync, statSync, unlinkSync, writeFileSync, writeSync } from "node:fs"
import { dirname, join } from "node:path"
import { dataDir } from "../config"

export const HISTORY_MAX = 500
/** Una entrada (en JSON, con su salto) más grande que esto no se guarda en disco. */
export const ENTRY_MAX_BYTES = 16 * 1024
/** Lo más que se lee del final del archivo (al arrancar y al recortar). */
export const READ_MAX_BYTES = 1024 * 1024
const LOCK_STALE_MS = 2000
const LOCK_WAIT_MS = 1000

/** Lo que la entrada necesita de un historial (InputActions.history). */
export interface InputHistory {
  /** De la más vieja a la más nueva. */
  entries(): string[]
  add(entry: string): void
}

export interface HistoryOptions {
  /** false: ni lee ni escribe el archivo (historial solo en memoria). La tarea 10 lo conecta a la configuración. */
  enabled?: boolean
}

export function historyPath(env: Record<string, string | undefined> = process.env): string {
  return join(dataDir(env), "history")
}

/** Las entradas válidas del final del archivo (≤ READ_MAX_BYTES; líneas que no son una cadena JSON se ignoran). */
function readTail(path: string): { entries: string[]; bytes: number } {
  let raw = ""
  let size = 0
  try {
    const fd = openSync(path, "r")
    try {
      size = fstatSync(fd).size
      const n = Math.min(size, READ_MAX_BYTES)
      const buf = Buffer.alloc(n)
      let got = 0
      while (got < n) {
        const r = readSync(fd, buf, got, n - got, size - n + got)
        if (r <= 0) break
        got += r
      }
      raw = buf.subarray(0, got).toString("utf8")
      // empezando a media línea: esa primera línea incompleta no cuenta
      if (size > n) raw = raw.slice(raw.indexOf("\n") + 1)
    } finally {
      closeSync(fd)
    }
  } catch {
    return { entries: [], bytes: 0 }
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
  return { entries: out, bytes: size }
}

/** Toma el candado del archivo; devuelve con qué soltarlo, o null si no llegó a tiempo. */
function lock(path: string): (() => void) | null {
  const lockPath = `${path}.lock`
  const deadline = Date.now() + LOCK_WAIT_MS
  for (;;) {
    try {
      closeSync(openSync(lockPath, "wx", 0o600))
      return () => {
        try {
          unlinkSync(lockPath)
        } catch {
          // ya no estaba
        }
      }
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") return null
    }
    try {
      // de un proceso que murió con el candado tomado
      if (Date.now() - statSync(lockPath).mtimeMs > LOCK_STALE_MS) {
        unlinkSync(lockPath)
        continue
      }
    } catch {
      continue // se soltó entre medio: otra vuelta
    }
    if (Date.now() > deadline) return null
    Bun.sleepSync(1)
  }
}

export class HistoryFile implements InputHistory {
  private list: string[]
  /** Líneas en el archivo según esta sesión (para saber cuándo recortarlo sin leerlo en cada entrada). */
  private fileLines: number
  private fileBytes: number
  private chmodded = false
  /** false: historial solo en memoria (sin leer ni escribir el archivo). */
  readonly enabled: boolean

  constructor(
    readonly path: string = historyPath(),
    readonly max: number = HISTORY_MAX,
    opts: HistoryOptions = {},
  ) {
    this.enabled = opts.enabled ?? true
    const all = this.enabled ? readTail(path) : { entries: [], bytes: 0 }
    this.fileLines = all.entries.length
    this.fileBytes = all.bytes
    this.list = all.entries.slice(-max)
  }

  entries(): string[] {
    return this.list.slice()
  }

  add(entry: string): void {
    if (!entry.trim() || this.list.at(-1) === entry) return
    this.list.push(entry)
    if (this.list.length > this.max) this.list.splice(0, this.list.length - this.max)
    if (!this.enabled) return
    const line = JSON.stringify(entry) + "\n"
    // una entrada enorme (un archivo pegado) queda en memoria pero no engorda el archivo
    if (Buffer.byteLength(line) > ENTRY_MAX_BYTES) return
    try {
      mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 })
      const unlock = lock(this.path)
      try {
        const fd = openSync(this.path, "a+", 0o600)
        try {
          const size = fstatSync(fd).size
          let prefix = ""
          if (size > 0) {
            const last = Buffer.alloc(1)
            readSync(fd, last, 0, 1, size - 1)
            // la última línea quedó a medias (un crash): la nueva empieza en su propia línea
            if (last[0] !== 0x0a) prefix = "\n"
          }
          const out = prefix + line
          writeSync(fd, out)
          this.fileBytes = size + Buffer.byteLength(out)
        } finally {
          closeSync(fd)
        }
        // `mode` solo aplica al crearlo: un archivo viejo con otros permisos también queda en 0600
        if (!this.chmodded) chmodSync(this.path, 0o600)
        this.chmodded = true
        this.fileLines++
        // se recorta con holgura (no en cada entrada) y solo con el candado: nadie agrega mientras se reescribe
        const slack = Math.max(10, Math.floor(this.max / 10))
        if (unlock && (this.fileLines > this.max + slack || this.fileBytes > 2 * READ_MAX_BYTES)) this.compact()
      } finally {
        unlock?.()
      }
    } catch {
      // sin disco o sin permisos: el historial de esta sesión sigue en memoria
    }
  }

  /** Reescribe el archivo con las últimas `max` entradas. Se llama con el candado tomado. */
  private compact(): void {
    const keep = readTail(this.path).entries.slice(-this.max)
    const tmp = `${this.path}.${process.pid}.tmp`
    const body = keep.map((e) => JSON.stringify(e) + "\n").join("")
    writeFileSync(tmp, body, { mode: 0o600 })
    chmodSync(tmp, 0o600)
    renameSync(tmp, this.path)
    this.fileLines = keep.length
    this.fileBytes = Buffer.byteLength(body)
  }
}
