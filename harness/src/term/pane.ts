// El panel lateral de las sesiones de terminal (SP10 §4): dentro de Windows Terminal, un panel dividido a la derecha de
// chimp con `tmux attach` al servidor del proyecto; fuera de él, /attach (ui/suspend.ts) o el comando para otra terminal.
//
// - Dentro de Windows Terminal = `WT_SESSION` definido, `WSL_DISTRO_NAME` válido, el usuario de Linux de chimp con un
//   nombre válido y `wt.exe` encontrado (una vez, al crear el SidePane): en el PATH (interop de WSL con
//   appendWindowsPath) o, si no, el alias de `<USERPROFILE>\AppData\Local\Microsoft\WindowsApps` del usuario de Windows
//   de esta sesión (USERPROFILE compartida por WSLENV o `wslvar USERPROFILE`, pasada por `wslpath -u`). Si no se sabe con
//   certeza, no hay panel (nunca se adivina entre los usuarios de /mnt/c/Users). Nunca uno de dentro del proyecto.
// - El panel lo abre chimp, FUERA de la jaula (la jaula tapa /mnt y /run, donde viven wt.exe y el interop), con `spawn`
//   y un entorno explícito mínimo (PATH, WSL_DISTRO_NAME y WSL_INTEROP: nada de llaves). El lanzador es inyectable: las
//   pruebas nunca abren paneles de verdad.
// - El argv: `wt.exe -w 0 split-pane -V --size <s> --title "chimp · <proyecto>" wsl.exe -d <distro> -u <usuario> --cd
//   <proyecto> -e <tmux> -S <socket> -f <conf> attach-session -t =chimp` (TermServer.attachArgv: el tmux de confianza, el
//   socket y la config propios; `=chimp` es la sesión exacta). `-e` corre el comando sin la shell del usuario (con `--`
//   bash expandiría `$((…))` y zsh `=chimp`); `-u` hace que el panel corra como el usuario de chimp (el socket vive en
//   una carpeta 0700 suya), aunque el usuario por omisión de la distro sea otro.
// - La línea de comandos de Windows: el interop de WSL junta el argv entre comillas (`"` → `\"`); wt.exe parte
//   subcomandos en cada `;` sin escapar (también dentro de un argumento) y arma de nuevo la línea del panel (citando lo
//   que lleva espacios, sin escapar comillas). Por eso: la distro y el usuario solo con letras, números y `._-`; el
//   título saneado (letras, números, espacio y `._+@-`); la carpeta de `--cd` solo si no lleva nada que la parta o la
//   expanda (`;`, `"`, `\`, `%`, `$`, comillas, controles…; si no, `/`: tmux attach no necesita carpeta); y cada
//   argumento del comando de tmux solo con `[A-Za-z0-9._/+@=:,-]` (defensa extra: con `-e` ninguna shell lo ve): si no,
//   no hay panel y chimp muestra el comando para otra terminal.
// - Cuándo: /split siempre. Solo (sessions.autoSplit): con la primera sesión de la corrida y con las que crea el usuario
//   (/sessions new), nunca con las siguientes del modelo (`-w 0` parte la ventana usada más recientemente: podría ser la
//   shell del usuario en otra pestaña); solo si no hay ningún cliente adjunto al servidor ni se abrió uno hace un momento
//   (el cliente nuevo tarda en adjuntarse); a lo más AUTO_PANES_MAX por corrida; y si el cliente de uno abierto solo no
//   se adjuntó (el controlador lo revisa a los PANE_VERIFY_MS), ya no se abren solos en la corrida. Cerrar el panel solo
//   desconecta el cliente: las sesiones siguen.
import { statSync } from "node:fs"
import { userInfo } from "node:os"
import { basename, join, resolve } from "node:path"
import { trustedBinary } from "../sandbox/bwrap"
import { isInside } from "../tools/util"
import { tmuxServerEnv } from "./tmux"

/** El nombre de la distribución de WSL que se le pasa a `wsl.exe -d`. */
export const DISTRO_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/
/** El usuario de Linux que se le pasa a `wsl.exe -u` (un nombre de cuenta corriente; nunca uno que empiece con `-`). */
export const USER_NAME = /^[A-Za-z_][A-Za-z0-9._-]{0,31}$/
/** Lo que puede llevar cada argumento del comando de tmux del panel (wt.exe lo arma otra vez en la línea del panel). */
const SAFE_ARG = /^[A-Za-z0-9._/+@=:,-]+$/
/** Una carpeta que wt.exe y wsl.exe reciben tal cual en `--cd` (sin nada que la parta, la cite o la expanda). */
const SAFE_CD = /^\/[\p{L}\p{N}\p{M} ._+@=:,~#()[\]{}/-]*$/u
/** Cuánto se espera a que el cliente de un panel recién abierto se adjunte antes de abrir otro solo. */
export const PANE_GRACE_MS = 10_000
/** Cuándo revisa el controlador que el cliente de un panel abierto solo se adjuntó (si no, apaga autoSplit). */
export const PANE_VERIFY_MS = 4_000
/** Cuántos paneles abre autoSplit, a lo más, en una corrida (/split no cuenta). */
export const AUTO_PANES_MAX = 3

/** Si hay panel lateral: wt.exe, la distro y el usuario de Linux, o por qué no (`outside`: no es Windows Terminal). */
export type PaneCheck = { ok: true; wt: string; distro: string; user: string } | { ok: false; why: string; outside?: true }

/** Abre el panel: el argv de wt.exe con su entorno explícito; rechaza si wt.exe falla. */
export type PaneLauncher = (argv: string[], env: Record<string, string>) => Promise<void>

/** ¿Es un ejecutable? */
function executable(p: string): boolean {
  try {
    const st = statSync(p)
    return st.isFile() && (st.mode & 0o111) !== 0
  } catch {
    return false
  }
}

/** Corre un ayudante de WSL (wslvar, wslpath) sin entrada, con un entorno mínimo y tope de 5 s: su primera línea o null. */
function helperLine(argv: string[]): string | null {
  try {
    const r = Bun.spawnSync(argv, { cwd: "/", env: { PATH: "/usr/bin:/bin" }, stdin: "ignore", stdout: "pipe", stderr: "ignore", timeout: 5000 })
    if (r.exitCode !== 0) return null
    const line = r.stdout.toString().split("\n")[0]!.replace(/\r$/, "").trim()
    return line || null
  } catch {
    return null
  }
}

/** Un USERPROFILE de Windows (`C:\Users\x`) o ya de Linux (WSLENV con /p) como carpeta de Linux existente; si no, null. */
function profileDir(v: string | undefined, avoid: string[], run: (argv: string[]) => string | null): string | null {
  const s = (v ?? "").trim()
  if (!s || /[\p{Cc}]/u.test(s)) return null
  let p: string | null = null
  if (s.startsWith("/")) p = s
  else if (/^[A-Za-z]:\\[^"*?<>|]*$/.test(s)) {
    const wslpath = trustedBinary("wslpath", avoid, "/usr/bin:/bin")
    p = wslpath ? run([wslpath, "-u", s]) : null
  }
  if (!p || !p.startsWith("/") || /[\p{Cc}]/u.test(p)) return null
  try {
    return statSync(p).isDirectory() ? resolve(p) : null
  } catch {
    return null
  }
}

/**
 * La carpeta de Windows del usuario de esta sesión, como ruta de Linux: USERPROFILE (si WSLENV la comparte) o, si no,
 * `wslvar USERPROFILE` (wslu: se la pregunta a Windows por el interop); las dos por `wslpath -u`. null si no se sabe.
 */
export function windowsHome(env: Record<string, string | undefined>, avoid: string[] = [], run: (argv: string[]) => string | null = helperLine): string | null {
  const shared = profileDir(env.USERPROFILE, avoid, run)
  if (shared) return shared
  const wslvar = trustedBinary("wslvar", avoid, "/usr/bin:/bin")
  return wslvar ? profileDir(run([wslvar, "USERPROFILE"]) ?? undefined, avoid, run) : null
}

/**
 * wt.exe: en el PATH (entradas absolutas, fuera de `avoid`) o el alias de WindowsApps del usuario de Windows de esta
 * sesión (windowsHome); null si no se encuentra o no se sabe de quién es (nunca se adivina entre varios usuarios).
 */
export function findWt(env: Record<string, string | undefined>, avoid: string[] = [], o: { home?: (env: Record<string, string | undefined>, avoid: string[]) => string | null } = {}): string | null {
  const p = trustedBinary("wt.exe", avoid, env.PATH)
  if (p) return p
  const home = (o.home ?? windowsHome)(env, avoid)
  if (!home) return null
  const alias = join(home, "AppData", "Local", "Microsoft", "WindowsApps", "wt.exe")
  return executable(alias) && !avoid.some((a) => isInside(alias, a)) ? alias : null
}

/** Un texto del entorno para mostrarlo (sin controles, corto). */
function shown(s: string): string {
  return s.replace(/[\p{Cc}\p{Cf}]/gu, "?").slice(0, 60)
}

/** El usuario de Linux con el que corre chimp (el del panel: `wsl.exe -u`); "" si no se puede leer. */
export function currentUser(): string {
  try {
    return userInfo().username
  } catch {
    return ""
  }
}

/**
 * ¿Hay panel lateral? Windows Terminal (WT_SESSION), WSL con una distro de nombre válido, el usuario de chimp (`user`,
 * por omisión currentUser()) con un nombre válido y wt.exe.
 */
export function checkPane(
  env: Record<string, string | undefined>,
  o: { avoid?: string[]; find?: (env: Record<string, string | undefined>, avoid: string[]) => string | null; user?: string } = {},
): PaneCheck {
  if (!env.WT_SESSION) return { ok: false, outside: true, why: "not inside Windows Terminal (WT_SESSION is not set)" }
  const distro = env.WSL_DISTRO_NAME
  if (!distro) return { ok: false, why: "not running in WSL (WSL_DISTRO_NAME is not set)" }
  if (!DISTRO_NAME.test(distro)) return { ok: false, why: `the WSL distribution name "${shown(distro)}" has characters chimp does not pass to wt.exe` }
  const user = o.user ?? currentUser()
  if (!USER_NAME.test(user)) return { ok: false, why: `the Linux user name "${shown(user)}" has characters chimp does not pass to wsl.exe -u` }
  const wt = (o.find ?? findWt)(env, o.avoid ?? [])
  if (!wt)
    return {
      ok: false,
      why: "wt.exe was not found (Windows Terminal's launcher: in the PATH through WSL interop, or in %LOCALAPPDATA%\\Microsoft\\WindowsApps of the Windows user from USERPROFILE or wslvar)",
    }
  return { ok: true, wt, distro, user }
}

/** El título del panel: `chimp · <carpeta del proyecto>`, saneado (letras, números, espacio y `._+@-`; 40 a lo más). */
export function paneTitle(project: string): string {
  const name = basename(resolve(project))
    .normalize("NFC")
    .replace(/[^\p{L}\p{N}\p{M} ._+@-]/gu, "_")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 40)
  return `chimp · ${name || "project"}`
}

/** La carpeta de `--cd`: el proyecto si wt.exe y wsl.exe la reciben tal cual; si no, `/` (tmux attach no la necesita). */
export function paneDir(project: string): string {
  const p = resolve(project)
  return SAFE_CD.test(p) ? p : "/"
}

/** El tamaño del panel (fracción de la ventana, 0.1–0.9) como texto para `--size`. */
export function paneSize(size: number): string {
  const s = Number.isFinite(size) ? Math.min(0.9, Math.max(0.1, size)) : 0.45
  return String(Math.round(s * 100) / 100)
}

/** Error de un panel que no se puede abrir (el comando no pasaría tal cual por la línea de comandos de Windows). */
export class PaneError extends Error {}

/**
 * El argv de wt.exe que abre el panel a la derecha con `attach` (TermServer.attachArgv) en la distro de WSL, como el
 * usuario de chimp y sin pasar por su shell (`-e`). Lanza PaneError si la distro, el usuario o el comando de tmux llevan
 * algo que la línea de comandos de Windows cambiaría.
 */
export function splitArgv(o: { wt: string; distro: string; user: string; size: number; project: string; attach: string[] }): string[] {
  if (!DISTRO_NAME.test(o.distro)) throw new PaneError(`the WSL distribution name "${shown(o.distro)}" has characters chimp does not pass to wt.exe`)
  if (!USER_NAME.test(o.user)) throw new PaneError(`the Linux user name "${shown(o.user)}" has characters chimp does not pass to wsl.exe -u`)
  const bad = o.attach.find((a) => !SAFE_ARG.test(a))
  if (bad !== undefined || !o.attach.length) throw new PaneError(`the tmux command has characters that would not reach the pane intact (${shown(bad ?? "empty")})`)
  return [o.wt, "-w", "0", "split-pane", "-V", "--size", paneSize(o.size), "--title", paneTitle(o.project), "wsl.exe", "-d", o.distro, "-u", o.user, "--cd", paneDir(o.project), "-e", ...o.attach]
}

/** El entorno de wt.exe: solo lo que el interop necesita (nada de llaves). */
export function paneEnv(env: Record<string, string | undefined>): Record<string, string> {
  const out: Record<string, string> = { PATH: env.PATH || "/usr/bin:/bin" }
  if (env.WSL_DISTRO_NAME && DISTRO_NAME.test(env.WSL_DISTRO_NAME)) out.WSL_DISTRO_NAME = env.WSL_DISTRO_NAME
  if (env.WSL_INTEROP && /^\/[A-Za-z0-9._/-]+$/.test(env.WSL_INTEROP)) out.WSL_INTEROP = env.WSL_INTEROP
  return out
}

/** El entorno del cliente de tmux de /attach: el del servidor (sin llaves ni TMUX) con el TERM real de la terminal. */
export function attachEnv(env: Record<string, string | undefined>): Record<string, string> {
  const out = tmuxServerEnv(env)
  const term = env.TERM
  out.TERM = term && /^[A-Za-z0-9._+-]+$/.test(term) ? term : "xterm-256color"
  if (env.COLORTERM && /^[A-Za-z0-9._+-]+$/.test(env.COLORTERM)) out.COLORTERM = env.COLORTERM
  return out
}

/** El comando para adjuntarse desde otra terminal, citado para la shell (también `=x` y `~x`, que zsh y bash expanden). */
export function attachCommandText(argv: string[]): string {
  return argv.map((a) => (/^[\w@%+:,./-][\w@%+=:,./-]*$/.test(a) ? a : `'${a.replaceAll("'", "'\\''")}'`)).join(" ")
}

/** wt.exe de verdad (main.tsx): con el entorno dado, desde `/`, sin entrada; rechaza si no termina bien en 10 s. */
export async function launchWt(argv: string[], env: Record<string, string>): Promise<void> {
  const p = Bun.spawn(argv, { cwd: "/", env: env, stdin: "ignore", stdout: "ignore", stderr: "pipe" })
  let late = false
  const timer = setTimeout(() => {
    late = true
    p.kill("SIGKILL")
  }, 10_000)
  try {
    const [err, code] = await Promise.all([new Response(p.stderr).text(), p.exited])
    if (late) throw new Error("wt.exe did not answer in 10 s")
    if (code !== 0) throw new Error(`wt.exe exit code ${code}${err.trim() ? `: ${shown(err.trim().split("\n")[0]!)}` : ""}`)
  } finally {
    clearTimeout(timer)
  }
}

/** Lo que el panel necesita del servidor de tmux del proyecto (TermServer). */
export interface PaneServer {
  clients(): Promise<number>
  attachArgv(): string[]
  select(name: string): Promise<void>
}

/** Qué pasó al pedir el panel. */
export type PaneOutcome =
  | { kind: "opened"; title: string }
  /** Ya hay clientes adjuntos (o un panel recién abierto): autoSplit no abre otro. */
  | { kind: "attached"; clients: number }
  /** autoSplit ya abrió AUTO_PANES_MAX paneles en esta corrida. */
  | { kind: "capped"; max: number }
  /** autoSplit se apagó en esta corrida (el cliente de un panel abierto solo no se adjuntó): /split sigue. */
  | { kind: "off" }
  | { kind: "unavailable"; why: string; outside: boolean }
  | { kind: "failed"; why: string }

export interface SidePaneOptions {
  /** El entorno de chimp (WT_SESSION, WSL_DISTRO_NAME, WSL_INTEROP, PATH). */
  env: Record<string, string | undefined>
  /** Abre el panel (launchWt; las pruebas, uno falso). */
  launch: PaneLauncher
  /** Lo que wt.exe nunca puede ser (la carpeta de trabajo y la raíz del proyecto). */
  avoid?: () => string[]
  /** Pruebas: cómo se encuentra wt.exe. */
  find?: (env: Record<string, string | undefined>, avoid: string[]) => string | null
  /** Pruebas: el usuario de Linux del panel (por omisión currentUser()). */
  user?: string
  /** Pruebas: la espera tras abrir un panel antes de que autoSplit abra otro (PANE_GRACE_MS). */
  graceMs?: number
  /** Pruebas: cuándo se revisa que el cliente de un panel abierto solo se adjuntó (PANE_VERIFY_MS; 0 = no se revisa). */
  verifyMs?: number
  now?: () => number
}

/** El panel lateral de una corrida de chimp: wt.exe se resuelve al crearlo (una vez); open() lo abre (o dice por qué no). */
export class SidePane {
  private readonly checked: PaneCheck
  private openedAt = -Infinity
  private opening = false
  /** Cuántos abrió autoSplit en esta corrida. */
  private autoOpened = 0
  private autoOff = false

  constructor(private o: SidePaneOptions) {
    this.checked = checkPane(o.env, { avoid: o.avoid?.() ?? [], ...(o.find ? { find: o.find } : {}), ...(o.user !== undefined ? { user: o.user } : {}) })
  }

  /** ¿Hay panel? (resuelto al crearlo). */
  check(): PaneCheck {
    return this.checked
  }

  /** Cuándo revisar que el cliente de un panel abierto solo se adjuntó (0: no se revisa). */
  get verifyMs(): number {
    return this.o.verifyMs ?? PANE_VERIFY_MS
  }

  /** ¿autoSplit sigue encendido en esta corrida? */
  get auto(): boolean {
    return !this.autoOff
  }

  /** Apaga autoSplit en esta corrida (el panel abierto solo no se adjuntó): /split sigue. */
  stopAuto(): void {
    this.autoOff = true
  }

  /**
   * Abre el panel con `attach` al servidor. `force` (/split): siempre. Sin `force` (autoSplit): solo si sigue encendido,
   * no abrió ya AUTO_PANES_MAX, no hay ningún cliente adjunto ni se abrió uno hace un momento. `select`: la ventana que
   * el panel muestra al abrirse.
   */
  async open(server: PaneServer, a: { project: string; size: number; force: boolean; select?: string }): Promise<PaneOutcome> {
    const c = this.check()
    if (!c.ok) return { kind: "unavailable", why: c.why, outside: c.outside === true }
    const now = this.o.now ?? Date.now
    if (!a.force) {
      if (this.autoOff) return { kind: "off" }
      if (this.autoOpened >= AUTO_PANES_MAX) return { kind: "capped", max: AUTO_PANES_MAX }
      if (this.opening || now() - this.openedAt < (this.o.graceMs ?? PANE_GRACE_MS)) return { kind: "attached", clients: 0 }
      const n = await server.clients()
      if (n > 0) return { kind: "attached", clients: n }
    }
    let argv: string[]
    try {
      argv = splitArgv({ wt: c.wt, distro: c.distro, user: c.user, size: a.size, project: a.project, attach: server.attachArgv() })
    } catch (e) {
      return { kind: "failed", why: (e as Error).message }
    }
    this.opening = true
    try {
      // la pestaña que el panel muestra (solo al abrirlo: nunca se cambia la de un cliente que ya mira)
      if (a.select) await server.select(a.select).catch(() => {})
      await this.o.launch(argv, paneEnv(this.o.env))
      this.openedAt = now()
      if (!a.force) this.autoOpened++
      return { kind: "opened", title: paneTitle(a.project) }
    } catch (e) {
      return { kind: "failed", why: (e as Error).message }
    } finally {
      this.opening = false
    }
  }
}
