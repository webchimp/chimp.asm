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
//   --work-tree explícitos. git nunca agrega `.git` del árbol. Los repositorios anidados (carpetas nuevas con su propio
//   .git) se dejan fuera del respaldo: así git no lee su repositorio ni falla si no tienen commits. /undo no cubre sus
//   archivos (una carpeta ya respaldada a la que después le hacen `git init` sí se sigue cubriendo).
// - Los .gitattributes del proyecto no transforman nada: info/attributes propio (gana sobre los del árbol) quita text,
//   eol, ident, filter y working-tree-encoding; core.attributesFile=/dev/null. Sin conversión de fin de línea
//   (core.autocrlf=false). Así un filtro plantado (clean/smudge, lfs) nunca corre y los bytes se guardan tal cual.
// - Los enlaces simbólicos se guardan como enlaces (core.symlinks=true): git nunca entra en ellos.
// - Topes (contra repos enormes y HOME): más de maxTreeFiles archivos o maxTreeBytes, o lanzado desde HOME, `/` o una
//   carpeta que contiene HOME, y los respaldos de bash se apagan con un motivo que el diálogo de permisos muestra. Se
//   miden antes de CADA respaldo: si el árbol creció de más, el respaldo falla con motivo (nunca uno parcial).
// - La carpeta del git aparte es privada (0700) y nunca puede quedar dentro del proyecto (ni el proyecto dentro de ella).
// - blob() solo lee del git aparte: nunca escribe en el proyecto (la Task 10 restaura con SnapshotStore).
import { randomBytes } from "node:crypto"
import { existsSync, lstatSync, readdirSync, realpathSync, unlinkSync } from "node:fs"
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

type Check = { ok: true } | { ok: false; reason: string }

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

const real = (p: string): string => {
  try {
    return realpathSync(p)
  } catch {
    return resolve(p)
  }
}

/** Tamaño en MB para un motivo ("200 MB", "0.000954 MB"). */
const mb = (bytes: number): string => `${+(bytes / 1048576).toPrecision(3)} MB`

/** ¿Una ruta relativa limpia (sin `/` inicial ni final, sin `.`, `..`, vacíos ni NUL)? */
function cleanRelative(p: string): boolean {
  if (p === "" || p.includes("\0") || p.length > 4096) return false
  return p.split("/").every((s) => s !== "" && s !== "." && s !== "..")
}

export class TreeSnapshotter {
  private git: string | null
  private checked: Check | null = null
  private inited = false
  /** Índice propio de ESTA instancia: dos sesiones en el mismo proyecto no se pisan el índice ni su candado. */
  private index: string
  /** Las llamadas a git de una instancia van de una en una (un solo índice). */
  private queue: Promise<unknown> = Promise.resolve()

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

  private run(args: string[], o: { maxOutput?: number; timeoutMs?: number; literal?: boolean } = {}): Promise<BoundedRun> {
    const project = real(this.o.project)
    return runBoundedRaw([this.git!, ...GIT_FLAGS, `--git-dir=${this.o.gitDir}`, `--work-tree=${project}`, ...args], {
      cwd: project,
      env: this.env(o),
      timeoutMs: o.timeoutMs ?? this.timeout,
      maxOutput: o.maxOutput,
      stderr: true,
    })
  }

  /** Motivo legible de una llamada fallida. */
  private why(what: string, r: BoundedRun): string {
    if (!r.ok) {
      if (r.why === "timeout") return `git ${what} took more than ${Math.round(this.timeout / 1000)} s`
      if (r.why === "output") return `git ${what} printed too much`
      return `git ${what} could not be started`
    }
    const msg = r.stderr.trim().split("\n").slice(-2).join(" ").slice(0, 300)
    return `git ${what} failed${msg ? `: ${msg}` : ` (exit ${r.code})`}`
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
   * mide el enlace). También devuelve los repositorios anidados (git los lista como `carpeta/`), que se dejan fuera.
   */
  private async measure(): Promise<{ ok: true; nested: string[] } | { ok: false; reason: string }> {
    // Cada ruta mide a lo más ~4 KiB: una salida mayor que esto ya son más de maxTreeFiles entradas.
    const maxOutput = Math.min(this.o.maxTreeFiles + 1, 1 << 20) * 4097
    const r = await this.run(["ls-files", "--cached", "--others", "--exclude-standard", "-z"], { maxOutput })
    if (!r.ok && r.why === "output") return { ok: false, reason: `the project has more than ${this.o.maxTreeFiles} files` }
    if (!r.ok || r.code !== 0) return { ok: false, reason: this.why("ls-files", r) }
    const proj = real(this.o.project)
    const nested: string[] = []
    let files = 0
    let bytes = 0
    for (const f of new TextDecoder().decode(r.stdout).split("\0")) {
      if (f === "") continue
      if (f.endsWith("/")) {
        nested.push(f.slice(0, -1))
        continue
      }
      let size: number
      try {
        const st = lstatSync(join(proj, f))
        if (st.isDirectory()) continue
        size = st.size
      } catch {
        continue // ya no está (se borró): no cuenta
      }
      if (++files > this.o.maxTreeFiles) return { ok: false, reason: `the project has more than ${this.o.maxTreeFiles} files` }
      bytes += size
      if (bytes > this.o.maxTreeBytes) return { ok: false, reason: `the project is larger than ${mb(this.o.maxTreeBytes)}` }
    }
    return { ok: true, nested }
  }

  /** ¿Se respaldan los bash de este proyecto? Se mide una vez por sesión (o hasta que un respaldo encuentre los topes). */
  async available(): Promise<Check> {
    // Siempre una copia: quien la recibe puede modificarla.
    if (this.checked) return { ...this.checked }
    return this.serial(async () => {
      if (!this.checked) {
        const pre = await this.precheck()
        const m = pre.ok ? await this.measure() : pre
        this.checked = m.ok ? { ok: true } : { ok: false, reason: m.reason }
      }
      return { ...this.checked }
    })
  }

  /** `add -A` + `write-tree` con el índice propio. Falla con motivo (nunca un respaldo parcial). */
  async snapshot(): Promise<{ ok: true; tree: string } | { ok: false; reason: string }> {
    return this.serial(async () => {
      const pre = await this.precheck()
      if (!pre.ok) return pre
      const m = await this.measure()
      if (!m.ok) {
        this.checked = { ok: false, reason: m.reason } // el diálogo de permisos lo dirá desde ahora
        return { ok: false, reason: m.reason }
      }
      const first = await this.addAndWrite(m.nested)
      if (first.ok || first.timedOut) return first.ok ? first : { ok: false, reason: first.reason }
      // Un índice viejo puede apuntar a objetos que gc ya quitó: se rehace desde cero (una vez; no tras un tope de
      // tiempo, que rehacer todo solo alargaría).
      this.dropIndex()
      const second = await this.addAndWrite(m.nested)
      return second.ok ? second : { ok: false, reason: second.reason }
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

  private async addAndWrite(nested: string[]): Promise<{ ok: true; tree: string } | { ok: false; reason: string; timedOut: boolean }> {
    // Un candado del índice propio solo puede ser de una llamada anterior de esta instancia que se mató por el tope.
    try {
      unlinkSync(`${this.index}.lock`)
    } catch {
      // no había
    }
    // Los repositorios anidados que git listó como `carpeta/` (solo los que no tienen nada en el índice propio: una
    // carpeta ya respaldada a la que después le hicieron `git init` se sigue respaldando como carpeta normal).
    const skip = nested.map((n) => `:(top,literal,exclude)${n}`)
    const add = await this.run(["add", "-A", "--", ".", ...skip])
    if (!add.ok || add.code !== 0) return { ok: false, reason: this.why("add", add), timedOut: !add.ok && add.why === "timeout" }
    const wt = await this.run(["write-tree"])
    const tree = wt.ok ? new TextDecoder().decode(wt.stdout).trim() : ""
    if (!wt.ok || wt.code !== 0 || !HEX.test(tree)) return { ok: false, reason: this.why("write-tree", wt), timedOut: !wt.ok && wt.why === "timeout" }
    return { ok: true, tree }
  }

  /**
   * Qué cambió entre dos árboles. Un repositorio anidado (gitlink) cuenta como ausente; cambio de tipo o de modo = M.
   * Rutas que no son UTF-8 válido se omiten (no se podrían nombrar bien).
   */
  async diff(a: string, b: string): Promise<TreeChange[]> {
    if (!HEX.test(a) || !HEX.test(b)) throw new Error("not a tree id")
    return this.serial(async () => {
      const r = await this.run(["diff-tree", "-r", "-z", "--raw", "--no-renames", "--no-ext-diff", "--no-textconv", a, b], { maxOutput: 1 << 28 })
      if (!r.ok || r.code !== 0) throw new Error(this.why("diff-tree", r))
      const parts = splitZ(r.stdout)
      const out: TreeChange[] = []
      for (let i = 0; i + 1 < parts.length; i += 2) {
        const meta = new TextDecoder().decode(parts[i]!)
        const m = /^:(\d{6}) (\d{6}) /.exec(meta)
        if (!m) throw new Error(`git diff-tree printed an unexpected line: ${meta.slice(0, 80)}`)
        let path: string
        try {
          path = new TextDecoder("utf-8", { fatal: true }).decode(parts[i + 1]!)
        } catch {
          continue
        }
        const had = m[1] !== "000000" && m[1] !== "160000"
        const has = m[2] !== "000000" && m[2] !== "160000"
        if (had && has) out.push({ path, status: "M" })
        else if (had) out.push({ path, status: "D" })
        else if (has) out.push({ path, status: "A" })
      }
      return out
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

  /** `gc --auto` del git aparte (sin segundo plano) y limpieza de los índices de instancias que ya no existen. */
  async gcAuto(): Promise<void> {
    if (!this.git || !this.inited) return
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
