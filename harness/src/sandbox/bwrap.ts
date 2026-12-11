// La jaula de bubblewrap para los comandos de bash (SP8). Todo el sistema de solo lectura (también /mnt/c), un /dev y
// un /proc nuevos; escribibles solo el proyecto, la carpeta de trabajo si queda fuera de él, /tmp, las cachés de
// herramientas que existan en HOME y las rutas que el usuario agregue; las llaves de chimp, ~/.ssh y compañía quedan
// tapadas (una carpeta vacía encima; un archivo, con /dev/null). Los datos de chimp (sesiones, respaldos de /undo) se
// ven pero no se pueden escribir. Red opcional (`--unshare-net`). NO se separa el espacio de procesos: el `setsid` de
// bash.ts queda por fuera y killGroup / sessionMembers / los puertos siguen funcionando.
//
// Este módulo solo arma argumentos y prueba si bwrap sirve; quién lo usa y cuándo lo decide tools/bash.ts.
import { statSync } from "node:fs"
import { isAbsolute, join, relative, resolve } from "node:path"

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
  cwd: string
  home: string
  settings: SandboxSettings
  /** Qué hay en una ruta (inyectable en pruebas; `statKind` para el sistema de archivos de verdad). */
  exists: (p: string) => "dir" | "file" | null
  /** Más rutas que nunca se vuelven escribibles (p. ej. la carpeta de datos de chimp si XDG_DATA_HOME la mueve). */
  readonly?: string[]
}

/** Cachés de herramientas (relativas a HOME) que se pueden escribir si existen: instalar dependencias y compilar. */
export const DEFAULT_WRITABLE_CACHES: string[] = [".cache", ".npm", ".bun/install/cache", ".yarn", ".pnpm-store", ".cargo/registry", ".cargo/git", "go/pkg", ".m2", ".gradle"]

/** Lo que se tapa (relativo a HOME): llaves y consentimiento de chimp, SSH, nubes, GPG, gh, docker, kube y .netrc. */
export const DEFAULT_HIDDEN: string[] = [".config/chimp", ".ssh", ".aws", ".gnupg", ".config/gh", ".docker", ".kube", ".netrc"]

/** Los datos de chimp (relativos a HOME): de solo lectura dentro de la jaula. */
const CHIMP_DATA = ".local/share/chimp"

/** La línea que se agrega a la salida de un comando que chocó con la jaula. */
export const SANDBOX_HINT =
  "This ran inside chimp's sandbox (read-only outside the project; ~/.ssh and keys hidden). If it really needs that, rerun with sandbox: false (asks the user)."

/** Qué hay en una ruta del sistema de archivos (siguiendo enlaces): carpeta, otra cosa o nada. */
export function statKind(p: string): "dir" | "file" | null {
  try {
    return statSync(p).isDirectory() ? "dir" : "file"
  } catch {
    return null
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
  /** Lo que se monta escribible (`--bind X X`), sin repetidos ni rutas debajo de otra ya escribible. */
  writable: string[]
  /** Lo que se tapa y que existe: una carpeta con `--tmpfs`, un archivo con `--ro-bind /dev/null`. */
  masks: { path: string; kind: "dir" | "file" }[]
  /** Lo descartado, con el motivo (en inglés: va al aviso de la configuración). */
  dropped: { path: string; why: string }[]
}

/**
 * Las rutas de la jaula. Ningún escribible puede ser `/`, HOME, un ancestro de HOME, contener o estar dentro de una
 * carpeta oculta (exista o no: si no existe, escribir el padre permitiría crearla) ni tocar los datos de chimp; se
 * descarta con el motivo. Excepción: una ruta que el USUARIO tapó dentro del proyecto o del cwd (un `.env`) no les quita
 * la escritura: queda tapada igual (las máscaras van después de los binds y un punto de montaje no se borra ni se
 * renombra). /tmp siempre es escribible (un HOME de pruebas bajo /tmp sigue con sus carpetas tapadas porque
 * las máscaras van después de los binds). Lo oculto no puede ser `/` ni tapar el proyecto o la carpeta de trabajo.
 */
export function sandboxMounts(p: SandboxPlan): SandboxMounts {
  const home = resolve(p.home)
  const dropped: SandboxMounts["dropped"] = []
  const hidden: string[] = []
  const defaults = DEFAULT_HIDDEN.map((r) => join(home, r))
  const guard = [resolve(p.project), resolve(p.cwd)]
  for (const raw of [...DEFAULT_HIDDEN.map((r) => `~/${r}`), ...p.settings.hidden]) {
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
  // en orden: proyecto, cwd, /tmp (siempre, sin validar), cachés que existan (las que no, en silencio), las del usuario
  const wanted: { raw: string; abs: string | null; top?: boolean; always?: boolean; silent?: boolean }[] = [
    { raw: p.project, abs: resolve(p.project), top: true },
    { raw: p.cwd, abs: resolve(p.cwd), top: true },
    { raw: "/tmp", abs: "/tmp", always: true },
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
    const bad = w.always ? null : why(w.abs, !!w.top)
    if (bad) dropped.push({ path: w.raw, why: bad })
    else if (!w.always && !p.exists(w.abs)) {
      if (!w.silent) dropped.push({ path: w.raw, why: "does not exist" })
    } else ok.push(w.abs)
  }
  // sin rutas debajo de otra escribible (el proyecto dentro de /tmp, el cwd dentro del proyecto)
  const writable = ok.filter((a) => !ok.some((b) => b !== a && within(a, b)))
  const masks: SandboxMounts["masks"] = []
  for (const h of hidden) {
    const kind = p.exists(h)
    if (kind) masks.push({ path: h, kind })
  }
  return { writable, masks, dropped }
}

/** Las opciones de bwrap (sin el binario ni el comando). Es un argv: las rutas con espacios van tal cual. */
export function bwrapArgs(p: SandboxPlan): string[] {
  const m = sandboxMounts(p)
  const a = ["--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc"]
  for (const w of m.writable) a.push("--bind", w, w)
  // las máscaras después de los binds: un oculto dentro de algo escribible sigue oculto. Un archivo tapado con
  // /dev/null no se puede leer (los binds de bwrap son nodev): "Permission denied", nunca su contenido
  for (const k of m.masks) {
    if (k.kind === "dir") a.push("--tmpfs", k.path)
    else a.push("--ro-bind", "/dev/null", k.path)
  }
  if (!p.settings.network) a.push("--unshare-net")
  a.push("--die-with-parent", "--chdir", resolve(p.cwd))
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

/** bwrap por ruta absoluta: /usr/bin y /bin primero, luego las entradas absolutas del PATH fuera de la carpeta actual. */
function findBwrap(): string | null {
  const exec = (p: string) => {
    try {
      const st = statSync(p)
      return st.isFile() && (st.mode & 0o111) !== 0
    } catch {
      return false
    }
  }
  for (const d of ["/usr/bin", "/bin"]) if (exec(`${d}/bwrap`)) return `${d}/bwrap`
  for (const d of (process.env.PATH ?? "").split(":")) {
    if (!d || !isAbsolute(d) || within(resolve(d), process.cwd())) continue
    if (exec(join(d, "bwrap"))) return join(d, "bwrap")
  }
  return null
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

let cached: SandboxProbe | undefined

/**
 * ¿Sirve bwrap aquí? Lo busca y corre una jaula mínima (`--ro-bind / / --dev /dev --proc /proc true`, env mínimo,
 * tope de 3 s). Sin argumentos el resultado se cachea (una vez por proceso); con `which`/`run` inyectados (pruebas)
 * se calcula siempre y no toca la caché.
 */
export function probeBwrap(o?: { which?: (b: string) => string | null; run?: (argv: string[]) => { code: number; stderr: string } }): SandboxProbe {
  if (!o && cached) return cached
  const r = probeOnce(o)
  if (!o) cached = r
  return r
}

function probeOnce(o?: { which?: (b: string) => string | null; run?: (argv: string[]) => { code: number; stderr: string } }): SandboxProbe {
  if (!o?.which && process.platform !== "linux") return { ok: false, bin: null, why: "the sandbox needs Linux (bubblewrap)" }
  const bin = o?.which ? o.which("bwrap") : findBwrap()
  if (!bin) return { ok: false, bin: null, why: "bubblewrap is not installed (sudo apt install bubblewrap)" }
  const r = (o?.run ?? runProbe)([bin, "--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc", "--die-with-parent", "true"])
  if (r.code === 0) return { ok: true, bin }
  const line = r.stderr.split("\n").map((s) => s.trim()).find(Boolean) ?? `exit code ${r.code}`
  return { ok: false, bin, why: `bwrap does not work here: ${line}` }
}

const ERROR_WORDS = /no such file|not found|cannot|can't|could not|couldn't|permission denied|does not exist|unable/i

/**
 * La línea de ayuda si la salida trae señales de la jaula: "Read-only file system"/EROFS, "Permission denied" en una
 * ruta fuera de lo escribible (sin `writable`, cualquiera; una ruta relativa cuenta como del proyecto; sin ruta, como
 * `git@github.com: Permission denied (publickey)`, sí) o un error sobre una ruta oculta. Si no, null.
 */
export function sandboxHint(output: string, o?: { writable?: string[]; hidden?: string[] }): string | null {
  if (!output) return null
  if (/read-only file system|\bEROFS\b/i.test(output)) return SANDBOX_HINT
  const hiddenRe = [...DEFAULT_HIDDEN, ...(o?.hidden ?? [])].map((h) => {
    const s = h.startsWith("~/") ? `/${h.slice(2)}` : isAbsolute(h) ? h : `/${h}`
    return new RegExp(`${s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?=$|[/\\s'":])`)
  })
  for (const line of output.split("\n")) {
    if (ERROR_WORDS.test(line) && hiddenRe.some((r) => r.test(line))) return SANDBOX_HINT
    if (!/permission denied/i.test(line)) continue
    if (!o?.writable) return SANDBOX_HINT
    const paths = [...line.matchAll(/'([^']+)'|"([^"]+)"|(?:^|[\s:])((?:\/|\.{1,2}\/|~\/)[^\s:'"]*)/g)].map((m) => m[1] ?? m[2] ?? m[3]!)
    const outside = paths.filter((x) => isAbsolute(x) && !o.writable!.some((w) => within(resolve(x), resolve(w))))
    if (paths.length === 0 || outside.length > 0) return SANDBOX_HINT
  }
  return null
}
