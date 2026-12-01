// Puntos de control de /undo (spec SP5 §14.1). Viven en la sesión v2 para que /undo funcione después de /resume.
// Lo que viene del archivo de sesión se valida estricto antes de que /undo use sus ids y rutas para restaurar o borrar.
import { posix } from "node:path"

export interface FileChange {
  /** Ruta absoluta (real) del archivo. */
  path: string
  /** sha256 del contenido antes del turno, o null si no existía. */
  before: string | null
  /** sha256 del contenido al terminar el turno, o null si el turno lo borró. */
  after: string | null
  modeBefore?: number
  modeAfter?: number
}

export interface Checkpoint {
  id: string
  /** ISO 8601. */
  at: string
  /** El texto que escribió el usuario (vuelve a la entrada con /undo). */
  question: string
  /** Índice en `messages` del mensaje del usuario que abrió el turno; -1 si una compactación reescribió la conversación. */
  msgIndex: number
  files: FileChange[]
  /** Comandos de bash que /undo no cubre (respaldo apagado por topes o sin git). */
  uncovered: string[]
  /**
   * Algún bash del turno quedó (todo o en parte) sin cubrir: los "antes" de `files` son relativos a lo que sí se
   * cubrió (un archivo que borró un bash sin respaldo y recreó otro bash queda como "no existía"). /undo lo avisa.
   */
  partial?: true
}

/** Topes de lo que se acepta de un archivo de sesión (muy por encima de lo que produce chimp). */
export const CHECKPOINT_LIMITS = {
  checkpoints: 10_000,
  files: 100_000,
  pathChars: 4096,
  questionChars: 1 << 20,
  uncovered: 1000,
  commandChars: 100_000,
  msgIndex: 10_000_000,
}

const SHA = /^[0-9a-f]{64}$/
const SAFE_ID = /^[A-Za-z0-9_-]{1,100}$/
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?(Z|[+-]\d{2}:\d{2})$/
/**
 * Fecha tal como la escribe toISOString (UTC con milisegundos) y que vuelve igual: así se rechazan fechas que Date
 * acomoda en silencio (2026-02-30 pasa a marzo, T24:00 al día siguiente).
 */
function isoDate(s: string): boolean {
  if (!ISO.test(s) || Number.isNaN(Date.parse(s))) return false
  return new Date(s).toISOString() === s
}
const hashOrNull = (v: unknown): v is string | null => v === null || (typeof v === "string" && SHA.test(v))
/** Permisos y sticky; nunca setuid/setgid (0o4000/0o2000), que un archivo de sesión alterado no debe poder reponer. */
const mode = (v: unknown) => v === undefined || (typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= 0o1777)

/** Ruta absoluta POSIX ya normalizada: sin `.` ni `..`, sin `//`, sin `/` al final, sin NUL y distinta de `/`. */
export function isCleanAbsolutePath(p: unknown): p is string {
  return (
    typeof p === "string" &&
    p.length > 1 &&
    p.length <= CHECKPOINT_LIMITS.pathChars &&
    p.startsWith("/") &&
    !p.endsWith("/") &&
    !p.includes("\0") &&
    posix.normalize(p) === p
  )
}

function change(x: unknown): FileChange | null {
  if (typeof x !== "object" || x === null || Array.isArray(x)) return null
  const c = x as Record<string, unknown>
  if (!isCleanAbsolutePath(c.path) || !hashOrNull(c.before) || !hashOrNull(c.after)) return null
  if (c.before === null && c.after === null) return null
  if (!mode(c.modeBefore) || !mode(c.modeAfter)) return null
  // Un modo solo acompaña a un contenido que existe.
  if ((c.before === null && c.modeBefore !== undefined) || (c.after === null && c.modeAfter !== undefined)) return null
  return {
    path: c.path,
    before: c.before,
    after: c.after,
    ...(c.modeBefore !== undefined ? { modeBefore: c.modeBefore as number } : {}),
    ...(c.modeAfter !== undefined ? { modeAfter: c.modeAfter as number } : {}),
  }
}

function checkpoint(v: unknown, messages: number | undefined): Checkpoint | null {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return null
  const c = v as Record<string, unknown>
  const L = CHECKPOINT_LIMITS
  if (typeof c.id !== "string" || !SAFE_ID.test(c.id)) return null
  if (typeof c.at !== "string" || !isoDate(c.at)) return null
  if (typeof c.question !== "string" || c.question.length > L.questionChars) return null
  const i = c.msgIndex
  if (typeof i !== "number" || !Number.isInteger(i) || i < -1 || i > L.msgIndex) return null
  if (messages !== undefined && i >= messages) return null
  if (!Array.isArray(c.uncovered) || c.uncovered.length > L.uncovered) return null
  if (!c.uncovered.every((u) => typeof u === "string" && u.length <= L.commandChars)) return null
  if (!Array.isArray(c.files) || c.files.length > L.files) return null
  const files: FileChange[] = []
  const seen = new Set<string>()
  for (const f of c.files) {
    const ch = change(f)
    // Dos entradas para la misma ruta serían ambiguas: se descarta el punto entero.
    if (!ch || seen.has(ch.path)) return null
    seen.add(ch.path)
    files.push(ch)
  }
  if (c.partial !== undefined && typeof c.partial !== "boolean") return null
  return {
    id: c.id,
    at: c.at,
    question: c.question,
    msgIndex: i,
    files,
    uncovered: [...(c.uncovered as string[])],
    ...(c.partial === true ? { partial: true as const } : {}),
  }
}

/** Los `CHECKPOINT_LIMITS.checkpoints` más nuevos (la lista va del más viejo al más nuevo): pasado el tope se
 * descartan los más viejos, igual al guardar, al leer una sesión y en memoria. */
export function newestCheckpoints<T>(list: readonly T[]): T[] {
  const n = CHECKPOINT_LIMITS.checkpoints
  return list.length > n ? list.slice(list.length - n) : [...list]
}

/**
 * Los puntos de control bien formados de un valor leído de una sesión (los demás se descartan, también un id repetido:
 * queda el primero). `messages`: cuántos mensajes tiene la sesión (msgIndex debe caer dentro, o ser -1). Pasado el
 * tope quedan los más nuevos.
 */
export function parseCheckpoints(x: unknown, o: { messages?: number } = {}): Checkpoint[] {
  if (!Array.isArray(x)) return []
  const out: Checkpoint[] = []
  const ids = new Set<string>()
  for (const v of newestCheckpoints(x)) {
    const c = checkpoint(v, o.messages)
    if (!c || ids.has(c.id)) continue
    ids.add(c.id)
    out.push(c)
  }
  return out
}
