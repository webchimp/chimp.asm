// El panel lateral de las sesiones de terminal (SP10 §4): dentro de Windows Terminal, un panel dividido a la derecha de
// chimp con `tmux attach` al servidor del proyecto; fuera de él, /attach (ui/suspend.ts) o el comando para otra terminal.
//
// - Dentro de Windows Terminal = `WT_SESSION` definido, `WSL_DISTRO_NAME` válido y `wt.exe` encontrado (una vez): en el
//   PATH (interop de WSL con appendWindowsPath) o, si no, el alias de `%LOCALAPPDATA%\Microsoft\WindowsApps` del único
//   usuario de /mnt/c/Users que lo tenga. Nunca uno de dentro del proyecto (trustedBinary con `avoid`).
// - El panel lo abre chimp, FUERA de la jaula (la jaula tapa /mnt y /run, donde viven wt.exe y el interop), con `spawn`
//   y un entorno explícito mínimo (PATH, WSL_DISTRO_NAME y WSL_INTEROP: nada de llaves). El lanzador es inyectable: las
//   pruebas nunca abren paneles de verdad.
// - El argv: `wt.exe -w 0 split-pane -V --size <s> --title "chimp · <proyecto>" wsl.exe -d <distro> --cd <proyecto> --
//   <tmux> -S <socket> -f <conf> attach-session -t =chimp` (TermServer.attachArgv: el tmux de confianza, el socket y la
//   config propios; `=chimp` es la sesión exacta).
// - La línea de comandos de Windows: el interop de WSL junta el argv entre comillas (`"` → `\"`); wt.exe parte
//   subcomandos en cada `;` sin escapar (también dentro de un argumento), arma de nuevo la línea del panel (citando lo que
//   lleva espacios, sin escapar comillas) y wsl.exe pasa lo que sigue a `--` a la shell de Linux. Por eso: la distro solo
//   con `^[A-Za-z0-9][A-Za-z0-9._-]*$`; el título saneado (letras, números, espacio y `._+@-`); la carpeta de `--cd` solo
//   si no lleva nada que la parta o la expanda (`;`, `"`, `\`, `%`, `$`, comillas, controles…; si no, `/`: tmux attach
//   no necesita carpeta); y el comando de tmux (lo que llega a la shell) solo con `[A-Za-z0-9._/+@=:,-]`: si no, no hay
//   panel y chimp muestra el comando para otra terminal.
// - Cuándo: /split siempre; al crear una sesión (sessions.autoSplit), solo si no hay ningún cliente adjunto al servidor
//   (cerrar el panel no lo hace reaparecer mientras haya otro, y no se abren paneles de más) ni se abrió uno hace un
//   momento (el cliente nuevo tarda en adjuntarse). Cerrar el panel solo desconecta el cliente: las sesiones siguen.
import { readdirSync, statSync } from "node:fs"
import { basename, join, resolve } from "node:path"
import { trustedBinary } from "../sandbox/bwrap"
import { tmuxServerEnv } from "./tmux"

/** El nombre de la distribución de WSL que se le pasa a `wsl.exe -d`. */
export const DISTRO_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/
/** Lo que puede llevar cada argumento del comando de tmux del panel (llega a la shell de Linux por `wsl.exe --`). */
const SAFE_ARG = /^[A-Za-z0-9._/+@=:,-]+$/
/** Una carpeta que wt.exe y wsl.exe reciben tal cual en `--cd` (sin nada que la parta, la cite o la expanda). */
const SAFE_CD = /^\/[\p{L}\p{N}\p{M} ._+@=:,~#()[\]{}/-]*$/u
/** Cuánto se espera a que el cliente de un panel recién abierto se adjunte antes de abrir otro solo. */
export const PANE_GRACE_MS = 10_000
/** Las carpetas de /mnt/c/Users que no son de una persona. */
const NOT_USERS = new Set(["All Users", "Default", "Default User", "Public", "desktop.ini"])

/** Si hay panel lateral: wt.exe y la distro, o por qué no (`outside`: no es Windows Terminal). */
export type PaneCheck = { ok: true; wt: string; distro: string } | { ok: false; why: string; outside?: true }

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

/**
 * wt.exe: en el PATH (entradas absolutas, fuera de `avoid`) o el alias de WindowsApps del único usuario de `usersRoot`
 * (/mnt/c/Users) que lo tenga; null si no hay o hay varios.
 */
export function findWt(env: Record<string, string | undefined>, avoid: string[] = [], usersRoot = "/mnt/c/Users"): string | null {
  const p = trustedBinary("wt.exe", avoid, env.PATH)
  if (p) return p
  let users: string[] = []
  try {
    users = readdirSync(usersRoot)
  } catch {
    return null
  }
  const found = users.filter((u) => !NOT_USERS.has(u)).map((u) => join(usersRoot, u, "AppData", "Local", "Microsoft", "WindowsApps", "wt.exe")).filter(executable)
  return found.length === 1 ? found[0]! : null
}

/** Un texto del entorno para mostrarlo (sin controles, corto). */
function shown(s: string): string {
  return s.replace(/[\p{Cc}\p{Cf}]/gu, "?").slice(0, 60)
}

/** ¿Hay panel lateral? Windows Terminal (WT_SESSION), WSL con una distro de nombre válido y wt.exe. */
export function checkPane(env: Record<string, string | undefined>, o: { avoid?: string[]; find?: (env: Record<string, string | undefined>, avoid: string[]) => string | null } = {}): PaneCheck {
  if (!env.WT_SESSION) return { ok: false, outside: true, why: "not inside Windows Terminal (WT_SESSION is not set)" }
  const distro = env.WSL_DISTRO_NAME
  if (!distro) return { ok: false, why: "not running in WSL (WSL_DISTRO_NAME is not set)" }
  if (!DISTRO_NAME.test(distro)) return { ok: false, why: `the WSL distribution name "${shown(distro)}" has characters chimp does not pass to wt.exe` }
  const wt = (o.find ?? findWt)(env, o.avoid ?? [])
  if (!wt) return { ok: false, why: "wt.exe was not found (Windows Terminal's launcher: in the PATH through WSL interop, or in %LOCALAPPDATA%\\Microsoft\\WindowsApps)" }
  return { ok: true, wt, distro }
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
 * El argv de wt.exe que abre el panel a la derecha con `attach` (TermServer.attachArgv) en la distro de WSL. Lanza
 * PaneError si el comando de tmux lleva algo que la línea de comandos de Windows o la shell de Linux cambiarían.
 */
export function splitArgv(o: { wt: string; distro: string; size: number; project: string; attach: string[] }): string[] {
  if (!DISTRO_NAME.test(o.distro)) throw new PaneError(`the WSL distribution name "${shown(o.distro)}" has characters chimp does not pass to wt.exe`)
  const bad = o.attach.find((a) => !SAFE_ARG.test(a))
  if (bad !== undefined || !o.attach.length) throw new PaneError(`the tmux command has characters that would not reach the pane intact (${shown(bad ?? "empty")})`)
  return [o.wt, "-w", "0", "split-pane", "-V", "--size", paneSize(o.size), "--title", paneTitle(o.project), "wsl.exe", "-d", o.distro, "--cd", paneDir(o.project), "--", ...o.attach]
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

/** El comando para adjuntarse desde otra terminal, citado para la shell. */
export function attachCommandText(argv: string[]): string {
  return argv.map((a) => (/^[\w@%+=:,./-]+$/.test(a) ? a : `'${a.replaceAll("'", "'\\''")}'`)).join(" ")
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
  /** Pruebas: la espera tras abrir un panel antes de que autoSplit abra otro (PANE_GRACE_MS). */
  graceMs?: number
  now?: () => number
}

/** El panel lateral de una corrida de chimp: wt.exe se resuelve una vez; open() lo abre (o dice por qué no). */
export class SidePane {
  private checked: PaneCheck | null = null
  private openedAt = -Infinity
  private opening = false

  constructor(private o: SidePaneOptions) {}

  /** ¿Hay panel? (se resuelve una vez). */
  check(): PaneCheck {
    if (!this.checked) this.checked = checkPane(this.o.env, { avoid: this.o.avoid?.() ?? [], ...(this.o.find ? { find: this.o.find } : {}) })
    return this.checked
  }

  /**
   * Abre el panel con `attach` al servidor. `force` (/split): siempre. Sin `force` (autoSplit): solo si no hay ningún
   * cliente adjunto ni se abrió uno hace un momento. `select`: la ventana que el panel muestra al abrirse.
   */
  async open(server: PaneServer, a: { project: string; size: number; force: boolean; select?: string }): Promise<PaneOutcome> {
    const c = this.check()
    if (!c.ok) return { kind: "unavailable", why: c.why, outside: c.outside === true }
    const now = this.o.now ?? Date.now
    if (!a.force) {
      if (this.opening || now() - this.openedAt < (this.o.graceMs ?? PANE_GRACE_MS)) return { kind: "attached", clients: 0 }
      const n = await server.clients()
      if (n > 0) return { kind: "attached", clients: n }
    }
    let argv: string[]
    try {
      argv = splitArgv({ wt: c.wt, distro: c.distro, size: a.size, project: a.project, attach: server.attachArgv() })
    } catch (e) {
      return { kind: "failed", why: (e as Error).message }
    }
    this.opening = true
    try {
      // la pestaña que el panel muestra (solo al abrirlo: nunca se cambia la de un cliente que ya mira)
      if (a.select) await server.select(a.select).catch(() => {})
      await this.o.launch(argv, paneEnv(this.o.env))
      this.openedAt = now()
      return { kind: "opened", title: paneTitle(a.project) }
    } catch (e) {
      return { kind: "failed", why: (e as Error).message }
    } finally {
      this.opening = false
    }
  }
}
