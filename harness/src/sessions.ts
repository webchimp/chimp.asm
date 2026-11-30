// Sesiones guardadas en ~/.local/share/chimp/sessions/<id>.json (spec §4.6) para /sessions y /resume.
import { chmodSync, closeSync, existsSync, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, renameSync, statSync, unlinkSync, writeSync } from "node:fs"
import { join } from "node:path"
import { stripEnvNote } from "./agent/prompt"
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
  const first = messages.find((m) => m?.role === "user" && typeof m.content === "string")
  const t = stripEnvNote(first?.content ?? "").replace(/\s+/g, " ").trim() || "(empty)"
  // por caracteres Unicode (no unidades UTF-16): no parte un par sustituto (emoji)
  const chars = Array.from(t)
  return chars.length > 60 ? chars.slice(0, 59).join("") + "…" : t
}

/** Tope de tamaño de un archivo de sesión: más grande se rechaza (load) o se salta con aviso (list) sin leerlo. */
export const MAX_SESSION_BYTES = 50 * 1024 * 1024
/** list() solo lee el inicio del archivo: ahí van los metadatos (antes de "messages"). */
const HEADER_BYTES = 64 * 1024

const ROLES = new Set(["system", "user", "assistant", "tool"])

/**
 * Deja solo los mensajes de forma válida (objeto, rol conocido, content string); el resto se descarta para que
 * itemsFromMessages y el agente no truenen con un archivo editado a mano o dañado. Normaliza campos opcionales.
 */
function cleanMessages(raw: unknown[]): Msg[] {
  const out: Msg[] = []
  for (const m of raw) {
    if (!m || typeof m !== "object") continue
    const r = m as Record<string, unknown>
    if (typeof r.role !== "string" || !ROLES.has(r.role) || typeof r.content !== "string") continue
    if (r.role === "assistant") {
      const a: Record<string, unknown> = { ...r }
      if (typeof a.reasoning !== "string") delete a.reasoning
      if (a.toolCalls !== undefined) {
        if (Array.isArray(a.toolCalls)) a.toolCalls = a.toolCalls.filter((c) => c && typeof c === "object" && typeof (c as { name?: unknown }).name === "string")
        else delete a.toolCalls
      }
      out.push(a as unknown as Msg)
    } else if (r.role === "tool" && r.name !== undefined && typeof r.name !== "string") {
      const { name: _name, ...rest } = r
      out.push(rest as unknown as Msg)
    } else out.push(r as unknown as Msg)
  }
  return out
}

/** Valida la forma de un archivo de sesión leído del disco; devuelve la sesión o lanza con el motivo. */
function parseSession(text: string, expectedId: string): Session {
  const s = JSON.parse(text) as Partial<Session> | null
  if (!s || typeof s !== "object" || s.version !== 1) throw new Error("unknown session format")
  if (s.id !== expectedId) throw new Error("the id inside does not match the file name")
  if (!Array.isArray(s.messages)) throw new Error("no messages")
  if (typeof s.title !== "string" || typeof s.cwd !== "string" || typeof s.updatedAt !== "string") throw new Error("missing fields")
  return { ...(s as Session), messages: cleanMessages(s.messages) }
}

/**
 * Metadatos de un archivo SIN parsearlo entero. save() escribe las llaves ligeras (id, title, cwd, createdAt, updatedAt,
 * think, turns) ANTES de "messages", así que basta el primer bloque del archivo: cada valor se extrae con una regex
 * tolerante (cadena JSON, número o booleano) solo del texto previo a la llave "messages". Devuelve null si el archivo
 * es viejo (sin "turns", otro orden) o el bloque no alcanza: el llamador entonces parsea completo.
 */
function readHeader(path: string, expectedId: string): SessionInfo | null {
  const fd = openSync(path, "r")
  let head: string
  try {
    const buf = Buffer.alloc(HEADER_BYTES)
    head = buf.subarray(0, readSync(fd, buf, 0, HEADER_BYTES, 0)).toString("utf8")
  } finally {
    closeSync(fd)
  }
  // dentro de un valor string las comillas van escapadas, así que `"messages"` sin escapar es siempre la llave real
  const end = head.search(/"messages"\s*:/)
  if (end < 0) return null
  const pre = head.slice(0, end)
  const val = (k: string): unknown => {
    const m = new RegExp(`"${k}"\\s*:\\s*("(?:[^"\\\\]|\\\\.)*"|-?\\d+|true|false)`).exec(pre)
    if (!m) return undefined
    try {
      return JSON.parse(m[1]!)
    } catch {
      return undefined
    }
  }
  const version = val("version")
  const id = val("id")
  const title = val("title")
  const cwd = val("cwd")
  const updatedAt = val("updatedAt")
  const turns = val("turns")
  if (version !== 1 || id !== expectedId || typeof title !== "string" || typeof cwd !== "string" || typeof updatedAt !== "string" || typeof turns !== "number") return null
  return { id, title, cwd, updatedAt, turns }
}

export class SessionStore {
  /** Avisos de los archivos que se saltaron en el último list() (dañados, formato desconocido, demasiado grandes). */
  warnings: string[] = []

  constructor(
    readonly dir: string,
    private onWarn?: (msg: string) => void,
  ) {}

  /** Si la carpeta ya existía con permisos más abiertos que 0700, se los cierra. */
  private tightenDir() {
    if (process.platform === "win32") return
    try {
      if (statSync(this.dir).mode & 0o077) chmodSync(this.dir, 0o700)
    } catch {
      // no existe o no es nuestra: se sigue
    }
  }

  /** Escritura atómica: temporal en la misma carpeta (0600) + fsync + rename; la carpeta es 0700. */
  save(s: Session): void {
    if (!isSafeSessionId(s.id)) throw new Error(`unsafe session id "${s.id}"`)
    mkdirSync(this.dir, { recursive: true, mode: 0o700 })
    this.tightenDir()
    const path = join(this.dir, `${s.id}.json`)
    const tmp = join(this.dir, `.${s.id}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`)
    // Orden de llaves FIJO: metadatos ligeros primero y "messages" al final (ver readHeader).
    const file = {
      version: 1,
      id: s.id,
      title: s.title,
      cwd: s.cwd,
      createdAt: s.createdAt,
      updatedAt: s.updatedAt,
      think: s.think,
      turns: s.messages.filter((m) => m?.role === "user").length,
      messages: s.messages,
    }
    const data = Buffer.from(JSON.stringify(file, null, 1) + "\n", "utf8")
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
    this.tightenDir()
    try {
      const size = statSync(path).size
      if (size > MAX_SESSION_BYTES) throw new Error(`file too large (${Math.round(size / 1048576)} MB; the limit is ${MAX_SESSION_BYTES / 1048576} MB)`)
      return parseSession(readFileSync(path, "utf8"), id)
    } catch (e) {
      throw new Error(`${path}: ${(e as Error).message}`)
    }
  }

  /**
   * Las sesiones de la más reciente a la más vieja (opcionalmente solo las de un directorio). Los archivos dañados se
   * saltan con aviso. Los archivos nuevos se listan leyendo solo su encabezado; los viejos (sin "turns") se parsean enteros
   * si caben bajo el tope; los que lo superan se saltan con aviso sin leerse.
   */
  list(cwd?: string): SessionInfo[] {
    this.warnings = []
    if (!existsSync(this.dir)) return []
    this.tightenDir()
    const out: SessionInfo[] = []
    for (const f of readdirSync(this.dir)) {
      if (!f.endsWith(".json") || f.startsWith(".")) continue
      const id = f.slice(0, -5)
      const path = join(this.dir, f)
      try {
        if (!isSafeSessionId(id)) throw new Error("unsafe file name")
        if (statSync(path).size > MAX_SESSION_BYTES) throw new Error(`file too large (the limit is ${MAX_SESSION_BYTES / 1048576} MB)`)
        let info = readHeader(path, id)
        if (!info) {
          const s = parseSession(readFileSync(path, "utf8"), id)
          info = { id: s.id, title: s.title, cwd: s.cwd, updatedAt: s.updatedAt, turns: s.messages.filter((m) => m.role === "user").length }
        }
        if (cwd && info.cwd !== cwd) continue
        out.push(info)
      } catch (e) {
        const w = `skipped session file ${f}: ${(e as Error).message}`
        this.warnings.push(w)
        this.onWarn?.(w)
      }
    }
    return out.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
  }
}
