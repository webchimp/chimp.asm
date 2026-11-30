import { createTwoFilesPatch } from "diff"
import { chmodSync, existsSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs"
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
 * Escritura atómica: archivo temporal en la misma carpeta y rename. Si el destino es un enlace
 * simbólico se escribe sobre su destino real; conserva los permisos del archivo existente.
 */
export function writeAtomic(abs: string, data: string): void {
  let target = abs
  let mode: number | undefined
  if (existsSync(abs)) {
    target = realpathSync(abs)
    mode = statSync(target).mode & 0o7777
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
    throw e
  }
}

export function unifiedDiff(path: string, before: string, after: string): string {
  return createTwoFilesPatch(`a/${path}`, `b/${path}`, before, after, undefined, undefined, { context: 3 })
}

export function diffStats(diff: string): { added: number; removed: number } {
  let added = 0
  let removed = 0
  for (const l of diff.split("\n")) {
    if (l.startsWith("+") && !l.startsWith("+++")) added++
    else if (l.startsWith("-") && !l.startsWith("---")) removed++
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
