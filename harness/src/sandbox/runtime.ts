// La jaula de bash de una corrida de chimp (SP8 §3): la arma el controlador al arrancar y las herramientas la reciben en
// ctx.sandbox (tools/types.ts BashSandbox).
//
// - Al arrancar (start): con `sandbox.mode` "auto" u "on" se busca bwrap (probeBwrap), se prepara la carpeta /tmp de la
//   sesión (`<tmp>/chimp-sbx-<pid>-<azar>`, con el archivo vacío de las máscaras y el filtro seccomp) y se prueba UNA vez la
//   jaula de verdad con el plan real (probeSandbox: los montajes del usuario). "auto" que falla: un aviso y bash sigue sin
//   jaula; "on" que falla: cada comando de bash falla con el motivo; "off": como siempre. También se siembra el registro
//   de repos de git (RepoRegistry.seed, en segundo plano): el primer comando en la jaula lo espera (ready).
//   Antes, se borran las carpetas /tmp de sesiones de chimp que ya no corren (cleanStaleJailDirs: las de un chimp que
//   murió sin llegar a dispose).
// - Después de cada comando en la jaula (afterCommand; también los trabajos en segundo plano al terminar, el verificador
//   y el formateador): la red de seguridad de git (sandbox/git.ts), asíncrona y con presupuesto (~300 ms), que solo
//   avisa: cada aviso va a la transcripción con su nivel (los de los límites de la búsqueda, una vez por sesión) y, si hay
//   un hallazgo de nivel "warn" o "error", también al hook Notification (kind "git").
// - El verificador y el formateador (hooks/verify.ts, hooks/format-on-edit.ts) corren en la misma jaula que bash
//   (jailedCommand). Los hooks del USUARIO (PostToolUse, Stop, Notification) no: los escribió él y corren fuera.
// - El servidor de opencode (SP9 A2, jailedLauncher) también corre en la jaula, con el mismo plan y la red encendida; su
//   XDG vive en la carpeta /tmp de la sesión (el controlador lo apaga antes de dispose).
// - Al salir (dispose): se borra la carpeta /tmp de la sesión (y sus dos archivos). Los trabajos en segundo plano mueren
//   antes (JobManager.dispose): con `--die-with-parent` y `--unshare-pid` nada de la jaula sobrevive a su bwrap.
import { randomBytes } from "node:crypto"
import { chmodSync, closeSync, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, realpathSync, rmSync, statSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { isAbsolute, join, resolve } from "node:path"
import type { OpencodeLauncher, OpencodeProcess } from "../opencode/server"
import type { BashSandbox, JailInfo, SandboxStatus } from "../tools/types"
import { chimpConfigDir, chimpDataDir, chimpStateDir } from "../xdg"
import {
  bwrapArgs,
  jailCacheEnv,
  openSeccomp,
  prepareSandbox,
  probeBwrap,
  probeSandbox,
  realPath,
  SECCOMP_FD,
  sandboxCacheHome,
  sandboxEmptyFile,
  sandboxEnv,
  sandboxMounts,
  sandboxRuntimeDir,
  sandboxSeccompFile,
  statKind,
  jailCacheDir,
  wrapArgv,
  type ProbeOptions,
  type SandboxPlan,
  type SandboxProbe,
  type SandboxSettings,
} from "./bwrap"
import { GIT_NOTIFY_KIND, notifyNotice, RepoRegistry } from "./git"

export { GIT_NOTIFY_KIND }

/** Presupuesto de la siembra del registro de git al arrancar (en segundo plano; el primer comando la espera). */
export const SEED_BUDGET_MS = 1500
/** Presupuesto de la red de seguridad después de cada comando. */
export const AFTER_BUDGET_MS = 300

/** El aviso de "auto" sin jaula (una vez al arrancar). */
export function noJailNotice(why: string): string {
  return `bash runs without a sandbox: ${why}; install bubblewrap: sudo apt install bubblewrap`
}

/** Lo que la jaula NO cubre (la línea de bypass y /permissions): los hooks que escribió el usuario. */
export const USER_HOOKS_OUTSIDE = "Your own hooks (PostToolUse, Stop, Notification) run outside the sandbox: you wrote them."

/** El error de cada comando de bash con `sandbox.mode` "on" y la jaula sin servir. */
export function brokenJailError(why: string): string {
  return `the sandbox is required (sandbox.mode "on" in config.json) but it does not work: ${why}. Install bubblewrap (sudo apt install bubblewrap) or set sandbox.mode to "auto"; bash commands fail until then`
}

export interface JailOptions {
  settings: SandboxSettings
  /** La raíz del proyecto (escribible; el registro de git la recorre). */
  project: string
  /** La carpeta de trabajo de la sesión (escribible). */
  cwd: string
  home: string
  /** Solo XDG_CACHE_HOME y XDG_RUNTIME_DIR (valen si son absolutas). */
  env: Record<string, string | undefined>
  uid: number
  /** Donde va la carpeta /tmp de la sesión (os.tmpdir()). */
  tmpBase: string
  /** La carpeta REAL de configuración de chimp (chimpConfigDir()). */
  configDir: string
  /** Más rutas de solo lectura (la carpeta de datos de chimp si XDG_DATA_HOME la mueve). */
  readonly?: string[]
  /** Más rutas que se tapan siempre (la carpeta de estado de chimp, con los sockets de tmux, si XDG_STATE_HOME la mueve). */
  hidden?: string[]
  /** Pruebas: la búsqueda de bwrap, la prueba de la jaula entera y la versión. */
  probe?: (o: ProbeOptions) => SandboxProbe
  probePlan?: (plan: SandboxPlan, bin: string) => SandboxProbe
  version?: (bin: string) => string | null
  registry?: RepoRegistry
  /** Un aviso para la transcripción. */
  notice: (level: "info" | "warn" | "error", text: string) => void
  /** El hook Notification con kind GIT_NOTIFY_KIND (avisos de git de nivel "warn" o "error"). */
  notify?: (text: string) => void
  /** ¿El modo de permiso es bypass? (un comando fuera de la jaula se aprueba solo: se avisa en la transcripción). */
  bypass?: () => boolean
  seedMs?: number
  afterMs?: number
  /** Sin la siembra del registro de git (--doctor solo prueba la jaula). */
  noSeed?: boolean
}

/** Lo del sistema que necesita la jaula (main.tsx y --doctor): HOME, el entorno, el uid, la carpeta temporal, la de
 * configuración REAL de chimp, la de datos (de solo lectura, también si XDG_DATA_HOME la mueve) y la de estado (tapada,
 * también si XDG_STATE_HOME la mueve: ahí viven los sockets de tmux). */
export function jailSystem(env: Record<string, string | undefined> = process.env): Pick<JailOptions, "home" | "env" | "uid" | "tmpBase" | "configDir" | "readonly" | "hidden"> {
  return {
    home: env.HOME || homedir(),
    env: { XDG_CACHE_HOME: env.XDG_CACHE_HOME, XDG_RUNTIME_DIR: env.XDG_RUNTIME_DIR },
    uid: process.getuid?.() ?? -1,
    tmpBase: tmpdir(),
    configDir: chimpConfigDir(env),
    readonly: [chimpDataDir(env)],
    hidden: [chimpStateDir(env)],
  }
}

/** La línea de la jaula de `chimp --doctor`: la prueba de verdad (bwrap y el plan real del proyecto), sin sembrar nada. */
export function doctorSandbox(settings: SandboxSettings, project: string, cwd: string, env: Record<string, string | undefined> = process.env): string {
  const jail = new BashJail({ ...jailSystem(env), settings, project, cwd, notice: () => {}, noSeed: true })
  try {
    return sandboxDoctorLine(jail.start(), settings)
  } finally {
    jail.dispose()
  }
}

/** "bubblewrap 0.9.0" (bwrap --version), o null. */
export function bwrapVersion(bin: string): string | null {
  try {
    const r = Bun.spawnSync([bin, "--version"], { env: { PATH: "/usr/bin:/bin" }, stdin: "ignore", stdout: "pipe", stderr: "ignore", timeout: 3000 })
    const line = r.stdout?.toString().split("\n")[0]?.trim()
    return r.exitCode === 0 && line ? line : null
  } catch {
    return null
  }
}

/** Borra un árbol aunque traiga carpetas sin permiso de escritura (las cachés de Go dejan 0555): sin seguir enlaces. */
export function removeTree(dir: string): void {
  try {
    rmSync(dir, { recursive: true, force: true })
    return
  } catch {
    // una carpeta de solo lectura dentro: se le devuelve la escritura y se intenta otra vez
  }
  const open = (d: string) => {
    let st
    try {
      st = lstatSync(d)
    } catch {
      return
    }
    if (!st.isDirectory()) return
    try {
      chmodSync(d, 0o700)
    } catch {
      // sigue
    }
    let names: string[] = []
    try {
      names = readdirSync(d)
    } catch {
      return
    }
    for (const n of names) open(join(d, n))
  }
  open(dir)
  try {
    rmSync(dir, { recursive: true, force: true })
  } catch {
    // se queda en /tmp
  }
}

/** Crea (o revisa) una carpeta privada: 0700, del usuario y no un enlace. Lanza un Error con el motivo si no. */
export function privateDir(dir: string, uid: number = process.getuid?.() ?? -1): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const st = lstatSync(dir)
  if (!st.isDirectory() || (uid >= 0 && st.uid !== uid)) throw new Error(`${dir} is not a folder owned by this user`)
  if ((st.mode & 0o777) !== 0o700) chmodSync(dir, 0o700)
}

/** La carpeta de estado de chimp relativa a HOME (los sockets de tmux; DEFAULT_HIDDEN la tapa). */
export const CHIMP_STATE_REL = ".local/state/chimp"

/**
 * Crea (0700, privateDir) las carpetas de chimp que la jaula tapa: `~/.local/state/chimp` y cada ruta de `j.hidden` (la
 * de estado si XDG_STATE_HOME la mueve; la de los sockets de tmux en una ventana). Corre ANTES de lanzar cualquier jaula:
 * la jaula monta `/` en vivo (`--ro-bind / /`) y solo tapa lo que ya existe, así que una carpeta que chimp creara DESPUÉS
 * (al arrancar su servidor de tmux, con un socket de nombre predecible) se vería desde un proceso enjaulado de larga vida
 * (un trabajo en segundo plano, el servidor de opencode) y por ese socket pediría ventanas FUERA de la jaula. Un enlace a
 * una carpeta vale (se revisa su destino, que es lo que la jaula tapa). Devuelve las carpetas; lanza un Error si alguna no
 * se puede crear o no es una carpeta del usuario.
 */
export function prepareHiddenState(j: { home: string; hidden?: string[] }): string[] {
  const dirs = [...new Set([join(resolve(j.home), CHIMP_STATE_REL), ...(j.hidden ?? []).filter((h) => isAbsolute(h)).map((h) => resolve(h))])]
  for (const d of dirs) {
    mkdirSync(d, { recursive: true, mode: 0o700 })
    privateDir(realpathSync(d))
  }
  return dirs
}

/** El nombre de la carpeta /tmp de una sesión (y de sus dos archivos, `.empty` y `.seccomp`): el pid de su chimp. */
const SESSION_TMP = /^chimp-sbx-(\d+)-[0-9a-f]+(\.empty|\.seccomp)?$/

/**
 * Borra lo que dejó en `tmpBase` una sesión de chimp que ya no corre (murió sin llegar a dispose): las carpetas
 * `chimp-sbx-<pid>-<azar>` y sus `.empty`/`.seccomp`, solo si son del usuario (`uid`) y su pid ya no existe
 * (`/proc/<pid>`; sin /proc no se borra nada). Nunca sigue enlaces: un enlace con ese nombre se deja, y el árbol se borra
 * sin seguir los de dentro (removeTree). Nunca lanza. Devuelve lo borrado (pruebas).
 */
export function cleanStaleJailDirs(tmpBase: string, uid: number, o: { alive?: (pid: number) => boolean; self?: number } = {}): string[] {
  const alive = o.alive ?? ((pid: number) => existsSync(`/proc/${pid}`))
  if (!o.alive && !existsSync("/proc/self")) return []
  const self = o.self ?? process.pid
  const base = resolve(tmpBase)
  let names: string[]
  try {
    names = readdirSync(base)
  } catch {
    return []
  }
  const gone: string[] = []
  for (const n of names) {
    const m = SESSION_TMP.exec(n)
    if (!m) continue
    const pid = Number(m[1])
    if (pid === self || !Number.isSafeInteger(pid) || pid <= 0 || alive(pid)) continue
    const p = join(base, n)
    let st
    try {
      st = lstatSync(p)
    } catch {
      continue
    }
    if (st.uid !== uid || st.isSymbolicLink()) continue
    try {
      if (st.isDirectory() && !m[2]) removeTree(p)
      else if (st.isFile() && m[2]) rmSync(p, { force: true })
      else continue
      if (!existsSync(p)) gone.push(p)
    } catch {
      // se queda
    }
  }
  return gone
}

export class BashJail implements BashSandbox {
  private st: SandboxStatus = { kind: "off", why: null }
  private bin: string | null = null
  private readonly tmpDir: string
  private readonly registry: RepoRegistry
  private seeding: Promise<void> = Promise.resolve()
  private started = false
  private disposed = false
  /** Los avisos de git que todavía corren (pruebas: settle()). */
  private pending = new Set<Promise<void>>()
  /** Las carpetas de estado tapadas (prepareHiddenState), cada una con un descriptor abierto al levantar la jaula: si
   * alguna se borra y se vuelve a crear con jaulas vivas, la montura de esas jaulas sigue en la vieja y la nueva queda a la
   * vista (stateMoved). El descriptor mantiene vivo el inode viejo: su número no se puede reusar (borrar y crear en
   * seguida da el MISMO inode en ext4, y la misma fecha de creación al segundo). */
  private stateFds = new Map<string, number>()

  constructor(private o: JailOptions) {
    this.tmpDir = join(resolve(o.tmpBase), `chimp-sbx-${process.pid}-${randomBytes(6).toString("hex")}`)
    this.registry = o.registry ?? new RepoRegistry()
  }

  /** El plan de un comando (sin la carpeta de `--chdir`, que pone launch()). */
  private info(bin: string): JailInfo {
    return {
      bin,
      project: resolve(this.o.project),
      home: resolve(this.o.home),
      settings: this.o.settings,
      tmpDir: this.tmpDir,
      configDir: this.o.configDir,
      runtimeDir: sandboxRuntimeDir(this.o.env, this.o.uid),
      cacheHome: sandboxCacheHome(this.o.env, this.o.home),
      uid: this.o.uid,
      readonly: this.o.readonly ?? [],
      ...(this.o.hidden?.length ? { hidden: this.o.hidden } : {}),
    }
  }

  /**
   * Resuelve el modo y prueba la jaula (una vez; síncrono: unos milisegundos con bwrap). Con la jaula lista, siembra el
   * registro de git en segundo plano. Devuelve el estado.
   */
  start(): SandboxStatus {
    if (this.started) return this.st
    this.started = true
    const s = this.o.settings
    if (s.mode === "off") return (this.st = { kind: "off", why: null })
    const fail = (why: string): SandboxStatus => {
      if (s.mode === "on") {
        this.st = { kind: "broken", why }
        this.o.notice("error", brokenJailError(why))
      } else {
        this.st = { kind: "off", why }
        this.o.notice("warn", noJailNotice(why))
      }
      return this.st
    }
    // lo que dejaron sesiones de chimp que murieron sin limpiar (sus carpetas /tmp)
    cleanStaleJailDirs(this.o.tmpBase, this.o.uid)
    const p = (this.o.probe ?? probeBwrap)({ network: s.network, avoid: [this.o.project, this.o.cwd] })
    if (!p.ok || !p.bin) return fail(p.why ?? "bubblewrap is not available")
    const info = this.info(p.bin)
    // la carpeta de estado de chimp existe (y se tapa) antes de la primera jaula, también la de la prueba
    try {
      for (const d of prepareHiddenState(info)) if (!this.stateFds.has(d)) this.stateFds.set(d, openSync(d, "r"))
    } catch (e) {
      return fail(`chimp's state folder can not be prepared: ${(e as Error).message}`)
    }
    const plan = planFor(info, this.o.cwd, this.o.cwd)
    try {
      prepareSandbox({ tmpDir: info.tmpDir, uid: info.uid, writable: sandboxMounts(plan).writable, jailCache: jailCacheDir(info.cacheHome, info.project) })
    } catch (e) {
      return fail((e as Error).message)
    }
    const full = this.o.probePlan ? this.o.probePlan(plan, p.bin) : probeSandbox(plan, { bin: p.bin })
    if (!full.ok) {
      this.cleanup()
      return fail(full.why ?? "the sandbox does not start")
    }
    this.bin = p.bin
    this.st = { kind: "jailed", version: (this.o.version ?? bwrapVersion)(p.bin) }
    const project = info.project
    if (this.o.noSeed) return this.st
    this.seeding = this.registry.seed(project, this.o.seedMs ?? SEED_BUDGET_MS).then(
      () => {},
      () => this.registry.markCapped(project),
    )
    return this.st
  }

  status(): SandboxStatus {
    return this.st
  }

  jail(): JailInfo {
    if (this.st.kind !== "jailed" || !this.bin) throw new Error("the sandbox is not active")
    return this.info(this.bin)
  }

  ready(): Promise<void> {
    return this.seeding
  }

  /** Las líneas de /permissions y del aviso de bypass. */
  describe(): string {
    const st = this.st
    const s = this.o.settings
    if (st.kind === "jailed") {
      const extra = [...(s.writable.length ? [`also writable: ${s.writable.join(", ")}`] : []), ...(s.hidden.length ? [`also hidden: ${s.hidden.join(", ")}`] : [])]
      return `sandbox: active (${st.version ?? "bubblewrap"} · ${s.mode} · network ${s.network ? "on" : "off"}): bash, the verifier and the formatter run read-only outside the project, its working folder, a private /tmp and the jail's caches; keys, ~/.ssh and /mnt are hidden; sandbox: false asks every time; your own hooks run outside it${extra.length ? `; ${extra.join("; ")}` : ""}`
    }
    if (st.kind === "broken") return `sandbox: required (sandbox.mode "on") but not working: ${st.why}; bash commands fail`
    return st.why ? `sandbox: not active (${st.why}); bash runs without it` : `sandbox: off (sandbox.mode "off" in config.json)`
  }

  afterCommand(since: number): void {
    if (this.st.kind !== "jailed" || this.disposed) return
    const p = this.check(since)
    this.pending.add(p)
    void p.finally(() => this.pending.delete(p))
  }

  private async check(since: number): Promise<void> {
    try {
      await this.seeding
      const r = await this.registry.afterCommand(resolve(this.o.project), this.o.afterMs ?? AFTER_BUDGET_MS, since)
      if (this.disposed) return
      for (const n of r.notices) this.o.notice(n.level, `git safety net: ${n.text}`)
      // solo un hallazgo de verdad ("error", o "warn" de un repo): nunca los límites de la búsqueda
      const top = notifyNotice(r)
      if (top) this.o.notify?.(`git safety net: ${top.text}`)
    } catch {
      // la red de seguridad solo informa: su fallo no detiene nada
    }
  }

  /** Espera los avisos de git en curso (pruebas). */
  async settle(): Promise<void> {
    while (this.pending.size > 0) await Promise.all([...this.pending])
  }

  /**
   * ¿Alguna carpeta de estado tapada (la de los sockets de tmux) dejó de ser la que había cuando se levantó la jaula?
   * (borrada, o borrada y creada otra vez: otro dispositivo o inode). Devuelve su ruta, o null si siguen todas (o si la
   * jaula no se levantó: sin jaula no hay nada que esquivar). Las jaulas vivas (trabajos, el servidor de opencode,
   * ventanas de tmux) tapan la carpeta VIEJA: la nueva, con un socket de tmux, quedaría a su alcance.
   */
  stateMoved(): string | null {
    if (this.st.kind !== "jailed") return null
    for (const [d, fd] of this.stateFds) {
      try {
        const held = fstatSync(fd)
        const now = statSync(d)
        // borrada (sin enlaces) o reemplazada (otra carpeta en esa ruta)
        if (held.nlink === 0 || !now.isDirectory() || held.dev !== now.dev || held.ino !== now.ino) return d
      } catch {
        return d
      }
    }
    return null
  }

  /** En bypass, un comando que corrió fuera con la jaula configurada (activa, o "on" sin servir: el modo no es "off")
   * deja su línea en la transcripción (nadie lo aprobó en un diálogo). */
  ranOutside(command: string): void {
    if (this.o.settings.mode === "off" || this.st.kind === "off" || !this.o.bypass?.()) return
    const line = command.split("\n")[0]!.slice(0, 200)
    this.o.notice("warn", `ran outside the sandbox: ${line}`)
  }

  private cleanup(): void {
    removeTree(this.tmpDir)
    for (const f of [sandboxEmptyFile(this.tmpDir), sandboxSeccompFile(this.tmpDir)]) rmSync(f, { force: true })
  }

  /** Al salir: borra la carpeta /tmp de la sesión y sus dos archivos. Idempotente. */
  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    for (const fd of this.stateFds.values())
      try {
        closeSync(fd)
      } catch {
        // ya cerrado
      }
    this.stateFds.clear()
    if (!this.started) return
    try {
      this.cleanup()
    } catch {
      // se queda en /tmp
    }
  }

  /** La carpeta /tmp de la sesión (pruebas). */
  get sessionTmp(): string {
    return this.tmpDir
  }
}

/** El plan de un comando: `sessionCwd` escribible y `chdir` donde arranca (nunca agrega escritura). */
export function planFor(j: JailInfo, sessionCwd: string, chdir: string): SandboxPlan {
  return {
    project: j.project,
    sessionCwd: resolve(sessionCwd),
    chdir: resolve(chdir),
    home: j.home,
    settings: j.settings,
    tmpDir: j.tmpDir,
    configDir: j.configDir,
    runtimeDir: j.runtimeDir,
    cacheHome: j.cacheHome,
    uid: j.uid,
    exists: statKind,
    realpath: realPath,
    readonly: j.readonly,
    ...(j.hidden?.length ? { hidden: j.hidden } : {}),
  }
}

/** Un comando listo para correr en la jaula: el argv (`bwrap <opciones> -- <comando>`), su entorno, el filtro seccomp
 * (para stdio[SECCOMP_FD]; quien lanza lo cierra) y lo que de verdad se escribe. */
export interface JailedCommand {
  argv: string[]
  env: Record<string, string>
  fd: number
  writable: string[]
}

/**
 * Un comando (`inner`, un argv) dentro de la jaula, con el mismo plan que bash (planFor): `sessionCwd` escribible y
 * `chdir` donde arranca. Primero prepareSandbox (la carpeta /tmp de la sesión, el archivo vacío, el filtro y la caché de
 * la jaula del proyecto; revisa que nada de eso quede escribible), después bwrapArgs. El entorno (`env`) pierde lo de
 * sandboxEnvDenied (sockets de fuera y credenciales), gana las cachés de la jaula (jailCacheEnv) y TMPDIR=/tmp. Lo usan
 * launch() (tools/bash.ts), el verificador y el formateador. Lanza un Error con el motivo si no se puede preparar.
 */
export function jailedCommand(j: JailInfo, sessionCwd: string, chdir: string, inner: string[], env: Record<string, string>): JailedCommand {
  const c = jailedArgs(j, sessionCwd, chdir, inner, env)
  let fd: number
  try {
    fd = openSeccomp(j.tmpDir)
  } catch (e) {
    throw new Error(`the sandbox's seccomp filter can not be opened: ${(e as Error).message}`)
  }
  return { argv: c.argv, env: c.env, fd, writable: c.writable }
}

/**
 * Lo mismo que jailedCommand sin abrir el filtro: devuelve la RUTA del archivo del filtro (`seccompFile`, 0444 junto a
 * `j.tmpDir`, que prepareSandbox ya escribió). Para quien no lanza el proceso él mismo y no puede heredarle un
 * descriptor: una ventana de tmux la lanza el servidor de tmux, así que su cadena de shell abre el filtro con
 * `3< <seccompFile>` (term/window-command.ts; ahí `j.tmpDir` es la carpeta /tmp de la VENTANA, no la de la sesión).
 */
export function jailedArgs(j: JailInfo, sessionCwd: string, chdir: string, inner: string[], env: Record<string, string>): { argv: string[]; env: Record<string, string>; writable: string[]; seccompFile: string } {
  // antes del plan: lo que tapa la jaula se decide con lo que existe (prepareHiddenState)
  try {
    prepareHiddenState(j)
  } catch (e) {
    throw new Error(`chimp's state folder can not be prepared: ${(e as Error).message}`)
  }
  const plan = planFor(j, sessionCwd, chdir)
  const writable = sandboxMounts(plan).writable
  const cache = jailCacheDir(j.cacheHome, j.project)
  let args: string[]
  try {
    prepareSandbox({ tmpDir: j.tmpDir, uid: j.uid, writable, jailCache: cache })
    args = bwrapArgs(plan)
  } catch (e) {
    throw new Error(`the sandbox could not be prepared: ${(e as Error).message}`)
  }
  const out = { ...sandboxEnv(env), ...jailCacheEnv(cache), TMPDIR: "/tmp" }
  return { argv: wrapArgv(j.bin, args, inner), env: out, writable, seccompFile: sandboxSeccompFile(j.tmpDir) }
}

/** Dentro de la jaula, la carpeta XDG del servidor de opencode (la carpeta /tmp de la sesión se monta como /tmp). Los
 * comandos de bash también escriben ahí: startOpencode la vacía en cada arranque (nada plantado llega al servidor). */
export const OPENCODE_XDG_INSIDE = "/tmp/opencode-xdg"

/**
 * El lanzador del servidor de opencode (SP9 A2, spec §2.3) dentro de la jaula: el mismo plan que bash (jailedCommand) con
 * `project` escribible y la red ENCENDIDA aunque `sandbox.network` sea false (opencode habla con su gateway); `after` (la
 * contraseña y los XDG) va DESPUÉS del filtro de entorno de la jaula (que quita OPENCODE_PASSWORD); el filtro seccomp en
 * stdio[SECCOMP_FD] (se cierra aquí tras lanzar). stdin, stdout y stderr en pipe; líder de su grupo (el apagado mata el
 * grupo si no sale) y `--die-with-parent` de bwrap: nada de opencode sobrevive a chimp.
 */
export function jailedLauncher(j: JailInfo, project: string): OpencodeLauncher {
  return (argv, o) => {
    const net: JailInfo = { ...j, settings: { ...j.settings, network: true } }
    const c = jailedCommand(net, project, o.cwd, argv, o.env)
    try {
      const stdio: ("pipe" | number)[] = ["pipe", "pipe", "pipe"]
      stdio[SECCOMP_FD] = c.fd
      return Bun.spawn(c.argv, { cwd: o.cwd, env: { ...c.env, ...o.after }, stdio: stdio as ["pipe", "pipe", "pipe"], detached: true }) as unknown as OpencodeProcess
    } finally {
      closeSync(c.fd)
    }
  }
}

/** La línea de `chimp --doctor`: "  sandbox   bubblewrap 0.9.0 · auto · network on" (o por qué no hay jaula). */
export function sandboxDoctorLine(st: SandboxStatus, s: SandboxSettings): string {
  const net = `network ${s.network ? "on" : "off"}`
  if (st.kind === "jailed") return `  sandbox   ${st.version ?? "bubblewrap"} · ${s.mode} · ${net}`
  if (st.kind === "broken") return `  sandbox   NOT WORKING · on: ${st.why} (bash commands fail)`
  return st.why ? `  sandbox   not available · ${s.mode}: ${st.why} (bash runs without it)` : "  sandbox   off (sandbox.mode)"
}
