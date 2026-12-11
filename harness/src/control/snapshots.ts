// Almacén de respaldos de /undo (spec SP5 §14.1): objetos direccionados por contenido en
// <datos>/snapshots/<sha256(realpath del proyecto)>/objects/<2>/<sha256> (archivos 0600, carpetas 0700). No necesita git.
// Cada objeto se verifica al guardarlo y al leerlo: un respaldo que no coincide nunca se usa en silencio.
//
// Seguridad de los datos del usuario (lo que opencode hace mal: #38672, #10589, #15391):
// - Las rutas deben venir normalizadas (sin `.`, `..` ni `//`). capture() sigue los enlaces como lo haría una escritura;
//   current() y restore() trabajan sobre la ruta REAL registrada y nunca atraviesan un enlace: si ahora es un enlace o
//   alguna carpeta del camino cambió (el destino físico ya no es la ruta registrada), TargetChanged y no se toca nada.
//   Si el almacén conoce la raíz del proyecto, nada fuera de ella se lee, se escribe ni se borra. Un enlace colgante se
//   rechaza.
// - Solo archivos regulares: una carpeta, un FIFO o un dispositivo se rechazan sin abrirse (un FIFO bloquearía).
// - restore() exige el estado actual esperado (sha o null = no existe) y lo comprueba justo antes de escribir o borrar:
//   nunca pisa ni borra algo que cambió desde que el llamador lo revisó.
// - Escritura atómica por archivo (temporal en la misma carpeta + fsync + rename), bytes exactos y modo restaurado;
//   setuid y setgid nunca se registran ni se reponen. NUNCA se escribe en el sitio: un archivo con enlaces duros
//   (nlink > 1) puede compartir inodo con un archivo FUERA del proyecto (el turno hizo `rm a.txt && ln ~/secret a.txt`),
//   así que restore() lo rechaza con HardLinked (/undo pregunta) y solo con `breakLinks` lo restaura por rename: el
//   enlace se rompe y los otros nombres conservan su contenido (nada fuera del proyecto se escribe).
// - Varias instancias pueden compartir el almacén: forget() solo borra objetos viejos (más de una hora sin usarse) y
//   put() renueva la fecha del objeto que reutiliza.
import { createHash, randomBytes } from "node:crypto"
import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  fchmodSync,
  fstatSync,
  fsyncSync,
  futimesSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readlinkSync,
  readSync,
  realpathSync,
  renameSync,
  rmdirSync,
  unlinkSync,
  writeSync,
  type Stats,
} from "node:fs"
import { dirname, join } from "node:path"
import { isInside, targetIdentity } from "../tools/util"
import { isCleanAbsolutePath } from "./types"

export const sha256Hex = (b: Uint8Array | string): string => createHash("sha256").update(b).digest("hex")

/** El archivo pasa de `maxFileBytes`: no se respalda (el llamador decide si sigue sin respaldo). */
export class TooLarge extends Error {}
/** No se pudo guardar, leer o verificar un respaldo. */
export class BackupFailed extends Error {}
/** La ruta no es absoluta y normalizada, no es un archivo regular, es un enlace colgante o queda fuera del proyecto. */
export class UnsafeTarget extends BackupFailed {}
/** La ruta queda fuera del proyecto: el almacén no la respalda (no es una falla del disco). */
export class OutsideProject extends UnsafeTarget {}
/**
 * El archivo no está como el llamador esperaba (otro contenido, ahora es un enlace simbólico o una carpeta de su
 * camino cambió): restore() no lo toca y /undo pregunta.
 */
export class TargetChanged extends BackupFailed {}
/**
 * El archivo tiene otros enlaces duros (nlink > 1): restaurarlo rompería el enlace (los otros nombres, quizá fuera del
 * proyecto, se quedan con el contenido del turno). No se toca; /undo pregunta y, si el usuario acepta, llama a
 * restore() con `breakLinks: true`.
 */
export class HardLinked extends TargetChanged {}

export interface FileState {
  sha: string
  /** Permisos (st_mode & 0o1777: sin setuid ni setgid). */
  mode: number
}

const SHA = /^[0-9a-f]{64}$/
const PREFIX = /^[0-9a-f]{2}$/
const TMP = /^\.chimp-\d+-[0-9a-f]+\.tmp$/
/** Bits de modo que se conservan: permisos y sticky; nunca setuid/setgid. */
const MODE_BITS = 0o1777
const NOFOLLOW = constants.O_NOFOLLOW ?? 0
const NONBLOCK = constants.O_NONBLOCK ?? 0
const CHUNK = 1 << 20
/** Un temporal huérfano (proceso muerto) en la carpeta de objetos se borra en forget() pasada esta edad. */
const STALE_TMP_MS = 60 * 60 * 1000
/** forget() no borra un objeto usado (escrito o reutilizado por put) hace menos de esto: otra instancia puede necesitarlo. */
export const FORGET_GRACE_MS = 60 * 60 * 1000
/** get() lee a lo más maxFileBytes más este margen (un objeto más grande no lo produjo capture). */
const GET_MARGIN = 64 * 1024
/** Reintentos de put() si forget() de otra instancia quitó la carpeta de prefijo o el objeto a medio guardar. */
const PUT_RETRIES = 3

const errCode = (e: unknown): string => (e as NodeJS.ErrnoException | undefined)?.code ?? ""
const why = (e: unknown): string => errCode(e) || (e instanceof Error ? e.message : String(e))
export const sizeText = (n: number): string => (n >= 1048576 ? `${Math.round((n / 1048576) * 10) / 10} MB` : `${n} bytes`)
const tmpName = (): string => `.chimp-${process.pid}-${randomBytes(6).toString("hex")}.tmp`

function lstatOrNull(p: string): Stats | null {
  try {
    return lstatSync(p)
  } catch (e) {
    if (errCode(e) === "ENOENT" || errCode(e) === "ENOTDIR") return null
    throw e
  }
}

/**
 * Crea la carpeta (0700) o le cierra los permisos si ya existía más abierta. Falla si existe y no es carpeta, o si es un
 * enlace simbólico (lstat): nunca se le cambian los permisos al destino de un enlace ni se guarda nada a través de él.
 */
export function ensurePrivateDir(dir: string): void {
  let st = lstatOrNull(dir)
  if (!st) {
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 })
    } catch (e) {
      // otra instancia la creó en ese momento (el mkdir recursivo de Bun dice EEXIST en esa carrera): se revisa abajo
      if (errCode(e) !== "EEXIST") throw e
    }
    st = lstatSync(dir)
  }
  if (st.isSymbolicLink()) throw new Error(`${dir} is a symbolic link`)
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

/** writeSync en bucle hasta escribir `len` bytes de bytes[off..] en la posición `pos` (null: la actual). */
function writeAll(fd: number, bytes: Uint8Array, off: number, len: number, pos: number | null): void {
  while (len > 0) {
    const n = writeSync(fd, bytes, off, len, pos)
    if (n <= 0) throw Object.assign(new Error("short write"), { code: "EIO" })
    off += n
    len -= n
    if (pos !== null) pos += n
  }
}

/** La ruta real de un descriptor abierto (Linux: /proc/self/fd), o null si no se puede saber. */
function fdPath(fd: number): string | null {
  try {
    const p = readlinkSync(`/proc/self/fd/${fd}`)
    return p.startsWith("/") ? p : null
  } catch {
    return null
  }
}

/**
 * Escribe bytes exactos (sin conversión de fin de línea): temporal nuevo (O_EXCL, 0600) en la misma carpeta, escritura
 * completa, permisos `mode` (sin setuid/setgid), fsync y rename. Si algo falla, el temporal se borra y `path` queda como
 * estaba. El nombre del temporal es corto (cabe en NAME_MAX aunque el destino tenga un nombre largo). Con `realDir` (la
 * carpeta de `path` ya es su realpath), además se comprueba que el temporal se creó de verdad en ella (error con
 * código ECHANGED si no; nada queda escrito fuera).
 */
export function writeBytesAtomic(path: string, bytes: Uint8Array, mode: number, o: { realDir?: boolean } = {}): void {
  const dir = dirname(path)
  const tmp = join(dir, tmpName())
  const fd = openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | NOFOLLOW, 0o600)
  if (o.realDir) {
    // La carpeta ya se comprobó (realpath, sin enlaces), pero alguien pudo cambiar una carpeta del camino por un enlace
    // justo al crear el temporal (Node no tiene openat). Se mira dónde quedó de verdad (Linux: /proc/self/fd) y, si no
    // es aquí, se borra ese temporal vacío (es el nuestro: mismo inodo) sin escribir nada en él.
    const at = fdPath(fd)
    if (at !== null && at !== tmp) {
      try {
        const st = fstatSync(fd)
        const l = lstatSync(at)
        if (l.isFile() && l.ino === st.ino && l.dev === st.dev) unlinkSync(at)
      } catch {
        // ya no está
      }
      closeSync(fd)
      throw Object.assign(new Error("a folder of the path changed while the file was being written"), { code: "ECHANGED" })
    }
  }
  try {
    try {
      writeAll(fd, bytes, 0, bytes.length, null)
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
  st: Stats
}

/** Entre el lstat y el open, el nombre pasó a ser otro archivo regular (p. ej. un rename atómico encima). */
class Replaced extends TargetChanged {}

/**
 * Abre `path` para leer si es un archivo regular, sin seguir un enlace en el último componente (la ruta ya viene
 * resuelta) y sin bloquearse si alguien lo cambió por un FIFO. null si no existe. Lo que no es regular se rechaza
 * antes de abrirlo (abrir un dispositivo puede tener efectos); un enlace en su lugar es TargetChanged.
 */
function openRegular(path: string): OpenFile | null {
  let lst
  try {
    lst = lstatOrNull(path)
  } catch (e) {
    throw new BackupFailed(`cannot read ${path} (${why(e)})`)
  }
  if (!lst) return null
  if (lst.isSymbolicLink()) throw new TargetChanged(`${path} changed into a symbolic link`)
  if (!lst.isFile()) throw new UnsafeTarget(`${path} is not a regular file`)
  let fd: number
  try {
    fd = openSync(path, constants.O_RDONLY | NOFOLLOW | NONBLOCK)
  } catch (e) {
    if (errCode(e) === "ELOOP") throw new TargetChanged(`${path} changed into a symbolic link`)
    if (errCode(e) === "ENOENT") return null
    throw new BackupFailed(`cannot read ${path} (${why(e)})`)
  }
  const st = fstatSync(fd)
  if (!st.isFile() || st.ino !== lst.ino || st.dev !== lst.dev) {
    closeSync(fd)
    const msg = `${path} changed while it was being read`
    throw st.isFile() ? new Replaced(msg) : new TargetChanged(msg)
  }
  return { fd, st }
}

/** Veces que openObject vuelve a abrir un objeto que otra instancia cambió por su copia entre el lstat y el open. */
const OPEN_RETRIES = 3

/**
 * openRegular para un objeto del almacén. Los objetos tienen nombre por contenido y se escriben con rename atómico: si
 * otra instancia vuelve a guardar el mismo objeto entre el lstat y el open, lo que hay ahora es una copia idéntica, no
 * un daño; se vuelve a abrir (antes, put() lo daba por "damaged right after saving it" y get() por ilegible).
 */
function openObject(path: string): OpenFile | null {
  for (let i = 0; ; i++) {
    try {
      return openRegular(path)
    } catch (e) {
      if (!(e instanceof Replaced) || i >= OPEN_RETRIES) throw e
    }
  }
}

/** Lee todo el archivo abierto; TooLarge si pasa de `limit` (también si creció mientras se leía). */
function readAll(f: OpenFile, limit: number, path: string): Uint8Array {
  if (f.st.size > limit) throw new TooLarge(`${path} is larger than ${sizeText(limit)}`)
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

/** Lo que se observó de un archivo: su estado y su identidad (para comprobar que sigue siendo él al escribir o borrar). */
interface Observed extends FileState {
  dev: number
  ino: number
  nlink: number
}

/** Estado e identidad del archivo regular en `path` ya resuelto, o null si no existe. */
function stateOf(path: string): Observed | null {
  const f = openRegular(path)
  if (!f) return null
  try {
    return { sha: hashOpen(f), mode: f.st.mode & MODE_BITS, dev: f.st.dev, ino: f.st.ino, nlink: f.st.nlink }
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
   * componente). UnsafeTarget si la ruta no es absoluta y normalizada (sin `.`, `..`, `//` ni `/` final), es un enlace
   * colgante o queda fuera del proyecto.
   */
  private target(path: string): string {
    if (!isCleanAbsolutePath(path)) throw new UnsafeTarget(`${JSON.stringify(String(path).slice(0, 200))} is not a clean absolute path`)
    let t: string
    let inside: boolean
    try {
      t = targetIdentity(path)
      inside = this.project === undefined || isInside(t, this.project)
    } catch (e) {
      // Una carpeta del camino cambió mientras se resolvía (existía y ya no).
      throw new TargetChanged(`${path} changed while it was being checked (${why(e)}); it was left as it is`)
    }
    // targetIdentity describe un enlace colgante con un texto que no es una ruta absoluta.
    if (!t.startsWith("/")) throw new UnsafeTarget(`${path} is a symbolic link to a missing file`)
    if (!inside) throw new OutsideProject(`${path} is outside the project`)
    return t
  }

  /**
   * La ruta registrada tal cual, sin atravesar nada: además de lo que exige target(), el último componente no puede ser
   * un enlace y el destino físico debe ser la ruta misma (ninguna carpeta del camino se cambió por un enlace). Si no,
   * TargetChanged: no es el archivo que se registró.
   */
  private exact(path: string): string {
    const t = this.target(path)
    let lst: Stats | null
    try {
      lst = lstatOrNull(path)
    } catch (e) {
      throw new BackupFailed(`cannot read ${path} (${why(e)})`)
    }
    if (lst?.isSymbolicLink()) throw new TargetChanged(`${path} is now a symbolic link; it was left as it is`)
    if (t !== path) throw new TargetChanged(`a folder in the path of ${path} changed (it now leads to ${t}); it was left as it is`)
    return path
  }

  has(sha: string): boolean {
    if (!SHA.test(sha)) return false
    try {
      return lstatSync(this.objPath(sha)).isFile()
    } catch {
      return false
    }
  }

  /**
   * ¿El objeto en `p` es un archivo regular con el contenido `sha` (a lo más `limit` bytes)? "missing" si no existe,
   * "bad" si no es regular o no coincide. Con `touch`, un objeto bueno queda con fecha de ahora (forget lo respeta) y se
   * comprueba que el nombre siga apuntando a ese mismo objeto (forget de otra instancia pudo apartarlo).
   */
  private checkObject(p: string, sha: string, limit: number, touch: boolean): "ok" | "missing" | "bad" {
    let f: OpenFile | null
    try {
      f = openObject(p)
    } catch {
      return "bad"
    }
    if (!f) return "missing"
    try {
      let b: Uint8Array
      try {
        b = readAll(f, limit, p)
      } catch (e) {
        if (e instanceof TooLarge) return "bad"
        throw e
      }
      if (sha256Hex(b) !== sha) return "bad"
      if (touch) {
        const now = new Date()
        futimesSync(f.fd, now, now)
        const again = lstatOrNull(p)
        if (!again || again.ino !== f.st.ino || again.dev !== f.st.dev) return "missing"
      }
      return "ok"
    } finally {
      closeSync(f.fd)
    }
  }

  /**
   * Guarda los bytes y verifica el objeto (existe y su hash coincide). Devuelve el sha256. Si el objeto ya estaba, se
   * verifica y se renueva su fecha; si estaba dañado (o no es un archivo regular) se reescribe de forma atómica y se
   * vuelve a verificar. BackupFailed si no se pudo.
   */
  put(bytes: Uint8Array): string {
    const sha = sha256Hex(bytes)
    const p = this.objPath(sha)
    const fail = (e: unknown) => new BackupFailed(`could not save the backup ${sha.slice(0, 12)} (${why(e)})`)
    for (let attempt = 0; ; attempt++) {
      try {
        ensurePrivateDir(this.root)
        ensurePrivateDir(join(this.root, "objects"))
        ensurePrivateDir(dirname(p))
        if (this.checkObject(p, sha, bytes.length, true) === "ok") return sha
        writeBytesAtomic(p, bytes, 0o600)
        const v = this.checkObject(p, sha, bytes.length, true)
        if (v === "ok") return sha
        if (v === "bad") throw new BackupFailed(`backup ${sha.slice(0, 12)} is damaged right after saving it`)
      } catch (e) {
        if (e instanceof BackupFailed) throw e
        // ENOENT: otra instancia quitó la carpeta de prefijo vacía entre mkdir y la escritura.
        if (errCode(e) !== "ENOENT" || attempt >= PUT_RETRIES) throw fail(e)
        continue
      }
      // El objeto desapareció justo después de guardarlo (forget de otra instancia): se vuelve a guardar.
      if (attempt >= PUT_RETRIES) throw fail(new Error("it disappeared while it was being saved"))
    }
  }

  /** Los bytes de un objeto, verificados (a lo más maxFileBytes más un margen). BackupFailed si no está o no coincide. */
  get(sha: string): Uint8Array {
    if (!SHA.test(sha)) throw new BackupFailed(`invalid backup id ${JSON.stringify(String(sha).slice(0, 80))}`)
    const p = this.objPath(sha)
    let f: OpenFile | null
    try {
      f = openObject(p)
    } catch (e) {
      throw new BackupFailed(`backup ${sha.slice(0, 12)} cannot be read (${e instanceof Error ? e.message : String(e)})`)
    }
    if (!f) throw new BackupFailed(`backup ${sha.slice(0, 12)} is no longer available`)
    let b: Uint8Array
    try {
      b = readAll(f, this.maxFileBytes + GET_MARGIN, p)
    } catch (e) {
      throw new BackupFailed(`backup ${sha.slice(0, 12)} cannot be read (${e instanceof TooLarge ? "larger than the backup size limit" : why(e)})`)
    } finally {
      closeSync(f.fd)
    }
    if (sha256Hex(b) !== sha) throw new BackupFailed(`backup ${sha.slice(0, 12)} is damaged (its content does not match)`)
    return b
  }

  /**
   * Estado actual de un archivo (sigue enlaces: se respalda lo que una herramienta escribiría), o null si no existe.
   * Con `store` (por omisión) el contenido queda en el almacén. TooLarge si pasa de maxFileBytes y se pidió guardar;
   * UnsafeTarget si la ruta no es absoluta y normalizada, no es un archivo regular, es un enlace colgante o queda fuera
   * del proyecto; BackupFailed si no se puede leer o guardar.
   */
  capture(path: string, o: { store?: boolean } = {}): FileState | null {
    const t = this.target(path)
    if (o.store === false) {
      const s = stateOf(t)
      return s && { sha: s.sha, mode: s.mode }
    }
    const f = openRegular(t)
    if (!f) return null
    try {
      if (f.st.size > this.maxFileBytes) throw new TooLarge(`${path} is larger than ${sizeText(this.maxFileBytes)}`)
      let bytes: Uint8Array
      try {
        bytes = readAll(f, this.maxFileBytes, path)
      } catch (e) {
        throw e instanceof TooLarge ? e : new BackupFailed(`cannot read ${path} (${why(e)})`)
      }
      return { sha: this.put(bytes), mode: f.st.mode & MODE_BITS }
    } finally {
      closeSync(f.fd)
    }
  }

  /**
   * Estado de la ruta registrada ya comprobada por exact() (limpia, dentro del proyecto, sin enlaces). Si ahí hay ahora
   * algo que no es un archivo regular (carpeta, FIFO, dispositivo), eso es un cambio del archivo registrado:
   * TargetChanged, no UnsafeTarget (que queda para rutas inválidas o fuera del proyecto).
   */
  private observe(t: string, path: string): Observed | null {
    try {
      return stateOf(t)
    } catch (e) {
      if (e instanceof UnsafeTarget) throw new TargetChanged(`${path} is no longer a regular file; it was left as it is`)
      throw e
    }
  }

  /**
   * sha256 del contenido actual de la ruta registrada (real), o null si no existe (no guarda nada). No sigue enlaces:
   * si ahora es un enlace, una carpeta, un FIFO o un dispositivo, o una carpeta de su camino cambió, TargetChanged
   * (distinto de "no existe"). UnsafeTarget si la ruta no es absoluta y normalizada o queda fuera del proyecto.
   */
  current(path: string): string | null {
    const t = this.exact(path)
    return this.observe(t, path)?.sha ?? null
  }

  /**
   * Deja `path` (la ruta real registrada) como en `state` (null: lo borra), solo si ahora está como dice `expected`
   * (sha del contenido actual que el llamador revisó, o null = no existe); si no, TargetChanged y no se toca nada.
   * Nunca atraviesa un enlace: si `path` es ahora un enlace o una carpeta de su camino cambió, TargetChanged (no se
   * borra ni se escribe el destino del enlace); lo mismo si ahí hay ahora una carpeta, un FIFO o un dispositivo.
   * Escribe los bytes exactos del almacén con el modo de `state` (sin setuid/setgid), siempre de forma atómica
   * (temporal + rename), nunca en el sitio; o borra el archivo regular (borrar un nombre nunca cambia los otros). El
   * objeto se lee y verifica antes de tocar el archivo. Si ya está como en `state`, no se reescribe.
   *
   * Enlaces duros: si el archivo tiene otros nombres (nlink > 1), escribir en el sitio podría cambiar un archivo fuera
   * del proyecto, y el rename rompe el enlace. Por eso, sin `breakLinks`, HardLinked (subclase de TargetChanged) y no se
   * toca nada; con `breakLinks: true` se restaura por rename: este nombre queda restaurado y los demás conservan el
   * contenido que tienen (el inodo compartido nunca se escribe).
   */
  restore(path: string, state: FileState | null, expected: string | null, o: { breakLinks?: boolean } = {}): void {
    if (state !== null && (!Number.isInteger(state.mode) || state.mode < 0 || state.mode > 0o7777))
      throw new BackupFailed(`invalid file mode for ${path}`)
    const bytes = state === null ? null : this.get(state.sha)
    const t = this.exact(path)
    const now = this.observe(t, path)
    if ((now?.sha ?? null) !== expected) throw new TargetChanged(`${path} changed since it was checked; it was left as it is`)
    const dir = dirname(t)
    /** Justo antes de tocar: la carpeta sigue siendo la misma (sin enlaces) y dentro del proyecto. */
    const sameFolder = () => {
      let real: string
      let inside: boolean
      try {
        real = realpathSync(dir)
        inside = this.project === undefined || isInside(t, this.project)
      } catch (e) {
        throw new TargetChanged(`the folder of ${path} changed (${why(e)}); it was left as it is`)
      }
      if (real !== dir) throw new TargetChanged(`the folder of ${path} changed; it was left as it is`)
      if (!inside) throw new OutsideProject(`${path} is outside the project`)
    }
    /** Justo antes de tocar: en `path` sigue el mismo archivo que se revisó (no un enlace ni otro archivo). */
    const sameFile = (seen: Observed) => {
      let lst: Stats | null
      try {
        lst = lstatOrNull(t)
      } catch (e) {
        throw new BackupFailed(`cannot read ${path} (${why(e)})`)
      }
      if (!lst || !lst.isFile() || lst.dev !== seen.dev || lst.ino !== seen.ino) throw new TargetChanged(`${path} changed since it was checked; it was left as it is`)
    }
    if (state === null || bytes === null) {
      if (now === null) return
      sameFolder()
      sameFile(now)
      try {
        unlinkSync(t)
      } catch (e) {
        if (errCode(e) !== "ENOENT") throw new BackupFailed(`could not delete ${path} (${why(e)})`)
      }
      return
    }
    const mode = state.mode & MODE_BITS
    if (now !== null && now.sha === state.sha && now.mode === mode) return
    if (now !== null && now.nlink > 1 && o.breakLinks !== true)
      throw new HardLinked(`${path} has other hard links; restoring it would break the link (the other names keep their current content); it was left as it is`)
    try {
      if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
    } catch (e) {
      throw new BackupFailed(`could not create the folder of ${path} (${why(e)})`)
    }
    sameFolder()
    if (now !== null) sameFile(now)
    try {
      writeBytesAtomic(t, bytes, mode, { realDir: true })
    } catch (e) {
      if (errCode(e) === "ECHANGED") throw new TargetChanged(`the folder of ${path} changed while it was being restored; it was left as it is`)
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
      let files
      try {
        files = readdirSync(join(objs, d.name), { withFileTypes: true })
      } catch {
        continue // otra instancia la quitó entre tanto
      }
      for (const f of files) if (f.isFile() && SHA.test(f.name) && f.name.startsWith(d.name)) fn(join(objs, d.name), f.name)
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

  /** Tamaño en bytes de cada objeto (sha256 → bytes), para la limpieza por tamaño. */
  objectSizes(): Map<string, number> {
    const out = new Map<string, number>()
    this.eachObject((dir, name) => {
      try {
        out.set(name, lstatSync(join(dir, name)).size)
      } catch {
        // se borró entre tanto
      }
    })
    return out
  }

  /**
   * Borra los objetos que no están en `keep` y que nadie usó en `graceMs` (por omisión una hora: otra instancia de chimp
   * puede estar guardando o restaurando el mismo objeto); devuelve cuántos borró. Solo toca objetos (nunca otro archivo
   * del almacén), más los temporales huérfanos viejos y las carpetas de prefijo que quedan vacías.
   *
   * Sin carrera con put(): el objeto se aparta primero con un rename (atómico) y su fecha se revisa DESPUÉS; si put()
   * lo renovó entre tanto, vuelve a su nombre. put() renueva la fecha antes de comprobar que el nombre sigue ahí, así
   * que o forget ve la fecha nueva, o put ve que el objeto se fue y lo vuelve a guardar.
   */
  forget(keep: Set<string>, o: { graceMs?: number } = {}): number {
    const grace = o.graceMs ?? FORGET_GRACE_MS
    const old = (st: Stats) => Date.now() - st.mtimeMs >= grace
    let n = 0
    this.eachObject((dir, name) => {
      if (keep.has(name)) return
      const p = join(dir, name)
      try {
        if (!old(lstatSync(p))) return
        const aside = join(dir, tmpName())
        renameSync(p, aside)
        const st = lstatSync(aside)
        if (!st.isFile() || !old(st)) {
          try {
            linkSync(aside, p)
          } catch {
            // ya hay uno nuevo con ese nombre (mismo contenido)
          }
          unlinkSync(aside)
          return
        }
        unlinkSync(aside)
        n++
      } catch {
        // ya no existe, o otra instancia lo está moviendo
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
          if (!TMP.test(f)) continue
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
