// Puntos de control de /undo (spec SP5 §14.1). Viven en la sesión v2 para que /undo funcione después de /resume.
import { isAbsolute } from "node:path"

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
  /** Índice en `messages` del mensaje del usuario que abrió el turno. */
  msgIndex: number
  files: FileChange[]
  /** Comandos de bash que /undo no cubre (respaldo apagado por topes o sin git). */
  uncovered: string[]
}

const SHA = /^[0-9a-f]{64}$/
const hashOrNull = (v: unknown): v is string | null => v === null || (typeof v === "string" && SHA.test(v))
const mode = (v: unknown) => v === undefined || (typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= 0o7777)

function change(x: unknown): FileChange | null {
  if (typeof x !== "object" || x === null) return null
  const c = x as Record<string, unknown>
  if (typeof c.path !== "string" || !isAbsolute(c.path) || !hashOrNull(c.before) || !hashOrNull(c.after)) return null
  if (!mode(c.modeBefore) || !mode(c.modeAfter)) return null
  return {
    path: c.path,
    before: c.before,
    after: c.after,
    ...(c.modeBefore !== undefined ? { modeBefore: c.modeBefore as number } : {}),
    ...(c.modeAfter !== undefined ? { modeAfter: c.modeAfter as number } : {}),
  }
}

/** Los puntos de control bien formados de un valor leído de una sesión (los demás se descartan). */
export function parseCheckpoints(x: unknown): Checkpoint[] {
  if (!Array.isArray(x)) return []
  const out: Checkpoint[] = []
  for (const v of x) {
    if (typeof v !== "object" || v === null) continue
    const c = v as Record<string, unknown>
    if (typeof c.id !== "string" || typeof c.at !== "string" || typeof c.question !== "string") continue
    if (typeof c.msgIndex !== "number" || !Number.isInteger(c.msgIndex) || c.msgIndex < 0) continue
    if (!Array.isArray(c.files) || !Array.isArray(c.uncovered) || !c.uncovered.every((u) => typeof u === "string")) continue
    const files = c.files.map(change)
    if (files.some((f) => f === null)) continue
    out.push({ id: c.id, at: c.at, question: c.question, msgIndex: c.msgIndex, files: files as FileChange[], uncovered: [...(c.uncovered as string[])] })
  }
  return out
}
