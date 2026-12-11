// La jaula de bubblewrap para los comandos de bash (SP8). Todo el sistema de solo lectura, un /dev y un /proc nuevos;
// escribibles solo el proyecto, la carpeta de trabajo de la SESIÓN (el `cwd` que elige el modelo solo cambia el
// directorio), las cachés de herramientas que existan en HOME y las rutas que el usuario agregue. /tmp es una carpeta
// privada de la sesión (el /tmp real, con los sockets de tmux, ssh-agent, X11 o VS Code, no se ve). Tapados: /mnt entero
// (las unidades de Windows; el proyecto se vuelve a montar encima si vive ahí), /run/WSL (el interop de WSL: un .exe
// correría fuera de la jaula), la carpeta de runtime del usuario (el bus de sesión: `systemd-run --user` saldría), los
// sockets de docker y las llaves (chimp, ssh, nubes, gestores de contraseñas…), con máscaras de solo lectura. En el
// proyecto, `.git/hooks` y `.git/config` quedan de solo lectura (nada que corra después fuera de la jaula). Sin nuevos
// espacios de usuario dentro (`--disable-userns`). Red opcional (`--unshare-net`). NO se separa el espacio de procesos:
// el `setsid` de bash.ts queda por fuera y killGroup / sessionMembers / los puertos siguen funcionando.
//
// Este módulo arma argumentos, prepara la carpeta /tmp de la sesión y prueba si bwrap sirve; quién lo usa y cuándo lo
// decide tools/bash.ts (que también quita del entorno lo de SANDBOX_ENV_DENY).
import { chmodSync, lstatSync, mkdirSync, realpathSync, statSync, writeFileSync } from "node:fs"
import { isAbsolute, join, relative, resolve } from "node:path"
import { isInside } from "../tools/util"
import { xdgBase } from "../xdg"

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
  uid: number
  /** Qué hay en una ruta (inyectable en pruebas; `statKind` para el sistema de archivos de verdad). */
  exists: (p: string) => "dir" | "file" | null
  /** Más rutas que nunca se vuelven escribibles (p. ej. la carpeta de datos de chimp si XDG_DATA_HOME la mueve). */
  readonly?: string[]
  /** La ruta real (siguiendo enlaces) de lo que se tapa en el sistema, como /var/run/docker.sock (/var/run suele ser un
   * enlace a /run y bwrap no monta sobre un enlace). Por omisión, la ruta tal cual; `realPath` para el de verdad. */
  realpath?: (p: string) => string
}

/** Cachés de herramientas (relativas a HOME) que se pueden escribir si existen: instalar dependencias y compilar. De
 * ~/.gradle solo cachés y wrapper (en init.d / gradle.properties se plantaría código que gradle corre después). */
export const DEFAULT_WRITABLE_CACHES: string[] = [
  ".cache",
  ".npm",
  ".bun/install/cache",
  ".yarn",
  ".pnpm-store",
  ".cargo/registry",
  ".cargo/git",
  "go/pkg",
  ".m2",
  ".gradle/caches",
  ".gradle/wrapper",
]

/** Dentro de las cachés escribibles, lo que queda de solo lectura (relativo a HOME): los paquetes que `npx` corre. */
const READONLY_IN_CACHES: string[] = [".npm/_npx"]

/** Lo que se tapa (relativo a HOME): llaves y consentimiento de chimp, SSH, nubes, GPG, credenciales de git y de
 * registros de paquetes, gestores de contraseñas, el historial de bash. La carpeta real de chimp va aparte (configDir). */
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
  ".password-store",
  ".config/op",
  ".terraform.d",
  ".bash_history",
]

/** Los sockets de docker (dan root en el host a quien esté en el grupo docker): se tapan con un archivo vacío. */
export const DOCKER_SOCKETS: string[] = ["/var/run/docker.sock", "/run/docker.sock"]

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

/** Los datos de chimp (relativos a HOME): de solo lectura dentro de la jaula. */
const CHIMP_DATA = ".local/share/chimp"

/** La línea que se agrega a la salida de un comando que chocó con la jaula. */
export const SANDBOX_HINT =
  "This ran inside chimp's sandbox (read-only outside the project; ~/.ssh and keys hidden). If it really needs that, rerun with sandbox: false (asks the user)."

/** La ruta real de p (siguiendo enlaces), o p tal cual si no existe. */
export function realPath(p: string): string {
  try {
    return realpathSync(p)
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

/**
 * Crea (o revisa) la carpeta /tmp de la sesión (0700) y el archivo vacío de las máscaras (0444). Si alguno existe y no
 * es del usuario (o no es una carpeta / un archivo normal: un enlace plantado en un /tmp compartido), falla.
 */
export function prepareSandbox(p: { tmpDir: string; uid: number }): void {
  const dir = resolve(p.tmpDir)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const d = lstatSync(dir)
  if (!d.isDirectory() || d.uid !== p.uid) throw new Error(`the sandbox's /tmp folder ${dir} is not a folder owned by this user`)
  if ((d.mode & 0o777) !== 0o700) chmodSync(dir, 0o700)
  const f = sandboxEmptyFile(dir)
  try {
    writeFileSync(f, "", { flag: "wx", mode: 0o444 })
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e
  }
  const s = lstatSync(f)
  if (!s.isFile() || s.uid !== p.uid) throw new Error(`the sandbox's empty file ${f} is not a file owned by this user`)
  if (s.size !== 0) {
    chmodSync(f, 0o600)
    writeFileSync(f, "")
    chmodSync(f, 0o444)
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

export interface SandboxMounts {
  /** Lo que se monta escribible (`--bind X X`), sin repetidos ni rutas debajo de otra ya escribible. /tmp no está:
   * siempre es la carpeta de la sesión (`--bind tmpDir /tmp`). */
  writable: string[]
  /**
   * Lo que queda de solo lectura DENTRO de lo escribible: `pin` (`--bind X X`: se vuelve punto de montaje y ya no se
   * puede renombrar ni borrar, p. ej. `.git`, para que no se cambie por otro con hooks), `ro` (`--ro-bind X X`) y
   * `empty` (no existe: una carpeta vacía de solo lectura, para que no se cree).
   */
  pinned: { path: string; how: "pin" | "ro" | "empty" }[]
  /** Lo que se tapa y que existe: una carpeta con un tmpfs de solo lectura, un archivo con el archivo vacío. */
  masks: { path: string; kind: "dir" | "file" }[]
  /** Carpetas del sistema tapadas enteras (tmpfs de solo lectura): /mnt, /run/WSL, la carpeta de runtime. */
  system: string[]
  /** Los sockets de docker que existen (se tapan con el archivo vacío). */
  sockets: string[]
  /** Lo descartado, con el motivo (en inglés: va al aviso de la configuración). */
  dropped: { path: string; why: string }[]
}

/**
 * Las rutas de la jaula. Ningún escribible puede ser `/`, HOME, un ancestro de HOME, contener o estar dentro de una
 * carpeta oculta (exista o no: si no existe, escribir el padre permitiría crearla) ni tocar los datos de chimp; se
 * descarta con el motivo. Excepción: una ruta que el USUARIO tapó dentro del proyecto o de la carpeta de la sesión (un
 * `.env`) no les quita la escritura: queda tapada igual (las máscaras van después de los binds y un punto de montaje
 * no se borra ni se renombra). Lo oculto no puede ser `/` ni tapar el proyecto o la carpeta de la sesión; la carpeta
 * de `--chdir` no cuenta (si no, el modelo destaparía ~/.ssh eligiéndola como cwd).
 */
export function sandboxMounts(p: SandboxPlan): SandboxMounts {
  const home = resolve(p.home)
  const dropped: SandboxMounts["dropped"] = []
  const hidden: string[] = []
  const config = resolve(p.configDir)
  const defaults = [...DEFAULT_HIDDEN.map((r) => join(home, r)), config]
  const guard = [resolve(p.project), resolve(p.sessionCwd)]
  for (const raw of [...DEFAULT_HIDDEN.map((r) => `~/${r}`), config, ...p.settings.hidden]) {
    const abs = expand(raw, home)
    if (!abs) dropped.push({ path: raw, why: "hidden paths must be absolute or start with ~/" })
    else if (abs === "/") dropped.push({ path: raw, why: "can not hide the whole file system" })
    else if (guard.some((g) => within(g, abs))) dropped.push({ path: raw, why: "would hide the project or the working folder" })
    else if (!hidden.includes(abs)) hidden.push(abs)
  }
  const readonly = [join(home, CHIMP_DATA), ...(p.readonly ?? []).map((r) => resolve(r))]
  const why = (abs: string, top: boolean): string | null => {
    if (abs === "/") return "the whole file system can not be writable"
    if (abs === home) return "the whole home folder can not be writable"
    if (within(home, abs)) return "contains the home folder"
    // las ocultas por omisión cuentan aunque no se puedan tapar (un proyecto dentro de ~/.ssh: se ve, pero no se escribe)
    const h = [...hidden, ...defaults].find((x) => within(abs, x) || (within(x, abs) && (!top || defaults.includes(x))))
    if (h) return within(abs, h) ? `inside a hidden folder (${h})` : `contains a hidden folder (${h})`
    const r = readonly.find((x) => within(x, abs) || within(abs, x))
    if (r) return within(abs, r) ? `inside chimp's data (${r}), which stays read-only` : `contains chimp's data (${r}), which stays read-only`
    return null
  }
  // en orden: proyecto, carpeta de la sesión, cachés que existan (las que no, en silencio), las del usuario
  const wanted: { raw: string; abs: string | null; top?: boolean; silent?: boolean }[] = [
    { raw: p.project, abs: resolve(p.project), top: true },
    { raw: p.sessionCwd, abs: resolve(p.sessionCwd), top: true },
    ...DEFAULT_WRITABLE_CACHES.map((r) => ({ raw: `~/${r}`, abs: join(home, r), silent: true })),
    ...p.settings.writable.map((raw) => ({ raw, abs: expand(raw, home) })),
  ]
  const ok: string[] = []
  for (const w of wanted) {
    if (!w.abs) {
      dropped.push({ path: w.raw, why: "writable paths must be absolute or start with ~/" })
      continue
    }
    if (ok.includes(w.abs) || dropped.some((d) => d.path === w.raw)) continue
    const bad = why(w.abs, !!w.top)
    if (bad) dropped.push({ path: w.raw, why: bad })
    else if (!p.exists(w.abs)) {
      if (!w.silent) dropped.push({ path: w.raw, why: "does not exist" })
    } else ok.push(w.abs)
  }
  // sin rutas debajo de otra escribible (la carpeta de la sesión dentro del proyecto)
  const writable = ok.filter((a) => !ok.some((b) => b !== a && within(a, b)))
  const canWrite = (x: string) => writable.some((w) => within(x, w))

  // lo que correría después FUERA de la jaula: hooks y config de git del proyecto y de la carpeta de la sesión, npx
  const pinned: SandboxMounts["pinned"] = []
  const pin = (path: string, how: "pin" | "ro" | "empty") => {
    if (!pinned.some((x) => x.path === path)) pinned.push({ path, how })
  }
  for (const root of guard) {
    if (!canWrite(root)) continue
    const git = join(root, ".git")
    const kind = p.exists(git)
    if (kind === "file") pin(git, "ro") // un worktree: el archivo dice dónde está el repositorio
    else if (kind === "dir") {
      pin(git, "pin")
      pin(join(git, "hooks"), p.exists(join(git, "hooks")) === "dir" ? "ro" : "empty")
      if (p.exists(join(git, "config")) === "file") pin(join(git, "config"), "ro")
    }
  }
  for (const r of READONLY_IN_CACHES) {
    const abs = join(home, r)
    if (canWrite(abs)) pin(abs, p.exists(abs) === "dir" ? "ro" : "empty")
  }

  // /mnt, /run/WSL y la carpeta de runtime: tapadas enteras (lo escribible que viva ahí se vuelve a montar encima; las
  // fuentes de los binds se leen del sistema de verdad, así que /tmp de la sesión puede vivir ahí). La de runtime no
  // puede ser `/` ni contener HOME (se perderían las herramientas); el cwd del modelo no cuenta
  const system: string[] = []
  for (const s of ["/mnt", "/run/WSL", resolve(p.runtimeDir), `/run/user/${p.uid}`]) {
    if (system.includes(s) || p.exists(s) !== "dir") continue
    if (s !== "/mnt" && (s === "/" || within(home, s))) continue
    system.push(s)
  }
  const real = p.realpath ?? ((x: string) => x)
  const sockets: string[] = []
  for (const s of DOCKER_SOCKETS) {
    if (!p.exists(s)) continue
    const r = real(s)
    if (!sockets.includes(r)) sockets.push(r)
  }

  // una máscara que ya no se ve (dentro de algo tapado o del /tmp real) y que no está en algo escribible sobra
  const gone = [...system, "/tmp"]
  const masks: SandboxMounts["masks"] = []
  for (const h of hidden) {
    const kind = p.exists(h)
    if (!kind) continue
    if (gone.some((g) => within(h, g)) && !canWrite(h)) continue
    masks.push({ path: h, kind })
  }
  return { writable, pinned, masks, system, sockets, dropped }
}

/**
 * Las opciones de bwrap (sin el binario ni el comando). Es un argv: las rutas con espacios van tal cual. El orden
 * importa: primero lo que se tapa entero (/mnt…), después /tmp y lo escribible (que puede volver a montarse dentro de
 * /mnt), luego lo de solo lectura dentro de lo escribible y las máscaras, y al final se vuelven de solo lectura los tmpfs
 * (no antes: bwrap crea ahí los puntos de montaje). El archivo vacío es el de prepareSandbox.
 */
export function bwrapArgs(p: SandboxPlan): string[] {
  const m = sandboxMounts(p)
  const empty = sandboxEmptyFile(p.tmpDir)
  const a = ["--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc"]
  const ro: string[] = []
  const emptyDir = (x: string) => {
    a.push("--perms", "0555", "--tmpfs", x)
    ro.push(x)
  }
  for (const s of m.system) emptyDir(s)
  for (const s of m.sockets) a.push("--ro-bind", empty, s)
  a.push("--bind", resolve(p.tmpDir), "/tmp")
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
  if (!p.settings.network) a.push("--unshare-net")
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

function runProbe(argv: string[]): { code: number; stderr: string } {
  try {
    const r = Bun.spawnSync(argv, { env: { PATH: "/usr/bin:/bin" }, stdin: "ignore", stdout: "ignore", stderr: "pipe", timeout: 3000 })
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
 * /dev, /proc, `--unshare-user --disable-userns` y, sin red, `--unshare-net`; env mínimo, tope de 3 s). Sin `which`/`run`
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
  const r = (o?.run ?? runProbe)([bin, "--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc", "--unshare-user", "--disable-userns", ...net, "--die-with-parent", "true"])
  if (r.code === 0) return { ok: true, bin }
  const line = r.stderr.split("\n").map((s) => s.trim()).find(Boolean) ?? `exit code ${r.code}`
  return { ok: false, bin, why: `bwrap does not work here: ${line}` }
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
