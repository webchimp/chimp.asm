import { createTwoFilesPatch } from "diff"
import { createHash } from "node:crypto"
import { accessSync, chmodSync, constants, existsSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs"
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path"
import type { ToolSpec } from "../agent/template"
import { ToolError, type Args } from "./types"

/** Recorta por en medio: conserva el principio y el final, con un aviso de cuánto se quitó. */
export function truncateMiddle(s: string, max: number): string {
  if (s.length <= max) return s
  const head = Math.floor(max * 0.4)
  const tail = max - head
  const omitted = s.length - head - tail
  return `${s.slice(0, head)}\n… [${omitted} characters omitted] …\n${s.slice(s.length - tail)}`
}

export function resolvePath(p: string, cwd: string): string {
  return isAbsolute(p) ? resolve(p) : resolve(cwd, p)
}

/** La ruta real (siguiendo enlaces) de p o, si no existe, la de su primer ancestro que exista. */
function realish(p: string): string {
  let cur = p
  const rest: string[] = []
  while (!existsSync(cur)) {
    const parent = dirname(cur)
    if (parent === cur) break
    rest.unshift(cur.slice(parent.length + (parent.endsWith(sep) ? 0 : 1)))
    cur = parent
  }
  const base = existsSync(cur) ? realpathSync(cur) : cur
  return rest.length ? resolve(base, ...rest) : base
}

/** ¿p queda dentro de root, resolviendo `..` y enlaces simbólicos? (los permisos usan esto) */
export function isInside(p: string, root: string): boolean {
  const rel = relative(realish(root), realish(p))
  return rel === "" || (rel !== ".." && !rel.startsWith(".." + sep) && !isAbsolute(rel))
}

export function isBinary(buf: Uint8Array): boolean {
  const n = Math.min(buf.length, 8000)
  for (let i = 0; i < n; i++) if (buf[i] === 0) return true
  return false
}

/**
 * Escritura: archivo temporal en la misma carpeta y rename. Si el destino es un enlace simbólico se escribe
 * sobre su destino real; conserva los permisos. Antes de tocar un archivo existente se exige que sea un
 * archivo regular y escribible (el rename no respeta los permisos del archivo). Con enlaces duros
 * (nlink > 1) o si no se puede crear el temporal en la carpeta, se escribe en el sitio (truncar + escribir).
 */
export function writeAtomic(abs: string, data: string): void {
  let target = abs
  let mode: number | undefined
  let inPlaceOnly = false
  if (existsSync(abs)) {
    target = realpathSync(abs)
    const st = statSync(target)
    if (!st.isFile()) throw new ToolError(`${target} is not a regular file`)
    try {
      accessSync(target, constants.W_OK)
    } catch {
      throw new ToolError(`${target} is not writable (permission denied)`)
    }
    mode = st.mode & 0o7777
    inPlaceOnly = st.nlink > 1
    if (inPlaceOnly) {
      writeFileSync(target, data)
      return
    }
  }
  const tmp = join(dirname(target), `.${basename(target)}.chimp-${process.pid}-${Math.random().toString(36).slice(2, 8)}.tmp`)
  try {
    writeFileSync(tmp, data)
    if (mode !== undefined) chmodSync(tmp, mode)
    renameSync(tmp, target)
  } catch (e) {
    try {
      unlinkSync(tmp)
    } catch {
      // no se llegó a crear
    }
    // Carpeta sin permiso de escritura pero archivo escribible: se escribe en el sitio.
    if (mode !== undefined) {
      writeFileSync(target, data)
      return
    }
    throw e
  }
}

const ABSENT = "absent"

/** Huella del contenido de un archivo de texto (null = no existe). Es el `baseHash` de las vistas previas. */
export function contentHash(text: string | null): string {
  return text === null ? ABSENT : "sha256:" + createHash("sha256").update(text, "utf8").digest("hex")
}

/** Falla si el contenido actual ya no es el que se aprobó en la vista previa. */
export function checkBase(expected: string | undefined, current: string | null): void {
  if (expected !== undefined && expected !== contentHash(current))
    throw new ToolError("the file changed since it was approved; read it again and repeat the change")
}

/** Ruta que escribió el usuario o el modelo: `~` no se expande, así que se rechaza en vez de crear ./~. */
export function userPath(p: string, cwd: string): string {
  if (p === "") throw new ToolError("path is empty")
  if (/^~([/]|[\\]|$)|^~[\w.-]+[/\\]/.test(p))
    throw new ToolError(`"${p}": ~ is not expanded; use an absolute path or a path relative to the working directory`)
  return resolvePath(p, cwd)
}

function eolKind(s: string): "none" | "CRLF" | "LF" | "mixed" {
  const crlf = (s.match(/\r\n/g) ?? []).length
  const lfOnly = (s.match(/\n/g) ?? []).length - crlf
  if (crlf === 0 && lfOnly === 0) return "none"
  return crlf > 0 && lfOnly > 0 ? "mixed" : crlf > 0 ? "CRLF" : "LF"
}

/** Cambios de bytes que el diff (en LF, sin BOM) no muestra: finales de línea y BOM. */
export function byteChangeNote(before: string, after: string): string | undefined {
  const notes: string[] = []
  const a = eolKind(before)
  const b = eolKind(after)
  if (a !== b && a !== "none" && b !== "none") notes.push(`line endings ${a}→${b}`)
  const bomA = before.charCodeAt(0) === 0xfeff
  const bomB = after.charCodeAt(0) === 0xfeff
  if (bomA && !bomB) notes.push("BOM removed")
  else if (!bomA && bomB) notes.push("BOM added")
  return notes.length ? `(${notes.join("; ")})` : undefined
}

export function unifiedDiff(path: string, before: string, after: string): string {
  return createTwoFilesPatch(`a/${path}`, `b/${path}`, before, after, undefined, undefined, { context: 3 })
}

/** Cuenta líneas +/- dentro de los hunks (la cabecera ---/+++ queda fuera, el contenido `--x`/`++x` sí cuenta). */
export function diffStats(diff: string): { added: number; removed: number } {
  let added = 0
  let removed = 0
  let inHunk = false
  for (const l of diff.split("\n")) {
    if (l.startsWith("@@")) inHunk = true
    else if (!inHunk) continue
    else if (l.startsWith("+")) added++
    else if (l.startsWith("-")) removed++
  }
  return { added, removed }
}


/** Valida los argumentos contra el esquema de la herramienta (requeridos y tipos simples). */
export function validateArgs(spec: ToolSpec, args: Args): void {
  const props = spec.parameters.properties
  for (const r of spec.parameters.required ?? []) {
    if (args[r] === undefined || args[r] === null) throw new ToolError(`missing required argument "${r}"`)
  }
  for (const [k, v] of Object.entries(args)) {
    const p = props[k]
    if (!p) throw new ToolError(`unknown argument "${k}" (expected: ${Object.keys(props).join(", ")})`)
    if (v === undefined || v === null) continue
    const t = p.type
    const ok =
      (t === "string" && typeof v === "string") ||
      (t === "boolean" && typeof v === "boolean") ||
      (t === "number" && typeof v === "number") ||
      (t === "integer" && typeof v === "number" && Number.isInteger(v)) ||
      (t === "array" && Array.isArray(v)) ||
      (t === "object" && typeof v === "object" && !Array.isArray(v))
    if (!ok) throw new ToolError(`argument "${k}" must be ${t}`)
  }
}

export const str = (a: Args, k: string, d = "") => (typeof a[k] === "string" ? (a[k] as string) : d)
export const int = (a: Args, k: string, d: number) => (typeof a[k] === "number" ? Math.trunc(a[k] as number) : d)
export const bool = (a: Args, k: string) => a[k] === true

export function displayPath(abs: string, cwd: string): string {
  const rel = relative(cwd, abs)
  return rel && rel !== ".." && !rel.startsWith(".." + sep) && !isAbsolute(rel) ? rel : abs
}
