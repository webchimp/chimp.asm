// Sesiones guardadas en ~/.local/share/chimp/sessions/<id>.json (spec §4.6) para /sessions y /resume. Las transcripciones
// de los subagentes van al lado, en <id>.subagents/<callId>.json (spec SP6 §4.5).
import { createHash } from "node:crypto"
import { chmodSync, closeSync, constants, existsSync, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, renameSync, statSync, unlinkSync, writeSync, type Stats } from "node:fs"
import { join } from "node:path"
import { stripNotes } from "./agent/prompt"
import type { Msg } from "./agent/template"
import { parseCheckpoints, type Checkpoint } from "./control/types"
import { isHookNote, migrateV1Messages, sanitizeMsg } from "./core/conversation"
import type { PrivacyLevel } from "./providers/types"
import { NAME_RE as SKILL_NAME_RE } from "./skills/discover"

export type SessionMode = "build" | "plan"

export interface Session {
  /** 1 solo al leer un archivo viejo; save() siempre escribe 2. */
  version: 1 | 2
  id: string
  title: string
  cwd: string
  createdAt: string
  updatedAt: string
  think: boolean
  messages: Msg[]
  /** Nivel de privacidad con el que se grabó (v2). */
  privacy?: PrivacyLevel
  /** Modelo fijado con /model ("proveedor:modelo"), o null. */
  pin?: string | null
  mode?: SessionMode
  activeSkills?: string[]
  checkpoints?: Checkpoint[]
}

/** Respaldo único del archivo v1 original, junto a la sesión ya migrada (list() lo salta). */
export const V1_BACKUP_SUFFIX = ".v1.json"
const LEVELS: readonly string[] = ["local", "no-train", "any"]

/** Temporales de save() y del respaldo del v1 (`.<id>.<pid>.<azar>.tmp`, `.<id>.v1.json.<pid>.<azar>.tmp`). */
const ORPHAN_TMP = /^\.[A-Za-z0-9_-]{1,100}(?:\.v1\.json)?\.\d+\.[a-z0-9]{0,8}\.tmp$/
/** Un temporal más viejo que esto quedó de un corte (ninguna escritura tarda tanto): list() y save() lo borran. */
export const ORPHAN_TMP_AGE_MS = 60 * 60 * 1000

/** lstat sin seguir enlaces; null si no existe. Otros errores (permisos…) se propagan. */
function lstatOrNull(path: string): Stats | null {
  try {
    return lstatSync(path)
  } catch (e) {
    if ((e as { code?: unknown }).code === "ENOENT") return null
    throw e
  }
}

/**
 * El texto de `path` si es un archivo regular de a lo más `max` bytes; null si no existe, es un enlace simbólico, un FIFO,
 * una carpeta o es más grande. Sin seguir enlaces (lstat y, donde existe, O_NOFOLLOW) y sin bloquear (O_NONBLOCK); el
 * tipo y el tamaño se comprueban con fstat en el mismo descriptor que se lee (nada se cambia entre la comprobación y la
 * lectura). Otros errores se propagan.
 */
function readRegularFile(path: string, max: number): string | null {
  const st = lstatOrNull(path)
  if (!st || !st.isFile()) return null
  let fd: number
  try {
    fd = openSync(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (constants.O_NOFOLLOW ?? 0))
  } catch (e) {
    const code = (e as { code?: unknown }).code
    // desapareció o lo cambiaron por un enlace después del lstat
    if (code === "ENOENT" || code === "ELOOP") return null
    throw e
  }
  try {
    const fst = fstatSync(fd)
    if (!fst.isFile() || fst.size > max) return null
    const b = Buffer.alloc(fst.size)
    let off = 0
    while (off < b.length) {
      const n = readSync(fd, b, off, b.length - off, off)
      if (n <= 0) break
      off += n
    }
    return b.toString("utf8", 0, off)
  } finally {
    closeSync(fd)
  }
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
  const first = messages.find((m) => m?.role === "user" && typeof m.content === "string" && !isHookNote(m))
  const t = stripNotes(first?.content ?? "").replace(/\s+/g, " ").trim() || "(empty)"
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

/** Tope de skills activas que se leen de un archivo (más es un archivo editado a mano o dañado). */
const MAX_ACTIVE_SKILLS = 64

/**
 * Las skills activas de un archivo de sesión (/resume las vuelve a activar si siguen existiendo): solo nombres que una
 * skill puede tener (NAME_RE del descubrimiento: sin separadores ni controles, así el aviso de las que ya no están no
 * muestra basura de un archivo editado a mano), sin repetir y con tope.
 */
function activeSkillNames(v: unknown): string[] {
  if (!Array.isArray(v)) return []
  const out: string[] = []
  for (const x of v) if (typeof x === "string" && SKILL_NAME_RE.test(x) && !out.includes(x) && out.length < MAX_ACTIVE_SKILLS) out.push(x)
  return out
}

/**
 * Valida la forma de un archivo de sesión leído del disco; devuelve la sesión (siempre como v2: un archivo v1 se migra
 * en memoria, el del disco no se toca) o lanza con el motivo. Los campos v2 con tipos inválidos vuelven a su omisión.
 */
function parseSession(text: string, expectedId: string): Session {
  const s = JSON.parse(text) as Record<string, unknown> | null
  if (!s || typeof s !== "object" || (s.version !== 1 && s.version !== 2)) throw new Error("unknown session format")
  if (s.id !== expectedId) throw new Error("the id inside does not match the file name")
  if (!Array.isArray(s.messages)) throw new Error("no messages")
  if (typeof s.title !== "string" || typeof s.cwd !== "string" || typeof s.updatedAt !== "string") throw new Error("missing fields")
  const msgs = cleanMessages(s.messages)
  const messages = s.version === 1 ? migrateV1Messages(msgs) : msgs
  // Si se descartó algún mensaje dañado, los índices de los puntos de control ya no son confiables: quedan en -1
  // (/undo restaura los archivos pero no rebobina la conversación). Lo mismo si el índice no cae en un mensaje del usuario.
  const intact = msgs.length === s.messages.length
  const checkpoints = parseCheckpoints(s.checkpoints, intact ? { messages: messages.length } : {}).map((c) =>
    intact && messages[c.msgIndex]?.role === "user" ? c : { ...c, msgIndex: -1 },
  )
  return {
    ...(s as unknown as Session),
    version: 2,
    messages,
    privacy: typeof s.privacy === "string" && LEVELS.includes(s.privacy) ? (s.privacy as PrivacyLevel) : "local",
    pin: typeof s.pin === "string" && s.pin.length <= 200 ? s.pin : null,
    mode: s.mode === "plan" ? "plan" : "build",
    activeSkills: activeSkillNames(s.activeSkills),
    checkpoints,
  }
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
  if ((version !== 1 && version !== 2) || id !== expectedId || typeof title !== "string" || typeof cwd !== "string" || typeof updatedAt !== "string" || typeof turns !== "number") return null
  return { id, title, cwd, updatedAt, turns }
}

/**
 * La transcripción de un subagente (la llamada task, spec SP6 §4.5): su tipo y descripción (para comprobar que es la de
 * esa llamada), el modelo que lo atendió al final ("proveedor · modelo"), sus llamadas a herramientas y sus mensajes (sin
 * el prompt de sistema). Solo se muestra (la tarjeta de /resume): nunca vuelve a un modelo. La de un trabajador opencode
 * (SP9 A2) es solo la tarea y su informe final (lo demás vive en el opencode.db de su servidor).
 */
export interface SubagentTranscript {
  type: "explore" | "general" | "opencode"
  description: string
  model?: string
  toolUses: number
  messages: Msg[]
}

/** Un id de llamada que ya es un nombre de archivo seguro (sin ":" ni "." y sin nombres de dispositivo de Windows). */
const SAFE_CALL_FILE = /^[A-Za-z0-9_-]{1,128}$/
const WIN_DEVICE = /^(con|prn|aux|nul|com\d|lpt\d)$/i
/** Temporales de saveSubagent() (`.<nombre>.json.<pid>.<azar>.tmp`). */
const ORPHAN_SUB_TMP = /^\.~?[A-Za-z0-9_-]{1,128}\.json\.\d+\.[a-z0-9]{0,8}\.tmp$/

/**
 * El archivo de la transcripción de la llamada `callId` (el id del proveedor, el mismo que guarda el mensaje del asistente:
 * estable entre corridas, a diferencia del id de la tarjeta). Un id que no sirve como nombre de archivo (":" o "." de
 * algunos proveedores, un nombre de dispositivo de Windows) va como `~<sha256>` (el "~" no puede salir de un id seguro).
 */
export function subagentFileName(callId: string): string {
  return SAFE_CALL_FILE.test(callId) && !WIN_DEVICE.test(callId) ? `${callId}.json` : `~${createHash("sha256").update(callId, "utf8").digest("hex")}.json`
}

const SUB_TYPES: readonly string[] = ["explore", "general", "opencode"]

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

  /** Borra `f` (nombre dentro de la carpeta) si es un temporal huérfano: archivo regular con la forma de los de save()
   * y más viejo que ORPHAN_TMP_AGE_MS. Los errores se ignoran (otro proceso pudo borrarlo ya). `dir`/`re`: los de la
   * carpeta de transcripciones de una sesión. */
  private sweepOrphan(f: string, now: number, dir = this.dir, re = ORPHAN_TMP) {
    if (!re.test(f)) return
    const p = join(dir, f)
    try {
      const st = lstatSync(p)
      if (st.isFile() && now - st.mtimeMs > ORPHAN_TMP_AGE_MS) unlinkSync(p)
    } catch {
      // ya no existe o no se puede: se sigue
    }
  }

  private sweepOrphans() {
    let names: string[]
    try {
      names = readdirSync(this.dir)
    } catch {
      return
    }
    const now = Date.now()
    for (const f of names) this.sweepOrphan(f, now)
  }

  /** Escritura atómica: temporal en la misma carpeta (0600) + fsync + rename; la carpeta es 0700. */
  save(s: Session): void {
    if (!isSafeSessionId(s.id)) throw new Error(`unsafe session id "${s.id}"`)
    mkdirSync(this.dir, { recursive: true, mode: 0o700 })
    this.tightenDir()
    this.sweepOrphans()
    const path = join(this.dir, `${s.id}.json`)
    const tmp = join(this.dir, `.${s.id}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`)
    // Orden de llaves FIJO: metadatos ligeros primero y "messages" al final (ver readHeader).
    const file = {
      version: 2,
      id: s.id,
      title: s.title,
      cwd: s.cwd,
      createdAt: s.createdAt,
      updatedAt: s.updatedAt,
      think: s.think,
      turns: s.messages.filter((m) => m?.role === "user" && !isHookNote(m)).length,
      privacy: s.privacy ?? "local",
      pin: s.pin ?? null,
      mode: s.mode ?? "build",
      activeSkills: s.activeSkills ?? [],
      messages: s.messages,
      // después de "messages": list() lee solo el encabezado y los puntos de control pueden ser largos
      checkpoints: s.checkpoints ?? [],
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
      // si el respaldo del v1 falla, save() lanza y el original queda intacto
      this.backupV1(path, join(this.dir, `${s.id}${V1_BACKUP_SUFFIX}`))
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

  /**
   * Si el archivo en disco es v1 y todavía no hay respaldo, lo copia byte por byte a `backup` de forma atómica: temporal
   * 0600 en la misma carpeta + fsync + link (nunca pisa un respaldo existente). Un respaldo a medias nunca queda con el
   * nombre final, así que un corte a mitad de la copia no deja que el siguiente save() pise el v1 sin respaldo.
   * Solo un archivo regular cuenta como respaldo (lstat: un enlace simbólico, roto o no, o una carpeta con ese nombre
   * no): si el nombre está ocupado por otra cosa, lanza y el v1 no se convierte.
   */
  private backupV1(path: string, backup: string) {
    if (!existsSync(path)) return
    let head = ""
    try {
      const fd = openSync(path, "r")
      try {
        const buf = Buffer.alloc(4096)
        head = buf.subarray(0, readSync(fd, buf, 0, buf.length, 0)).toString("utf8")
      } finally {
        closeSync(fd)
      }
    } catch {
      return
    }
    // save() escribe "version" primero; si no aparece al inicio (archivo editado a mano), se parsea entero
    const m = /"version"\s*:\s*(\d+)\s*[,}]/.exec(head)
    if (m) {
      if (m[1] !== "1") return
    } else {
      try {
        if (statSync(path).size > MAX_SESSION_BYTES) return
        if ((JSON.parse(readFileSync(path, "utf8")) as { version?: unknown } | null)?.version !== 1) return
      } catch {
        return
      }
    }
    // es v1: hace falta un respaldo válido antes de convertirlo
    if (this.haveBackup(backup)) return
    const data = readFileSync(path)
    const tmp = join(this.dir, `.${backup.slice(this.dir.length + 1)}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`)
    const fd = openSync(tmp, "wx", 0o600)
    try {
      try {
        let off = 0
        while (off < data.length) off += writeSync(fd, data, off, data.length - off)
        fsyncSync(fd)
      } finally {
        closeSync(fd)
      }
      if (process.platform !== "win32") chmodSync(tmp, 0o600)
      try {
        linkSync(tmp, backup)
      } catch (e) {
        // otro proceso lo creó entre tanto: sirve solo si es un archivo regular
        if ((e as { code?: unknown }).code === "EEXIST") {
          if (this.haveBackup(backup)) return
          throw e
        }
        // sistema de archivos sin enlaces duros: rename (ya se comprobó que no hay respaldo)
        if (this.haveBackup(backup)) return
        renameSync(tmp, backup)
      }
    } finally {
      try {
        unlinkSync(tmp)
      } catch {
        // ya se renombró
      }
    }
  }

  /** true si `backup` ya es un respaldo (archivo regular); false si no existe; lanza si el nombre lo ocupa otra cosa. */
  private haveBackup(backup: string): boolean {
    const st = lstatOrNull(backup)
    if (!st) return false
    if (st.isFile()) return true
    throw new Error(`${backup} exists but is not a regular file, so the version 1 session cannot be backed up; move it away and save again`)
  }

  /** La carpeta de las transcripciones de los subagentes de una sesión (junto a su archivo). */
  subagentsDir(id: string): string {
    return join(this.dir, `${id}.subagents`)
  }

  /** true si la carpeta de transcripciones de la sesión es una carpeta de verdad (lstat: un enlace simbólico plantado
   * con su nombre, aunque apunte a una carpeta, no cuenta). */
  private realSubagentsDir(dir: string): boolean {
    return lstatOrNull(dir)?.isDirectory() === true
  }

  /**
   * Guarda la transcripción de un subagente de la sesión `id` (la llamada task `callId`) con la misma escritura atómica
   * que save(): temporal 0600 en la misma carpeta (0700) + fsync + rename. Lanza si no se puede (el llamador avisa),
   * también si el nombre de la carpeta lo ocupa otra cosa (un archivo, un enlace simbólico): nunca escribe a través de él.
   */
  saveSubagent(id: string, callId: string, t: SubagentTranscript): void {
    if (!isSafeSessionId(id)) throw new Error(`unsafe session id "${id}"`)
    mkdirSync(this.dir, { recursive: true, mode: 0o700 })
    this.tightenDir()
    const dir = this.subagentsDir(id)
    // recursive: no falla si ya existe (tampoco con un enlace a una carpeta); el lstat de abajo lo rechaza
    if (lstatOrNull(dir) === null) mkdirSync(dir, { recursive: true, mode: 0o700 })
    if (!this.realSubagentsDir(dir)) throw new Error(`${dir} exists but is not a folder`)
    if (process.platform !== "win32" && lstatSync(dir).mode & 0o077) chmodSync(dir, 0o700)
    // los temporales de un corte en esta carpeta
    const now = Date.now()
    for (const f of readdirSync(dir)) this.sweepOrphan(f, now, dir, ORPHAN_SUB_TMP)
    const name = subagentFileName(callId)
    const file = {
      version: 1,
      callId,
      type: t.type,
      description: t.description,
      ...(t.model !== undefined ? { model: t.model } : {}),
      toolUses: t.toolUses,
      messages: t.messages,
    }
    const data = Buffer.from(JSON.stringify(file, null, 1) + "\n", "utf8")
    const tmp = join(dir, `.${name}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`)
    const fd = openSync(tmp, "wx", 0o600)
    try {
      try {
        let off = 0
        while (off < data.length) off += writeSync(fd, data, off, data.length - off)
        fsyncSync(fd)
      } finally {
        closeSync(fd)
      }
      renameSync(tmp, join(dir, name))
    } catch (e) {
      try {
        unlinkSync(tmp)
      } catch {
        // ya no existe
      }
      throw e
    }
  }

  /**
   * La transcripción de la llamada `callId` de la sesión `id`, o null si no hay, está dañada, es de otra llamada o
   * supera el tope (nunca lanza: la tarjeta queda como una herramienta normal). La carpeta y el archivo tienen que ser de
   * verdad (lstat: un enlace simbólico plantado no se sigue); el archivo se abre sin bloquear (un FIFO no cuelga /resume)
   * y se comprueba con fstat en el mismo descriptor (archivo regular, a lo más MAX_SESSION_BYTES) antes de leerlo. Los
   * mensajes se limpian como al retomar una sesión (sanitizeMsg): las imágenes solo si están en `imagesDir` (sin él, se
   * descartan), y sin la marca de nota de hook (un hijo nunca corre hooks Stop: una sería falsa).
   */
  loadSubagent(id: string, callId: string, imagesDir?: string): SubagentTranscript | null {
    if (!isSafeSessionId(id)) return null
    try {
      const dir = this.subagentsDir(id)
      if (!this.realSubagentsDir(dir)) return null
      const text = readRegularFile(join(dir, subagentFileName(callId)), MAX_SESSION_BYTES)
      if (text === null) return null
      const s = JSON.parse(text) as Record<string, unknown> | null
      if (!s || typeof s !== "object" || s.version !== 1 || s.callId !== callId) return null
      if (typeof s.type !== "string" || !SUB_TYPES.includes(s.type) || typeof s.description !== "string") return null
      if (typeof s.toolUses !== "number" || !Number.isSafeInteger(s.toolUses) || s.toolUses < 0 || !Array.isArray(s.messages)) return null
      const messages = s.messages
        .map((m) => sanitizeMsg(m, imagesDir !== undefined ? { imagesDir } : {}))
        .filter((m): m is Msg => m !== null)
        .map((m) => (m.role === "user" && m.note !== undefined ? { role: m.role, content: m.content, ...(m.parts ? { parts: m.parts } : {}) } : m))
      return {
        type: s.type as SubagentTranscript["type"],
        description: s.description,
        ...(typeof s.model === "string" && s.model.length <= 200 ? { model: s.model } : {}),
        toolUses: s.toolUses,
        messages,
      }
    } catch {
      return null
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
   * si caben bajo el tope; los que lo superan se saltan con aviso sin leerse. De paso borra los temporales huérfanos.
   */
  list(cwd?: string): SessionInfo[] {
    this.warnings = []
    if (!existsSync(this.dir)) return []
    this.tightenDir()
    const out: SessionInfo[] = []
    const now = Date.now()
    for (const f of readdirSync(this.dir)) {
      this.sweepOrphan(f, now)
      if (!f.endsWith(".json") || f.startsWith(".")) continue
      if (f.endsWith(V1_BACKUP_SUFFIX)) continue
      const id = f.slice(0, -5)
      const path = join(this.dir, f)
      try {
        if (!isSafeSessionId(id)) throw new Error("unsafe file name")
        if (statSync(path).size > MAX_SESSION_BYTES) throw new Error(`file too large (the limit is ${MAX_SESSION_BYTES / 1048576} MB)`)
        let info = readHeader(path, id)
        if (!info) {
          const s = parseSession(readFileSync(path, "utf8"), id)
          info = { id: s.id, title: s.title, cwd: s.cwd, updatedAt: s.updatedAt, turns: s.messages.filter((m) => m.role === "user" && !isHookNote(m)).length }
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
