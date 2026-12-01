// Respaldos de `bash` (spec SP5 §14.1): un git APARTE (--git-dir en los datos de chimp, --work-tree = el proyecto, índice
// propio de esta instancia) con el entorno endurecido de permissions.ts. `add -A` + `write-tree` antes y después del
// comando y `diff-tree` para saber qué cambió. Respeta los .gitignore del proyecto. Nunca toca el .git del proyecto ni
// crea commits.
//
// Defensas (el proyecto no es de confianza):
// - git es el confiable de permissions.ts (PATH absoluto, su ruta real fuera del proyecto) y corre con un entorno MÍNIMO
//   y fijo (nada de GIT_*, HOME, XDG_*, LD_* del usuario), sin configuración de sistema ni global, sin hooks, fsmonitor,
//   caché de no rastreados ni índice partido; cada llamada con runBoundedRaw (grupo de procesos propio que se mata entero
//   al vencer el tope).
// - El .git del proyecto nunca se lee como repositorio (ni su config, ni sus hooks, ni info/exclude): --git-dir y
//   --work-tree explícitos. git nunca agrega `.git` del árbol. Los repositorios anidados (carpetas con su propio .git) se
//   dejan fuera del respaldo y se informan en `uncovered`: los que ya están al medir se excluyen desde el primer `add`; uno
//   que aparece después se excluye en cuanto git lo encuentra (sin commits: `add` lo rechaza y se reintenta sin él; con
//   commits: queda como gitlink, que diff() cuenta como ausente).
// - Los .gitattributes del proyecto no transforman nada: info/attributes propio (gana sobre los del árbol) quita text,
//   eol, ident, filter y working-tree-encoding; core.attributesFile=/dev/null. Sin conversión de fin de línea
//   (core.autocrlf=false). Así un filtro plantado (clean/smudge, lfs) nunca corre y los bytes se guardan tal cual.
// - Los enlaces simbólicos se guardan como enlaces (core.symlinks=true): git nunca entra en ellos.
// - Topes (contra repos enormes y HOME): más de maxTreeFiles archivos o maxTreeBytes, o lanzado desde HOME, `/` o una
//   carpeta que contiene HOME, y los respaldos de bash se apagan con un motivo que el diálogo de permisos muestra. El
//   árbol se mide UNA vez (available(), o el primer snapshot()); después de cada `write-tree` el árbol escrito se revisa
//   en el git aparte (`ls-tree -r -l`, sin recorrer el proyecto): si pasó de los topes, ese árbol no se usa.
// - Fallas que se repetirían (tope de tiempo, un nombre que git no acepta, un archivo ilegible, el árbol más grande que
//   los topes, o una falla que sigue tras el reintento) APAGAN los respaldos de bash de esta instancia con su motivo:
//   los siguientes snapshot() fallan al instante y available() lo dice. Un FIFO plantado no cuesta el tope en cada bash.
// - Lo que el respaldo no cubre nunca se calla: snapshot() y diff() devuelven `uncovered` (repositorios anidados,
//   carpetas que git no pudo abrir, rutas que no son UTF-8 válido).
// - La carpeta del git aparte es privada (0700), nunca un enlace simbólico, y nunca puede quedar dentro del proyecto
//   (ni el proyecto dentro de ella).
// - blob() solo lee del git aparte: nunca escribe en el proyecto (la Task 10 restaura con SnapshotStore).
import { randomBytes } from "node:crypto"
import { accessSync, constants, existsSync, lstatSync, readdirSync, realpathSync, unlinkSync, type Stats } from "node:fs"
import { lstat } from "node:fs/promises"
import { join, resolve } from "node:path"
import { gitHardeningEnv, runBoundedRaw, trustedProgram, type BoundedRun } from "../permissions"
import { isInside } from "../tools/util"
import { ensurePrivateDir, writeBytesAtomic } from "./snapshots"

export interface TreeChange {
  /** Ruta relativa al proyecto (con `/`). */
  path: string
  status: "A" | "M" | "D"
}

export interface TreeOptions {
  project: string
  gitDir: string
  maxTreeFiles: number
  maxTreeBytes: number
  home: string
  /** Tope de cada llamada a git (30 s por omisión). */
  timeoutMs?: number
}

/** Contenido de un archivo en un árbol: bytes exactos y modo; un enlace simbólico trae su destino en `bytes`. */
export interface TreeBlob {
  bytes: Uint8Array
  mode: number
  symlink: boolean
}

/**
 * Un respaldo: el id del árbol y lo que NO cubre (rutas relativas al proyecto; las carpetas terminan en `/`):
 * repositorios anidados, carpetas que git no pudo abrir y rutas que no son UTF-8 válido (mostradas con U+FFFD).
 */
export interface TreeSnapshot {
  ok: true
  tree: string
  uncovered: string[]
}

/**
 * Qué cambió entre dos árboles. `changes` solo trae rutas que se pueden nombrar (UTF-8 válido); `uncovered`, las que
 * cambiaron y /undo no puede cubrir (rutas que no son UTF-8, mostradas con U+FFFD; repositorios anidados, con `/`).
 */
export interface TreeDiff {
  changes: TreeChange[]
  uncovered: string[]
}

/** Lo que blobs() entrega de cada ruta: su contenido, null (ahí no hay un archivo) o su tamaño si pasa del tope. */
export type BlobRead = TreeBlob | { tooLarge: number } | null

type Check = { ok: true } | { ok: false; reason: string }

/**
 * Un intento de respaldo; si falla, qué hacer: nada (se apagan los respaldos), reintentar con el mismo índice, con uno
 * vacío, o buscar los repositorios anidados nuevos y reintentar sin ellos.
 */
type Attempt = TreeSnapshot | { ok: false; reason: string; retry: "none" | "same-index" | "new-index" | "nested" }

/** PATH fijo de los git que corre chimp (el binario va por ruta absoluta; git solo busca ahí sus ayudantes). */
const GIT_PATH = "/usr/local/bin:/usr/bin:/bin"

/**
 * Atributos propios del git aparte ($GIT_DIR/info/attributes gana sobre los .gitattributes del árbol): ninguna
 * conversión al guardar. `!` = sin especificar (working-tree-encoding falso haría fallar a git).
 */
const PRIVATE_ATTRIBUTES = "* -text -crlf !eol -ident -filter !working-tree-encoding -diff -merge\n"

/** Configuración que se fuerza en cada llamada (va en la línea de comandos: gana sobre cualquier archivo). */
const GIT_FLAGS = [
  "core.autocrlf=false",
  "core.safecrlf=false",
  "core.eol=lf",
  "core.fileMode=true",
  "core.ignoreCase=false",
  "core.symlinks=true",
  "core.quotePath=false",
  "core.precomposeUnicode=false",
  "core.attributesFile=/dev/null",
  "core.excludesFile=/dev/null",
  "core.hooksPath=/dev/null",
  "core.fsmonitor=false",
  "core.untrackedCache=false",
  "core.splitIndex=false",
  "core.sparseCheckout=false",
  "index.sparse=false",
  "feature.manyFiles=false",
  "advice.addEmbeddedRepo=false",
  "advice.addIgnoredFile=false",
  "init.defaultBranch=chimp",
  "gc.autoDetach=false",
  "maintenance.auto=false",
].flatMap((kv) => ["-c", kv])

/** Índices de instancias que ya no los renuevan (se borran en gcAuto pasado esto). */
const STALE_INDEX_MS = 24 * 3600_000
const INDEX_RE = /^chimp-index-\d+-[0-9a-f]+(\.lock)?$/
const HEX = /^[0-9a-f]{40}([0-9a-f]{24})?$/

/**
 * Tope en bytes de una lista de rutas (`ls-files`, `ls-tree -r`). El tope de ENTRADAS va aparte y se cuenta al vuelo
 * (maxRecords): este solo protege la memoria, sin suponer cuánto mide una ruta.
 */
const MAX_LIST_BYTES = 256 << 20

/** Bytes de rutas en la línea de comandos de cada `ls-tree` de blobs() (Linux admite unos 2 MiB en total). */
const LS_TREE_ARG_BYTES = 256 << 10
/** Bytes de contenido que lee cada `cat-file --batch` de blobs() (lo que queda en memoria por tanda; un objeto más
 * grande va solo). */
const BLOB_BATCH_BYTES = 32 << 20

/** lstat en paralelo al medir (en /mnt de WSL cada uno tarda milisegundos; en serie bloquearían el ciclo de eventos). */
const LSTAT_PARALLEL = 32

const real = (p: string): string => {
  try {
    return realpathSync(p)
  } catch {
    return resolve(p)
  }
}

/** Duración para un motivo ("300 ms", "1.5 s", "30 s"). */
const duration = (ms: number): string => (ms < 1000 ? `${ms} ms` : `${+(ms / 1000).toFixed(1)} s`)

/** Tamaño para un motivo ("200 MB", "1.5 MB", "1000 bytes (under 0.1 MB)"). */
const mb = (bytes: number): string => (bytes >= 104858 ? `${+(bytes / 1048576).toFixed(1)} MB` : `${bytes} bytes (under 0.1 MB)`)

/** La ruta si sus bytes son UTF-8 válido (sin quitar un BOM inicial), o null. */
function utf8(bytes: Uint8Array): string | null {
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes)
  } catch {
    return null
  }
}

/** Una ruta para mostrarla (los bytes que no son UTF-8 salen como U+FFFD). */
const show = (bytes: Uint8Array): string => new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes)

/** ¿Una ruta relativa limpia (sin `/` inicial ni final, sin `.`, `..`, vacíos ni NUL)? */
function cleanRelative(p: string): boolean {
  if (p === "" || p.includes("\0") || p.length > 4096) return false
  return p.split("/").every((s) => s !== "" && s !== "." && s !== "..")
}

const lstatOrNull = (p: string): Stats | null => {
  try {
    return lstatSync(p)
  } catch {
    return null
  }
}

const readable = (p: string): boolean => {
  try {
    accessSync(p, constants.R_OK)
    return true
  } catch {
    return false
  }
}

/**
 * Lo que `git add` avisó y siguió sin respaldar: carpetas que no pudo abrir ("warning: could not open directory 'd/'")
 * y archivos rastreados que no pudo revisar ("d/x: Permission denied"), que se quedan con su respaldo anterior.
 */
function addWarnings(stderr: string): string[] {
  const out: string[] = []
  for (const line of stderr.split("\n")) {
    const dir = /^warning: could not open directory '(.*)': [^:]+$/.exec(line)
    if (dir) {
      out.push(dir[1]!)
      continue
    }
    if (/^(warning|error|fatal|hint): /.test(line)) continue
    const file = /^(.+): [A-Z][^:]*$/.exec(line)
    if (file) out.push(file[1]!)
  }
  return out
}

export class TreeSnapshotter {
  private git: string | null
  /** Resultado de la medida, o el motivo con que se apagaron los respaldos (se queda: los siguientes fallan al instante). */
  private checked: Check | null = null
  private inited = false
  /** Índice propio de ESTA instancia: dos sesiones en el mismo proyecto no se pisan el índice ni su candado. */
  private index: string
  /** Las llamadas a git de una instancia van de una en una (un solo índice). */
  private queue: Promise<unknown> = Promise.resolve()
  /** Repositorios anidados que se dejan fuera de cada `add` (rutas relativas, sin `/` final). */
  private nested = new Set<string>()

  constructor(private o: TreeOptions) {
    this.git = trustedProgram("git", o.project)
    this.index = join(o.gitDir, `chimp-index-${process.pid}-${randomBytes(4).toString("hex")}`)
  }

  private get timeout(): number {
    return this.o.timeoutMs ?? 30_000
  }

  private serial<T>(f: () => Promise<T>): Promise<T> {
    const p = this.queue.then(f, f)
    this.queue = p.catch(() => {})
    return p
  }

  /** Entorno mínimo y fijo: nada del entorno del usuario. */
  private env(o: { literal?: boolean } = {}): Record<string, string> {
    const env: Record<string, string> = {
      PATH: GIT_PATH,
      LANG: "C",
      LC_ALL: "C",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_ATTR_NOSYSTEM: "1",
      GIT_TERMINAL_PROMPT: "0",
      GIT_NO_REPLACE_OBJECTS: "1",
      GIT_INDEX_FILE: this.index,
    }
    if (o.literal) env.GIT_LITERAL_PATHSPECS = "1"
    for (const [k, v] of Object.entries(gitHardeningEnv())) if (v !== undefined) env[k] = v
    return env
  }

  private run(
    args: string[],
    o: { maxOutput?: number; maxRecords?: number; timeoutMs?: number; literal?: boolean; input?: Uint8Array } = {},
  ): Promise<BoundedRun> {
    const project = real(this.o.project)
    return runBoundedRaw([this.git!, ...GIT_FLAGS, `--git-dir=${this.o.gitDir}`, `--work-tree=${project}`, ...args], {
      cwd: project,
      env: this.env(o),
      timeoutMs: o.timeoutMs ?? this.timeout,
      maxOutput: o.maxOutput,
      maxRecords: o.maxRecords,
      stderr: true,
      ...(o.input ? { input: o.input } : {}),
    })
  }

  /** Motivo legible de una llamada fallida. */
  private why(what: string, r: BoundedRun): string {
    if (!r.ok) {
      if (r.why === "timeout") return `git ${what} took more than ${duration(this.timeout)}`
      if (r.why === "output") return `git ${what} printed too much`
      if (r.why === "records") return `git ${what} listed too many entries`
      return `git ${what} could not be started`
    }
    const msg = r.stderr.trim().split("\n").slice(-2).join(" ").slice(0, 300)
    return `git ${what} failed${msg ? `: ${msg}` : ` (exit ${r.code})`}`
  }

  private tooManyFiles(): string {
    return `the project has more than ${this.o.maxTreeFiles} files`
  }

  private tooLarge(): string {
    return `the project is larger than ${mb(this.o.maxTreeBytes)}`
  }

  /** Lo que no depende del tamaño: git, `/`, HOME, la carpeta del git aparte; y crea el git aparte. */
  private async precheck(): Promise<Check> {
    if (!this.git) return { ok: false, reason: "git is not installed (or not trusted)" }
    const proj = real(this.o.project)
    const home = real(this.o.home)
    if (proj === "/") return { ok: false, reason: "chimp was started at /" }
    if (proj === home) return { ok: false, reason: "chimp was started in the home folder" }
    if (isInside(home, proj)) return { ok: false, reason: "the project folder contains the home folder" }
    if (isInside(this.o.gitDir, proj) || isInside(proj, this.o.gitDir)) return { ok: false, reason: "chimp's backup folder is inside the project" }
    if (this.inited) return { ok: true }
    try {
      ensurePrivateDir(this.o.gitDir)
    } catch (e) {
      return { ok: false, reason: `could not create the backup folder: ${(e as Error).message}` }
    }
    if (!existsSync(join(this.o.gitDir, "HEAD"))) {
      // Sin plantillas (ni hooks de ejemplo) y "bare": el árbol de trabajo siempre va explícito.
      const r = await runBoundedRaw([this.git, ...GIT_FLAGS, "init", "--bare", "-q", "--template=", this.o.gitDir], {
        cwd: this.o.gitDir,
        env: this.env(),
        timeoutMs: this.timeout,
        stderr: true,
      })
      if (!r.ok || r.code !== 0) return { ok: false, reason: this.why("init", r) }
    }
    try {
      ensurePrivateDir(join(this.o.gitDir, "info"))
      writeBytesAtomic(join(this.o.gitDir, "info", "attributes"), new TextEncoder().encode(PRIVATE_ATTRIBUTES), 0o600)
    } catch (e) {
      return { ok: false, reason: `could not prepare the backup folder: ${(e as Error).message}` }
    }
    this.inited = true
    return { ok: true }
  }

  /**
   * Archivos y bytes que vería `add -A` (los del índice propio y los nuevos no ignorados; lstat: un enlace cuenta lo que
   * mide el enlace). Anota los repositorios anidados (git los lista como `carpeta/`), que se dejan fuera. Un FIFO (o
   * dispositivo) llamado .gitattributes (en cualquier carpeta con archivos) o .gitmodules (en la raíz) apaga los
   * respaldos: `ls-files` no los lista, pero `add` se colgaría leyéndolos. (Un .gitignore así ya cuelga `ls-files`: el
   * tope de tiempo lo apaga una vez.)
   */
  private async measure(): Promise<Check> {
    const l = await this.list(true)
    if (!l.ok) return l
    const root = Buffer.from(`${real(this.o.project)}/`)
    const work: { rel: Uint8Array; count: boolean }[] = l.files.map((rel) => ({ rel, count: true }))
    const dirs = new Set<string>([""])
    for (const rel of l.files) {
      const slash = rel.lastIndexOf(0x2f)
      if (slash >= 0) dirs.add(Buffer.from(rel.subarray(0, slash + 1)).toString("latin1"))
    }
    for (const d of dirs) work.push({ rel: Buffer.from(`${d}.gitattributes`, "latin1"), count: false })
    work.push({ rel: Buffer.from(".gitmodules"), count: false })
    let files = 0
    let bytes = 0
    let next = 0
    let fail: string | null = null
    const worker = async (): Promise<void> => {
      while (fail === null && next < work.length) {
        const { rel, count } = work[next++]!
        let st: Stats
        try {
          st = await lstat(Buffer.concat([root, rel]))
        } catch {
          continue // no está (o se borró): no cuenta
        }
        if (st.isDirectory()) continue
        if (!count) {
          if (!st.isFile() && !st.isSymbolicLink()) fail ??= `${JSON.stringify(show(rel))} is not a regular file (git would hang reading it)`
          continue
        }
        if (++files > this.o.maxTreeFiles) fail ??= this.tooManyFiles()
        bytes += st.size
        if (bytes > this.o.maxTreeBytes) fail ??= this.tooLarge()
      }
    }
    await Promise.all(Array.from({ length: LSTAT_PARALLEL }, worker))
    return fail === null ? { ok: true } : { ok: false, reason: fail }
  }

  /**
   * Lo que `add -A` recorrería (`cached`: también lo del índice propio) según `ls-files`; anota los repositorios anidados
   * (git los lista como `carpeta/`) y devuelve el resto. El tope de entradas se cuenta al vuelo.
   */
  private async list(cached: boolean): Promise<{ ok: true; files: Uint8Array[] } | { ok: false; reason: string }> {
    const args = ["ls-files", ...(cached ? ["--cached"] : []), "--others", "--exclude-standard", "-z"]
    const r = await this.run(args, { maxOutput: MAX_LIST_BYTES, maxRecords: this.o.maxTreeFiles + 1 })
    if (!r.ok && r.why === "records") return { ok: false, reason: this.tooManyFiles() }
    if (!r.ok || r.code !== 0) return { ok: false, reason: this.why("ls-files", r) }
    const files: Uint8Array[] = []
    for (const e of splitZ(r.stdout)) {
      if (e[e.length - 1] !== 0x2f) files.push(e)
      else {
        const n = utf8(e.subarray(0, -1))
        if (n !== null) this.nested.add(n)
      }
    }
    return { ok: true, files }
  }

  /** Busca los repositorios anidados nuevos (solo cuando `add` tropezó con uno: es otro recorrido de lo no rastreado). */
  private async findNested(): Promise<Check> {
    const l = await this.list(false)
    return l.ok ? { ok: true } : l
  }

  /** Mide una vez (o devuelve el motivo con que se apagaron los respaldos). Dentro de serial(). */
  private async check(): Promise<Check> {
    if (!this.checked) {
      const pre = await this.precheck()
      const m = pre.ok ? await this.measure() : pre
      this.checked = m.ok ? { ok: true } : { ok: false, reason: m.reason }
    }
    return this.checked
  }

  /**
   * ¿Se respaldan los bash de este proyecto? Se mide una vez por sesión; después dice el motivo si un snapshot() apagó
   * los respaldos (tope de tiempo, árbol más grande que los topes, un nombre o un archivo que git no puede guardar).
   */
  async available(): Promise<Check> {
    // Siempre una copia: quien la recibe puede modificarla.
    if (this.checked) return { ...this.checked }
    return this.serial(async () => ({ ...(await this.check()) }))
  }

  /**
   * `add -A` + `write-tree` con el índice propio, y el árbol escrito revisado contra los topes. Falla con motivo (nunca
   * un respaldo parcial o más grande que los topes); una falla que se repetiría apaga los respaldos de esta instancia.
   */
  async snapshot(): Promise<TreeSnapshot | { ok: false; reason: string }> {
    return this.serial(async () => {
      const c = await this.check()
      if (!c.ok) return { ok: false as const, reason: c.reason }
      let r = await this.attempt()
      if (!r.ok && r.retry !== "none") {
        // Un índice dañado o que apunta a objetos que gc ya quitó se rehace desde cero; un archivo que desapareció a media
        // lectura solo pide repetir; un repositorio anidado nuevo sin commits (git se detiene en el primero) pide buscarlos
        // todos y repetir sin ellos. Una sola vez.
        if (r.retry === "new-index") this.dropIndex()
        if (r.retry === "nested") {
          const f = await this.findNested()
          if (!f.ok) r = { ...f, retry: "none" }
        }
        if (!r.ok && r.retry !== "none") r = await this.attempt()
      }
      if (r.ok) return r
      this.checked = { ok: false, reason: r.reason }
      return { ok: false as const, reason: r.reason }
    })
  }

  private dropIndex(): void {
    for (const f of [this.index, `${this.index}.lock`]) {
      try {
        unlinkSync(f)
      } catch {
        // no estaba
      }
    }
  }

  private async attempt(): Promise<Attempt> {
    // Un candado del índice propio solo puede ser de una llamada anterior de esta instancia que se mató por el tope.
    try {
      unlinkSync(`${this.index}.lock`)
    } catch {
      // no había
    }
    const skip = [...this.nested].map((n) => `:(top,literal,exclude)${n}`)
    const add = await this.run(["add", "-A", "--", ".", ...skip])
    if (!add.ok) return { ok: false, reason: this.why("add", add), retry: "none" }
    if (add.code !== 0) return this.addFailed(add)
    const uncovered = addWarnings(add.stderr)
    const wt = await this.run(["write-tree"])
    if (!wt.ok) return { ok: false, reason: this.why("write-tree", wt), retry: "none" }
    const tree = new TextDecoder().decode(wt.stdout).trim()
    if (wt.code !== 0 || !HEX.test(tree)) return { ok: false, reason: this.why("write-tree", wt), retry: "new-index" }
    // El árbol escrito contra los topes, desde el git aparte (no se vuelve a recorrer el proyecto). `-l` necesita cada
    // objeto: si falta alguno (gc), falla y se rehace el índice.
    const ls = await this.run(["ls-tree", "-r", "-l", "-z", "--full-tree", tree], { maxOutput: MAX_LIST_BYTES, maxRecords: this.o.maxTreeFiles + 1 })
    if (!ls.ok && ls.why === "records") return { ok: false, reason: this.tooManyFiles(), retry: "none" }
    if (!ls.ok) return { ok: false, reason: this.why("ls-tree", ls), retry: "none" }
    if (ls.code !== 0) return { ok: false, reason: this.why("ls-tree", ls), retry: "new-index" }
    let files = 0
    let bytes = 0
    for (const e of splitZ(ls.stdout)) {
      const tab = e.indexOf(9)
      const m = tab < 0 ? null : /^(\d{6}) (\w+) [0-9a-f]{40,64} +(\d+|-)$/.exec(new TextDecoder().decode(e.subarray(0, tab)))
      if (!m) return { ok: false, reason: "git ls-tree printed an unexpected line", retry: "none" }
      const raw = e.subarray(tab + 1)
      const path = utf8(raw)
      if (m[2] === "commit") {
        // Un repositorio anidado con commits que apareció después de medir: queda como gitlink y se excluye desde ahora.
        if (path !== null) this.nested.add(path)
        uncovered.push(`${path ?? show(raw)}/`)
        continue
      }
      if (m[2] !== "blob") continue
      if (path === null) uncovered.push(show(raw))
      if (++files > this.o.maxTreeFiles) return { ok: false, reason: this.tooManyFiles(), retry: "none" }
      bytes += Number(m[3])
      if (bytes > this.o.maxTreeBytes) return { ok: false, reason: this.tooLarge(), retry: "none" }
    }
    for (const n of this.nested) uncovered.push(`${n}/`)
    return { ok: true, tree, uncovered: [...new Set(uncovered)] }
  }

  /** Qué hacer cuando `git add` falla: reintentar (y cómo) o apagar los respaldos con un motivo claro. */
  private addFailed(r: BoundedRun & { ok: true }): Attempt {
    const err = r.stderr
    const reason = this.why("add", r)
    // Un repositorio anidado nuevo sin commits: se buscan todos (git se detiene en el primero) y se repite sin ellos.
    const fresh = [...err.matchAll(/^error: '(.+)\/' does not have a commit checked out$/gm)].map((m) => m[1]!)
    if (fresh.some((n) => !this.nested.has(n))) {
      for (const n of fresh) this.nested.add(n)
      return { ok: false, reason, retry: "nested" }
    }
    if (/index file (corrupt|smaller than expected)|bad signature|bad index|index uses .* extension/i.test(err)) return { ok: false, reason, retry: "new-index" }
    const named = [
      ...err.matchAll(/^error: unable to add '(.*)' to index$/gm),
      ...err.matchAll(/^error: unable to index file '(.*)'$/gm),
      ...err.matchAll(/^(?:error|fatal): unable to stat '(.*)': /gm),
    ].map((m) => m[1]!)
    if (named.length > 0) {
      const path = named[named.length - 1]!
      const abs = join(real(this.o.project), path)
      const st = lstatOrNull(abs)
      // Desapareció mientras git lo leía (otro proceso lo borró): se repite.
      if (!st) return { ok: false, reason, retry: "same-index" }
      const name = JSON.stringify(path)
      if (/^error: invalid path '/m.test(err)) {
        if (st.isSymbolicLink()) return { ok: false, reason: `git cannot back up ${name}: it does not allow it to be a symbolic link`, retry: "none" }
        return { ok: false, reason: `git cannot back up ${name}: it does not allow that name`, retry: "none" }
      }
      if (!readable(abs)) return { ok: false, reason: `git cannot back up ${name}: it cannot be read`, retry: "none" }
      return { ok: false, reason, retry: "none" }
    }
    return { ok: false, reason, retry: "new-index" }
  }

  /**
   * Qué cambió entre dos árboles (`changes`) y qué cambió sin poder cubrirse (`uncovered`): rutas que no son UTF-8
   * válido (no se pueden nombrar con un string) y repositorios anidados (un gitlink cuenta como ausente en `changes`).
   * Cambio de tipo o de modo = M.
   */
  async diff(a: string, b: string): Promise<TreeDiff> {
    if (!HEX.test(a) || !HEX.test(b)) throw new Error("not a tree id")
    return this.serial(async () => {
      const r = await this.run(["diff-tree", "-r", "-z", "--raw", "--no-renames", "--no-ext-diff", "--no-textconv", a, b], { maxOutput: 1 << 28 })
      if (!r.ok || r.code !== 0) throw new Error(this.why("diff-tree", r))
      const parts = splitZ(r.stdout)
      const changes: TreeChange[] = []
      const uncovered: string[] = []
      for (let i = 0; i + 1 < parts.length; i += 2) {
        const meta = new TextDecoder().decode(parts[i]!)
        const m = /^:(\d{6}) (\d{6}) /.exec(meta)
        if (!m) throw new Error(`git diff-tree printed an unexpected line: ${meta.slice(0, 80)}`)
        const raw = parts[i + 1]!
        const path = utf8(raw)
        const gitlink = m[1] === "160000" || m[2] === "160000"
        if (path === null || gitlink) uncovered.push(`${path ?? show(raw)}${gitlink ? "/" : ""}`)
        if (path === null) continue
        const had = m[1] !== "000000" && m[1] !== "160000"
        const has = m[2] !== "000000" && m[2] !== "160000"
        if (had && has) changes.push({ path, status: "M" })
        else if (had) changes.push({ path, status: "D" })
        else if (has) changes.push({ path, status: "A" })
      }
      return { changes, uncovered }
    })
  }

  /**
   * Contenido y modo de `path` (relativa al proyecto) en `tree`, o null si ahí no hay un archivo (o es una carpeta o un
   * repositorio anidado). Lanza si git falla o el objeto falta: así "no pude leerlo" nunca se confunde con "no existía".
   * Solo lee del git aparte.
   */
  async blob(tree: string, path: string): Promise<TreeBlob | null> {
    if (!HEX.test(tree)) throw new Error("not a tree id")
    if (!cleanRelative(path)) throw new Error(`not a clean relative path: ${JSON.stringify(path)}`)
    return this.serial(async () => {
      const ls = await this.run(["ls-tree", "-z", "-l", "--full-tree", tree, "--", path], { literal: true })
      if (!ls.ok || ls.code !== 0) throw new Error(this.why("ls-tree", ls))
      const enc = new TextEncoder().encode(path)
      for (const entry of splitZ(ls.stdout)) {
        const tab = entry.indexOf(9)
        if (tab < 0 || !sameBytes(entry.subarray(tab + 1), enc)) continue
        const m = /^(\d{6}) (\w+) ([0-9a-f]{40,64}) +(\d+|-)$/.exec(new TextDecoder().decode(entry.subarray(0, tab)))
        if (!m || m[2] !== "blob" || m[4] === "-") return null
        const size = Number(m[4])
        const cat = await this.run(["cat-file", "blob", m[3]!], { maxOutput: size + 1 })
        if (!cat.ok || cat.code !== 0) throw new Error(this.why("cat-file", cat))
        if (cat.stdout.length !== size) throw new Error(`git cat-file returned ${cat.stdout.length} bytes for ${path}, expected ${size}`)
        if (m[1] === "120000") return { bytes: cat.stdout, mode: 0o777, symlink: true }
        return { bytes: cat.stdout, mode: m[1] === "100755" ? 0o755 : 0o644, symlink: false }
      }
      return null
    })
  }

  /**
   * blob() para muchas rutas con pocos procesos de git: un `ls-tree` por tanda de argumentos y un `cat-file --batch` por
   * tanda de objetos (a lo más BLOB_BATCH_BYTES en memoria; los objetos repetidos se leen una vez). Entrega cada ruta a
   * `each` (que no debe llamar a otro método de esta instancia): su contenido, null si en `tree` no hay un archivo ahí,
   * o `{ tooLarge }` (sin leerlo) si pasa de `maxBytes`. Con `stop`, se revisa antes de cada `cat-file`: si dice que
   * pare, devuelve las rutas que faltaban (sin entregarlas). Lanza si git falla o un objeto falta (las ya entregadas
   * quedan entregadas). Solo lee del git aparte.
   */
  async blobs(
    tree: string,
    paths: readonly string[],
    o: { maxBytes: number; stop?: () => boolean },
    each: (path: string, b: BlobRead) => void,
  ): Promise<string[]> {
    if (!HEX.test(tree)) throw new Error("not a tree id")
    for (const p of paths) if (!cleanRelative(p)) throw new Error(`not a clean relative path: ${JSON.stringify(p)}`)
    const unique = [...new Set(paths)]
    return this.serial(async () => {
      const enc = new TextEncoder()
      const dec = new TextDecoder()
      // 1) modo, tipo, objeto y tamaño de cada ruta (las rutas van en la línea de comandos: por tandas de bytes)
      const info = new Map<string, { mode: string; type: string; sha: string; size: number | null }>()
      for (let i = 0; i < unique.length; ) {
        const chunk: string[] = []
        let bytes = 0
        while (i < unique.length) {
          const n = enc.encode(unique[i]!).length + 1
          if (chunk.length > 0 && bytes + n > LS_TREE_ARG_BYTES) break
          bytes += n
          chunk.push(unique[i++]!)
        }
        const ls = await this.run(["ls-tree", "-z", "-l", "--full-tree", tree, "--", ...chunk], {
          literal: true,
          maxOutput: bytes + chunk.length * 200 + 4096,
        })
        if (!ls.ok || ls.code !== 0) throw new Error(this.why("ls-tree", ls))
        for (const entry of splitZ(ls.stdout)) {
          const tab = entry.indexOf(9)
          const path = tab < 0 ? null : utf8(entry.subarray(tab + 1))
          if (path === null) continue
          const m = /^(\d{6}) (\w+) ([0-9a-f]{40,64}) +(\d+|-)$/.exec(dec.decode(entry.subarray(0, tab)))
          if (!m) throw new Error("git ls-tree printed an unexpected line")
          info.set(path, { mode: m[1]!, type: m[2]!, sha: m[3]!, size: m[4] === "-" ? null : Number(m[4]) })
        }
      }
      // 2) lo que no es un archivo o pasa del tope se entrega sin leerlo; el resto se agrupa por objeto
      const objects = new Map<string, { size: number; paths: { path: string; mode: string }[] }>()
      for (const p of unique) {
        const e = info.get(p)
        if (!e || e.type !== "blob" || e.size === null) each(p, null)
        else if (e.size > o.maxBytes) each(p, { tooLarge: e.size })
        else {
          const obj = objects.get(e.sha) ?? { size: e.size, paths: [] }
          obj.paths.push({ path: p, mode: e.mode })
          objects.set(e.sha, obj)
        }
      }
      // 3) los contenidos, por tandas de bytes
      const list = [...objects.entries()]
      for (let i = 0; i < list.length; ) {
        if (o.stop?.()) return list.slice(i).flatMap(([, x]) => x.paths.map((q) => q.path))
        const batch: typeof list = []
        let bytes = 0
        while (i < list.length) {
          const size = list[i]![1].size
          if (batch.length > 0 && bytes + size > BLOB_BATCH_BYTES) break
          bytes += size
          batch.push(list[i++]!)
        }
        const input = enc.encode(batch.map(([sha]) => `${sha}\n`).join(""))
        const cat = await this.run(["cat-file", "--batch"], { input, maxOutput: bytes + batch.length * 160 + 1 })
        if (!cat.ok || cat.code !== 0) throw new Error(this.why("cat-file", cat))
        const out = cat.stdout
        let pos = 0
        for (const [sha, x] of batch) {
          const nl = out.indexOf(10, pos)
          const head = nl < 0 ? "" : dec.decode(out.subarray(pos, nl))
          const m = /^([0-9a-f]{40,64}) blob (\d+)$/.exec(head)
          if (!m || m[1] !== sha || Number(m[2]) !== x.size)
            throw new Error(`git cat-file --batch did not return ${x.paths[0]!.path}: ${JSON.stringify(head.slice(0, 100))}`)
          const start = nl + 1
          const end = start + x.size
          if (end >= out.length || out[end] !== 10) throw new Error(`git cat-file --batch returned ${x.paths[0]!.path} cut short`)
          // una copia: la salida entera de la tanda no se queda viva por un archivo guardado
          const content = out.slice(start, end)
          for (const q of x.paths)
            each(q.path, q.mode === "120000" ? { bytes: content, mode: 0o777, symlink: true } : { bytes: content, mode: q.mode === "100755" ? 0o755 : 0o644, symlink: false })
          pos = end + 1
        }
      }
      return []
    })
  }

  /**
   * `gc --auto` del git aparte (sin segundo plano) y limpieza de los índices de instancias que ya no existen. Sin git
   * aparte creado no hace nada; uno creado por otra corrida se usa tras las comprobaciones de precheck() (sin medir el
   * árbol: la limpieza al arrancar no recorre el proyecto).
   */
  async gcAuto(): Promise<void> {
    if (!this.git) return
    if (!this.inited) {
      if (!existsSync(join(this.o.gitDir, "HEAD"))) return
      if (!(await this.precheck()).ok) return
    }
    await this.serial(async () => {
      await this.run(["gc", "--auto", "--quiet"], { timeoutMs: Math.max(this.timeout, 120_000) })
      let names: string[] = []
      try {
        names = readdirSync(this.o.gitDir)
      } catch {
        return
      }
      const now = Date.now()
      for (const n of names) {
        const f = join(this.o.gitDir, n)
        if (!INDEX_RE.test(n) || f === this.index || f === `${this.index}.lock`) continue
        try {
          const st = lstatSync(f)
          if (st.isFile() && now - st.mtimeMs > STALE_INDEX_MS) unlinkSync(f)
        } catch {
          // ya no está
        }
      }
    })
  }
}

/** Partes de una salida separada por NUL (sin la vacía del final). */
function splitZ(buf: Uint8Array): Uint8Array[] {
  const out: Uint8Array[] = []
  let start = 0
  for (let i = 0; i < buf.length; i++) {
    if (buf[i] === 0) {
      out.push(buf.subarray(start, i))
      start = i + 1
    }
  }
  if (start < buf.length) out.push(buf.subarray(start))
  return out
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false
  return true
}
