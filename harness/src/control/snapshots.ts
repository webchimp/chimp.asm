// Almacén de respaldos de /undo (spec SP5 §14.1): objetos direccionados por contenido en
// <datos>/snapshots/<sha256(realpath del proyecto)>/objects/<2>/<sha256> (archivos 0600, carpetas 0700). No necesita git.
// Cada objeto se verifica al guardarlo y al leerlo: un respaldo que no coincide nunca se usa en silencio.
//
// Seguridad de los datos del usuario (lo que opencode hace mal: #38672, #10589, #15391):
// - Toda ruta se resuelve a su destino físico (sigue enlaces como lo haría una escritura) y, si el almacén conoce la
//   raíz del proyecto, nada fuera de ella se lee, se escribe ni se borra. Un enlace colgante se rechaza.
// - Solo archivos regulares: una carpeta, un FIFO o un dispositivo se rechazan sin abrirse (un FIFO bloquearía).
// - restore() exige el estado actual esperado (sha o null = no existe) y lo comprueba justo antes de escribir o borrar:
//   nunca pisa ni borra algo que cambió desde que el llamador lo revisó.
// - Escritura atómica por archivo (temporal en la misma carpeta + fsync + rename), bytes exactos y modo restaurado;
//   setuid y setgid nunca se registran ni se reponen.
import { createHash, randomBytes } from "node:crypto"
import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  fchmodSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readSync,
  realpathSync,
  renameSync,
  rmdirSync,
  statSync,
  unlinkSync,
  writeSync,
} from "node:fs"
import { dirname, isAbsolute, join } from "node:path"
import { isInside, targetIdentity } from "../tools/util"

export const sha256Hex = (b: Uint8Array | string): string => createHash("sha256").update(b).digest("hex")

/** El archivo pasa de `maxFileBytes`: no se respalda (el llamador decide si sigue sin respaldo). */
export class TooLarge extends Error {}
/** No se pudo guardar, leer o verificar un respaldo. */
export class BackupFailed extends Error {}
/** La ruta no es un archivo regular, es un enlace colgante o queda fuera del proyecto: no se toca. */
export class UnsafeTarget extends BackupFailed {}
/** El archivo no está en el estado que el llamador esperaba: restore() no lo toca. */
export class TargetChanged extends BackupFailed {}

export interface FileState {
  sha: string
  /** Permisos (st_mode & 0o1777: sin setuid ni setgid). */
  mode: number
}

const SHA = /^[0-9a-f]{64}$/
const PREFIX = /^[0-9a-f]{2}$/
/** Bits de modo que se conservan: permisos y sticky; nunca setuid/setgid. */
const MODE_BITS = 0o1777
const NOFOLLOW = constants.O_NOFOLLOW ?? 0
const NONBLOCK = constants.O_NONBLOCK ?? 0
const CHUNK = 1 << 20
/** Un temporal huérfano (proceso muerto) en la carpeta de objetos se borra en forget() pasada esta edad. */
const STALE_TMP_MS = 60 * 60 * 1000

const errCode = (e: unknown): string => (e as NodeJS.ErrnoException | undefined)?.code ?? ""
const why = (e: unknown): string => errCode(e) || (e instanceof Error ? e.message : String(e))
const sizeText = (n: number): string => (n >= 1048576 ? `${Math.round((n / 1048576) * 10) / 10} MB` : `${n} bytes`)

/** Crea la carpeta (0700) o le cierra los permisos si ya existía más abierta. Falla si existe y no es carpeta. */
export function ensurePrivateDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const st = statSync(dir)
  if (!st.isDirectory()) throw new Error(`${dir} is not a folder`)
  if (process.platform !== "win32" && st.mode & 0o077) chmodSync(dir, 0o700)
}

/** fsync de la carpeta para que el rename sobreviva a un corte de luz (algunos sistemas, como 9p, no lo permiten). */
function fsyncDir(dir: string): void {
  let fd: number
  try {
    fd = openSync(dir, constants.O_RDONLY)
  } catch {
    return
  }
  try {
    fsyncSync(fd)
  } catch {
    // sin soporte: el rename ya es atómico, solo no se fuerza al disco
  } finally {
    closeSync(fd)
  }
}

/**
 * Escribe bytes exactos (sin conversión de fin de línea): temporal nuevo (O_EXCL, 0600) en la misma carpeta, escritura
 * completa, permisos `mode` (sin setuid/setgid), fsync y rename. Si algo falla, el temporal se borra y `path` queda como
 * estaba. El nombre del temporal es corto (cabe en NAME_MAX aunque el destino tenga un nombre largo).
 */
export function writeBytesAtomic(path: string, bytes: Uint8Array, mode: number): void {
  const dir = dirname(path)
  const tmp = join(dir, `.chimp-${process.pid}-${randomBytes(6).toString("hex")}.tmp`)
  const fd = openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | NOFOLLOW, 0o600)
  try {
    try {
      let off = 0
      while (off < bytes.length) {
        const n = writeSync(fd, bytes, off, bytes.length - off)
        if (n <= 0) throw Object.assign(new Error("short write"), { code: "EIO" })
        off += n
      }
      // Después de escribir (escribir borra setuid/setgid; aquí además nunca se ponen).
      fchmodSync(fd, mode & MODE_BITS)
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
  fsyncDir(dir)
}

interface OpenFile {
  fd: number
  size: number
  mode: number
}

/**
 * Abre `path` para leer si es un archivo regular, sin seguir un enlace en el último componente (la ruta ya viene
 * resuelta) y sin bloquearse si alguien lo cambió por un FIFO. null si no existe. Lo que no es regular se rechaza
 * antes de abrirlo (abrir un dispositivo puede tener efectos).
 */
function openRegular(path: string): OpenFile | null {
  let lst
  try {
    lst = lstatSync(path)
  } catch (e) {
    if (errCode(e) === "ENOENT" || errCode(e) === "ENOTDIR") return null
    throw new BackupFailed(`cannot read ${path} (${why(e)})`)
  }
  if (!lst.isFile()) throw new UnsafeTarget(`${path} is not a regular file`)
  let fd: number
  try {
    fd = openSync(path, constants.O_RDONLY | NOFOLLOW | NONBLOCK)
  } catch (e) {
    if (errCode(e) === "ELOOP") throw new UnsafeTarget(`${path} changed into a symbolic link`)
    throw new BackupFailed(`cannot read ${path} (${why(e)})`)
  }
  const st = fstatSync(fd)
  if (!st.isFile() || st.ino !== lst.ino || st.dev !== lst.dev) {
    closeSync(fd)
    throw new UnsafeTarget(`${path} changed while it was being read`)
  }
  return { fd, size: st.size, mode: st.mode }
}

/** Lee todo el archivo abierto; TooLarge si pasa de `limit` (también si creció mientras se leía). */
function readAll(f: OpenFile, limit: number, path: string): Uint8Array {
  const chunks: Buffer[] = []
  let total = 0
  for (;;) {
    const buf = Buffer.allocUnsafe(Math.min(CHUNK, Math.max(limit - total + 1, 1)))
    const n = readSync(f.fd, buf, 0, buf.length, null)
    if (n === 0) break
    total += n
    if (total > limit) throw new TooLarge(`${path} is larger than ${sizeText(limit)}`)
    chunks.push(n === buf.length ? buf : buf.subarray(0, n))
  }
  return new Uint8Array(Buffer.concat(chunks, total))
}

/** sha256 del archivo abierto, leído por partes (sin cargarlo entero en memoria). */
function hashOpen(f: OpenFile): string {
  const h = createHash("sha256")
  const buf = Buffer.allocUnsafe(CHUNK)
  for (;;) {
    const n = readSync(f.fd, buf, 0, buf.length, null)
    if (n === 0) break
    h.update(buf.subarray(0, n))
  }
  return h.digest("hex")
}

/** Estado (sha y modo) del archivo regular en `path` ya resuelto, o null si no existe. */
function stateOf(path: string): FileState | null {
  const f = openRegular(path)
  if (!f) return null
  try {
    return { sha: hashOpen(f), mode: f.mode & MODE_BITS }
  } catch (e) {
    throw e instanceof BackupFailed ? e : new BackupFailed(`cannot read ${path} (${why(e)})`)
  } finally {
    closeSync(f.fd)
  }
}

export class SnapshotStore {
  /**
   * `root`: la carpeta de respaldos (ver rootFor). `project`: la raíz del proyecto en realpath; si se da, ninguna ruta
   * fuera de ella se captura, se lee ni se restaura (UnsafeTarget).
   */
  constructor(
    readonly root: string,
    readonly maxFileBytes: number,
    readonly project?: string,
  ) {}

  /** La carpeta de respaldos de un proyecto (`project` ya en realpath). */
  static rootFor(dataDir: string, project: string): string {
    return join(dataDir, "snapshots", sha256Hex(project))
  }

  private objPath(sha: string): string {
    return join(this.root, "objects", sha.slice(0, 2), sha)
  }

  /**
   * El destino físico de `path` (lo que abriría una escritura: sigue los enlaces de las carpetas y del último
   * componente). UnsafeTarget si la ruta no es absoluta, es un enlace colgante o queda fuera del proyecto.
   */
  private target(path: string): string {
    if (typeof path !== "string" || !isAbsolute(path) || path.includes("\0")) throw new UnsafeTarget(`${path} is not an absolute path`)
    const t = targetIdentity(path)
    // targetIdentity describe un enlace colgante con un texto que no es una ruta absoluta.
    if (!isAbsolute(t)) throw new UnsafeTarget(`${path} is a symbolic link to a missing file`)
    if (this.project !== undefined && !isInside(t, this.project)) throw new UnsafeTarget(`${path} is outside the project`)
    return t
  }

  has(sha: string): boolean {
    if (!SHA.test(sha)) return false
    try {
      return lstatSync(this.objPath(sha)).isFile()
    } catch {
      return false
    }
  }

  /** Guarda los bytes y verifica el objeto (existe y su hash coincide). Devuelve el sha256. BackupFailed si no se pudo. */
  put(bytes: Uint8Array): string {
    const sha = sha256Hex(bytes)
    const p = this.objPath(sha)
    try {
      ensurePrivateDir(this.root)
      ensurePrivateDir(join(this.root, "objects"))
      ensurePrivateDir(dirname(p))
      if (!existsSync(p)) writeBytesAtomic(p, bytes, 0o600)
    } catch (e) {
      throw new BackupFailed(`could not save the backup ${sha.slice(0, 12)} (${why(e)})`)
    }
    this.get(sha)
    return sha
  }

  /** Los bytes de un objeto, verificados. BackupFailed si no está o no coincide con su hash. */
  get(sha: string): Uint8Array {
    if (!SHA.test(sha)) throw new BackupFailed(`invalid backup id ${JSON.stringify(String(sha).slice(0, 80))}`)
    const p = this.objPath(sha)
    let f: OpenFile | null
    try {
      f = openRegular(p)
    } catch (e) {
      throw new BackupFailed(`backup ${sha.slice(0, 12)} cannot be read (${e instanceof Error ? e.message : String(e)})`)
    }
    if (!f) throw new BackupFailed(`backup ${sha.slice(0, 12)} is no longer available`)
    let b: Uint8Array
    try {
      b = readAll(f, Number.MAX_SAFE_INTEGER, p)
    } catch (e) {
      throw new BackupFailed(`backup ${sha.slice(0, 12)} cannot be read (${why(e)})`)
    } finally {
      closeSync(f.fd)
    }
    if (sha256Hex(b) !== sha) throw new BackupFailed(`backup ${sha.slice(0, 12)} is damaged (its content does not match)`)
    return b
  }

  /**
   * Estado actual de un archivo (sigue enlaces: se respalda lo que una herramienta escribiría), o null si no existe.
   * Con `store` (por omisión) el contenido queda en el almacén. TooLarge si pasa de maxFileBytes y se pidió guardar;
   * UnsafeTarget si no es un archivo regular, es un enlace colgante o queda fuera del proyecto; BackupFailed si no se
   * puede leer o guardar.
   */
  capture(path: string, o: { store?: boolean } = {}): FileState | null {
    const t = this.target(path)
    if (o.store === false) return stateOf(t)
    const f = openRegular(t)
    if (!f) return null
    try {
      if (f.size > this.maxFileBytes) throw new TooLarge(`${path} is larger than ${sizeText(this.maxFileBytes)}`)
      let bytes: Uint8Array
      try {
        bytes = readAll(f, this.maxFileBytes, path)
      } catch (e) {
        throw e instanceof TooLarge ? e : new BackupFailed(`cannot read ${path} (${why(e)})`)
      }
      return { sha: this.put(bytes), mode: f.mode & MODE_BITS }
    } finally {
      closeSync(f.fd)
    }
  }

  /** sha256 del contenido actual, o null si no existe (no guarda nada). Mismos rechazos que capture(). */
  current(path: string): string | null {
    return stateOf(this.target(path))?.sha ?? null
  }

  /**
   * Deja `path` como en `state` (null: lo borra), solo si ahora está como dice `expected` (sha del contenido actual que
   * el llamador revisó, o null = no existe); si no, TargetChanged y no se toca nada. Escribe los bytes exactos del
   * almacén de forma atómica con el modo de `state` (sin setuid/setgid), o borra el archivo regular. El objeto se lee
   * y verifica antes de tocar el archivo. Si ya está como en `state`, no se reescribe.
   */
  restore(path: string, state: FileState | null, expected: string | null): void {
    if (state !== null && (!Number.isInteger(state.mode) || state.mode < 0 || state.mode > 0o7777))
      throw new BackupFailed(`invalid file mode for ${path}`)
    const bytes = state === null ? null : this.get(state.sha)
    const t = this.target(path)
    const now = stateOf(t)
    if ((now?.sha ?? null) !== expected) throw new TargetChanged(`${path} changed since it was checked; it was left as it is`)
    if (state === null || bytes === null) {
      if (now === null) return
      try {
        unlinkSync(t)
      } catch (e) {
        if (errCode(e) !== "ENOENT") throw new BackupFailed(`could not delete ${path} (${why(e)})`)
      }
      return
    }
    const mode = state.mode & MODE_BITS
    if (now !== null && now.sha === state.sha && now.mode === mode) return
    const dir = dirname(t)
    try {
      if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
    } catch (e) {
      throw new BackupFailed(`could not create the folder of ${path} (${why(e)})`)
    }
    // La carpeta ya resuelta no debe haber cambiado por un enlace (ni apuntar fuera del proyecto) entre tanto.
    let real: string
    try {
      real = realpathSync(dir)
    } catch (e) {
      throw new BackupFailed(`could not open the folder of ${path} (${why(e)})`)
    }
    if (real !== dir || (this.project !== undefined && !isInside(t, this.project))) throw new UnsafeTarget(`the folder of ${path} changed; it was left as it is`)
    try {
      writeBytesAtomic(t, bytes, mode)
    } catch (e) {
      throw new BackupFailed(`could not restore ${path} (${why(e)}); the file was not changed`)
    }
  }

  /** Recorre los objetos (solo archivos regulares con nombre de sha256 en su carpeta de prefijo). */
  private eachObject(fn: (dir: string, name: string) => void): void {
    const objs = join(this.root, "objects")
    let dirs
    try {
      dirs = readdirSync(objs, { withFileTypes: true })
    } catch {
      return
    }
    for (const d of dirs) {
      if (!d.isDirectory() || !PREFIX.test(d.name)) continue
      for (const f of readdirSync(join(objs, d.name), { withFileTypes: true }))
        if (f.isFile() && SHA.test(f.name) && f.name.startsWith(d.name)) fn(join(objs, d.name), f.name)
    }
  }

  /** Bytes que ocupan los objetos. */
  objectBytes(): number {
    let n = 0
    this.eachObject((dir, name) => {
      try {
        n += lstatSync(join(dir, name)).size
      } catch {
        // se borró entre tanto
      }
    })
    return n
  }

  /**
   * Borra los objetos que no están en `keep`; devuelve cuántos borró. Solo toca objetos (nunca otro archivo del
   * almacén), más los temporales huérfanos viejos y las carpetas de prefijo que quedan vacías.
   */
  forget(keep: Set<string>): number {
    let n = 0
    this.eachObject((dir, name) => {
      if (keep.has(name)) return
      try {
        unlinkSync(join(dir, name))
        n++
      } catch {
        // ya no existe
      }
    })
    const objs = join(this.root, "objects")
    let all: string[] = []
    try {
      all = readdirSync(objs).filter((d) => PREFIX.test(d))
    } catch {
      return n
    }
    for (const d of all) {
      const dir = join(objs, d)
      try {
        for (const f of readdirSync(dir)) {
          if (!/^\.chimp-\d+-[0-9a-f]+\.tmp$/.test(f)) continue
          const st = lstatSync(join(dir, f))
          if (st.isFile() && Date.now() - st.mtimeMs > STALE_TMP_MS) unlinkSync(join(dir, f))
        }
        if (readdirSync(dir).length === 0) rmdirSync(dir)
      } catch {
        // otra instancia la está usando
      }
    }
    return n
  }
}
