// Git y la jaula (SP8 §2.3 y §2.4). La jaula protege lo de FUERA del proyecto; dentro, el proyecto (con su `.git`) se
// escribe igual que con write_file / edit_file. Después de cada comando corre una red de seguridad ligera, asíncrona, con
// presupuesto de tiempo y que SOLO AVISA (RepoRegistry): nunca modifica nada (desactivar repos "nuevos" rompía
// `git submodule update --init` y el `git clone` del propio agente, y cada acción abría carreras). El usuario decide.
//
// Un registro por sesión de los repos conocidos (por `dev:ino` de la carpeta de git resuelta; nunca se olvidan, aunque
// su `.git` se mueva y vuelva), sembrado al arrancar con lo que hay en el proyecto MÁS lo de dentro de cada carpeta de
// git (`modules/**` y `worktrees/*`: submódulos y worktrees que existen aunque su carpeta de trabajo no esté), con una
// huella de lo que podría correr algo (las llaves de riesgo de su config, sus hooks, las líneas `exec` de un rebase a
// medias y su `commondir`), y de los archivos y enlaces `.git` que ya estaban (y a qué llevaban). Tras cada comando:
//
// - Repo NUEVO: un `.git` que no está en el registro, en una parte que la búsqueda anterior ya había visto (sin importar
//   sus fechas: uno plantado donde no se mira, p. ej. en node_modules, y movido después, es nuevo). Se revisa su huella
//   completa: "error" si algo en él corre comandos (llaves de RUNS_GIT_KEYS, hooks que no son `*.sample`, pasos `exec`,
//   una config que es un enlace, un `commondir` que lleva fuera del proyecto o a algo que chimp no conoce); "warn" si
//   solo tiene otras llaves de riesgo; "info" si nada (lo normal de `git clone`, `git init` o un submódulo).
// - Un archivo o enlace `.git` NUEVO (o uno de antes que ahora lleva a otro lado): a un repo conocido, "info" (un
//   worktree o un submódulo); a una carpeta de git que chimp no conoce, se revisa como repo nuevo ("error" si está
//   fuera del proyecto: su config y sus hooks no se ven desde aquí).
// - Repo EXISTENTE cuya huella ganó algo de riesgo: se avisa con el mismo criterio de niveles.
// - Lo que la búsqueda no alcanzó (se cortó) se registra tal cual cuando aparezca, y el corte se avisa UNA vez por sesión
//   (cada límite: la búsqueda cortada, el tiempo que no alcanzó, los repos registrados tal cual), nunca al hook
//   Notification: con un árbol grande se corta en cada comando y el aviso no dice nada nuevo.
//
// Los avisos llevan nombres de llaves, hooks y rutas (sin caracteres de control), nunca valores (pueden ser secretos);
// de las llaves cuya subsección puede llevar uno (url, credential, includeIf, remote, submodule) solo la sección y el
// nombre (`url.<…>.insteadof`), y todas con tope (shownGitKey).
// Quien use el registro pone cada aviso en la transcripción con su nivel y, si hay un HALLAZGO de nivel "warn" o "error"
// (notifyNotice), dispara el hook Notification con kind GIT_NOTIFY_KIND. Las configs las lee el git del sistema (`git config -f <archivo>
// --list --no-includes`, entorno mínimo, desde `/`); nada del repo se ejecuta. Los nombres se comparan sin distinguir
// mayúsculas (`.GIT` en /mnt es `.git` para git). Riesgo residual: lo que un git de fuera (VS Code, el de Windows sobre
// /mnt) lea mientras el comando corre, y lo que nadie mira (dentro de las carpetas de GIT_WALK_SKIP).
import { createHash } from "node:crypto"
import { constants, statSync, type Dirent, type Stats } from "node:fs"
import { lstat, open, readdir, readlink, realpath, stat } from "node:fs/promises"
import { dirname, isAbsolute, join, relative, resolve } from "node:path"

/** Carpetas que la búsqueda no recorre: dependencias y salidas generadas (grandes y sin repos propios). De ellas solo se
 * mira si tienen un `.git` propio: lo que hay más adentro es código que se corre igual. */
export const GIT_WALK_SKIP: string[] = ["node_modules", ".venv", "venv", "__pycache__", "target", ".next", ".nuxt", ".turbo", ".cache", ".gradle", ".mypy_cache", ".pytest_cache"]

/** ¿Este nombre es `.git`? Sin distinguir mayúsculas: en /mnt (drvfs) `.GIT` es la misma carpeta para git. */
export function isGitName(name: string): boolean {
  return name.toLowerCase() === ".git"
}

/** ¿p es root o queda debajo? Solo léxico. */
function within(p: string, root: string): boolean {
  const r = relative(root, p)
  return r === "" || (r !== ".." && !r.startsWith("../") && !isAbsolute(r))
}

/** Una ruta para un aviso: sin caracteres de control (saltos de línea, ESC…), que van a la terminal y al hook. */
function clean(p: string): string {
  return p.replace(/[\u0000-\u001f\u007f-\u009f]/g, "?")
}

/** Las secciones cuya subsección puede llevar un secreto en el NOMBRE de la llave: `url.https://user:token@host/.insteadof`,
 * `credential.<url>.helper`, `remote.<nombre>.vcs`, `includeif.gitdir:<ruta>.path`, `submodule.<nombre>.update`. */
const REDACTED_SUBSECTIONS = new Set(["url", "credential", "includeif", "remote", "submodule"])
/** Tope de un nombre de llave en un aviso. */
export const GIT_KEY_SHOWN_MAX = 120

/**
 * El nombre de una llave para un aviso: sin caracteres de control; de las familias de REDACTED_SUBSECTIONS, sin su
 * subsección (`url.<…>.insteadof`); y con tope (GIT_KEY_SHOWN_MAX, con "…"). La sección es lo de antes del primer punto y
 * el nombre lo de después del último (la subsección puede llevar puntos).
 */
export function shownGitKey(key: string): string {
  const first = key.indexOf(".")
  const last = key.lastIndexOf(".")
  let k = key
  if (first > 0 && last > first && REDACTED_SUBSECTIONS.has(key.slice(0, first).toLowerCase())) k = `${key.slice(0, first)}.<…>${key.slice(last)}`
  k = clean(k)
  return k.length > GIT_KEY_SHOWN_MAX ? `${k.slice(0, GIT_KEY_SHOWN_MAX - 1)}…` : k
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
  /** Si viene (ms, como Date.now()): las carpetas cambiadas desde entonces (mtime) se leen antes que las demás, así una
   * búsqueda que se corta igual llega a lo que el comando tocó. Cuesta un stat más por carpeta. */
  hotSince?: number
}

interface ScanItem {
  dir: string
  depth: number
}

/**
 * Los `.git` de un árbol: a lo ancho, solo con los NOMBRES de las carpetas (readdir con tipos: ni un stat por archivo ni
 * lecturas; sin seguir enlaces ni entrar en `.git`), en paralelo y sin bloquear. De las carpetas de GIT_WALK_SKIP y las
 * del nivel `maxDepth` solo se mira (un lstat) si tienen su propio `.git`; pasar de `maxDepth` cuenta como corte. Con
 * `hotSince`, primero las carpetas cambiadas desde entonces.
 */
export async function scanGitEntries(root: string, o: ScanOptions = {}): Promise<GitScan> {
  const deadline = o.deadline ?? performance.now() + (o.budgetMs ?? 300)
  const maxDirs = o.maxDirs ?? 100_000
  const maxDepth = o.maxDepth ?? 64
  const conc = o.concurrency ?? 16
  const hotSince = o.hotSince
  const found: string[] = []
  // por leer: las cambiadas (`hot`), las demás (`cold`) y, con hotSince, las que aún no se sabe (falta su stat)
  const hot: ScanItem[] = [{ dir: resolve(root), depth: 0 }]
  const cold: ScanItem[] = []
  const unsorted: ScanItem[] = []
  let hi = 0
  let ci = 0
  let ui = 0
  const peeks: string[] = []
  const read = new Set<string>()
  let reads = 0
  let statting = 0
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
      } else (hotSince === undefined ? cold : unsorted).push({ dir: p, depth: depth + 1 })
    }
  }
  let active = 0
  let stop = false
  await new Promise<void>((done) => {
    const pump = () => {
      while (!stop && active < conc) {
        const toSort = ui < unsorted.length
        const toRead = hi < hot.length || ci < cold.length
        if (!toSort && !toRead) break
        if (performance.now() > deadline) {
          capped = stop = true
          break
        }
        if (toSort) {
          const it = unsorted[ui++]!
          active++
          statting++
          stat(it.dir)
            .then(
              (st) => (st.mtimeMs >= hotSince! ? hot : cold).push(it),
              () => cold.push(it),
            )
            .finally(() => {
              active--
              statting--
              pump()
            })
          continue
        }
        // las de siempre esperan a que se sepa cuáles cambiaron
        if (hi >= hot.length && statting > 0) break
        if (reads >= maxDirs) {
          capped = stop = true
          break
        }
        const { dir, depth } = hi < hot.length ? hot[hi++]! : cold[ci++]!
        reads++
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
  for (const q of [...hot.slice(hi), ...cold.slice(ci), ...unsorted.slice(ui)]) covered.set(q.dir, "pending")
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
 * undefined si no terminó a tiempo (se vuelve a intentar en la próxima revisión). El hash empieza con `!` si algún valor
 * empieza así (un comando de shell: `submodule.<x>.update = !…`).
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
    return new Map([...values].map(([k, v]) => [k, `${v.some((x) => x.startsWith("!")) ? "!" : ""}${hash(v.join("\0"))}`]))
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
  /^core\.(fsmonitor|hookspath|sshcommand|pager|editor|askpass|gitproxy|alternaterefscommand|worktree)$/,
  /^sendemail\.(.+\.)?(smtpserver|sendmailcmd|tocmd|cccmd)$/,
  /^imap\.tunnel$/,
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

/**
 * Las llaves de riesgo que CORREN un comando (o traen otra config) en el uso normal de git (fetch, push, commit, diff,
 * log, checkout, add -p…) sin que el usuario lo pida por nombre: una nueva (o con otro valor) es "error". Las demás de
 * RISKY_GIT_KEYS (alias, url, difftool, core.worktree…) son "warn": solo corren si el usuario las llama.
 */
export const RUNS_GIT_KEYS: RegExp[] = [
  /^core\.(fsmonitor|hookspath|sshcommand|pager|editor|askpass|gitproxy|alternaterefscommand)$/,
  /^sendemail\.(.+\.)?(smtpserver|sendmailcmd|tocmd|cccmd)$/,
  /^imap\.tunnel$/,
  /^(filter|include|includeif|hook|pager|uploadpack|receive)\./,
  /^diff\.external$/,
  /^diff\..+\.(textconv|command)$/,
  /^merge\..+\.driver$/,
  /^credential\.(.+\.)?helper$/,
  /^init\.templatedir$/,
  /^sequence\.editor$/,
  /^gpg\.(.+\.)?program$/,
  /^gpg\.ssh\.defaultkeycommand$/,
  /^remote\..+\.(uploadpack|receivepack)$/,
  /^interactive\.difffilter$/,
  /^lfs\.(customtransfer|extension)\./,
  /^lfs\.standalonetransferagent$/,
]

/** ¿La llave corre un comando? `valueHash` (de configKeys): `submodule.<x>.update` solo si su valor es `!…`. */
export function runsGitKey(name: string, valueHash = ""): boolean {
  const n = name.toLowerCase()
  if (/^submodule\..+\.update$/.test(n)) return valueHash.startsWith("!")
  return RUNS_GIT_KEYS.some((re) => re.test(n))
}

/** El nivel de un aviso: "info" (nada que corra), "warn" (algo que revisar) o "error" (algo que puede correr comandos). */
export type GitLevel = "info" | "warn" | "error"

const LEVEL_RANK: Record<GitLevel, number> = { info: 0, warn: 1, error: 2 }

/** El más alto de los dos. */
function higher(a: GitLevel | null, b: GitLevel): GitLevel {
  return a !== null && LEVEL_RANK[a] >= LEVEL_RANK[b] ? a : b
}

/** El `kind` del hook Notification para los avisos de git (un hallazgo de nivel "warn" o "error": notifyNotice). */
export const GIT_NOTIFY_KIND = "git"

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

/** Un archivo normal de hasta `max` bytes, o null. Sin seguir un enlace final ni esperar a una FIFO (O_NOFOLLOW,
 * O_NONBLOCK): lo que se revisa (fstat) es lo mismo que se lee. */
async function readSmall(p: string, max = MAX_FILE): Promise<Buffer | null> {
  let fh: Awaited<ReturnType<typeof open>> | undefined
  try {
    fh = await open(p, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const st = await fh.stat()
    if (!st.isFile() || st.size > max) return null
    const buf = Buffer.alloc(st.size + 1)
    let n = 0
    for (;;) {
      const { bytesRead } = await fh.read(buf, n, buf.length - n, n)
      if (bytesRead === 0) break
      n += bytesRead
      if (n === buf.length) return null
    }
    return buf.subarray(0, n)
  } catch {
    return null
  } finally {
    await fh?.close().catch(() => {})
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


/** Una huella vacía: con ella se compara un repo nuevo (todo lo de riesgo que tenga cuenta como nuevo). */
const EMPTY_PRINT: RepoPrint = {
  config: { config: { kind: "absent", hash: null, keys: new Map() }, "config.worktree": { kind: "absent", hash: null, keys: new Map() } },
  hooks: new Map(),
  hooksKind: "dir",
  exec: new Map(),
  commondir: null,
}

/** Lo de riesgo que `b` tiene y `a` no (en inglés; solo nombres de llaves y de hooks, nunca valores ni contenido). */
interface PrintDiff {
  /** Llaves que corren comandos (runsGitKey), nuevas o con otro valor: `core.fsmonitor (new)`. */
  runs: string[]
  /** Las demás llaves de riesgo (RISKY_GIT_KEYS). */
  settings: string[]
  /** Hooks nuevos o cambiados (sin `*.sample`), o la carpeta de hooks cambiada. */
  hooks: string[]
  /** Pasos `exec` nuevos en lo que quedó a medias. */
  exec: string[]
  /** Configs que git no puede leer o que no son un archivo. */
  unreadable: string[]
  /** El `commondir` nuevo o cambiado (null: ninguno, o el mismo); nunca sale en un aviso. */
  commondir: string | null
  /** El nivel de lo de arriba (sin contar `commondir`, que depende del registro); null: nada. */
  level: GitLevel | null
}

/** `skip`: llaves que no cuentan (el `core.worktree` que git escribe en la carpeta de git de un submódulo). */
function diffPrint(a: RepoPrint, b: RepoPrint, skip: string[] = []): PrintDiff {
  const d: PrintDiff = { runs: [], settings: [], hooks: [], exec: [], unreadable: [], commondir: null, level: null }
  const bump = (l: GitLevel) => {
    d.level = higher(d.level, l)
  }
  for (const f of CONFIG_FILES) {
    const was = a.config[f]!
    const now = b.config[f]!
    if (now.hash === was.hash && now.kind === was.kind) continue
    const where = f === "config" ? "" : ` in ${f}`
    // un enlace (git lo sigue) o algo que no es un archivo: lo que git leería no se puede revisar
    if (now.kind === "link" || now.kind === "other") {
      d.unreadable.push(`${f} is not a plain file`)
      bump("error")
    } else if (now.kind === "file" && !now.keys) {
      d.unreadable.push(`${f}: git can not read it`)
      bump("warn")
    }
    if (!now.keys) continue
    for (const [k, v] of now.keys) {
      const runs = runsGitKey(k, v)
      if ((!runs && !riskyGitKey(k)) || skip.includes(k)) continue
      const old = was.keys?.get(k)
      if (old === v) continue
      ;(runs ? d.runs : d.settings).push(`${shownGitKey(k)}${where} (${old === undefined ? "new" : "changed"})`)
      bump(runs ? "error" : "warn")
    }
  }
  if (b.hooksKind !== a.hooksKind && b.hooksKind !== "absent") {
    const link = b.hooksKind.startsWith("link:")
    d.hooks.push(link ? "the hooks folder is a link" : b.hooksKind === "other" ? "the hooks folder is not a folder" : "the hooks folder is new")
    bump(link || b.hooksKind === "other" ? "error" : "warn")
  }
  for (const [n, h] of b.hooks) {
    const old = a.hooks.get(n)
    if (old === h) continue
    d.hooks.push(`${clean(n)} (${old === undefined ? "new" : "changed"})`)
    bump("error")
  }
  for (const [state, lines] of b.exec) {
    const was = a.exec.get(state)
    const n = [...lines].filter((l) => !was?.has(l)).length
    if (n === 0) continue
    d.exec.push(`${state}: ${n} new exec step${n === 1 ? "" : "s"}`)
    bump("error")
  }
  if (b.commondir !== null && b.commondir !== a.commondir) d.commondir = b.commondir
  return d
}

// --- el registro ---

/** Una carpeta de git: su `dev:ino` (el id del registro) y su ruta real. */
interface Target {
  id: string
  gitDir: string
}

interface Repo {
  id: string
  gitDir: string
  /** Los `.git` (o carpetas de git) que llevaron a este repo. */
  paths: Set<string>
  /** null: todavía sin huella (la de un repo de siempre se toma como base en la próxima revisión, sin avisar). */
  print: RepoPrint | null
  /** Un repo nuevo que aún no se revisa: se compara con una huella vacía (y se avisa) en cuanto alcance el tiempo. */
  pending: { path: string; outside: boolean } | null
}

interface Resolved {
  kind: "dir" | "file" | "link" | "other"
  /** El `dev:ino` del `.git` mismo (sin seguir enlaces). */
  self: string
  /** La carpeta de git a la que lleva (null: a nada). */
  target: Target | null
}

function devIno(st: { dev: bigint | number; ino: bigint | number }): string {
  return `${st.dev}:${st.ino}`
}

async function idOf(dir: string): Promise<Target | null> {
  try {
    const st = await stat(dir, { bigint: true })
    if (!st.isDirectory()) return null
    return { id: devIno(st), gitDir: await realpath(dir) }
  } catch {
    return null
  }
}

/** Qué es un `.git` y a qué carpeta de git lleva (siguiendo un enlace o el `gitdir:` de un archivo). */
async function resolveEntry(p: string): Promise<Resolved | null> {
  const st = await lstat(p, { bigint: true }).catch(() => null)
  if (!st) return null
  const self = devIno(st)
  if (st.isDirectory()) return { kind: "dir", self, target: await idOf(p) }
  if (st.isSymbolicLink()) return { kind: "link", self, target: await idOf(p) }
  if (!st.isFile()) return { kind: "other", self, target: null }
  const m = /^gitdir:\s*(.+?)\s*$/m.exec((await readSmall(p, 4096))?.toString("utf8") ?? "")
  const target = m ? (isAbsolute(m[1]!) ? resolve(m[1]!) : resolve(dirname(p), m[1]!)) : null
  return { kind: "file", self, target: target ? await idOf(target) : null }
}

/** A dónde lleva un `commondir` (de ahí salen la config y los hooks): "known" a un repo del registro; "outside" fuera del
 * proyecto; "unknown" a algo dentro que chimp no conoce como repo (o a nada). */
export type CommonDir = "known" | "outside" | "unknown"

export interface GitFinding {
  /** `new`: un repo que no estaba (en una parte ya vista, o al que ahora lleva un `.git`); `changed`: uno de antes que
   * ganó algo de riesgo; `pointer`: un archivo o enlace `.git` nuevo que lleva a un repo conocido (o, todavía, a nada). */
  kind: "new" | "changed" | "pointer"
  level: GitLevel
  /** El `.git` encontrado y la carpeta de git a la que lleva (null: a nada). */
  path: string
  gitDir: string | null
  /** La carpeta de git está fuera del proyecto (y chimp no la conocía). */
  outside: boolean
  /** Llaves que corren comandos y las demás de riesgo (en un repo nuevo, sin `(new)`). */
  runs: string[]
  settings: string[]
  hooks: string[]
  exec: string[]
  unreadable: string[]
  /** Un `commondir` nuevo o cambiado y a dónde lleva. */
  commondir: CommonDir | null
}

export interface GitNotice {
  level: GitLevel
  /** En inglés; nombres de llaves, hooks y rutas (sin caracteres de control), nunca valores. */
  text: string
  /** El aviso de un hallazgo (un repo nuevo, uno que cambió, un `.git` nuevo); sin esto es un aviso de los límites de la
   * búsqueda (se cortó, no alcanzó el tiempo…), que va una sola vez por sesión y nunca al hook Notification. */
  finding?: true
}

export interface AfterCommand {
  findings: GitFinding[]
  /** La búsqueda o la revisión se cortó (lo no visto se revisa después, o se registra tal cual). */
  capped: boolean
  /** Los avisos para la transcripción, cada uno con su nivel. */
  notices: GitNotice[]
  /** El nivel más alto de los avisos (null: ninguno). El hook Notification (GIT_NOTIFY_KIND) solo va con un HALLAZGO de
   * nivel "warn" o "error" (notifyNotice), nunca por un aviso de los límites de la búsqueda. */
  level: GitLevel | null
}

/** El aviso que va al hook Notification después de un comando: el hallazgo de nivel más alto si es "error" o "warn" (un
 * repo nuevo con algo de riesgo, una llave, un hook o un `exec` nuevos, un `commondir` que sale del proyecto), o null.
 * Los avisos de los límites de la búsqueda nunca notifican. */
export function notifyNotice(r: AfterCommand): GitNotice | null {
  const found = r.notices.filter((n) => n.finding)
  return found.find((n) => n.level === "error") ?? found.find((n) => n.level === "warn") ?? null
}

export interface RegistryOptions {
  /** El git con el que se leen las configs (por omisión systemGit(); null: ninguna se puede leer). */
  git?: string | null
  maxDirs?: number
  maxDepth?: number
  concurrency?: number
}

/** Holgura para comparar fechas de cambio (granularidad del sistema de archivos y el reloj de Windows en drvfs). */
const MTIME_SLACK_MS = 1000
/** Topes al listar lo de dentro de una carpeta de git (submódulos y worktrees). */
const MAX_INNER_DIRS = 2000
const MAX_INNER_DEPTH = 8

/** Lo que una revisión va juntando. */
interface Ctx {
  root: string
  rel: (p: string) => string
  out: AfterCommand
  deadline: number
  left: () => boolean
  touched: Repo[]
  fresh: Set<Repo>
  asIs: number
  innerCut: boolean
}

async function isDir(p: string): Promise<boolean> {
  return (await lstatOr(p))?.isDirectory() ?? false
}

/**
 * Los repos conocidos de una sesión. `seed` (al arrancar, sin bloquear la interfaz) los registra tal cual; `afterCommand`
 * (después de cada comando) avisa de los repos nuevos, de los `.git` nuevos y de lo de riesgo en los que ya existían.
 * Nunca modifica nada. Las llamadas se encadenan (nunca dos a la vez). Quien la usa debe ESPERAR a `seed` antes del
 * primer comando: lo que un comando crea antes de la siembra se registraría tal cual.
 */
export class RepoRegistry {
  private readonly git: string | null
  /** Por `dev:ino`; nunca se olvidan (un `.git` que se va y vuelve sigue siendo el mismo repo, con su huella). */
  private readonly repos = new Map<string, Repo>()
  /** Los archivos y enlaces `.git` vistos (por `dev:ino`) → el id de la carpeta de git a la que llevaban (null: a nada). */
  private readonly pointers = new Map<string, string | null>()
  /** Lo que las búsquedas ya leyeron (se acumula: una carpeta leída una vez es conocida). */
  private readonly covered = new Map<string, Cover>()
  /** Las raíces sembradas → si su base quedó incompleta (markCapped o búsqueda cortada). */
  private readonly roots = new Map<string, boolean>()
  /** Los `.git` encontrados que no alcanzó el tiempo → si la búsqueda de antes de que aparecieran los habría visto. */
  private readonly carry = new Map<string, boolean>()
  private lastScan = 0
  private chain: Promise<unknown> = Promise.resolve()
  /** Los avisos de los límites de la búsqueda ya dados (uno de cada uno por sesión: con un árbol grande la búsqueda se
   * corta en cada comando y el aviso no cambia). */
  private readonly said = new Set<string>()
  /** Cuántos repos se registraron tal cual, por raíz (se avisa de nuevo cuando la cuenta crece). */
  private readonly asIsTotal = new Map<string, number>()

  constructor(private readonly o: RegistryOptions = {}) {
    this.git = o.git === undefined ? systemGit() : o.git
  }

  /** Las carpetas de git que conoce (para pruebas y `/doctor`). */
  known(): string[] {
    return [...this.repos.values()].map((r) => r.gitDir).sort()
  }

  /** Avisa que la base de `project` quedó incompleta (la siembra no terminó o falló): lo que aparezca donde no llegó se
   * registra tal cual y el aviso lo dice. */
  markCapped(project: string): void {
    this.roots.set(resolve(project), true)
  }

  /** La primera búsqueda (acotada, `budgetMs`): registra todo lo que encuentra (y lo de dentro de cada carpeta de git).
   * Esperarla antes del primer comando. */
  seed(project: string, budgetMs: number): Promise<{ repos: number; capped: boolean }> {
    return this.serial(async () => {
      const r = await this.run(project, budgetMs, true, undefined, false)
      return { repos: this.repos.size, capped: r.capped }
    })
  }

  /**
   * La revisión después de un comando (acotada, `budgetMs`: la búsqueda, las decisiones y las huellas). `since` (ms:
   * cuándo empezó el comando) solo ordena la búsqueda: primero las carpetas cambiadas desde entonces (o desde la revisión
   * anterior, lo que sea antes). Sin siembra previa de `project`, siembra.
   */
  afterCommand(project: string, budgetMs: number, since?: number): Promise<AfterCommand> {
    return this.serial(() => this.run(project, budgetMs, false, since))
  }

  private serial<T>(f: () => Promise<T>): Promise<T> {
    const p = this.chain.then(f, f)
    this.chain = p.catch(() => {})
    return p
  }

  /** `shown`: los avisos llegan a alguien (la siembra los descarta: sus avisos de límites no cuentan como dados). */
  private async run(project: string, budgetMs: number, seeding: boolean, since?: number, shown = true): Promise<AfterCommand> {
    const out: AfterCommand = { findings: [], capped: false, notices: [], level: null }
    const start = performance.now()
    const deadline = start + Math.max(0, budgetMs)
    const left = () => performance.now() <= deadline
    const startedAt = Date.now()
    const root = await realpath(resolve(project)).catch(() => resolve(project))
    const rootKey = resolve(project)
    const firstTime = !this.roots.has(rootKey)
    const unseeded = firstTime && !seeding
    seeding ||= firstTime
    const rel = (p: string) => clean(within(p, root) && p !== root ? relative(root, p) : p)
    const earliest = Math.min(since ?? Infinity, this.lastScan || Infinity)
    const floor = Number.isFinite(earliest) ? earliest : startedAt
    // la búsqueda se lleva hasta el 60 % del presupuesto (primero lo cambiado desde entonces); el resto, lo demás
    const scan = await scanGitEntries(root, {
      deadline: start + Math.max(0, budgetMs) * 0.6,
      hotSince: seeding ? undefined : floor - MTIME_SLACK_MS,
      maxDirs: this.o.maxDirs,
      maxDepth: this.o.maxDepth,
      concurrency: this.o.concurrency,
    })
    const before = new Map(this.covered)
    const c: Ctx = { root, rel, out, deadline, left, touched: [], fresh: new Set(), asIs: 0, innerCut: false }
    const cut: string[] = []
    const resolved: { p: string; r: Resolved }[] = []
    for (const p of scan.found) {
      if (!left()) cut.push(p)
      else {
        const r = await resolveEntry(p)
        if (r) resolved.push({ p, r })
      }
    }
    // primero las carpetas (un archivo o enlace nuevo puede llevar a una carpeta nueva de esta misma búsqueda)
    resolved.sort((a, b) => Number(a.r.kind !== "dir") - Number(b.r.kind !== "dir"))
    for (const { p, r } of resolved) {
      if (!left()) {
        cut.push(p)
        continue
      }
      const was = this.carry.get(p)
      this.carry.delete(p)
      await this.decide(p, r, seeding, was ?? knownArea(before, p), c)
    }
    // lo que no alcanzó el tiempo se decide después del siguiente comando, con lo que se sabía ahora
    for (const p of cut) if (!this.carry.has(p)) this.carry.set(p, !seeding && knownArea(before, p))
    // las huellas: primero los repos nuevos (también los que quedaron pendientes), luego los que la búsqueda tocó
    const all = [...this.repos.values()]
    const order = [...new Set([...c.fresh, ...all.filter((x) => x.pending), ...c.touched, ...all])]
    let unchecked = 0
    for (const repo of order) {
      if (!left()) {
        unchecked++
        continue
      }
      const now = await idOf(repo.gitDir)
      // se movió o ya no está: se recuerda igual (si vuelve, es el mismo repo, con su huella)
      if (!now || now.id !== repo.id) continue
      const print = await fingerprint(repo.gitDir, this.git, deadline, repo.print)
      if (!print) {
        unchecked++
        continue
      }
      // la carpeta de git de un submódulo (dentro de la de otro repo conocido) lleva el `core.worktree` que git le pone
      // (y le quita con `submodule deinit`): ahí no cuenta
      const worktreeKey = CONFIG_FILES.some((f) => print.config[f]!.keys?.has("core.worktree") && print.config[f]!.hash !== repo.print?.config[f]!.hash)
      const skip = worktreeKey && [...this.repos.values()].some((x) => x !== repo && x.gitDir !== repo.gitDir && within(repo.gitDir, x.gitDir)) ? ["core.worktree"] : []
      if (repo.pending) {
        const { path, outside } = repo.pending
        repo.pending = null
        await this.report("new", repo, path, diffPrint(EMPTY_PRINT, print, skip), outside, c)
      } else if (repo.print && !seeding) await this.report("changed", repo, [...repo.paths][0] ?? repo.gitDir, diffPrint(repo.print, print, skip), false, c)
      repo.print = print
    }
    // lo pendiente de `.git` que ya no están (en carpetas leídas ahora) se olvida
    const found = new Set(scan.found)
    for (const p of [...this.carry.keys()]) if (scan.covered.get(dirname(p)) === "read" && !found.has(p)) this.carry.delete(p)
    const rank = { pending: 1, peeked: 2, read: 3 }
    for (const [d, k] of scan.covered) if (rank[k] > rank[this.covered.get(d) ?? "pending"] || !this.covered.has(d)) this.covered.set(d, k)
    this.lastScan = startedAt
    const baseCapped = this.roots.get(rootKey) ?? false
    this.roots.set(rootKey, baseCapped || (seeding && (scan.capped || cut.length > 0)))
    out.capped = scan.capped || unchecked > 0 || cut.length > 0 || c.innerCut
    const s = (n: number) => (n === 1 ? "" : "s")
    // los límites de la búsqueda: cada uno una sola vez por sesión (y raíz), sin el hook Notification
    const limit = (key: string, text: string) => {
      if (!shown) return
      const k = `${key}\0${rootKey}`
      if (this.said.has(k)) return
      this.said.add(k)
      this.say(out, "warn", text)
    }
    if (scan.capped) limit("scan", `the search for git repos in ${clean(root)} stopped early (a big tree or a slow disk): parts of it were not checked (said once per session)`)
    if (cut.length > 0 && !seeding) limit("cut", `chimp ran out of time deciding about ${cut.length} .git entr${cut.length === 1 ? "y" : "ies"}; they are checked after the next command (said once per session)`)
    if (unchecked > 0) limit("unchecked", `chimp ran out of time checking ${unchecked} git repo${s(unchecked)}; they are checked after the next command (said once per session)`)
    if (c.innerCut) limit("inner", "chimp ran out of time (or room) listing the submodules and worktrees inside a git folder; the rest are checked when a .git leads to them (said once per session)")
    // los registrados tal cual: se dicen otra vez cada vez que su cuenta (por raíz) crece; sin el hook Notification
    if (shown && !seeding && c.asIs > 0) {
      const total = (this.asIsTotal.get(rootKey) ?? 0) + c.asIs
      this.asIsTotal.set(rootKey, total)
      this.say(out, "warn", `${total} git repo${s(total)} found where chimp had not looked before${baseCapped ? " (its first search stopped early)" : ""}: registered as they are, not checked as new (said again when the count grows)`)
    }
    if (unseeded) limit("unseeded", `chimp had not scanned ${clean(root)} before this command: the git repos found there were registered as they are (said once per session)`)
    return out
  }

  /** Qué hacer con un `.git` encontrado. `known`: la búsqueda anterior lo habría visto si ya estaba. */
  private async decide(p: string, r: Resolved, seeding: boolean, known: boolean, c: Ctx): Promise<void> {
    if (r.kind === "other") return
    const t = r.target
    const pointer = r.kind !== "dir"
    const repo = t ? this.repos.get(t.id) : undefined
    // al sembrar, o donde la búsqueda anterior no llegó: se registra tal cual, con lo de dentro de su carpeta de git
    if (seeding || !known) {
      if (pointer) this.pointers.set(r.self, t?.id ?? null)
      if (!t) return
      if (!repo && !seeding) c.asIs++
      c.touched.push(this.register(t, p))
      if (!repo) await this.registerInner(t.gitDir, c)
      return
    }
    // una carpeta `.git` que no está en el registro, en una parte ya vista: nueva (sin importar sus fechas)
    if (!pointer) {
      if (!t) return
      if (repo) c.touched.push(this.register(t, p))
      else this.fresh(t, p, false, c)
      return
    }
    const was = this.pointers.get(r.self)
    const to = t?.id ?? null
    this.pointers.set(r.self, to)
    // el mismo archivo o enlace, que lleva a lo mismo que antes
    if (was !== undefined && was === to) {
      if (t && repo) c.touched.push(this.register(t, p))
      return
    }
    const what = was === undefined ? `new ${c.rel(p)}` : `${c.rel(p)} now`
    if (!t) {
      // uno nuevo que aún no lleva a nada: se revisa cuando lleve a algo
      if (was === undefined) this.add(c, this.finding("pointer", "info", p, null), `${what} leads to no git folder yet (it is checked when it does)`)
      return
    }
    if (repo) {
      const same = repo.paths.has(p)
      c.touched.push(this.register(t, p))
      // parte de un repo nuevo de esta misma revisión (que ya se avisa), o el de siempre en el mismo lugar
      if (c.fresh.has(repo) || repo.pending || same) return
      this.add(c, this.finding("pointer", "info", p, t.gitDir), `${what} leads to the existing git repo ${c.rel(t.gitDir)} (a worktree or a submodule)`)
      return
    }
    // a una carpeta de git que chimp no conoce: se revisa como repo nuevo (fuera del proyecto, "error")
    this.fresh(t, p, !within(t.gitDir, c.root), c)
  }

  private register(t: Target, path: string): Repo {
    let repo = this.repos.get(t.id)
    if (!repo) this.repos.set(t.id, (repo = { id: t.id, gitDir: t.gitDir, paths: new Set(), print: null, pending: null }))
    repo.gitDir = t.gitDir
    repo.paths.add(path)
    return repo
  }

  /** Un repo nuevo: se registra y se revisa (contra una huella vacía) con las huellas de esta revisión. */
  private fresh(t: Target, path: string, outside: boolean, c: Ctx): void {
    const repo = this.register(t, path)
    repo.pending = { path, outside }
    c.fresh.add(repo)
  }

  /** Registra tal cual lo de dentro de una carpeta de git: sus submódulos (`modules/**`; un nombre puede llevar `/`, y un
   * submódulo, los suyos) y sus worktrees (`worktrees/*`), aunque su carpeta de trabajo no esté o esté fuera. */
  private async registerInner(gitDir: string, c: Ctx): Promise<void> {
    let budget = MAX_INNER_DIRS
    const walk = async (dir: string, depth: number, nested: boolean): Promise<void> => {
      if (depth > MAX_INNER_DEPTH || budget-- <= 0 || !c.left()) {
        c.innerCut = true
        return
      }
      const entries = await readdir(dir, { withFileTypes: true }).catch(() => [] as Dirent[])
      for (const e of entries) {
        if (!e.isDirectory()) continue
        const d = join(dir, e.name)
        if (await lstatOr(join(d, "HEAD"))) {
          const t = await idOf(d)
          if (!t || this.repos.has(t.id)) continue
          c.touched.push(this.register(t, d))
          await inner(d, depth + 1)
        } else if (nested) await walk(d, depth + 1, true)
      }
    }
    const inner = async (g: string, depth: number): Promise<void> => {
      if (await isDir(join(g, "modules"))) await walk(join(g, "modules"), depth, true)
      if (await isDir(join(g, "worktrees"))) await walk(join(g, "worktrees"), depth, false)
    }
    await inner(gitDir, 0)
  }

  private finding(kind: GitFinding["kind"], level: GitLevel, path: string, gitDir: string | null): GitFinding {
    return { kind, level, path, gitDir, outside: false, runs: [], settings: [], hooks: [], exec: [], unreadable: [], commondir: null }
  }

  private say(out: AfterCommand, level: GitLevel, text: string): void {
    out.notices.push({ level, text })
    out.level = higher(out.level, level)
  }

  private add(c: Ctx, f: GitFinding, text: string): void {
    c.out.findings.push(f)
    c.out.notices.push({ level: f.level, text, finding: true })
    c.out.level = higher(c.out.level, f.level)
  }

  private what(path: string, gitDir: string, rel: (p: string) => string): string {
    return rel(path) === rel(gitDir) ? rel(path) : `${rel(path)} (its git folder is ${rel(gitDir)})`
  }

  /** A dónde lleva el `commondir` de `gitDir`. */
  private async commonDir(gitDir: string, value: string, root: string): Promise<CommonDir> {
    const p = isAbsolute(value) ? resolve(value) : resolve(gitDir, value)
    const to = await idOf(p)
    if (to && this.repos.has(to.id)) return "known"
    return within(to?.gitDir ?? p, root) ? "unknown" : "outside"
  }

  /** El aviso de un repo nuevo (siempre, "info" si nada corre) o de uno de antes que ganó algo de riesgo. */
  private async report(kind: "new" | "changed", repo: Repo, path: string, d: PrintDiff, outside: boolean, c: Ctx): Promise<void> {
    let level = d.level
    const commondir = d.commondir === null ? null : await this.commonDir(repo.gitDir, d.commondir, c.root)
    // un worktree nuevo de un repo conocido es lo normal; en uno de antes, que su config venga de otro lado se revisa
    if (commondir) level = higher(level, commondir !== "known" ? "error" : kind === "changed" ? "warn" : "info")
    if (outside) level = "error"
    if (level === null && kind === "changed") return
    const plain = (xs: string[]) => (kind === "new" ? xs.map((x) => x.replace(/ \(new\)$/, "")) : xs)
    const f: GitFinding = { ...this.finding(kind, level ?? "info", path, repo.gitDir), outside, runs: plain(d.runs), settings: plain(d.settings), hooks: plain(d.hooks), exec: d.exec, unreadable: d.unreadable, commondir }
    const parts = [
      f.runs.length ? `settings that run commands: ${f.runs.join(", ")}` : "",
      f.settings.length ? `${f.runs.length ? "other " : ""}risky settings: ${f.settings.join(", ")}` : "",
      f.hooks.length ? `hooks: ${f.hooks.join(", ")}` : "",
      f.exec.length ? `${f.exec.join(", ")} (a later --continue would run them)` : "",
      commondir === "outside" ? "a commondir that leads outside the project (its config and hooks come from there)" : "",
      commondir === "unknown" ? "a commondir that leads to a folder chimp does not know as a git repo (its config and hooks come from there)" : "",
      commondir === "known" && kind === "changed" ? "a commondir that now leads to another known git repo (its config and hooks come from there)" : "",
      ...f.unreadable,
    ].filter(Boolean)
    const rel = c.rel
    const text =
      kind === "changed"
        ? `existing git repo ${rel(path)} changed: ${parts.join("; ")}. chimp did not modify it: check it before running git there`
        : outside
          ? `new ${rel(path)} leads outside the project to a git folder chimp does not know (${rel(repo.gitDir)})${parts.length ? `: ${parts.join("; ")}` : ""}. chimp did not modify anything: check it before running git there`
          : f.level === "info"
            ? `new git repo ${this.what(path, repo.gitDir, rel)}: nothing in it runs commands`
            : `new git repo ${this.what(path, repo.gitDir, rel)}: ${parts.join("; ")}. chimp did not modify it: check it before running git there`
    this.add(c, f, text)
  }
}
