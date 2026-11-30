import { createTwoFilesPatch } from "diff"
import { createHash } from "node:crypto"
import {
  accessSync,
  closeSync,
  constants,
  existsSync,
  fchmodSync,
  fstatSync,
  fsyncSync,
  ftruncateSync,
  lstatSync,
  openSync,
  readlinkSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeSync,
} from "node:fs"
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

/**
 * Ruta física: la que abriría el kernel. `resolve()` colapsa `..` en lo léxico, pero el kernel lo aplica DESPUÉS de
 * seguir los enlaces (`link/..` con link -> /otro/a es /otro, no el cwd). Se recorren los componentes de izquierda a
 * derecha y cada prefijo que existe se pasa por realpath antes de aplicar el siguiente componente. Un enlace en el
 * ÚLTIMO componente no se sigue (escribir lo atraviesa, pero el nombre se conserva; isInside sí lo sigue). Lo que no
 * existe se agrega tal cual, y un `..` tras algo inexistente se aplica en lo léxico (debajo no hay nada que seguir).
 */
export function physicalPath(p: string, cwd: string): string {
  let cur = isAbsolute(p) ? sep : realish(resolve(cwd))
  let dead = false // el prefijo ya no existe (o es un enlace colgante)
  const parts = p.split(sep).filter((c) => c !== "" && c !== ".")
  parts.forEach((c, i) => {
    if (c === "..") {
      cur = dirname(cur)
      return
    }
    const next = join(cur, c)
    cur = next
    if (dead || i === parts.length - 1) return
    try {
      cur = realpathSync(next)
    } catch {
      dead = true
    }
  })
  return cur
}

export function resolvePath(p: string, cwd: string): string {
  return physicalPath(p, cwd)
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
  const rel = relative(realish(physicalPath(root, process.cwd())), realish(physicalPath(p, process.cwd())))
  return rel === "" || (rel !== ".." && !rel.startsWith(".." + sep) && !isAbsolute(rel))
}

export function isBinary(buf: Uint8Array): boolean {
  const n = Math.min(buf.length, 8000)
  for (let i = 0; i < n; i++) if (buf[i] === 0) return true
  return false
}

const errCode = (e: unknown): string => (e as NodeJS.ErrnoException | undefined)?.code ?? ""

/** Error de escritura para el modelo: causa legible y qué pasó con el archivo. */
function writeError(target: string, e: unknown, outcome: string): ToolError {
  const code = errCode(e)
  const why =
    code === "ENOSPC"
      ? "no space left on the device"
      : code === "EDQUOT"
        ? "disk quota exceeded"
        : code === "EFBIG"
          ? "file too large (file system or process limit)"
          : code === "EIO"
            ? "input/output error"
            : (e as Error)?.message ?? String(e)
  return new ToolError(`could not write ${target}: ${why}${code && !why.includes(code) ? ` (${code})` : ""}; ${outcome}`)
}

/** writeSync en bucle hasta escribir `len` bytes de buf[off..] en la posición pos del archivo. */
function writeAll(fd: number, buf: Buffer, off: number, len: number, pos: number): void {
  while (len > 0) {
    const n = writeSync(fd, buf, off, len, pos)
    if (n <= 0) throw Object.assign(new Error("short write"), { code: "EIO" })
    off += n
    len -= n
    pos += n
  }
}

/**
 * Escritura en el sitio (enlaces duros, o carpeta donde no se puede crear/renombrar el temporal).
 * Para que un disco lleno no destruya el original, primero se escribe lo que CRECE el archivo (los bytes
 * nuevos a partir del tamaño viejo) y se hace fsync: si eso falla (ENOSPC, EDQUOT, EFBIG, EIO) se trunca
 * al tamaño viejo y el original queda intacto, porque sus bytes no se tocaron. Después se sobrescriben
 * los bytes ya reservados (no pide espacio nuevo en ext4/xfs) y se trunca si el contenido nuevo es más corto.
 * Límite documentado: si esa segunda fase falla (error de E/S, o un sistema copy-on-write como btrfs/zfs
 * sin espacio) o el proceso muere a la mitad, el archivo puede quedar a medias; por eso solo se usa cuando
 * el rename no es posible.
 */
function writeInPlace(target: string, buf: Buffer): string | undefined {
  let fd: number
  try {
    fd = openSync(target, "r+")
  } catch (e) {
    throw writeError(target, e, "the file was not changed")
  }
  try {
    const st0 = fstatSync(fd)
    const oldLen = st0.size
    // Nunca se reaplica setuid/setgid: contenido producido por el modelo no debe dar un binario setuid.
    const oldMode = keepMode(st0.mode)
    if (buf.length > oldLen) {
      try {
        writeAll(fd, buf, oldLen, buf.length - oldLen, oldLen)
        fsyncSync(fd)
      } catch (e) {
        try {
          ftruncateSync(fd, oldLen)
          if ((fstatSync(fd).mode & 0o7777) !== (st0.mode & 0o7777)) fchmodSync(fd, st0.mode & 0o7777)
        } catch {
          // si ni siquiera se puede truncar, el error de abajo lo dice
        }
        throw writeError(target, e, "the file was not changed")
      }
    }
    let note: string | undefined
    try {
      writeAll(fd, buf, 0, Math.min(oldLen, buf.length), 0)
      if (buf.length < oldLen) ftruncateSync(fd, buf.length)
      // Se deja el modo que tenía menos setuid/setgid (un usuario con privilegios no los pierde al escribir).
      try {
        if ((fstatSync(fd).mode & 0o7777) !== oldMode) fchmodSync(fd, oldMode)
      } catch (e) {
        // El contenido ya está completo; solo falló ajustar el modo (archivo de otro usuario).
        if (errCode(e) !== "EPERM") throw e
        note = "(the content was written completely, but the file mode could not be adjusted: not the owner)"
      }
      fsyncSync(fd)
    } catch (e) {
      throw writeError(target, e, "the file was written in place and may be incomplete; check it")
    }
    return note
  } finally {
    closeSync(fd)
  }
}

/** Modo a conservar al reescribir: todos los bits menos setuid y setgid (el sticky se queda). */
const keepMode = (mode: number): number => mode & 0o7777 & ~(0o4000 | 0o2000)

/** Un nombre de temporal corto (cabe en NAME_MAX sin importar cuánto mida el nombre del destino). */
const tmpName = (): string => `.chimp-${process.pid}-${Math.random().toString(36).slice(2, 10)}.tmp`

const dirPermError =(e: unknown) => errCode(e) === "EACCES" || errCode(e) === "EPERM"

/**
 * Escritura segura. Si el destino es un enlace simbólico se escribe sobre su destino real; se conservan los
 * permisos. Antes de tocar un archivo existente se exige que sea regular y escribible (el rename no respeta
 * los permisos del archivo).
 *
 * | caso                                              | qué se hace                                          |
 * |---------------------------------------------------|------------------------------------------------------|
 * | nlink = 1 (o archivo nuevo)                       | temporal en la misma carpeta + fsync + rename        |
 * | crear el temporal falla con EACCES/EPERM          | en el sitio (writeInPlace), solo si el archivo existe |
 * | rename falla con EACCES/EPERM (carpeta sticky)    | en el sitio (writeInPlace)                           |
 * | cualquier otro error (ENOSPC, EDQUOT, EFBIG, EIO…)| ToolError, temporal borrado, original intacto        |
 * | nlink > 1 (enlaces duros)                         | en el sitio (writeInPlace) para no romper el enlace  |
 *
 * Modo: se conservan los bits de permiso y el sticky, pero NUNCA setuid/setgid (el contenido lo produce el modelo;
 * la ruta de rename tampoco conserva el dueño). Devuelve una nota si el contenido quedó completo pero no se pudo
 * ajustar el modo (EPERM en archivo ajeno, solo escritura en el sitio).
 */
export function writeAtomic(abs: string, data: string): string | undefined {
  const buf = Buffer.from(data, "utf8")
  let target = abs
  let mode: number | undefined
  if (existsSync(abs)) {
    target = realpathSync(abs)
    const st = statSync(target)
    if (!st.isFile()) throw new ToolError(`${target} is not a regular file`)
    try {
      accessSync(target, constants.W_OK)
    } catch {
      throw new ToolError(`${target} is not writable (permission denied)`)
    }
    mode = keepMode(st.mode)
    if (st.nlink > 1) return writeInPlace(target, buf)
  }
  const exists = mode !== undefined
  const outcome = exists ? "the file was not changed" : "the file was not created"
  const tmp = join(dirname(target), tmpName())
  let fd: number
  try {
    // Reemplazo de un archivo existente: el temporal nace privado (0600) y recibe el modo original al final.
    fd = exists ? openSync(tmp, "wx", 0o600) : openSync(tmp, "wx")
  } catch (e) {
    // Carpeta sin permiso de escritura pero archivo escribible: único caso en que se escribe en el sitio.
    if (exists && dirPermError(e)) return writeInPlace(target, buf)
    throw writeError(target, e, outcome)
  }
  let stage: "write" | "rename" = "write"
  try {
    try {
      writeAll(fd, buf, 0, buf.length, 0)
      // Después de escribir: escribir borra setuid/setgid, así que el modo se pone al final.
      if (mode !== undefined) fchmodSync(fd, mode)
      // fsync: algunos sistemas (NFS, cuotas) avisan del disco lleno hasta aquí.
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
    stage = "rename"
    renameSync(tmp, target)
  } catch (e) {
    try {
      unlinkSync(tmp)
    } catch {
      // ya no existe
    }
    if (stage === "rename" && exists && dirPermError(e)) return writeInPlace(target, buf)
    throw writeError(target, e, outcome)
  }
  return undefined
}

/** La ruta real donde terminaría una escritura en abs (sigue enlaces; un enlace colgante se identifica como tal). */
export function targetIdentity(abs: string): string {
  try {
    if (lstatSync(abs).isSymbolicLink()) {
      try {
        return realpathSync(abs)
      } catch {
        return `dangling ${realish(dirname(abs))}${sep}${basename(abs)} -> ${readlinkSync(abs)}`
      }
    }
  } catch {
    // no existe
  }
  return realish(abs)
}

/**
 * Huella de lo que se aprueba en una vista previa (`baseHash`): la ruta real del destino más su contenido
 * (null = no existe). Así, redirigir un enlace o cambiar una carpeta padre por un enlace entre la vista previa y
 * la ejecución también cuenta como "el archivo cambió", aunque el contenido sea el mismo.
 */
export function contentHash(abs: string, text: string | null): string {
  const h = createHash("sha256").update(targetIdentity(abs), "utf8").update("\0")
  return text === null ? "absent:" + h.digest("hex") : "sha256:" + h.update(text, "utf8").digest("hex")
}

/** Falla si el destino o su contenido ya no son los que se aprobaron en la vista previa. */
export function checkBase(expected: string | undefined, abs: string, current: string | null): void {
  if (expected !== undefined && expected !== contentHash(abs, current))
    throw new ToolError("the file changed since it was approved; read it again and repeat the change")
}

/**
 * Ruta que escribió el usuario o el modelo: `~` no se expande, así que toda ruta que empiece con `~` (`~`, `~/x`,
 * `~user`, `~user/x`) se rechaza en vez de crear ./~…; un archivo que de verdad se llame así se nombra como ./~x.
 */
export function userPath(p: string, cwd: string): string {
  if (p === "") throw new ToolError("path is empty")
  if (p.startsWith("~"))
    throw new ToolError(`"${p}": ~ is not expanded; use an absolute path or a path relative to the working directory (./${p} for a file literally named so)`)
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
  for (const base of [cwd, realish(cwd)]) {
    const rel = relative(base, abs)
    if (rel && rel !== ".." && !rel.startsWith(".." + sep) && !isAbsolute(rel)) return rel
  }
  return abs
}
