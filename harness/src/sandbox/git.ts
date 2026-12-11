// Git y la jaula (SP8 §2.3). La jaula protege lo de FUERA del proyecto; dentro, el proyecto (con su `.git`) se escribe
// igual que con write_file / edit_file. Después de cada comando corre una red de seguridad ligera, asíncrona y con
// presupuesto de tiempo (RepoRegistry): un registro por sesión de los repos conocidos (por el `dev:ino` de la carpeta de
// git resuelta) con una huella de lo que podría correr algo (las llaves de riesgo de su config, sus hooks y las líneas
// `exec` de un rebase a medias).
//
// - Repo NUEVO (un `.git` que no estaba y que el comando creó): se desactiva RENOMBRANDO `config`, `config.worktree` y
//   `hooks` a `*.chimp-disabled` (y su `commondir`, si no lleva a un repo conocido); nunca se borra nada. Se avisa.
// - Un archivo o enlace `.git` nuevo que lleva a un repo conocido (o a algo que chimp no conoce como repo, p. ej. fuera
//   del proyecto): se quita SOLO ese archivo o enlace; el repo no se toca. Uno que lleva a una carpeta de git nueva dentro
//   de la de un repo conocido (un worktree o un submódulo recién creados) se queda: la carpeta nueva se desactiva.
// - Repo EXISTENTE cuya huella ganó algo de riesgo: SOLO se avisa (nombres de llaves, nunca valores: pueden ser
//   secretos); chimp nunca modifica un repo que ya existía. La huella se actualiza después de avisar.
// - Lo que la búsqueda no alcanzó (se cortó) nunca se toca: lo que aparece ahí se registra tal cual y el corte se avisa.
//
// Las configs las lee el git del sistema (`git config -f <archivo> --list --no-includes`, entorno mínimo, desde `/`);
// nada del repo se ejecuta. Los nombres se comparan sin distinguir mayúsculas (`.GIT` en /mnt es `.git` para git).
// Riesgo residual: lo que un git de fuera (VS Code, el de Windows sobre /mnt) lea mientras el comando corre.
import { createHash } from "node:crypto"
import { statSync, type Dirent, type Stats } from "node:fs"
import { lstat, readdir, readFile, readlink, realpath, rename, stat, unlink } from "node:fs/promises"
import { dirname, isAbsolute, join, relative, resolve } from "node:path"

/** Carpetas que la búsqueda no recorre: dependencias y salidas generadas (grandes y sin repos propios). De ellas solo se
 * mira si tienen un `.git` propio: lo que hay más adentro es código que se corre igual. */
export const GIT_WALK_SKIP: string[] = ["node_modules", ".venv", "venv", "__pycache__", "target", ".next", ".nuxt", ".turbo", ".cache", ".gradle", ".mypy_cache", ".pytest_cache"]

/** Lo que se le agrega al nombre de lo que chimp desactiva (`config` → `config.chimp-disabled`). */
export const DISABLED_SUFFIX = ".chimp-disabled"

/** ¿Este nombre es `.git`? Sin distinguir mayúsculas: en /mnt (drvfs) `.GIT` es la misma carpeta para git. */
export function isGitName(name: string): boolean {
  return name.toLowerCase() === ".git"
}

/** ¿p es root o queda debajo? Solo léxico. */
function within(p: string, root: string): boolean {
  const r = relative(root, p)
  return r === "" || (r !== ".." && !r.startsWith("../") && !isAbsolute(r))
}

// --- la búsqueda ---

/** Qué se sabe de una carpeta después de una búsqueda: `read` (leída entera), `peeked` (solo se miró su `.git`) o
 * `pending` (existía pero no se llegó a leer). */
export type Cover = "read" | "peeked" | "pending"

export interface GitScan {
  /** Los `.git` (carpeta, archivo o enlace) encontrados, rutas absolutas, ordenados. */
  found: string[]
  /** Se cortó (tiempo, cantidad de carpetas u hondura): puede haber más. */
  capped: boolean
  /** Lo que se sabe de cada carpeta vista (ver knownArea). */
  covered: Map<string, Cover>
}

export interface ScanOptions {
  /** El tope de tiempo (ms); por omisión 300. */
  budgetMs?: number
  /** O el momento exacto de cortar (performance.now()). */
  deadline?: number
  maxDirs?: number
  maxDepth?: number
  /** Lecturas a la vez (en /mnt de WSL cada carpeta cuesta ~3 ms; en paralelo rinde ~7 veces más). */
  concurrency?: number
}

/**
 * Los `.git` de un árbol: a lo ancho, solo con los NOMBRES de las carpetas (readdir con tipos: ni un stat por archivo ni
 * lecturas; sin seguir enlaces ni entrar en `.git`), en paralelo y sin bloquear. De las carpetas de GIT_WALK_SKIP y las
 * del nivel `maxDepth` solo se mira (un lstat) si tienen su propio `.git`; pasar de `maxDepth` cuenta como corte.
 */
export async function scanGitEntries(root: string, o: ScanOptions = {}): Promise<GitScan> {
  const deadline = o.deadline ?? performance.now() + (o.budgetMs ?? 300)
  const maxDirs = o.maxDirs ?? 100_000
  const maxDepth = o.maxDepth ?? 64
  const conc = o.concurrency ?? 16
  const found: string[] = []
  const queue: { dir: string; depth: number }[] = [{ dir: resolve(root), depth: 0 }]
  const peeks: string[] = []
  const read = new Set<string>()
  let next = 0
  let capped = false
  const visit = (dir: string, depth: number, entries: Dirent[]) => {
    read.add(dir)
    for (const e of entries) {
      const p = join(dir, e.name)
      if (isGitName(e.name)) {
        found.push(p)
        continue
      }
      if (!e.isDirectory()) continue
      if (GIT_WALK_SKIP.includes(e.name)) peeks.push(p)
      else if (depth + 1 > maxDepth) {
        peeks.push(p)
        capped = true
      } else queue.push({ dir: p, depth: depth + 1 })
    }
  }
  let active = 0
  let stop = false
  await new Promise<void>((done) => {
    const pump = () => {
      while (!stop && active < conc && next < queue.length) {
        if (next >= maxDirs || performance.now() > deadline) {
          capped = stop = true
          break
        }
        const { dir, depth } = queue[next++]!
        active++
        readdir(dir, { withFileTypes: true })
          .then(
            (es) => visit(dir, depth, es),
            () => read.add(dir),
          )
          .finally(() => {
            active--
            pump()
          })
      }
      if (active === 0) done()
    }
    pump()
  })
  // las miradas (un lstat cada una, en paralelo) solo si queda tiempo; si no, quedan sin ver
  const peeked = performance.now() <= deadline ? peeks : []
  if (peeked.length < peeks.length) capped = true
  await Promise.all(
    peeked.map((p) =>
      lstat(join(p, ".git")).then(
        () => found.push(join(p, ".git")),
        () => {},
      ),
    ),
  )
  const covered = new Map<string, Cover>()
  for (const q of queue.slice(next)) covered.set(q.dir, "pending")
  for (const p of peeks) covered.set(p, peeked.includes(p) ? "peeked" : "pending")
  for (const d of read) covered.set(d, "read")
  return { found: [...new Set(found)].sort(), capped, covered }
}

/**
 * ¿Una búsqueda anterior (su `covered`) habría visto un `.git` en `g` si ya estaba? Sí si leyó (o miró) su carpeta, o si
 * la carpeta leída más cercana hacia arriba no tenía ese camino (todo lo de abajo es nuevo). No si en el camino hay una
 * carpeta sin leer (o de la que solo se miró su `.git`), ni fuera de todo lo visto.
 */
export function knownArea(covered: Map<string, Cover>, g: string): boolean {
  const d = dirname(g)
  for (let x = d; ; x = dirname(x)) {
    const k = covered.get(x)
    if (k === "read") return true
    if (k === "peeked") return x === d
    if (k === "pending") return false
    if (dirname(x) === x) return false
  }
}

// --- el git del sistema ---

const SYSTEM_BIN = ["/usr/bin", "/bin", "/usr/local/bin"]

/** El git del sistema (/usr/bin, /bin o /usr/local/bin), o null. Nunca uno del PATH: podría estar en el proyecto. */
export function systemGit(): string | null {
  for (const d of SYSTEM_BIN) {
    try {
      const st = statSync(`${d}/git`)
      if (st.isFile() && (st.mode & 0o111) !== 0) return `${d}/git`
    } catch {
      // no está ahí
    }
  }
  return null
}

/** El entorno del git de chimp: sin config del sistema ni del usuario, sin terminal ni idioma. */
const GIT_ENV = { PATH: "/usr/bin:/bin", HOME: "/", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" }

/**
 * Las llaves de un archivo de config → un hash de sus valores (nunca los valores), con el git del sistema
 * (`config -f <archivo> --list --no-includes -z`, desde `/`, tope `timeoutMs`), null si git no lo puede leer, o
 * undefined si no terminó a tiempo (se vuelve a intentar en la próxima revisión).
 */
async function configKeys(git: string, file: string, timeoutMs: number): Promise<Map<string, string> | null | undefined> {
  try {
    const p = Bun.spawn([git, "config", "-f", file, "--list", "--no-includes", "-z"], {
      cwd: "/",
      env: GIT_ENV,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "ignore",
      timeout: Math.max(50, Math.ceil(timeoutMs)),
      killSignal: "SIGKILL",
    })
    const [out, code] = await Promise.all([new Response(p.stdout).text(), p.exited])
    if (p.signalCode) return undefined
    if (code !== 0) return null
    const values = new Map<string, string[]>()
    for (const rec of out.split("\0")) {
      if (!rec) continue
      const i = rec.indexOf("\n")
      const k = i < 0 ? rec : rec.slice(0, i)
      const list = values.get(k) ?? []
      list.push(i < 0 ? "\0none" : rec.slice(i + 1))
      values.set(k, list)
    }
    return new Map([...values].map(([k, v]) => [k, hash(v.join("\0"))]))
  } catch {
    return null
  }
}

// --- lo de riesgo ---

/**
 * Las llaves de config (como las da `git config --list`: sección y nombre en minúsculas) que corren un comando, traen otra
 * config o llevan a otro lado. Una nueva (o con otro valor) en un repo que ya existía se avisa.
 */
export const RISKY_GIT_KEYS: RegExp[] = [
  /^core\.(fsmonitor|hookspath|sshcommand|pager|editor|askpass|gitproxy|alternaterefscommand)$/,
  /^(alias|filter|include|includeif|hook|pager|difftool|mergetool|guitool|uploadpack|receive|protocol|url)\./,
  /^diff\.external$/,
  /^diff\..+\.(textconv|command)$/,
  /^merge\..+\.driver$/,
  /^credential\.(.+\.)?helper$/,
  /^init\.templatedir$/,
  /^sequence\.editor$/,
  /^gpg\.(.+\.)?program$/,
  /^gpg\.ssh\.defaultkeycommand$/,
  /^remote\..+\.(uploadpack|receivepack|vcs)$/,
  /^submodule\..+\.update$/,
  /^tar\..+\.command$/,
  /^interactive\.difffilter$/,
  /^trailer\..+\.(command|cmd)$/,
  /^(man|browser)\..+\.(cmd|path)$/,
  /^(web|help)\.browser$/,
  /^lfs\.(customtransfer|extension)\./,
  /^lfs\.standalonetransferagent$/,
]

export function riskyGitKey(name: string): boolean {
  const n = name.toLowerCase()
  return RISKY_GIT_KEYS.some((re) => re.test(n))
}

// --- la huella de un repo ---

const CONFIG_FILES = ["config", "config.worktree"]
/** Lo que git deja a medias y que un `--continue` del usuario retoma; su lista de tareas. */
const SEQUENCER: Record<string, string> = { "rebase-merge": "git-rebase-todo", "rebase-apply": "git-rebase-todo", sequencer: "todo" }
const MAX_FILE = 4 << 20
const MAX_HOOKS = 200

interface ConfigPrint {
  /** Qué es (sin seguir enlaces). */
  kind: "absent" | "file" | "link" | "other"
  /** El hash del contenido (de un enlace, su destino). */
  hash: string | null
  /** Llave → hash de sus valores; null si git no lo pudo leer (o no es un archivo). */
  keys: Map<string, string> | null
}

export interface RepoPrint {
  config: Record<string, ConfigPrint>
  /** Los hooks que correrían (sin `*.sample`) → hash; `hooksKind`: qué es la carpeta. */
  hooks: Map<string, string>
  hooksKind: string
  /** Lo que quedó a medias → los hashes de sus líneas `exec`. */
  exec: Map<string, Set<string>>
  /** El contenido de `commondir` (null si no hay). */
  commondir: string | null
}

function hash(data: string | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex")
}

async function lstatOr(p: string): Promise<Stats | null> {
  try {
    return await lstat(p)
  } catch {
    return null
  }
}

async function readSmall(p: string, max = MAX_FILE): Promise<Buffer | null> {
  const st = await lstatOr(p)
  if (!st?.isFile() || st.size > max) return null
  try {
    return await readFile(p)
  } catch {
    return null
  }
}

/** La huella de una carpeta de git; reusa las llaves de `prev` si la config no cambió (sin lanzar git). null si git no
 * terminó a tiempo (la huella de antes se queda y se vuelve a mirar después). */
async function fingerprint(gitDir: string, git: string | null, deadline: number, prev: RepoPrint | null): Promise<RepoPrint | null> {
  const config: Record<string, ConfigPrint> = {}
  for (const f of CONFIG_FILES) {
    const p = join(gitDir, f)
    const st = await lstatOr(p)
    if (!st) config[f] = { kind: "absent", hash: null, keys: new Map() }
    else if (st.isSymbolicLink()) config[f] = { kind: "link", hash: hash(await readlink(p).catch(() => "")), keys: null }
    else if (!st.isFile()) config[f] = { kind: "other", hash: "other", keys: null }
    else {
      const data = await readSmall(p)
      const h = data ? hash(data) : `big:${st.size}:${st.mtimeMs}`
      const old = prev?.config[f]
      const keys = old?.kind === "file" && old.hash === h ? old.keys : git && data ? await configKeys(git, p, deadline - performance.now()) : null
      if (keys === undefined) return null
      config[f] = { kind: "file", hash: h, keys }
    }
  }
  const hooks = new Map<string, string>()
  const hd = join(gitDir, "hooks")
  const hst = await lstatOr(hd)
  const hooksKind = !hst ? "absent" : hst.isSymbolicLink() ? `link:${await readlink(hd).catch(() => "")}` : hst.isDirectory() ? "dir" : "other"
  if (hooksKind === "dir") {
    const names = (await readdir(hd).catch(() => [] as string[])).filter((n) => !n.endsWith(".sample")).sort()
    for (const n of names.slice(0, MAX_HOOKS)) {
      const p = join(hd, n)
      const st = await lstatOr(p)
      if (!st) continue
      if (st.isSymbolicLink()) hooks.set(n, `link:${await readlink(p).catch(() => "")}`)
      else if (st.isFile()) {
        const data = await readSmall(p)
        hooks.set(n, data ? hash(data) : `big:${st.size}:${st.mtimeMs}`)
      } else hooks.set(n, "other")
    }
  }
  const exec = new Map<string, Set<string>>()
  for (const [state, todo] of Object.entries(SEQUENCER)) {
    if (!(await lstatOr(join(gitDir, state)))) continue
    const text = (await readSmall(join(gitDir, state, todo)))?.toString("utf8") ?? ""
    const lines = text
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => /^(exec|x)(\s|$)/.test(l))
    exec.set(state, new Set(lines.map(hash)))
  }
  const cd = await readSmall(join(gitDir, "commondir"), 4096)
  return { config, hooks, hooksKind, exec, commondir: cd ? cd.toString("utf8").trim() : null }
}

/** Lo de riesgo que `b` tiene y `a` no (en inglés; solo nombres de llaves y de hooks, nunca valores ni contenido). */
interface PrintDiff {
  settings: string[]
  hooks: string[]
  exec: string[]
  unreadable: string[]
  commondir: boolean
}

function diffPrint(a: RepoPrint, b: RepoPrint): PrintDiff {
  const d: PrintDiff = { settings: [], hooks: [], exec: [], unreadable: [], commondir: false }
  for (const f of CONFIG_FILES) {
    const was = a.config[f]!
    const now = b.config[f]!
    if (now.hash === was.hash && now.kind === was.kind) continue
    const where = f === "config" ? "" : ` in ${f}`
    if (now.kind === "link" || now.kind === "other") d.unreadable.push(`${f} is not a plain file`)
    else if (now.kind === "file" && !now.keys) d.unreadable.push(`${f}: git can not read it`)
    if (!now.keys) continue
    for (const [k, v] of now.keys) {
      if (!riskyGitKey(k)) continue
      const old = was.keys?.get(k)
      if (old === undefined) d.settings.push(`${k}${where} (new)`)
      else if (old !== v) d.settings.push(`${k}${where} (changed)`)
    }
  }
  if (b.hooksKind !== a.hooksKind && b.hooksKind !== "absent") d.hooks.push(b.hooksKind.startsWith("link:") ? "the hooks folder is now a link" : "the hooks folder changed")
  for (const [n, h] of b.hooks) {
    const old = a.hooks.get(n)
    if (old === undefined) d.hooks.push(`${n} (new)`)
    else if (old !== h) d.hooks.push(`${n} (changed)`)
  }
  for (const [state, lines] of b.exec) {
    const was = a.exec.get(state)
    const n = [...lines].filter((l) => !was?.has(l)).length
    if (n > 0) d.exec.push(`${state}: ${n} new exec step${n === 1 ? "" : "s"}`)
  }
  d.commondir = b.commondir !== null && b.commondir !== a.commondir
  return d
}

// --- el registro ---

interface Repo {
  id: string
  gitDir: string
  /** Los `.git` que llevaron a este repo (uno que vuelve a aparecer en el mismo lugar no es nuevo). */
  paths: Set<string>
  /** null: todavía sin huella (se toma como base en la próxima revisión, sin avisar). */
  print: RepoPrint | null
}

interface Resolved {
  kind: "dir" | "file" | "link" | "other"
  /** La carpeta de git real a la que lleva (null: a nada) y su `dev:ino`. */
  gitDir: string | null
  id: string | null
  /** Cuándo nació la entrada (ms; 0 si el sistema de archivos no lo sabe, como drvfs). */
  born: number
  ino: number
}

async function idOf(dir: string): Promise<{ gitDir: string; id: string } | null> {
  try {
    const st = await stat(dir)
    if (!st.isDirectory()) return null
    return { gitDir: await realpath(dir), id: `${st.dev}:${st.ino}` }
  } catch {
    return null
  }
}

/** Qué es un `.git` y a qué carpeta de git lleva (siguiendo un enlace o el `gitdir:` de un archivo). */
async function resolveEntry(p: string): Promise<Resolved | null> {
  const st = await lstatOr(p)
  if (!st) return null
  const base = { born: st.birthtimeMs || 0, ino: st.ino }
  if (st.isDirectory()) return { kind: "dir", ...base, ...((await idOf(p)) ?? { gitDir: null, id: null }) }
  if (st.isSymbolicLink()) return { kind: "link", ...base, ...((await idOf(p)) ?? { gitDir: null, id: null }) }
  if (!st.isFile()) return { kind: "other", ...base, gitDir: null, id: null }
  const m = /^gitdir:\s*(.+?)\s*$/m.exec((await readSmall(p, 4096))?.toString("utf8") ?? "")
  const target = m ? (isAbsolute(m[1]!) ? resolve(m[1]!) : resolve(dirname(p), m[1]!)) : null
  return { kind: "file", ...base, ...((target && (await idOf(target))) || { gitDir: null, id: null }) }
}

/** Un nombre libre para apartar `p`: `p.chimp-disabled`, o `.2`, `.3`… (nunca se pisa nada). */
async function freeName(p: string): Promise<string | null> {
  for (let i = 1; i <= 100; i++) {
    const n = i === 1 ? `${p}${DISABLED_SUFFIX}` : `${p}${DISABLED_SUFFIX}.${i}`
    if (!(await lstatOr(n))) return n
  }
  return null
}

export interface NewRepo {
  /** El `.git` que se encontró y la carpeta de git que se desactivó. */
  path: string
  gitDir: string
  /** Lo que se renombró a `*.chimp-disabled` (nombres dentro de gitDir). */
  renamed: string[]
}

export interface ChangedRepo {
  path: string
  gitDir: string
  /** Llaves de riesgo nuevas o con otro valor (`core.fsmonitor (new)`). */
  settings: string[]
  /** Hooks nuevos o cambiados (sin `*.sample`). */
  hooks: string[]
  /** Pasos `exec` nuevos en lo que quedó a medias. */
  exec: string[]
  /** Configs que git no puede leer (o que ya no son un archivo). */
  unreadable: string[]
  /** `commondir` nuevo o cambiado (la config sale de otro lado). */
  commondir: boolean
}

export interface RemovedPointer {
  /** El archivo o enlace `.git` quitado y a dónde llevaba. */
  path: string
  target: string
  /** ¿Llevaba a un repo del registro? */
  known: boolean
}

export interface AfterCommand {
  newRepos: NewRepo[]
  changed: ChangedRepo[]
  removed: RemovedPointer[]
  /** La búsqueda o la revisión se cortó (lo no visto no se tocó). */
  capped: boolean
  /** Los avisos, en inglés (van a la transcripción y al hook Notification). */
  notices: string[]
}

export interface RegistryOptions {
  /** El git con el que se leen las configs (por omisión systemGit(); null: ninguna se puede leer). */
  git?: string | null
  maxDirs?: number
  maxDepth?: number
  concurrency?: number
}

/** Holgura para comparar fechas de nacimiento (granularidad del sistema de archivos). */
const BORN_SLACK_MS = 1000

/**
 * Los repos conocidos de una sesión. `seed` (al arrancar, sin bloquear) los registra tal cual; `afterCommand` (después de
 * cada comando) desactiva los repos nuevos, quita los `.git` nuevos que llevan a otro lado y avisa de lo de riesgo en los
 * que ya existían. Las llamadas se encadenan (nunca dos a la vez).
 */
export class RepoRegistry {
  private readonly git: string | null
  private readonly repos = new Map<string, Repo>()
  /** Cada `.git` visto → qué era (tipo, destino e id). */
  private readonly entries = new Map<string, string>()
  /** Lo que las búsquedas ya leyeron (se acumula: una carpeta leída una vez es conocida). */
  private readonly covered = new Map<string, Cover>()
  /** Las raíces sembradas → si su base quedó incompleta (markCapped o búsqueda cortada). */
  private readonly roots = new Map<string, boolean>()
  private lastScan = 0
  private chain: Promise<unknown> = Promise.resolve()

  constructor(private readonly o: RegistryOptions = {}) {
    this.git = o.git === undefined ? systemGit() : o.git
  }

  /** Cuántos repos conoce y sus carpetas de git (para pruebas y `/doctor`). */
  known(): string[] {
    return [...this.repos.values()].map((r) => r.gitDir).sort()
  }

  /** Avisa que la base de `project` quedó incompleta (la siembra no terminó o falló): lo que aparezca donde no llegó se
   * registra tal cual (nunca se toca) y el aviso lo dice. */
  markCapped(project: string): void {
    this.roots.set(resolve(project), true)
  }

  /** La primera búsqueda (acotada, `budgetMs`): registra todo lo que encuentra sin cambiar nada. */
  seed(project: string, budgetMs: number): Promise<{ repos: number; capped: boolean }> {
    return this.serial(async () => {
      const r = await this.run(project, budgetMs, true)
      return { repos: this.repos.size, capped: r.capped }
    })
  }

  /**
   * La revisión después de un comando (acotada, `budgetMs`). `since` (ms, opcional): cuándo empezó el comando; un `.git`
   * que nació antes (si el sistema de archivos lo sabe) no es del comando. Sin siembra previa de `project`, siembra.
   */
  afterCommand(project: string, budgetMs: number, since?: number): Promise<AfterCommand> {
    return this.serial(() => this.run(project, budgetMs, false, since))
  }

  private serial<T>(f: () => Promise<T>): Promise<T> {
    const p = this.chain.then(f, f)
    this.chain = p.catch(() => {})
    return p
  }

  private async run(project: string, budgetMs: number, seeding: boolean, since?: number): Promise<AfterCommand> {
    const out: AfterCommand = { newRepos: [], changed: [], removed: [], capped: false, notices: [] }
    const start = performance.now()
    const deadline = start + Math.max(0, budgetMs)
    const startedAt = Date.now()
    const root = await realpath(resolve(project)).catch(() => resolve(project))
    const rootKey = resolve(project)
    const firstTime = !this.roots.has(rootKey)
    const unseeded = firstTime && !seeding
    seeding ||= firstTime
    const rel = (p: string) => (within(p, root) && p !== root ? relative(root, p) : p)
    // la búsqueda se lleva hasta el 60 % del presupuesto; el resto, las huellas
    const scan = await scanGitEntries(root, { deadline: start + Math.max(0, budgetMs) * 0.6, maxDirs: this.o.maxDirs, maxDepth: this.o.maxDepth, concurrency: this.o.concurrency })
    const before = new Map(this.covered)
    const bornFloor = (since ?? this.lastScan) - BORN_SLACK_MS
    const resolved = await Promise.all(scan.found.map(async (p) => ({ p, r: await resolveEntry(p) })))
    // primero las carpetas (un archivo o enlace nuevo puede llevar a una carpeta nueva de esta misma búsqueda)
    resolved.sort((a, b) => Number(a.r?.kind !== "dir") - Number(b.r?.kind !== "dir"))
    const touched: Repo[] = []
    const fresh = new Set<Repo>()
    let asIs = 0
    for (const { p, r } of resolved) {
      if (!r) {
        this.entries.delete(p)
        continue
      }
      // uno que no lleva a nada también se recuerda: si después lleva a algo, cuenta como cambiado
      const sig = `${r.kind}:${r.id ?? "-"}:${r.gitDir ?? "-"}`
      const prev = this.entries.get(p)
      this.entries.set(p, sig)
      if (!r.id || !r.gitDir) continue
      const repo = this.repos.get(r.id)
      if (prev === sig || seeding) {
        touched.push(this.register(r.id, r.gitDir, p))
        continue
      }
      // nuevo solo si la búsqueda anterior lo habría visto y (si se sabe) nació después de ella
      const isNew = prev !== undefined || (knownArea(before, p) && (!r.born || r.born >= bornFloor))
      if (!isNew) {
        if (!repo) asIs++
        touched.push(this.register(r.id, r.gitDir, p))
        continue
      }
      if (r.kind === "dir") {
        if (repo) touched.push(this.register(r.id, r.gitDir, p))
        else fresh.add(await this.disable(p, r.gitDir, r.id, root, rel, out))
        continue
      }
      // un archivo o enlace `.git` nuevo
      if (repo?.paths.has(p)) {
        touched.push(repo)
        continue
      }
      const inside = !repo && within(r.gitDir, root) && [...this.repos.values()].some((x) => r.gitDir !== x.gitDir && within(r.gitDir!, x.gitDir))
      if (inside) fresh.add(await this.disable(p, r.gitDir, r.id, root, rel, out))
      else await this.removePointer(p, r, !!repo, rel, out)
    }
    // las huellas: las nuevas como base; las de siempre se comparan (las que la búsqueda tocó primero)
    const order = [...new Set([...fresh, ...touched, ...this.repos.values()])]
    let unchecked = 0
    for (const repo of order) {
      if (performance.now() > deadline) {
        unchecked++
        continue
      }
      const now = await idOf(repo.gitDir)
      if (!now || now.id !== repo.id) {
        this.repos.delete(repo.id)
        continue
      }
      const print = await fingerprint(repo.gitDir, this.git, deadline, repo.print)
      if (!print) {
        unchecked++
        continue
      }
      if (repo.print && !fresh.has(repo) && !seeding) this.report(repo, diffPrint(repo.print, print), rel, out)
      repo.print = print
    }
    // lo visto: los `.git` que ya no están en carpetas leídas ahora se olvidan
    const found = new Set(scan.found)
    for (const p of [...this.entries.keys()]) if (scan.covered.get(dirname(p)) === "read" && !found.has(p)) this.entries.delete(p)
    const rank = { pending: 1, peeked: 2, read: 3 }
    for (const [d, k] of scan.covered) if (rank[k] > rank[this.covered.get(d) ?? "pending"] || !this.covered.has(d)) this.covered.set(d, k)
    this.lastScan = startedAt
    const baseCapped = this.roots.get(rootKey) ?? false
    this.roots.set(rootKey, baseCapped || (seeding && scan.capped))
    out.capped = scan.capped || unchecked > 0
    if (scan.capped) out.notices.push(`the search for git repos in ${root} stopped early (a big tree or a slow disk): parts of it were not checked, and chimp changed nothing there`)
    if (unchecked > 0) out.notices.push(`chimp ran out of time checking ${unchecked} known git repo${unchecked === 1 ? "" : "s"}; they are checked again after the next command`)
    if (!seeding && asIs > 0) out.notices.push(`${asIs} git repo${asIs === 1 ? "" : "s"} found where chimp had not looked before${baseCapped ? " (its first search stopped early)" : ""}: registered as they are, nothing changed`)
    if (unseeded) out.notices.push(`chimp had not scanned ${root} before this command: the git repos found there were registered as they are, nothing changed`)
    return out
  }

  private register(id: string, gitDir: string, path: string): Repo {
    let repo = this.repos.get(id)
    if (!repo) this.repos.set(id, (repo = { id, gitDir, paths: new Set(), print: null }))
    repo.gitDir = gitDir
    repo.paths.add(path)
    return repo
  }

  /** Un repo nuevo: renombra `config`, `config.worktree` y `hooks` (y `commondir` si no lleva a un repo conocido); lo
   * registra y avisa. Nada fuera de la raíz. */
  private async disable(path: string, gitDir: string, id: string, root: string, rel: (p: string) => string, out: AfterCommand): Promise<Repo> {
    const renamed: string[] = []
    const real = await realpath(gitDir).catch(() => null)
    if (real && within(real, root)) {
      const names = ["config", "config.worktree", "hooks"]
      const cd = await readSmall(join(real, "commondir"), 4096)
      if (cd) {
        const c = cd.toString("utf8").trim()
        const target = await idOf(isAbsolute(c) ? c : resolve(real, c))
        if (!target || !this.repos.has(target.id)) names.push("commondir")
      }
      for (const n of names) {
        const p = join(real, n)
        if (!(await lstatOr(p))) continue
        const to = await freeName(p)
        if (!to) continue
        try {
          await rename(p, to)
          renamed.push(n)
        } catch {
          // de mejor esfuerzo: el aviso lo dice
        }
      }
    }
    const repo = this.register(id, gitDir, path)
    const what = rel(path) === rel(gitDir) ? rel(path) : `${rel(path)} (its git folder is ${rel(gitDir)})`
    out.newRepos.push({ path, gitDir, renamed })
    out.notices.push(
      renamed.length
        ? `new git repo ${what}: disabled by renaming ${renamed.join(", ")} to *${DISABLED_SUFFIX} (nothing deleted; check them before renaming them back)`
        : `new git repo ${what}: registered (nothing to disable${real && within(real, root) ? "" : ": it is outside the project"})`,
    )
    return repo
  }

  /** Quita un archivo o enlace `.git` nuevo (si sigue siendo el mismo); el repo al que lleva no se toca. */
  private async removePointer(path: string, r: Resolved, known: boolean, rel: (p: string) => string, out: AfterCommand): Promise<void> {
    const st = await lstatOr(path)
    if (!st || st.ino !== r.ino || st.isDirectory()) return
    try {
      await unlink(path)
    } catch {
      return
    }
    this.entries.delete(path)
    out.removed.push({ path, target: r.gitDir!, known })
    out.notices.push(
      `new ${rel(path)} pointed to ${known ? "the existing git repo" : "a folder chimp does not know as a git repo"} ${rel(r.gitDir!)}: removed that ${r.kind === "link" ? "link" : "file"} (what it led to was not touched)`,
    )
  }

  private report(repo: Repo, d: PrintDiff, rel: (p: string) => string, out: AfterCommand): void {
    if (!d.settings.length && !d.hooks.length && !d.exec.length && !d.unreadable.length && !d.commondir) return
    const path = [...repo.paths][0] ?? repo.gitDir
    out.changed.push({ path, gitDir: repo.gitDir, ...d })
    const parts = [
      d.settings.length ? `risky settings ${d.settings.join(", ")}` : "",
      d.hooks.length ? `hooks ${d.hooks.join(", ")}` : "",
      d.exec.length ? `${d.exec.join(", ")} (a later --continue would run them)` : "",
      d.commondir ? "commondir now leads elsewhere (its config comes from there)" : "",
      ...d.unreadable,
    ].filter(Boolean)
    out.notices.push(`existing git repo ${rel(path)} changed: ${parts.join("; ")}. chimp did not modify it: check it before running git there`)
  }
}
