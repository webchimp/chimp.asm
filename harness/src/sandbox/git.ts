// Git y la jaula (SP8 §2.3). La jaula protege lo de FUERA del proyecto; dentro, el proyecto (con su `.git`) se escribe
// igual que con write_file / edit_file. Después de cada comando corre una red de seguridad ligera, asíncrona y con
// presupuesto de tiempo (RepoRegistry): un registro por sesión de los repos conocidos (por el id de la carpeta de git
// resuelta: `dev:ino` y su fecha de nacimiento) con una huella de lo que podría correr algo (las llaves de riesgo de su
// config, sus hooks y las líneas `exec` de un rebase a medias). Un repo registrado no se olvida en toda la sesión (aunque
// su `.git` se mueva y vuelva), y tampoco un archivo o enlace `.git` que ya estaba.
//
// - Repo NUEVO (un `.git` que no estaba y que el comando creó): se desactiva RENOMBRANDO `config`, `config.worktree` y
//   `hooks` a `*.chimp-disabled` (y su `commondir`, si no lleva a un repo conocido); nunca se borra nada. Se avisa; si
//   algo no se pudo renombrar, el aviso dice COULD NOT y se reintenta después del siguiente comando. Si un comando
//   después lo vuelve a encender, se apaga otra vez.
// - Un archivo o enlace `.git` nuevo que lleva a un repo conocido (o a algo que chimp no conoce como repo, p. ej. fuera
//   del proyecto): se quita SOLO ese archivo o enlace; el repo no se toca. Uno que lleva a una carpeta de git nueva dentro
//   de la de un repo conocido (un worktree o un submódulo recién creados) se queda: la carpeta nueva se desactiva.
// - Repo EXISTENTE cuya huella ganó algo de riesgo: SOLO se avisa (nombres de llaves, nunca valores: pueden ser
//   secretos); chimp nunca modifica un repo que ya existía. La huella se actualiza después de avisar.
// - Lo que la búsqueda no alcanzó (se cortó) nunca se toca: lo que aparece ahí se registra tal cual y el corte se avisa.
//
// Todo lo que la red cambia (renombrar, quitar un `.git`) pasa por un SafetyFs: con la jaula, jailedSafetyFs, que lo
// hace con coreutils del sistema DENTRO de una jaula corta con los mismos montajes que la del comando (safetyNetArgs en
// bwrap.ts) y comprobando la identidad de la carpeta: si el comando cambia una carpeta por un enlace a algo de fuera
// mientras chimp la revisa, el cambio choca con el montaje de solo lectura (o no ve nada) en vez de salir del proyecto.
// Las configs las lee el git del sistema (`git config -f <archivo> --list --no-includes`, entorno mínimo, desde `/`);
// nada del repo se ejecuta. Los nombres se comparan sin distinguir mayúsculas (`.GIT` en /mnt es `.git` para git).
// Riesgo residual: lo que un git de fuera (VS Code, el de Windows sobre /mnt) lea mientras el comando corre.
import { createHash, randomBytes } from "node:crypto"
import { constants, statSync, type BigIntStats, type Dirent, type Stats } from "node:fs"
import { chmod, lstat, open, readdir, readlink, realpath, rename, stat, unlink } from "node:fs/promises"
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path"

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

/** Una ruta para un aviso: sin caracteres de control (saltos de línea, ESC…), que van a la terminal y al hook. */
function clean(p: string): string {
  return p.replace(/[\u0000-\u001f\u007f-\u009f]/g, "?")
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

// --- cambiar lo nuevo sin salir del proyecto ---

/**
 * Lo único que la red de seguridad cambia. `mv`: dentro de la carpeta `dir` (si sigue siendo la carpeta `id`,
 * `dev:ino`), renombra `name` a `to` sin pisar nada; si los permisos no dejan, le da `u+w` a esa carpeta (la del repo
 * nuevo) y lo intenta otra vez. `rm`: quita el archivo o enlace `name` de `dir` si sigue siendo `id` (nunca una carpeta).
 */
export type SafetyOp = { op: "mv"; dir: string; id: string; name: string; to: string } | { op: "rm"; dir: string; name: string; id: string }

/** `ok`; `missing`: no había nada que renombrar; `taken`: el nombre nuevo ya existe; `gone`: ya no es lo mismo (se cambió
 * mientras chimp revisaba; no se tocó); `fail`: no se pudo (un montaje de solo lectura, permisos, sin jaula, tiempo). */
export type SafetyResult = "ok" | "missing" | "taken" | "gone" | "fail"

/** Hace las operaciones en orden, con un tope de tiempo (ms); un resultado por operación. */
export type SafetyFs = (ops: SafetyOp[], timeoutMs: number) => Promise<SafetyResult[]>

const SAFETY_RESULTS: string[] = ["ok", "missing", "taken", "gone", "fail"]

/**
 * El guion de jailedSafetyFs (el sh del sistema; las rutas llegan como argumentos, nunca dentro del guion). Cada
 * operación entra a su carpeta con `cd -P` y comprueba que es la misma (`stat -c %d:%i`); desde ahí usa solo nombres
 * sueltos, así que cambiar después el camino por un enlace ya no la mueve de carpeta.
 */
const SAFETY_SCRIPT = `
there() { [ -e "$1" ] || [ -L "$1" ]; }
while [ "$#" -gt 0 ]; do
  case "$1" in
  mv)
    d=$2 id=$3 n=$4 t=$5
    shift 5
    if ! cd -P -- "$d" 2>/dev/null || [ "$(stat -c %d:%i . 2>/dev/null)" != "$id" ]; then echo gone; continue; fi
    if ! there "$n"; then echo missing; continue; fi
    mv -n -T -- "$n" "$t" 2>/dev/null
    if there "$n" && ! there "$t"; then chmod u+w . 2>/dev/null; mv -n -T -- "$n" "$t" 2>/dev/null; fi
    if ! there "$n"; then echo ok; elif there "$t"; then echo taken; else echo fail; fi
    ;;
  rm)
    d=$2 n=$3 id=$4
    shift 4
    if ! cd -P -- "$d" 2>/dev/null || [ "$(stat -c %d:%i -- "$n" 2>/dev/null)" != "$id" ] || { [ -d "$n" ] && [ ! -L "$n" ]; }; then echo gone; continue; fi
    rm -f -- "$n" 2>/dev/null
    if there "$n"; then echo fail; else echo ok; fi
    ;;
  *) exit 2 ;;
  esac
done
`

/** El entorno de la jaula corta: solo el PATH del sistema (de solo lectura ahí dentro) y el idioma. */
const SAFETY_ENV = { PATH: "/usr/bin:/bin", LC_ALL: "C" }

/**
 * Un SafetyFs que corre cada tanda en una jaula corta: `bwrap <args()> -- /bin/sh -c SAFETY_SCRIPT …`, con `args` =
 * safetyNetArgs(plan) de bwrap.ts (los mismos montajes que la jaula del comando, ya preparada con prepareSandbox) y
 * `bwrap` el de probeBwrap. Ahí dentro lo de fuera del proyecto es de solo lectura (o no se ve): un enlace que lleve
 * afuera hace fallar el cambio (EROFS) en vez de cumplirlo. Si la jaula no arranca, nada cambia (todo `fail`).
 */
export function jailedSafetyFs(o: { bwrap: string; args: () => string[] }): SafetyFs {
  return async (ops, timeoutMs) => {
    const out: SafetyResult[] = ops.map(() => "fail")
    if (!ops.length) return out
    try {
      const flat = ops.flatMap((x) => (x.op === "mv" ? ["mv", x.dir, x.id, x.name, x.to] : ["rm", x.dir, x.name, x.id]))
      const p = Bun.spawn([o.bwrap, ...o.args(), "--", "/bin/sh", "-c", SAFETY_SCRIPT, "chimp-safety-net", ...flat], {
        cwd: "/",
        env: SAFETY_ENV,
        stdin: "ignore",
        stdout: "pipe",
        stderr: "ignore",
        timeout: Math.max(100, Math.ceil(timeoutMs)),
        killSignal: "SIGKILL",
      })
      const [text] = await Promise.all([new Response(p.stdout).text(), p.exited])
      text
        .split("\n")
        .slice(0, ops.length)
        .forEach((l, i) => {
          if (SAFETY_RESULTS.includes(l)) out[i] = l as SafetyResult
        })
    } catch {
      // sin jaula no se cambia nada: todo queda en `fail` (y el aviso lo dice)
    }
    return out
  }
}

/**
 * Un SafetyFs SIN jaula (en este proceso, con las mismas comprobaciones): solo para cuando no hay jaula (sandbox apagado:
 * ahí el comando ya pudo escribir donde quisiera) o donde bwrap no sirve. Entre comprobar y renombrar, un enlace cambiado
 * a tiempo lo llevaría afuera: con la jaula, siempre jailedSafetyFs.
 */
export const hostSafetyFs: SafetyFs = async (ops) => {
  const out: SafetyResult[] = []
  for (const x of ops) out.push(await hostOp(x).catch((): SafetyResult => "fail"))
  return out
}

async function hostOp(x: SafetyOp): Promise<SafetyResult> {
  const dir = await realpath(x.dir).catch(() => null)
  if (!dir) return "gone"
  const p = join(dir, x.name)
  if (x.op === "rm") {
    const st = await lstat(p, { bigint: true }).catch(() => null)
    if (!st || devIno(st) !== x.id || st.isDirectory()) return "gone"
    await unlink(p)
    return "ok"
  }
  const d = await stat(dir, { bigint: true }).catch(() => null)
  if (!d || devIno(d) !== x.id) return "gone"
  if (!(await lstatOr(p))) return "missing"
  const to = join(dir, x.to)
  if (await lstatOr(to)) return "taken"
  try {
    await rename(p, to)
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code
    if (code !== "EACCES" && code !== "EPERM") return "fail"
    await chmod(dir, Number(d.mode & 0o7777n) | 0o200)
    if (await lstatOr(to)) return "taken"
    await rename(p, to)
  }
  return "ok"
}

// --- el registro ---

/** Lo que se renombra para desactivar un repo nuevo (más `commondir` si no lleva a un repo conocido). */
const DISABLE_NAMES = ["config", "config.worktree", "hooks"]

/** Una carpeta, o un archivo o enlace `.git`, tal como se vio. */
interface Ident {
  /** `dev:ino:nacimiento (ns)`: el nacimiento distingue un inodo reusado (`rm -rf a/.git && git init a`); 0 donde el
   * sistema de archivos no lo sabe (drvfs). */
  id: string
  devIno: string
  /** Cuándo nació o cambió por última vez (ms): lo más nuevo de nacimiento y ctime (en drvfs no hay nacimiento, y mover
   * algo le cambia el ctime: lo que un comando trae de otro lado cuenta como suyo). */
  born: number
}

interface Target extends Ident {
  /** La carpeta de git real. */
  gitDir: string
}

interface Repo {
  id: string
  gitDir: string
  /** Los `.git` que llevaron a este repo (uno que vuelve a aparecer en el mismo lugar no es nuevo). */
  paths: Set<string>
  /** null: todavía sin huella (se toma como base en la próxima revisión, sin avisar). */
  print: RepoPrint | null
  /** Si chimp lo desactivó (null: no, o el usuario lo volvió a encender); `owed`: algo no se pudo renombrar. */
  disabled: { owed: boolean } | null
}

interface Resolved {
  kind: "dir" | "file" | "link" | "other"
  /** El `.git` mismo (sin seguir enlaces). */
  self: Ident
  /** La carpeta de git real a la que lleva (null: a nada). */
  target: Target | null
}

function devIno(st: { dev: bigint | number; ino: bigint | number }): string {
  return `${st.dev}:${st.ino}`
}

function ident(st: BigIntStats): Ident {
  const di = devIno(st)
  return { id: `${di}:${st.birthtimeNs}`, devIno: di, born: Math.max(Number(st.birthtimeMs), Number(st.ctimeMs)) }
}

async function idOf(dir: string): Promise<Target | null> {
  try {
    const st = await stat(dir, { bigint: true })
    if (!st.isDirectory()) return null
    return { gitDir: await realpath(dir), ...ident(st) }
  } catch {
    return null
  }
}

/** Qué es un `.git` y a qué carpeta de git lleva (siguiendo un enlace o el `gitdir:` de un archivo). */
async function resolveEntry(p: string): Promise<Resolved | null> {
  const st = await lstat(p, { bigint: true }).catch(() => null)
  if (!st) return null
  const self = ident(st)
  if (st.isDirectory()) return { kind: "dir", self, target: await idOf(p) }
  if (st.isSymbolicLink()) return { kind: "link", self, target: await idOf(p) }
  if (!st.isFile()) return { kind: "other", self, target: null }
  const m = /^gitdir:\s*(.+?)\s*$/m.exec((await readSmall(p, 4096))?.toString("utf8") ?? "")
  const target = m ? (isAbsolute(m[1]!) ? resolve(m[1]!) : resolve(dirname(p), m[1]!)) : null
  return { kind: "file", self, target: target ? await idOf(target) : null }
}

/** El nombre al que se aparta `name`: `name.chimp-disabled` o, si ya existe (o alguien lo ocupó), uno único
 * (`name.chimp-disabled.<ms>.<hex>`): sin tope, nadie lo puede agotar. */
function asideName(name: string, unique: boolean): string {
  return unique ? `${name}${DISABLED_SUFFIX}.${Date.now()}.${randomBytes(4).toString("hex")}` : `${name}${DISABLED_SUFFIX}`
}

export interface NewRepo {
  /** El `.git` que se encontró y la carpeta de git que se desactivó. */
  path: string
  gitDir: string
  /** Lo que se renombró a `*.chimp-disabled` (nombres dentro de gitDir). */
  renamed: string[]
  /** Lo que existía y NO se pudo renombrar: el aviso dice COULD NOT y se reintenta después del siguiente comando. */
  failed: string[]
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
  /** Los repos desactivados (o que se intentó: ver `failed`), también los que se volvieron a desactivar. */
  newRepos: NewRepo[]
  changed: ChangedRepo[]
  removed: RemovedPointer[]
  /** La búsqueda o la revisión se cortó (lo no visto no se tocó). */
  capped: boolean
  /** Los avisos, en inglés (van a la transcripción y al hook Notification); las rutas, sin caracteres de control. */
  notices: string[]
}

export interface RegistryOptions {
  /** Con qué se renombra y se quita: con la jaula, jailedSafetyFs (safetyNetArgs del plan de la jaula); sin jaula,
   * hostSafetyFs; null: nada se cambia (solo se avisa, con COULD NOT). */
  fs: SafetyFs | null
  /** El git con el que se leen las configs (por omisión systemGit(); null: ninguna se puede leer). */
  git?: string | null
  maxDirs?: number
  maxDepth?: number
  concurrency?: number
}

/** Holgura para comparar fechas de nacimiento (granularidad del sistema de archivos y el reloj de Windows en drvfs). */
const BORN_SLACK_MS = 1000

/** Lo que una revisión va juntando. */
interface Ctx {
  root: string
  rel: (p: string) => string
  out: AfterCommand
  deadline: number
  touched: Repo[]
  fresh: Set<Repo>
  asIs: number
}

/**
 * Los repos conocidos de una sesión. `seed` (al arrancar, sin bloquear la interfaz) los registra tal cual; `afterCommand`
 * (después de cada comando) desactiva los repos nuevos, quita los `.git` nuevos que llevan a otro lado y avisa de lo de
 * riesgo en los que ya existían. Las llamadas se encadenan (nunca dos a la vez). Quien la usa debe ESPERAR a `seed` antes
 * del primer comando: lo que un comando crea antes de la siembra se registraría tal cual.
 */
export class RepoRegistry {
  private readonly git: string | null
  /** Por id; nunca se olvidan (un `.git` que se va y vuelve sigue siendo el mismo repo, con su huella). */
  private readonly repos = new Map<string, Repo>()
  /** Los archivos y enlaces `.git` que ya estaban (por id): nunca se quitan. */
  private readonly pointers = new Set<string>()
  /** Archivos y enlaces `.git` nuevos que aún no se resolvieron (sin destino, o no se pudieron quitar): siguen siendo
   * nuevos aunque pase el tiempo. */
  private readonly unsettled = new Set<string>()
  /** Lo que las búsquedas ya leyeron (se acumula: una carpeta leída una vez es conocida). */
  private readonly covered = new Map<string, Cover>()
  /** Las raíces sembradas → si su base quedó incompleta (markCapped o búsqueda cortada). */
  private readonly roots = new Map<string, boolean>()
  /** Los `.git` encontrados que no alcanzó el tiempo: se deciden después, con lo que se sabía cuando aparecieron. */
  private readonly carry = new Map<string, { floor: number; known: boolean }>()
  private lastScan = 0
  private chain: Promise<unknown> = Promise.resolve()

  constructor(private readonly o: RegistryOptions) {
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

  /** La primera búsqueda (acotada, `budgetMs`): registra todo lo que encuentra sin cambiar nada. Esperarla antes del
   * primer comando. */
  seed(project: string, budgetMs: number): Promise<{ repos: number; capped: boolean }> {
    return this.serial(async () => {
      const r = await this.run(project, budgetMs, true)
      return { repos: this.repos.size, capped: r.capped }
    })
  }

  /**
   * La revisión después de un comando (acotada, `budgetMs`: la búsqueda, las decisiones, los cambios y las huellas). Es
   * nuevo lo que nació (o se movió ahí) desde `since` (ms: cuándo empezó el comando) o desde la revisión anterior, lo que
   * sea antes. Sin siembra previa de `project`, siembra.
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
    const left = () => performance.now() <= deadline
    const startedAt = Date.now()
    const root = await realpath(resolve(project)).catch(() => resolve(project))
    const rootKey = resolve(project)
    const firstTime = !this.roots.has(rootKey)
    const unseeded = firstTime && !seeding
    seeding ||= firstTime
    const rel = (p: string) => clean(within(p, root) && p !== root ? relative(root, p) : p)
    // nuevo: desde que empezó el comando o desde la revisión anterior, lo que sea antes (lo que un trabajo en segundo
    // plano hizo entre comandos también cuenta)
    const earliest = Math.min(since ?? Infinity, this.lastScan || Infinity)
    const floor = Number.isFinite(earliest) ? earliest : startedAt
    // la búsqueda se lleva hasta el 60 % del presupuesto (primero lo cambiado desde entonces); el resto, lo demás
    const scan = await scanGitEntries(root, {
      deadline: start + Math.max(0, budgetMs) * 0.6,
      hotSince: seeding ? undefined : floor - BORN_SLACK_MS,
      maxDirs: this.o.maxDirs,
      maxDepth: this.o.maxDepth,
      concurrency: this.o.concurrency,
    })
    const before = new Map(this.covered)
    const c: Ctx = { root, rel, out, deadline, touched: [], fresh: new Set(), asIs: 0 }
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
      const at = { floor: Math.min(floor, was?.floor ?? Infinity) - BORN_SLACK_MS, known: was ? was.known : knownArea(before, p) }
      await this.decide(p, r, seeding, at, c)
    }
    // lo que no alcanzó el tiempo se decide después del siguiente comando, como si fuera ahora
    for (const p of cut) if (!this.carry.has(p)) this.carry.set(p, { floor, known: !seeding && knownArea(before, p) })
    // los que chimp desactivó: si un comando los volvió a encender (o algo quedó sin renombrar), otra vez
    if (!seeding) await this.redisable((since ?? this.lastScan) - BORN_SLACK_MS, left, c)
    // las huellas: las nuevas como base; las de siempre se comparan (las que la búsqueda tocó primero)
    const order = [...new Set([...c.fresh, ...c.touched, ...this.repos.values()])]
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
      if (repo.print && !c.fresh.has(repo) && !seeding) this.report(repo, diffPrint(repo.print, print), rel, out)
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
    out.capped = scan.capped || unchecked > 0 || cut.length > 0
    if (scan.capped) out.notices.push(`the search for git repos in ${clean(root)} stopped early (a big tree or a slow disk): parts of it were not checked, and chimp changed nothing there`)
    if (cut.length > 0 && !seeding) out.notices.push(`chimp ran out of time deciding about ${cut.length} .git entr${cut.length === 1 ? "y" : "ies"}; they are checked after the next command`)
    if (unchecked > 0) out.notices.push(`chimp ran out of time checking ${unchecked} known git repo${unchecked === 1 ? "" : "s"}; they are checked again after the next command`)
    if (!seeding && c.asIs > 0) out.notices.push(`${c.asIs} git repo${c.asIs === 1 ? "" : "s"} found where chimp had not looked before${baseCapped ? " (its first search stopped early)" : ""}: registered as they are, nothing changed`)
    if (unseeded) out.notices.push(`chimp had not scanned ${clean(root)} before this command: the git repos found there were registered as they are, nothing changed`)
    return out
  }

  /** Qué hacer con un `.git` encontrado. `at.floor`: lo nacido antes no es del comando; `at.known`: la búsqueda anterior
   * lo habría visto si ya estaba. */
  private async decide(p: string, r: Resolved, seeding: boolean, at: { floor: number; known: boolean }, c: Ctx): Promise<void> {
    const t = r.target
    if (r.kind === "other") return
    const pointer = r.kind !== "dir"
    const repo = t ? this.repos.get(t.id) : undefined
    // al sembrar, o donde la búsqueda anterior no llegó: se registra tal cual
    if (seeding || !at.known) {
      if (pointer) this.pointers.add(r.self.id)
      if (!t) return
      if (!repo && !seeding) c.asIs++
      c.touched.push(this.register(t, p))
      return
    }
    if (!pointer) {
      if (!t) return
      if (repo) c.touched.push(this.register(t, p))
      else if (t.born < at.floor) {
        c.asIs++
        c.touched.push(this.register(t, p))
      } else c.fresh.add(await this.disable(p, t, c))
      return
    }
    // un archivo o enlace `.git` que ya estaba nunca se quita; si ahora lleva a una carpeta de git nueva, esa se desactiva
    const old = this.pointers.has(r.self.id) || (!this.unsettled.has(r.self.id) && r.self.born < at.floor)
    if (old) {
      this.pointers.add(r.self.id)
      if (!t) return
      if (repo) c.touched.push(this.register(t, p))
      else if (t.born < at.floor) {
        c.asIs++
        c.touched.push(this.register(t, p))
      } else c.fresh.add(await this.disable(p, t, c))
      return
    }
    // uno nuevo sin destino: se decide cuando lleve a algo
    if (!t) {
      this.unsettled.add(r.self.id)
      return
    }
    if (repo) {
      if (repo.paths.has(p)) {
        this.pointers.add(r.self.id)
        c.touched.push(repo)
      } else await this.removePointer(p, r, t, true, c)
      return
    }
    // uno que lleva a una carpeta de git nueva dentro de la de un repo conocido (worktree o submódulo nuevos) se queda
    const inside = within(t.gitDir, c.root) && t.born >= at.floor && [...this.repos.values()].some((x) => t.gitDir !== x.gitDir && within(t.gitDir, x.gitDir))
    if (inside) {
      this.pointers.add(r.self.id)
      c.fresh.add(await this.disable(p, t, c))
    } else await this.removePointer(p, r, t, false, c)
  }

  private register(t: Target, path: string): Repo {
    let repo = this.repos.get(t.id)
    if (!repo) this.repos.set(t.id, (repo = { id: t.id, gitDir: t.gitDir, paths: new Set(), print: null, disabled: null }))
    repo.gitDir = t.gitDir
    repo.paths.add(path)
    return repo
  }

  private what(path: string, gitDir: string, rel: (p: string) => string): string {
    return rel(path) === rel(gitDir) ? rel(path) : `${rel(path)} (its git folder is ${rel(gitDir)})`
  }

  /** Aparta `names` de la carpeta de git `t` con el SafetyFs (los nombres ocupados no lo frenan: se usa uno único). */
  private async setAside(t: Target, names: string[], deadline: number): Promise<{ renamed: string[]; failed: string[]; glob: string }> {
    const renamed: string[] = []
    const failed: string[] = []
    let unique = false
    if (!this.o.fs) return { renamed, failed: names, glob: "" }
    let todo = await Promise.all(names.map(async (n) => ({ n, to: asideName(n, !!(await lstatOr(join(t.gitDir, asideName(n, false))))) })))
    for (let round = 0; round < 3 && todo.length > 0; round++) {
      const res = await this.o.fs(
        todo.map((x) => ({ op: "mv" as const, dir: t.gitDir, id: t.devIno, name: x.n, to: x.to })),
        deadline - performance.now(),
      )
      const again: typeof todo = []
      todo.forEach((x, i) => {
        const r = res[i]
        if (r === "ok") {
          renamed.push(x.n)
          unique ||= x.to !== asideName(x.n, false)
        } else if (r === "taken") again.push({ n: x.n, to: asideName(x.n, true) })
        else if (r !== "missing") failed.push(x.n)
      })
      todo = again
    }
    failed.push(...todo.map((x) => x.n))
    const order = (a: string, b: string) => names.indexOf(a) - names.indexOf(b)
    return { renamed: renamed.sort(order), failed: failed.sort(order), glob: unique ? `*${DISABLED_SUFFIX}.*` : `*${DISABLED_SUFFIX}` }
  }

  /** Un repo nuevo: renombra `config`, `config.worktree` y `hooks` (y `commondir` si no lleva a un repo conocido); lo
   * registra y avisa. Nada fuera de la raíz (y, con la jaula, nada fuera de lo que el comando podía escribir). */
  private async disable(path: string, t: Target, c: Ctx): Promise<Repo> {
    const repo = this.register(t, path)
    const what = this.what(path, t.gitDir, c.rel)
    const names: string[] = []
    for (const n of DISABLE_NAMES) if (await lstatOr(join(t.gitDir, n))) names.push(n)
    const cd = await readSmall(join(t.gitDir, "commondir"), 4096)
    if (cd) {
      const s = cd.toString("utf8").trim()
      const to = await idOf(isAbsolute(s) ? s : resolve(t.gitDir, s))
      if (!to || !this.repos.has(to.id)) names.push("commondir")
    }
    const outside = !within(t.gitDir, c.root)
    const { renamed, failed, glob } = outside ? { renamed: [], failed: names, glob: "" } : await this.setAside(t, names, c.deadline)
    // fuera del proyecto nunca se va a poder: se avisa una vez
    repo.disabled = outside ? null : { owed: failed.length > 0 }
    c.out.newRepos.push({ path, gitDir: t.gitDir, renamed, failed })
    if (failed.length)
      c.out.notices.push(
        `COULD NOT disable new git repo ${what}: ${failed.join(", ")} could not be renamed${outside ? " (it is outside the project)" : ""}${renamed.length ? ` (${renamed.join(", ")} renamed to ${glob})` : ""}. Do not run git there before checking it`,
      )
    else if (renamed.length) c.out.notices.push(`new git repo ${what}: disabled by renaming ${renamed.join(", ")} to ${glob} (nothing deleted; check them before renaming them back)`)
    else c.out.notices.push(`new git repo ${what}: registered (nothing to disable)`)
    return repo
  }

  /** Los repos que chimp desactivó y que tienen otra vez `config`, `config.worktree` o `hooks`: si fue un comando (ctime
   * desde `cmdStart`) o algo había quedado sin renombrar, se apartan otra vez; si fue el usuario entre comandos, se dejan
   * (desde ahí es un repo más: lo de riesgo se avisa sin tocarlo). */
  private async redisable(cmdStart: number, left: () => boolean, c: Ctx): Promise<void> {
    for (const repo of this.repos.values()) {
      if (!repo.disabled || c.fresh.has(repo) || !left()) continue
      const now = await idOf(repo.gitDir)
      if (!now || now.id !== repo.id) continue
      const owed = repo.disabled.owed
      const back: string[] = []
      let byCommand = owed
      for (const n of DISABLE_NAMES) {
        const st = await lstatOr(join(now.gitDir, n))
        if (!st) continue
        back.push(n)
        if (Math.max(st.birthtimeMs, st.ctimeMs) >= cmdStart) byCommand = true
      }
      if (!back.length) {
        repo.disabled.owed = false
        continue
      }
      if (!byCommand) {
        repo.disabled = null
        continue
      }
      const { renamed, failed, glob } = await this.setAside(now, back, c.deadline)
      repo.disabled.owed = failed.length > 0
      const path = [...repo.paths].at(-1) ?? repo.gitDir
      const what = this.what(path, now.gitDir, c.rel)
      c.fresh.add(repo)
      c.out.newRepos.push({ path, gitDir: now.gitDir, renamed, failed })
      if (failed.length)
        c.out.notices.push(
          `COULD NOT disable git repo ${what} (${owed ? "new in an earlier command" : "turned back on by a command"}): ${failed.join(", ")} could not be renamed${renamed.length ? ` (${renamed.join(", ")} renamed to ${glob})` : ""}. Do not run git there before checking it`,
        )
      else if (owed) c.out.notices.push(`new git repo ${what} (from an earlier command): disabled now by renaming ${renamed.join(", ")} to ${glob} (nothing deleted; check them before renaming them back)`)
      else c.out.notices.push(`git repo ${what}, which chimp had disabled, was turned back on by a command: disabled again by renaming ${renamed.join(", ")} to ${glob}`)
    }
  }

  /** Quita un archivo o enlace `.git` nuevo (si sigue siendo el mismo, con el SafetyFs); el repo al que lleva no se toca. */
  private async removePointer(path: string, r: Resolved, t: Target, known: boolean, c: Ctx): Promise<void> {
    const res = this.o.fs ? (await this.o.fs([{ op: "rm", dir: dirname(path), name: basename(path), id: r.self.devIno }], c.deadline - performance.now()))[0] : "fail"
    const where = `${known ? "the existing git repo" : "a folder chimp does not know as a git repo"} ${c.rel(t.gitDir)}`
    if (res !== "ok") {
      // sigue siendo nuevo: se vuelve a intentar después del siguiente comando
      this.unsettled.add(r.self.id)
      if (res !== "gone") c.out.notices.push(`COULD NOT remove the new ${c.rel(path)}, which points to ${where}. Do not run git there before checking it`)
      return
    }
    this.unsettled.delete(r.self.id)
    c.out.removed.push({ path, target: t.gitDir, known })
    c.out.notices.push(`new ${c.rel(path)} pointed to ${where}: removed that ${r.kind === "link" ? "link" : "file"} (what it led to was not touched)`)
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
