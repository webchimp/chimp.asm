// Git y la jaula (SP8 §2.2). Dentro de la jaula todo `.git` es de solo lectura; un comando que es SOLO git corre en el
// perfil "git" (`.git` del proyecto escribible salvo `hooks`, `config`, `config.worktree`, `commondir` y `gitdir`) y al
// terminar chimp compara el antes y el después: `config`, `hooks`, `commondir`/`gitdir`, `info/attributes`, los `.git`
// del árbol y lo que quedó a medias (un rebase con líneas `exec`). Lo que cambió se restaura (o se borra, si es nuevo),
// todo `.git` nuevo se neutraliza (sin las llaves de config que corren algo y sin hooks) y se avisa. Así un
// `.git/commondir` → `../evil` (con un `core.fsmonitor` que correría al siguiente `git status` del usuario, fuera de la
// jaula) no sobrevive. Mientras el comando vive, gitWatch repite la revisión cada pocos segundos (un `git status` de
// fuera, de VS Code o del git de Windows sobre /mnt, puede correr en medio).
//
// Aquí: la búsqueda de `.git` en un árbol (y su caché), dónde está el repositorio de verdad (un worktree tiene un archivo
// `.git` con `gitdir:`), la foto (gitSnapshot), la revisión (gitCheck) y la vigilancia (gitWatch).
import { createHash } from "node:crypto"
import { chmodSync, lstatSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmdirSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync, type Dirent } from "node:fs"
import { lstat, readdir } from "node:fs/promises"
import { dirname, isAbsolute, join, relative, resolve } from "node:path"

/** Carpetas que la búsqueda de `.git` no recorre: dependencias y salidas generadas (grandes y sin repositorios propios).
 * De ellas solo se mira si tienen un `.git` propio: lo que hay más adentro es código que se corre igual (un `.git` ahí
 * no agrega riesgo al de sus scripts). */
export const GIT_WALK_SKIP: string[] = ["node_modules", ".venv", "venv", "__pycache__", "target", ".next", ".nuxt", ".turbo", ".cache", ".gradle", ".mypy_cache", ".pytest_cache"]

export interface GitWalk {
  /** Los `.git` (carpeta, archivo o enlace) encontrados, rutas absolutas, en orden. El de la raíz incluido. */
  found: string[]
  /** La búsqueda se cortó (demasiadas carpetas, demasiado tiempo o demasiado hondo): puede haber más. */
  capped: boolean
  /** Si se cortó, lo que sabe de cada carpeta: `read` (leída entera), `peeked` (solo se miró su `.git`) o `pending`
   * (existía pero no se llegó a leer). Ver seenBefore. */
  covered?: Map<string, "read" | "peeked" | "pending">
}

export interface WalkOptions {
  maxDirs?: number
  maxDepth?: number
  maxMs?: number
}

/** Una búsqueda en curso: la cola de carpetas (a lo ancho), las que solo se miran y lo encontrado. */
interface Walk {
  found: string[]
  capped: boolean
  queue: { dir: string; depth: number }[]
  next: number
  peeks: string[]
  /** Las carpetas leídas. */
  seen: Set<string>
  maxDirs: number
  maxDepth: number
  until: number
}

function startWalk(root: string, o: WalkOptions): Walk {
  return {
    found: [],
    capped: false,
    queue: [{ dir: resolve(root), depth: 0 }],
    next: 0,
    peeks: [],
    seen: new Set(),
    maxDirs: o.maxDirs ?? 100_000,
    maxDepth: o.maxDepth ?? 64,
    until: performance.now() + (o.maxMs ?? 300),
  }
}

function outOfBudget(w: Walk): boolean {
  return w.next >= w.maxDirs || performance.now() > w.until
}

/** Lo que hay en una carpeta leída: sus `.git`, las carpetas que siguen y las que solo se miran. */
function visit(w: Walk, dir: string, depth: number, entries: Dirent[]): void {
  w.seen.add(dir)
  for (const e of entries) {
    const p = join(dir, e.name)
    if (e.name === ".git") {
      w.found.push(p)
      continue
    }
    if (!e.isDirectory()) continue
    if (GIT_WALK_SKIP.includes(e.name)) w.peeks.push(p)
    else if (depth + 1 > w.maxDepth) {
      w.peeks.push(p)
      w.capped = true
    } else w.queue.push({ dir: p, depth: depth + 1 })
  }
}

function finish(w: Walk): GitWalk {
  const walk: GitWalk = { found: [...new Set(w.found)].sort(), capped: w.capped }
  if (w.capped) {
    const m = new Map<string, "read" | "peeked" | "pending">()
    for (const q of w.queue.slice(w.next)) m.set(q.dir, "pending")
    for (const p of w.peeks) m.set(p, "peeked")
    for (const d of w.seen) m.set(d, "read")
    walk.covered = m
  }
  return walk
}

/**
 * ¿Una búsqueda cortada habría visto un `.git` en `g` si ya estaba? Sí si leyó (o miró) su carpeta, o si la carpeta
 * leída más cercana hacia arriba no tenía ese camino (todo lo de abajo es nuevo). No si en el camino hay una carpeta que
 * quedó sin leer (o de la que solo se miró su `.git`).
 */
export function seenBefore(covered: GitWalk["covered"], g: string): boolean {
  if (!covered) return true
  const d = dirname(g)
  for (let x = d; ; x = dirname(x)) {
    const k = covered.get(x)
    if (k === "read") return true
    if (k === "peeked") return x === d
    if (k === "pending") return false
    if (dirname(x) === x) return false
  }
}

/**
 * Los `.git` de un árbol: a lo ancho y solo con los nombres de las carpetas (readdir con tipos: ni un stat por archivo ni
 * lecturas; sin seguir enlaces ni entrar en `.git`). Las carpetas de GIT_WALK_SKIP y las del nivel `maxDepth` no se
 * recorren: solo se mira (un lstat) si tienen su propio `.git`; pasar de `maxDepth` cuenta como `capped`. Hasta
 * `maxDirs` carpetas leídas o `maxMs` milisegundos (por omisión 300); si se corta, `capped`. En /mnt de WSL cada carpeta
 * cuesta ~3 ms: findGitEntriesAsync lee varias a la vez (~7 veces más rápido ahí) y no bloquea.
 */
export function findGitEntries(root: string, o: WalkOptions = {}): GitWalk {
  const w = startWalk(root, o)
  while (w.next < w.queue.length) {
    if (outOfBudget(w)) {
      w.capped = true
      break
    }
    const { dir, depth } = w.queue[w.next++]!
    let entries: Dirent[]
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      continue
    }
    visit(w, dir, depth, entries)
  }
  for (const p of w.peeks) {
    try {
      lstatSync(join(p, ".git"))
      w.found.push(join(p, ".git"))
    } catch {
      // sin .git
    }
  }
  return finish(w)
}

/** findGitEntries con `concurrency` lecturas a la vez (por omisión 16) y sin bloquear (gitSnapshotAsync, gitWatch). */
export async function findGitEntriesAsync(root: string, o: WalkOptions & { concurrency?: number } = {}): Promise<GitWalk> {
  const w = startWalk(root, o)
  const conc = o.concurrency ?? 16
  let active = 0
  let stop = false
  await new Promise<void>((done) => {
    const pump = () => {
      while (!stop && active < conc && w.next < w.queue.length) {
        if (outOfBudget(w)) {
          w.capped = true
          stop = true
          break
        }
        const { dir, depth } = w.queue[w.next++]!
        active++
        readdir(dir, { withFileTypes: true })
          .then(
            (es) => visit(w, dir, depth, es),
            () => {},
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
  await Promise.all(
    w.peeks.map((p) =>
      lstat(join(p, ".git")).then(
        () => w.found.push(join(p, ".git")),
        () => {},
      ),
    ),
  )
  return finish(w)
}

/** Cuánto vale la búsqueda de `.git` anidados de una carpeta (cachedGitEntries). */
export const GIT_WALK_TTL_MS = 60_000

const walks = new Map<string, { at: number; walk: GitWalk }>()

/**
 * findGitEntries con caché por carpeta (GIT_WALK_TTL_MS): en /mnt de WSL recorrer un árbol cuesta cientos de ms y se
 * pagaría en cada comando. `fresh` (el perfil git, que puede clonar) vuelve a buscar. Cada gitSnapshot de una raíz la
 * renueva (la foto de después de un comando del perfil git deja el `.git` recién clonado en la caché) y un `.git` nuevo
 * que encuentra gitCheck (o invalidateGitWalks) la vacía entera.
 */
export function cachedGitEntries(root: string, fresh = false, now = Date.now()): GitWalk {
  const hit = walks.get(root)
  if (!fresh && hit && now - hit.at < GIT_WALK_TTL_MS) return hit.walk
  const walk = findGitEntries(root)
  walks.set(root, { at: now, walk })
  return walk
}

/** Olvida todas las búsquedas guardadas (después de un comando del perfil git, o si apareció un `.git`). */
export function invalidateGitWalks(): void {
  walks.clear()
}

/** La carpeta de git a la que apunta un archivo `.git` (`gitdir: …`, relativa a su carpeta), o null. */
export function gitdirOfFile(file: string, read: (p: string) => string | null = readText): string | null {
  const t = read(file)
  const m = t ? /^gitdir:\s*(.+?)\s*$/m.exec(t) : null
  if (!m) return null
  return isAbsolute(m[1]!) ? resolve(m[1]!) : resolve(dirname(file), m[1]!)
}

/** El contenido de un archivo (UTF-8), o null si no existe o no se puede leer. */
export function readText(p: string): string | null {
  try {
    return readFileSync(p, "utf8")
  } catch {
    return null
  }
}

/** La carpeta común de un repositorio (la de `commondir`, para un worktree; si no, la misma). */
export function commonDirOf(gitDir: string, read: (p: string) => string | null = readText): string {
  const c = read(join(gitDir, "commondir"))?.trim()
  if (!c) return gitDir
  return isAbsolute(c) ? resolve(c) : resolve(gitDir, c)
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

/** Un git de chimp, fuera de la jaula: sin config del sistema ni del usuario, sin terminal, desde `/`, con tope de 5 s. */
function runGit(git: string, args: string[]): { code: number; out: string } {
  try {
    const r = Bun.spawnSync([git, ...args], {
      cwd: "/",
      env: { PATH: "/usr/bin:/bin", HOME: "/", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "ignore",
      timeout: 5000,
    })
    return { code: r.exitCode ?? -1, out: r.stdout?.toString() ?? "" }
  } catch {
    return { code: -1, out: "" }
  }
}

/** Ni hooks ni fsmonitor ni editores para el git de chimp sobre un repositorio (las opciones de `-c` ganan a todo). */
const SAFE_GIT = ["-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null", "-c", "core.editor=true", "-c", "sequence.editor=true", "-c", "core.pager=cat"]

// --- neutralizar un repositorio nuevo ---

/**
 * Las llaves de config (como las da `git config --list`: sección y nombre en minúsculas) que corren un comando, traen otra
 * config o llevan a otro lado: se quitan de todo `.git` nuevo. Lo que escribe un clon (core.bare, remote.*.url,
 * branch.*…) se queda.
 */
export const RISKY_GIT_KEYS: RegExp[] = [
  /^core\.(fsmonitor|hookspath|sshcommand|pager|editor|askpass|gitproxy|alternaterefscommand)$/,
  /^(alias|filter|include|includeif|hook|pager|difftool|mergetool|guitool|instaweb|sendemail|imap|protocol|url)\./,
  /^diff\.external$/,
  /^diff\..+\.(textconv|command)$/,
  /^merge\..+\.driver$/,
  /^credential\.(.+\.)?helper$/,
  /^uploadpack\.packobjectshook$/,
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

function risky(name: string): boolean {
  const n = name.toLowerCase()
  return RISKY_GIT_KEYS.some((re) => re.test(n))
}

/** Más de esto en una config no se quita llave por llave: se aparta la config entera. */
const MAX_RISKY = 50

/** Los nombres de las llaves de un archivo de config (sin seguir includes), o null si git no lo puede leer. */
function configNames(git: string, file: string): string[] | null {
  const r = runGit(git, ["config", "-f", file, "--list", "-z"])
  if (r.code !== 0) return null
  return r.out
    .split("\0")
    .filter(Boolean)
    .map((e) => e.split("\n")[0]!)
}

/** ¿p es root o queda debajo? Solo léxico. */
function within(p: string, root: string): boolean {
  const r = relative(root, p)
  return r === "" || (r !== ".." && !r.startsWith("../") && !isAbsolute(r))
}

/** ¿La ruta de d es la real (sin enlaces en el camino)? Solo entonces se escribe ahí. */
function realDir(d: string): boolean {
  try {
    return realpathSync(d) === d
  } catch {
    return false
  }
}

/** Lo que se le quitaría a una config (sin cambiar nada): las llaves de riesgo, o "aside" si se aparta entera. */
function configPlan(file: string, git: string | null): { kind: "none" | "link" | "aside" | "keys"; keys: string[] } {
  let st
  try {
    st = lstatSync(file)
  } catch {
    return { kind: "none", keys: [] }
  }
  if (!st.isFile()) return { kind: "link", keys: [] }
  const names = git ? configNames(git, file) : null
  if (!names) return { kind: "aside", keys: [] }
  const keys = [...new Set(names.filter(risky))]
  if (keys.length > MAX_RISKY) return { kind: "aside", keys: [] }
  return { kind: keys.length ? "keys" : "none", keys }
}

/** Le quita a una config lo de riesgo (vuelve a leerla: pudo cambiar); si git no puede, la aparta entera. */
function cleanConfig(file: string, git: string | null): void {
  const plan = configPlan(file, git)
  if (plan.kind === "none") return
  if (plan.kind === "link") return unlinkSync(file)
  if (plan.kind === "keys") {
    for (const k of plan.keys) runGit(git!, ["config", "-f", file, "--unset-all", k])
    const left = configPlan(file, git)
    if (left.kind === "none") return
  }
  renameSync(file, `${file}.chimp-disabled`)
}

/** Los hooks de una carpeta de git que no son `*.sample` (los que correrían). */
function liveHooks(gitDir: string): string[] {
  return listDir(join(gitDir, "hooks")).filter((n) => !n.endsWith(".sample"))
}

/** Vacía la carpeta de hooks (un enlace en su lugar se quita). */
function emptyHooks(gitDir: string): void {
  const h = join(gitDir, "hooks")
  let st
  try {
    st = lstatSync(h)
  } catch {
    return
  }
  if (!st.isDirectory()) return unlinkSync(h)
  for (const n of listDir(h)) rmSync(join(h, n), { recursive: true, force: true })
}

/**
 * Lo que hay que hacer para dejar sin peligro una carpeta de git nueva (y, si su commondir lleva a otra carpeta nueva de
 * las permitidas, esa también): las llaves de RISKY_GIT_KEYS de `config` y `config.worktree` (o la config entera aparte
 * si git no la lee), los hooks y un `commondir` que lleve fuera de `allowed`. `notes`: los avisos de detalle.
 */
function neutralizePlan(gitDir: string, ctx: Ctx, rel: (p: string) => string): { notes: string[]; fixes: (() => void)[] } {
  const notes: string[] = []
  const fixes: (() => void)[] = []
  const todo = [gitDir]
  for (let i = 0; i < todo.length && i < 2; i++) {
    const d = todo[i]!
    if (!realDir(d)) {
      notes.push(`${rel(d)}: its path goes through a link; it was not changed`)
      continue
    }
    for (const f of ["config", "config.worktree"]) {
      const file = join(d, f)
      const p = configPlan(file, ctx.git)
      if (p.kind === "link") notes.push(`${rel(file)}: a link; removed`)
      else if (p.kind === "aside") notes.push(`${rel(file)}: git can not read it; moved aside to ${f}.chimp-disabled`)
      else for (const k of p.keys) notes.push(`${rel(file)}: removed ${k}`)
      if (p.kind !== "none") fixes.push(() => cleanConfig(file, ctx.git))
    }
    for (const n of liveHooks(d)) notes.push(`${rel(join(d, "hooks", n))}: removed`)
    fixes.push(() => emptyHooks(d))
    const cfile = join(d, "commondir")
    if (readText(cfile) !== null) {
      const common = realOr(commonDirOf(d))
      if (!ctx.allowed.some((a) => within(common, a))) {
        notes.push(`${rel(cfile)}: led outside the project; removed`)
        fixes.push(() => unlinkSync(cfile))
      } else if (common !== d && !ctx.watched.includes(common) && !todo.includes(common)) todo.push(common)
    }
  }
  return { notes, fixes }
}

interface Ctx {
  git: string | null
  /** Donde un `.git` nuevo puede llevar sin que se lo quite: el proyecto, su carpeta de git y la común. */
  allowed: string[]
  /** Las carpetas de git vigiladas antes (su config es la del usuario: se restaura, no se neutraliza). */
  watched: string[]
}

// --- la foto y la revisión ---

const MAX_FILE = 1 << 20
const MAX_HOOKS = 200
const MAX_MODULES = 50

interface Saved {
  hash: string
  /** El contenido para restaurar (null si pasa de 1 MiB: solo se compara). */
  data: Buffer | null
  mode: number
}

/** Lo que git deja a medias y que un `--continue` del usuario retoma fuera de la jaula. */
const SEQUENCER_STATE = ["rebase-merge", "rebase-apply", "sequencer"]
const TODO_FILE: Record<string, string> = { "rebase-merge": "git-rebase-todo", "rebase-apply": "git-rebase-todo", sequencer: "todo" }

export interface GitState {
  project: string
  /** El `.git` del proyecto (carpeta, archivo o enlace) y la carpeta de git real a la que lleva (null sin repositorio). */
  dotGit: string
  gitDir: string | null
  /** La carpeta común (la misma que gitDir fuera de un worktree), real; null sin repositorio. */
  commonDir: string | null
  /** Archivos vigilados (ruta absoluta → contenido, o null si no existía): config, config.worktree, commondir, gitdir,
   * info/attributes (de la carpeta de git, de la común, de cada worktree y de cada submódulo). */
  files: Map<string, Saved | null>
  /** Las carpetas de hooks (ruta → nombre → contenido); los `*.sample` no cuentan (git nunca los corre). */
  hooks: Map<string, Map<string, Saved>>
  /** Las carpetas de git vigiladas (watchedGitDirs). */
  dirs: string[]
  /** Los `.git` del árbol del proyecto (findGitEntries) y qué es cada uno (carpeta, archivo con su hash o enlace con su
   * destino): uno cambiado por otro cuenta como nuevo. */
  gitEntries: string[]
  entryIds: Map<string, string>
  capped: boolean
  /** Si la búsqueda se cortó, lo que vio de cada carpeta (GitWalk.covered); null: todo. */
  covered: GitWalk["covered"] | null
  /** Qué era el `.git` del proyecto (entryId; `gone` si no había), aunque la búsqueda no llegara a la raíz. */
  rootId: string
  /** Lo que quedó a medias en la carpeta de git (rebase-merge, rebase-apply, sequencer) → sus líneas `exec`. */
  sequencer: Map<string, string[]>
}

function save(p: string): Saved | null {
  try {
    const st = lstatSync(p)
    if (!st.isFile()) return { hash: `not a file (${st.isSymbolicLink() ? "link" : "other"})`, data: null, mode: 0 }
    const data = readFileSync(p)
    return { hash: createHash("sha256").update(data).digest("hex"), data: data.length <= MAX_FILE ? data : null, mode: st.mode & 0o777 }
  } catch {
    return null
  }
}

function listDir(p: string): string[] {
  try {
    return readdirSync(p).sort()
  } catch {
    return []
  }
}

function realOr(p: string): string {
  try {
    return realpathSync(p)
  } catch {
    return resolve(p)
  }
}

/** Qué es un `.git` (sin seguir enlaces): `dir:<inodo>`, `file:<hash>`, `link:<destino>`, `other` o `gone`. */
function entryId(p: string): string {
  try {
    const st = lstatSync(p)
    if (st.isSymbolicLink()) return `link:${readlinkSync(p)}`
    if (st.isDirectory()) return `dir:${st.dev}:${st.ino}`
    if (st.isFile()) return `file:${save(p)?.hash ?? ""}`
    return "other"
  } catch {
    return "gone"
  }
}

/** Las carpetas de git de los submódulos (debajo de `modules/`, las que tienen HEAD), hasta MAX_MODULES. */
function moduleDirs(gitDir: string): string[] {
  const out: string[] = []
  const walk = (dir: string, depth: number) => {
    if (out.length >= MAX_MODULES || depth > 6) return
    for (const n of listDir(dir)) {
      const p = join(dir, n)
      let st
      try {
        st = lstatSync(p)
      } catch {
        continue
      }
      if (!st.isDirectory()) continue
      if (save(join(p, "HEAD"))) {
        out.push(p)
        walk(join(p, "modules"), depth + 1)
      } else walk(p, depth + 1)
    }
  }
  walk(join(gitDir, "modules"), 0)
  return out
}

/** Las carpetas de git que se vigilan: la del proyecto, la común (worktree), las de sus worktrees y submódulos. */
export function watchedGitDirs(gitDir: string): string[] {
  const common = realOr(commonDirOf(gitDir))
  const dirs = [gitDir]
  if (common !== gitDir) dirs.push(common)
  for (const base of [...dirs]) {
    for (const w of listDir(join(base, "worktrees"))) dirs.push(join(base, "worktrees", w))
    dirs.push(...moduleDirs(base))
  }
  return [...new Set(dirs)]
}

/** Los hooks de una carpeta (sin los `*.sample`), hasta MAX_HOOKS. */
function hookFiles(h: string): Map<string, Saved> {
  const m = new Map<string, Saved>()
  for (const n of listDir(h).filter((n) => !n.endsWith(".sample")).slice(0, MAX_HOOKS)) {
    const s = save(join(h, n))
    if (s) m.set(n, s)
  }
  return m
}

/** Las líneas `exec`/`x` de una lista de tareas de git. */
function execLines(todo: string | null): string[] {
  return (todo ?? "")
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => /^(exec|x)(\s|$)/.test(l))
}

/** Lo que quedó a medias en una carpeta de git → las líneas `exec` de su lista de tareas. */
function sequencerState(gitDir: string | null): Map<string, string[]> {
  const m = new Map<string, string[]>()
  if (!gitDir) return m
  for (const n of SEQUENCER_STATE) {
    try {
      lstatSync(join(gitDir, n))
    } catch {
      continue
    }
    m.set(n, execLines(readText(join(gitDir, n, TODO_FILE[n]!))))
  }
  return m
}

/** La carpeta de git a la que lleva el `.git` del proyecto, siguiendo enlaces (como bwrap: statKind y realPath). */
function gitDirOf(dotGit: string): string | null {
  try {
    const st = statSync(dotGit)
    if (st.isDirectory()) return realOr(dotGit)
    if (st.isFile()) {
      const g = gitdirOfFile(dotGit)
      return g ? realOr(g) : null
    }
  } catch {
    // no existe (o un enlace roto)
  }
  return null
}

const WATCHED_FILES = ["config", "config.worktree", "commondir", "gitdir", "info/attributes"]

/**
 * La foto de lo que se vigila del git del proyecto (acotada; nunca sigue enlaces al leer, salvo el `.git` del proyecto,
 * que se clasifica por su destino como lo monta bwrap). `maxMs`: el tope de la búsqueda de `.git` en el árbol (por
 * omisión 300 ms). Renueva la búsqueda guardada de la raíz (cachedGitEntries): tomada justo antes de bwrapArgs, la jaula
 * no vuelve a recorrer el árbol. En /mnt, mejor gitSnapshotAsync.
 */
export function gitSnapshot(project: string, o: WalkOptions = {}): GitState {
  const root = realOr(resolve(project))
  return snapshotOf(root, findGitEntries(root, o))
}

/** gitSnapshot con la búsqueda en paralelo y sin bloquear (lo que bash.ts usa antes y después de cada comando). */
export async function gitSnapshotAsync(project: string, o: WalkOptions = {}): Promise<GitState> {
  const root = realOr(resolve(project))
  return snapshotOf(root, await findGitEntriesAsync(root, o))
}

function snapshotOf(root: string, walk: GitWalk): GitState {
  const dotGit = join(root, ".git")
  const gitDir = gitDirOf(dotGit)
  const files = new Map<string, Saved | null>()
  const hooks = new Map<string, Map<string, Saved>>()
  const dirs = gitDir ? watchedGitDirs(gitDir) : []
  for (const d of dirs) {
    for (const f of WATCHED_FILES) files.set(join(d, f), save(join(d, f)))
    const h = join(d, "hooks")
    hooks.set(h, hookFiles(h))
  }
  if (walk.capped) walks.delete(root)
  else walks.set(root, { at: Date.now(), walk })
  const entryIds = new Map(walk.found.map((g) => [g, entryId(g)] as const))
  return {
    project: root,
    dotGit,
    gitDir,
    commonDir: gitDir ? realOr(commonDirOf(gitDir)) : null,
    files,
    hooks,
    dirs,
    gitEntries: walk.found,
    entryIds,
    capped: walk.capped,
    covered: walk.covered ?? null,
    rootId: entryId(dotGit),
    sequencer: sequencerState(gitDir),
  }
}

/** Deja p como estaba: lo borra (si no existía) o lo reescribe con su contenido y permisos. Un enlace se quita primero. */
function putBack(p: string, s: Saved | null): void {
  if (!realDir(dirname(p))) return
  try {
    const st = lstatSync(p)
    if (st.isDirectory()) rmSync(p, { recursive: true, force: true })
    else unlinkSync(p)
  } catch {
    // no existe
  }
  if (!s?.data) return
  writeFileSync(p, s.data, { flag: "wx", mode: s.mode || 0o644 })
  chmodSync(p, s.mode || 0o644)
}

/** Termina lo que quedó a medias con el git del sistema (`--quit`: HEAD y los archivos se quedan como están; un autostash
 * va a la lista de stash); lo que siga ahí se borra. */
function quitSequencer(gitDir: string, project: string, git: string | null): void {
  const left = () => SEQUENCER_STATE.filter((n) => entryId(join(gitDir, n)) !== "gone")
  if (git) {
    const base = [`--git-dir=${gitDir}`, `--work-tree=${project}`, ...SAFE_GIT]
    for (const cmd of ["rebase", "am", "cherry-pick", "revert"]) {
      if (left().length === 0) break
      runGit(git, [...base, cmd, "--quit"])
    }
  }
  for (const n of left()) rmSync(join(gitDir, n), { recursive: true, force: true })
}

/**
 * Compara dos fotos (antes y después de un comando). `problems`: lo que cambió, en inglés (va al modelo y al usuario).
 * `restore()` deshace lo que se puede: config, config.worktree, info/attributes y hooks vuelven a su contenido;
 * commondir/gitdir nuevos se borran y los cambiados se restauran; un `.git` enlace cambiado vuelve a su destino; todo
 * `.git` nuevo (carpeta, o el destino de un archivo/enlace dentro del proyecto) y toda carpeta de git nueva debajo de la
 * del proyecto (un submódulo, un worktree) se neutraliza (neutralizePlan); un archivo o enlace `.git` nuevo que lleva fuera
 * del proyecto (o a nada) se borra; un rebase/cherry-pick/revert que apareció (o ganó líneas `exec`) se termina con
 * `--quit`. Una búsqueda cortada (antes o después) se avisa; si la de antes se cortó, un `.git` donde no llegó no se toca
 * (podría ser un repositorio del usuario: seenBefore). No escribe donde el camino pasa por un enlace (lo avisa).
 *
 * `during` (gitWatch, mientras el comando vive): ni lo que quedó a medias (es del comando en curso) ni la carpeta vacía
 * que la jaula monta en un proyecto sin `.git` (es su punto de montaje: quitarla le abriría `git init`). `git`: el git
 * del sistema para leer y limpiar configs (por omisión systemGit(); null: las configs de riesgo se apartan enteras).
 */
export function gitCheck(before: GitState, after: GitState, o: { during?: boolean; git?: string | null } = {}): { problems: string[]; restore: () => void } {
  const problems: string[] = []
  const fixes: (() => void)[] = []
  const ctx: Ctx = {
    git: o.git === undefined ? systemGit() : o.git,
    allowed: [before.project, before.gitDir, before.commonDir].filter((x): x is string => !!x),
    watched: before.dirs,
  }
  const rel = (p: string) => {
    const r = relative(before.project, p)
    return r && !r.startsWith("..") && !isAbsolute(r) ? r : p
  }
  // la carpeta vacía que la jaula monta sobre el `.git` que el proyecto no tenía (bwrap la deja afuera)
  const rootWas = before.rootId
  const rootNow = entryId(after.dotGit)
  const placeholder = rootWas === "gone" && rootNow.startsWith("dir:") && listDir(after.dotGit).length === 0
  if (placeholder && !o.during) fixes.push(() => rmdirSync(after.dotGit))
  const rootNew = rootWas === "gone" && rootNow !== "gone"
  if (before.gitDir !== after.gitDir && !placeholder && !rootNew)
    problems.push(`the project's .git now leads to ${after.gitDir ?? "nothing"} (it was ${before.gitDir ?? "nothing"})`)
  const fix = (p: string, s: Saved | null, what: string, done = "restored") => {
    if (!realDir(dirname(p))) {
      problems.push(`${what}; it could not be restored (${dirname(p)} is a link)`)
      return
    }
    if (s && !s.data) {
      problems.push(`${what}; it could not be restored (too big to keep a copy)`)
      return
    }
    problems.push(`${what} (${done})`)
    fixes.push(() => putBack(p, s))
  }
  const same = (a: Saved | null | undefined, b: Saved | null | undefined) => (a?.hash ?? null) === (b?.hash ?? null)
  // solo lo que se vigilaba ANTES: lo que la foto de después agrega (la carpeta común a la que lleva un commondir nuevo,
  // un submódulo o un worktree recién creados) no se restaura (podría ser de otro repositorio del usuario; lo nuevo debajo
  // de la carpeta de git del proyecto se neutraliza más abajo). Lo de antes que la de después ya no ve se lee ahora
  const files = new Map<string, Saved | null>()
  for (const p of before.files.keys()) files.set(p, after.files.has(p) ? after.files.get(p)! : save(p))
  const hooks = new Map<string, Map<string, Saved>>()
  for (const h of before.hooks.keys()) hooks.set(h, after.hooks.get(h) ?? hookFiles(h))
  for (const [p, now] of files) {
    const was = before.files.get(p) ?? null
    if (same(was, now)) continue
    const name = p.split("/").pop()!
    if (!was && (name === "commondir" || name === "gitdir")) fix(p, null, `new ${rel(p)}`, "deleted")
    else fix(p, was, `${rel(p)} changed`)
  }
  for (const [h, now] of hooks) {
    const was = before.hooks.get(h) ?? new Map<string, Saved>()
    for (const [n, s] of now) {
      if (same(was.get(n), s)) continue
      const p = join(h, n)
      if (was.has(n)) fix(p, was.get(n)!, `hook ${rel(p)} changed`)
      else fix(p, null, `new hook ${rel(p)}`, "deleted")
    }
    for (const [n, s] of was) if (!now.has(n)) fix(join(h, n), s, `hook ${rel(join(h, n))} was removed`)
  }

  // los `.git` nuevos (o cambiados por otro) del árbol
  const neutralize = (d: string, head: string) => {
    const plan = neutralizePlan(d, ctx, rel)
    problems.push(head, ...plan.notes)
    fixes.push(...plan.fixes)
  }
  let fresh = false
  for (const g of after.gitEntries) {
    const was = g === before.dotGit ? rootWas : before.entryIds.get(g)
    const now = after.entryIds.get(g) ?? entryId(g)
    if (was === now || now === "gone" || (g === after.dotGit && placeholder)) continue
    // la búsqueda de antes se cortó sin ver esa carpeta: no se sabe si es nuevo (podría ser un repositorio del usuario);
    // se avisa con el corte, sin tocarlo
    if (was === undefined && !seenBefore(before.covered ?? undefined, g)) continue
    fresh = true
    // un enlace que ya estaba y cambió: vuelve a su destino (si ahora es una carpeta, se neutraliza)
    if (was?.startsWith("link:") && !now.startsWith("dir:")) {
      const target = was.slice(5)
      problems.push(`${rel(g)} was a link to ${target} and was changed (restored)`)
      if (realDir(dirname(g)))
        fixes.push(() => {
          unlinkSync(g)
          symlinkSync(target, g)
        })
      continue
    }
    if (now.startsWith("dir:")) {
      neutralize(g, `new ${rel(g)}: neutralized (risky git settings and hooks removed; check it before running git there)`)
      continue
    }
    // un archivo (`gitdir: …`) o un enlace nuevo: se neutraliza su destino si queda dentro del proyecto (y no es una
    // carpeta ya vigilada); si lleva fuera o a nada, se borra
    const t = now.startsWith("link:") ? realOr(g) : gitdirOfFile(g)
    const target = t ? realOr(t) : null
    let isDir = false
    try {
      isDir = !!target && statSync(target).isDirectory()
    } catch {
      isDir = false
    }
    if (target && isDir && ctx.allowed.some((a) => within(target, a))) {
      if (ctx.watched.includes(target)) problems.push(`new ${rel(g)}: it leads to ${rel(target)}, which chimp already watches`)
      else neutralize(target, `new ${rel(g)}: neutralized (risky git settings and hooks removed; check it before running git there)`)
      continue
    }
    problems.push(`new ${rel(g)} led to ${target ?? "nothing"} (outside the project, or missing): removed`)
    if (realDir(dirname(g))) fixes.push(() => unlinkSync(g))
  }
  // las carpetas de git nuevas debajo de la del proyecto (un submódulo o un worktree agregados)
  if (before.gitDir && after.gitDir === before.gitDir) {
    for (const d of after.dirs) {
      if (before.dirs.includes(d) || !ctx.allowed.some((a) => a !== before.project && within(d, a))) continue
      fresh = true
      neutralize(d, `new git folder ${rel(d)}: neutralized (risky git settings and hooks removed)`)
    }
  }
  if (fresh) invalidateGitWalks()
  if (before.capped || after.capped) problems.push("the search for new .git folders stopped early (a big tree or a slow disk): a new one deeper down could have been missed")

  // un rebase, cherry-pick o revert que quedó a medias: un `--continue` del usuario correría sus pasos fuera de la jaula
  if (!o.during && before.gitDir) {
    const gd = before.gitDir
    const now = after.gitDir === gd ? after.sequencer : sequencerState(gd)
    const why = "(a rebase, cherry-pick or revert left in progress, with steps that could run commands): chimp quit it (HEAD and the files stay as they are)"
    let quit = false
    for (const [n, lines] of now) {
      const was = before.sequencer.get(n)
      if (!was) problems.push(`${rel(join(gd, n))} appeared ${why}`)
      else if (lines.some((l) => !was.includes(l))) problems.push(`${rel(join(gd, n))} got new exec lines ${why}`)
      else continue
      quit = true
    }
    if (quit) fixes.push(() => quitSequencer(gd, before.project, ctx.git))
  }
  return {
    problems,
    restore: () => {
      for (const f of fixes) {
        try {
          f()
        } catch {
          // de mejor esfuerzo: el aviso ya está en problems
        }
      }
    },
  }
}

export interface GitWatch {
  /** Una revisión ahora (gitCheck con `during` y su restore): los avisos que no se habían dado. */
  tick: () => Promise<string[]>
  /** Deja de vigilar (espera la revisión en curso, para que nada se restaure después); todos los avisos dados, sin
   * repetir. Después va el gitCheck final. */
  stop: () => Promise<string[]>
}

/**
 * Mientras un comando de la jaula vive, cada `intervalMs` (bash.ts: ~2 s) la misma revisión que al final (gitCheck con
 * `during`, contra la foto de antes, con gitSnapshotAsync: no bloquea) y su restore: un `.git` plantado se neutraliza
 * antes de que un git de fuera (VS Code, el git de Windows sobre /mnt) lo lea, y lo que cambió se restaura. Una
 * revisión no empieza si la anterior sigue. Cada aviso sale una vez.
 */
export function gitWatch(project: string, before: GitState, intervalMs = 2000, o: { git?: string | null } = {}): GitWatch {
  const seen = new Set<string>()
  const all: string[] = []
  let running: Promise<string[]> | null = null
  const once = async () => {
    const c = gitCheck(before, await gitSnapshotAsync(project), { during: true, git: o.git })
    c.restore()
    const out = c.problems.filter((p) => !seen.has(p))
    for (const p of out) {
      seen.add(p)
      all.push(p)
    }
    return out
  }
  const tick = () => {
    running ??= once().finally(() => {
      running = null
    })
    return running
  }
  const timer = setInterval(() => {
    if (!running)
      tick().catch(() => {
        // de mejor esfuerzo: la revisión del final vuelve a mirar
      })
  }, intervalMs)
  timer.unref?.()
  return {
    tick,
    stop: async () => {
      clearInterval(timer)
      await running?.catch(() => [])
      return all
    },
  }
}
