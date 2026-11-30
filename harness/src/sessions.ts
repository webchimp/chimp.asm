// Sesiones guardadas en ~/.local/share/chimp/sessions/<id>.json (spec §4.6) para /sessions y /resume.
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, unlinkSync, writeSync } from "node:fs"
import { join } from "node:path"
import type { Msg } from "./agent/template"

export interface Session {
  version: 1
  id: string
  title: string
  cwd: string
  createdAt: string
  updatedAt: string
  think: boolean
  messages: Msg[]
}

export interface SessionInfo {
  id: string
  title: string
  cwd: string
  updatedAt: string
  turns: number
}

/** Los ids son nombres de archivo: solo letras, dígitos, "_" y "-" (nada de separadores ni "..", sin path traversal). */
const SAFE_ID = /^[A-Za-z0-9_-]{1,100}$/
export const isSafeSessionId = (id: string): boolean => SAFE_ID.test(id)

export function newSessionId(now = new Date()): string {
  const stamp = now.toISOString().replace(/[:.]/g, "-").replace("T", "_").slice(0, 19)
  return `${stamp}-${Math.random().toString(36).slice(2, 6)}`
}

export function titleOf(messages: Msg[]): string {
  const first = messages.find((m) => m.role === "user")
  const t = (first?.content ?? "(empty)").replace(/\s+/g, " ").trim()
  return t.length > 60 ? t.slice(0, 59) + "…" : t
}

/** Valida la forma de un archivo de sesión leído del disco; devuelve la sesión o lanza con el motivo. */
function parseSession(text: string, expectedId: string): Session {
  const s = JSON.parse(text) as Partial<Session> | null
  if (!s || typeof s !== "object" || s.version !== 1) throw new Error("unknown session format")
  if (s.id !== expectedId) throw new Error("the id inside does not match the file name")
  if (!Array.isArray(s.messages)) throw new Error("no messages")
  if (typeof s.title !== "string" || typeof s.cwd !== "string" || typeof s.updatedAt !== "string") throw new Error("missing fields")
  return s as Session
}

export class SessionStore {
  /** Avisos de los archivos que se saltaron en el último list() (dañados, formato desconocido). */
  warnings: string[] = []

  constructor(
    readonly dir: string,
    private onWarn?: (msg: string) => void,
  ) {}

  /** Escritura atómica: temporal en la misma carpeta (0600) + fsync + rename; la carpeta es 0700. */
  save(s: Session): void {
    if (!isSafeSessionId(s.id)) throw new Error(`unsafe session id "${s.id}"`)
    mkdirSync(this.dir, { recursive: true, mode: 0o700 })
    const path = join(this.dir, `${s.id}.json`)
    const tmp = join(this.dir, `.${s.id}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`)
    const data = Buffer.from(JSON.stringify(s, null, 1) + "\n", "utf8")
    const fd = openSync(tmp, "wx", 0o600)
    try {
      try {
        let off = 0
        while (off < data.length) off += writeSync(fd, data, off, data.length - off)
        fsyncSync(fd)
      } finally {
        closeSync(fd)
      }
      renameSync(tmp, path)
    } catch (e) {
      try {
        unlinkSync(tmp)
      } catch {
        // ya no existe
      }
      throw e
    }
  }

  load(id: string): Session {
    if (!isSafeSessionId(id)) throw new Error(`no session "${id}" (invalid id)`)
    const path = join(this.dir, `${id}.json`)
    if (!existsSync(path)) throw new Error(`no session "${id}" in ${this.dir}`)
    try {
      return parseSession(readFileSync(path, "utf8"), id)
    } catch (e) {
      throw new Error(`${path}: ${(e as Error).message}`)
    }
  }

  /** Las sesiones de la más reciente a la más vieja (opcionalmente solo las de un directorio). Los archivos dañados se saltan con aviso. */
  list(cwd?: string): SessionInfo[] {
    this.warnings = []
    if (!existsSync(this.dir)) return []
    const out: SessionInfo[] = []
    for (const f of readdirSync(this.dir)) {
      if (!f.endsWith(".json") || f.startsWith(".")) continue
      const id = f.slice(0, -5)
      try {
        if (!isSafeSessionId(id)) throw new Error("unsafe file name")
        const s = parseSession(readFileSync(join(this.dir, f), "utf8"), id)
        if (cwd && s.cwd !== cwd) continue
        out.push({ id: s.id, title: s.title, cwd: s.cwd, updatedAt: s.updatedAt, turns: s.messages.filter((m) => m?.role === "user").length })
      } catch (e) {
        const w = `skipped session file ${f}: ${(e as Error).message}`
        this.warnings.push(w)
        this.onWarn?.(w)
      }
    }
    return out.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
  }
}
