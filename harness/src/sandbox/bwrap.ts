// La jaula de bubblewrap para los comandos de bash (SP8). Todo el sistema de solo lectura, un /dev y un /proc nuevos;
// escribibles solo el proyecto, la carpeta de trabajo de la SESIÓN (el `cwd` que elige el modelo solo cambia el
// directorio), las cachés propias de la jaula para ese proyecto (`<cache>/chimp-jail/<hash>`, ver jailCacheDir y
// jailCacheEnv: las cachés reales del usuario quedan de solo lectura) y las rutas que el usuario agregue. /tmp es una
// carpeta privada de la sesión (el /tmp real, con los sockets de tmux, ssh-agent, X11 o VS Code, no se ve). Tapados: /mnt
// entero (las unidades de Windows; el proyecto se vuelve a montar encima si vive ahí) y /run entero (el interop de WSL,
// el bus del sistema y el del usuario, docker, snapd…; con la red encendida vuelve, de solo lectura, el DNS:
// /run/systemd/resolve y el destino real de /etc/resolv.conf, que en WSL está en /mnt/wsl; sin red, nada), y las llaves
// (chimp, ssh, nubes, gestores de contraseñas, historiales…), con máscaras de solo lectura; un oculto que es un enlace se
// tapa en su destino real (o nada, si el destino ya no se ve). Todo `.git` (el del proyecto, los anidados, los de
// submódulos, la carpeta a la que lleva un archivo `.git`) es de solo lectura; un proyecto sin `.git` recibe una carpeta
// vacía de solo lectura en su lugar (sin `git init` en la raíz); en el perfil "git" (`gitWritable`) el del proyecto se
// puede escribir salvo `hooks`, `config`, `config.worktree`, `commondir` y `gitdir` (y git.ts revisa durante y
// después que nada más cambió). La caché de chimp (`<cache>/chimp`) nunca se escribe. Sin nuevos espacios de usuario
// (`--disable-userns`), espacio de procesos propio (`--unshare-pid`: ningún nieto con `setsid` sobrevive a la jaula; el
// `setsid` de bash.ts queda por fuera y killGroup / sessionMembers / los puertos siguen funcionando desde el /proc de
// fuera), sin vsock ni io_uring (filtro seccomp, seccomp.ts). Red opcional (`--unshare-net`).
//
// Este módulo arma argumentos, prepara la carpeta /tmp de la sesión (con el archivo vacío de las máscaras y el filtro)
// y prueba si bwrap sirve; quién lo usa y cuándo lo decide tools/bash.ts (que también quita del entorno lo de
// SANDBOX_ENV_DENY, agrega jailCacheEnv, pasa el filtro en el descriptor SECCOMP_FD, ver openSeccomp, y alrededor de cada
// comando toma gitSnapshot antes, corre gitWatch mientras vive y gitCheck + restore al terminar).
import { createHash } from "node:crypto"
import { chmodSync, closeSync, constants, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs"
import { dirname, isAbsolute, join, relative, resolve } from "node:path"
import { isInside } from "../tools/util"
import { xdgBase } from "../xdg"
import { cachedGitEntries, commonDirOf, gitdirOfFile, readText, watchedGitDirs, type GitWalk } from "./git"
import { SECCOMP_FD, seccompProgram } from "./seccomp"

export { cachedGitEntries, gitCheck, gitSnapshot, gitSnapshotAsync, gitWatch, GIT_WALK_TTL_MS, invalidateGitWalks, type GitState, type GitWatch } from "./git"
export { SECCOMP_FD } from "./seccomp"

export interface SandboxSettings {
  mode: "auto" | "on" | "off"
  network: boolean
  /** Rutas absolutas o `~/…` que también se pueden escribir. */
  writable: string[]
  /** Rutas absolutas o `~/…` que también se tapan. */
  hidden: string[]
}

export interface SandboxPlan {
  project: string
  /** La carpeta de trabajo de la sesión: escribible (si no queda dentro del proyecto). */
  sessionCwd: string
  /** Donde arranca el comando (`--chdir`, el `cwd` de la herramienta): nunca agrega escritura ni destapa nada. */
  chdir: string
  home: string
  settings: SandboxSettings
  /** La carpeta privada de la sesión que se monta como /tmp (ver prepareSandbox). */
  tmpDir: string
  /** La carpeta REAL de configuración de chimp (chimpConfigDir(): respeta XDG_CONFIG_HOME); se tapa. */
  configDir: string
  /** XDG_RUNTIME_DIR o /run/user/<uid> (sandboxRuntimeDir): el bus de sesión y otros sockets; se tapa. */
  runtimeDir: string
  /** La carpeta de cachés del usuario (sandboxCacheHome: XDG_CACHE_HOME o ~/.cache). Su `chimp` queda de solo lectura;
   * su `chimp-jail` es la única caché escribible (jailCacheEnv). */
  cacheHome: string
  uid: number
  /** Qué hay en una ruta, siguiendo enlaces (inyectable en pruebas; `statKind` para el sistema de archivos de verdad). */
  exists: (p: string) => "dir" | "file" | null
  /** La ruta real (siguiendo enlaces) de p, o p si no existe (`realPath` para el sistema de verdad). Con ella se tapan
   * los destinos reales de los ocultos que son enlaces (bwrap no monta sobre un enlace) y se montan los escribibles. */
  realpath: (p: string) => string
  /** Más rutas que nunca se vuelven escribibles (p. ej. la carpeta de datos de chimp si XDG_DATA_HOME la mueve). */
  readonly?: string[]
  /** El perfil "git": el `.git` del proyecto (y, en un worktree, su carpeta de git y la común; si es un enlace, su
   * destino) se puede escribir salvo `hooks`, `config`, `config.worktree`, `commondir` y `gitdir` (los de cada worktree y
   * submódulo también quedan de solo lectura). Al terminar, gitSnapshot/gitCheck. */
  gitWritable?: boolean
  /** Con gitWritable, el comando es `git init` / `git clone … .` en la raíz: un proyecto sin `.git` lo puede crear (sin
   * esto, un proyecto sin `.git` recibe una carpeta vacía de solo lectura en su lugar). gitCheck lo neutraliza después. */
  gitInit?: boolean
  /** Los nombres de una carpeta (para los `~/.*_history`). Por omisión, el sistema de archivos. */
  readdir?: (p: string) => string[]
  /** Los `.git` de un árbol (por omisión findGitEntries, acotada). */
  findGit?: (root: string) => GitWalk
  /** El contenido de un archivo (el `.git` de un worktree). Por omisión, el sistema de archivos. */
  readText?: (p: string) => string | null
  /** El filtro seccomp en el descriptor SECCOMP_FD (`--seccomp 3`; quien lanza pasa openSeccomp en stdio[3]). Por
   * omisión, sí. */
  seccomp?: boolean
  /** `--unshare-pid` (por omisión, sí). */
  pidNamespace?: boolean
}

/** Dentro de algo escribible, lo que queda de solo lectura (relativo a HOME): los paquetes que `npx` corre (si el usuario
 * agrega ~/.npm a sus escribibles). */
const READONLY_IN_CACHES: string[] = [".npm/_npx"]

/** Lo que se tapa (relativo a HOME): llaves y consentimiento de chimp, SSH, nubes, GPG, credenciales de git y de
 * registros de paquetes, gestores de contraseñas, otros agentes, el historial de bash (y todo `~/.*_history`, ver
 * sandboxMounts). La carpeta real de chimp va aparte (configDir). */
export const DEFAULT_HIDDEN: string[] = [
  ".config/chimp",
  ".ssh",
  ".aws",
  ".gnupg",
  ".config/gh",
  ".docker",
  ".kube",
  ".netrc",
  ".claude",
  ".claude.json",
  ".git-credentials",
  ".config/git/credentials",
  ".npmrc",
  ".yarnrc.yml",
  ".pypirc",
  ".cargo/credentials.toml",
  ".config/gcloud",
  ".azure",
  ".vault-token",
  ".local/share/keyrings",
  ".local/share/pki",
  ".password-store",
  ".config/op",
  ".config/opencode",
  ".openclaw",
  ".hermes",
  ".terraform.d",
  ".bash_history",
]

/** Un historial de la shell o de un REPL en HOME (`.python_history`, `.mysql_history`…): se tapa. */
export const HISTORY_FILE = /^\.[^/]+_history$/

/** Los sockets de docker (dan root en el host a quien esté en el grupo docker): se tapan con un archivo vacío (si no
 * quedan ya debajo de /run, que se tapa entero). */
export const DOCKER_SOCKETS: string[] = ["/var/run/docker.sock", "/run/docker.sock"]

/** Carpetas del sistema tapadas enteras (si existen): las unidades de Windows y /run (sockets y buses). */
export const SYSTEM_HIDDEN: string[] = ["/mnt", "/run"]

/** Lo que vuelve (de solo lectura, en su ruta real) si quedó debajo de algo tapado y la red está encendida: el DNS. En
 * WSL /etc/resolv.conf es un enlace a /mnt/wsl/resolv.conf; con systemd-resolved, a
 * /run/systemd/resolve/stub-resolv.conf. Sin red no vuelve nada: el socket varlink de resolved (io.systemd.Resolve)
 * resuelve nombres FUERA del espacio de red de la jaula (un canal para sacar datos por DNS). */
export const SYSTEM_KEEP: string[] = ["/etc/resolv.conf", "/run/systemd/resolve"]

/** La carpeta de cachés de la jaula, dentro de la del usuario (una subcarpeta por proyecto, jailCacheDir). */
export const JAIL_CACHE = "chimp-jail"

/** Las variables que no pasan a un comando en la jaula: llevan a sockets o servicios de fuera (interop de WSL, bus de
 * sesión, docker, ssh-agent, tmux, X11/Wayland). Más las VSCODE_IPC_HOOK* (sandboxEnvDenied). */
export const SANDBOX_ENV_DENY: string[] = [
  "WSL_INTEROP",
  "WSLENV",
  "DBUS_SESSION_BUS_ADDRESS",
  "XDG_RUNTIME_DIR",
  "DOCKER_HOST",
  "SSH_AUTH_SOCK",
  "TMUX",
  "TMUX_PANE",
  "DISPLAY",
  "WAYLAND_DISPLAY",
]

/** ¿Esta variable se quita del entorno de un comando en la jaula? */
export function sandboxEnvDenied(name: string): boolean {
  return SANDBOX_ENV_DENY.includes(name) || name.startsWith("VSCODE_IPC_HOOK")
}

/** Una copia del entorno sin lo que sandboxEnvDenied quita. */
export function sandboxEnv(env: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(env)) if (!sandboxEnvDenied(k)) out[k] = v
  return out
}

/** La carpeta de cachés del usuario: XDG_CACHE_HOME (solo si es absoluta) o ~/.cache. */
export function sandboxCacheHome(env: Record<string, string | undefined>, home: string): string {
  return xdgBase(env.XDG_CACHE_HOME) ?? join(home, ".cache")
}

/** La carpeta de cachés de la jaula de un proyecto: `<cache>/chimp-jail/<16 hex del sha256 de la raíz>` (un proyecto no
 * puede envenenar la caché que usa otro). */
export function jailCacheDir(cacheHome: string, project: string): string {
  const id = createHash("sha256").update(resolve(project)).digest("hex").slice(0, 16)
  return join(resolve(cacheHome), JAIL_CACHE, id)
}

/**
 * Las variables que llevan las cachés de las herramientas a la de la jaula (`cacheRoot` = jailCacheDir): XDG, npm, bun,
 * yarn, pnpm (npm_config_store_dir), Go, pip, uv y Gradle. Las reales del usuario quedan de solo lectura. No se cambia
 * CARGO_HOME (ahí viven también los binarios y la configuración de cargo): ~/.cargo/registry es de solo lectura y
 * `cargo fetch` de algo nuevo necesita `sandbox: false`. Maven (~/.m2, MAVEN_OPTS) igual: de solo lectura.
 */
export function jailCacheEnv(cacheRoot: string): Record<string, string> {
  const r = resolve(cacheRoot)
  return {
    XDG_CACHE_HOME: join(r, "xdg"),
    npm_config_cache: join(r, "npm"),
    BUN_INSTALL_CACHE_DIR: join(r, "bun"),
    YARN_CACHE_FOLDER: join(r, "yarn"),
    npm_config_store_dir: join(r, "pnpm-store"),
    GOCACHE: join(r, "go-build"),
    GOMODCACHE: join(r, "go-mod"),
    PIP_CACHE_DIR: join(r, "pip"),
    UV_CACHE_DIR: join(r, "uv"),
    GRADLE_USER_HOME: join(r, "gradle"),
  }
}

/** Los datos de chimp (relativos a HOME): de solo lectura dentro de la jaula. */
const CHIMP_DATA = ".local/share/chimp"

/** La línea que se agrega a la salida de un comando que chocó con la jaula. */
export const SANDBOX_HINT =
  "This ran inside chimp's sandbox (read-only outside the project; ~/.ssh and keys hidden). If it really needs that, rerun with sandbox: false (asks the user)."

/** La ruta real de p (siguiendo enlaces), o p tal cual si no existe. */
export function realPath(p: string): string {
  try {
    return realpathSync.native(p)
  } catch {
    return p
  }
}

/** Qué hay en una ruta del sistema de archivos (siguiendo enlaces): carpeta, otra cosa o nada. */
export function statKind(p: string): "dir" | "file" | null {
  try {
    return statSync(p).isDirectory() ? "dir" : "file"
  } catch {
    return null
  }
}

/** La carpeta de runtime del usuario: XDG_RUNTIME_DIR (solo si es absoluta) o /run/user/<uid>. */
export function sandboxRuntimeDir(env: Record<string, string | undefined>, uid: number): string {
  return xdgBase(env.XDG_RUNTIME_DIR) ?? `/run/user/${uid}`
}

/** El archivo vacío con el que se tapan los archivos ocultos: junto a la carpeta /tmp de la sesión (no dentro: ahí la
 * jaula escribe). No es /dev/null: así quien lo lea ve un archivo vacío y no un "Permission denied". */
export function sandboxEmptyFile(tmpDir: string): string {
  return `${resolve(tmpDir)}.empty`
}

/** El archivo con el filtro seccomp (seccomp.ts), también junto a la carpeta /tmp de la sesión. */
export function sandboxSeccompFile(tmpDir: string): string {
  return `${resolve(tmpDir)}.seccomp`
}

/**
 * Abre el filtro para UN comando (sin seguir enlaces): el descriptor va en `stdio[SECCOMP_FD]` al lanzar bwrap y se
 * cierra después de lanzarlo. Uno nuevo cada vez: bwrap lo lee hasta el final y la posición se comparte.
 */
export function openSeccomp(tmpDir: string): number {
  return openSync(sandboxSeccompFile(tmpDir), constants.O_RDONLY | constants.O_NOFOLLOW)
}

/** Un archivo propio de solo lectura con exactamente `data` (si alguien lo cambió, se reescribe). */
function ownFile(f: string, data: Uint8Array, uid: number, what: string): void {
  try {
    writeFileSync(f, data, { flag: "wx", mode: 0o444 })
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e
  }
  const s = lstatSync(f)
  if (!s.isFile() || s.uid !== uid) throw new Error(`the sandbox's ${what} ${f} is not a file owned by this user`)
  if (!Buffer.from(readFileSync(f)).equals(Buffer.from(data)) || (s.mode & 0o777) !== 0o444) {
    chmodSync(f, 0o600)
    writeFileSync(f, data)
    chmodSync(f, 0o444)
  }
}

/** ¿Alguna de `paths` coincide con, contiene o queda dentro de una de `writable`? La primera que sí, o null. */
function overlapping(paths: string[], writable: string[]): { path: string; w: string } | null {
  for (const path of paths) for (const w of writable) if (within(path, resolve(w)) || within(resolve(w), path)) return { path, w }
  return null
}

/**
 * Crea (o revisa) la carpeta /tmp de la sesión (0700), el archivo vacío de las máscaras y el del filtro seccomp (0444) y,
 * con `jailCache`, la carpeta de cachés de la jaula (0700). Falla (cerrado: sin esto la jaula no corre) si la carpeta /tmp
 * pasa por un enlace, si algo existe y no es del usuario (o no es una carpeta / un archivo normal: un enlace plantado en
 * un /tmp compartido), o si la carpeta /tmp o sus dos archivos quedan dentro (o encima) de algo escribible en la jaula
 * (`writable`: sandboxMounts(plan).writable): desde dentro se podría cambiar el archivo vacío por un enlace a una llave.
 */
export function prepareSandbox(p: { tmpDir: string; uid: number; writable?: string[]; jailCache?: string }): void {
  const dir = resolve(p.tmpDir)
  const parent = dirname(dir)
  if (realPath(parent) !== parent) throw new Error(`the sandbox's /tmp folder ${dir} is under a link (${parent} is really ${realPath(parent)})`)
  const own = [dir, sandboxEmptyFile(dir), sandboxSeccompFile(dir)]
  const hit = overlapping(own, p.writable ?? [])
  if (hit) throw new Error(`the sandbox's ${hit.path} would be writable inside the sandbox (${hit.w}): use a folder outside the project`)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const d = lstatSync(dir)
  if (!d.isDirectory() || d.uid !== p.uid) throw new Error(`the sandbox's /tmp folder ${dir} is not a folder owned by this user`)
  if ((d.mode & 0o777) !== 0o700) chmodSync(dir, 0o700)
  ownFile(sandboxEmptyFile(dir), new Uint8Array(0), p.uid, "empty file")
  ownFile(sandboxSeccompFile(dir), seccompProgram(), p.uid, "seccomp filter")
  if (p.jailCache) {
    const c = resolve(p.jailCache)
    mkdirSync(c, { recursive: true, mode: 0o700 })
    const s = lstatSync(c)
    if (!s.isDirectory() || s.uid !== p.uid) throw new Error(`the sandbox's cache folder ${c} is not a folder owned by this user`)
  }
}

/** ¿p es root o queda debajo? Solo léxico: las rutas llegan ya resueltas. */
function within(p: string, root: string): boolean {
  const rel = relative(root, p)
  return rel === "" || (rel !== ".." && !rel.startsWith("../") && !isAbsolute(rel))
}

/** `~`, `~/x` o una ruta absoluta → absoluta normalizada; otra cosa (relativa) → null. */
function expand(p: string, home: string): string | null {
  if (p === "~") return resolve(home)
  if (p.startsWith("~/")) return resolve(home, p.slice(2))
  return isAbsolute(p) ? resolve(p) : null
}

function listNames(p: string): string[] {
  try {
    return readdirSync(p)
  } catch {
    return []
  }
}

export interface SandboxMounts {
  /** Lo que se monta escribible (`--bind X X`, rutas reales), sin repetidos ni rutas debajo de otra ya escribible. /tmp
   * no está: siempre es la carpeta de la sesión (`--bind tmpDir /tmp`). */
  writable: string[]
  /**
   * Lo que queda de solo lectura DENTRO de lo escribible: `pin` (`--bind X X`: se vuelve punto de montaje y ya no se
   * puede renombrar ni borrar, p. ej. el `.git` del perfil git), `ro` (`--ro-bind X X`, p. ej. todo `.git` fuera del
   * perfil git) y `empty` (no existe: una carpeta vacía de solo lectura, para que no se cree).
   */
  pinned: { path: string; how: "pin" | "ro" | "empty" }[]
  /** Lo que se tapa y que existe (en su ruta real): una carpeta con un tmpfs de solo lectura, un archivo con el vacío. */
  masks: { path: string; kind: "dir" | "file" }[]
  /** Carpetas del sistema tapadas enteras (tmpfs de solo lectura): /mnt, /run y la carpeta de runtime si está fuera. */
  system: string[]
  /** Lo que vuelve de solo lectura debajo de lo tapado (SYSTEM_KEEP, en su ruta real): el DNS. */
  keep: string[]
  /** Los sockets de docker que existen fuera de lo tapado (se tapan con el archivo vacío). */
  sockets: string[]
  /** Lo descartado, con el motivo (en inglés: va al aviso de la configuración). */
  dropped: { path: string; why: string }[]
  /** Avisos (en inglés): p. ej. la búsqueda de `.git` anidados se cortó en un árbol grande. */
  warnings: string[]
}

/**
 * Las rutas de la jaula. Ningún escribible puede ser `/`, HOME, un ancestro de HOME, contener o estar dentro de una
 * carpeta oculta (exista o no: si no existe, escribir el padre permitiría crearla; también el destino real de un oculto
 * que es enlace) ni tocar los datos de chimp o su caché; se descarta con el motivo. Excepción: una ruta que el USUARIO
 * tapó dentro del proyecto o de la carpeta de la sesión (un `.env`) no les quita la escritura: queda tapada igual (las
 * máscaras van después de los binds y un punto de montaje no se borra ni se renombra). Lo oculto no puede ser `/` ni
 * tapar el proyecto o la carpeta de la sesión; la carpeta de `--chdir` no cuenta (si no, el modelo destaparía ~/.ssh
 * eligiéndola como cwd).
 */
export function sandboxMounts(p: SandboxPlan): SandboxMounts {
  const home = resolve(p.home)
  // cada ruta se consulta una vez (en /mnt de WSL cada stat cuesta)
  const realSeen = new Map<string, string>()
  const real = (x: string) => {
    let r = realSeen.get(x)
    if (r === undefined) realSeen.set(x, (r = resolve(p.realpath(x))))
    return r
  }
  const kindSeen = new Map<string, "dir" | "file" | null>()
  const exists = (x: string) => {
    let k = kindSeen.get(x)
    if (k === undefined) kindSeen.set(x, (k = p.exists(x)))
    return k
  }
  const dropped: SandboxMounts["dropped"] = []
  const warnings: string[] = []
  const hidden: string[] = []
  const config = resolve(p.configDir)
  const histories = (p.readdir ?? listNames)(home).filter((n) => HISTORY_FILE.test(n) && !DEFAULT_HIDDEN.includes(n))
  const defaultRel = [...DEFAULT_HIDDEN, ...histories.sort()]
  const defaults = [...defaultRel.map((r) => join(home, r)), config]
  const guard = [resolve(p.project), resolve(p.sessionCwd)]
  for (const raw of [...defaultRel.map((r) => `~/${r}`), config, ...p.settings.hidden]) {
    const abs = expand(raw, home)
    if (!abs) dropped.push({ path: raw, why: "hidden paths must be absolute or start with ~/" })
    else if (abs === "/") dropped.push({ path: raw, why: "can not hide the whole file system" })
    else if (guard.some((g) => within(g, abs) || within(real(g), real(abs)))) dropped.push({ path: raw, why: "would hide the project or the working folder" })
    else if (!hidden.includes(abs)) hidden.push(abs)
  }
  // el destino real de cada oculto que existe (un enlace como ~/.aws → /mnt/c/…: se tapa ahí, o nada si ya no se ve)
  const targets = hidden.flatMap((h) => {
    const kind = exists(h)
    return kind ? [{ path: real(h), kind }] : []
  })
  const cacheHome = resolve(p.cacheHome)
  const jailCache = jailCacheDir(cacheHome, p.project)
  const readonly = [join(home, CHIMP_DATA), join(cacheHome, "chimp"), ...(p.readonly ?? []).map((r) => resolve(r))]
  const hiddenAll = [...new Set([...hidden, ...defaults, ...targets.map((t) => t.path)])]
  const why = (abs: string, top: boolean): string | null => {
    if (abs === "/") return "the whole file system can not be writable"
    if (abs === home) return "the whole home folder can not be writable"
    if (within(home, abs)) return "contains the home folder"
    // las ocultas por omisión cuentan aunque no se puedan tapar (un proyecto dentro de ~/.ssh: se ve, pero no se escribe)
    const h = hiddenAll.find((x) => within(abs, x) || (within(x, abs) && (!top || defaults.includes(x))))
    if (h) return within(abs, h) ? `inside a hidden folder (${h})` : `contains a hidden folder (${h})`
    const r = readonly.find((x) => within(x, abs) || within(abs, x))
    if (r) return within(abs, r) ? `inside chimp's own files (${r}), which stay read-only` : `contains chimp's own files (${r}), which stay read-only`
    return null
  }
  // el perfil git en un worktree: su carpeta de git y la común (fuera del proyecto) también se escriben
  const read = p.readText ?? readText
  const projectGit = join(resolve(p.project), ".git")
  const gitDirs: string[] = []
  if (p.gitWritable) {
    const k = exists(projectGit)
    if (k === "dir") gitDirs.push(real(projectGit))
    else if (k === "file") {
      const g = gitdirOfFile(projectGit, read)
      if (g && exists(g) === "dir") {
        const gd = real(g)
        gitDirs.push(gd, real(commonDirOf(gd, read)))
      }
    }
  }
  // en orden: proyecto, carpeta de la sesión, caché de la jaula, git del perfil git, las del usuario. Las rutas reales:
  // bwrap no monta sobre un enlace (y un enlace a /mnt ya no llevaría a nada)
  const wanted: { raw: string; abs: string | null; top?: boolean; silent?: boolean }[] = [
    { raw: p.project, abs: resolve(p.project), top: true },
    { raw: p.sessionCwd, abs: resolve(p.sessionCwd), top: true },
    { raw: jailCache, abs: jailCache, silent: true },
    ...gitDirs.map((g) => ({ raw: g, abs: g, top: true })),
    ...p.settings.writable.map((raw) => ({ raw, abs: expand(raw, home) })),
  ]
  const ok: string[] = []
  for (const w of wanted) {
    if (!w.abs) {
      dropped.push({ path: w.raw, why: "writable paths must be absolute or start with ~/" })
      continue
    }
    if (ok.includes(w.abs) || dropped.some((d) => d.path === w.raw)) continue
    const bad = why(w.abs, !!w.top) ?? (real(w.abs) !== w.abs ? why(real(w.abs), !!w.top) : null)
    if (bad) dropped.push({ path: w.raw, why: bad })
    else if (!exists(w.abs)) {
      if (!w.silent) dropped.push({ path: w.raw, why: "does not exist" })
    } else if (!ok.includes(real(w.abs))) ok.push(real(w.abs))
  }
  // sin rutas debajo de otra escribible (la carpeta de la sesión dentro del proyecto)
  const writable = ok.filter((a) => !ok.some((b) => b !== a && within(a, b)))
  const canWrite = (x: string) => writable.some((w) => within(x, w))

  // lo que correría después FUERA de la jaula: todo `.git` (y en el perfil git, hooks y config), npx
  const pinned: SandboxMounts["pinned"] = []
  const pin = (path: string, how: "pin" | "ro" | "empty") => {
    if (!pinned.some((x) => x.path === path)) pinned.push({ path, how })
  }
  const roPinned = (x: string) => pinned.some((y) => y.how === "ro" && within(x, y.path))
  // un `.git` (siguiendo un enlace: se monta su destino) y, si es un archivo `gitdir:`, la carpeta de git a la que lleva
  // (no se llama `.git`: si queda en algo escribible, la jaula le cambiaría la config)
  const roGit = (g: string) => {
    const t = real(g)
    const k = exists(t)
    if (k && canWrite(t) && !roPinned(t)) pin(t, "ro")
    if (k !== "file") return
    const gd = gitdirOfFile(t, read)
    if (!gd || exists(gd) !== "dir") return
    // las del perfil git (el worktree del proyecto) son escribibles a propósito
    for (const d of [real(gd), real(commonDirOf(real(gd), read))]) if (!gitDirs.includes(d) && exists(d) === "dir" && canWrite(d) && !roPinned(d)) pin(d, "ro")
  }
  // un `.git` escribible del perfil git: punto de montaje (no se cambia por otro); hooks, config, config.worktree,
  // commondir y gitdir de solo lectura, y los de cada worktree y submódulo igual
  const gitProfile = (gd: string) => {
    if (gd !== jailCache && canWrite(gd) && !writable.includes(gd)) pin(gd, "pin")
    // la carpeta de git de un worktree no tiene hooks (usa los de la común)
    const common = real(commonDirOf(gd, read)) === gd
    for (const d of exists(gd) === "dir" ? [gd, ...watchedGitDirs(gd).filter((x) => x !== gd && within(x, gd))] : []) {
      const top = (d === gd && common) || within(d, join(gd, "modules"))
      if (top) pin(join(d, "hooks"), exists(join(d, "hooks")) === "dir" ? "ro" : "empty")
      for (const f of ["config", "config.worktree", "commondir", "gitdir"]) if (exists(join(d, f)) === "file") pin(join(d, f), "ro")
    }
  }
  // fuera del perfil git, todo `.git` de lo escribible (el de cada raíz y los anidados, carpeta o archivo) es de solo
  // lectura; en el perfil git, el `.git` carpeta del proyecto no (gitProfile), pero el archivo de un worktree sí
  const findGit = p.findGit ?? ((root: string) => cachedGitEntries(root, !!p.gitWritable))
  const profileGit = !!p.gitWritable && exists(projectGit) === "dir"
  for (const root of writable) {
    if (root === jailCache || gitDirs.includes(root)) continue
    const walk = findGit(root)
    for (const g of [join(root, ".git"), ...walk.found]) {
      if (!exists(g) || (profileGit && real(g) === real(projectGit))) continue
      roGit(g)
    }
    if (walk.capped) warnings.push(`the search for nested .git folders in ${root} stopped early (a big tree): deeper ones stay writable`)
  }
  // un proyecto sin `.git` (ni siquiera un enlace roto): una carpeta vacía de solo lectura en su lugar, para que no haya
  // `git init` en la raíz (el `git status` de fuera lo leería mientras el comando corre). Salvo `git init` / `git clone .`
  // en el perfil git. bwrap deja afuera esa carpeta vacía (su punto de montaje): gitCheck la quita al terminar
  const projectReal = real(resolve(p.project))
  if (writable.includes(projectReal) && !(p.gitWritable && p.gitInit)) {
    const dotGit = join(projectReal, ".git")
    if (!exists(dotGit) && !(p.readdir ?? listNames)(projectReal).includes(".git")) pin(dotGit, "empty")
  }
  for (const gd of gitDirs) gitProfile(gd)
  for (const r of READONLY_IN_CACHES) {
    const abs = join(home, r)
    if (canWrite(abs)) pin(abs, exists(abs) === "dir" ? "ro" : "empty")
  }

  // /mnt, /run y la carpeta de runtime (si está fuera de /run): tapadas enteras (lo escribible que viva ahí se vuelve a
  // montar encima; las fuentes de los binds se leen del sistema de verdad, así que /tmp de la sesión puede vivir ahí). La
  // de runtime no puede ser `/` ni contener HOME (se perderían las herramientas); el cwd del modelo no cuenta
  const system: string[] = []
  for (const s of [...SYSTEM_HIDDEN, resolve(p.runtimeDir), `/run/user/${p.uid}`]) {
    if (system.some((x) => within(s, x)) || exists(s) !== "dir") continue
    if (!SYSTEM_HIDDEN.includes(s) && (s === "/" || within(home, s))) continue
    system.push(s)
  }
  const keep: string[] = []
  for (const k of p.settings.network ? SYSTEM_KEEP : []) {
    if (!exists(k)) continue
    const r = real(k)
    if (system.some((s) => within(r, s)) && !keep.includes(r)) keep.push(r)
  }
  const sockets: string[] = []
  for (const s of DOCKER_SOCKETS) {
    if (!exists(s)) continue
    const r = real(s)
    if (!sockets.includes(r) && !system.some((x) => within(r, x))) sockets.push(r)
  }

  // una máscara que ya no se ve (dentro de algo tapado, del /tmp real o de otra máscara) y que no está en algo
  // escribible sobra; tampoco puede tapar el proyecto o la carpeta de la sesión (por su destino real)
  const gone = [...system, "/tmp"]
  const masks: SandboxMounts["masks"] = []
  for (const t of targets) {
    if (masks.some((m) => m.path === t.path)) continue
    if (gone.some((g) => within(t.path, g)) && !canWrite(t.path)) continue
    if (targets.some((o) => o.kind === "dir" && o.path !== t.path && within(t.path, o.path) && !canWrite(t.path))) continue
    if (writable.some((w) => within(w, t.path))) continue
    masks.push(t)
  }
  return { writable, pinned, masks, system, keep, sockets, dropped, warnings }
}

/**
 * Las opciones de bwrap (sin el binario ni el comando). Es un argv: las rutas con espacios van tal cual. El orden
 * importa: primero lo que se tapa entero (/mnt, /run…) y lo que vuelve de ahí (el DNS), después /tmp y lo escribible
 * (que puede volver a montarse dentro de /mnt), luego lo de solo lectura dentro de lo escribible y las máscaras, y al
 * final se vuelven de solo lectura los tmpfs (no antes: bwrap crea ahí los puntos de montaje). El archivo vacío y el
 * filtro son los de prepareSandbox. Falla si la carpeta /tmp de la sesión queda dentro de algo escribible.
 */
export function bwrapArgs(p: SandboxPlan): string[] {
  const m = sandboxMounts(p)
  const tmp = resolve(p.tmpDir)
  const empty = sandboxEmptyFile(tmp)
  const hit = overlapping([tmp, empty, sandboxSeccompFile(tmp)], m.writable)
  if (hit) throw new Error(`the sandbox's ${hit.path} would be writable inside the sandbox (${hit.w}): use a folder outside the project`)
  const a = ["--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc"]
  const ro: string[] = []
  const emptyDir = (x: string) => {
    a.push("--perms", "0555", "--tmpfs", x)
    ro.push(x)
  }
  for (const s of m.system) emptyDir(s)
  for (const k of m.keep) a.push("--ro-bind", k, k)
  for (const s of m.sockets) a.push("--ro-bind", empty, s)
  a.push("--bind", tmp, "/tmp")
  for (const w of m.writable) a.push("--bind", w, w)
  for (const x of m.pinned) {
    if (x.how === "pin") a.push("--bind", x.path, x.path)
    else if (x.how === "ro") a.push("--ro-bind", x.path, x.path)
    else emptyDir(x.path)
  }
  // las máscaras después de los binds: un oculto dentro de algo escribible sigue oculto
  for (const k of m.masks) {
    if (k.kind === "dir") emptyDir(k.path)
    else a.push("--ro-bind", empty, k.path)
  }
  for (const x of ro) a.push("--remount-ro", x)
  // sin espacios de usuario nuevos dentro (bwrap pide --unshare-user para --disable-userns)
  a.push("--unshare-user", "--disable-userns")
  if (p.pidNamespace !== false) a.push("--unshare-pid")
  if (!p.settings.network) a.push("--unshare-net")
  if (p.seccomp !== false) a.push("--seccomp", String(SECCOMP_FD))
  a.push("--die-with-parent", "--chdir", resolve(p.chdir))
  return a
}

/** [bwrap, ...opciones, "--", ...comando]. */
export function wrapArgv(bwrap: string, args: string[], inner: string[]): string[] {
  return [bwrap, ...args, "--", ...inner]
}

export interface SandboxProbe {
  ok: boolean
  bin: string | null
  why?: string
}

const WELL_KNOWN = ["/usr/bin", "/bin", "/usr/local/bin"]

/**
 * Busca un ejecutable por nombre y devuelve su ruta ABSOLUTA. Primero los sitios del sistema; luego solo las entradas
 * absolutas del PATH (se saltan vacías y relativas, p. ej. un `:` al final) y que no queden dentro de ninguna de las
 * carpetas `avoid` (el proyecto, la carpeta de trabajo). Así un `bwrap`/`setsid`/`bash` plantado en el proyecto nunca
 * se ejecuta. Devuelve undefined si no hay ninguno.
 */
export function trustedBinary(name: string, avoid: string[], pathVar: string | undefined): string | undefined {
  const ok = (p: string) => {
    try {
      const st = statSync(p)
      return st.isFile() && (st.mode & 0o111) !== 0
    } catch {
      return false
    }
  }
  for (const d of WELL_KNOWN) if (ok(`${d}/${name}`)) return `${d}/${name}`
  for (const d of (pathVar ?? "").split(":")) {
    if (!d || !isAbsolute(d)) continue
    const p = join(d, name)
    if (!ok(p)) continue
    if (avoid.some((a) => isInside(p, a))) continue
    return p
  }
  return undefined
}

/** Corre la prueba (env mínimo, tope de 3 s); `fd`, si viene, es el filtro seccomp en el descriptor SECCOMP_FD. */
function runProbe(argv: string[], fd?: number): { code: number; stderr: string } {
  try {
    const stdio: ("ignore" | "pipe" | number)[] = ["ignore", "ignore", "pipe"]
    if (fd !== undefined) stdio[SECCOMP_FD] = fd
    const r = Bun.spawnSync(argv, { env: { PATH: "/usr/bin:/bin" }, stdio: stdio as ["ignore", "ignore", "pipe"], timeout: 3000 })
    if (r.exitedDueToTimeout) return { code: -1, stderr: "it did not answer in 3 s" }
    return { code: r.exitCode ?? -1, stderr: r.stderr?.toString() ?? "" }
  } catch (e) {
    return { code: -1, stderr: (e as Error).message }
  }
}

export interface ProbeOptions {
  which?: (b: string) => string | null
  run?: (argv: string[]) => { code: number; stderr: string }
  /** Carpetas donde no se acepta un bwrap del PATH (por omisión, la carpeta actual). */
  avoid?: string[]
  /** Con la red apagada la prueba también usa `--unshare-net` (como la jaula). Por omisión, encendida. */
  network?: boolean
}

const cached = new Map<string, SandboxProbe>()

/**
 * ¿Sirve bwrap aquí? Lo busca y corre una jaula mínima con las opciones que no dependen de rutas (`--ro-bind / /`,
 * /dev, /proc, `--unshare-user --disable-userns --unshare-pid` y, sin red, `--unshare-net`; env mínimo, tope de 3 s).
 * La jaula entera (máscaras, filtro) se prueba aparte con probeSandbox. Sin `which`/`run`
 * el resultado se cachea (una vez por proceso para cada red y carpetas `avoid`); con ellos inyectados (pruebas) se
 * calcula siempre y no toca la caché.
 */
export function probeBwrap(o?: ProbeOptions): SandboxProbe {
  const injected = !!(o?.which || o?.run)
  const key = `${o?.network !== false}\0${(o?.avoid ?? []).join("\0")}`
  const hit = injected ? undefined : cached.get(key)
  if (hit) return hit
  const r = probeOnce(o)
  if (!injected) cached.set(key, r)
  return r
}

function probeOnce(o?: ProbeOptions): SandboxProbe {
  if (!o?.which && process.platform !== "linux") return { ok: false, bin: null, why: "the sandbox needs Linux (bubblewrap)" }
  const bin = o?.which ? o.which("bwrap") : (trustedBinary("bwrap", o?.avoid ?? [process.cwd()], process.env.PATH) ?? null)
  if (!bin) return { ok: false, bin: null, why: "bubblewrap is not installed (sudo apt install bubblewrap)" }
  const net = o?.network === false ? ["--unshare-net"] : []
  const r = (o?.run ?? runProbe)([bin, "--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc", "--unshare-user", "--disable-userns", "--unshare-pid", ...net, "--die-with-parent", "true"])
  if (r.code === 0) return { ok: true, bin }
  const line = r.stderr.split("\n").map((s) => s.trim()).find(Boolean) ?? `exit code ${r.code}`
  return { ok: false, bin, why: `bwrap does not work here: ${line}` }
}

/**
 * ¿Arranca la jaula de VERDAD con este plan? Corre `true` con exactamente las opciones de bwrapArgs (los montajes reales
 * del usuario: HOME con enlaces, /mnt, /run, el filtro seccomp en SECCOMP_FD) una vez al arrancar, para no descubrir en
 * el primer comando que algún montaje falla. Necesita prepareSandbox antes. `run` (pruebas) recibe el argv y el
 * descriptor del filtro (si lo hay); no se cachea.
 */
export function probeSandbox(plan: SandboxPlan, o: { bin: string; run?: (argv: string[], fd?: number) => { code: number; stderr: string } }): SandboxProbe {
  const truth = ["/usr/bin/true", "/bin/true"].find((t) => statKind(t) === "file") ?? "/usr/bin/true"
  let argv: string[]
  try {
    argv = wrapArgv(o.bin, bwrapArgs(plan), [truth])
  } catch (e) {
    return { ok: false, bin: o.bin, why: (e as Error).message }
  }
  let fd: number | undefined
  try {
    if (plan.seccomp !== false) fd = openSeccomp(plan.tmpDir)
  } catch (e) {
    return { ok: false, bin: o.bin, why: `the sandbox's seccomp filter can not be opened (run prepareSandbox first): ${(e as Error).message}` }
  }
  try {
    const r = (o.run ?? runProbe)(argv, fd)
    if (r.code === 0) return { ok: true, bin: o.bin }
    const line = r.stderr.split("\n").map((s) => s.trim()).find(Boolean) ?? `exit code ${r.code}`
    return { ok: false, bin: o.bin, why: `the sandbox does not start with these folders: ${line}` }
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

const ERROR_WORDS = /no such file|not found|cannot|can't|could not|couldn't|permission denied|does not exist|unable/i

/** Mensajes que en la jaula suelen ser de ella: sin ~/.ssh/known_hosts, o sin red (solo si la red está apagada o no se
 * sabe). */
const SSH_SIGNS = /host key verification failed/i
const NETWORK_SIGNS = /could not resolve host|network is unreachable/i

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

/**
 * La línea de ayuda si la salida trae señales de la jaula: "Read-only file system"/EROFS, "Host key verification
 * failed", sin red ("Could not resolve host", "Network is unreachable"; no si `network` es true), "Permission denied" en
 * una ruta fuera de lo escribible (sin `writable`, cualquiera; una ruta relativa cuenta como del proyecto; `~/x` se lee
 * con `home`; sin ruta, como `git@github.com: Permission denied (publickey)`, sí) o un error sobre una ruta oculta. Las
 * ocultas por omisión se reconocen como `~/x`, `$HOME/x` o `<home>/x` (sin `home`, cualquier ruta que termine así); las
 * del usuario, absolutas o `~/…` (una relativa no tapa nada: se ignora). Si no, null.
 */
export function sandboxHint(output: string, o?: { writable?: string[]; hidden?: string[]; home?: string; network?: boolean }): string | null {
  if (!output) return null
  if (/read-only file system|\bEROFS\b/i.test(output)) return SANDBOX_HINT
  if (SSH_SIGNS.test(output)) return SANDBOX_HINT
  if (o?.network !== true && NETWORK_SIGNS.test(output)) return SANDBOX_HINT
  const home = o?.home ? resolve(o.home) : undefined
  const tail = `(?=$|[/\\s'":,)])`
  const homeRel = (rel: string) => {
    const r = escapeRe(rel)
    const heads = ["~/", "\\$HOME/", "\\$\\{HOME\\}/"]
    if (home) heads.push(`${escapeRe(home)}/`)
    return home ? new RegExp(`(?:${heads.join("|")})${r}${tail}`) : new RegExp(`/${r}${tail}`)
  }
  const hiddenRe: RegExp[] = DEFAULT_HIDDEN.map(homeRel)
  for (const h of o?.hidden ?? []) {
    if (h.startsWith("~/")) hiddenRe.push(homeRel(h.slice(2)))
    else if (isAbsolute(h)) hiddenRe.push(new RegExp(`${escapeRe(resolve(h))}${tail}`))
  }
  for (const line of output.split("\n")) {
    if (ERROR_WORDS.test(line) && hiddenRe.some((r) => r.test(line))) return SANDBOX_HINT
    if (!/permission denied/i.test(line)) continue
    if (!o?.writable) return SANDBOX_HINT
    const paths = [...line.matchAll(/'([^']+)'|"([^"]+)"|(?:^|[\s:])((?:\/|\.{1,2}\/|~\/)[^\s:'"]*)/g)].map((m) => m[1] ?? m[2] ?? m[3]!)
    const abs = paths.map((x) => (x.startsWith("~/") ? (home ? resolve(home, x.slice(2)) : null) : x))
    // un `~/x` sin `home` no se puede ubicar: cuenta como fuera (HOME es de solo lectura)
    const outside = abs.filter((x) => x === null || (isAbsolute(x) && !o.writable!.some((w) => within(resolve(x), resolve(w)))))
    if (paths.length === 0 || outside.length > 0) return SANDBOX_HINT
  }
  return null
}
