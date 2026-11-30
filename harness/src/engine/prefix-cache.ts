// Caché de prefijo persistente (spec del prefill §11). El preámbulo del agente (mensaje de sistema con las
// herramientas, en la forma para el motor) se guarda con SAVE la primera vez y después se carga con LOAD: el
// arranque no vuelve a leer ~1,400 tokens. La clave cubre el binario del motor, el modelo (identidad y kvfmt de
// INFO) y el texto exacto; además, LOAD se acepta solo si su cuenta y su hash coinciden con los ids que da MTOKENIZE.
//
// Nada de aquí debe impedir el arranque: los errores del motor (EngineError) y del disco se registran y la caché
// del motor queda vacía (RESET), así el agente lee el preámbulo con MFEED como siempre. Solo una caída del motor
// (EngineCrashed) se propaga.
//
// Privacidad: la carpeta es 0700 (se corrige si estaba más abierta) y debe ser del usuario; los archivos los crea el
// motor con modo 0600 (temporal + rename). Un archivo `.kvc` cuyo encabezado dice otro modelo u otro kvfmt no se
// manda a LOAD (el motor también lo rechazaría con ERR MODEL).
import { createHash } from "node:crypto"
import { chmodSync, closeSync, constants, existsSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, rmSync, statSync, unlinkSync, utimesSync } from "node:fs"
import { isAbsolute, join } from "node:path"
import { splitForFeed, type PrefixLoadHooks, type PrefixStore } from "../agent/agent"
import { EngineCrashed, EngineError, type EngineClient } from "./client"
import { idsHash } from "./fnv"

export const PREFIX_VERSION = "chimp-prefix-v1"
/** Prefijos más largos no se cachean (su MTOKENIZE de comprobación iría en demasiados pedazos). */
export const PREFIX_MAX_BYTES = 256 * 1024
/** Pedazos de MTOKENIZE para los ids esperados: cortes de splitForFeed, así los ids son los de una sola vez. */
const ID_PIECE_BYTES = 8192
/** Temporales de SAVE (`<clave>.kvc.tmp<pid>`) de más de esto se borran al desalojar. */
const TMP_MAX_AGE_MS = 3600_000
/** Encabezado del `.kvc` del motor real (spec del prefill §10.3): magic, versión, identidad del modelo, kvfmt. */
const KVC_MAGIC = "CKVC"
const KVC_HEADER_BYTES = 28

export interface PrefixCacheOptions {
  /** Carpeta de las entradas (absoluta; si no, la caché queda apagada). */
  dir: string
  /** Tope de la carpeta en bytes. */
  maxBytes: number
  /** SHA-256 del binario del motor (o un nombre fijo para el motor falso). Una función se llama una vez por motor
   * lanzado (ver engineHasher): un motor recompilado tras una caída da otra clave. */
  engineId: string | (() => string)
  /** Registro de depuración (fallas de SAVE/LOAD); por omisión no se registra nada. */
  log?: (line: string) => void
  now?: () => number
}

interface EngineId {
  model: string
  kvfmt: string
  /** Hash del binario de ESTE motor; sin él se usa el de las opciones. */
  engine?: string
}

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e))

/** El encabezado de un `.kvc` binario dice otro modelo u otro kvfmt. false si no se puede leer o no es un `.kvc`
 * binario (el archivo del motor falso es JSON): en esos casos decide el motor. */
function headerMismatch(path: string, id: EngineId): boolean {
  let fd: number
  try {
    // un FIFO con el nombre de una entrada bloquearía el open: solo archivos regulares, y sin esperar
    const st = lstatSync(path)
    if (!st.isFile()) return false
    fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK)
  } catch {
    return false
  }
  try {
    const h = Buffer.alloc(KVC_HEADER_BYTES)
    if (readSync(fd, h, 0, KVC_HEADER_BYTES, 0) < KVC_HEADER_BYTES) return false
    if (h.toString("latin1", 0, 4) !== KVC_MAGIC || h.readUInt32LE(4) !== 1) return false
    return h.readBigUInt64LE(8) !== BigInt(id.model) || h.readUInt32LE(24) !== Number(id.kvfmt)
  } catch {
    return false
  } finally {
    closeSync(fd)
  }
}

/** La carpeta no sirve para la caché (no es absoluta, no es carpeta o es de otro usuario); null si está bien o no existe
 * todavía (se crea al guardar). Para `chimp --doctor`. */
export function dirProblem(dir: string): string | null {
  if (!isAbsolute(dir)) return `${dir} is not an absolute path`
  try {
    const st = statSync(dir)
    if (!st.isDirectory()) return `${dir} is not a directory`
    const uid = process.getuid?.()
    if (uid !== undefined && st.uid !== uid) return `${dir} belongs to another user (uid ${st.uid})`
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") return `${dir}: ${errText(e)}`
  }
  return null
}

/** El hash del binario del motor, recalculado si su tamaño o fecha cambian (se recompiló). Lanza si no se puede leer. */
export function engineHasher(path: string): () => string {
  let last: { size: number; mtime: number; hash: string } | null = null
  return () => {
    const st = statSync(path)
    if (!last || last.size !== st.size || last.mtime !== st.mtimeMs) last = { size: st.size, mtime: st.mtimeMs, hash: sha256File(path) }
    return last.hash
  }
}

export class PrefixCache implements PrefixStore {
  private ids = new WeakMap<EngineClient, EngineId | null>()
  private reason: string | null = null
  constructor(private o: PrefixCacheOptions) {}

  private now(): number {
    return this.o.now ? this.o.now() : Date.now()
  }
  /** Por qué la caché no sirve ahora (la última falla de carpeta, INFO, hash del motor o SAVE); null si va bien. */
  problem(): string | null {
    return this.reason
  }
  private fail(reason: string) {
    this.reason = reason
    this.log(`prefix cache: ${reason}`)
  }
  private log(line: string) {
    try {
      this.o.log?.(line)
    } catch {
      // un registro roto no detiene nada
    }
  }

  key(id: EngineId, text: string): string {
    return createHash("sha256").update(`${PREFIX_VERSION}\0${id.engine ?? this.engineHash()}\0${id.model}\0${id.kvfmt}\0`).update(text, "utf8").digest("hex")
  }

  private engineHash(): string {
    const e = this.o.engineId
    return typeof e === "function" ? e() : e
  }

  pathFor(key: string): string {
    return join(this.o.dir, `${key}.kvc`)
  }

  private usable(text: string): boolean {
    return isAbsolute(this.o.dir) && Buffer.byteLength(text, "utf8") <= PREFIX_MAX_BYTES
  }

  /**
   * La carpeta de la caché, privada: 0700 y del usuario. Con `create` se crea (también las de arriba, 0700). Si
   * estaba más abierta se cierra; si no es una carpeta, es de otro usuario o no se puede corregir: false (caché
   * apagada para esta operación).
   */
  private secureDir(create: boolean): boolean {
    const dir = this.o.dir
    try {
      if (create) {
        try {
          mkdirSync(dir, { recursive: true, mode: 0o700 })
        } catch (e) {
          // EEXIST: ya hay algo con ese nombre; el stat de abajo dice si es una carpeta
          if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e
        }
      }
      const st = statSync(dir)
      if (!st.isDirectory()) {
        this.fail(`${dir} is not a directory`)
        return false
      }
      const uid = process.getuid?.()
      if (uid !== undefined && st.uid !== uid) {
        this.fail(`${dir} belongs to another user (uid ${st.uid})`)
        return false
      }
      if ((st.mode & 0o077) !== 0) chmodSync(dir, 0o700)
      return true
    } catch (e) {
      if (create || existsSync(dir)) this.fail(`${dir}: ${errText(e)}`)
      return false
    }
  }

  /** model y kvfmt de INFO (una vez por motor); null si el motor no los da (uno viejo) o INFO falla: caché apagada. */
  private async engineId(engine: EngineClient): Promise<EngineId | null> {
    if (this.ids.has(engine)) return this.ids.get(engine)!
    let f: Record<string, string>
    try {
      f = await engine.info()
    } catch (e) {
      if (!(e instanceof EngineError)) throw e
      this.fail(`INFO: ${e.message}`)
      return null
    }
    let v: EngineId | null = null
    if (f.model !== undefined && /^[0-9]+$/.test(f.model) && f.kvfmt !== undefined && /^[0-9]+$/.test(f.kvfmt)) {
      try {
        // el hash del binario que se lanzó ahora (no el de cuando arrancó chimp)
        v = { model: f.model, kvfmt: f.kvfmt, engine: this.engineHash() }
      } catch (e) {
        this.fail(`cannot hash the engine binary: ${errText(e)}`)
      }
    } else this.fail("the engine does not report model/kvfmt in INFO (an old engine?)")
    this.ids.set(engine, v)
    return v
  }

  private async expectedIds(engine: EngineClient, text: string): Promise<number[]> {
    const out: number[] = []
    for (const p of splitForFeed(text, ID_PIECE_BYTES)) out.push(...(await engine.mtokenize(p)))
    return out
  }

  /** Borra una entrada que no sirve (si SAVE luego falla, no queda un archivo malo). */
  private drop(path: string) {
    try {
      unlinkSync(path)
    } catch {
      // un directorio o un archivo que ya no está
    }
  }

  /**
   * Con la caché del motor vacía: LOAD del prefijo si está guardado y coincide. null si no (la caché del motor queda
   * vacía: tras cualquier falla del LOAD se hace RESET, que además deja `pos` del cliente al día aunque el motor
   * se haya vaciado a medias con ERR IO). Los errores del motor (EngineError) y del disco no se propagan; una caída
   * (EngineCrashed) sí.
   */
  async load(engine: EngineClient, text: string, hooks: PrefixLoadHooks = {}): Promise<{ tokens: number; ms: number; loadMs: number } | null> {
    if (engine.pos !== 0 || !this.usable(text)) return null
    const id = await this.engineId(engine)
    if (!id) return null
    const path = this.pathFor(this.key(id, text))
    if (!existsSync(path) || !this.secureDir(false)) return null
    const reject = (reason: string) => {
      this.log(`prefix cache: ${path}: ${reason}`)
      try {
        hooks.rejected?.(reason)
      } catch {
        // el aviso de la UI no importa aquí
      }
    }
    try {
      const st = lstatSync(path)
      if (!st.isFile()) {
        // un FIFO, un enlace o una carpeta: LOAD (o el open del encabezado) podría quedarse esperando
        reject("it is not a regular file")
        if (!st.isDirectory()) this.drop(path)
        return null
      }
    } catch {
      return null
    }
    if (headerMismatch(path, id)) {
      reject("the file is for another model or kvfmt")
      this.drop(path)
      return null
    }
    const t0 = performance.now()
    let ids: number[]
    try {
      ids = await this.expectedIds(engine, text)
    } catch (e) {
      if (e instanceof EngineError) {
        this.log(`prefix cache: MTOKENIZE: ${e.message}`)
        return null
      }
      throw e
    }
    const want = idsHash(ids)
    try {
      hooks.loading?.(ids.length)
    } catch {
      // el aviso de la UI no importa aquí
    }
    let keep = false
    try {
      const t1 = performance.now()
      const r = await engine.load(path)
      const loadMs = performance.now() - t1
      if (r.count === ids.length && BigInt(r.hash) === want) {
        try {
          const t = new Date(this.now())
          utimesSync(path, t, t)
        } catch {
          // solo se pierde el orden del desalojo
        }
        return { tokens: r.count, ms: performance.now() - t0, loadMs }
      }
      reject(`it holds ${r.count} tokens with hash ${r.hash}; the system prompt is ${ids.length} tokens with hash ${want}`)
    } catch (e) {
      if (e instanceof EngineCrashed || !(e instanceof EngineError)) throw e
      // ERR IO (EISDIR, EACCES…) o ERR CTX: el archivo puede servir otra vez; el resto (FORMAT, MODEL) no
      keep = e.code === "IO" || e.code === "CTX"
      reject(`LOAD: ${e.message}`)
    }
    await engine.reset()
    if (!keep) this.drop(path)
    return null
  }

  /** Tras alimentar el prefijo desde la posición 0: SAVE de toda la caché. false si no se guardó (nunca lanza por un
   * error del motor ni del disco). */
  async save(engine: EngineClient, text: string): Promise<boolean> {
    if (engine.pos <= 0 || !this.usable(text)) return false
    const id = await this.engineId(engine)
    if (!id) return false
    if (!this.secureDir(true)) return false
    const path = this.pathFor(this.key(id, text))
    try {
      await engine.save(engine.pos, path)
    } catch (e) {
      if (!(e instanceof EngineError)) throw e
      this.fail(`SAVE ${path}: ${e.message}`)
      return false
    }
    // una entrada más grande que el tope se desalojaría de inmediato (y con ella todo lo demás): no se queda
    try {
      const size = statSync(path).size
      if (size > this.o.maxBytes) {
        this.drop(path)
        this.fail(`the entry is ${size} bytes, over the ${this.o.maxBytes} byte limit (prefixCacheMaxMB)`)
        return false
      }
    } catch {
      return false
    }
    this.reason = null
    this.evict()
    return true
  }

  evict(): void {
    try {
      evictDir(this.o.dir, this.o.maxBytes, this.now())
    } catch (e) {
      this.log(`prefix cache: evict: ${errText(e)}`)
    }
  }
}

/** Borra las entradas `.kvc` más viejas (por mtime) hasta quedar en `maxBytes`, y los temporales de SAVE de más de una
 * hora. Devuelve las rutas borradas. */
export function evictDir(dir: string, maxBytes: number, nowMs: number): string[] {
  const gone: string[] = []
  const entries: { path: string; size: number; mtime: number }[] = []
  for (const name of readdirSync(dir)) {
    const path = join(dir, name)
    let st
    try {
      st = statSync(path)
    } catch {
      continue
    }
    if (!st.isFile()) continue
    if (name.endsWith(".kvc")) entries.push({ path, size: st.size, mtime: st.mtimeMs })
    else if (/\.kvc\.tmp\d+$/.test(name) && nowMs - st.mtimeMs > TMP_MAX_AGE_MS) {
      rmSync(path, { force: true })
      gone.push(path)
    }
  }
  entries.sort((a, b) => a.mtime - b.mtime)
  let total = entries.reduce((s, e) => s + e.size, 0)
  for (const e of entries) {
    if (total <= maxBytes) break
    rmSync(e.path, { force: true })
    gone.push(e.path)
    total -= e.size
  }
  return gone
}

/** Entradas `.kvc` y sus bytes (0 si la carpeta no existe o no se puede leer). */
export function cacheStats(dir: string): { entries: number; bytes: number } {
  let names: string[]
  try {
    names = readdirSync(dir)
  } catch {
    return { entries: 0, bytes: 0 }
  }
  let entries = 0
  let bytes = 0
  for (const name of names) {
    if (!name.endsWith(".kvc")) continue
    try {
      const st = statSync(join(dir, name))
      if (st.isFile()) {
        entries++
        bytes += st.size
      }
    } catch {
      // borrado mientras tanto
    }
  }
  return { entries, bytes }
}

/** SHA-256 de un archivo (el binario del motor: ~60 KB). */
export function sha256File(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex")
}
