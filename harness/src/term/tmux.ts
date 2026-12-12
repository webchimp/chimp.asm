// El servidor de tmux propio de un proyecto (SP10 §2): las sesiones de terminal de chimp (un servidor de desarrollo, un
// watcher, un REPL…) que corren FUERA de la conversación y sobreviven al cierre de chimp y de Windows Terminal.
//
// - Nunca el servidor ni la configuración de tmux del usuario: SIEMPRE `tmux -S <socket> -f <assets/tmux.conf>`, con
//   `<socket>` = `<estado>/<hash del proyecto>.sock` (estado = $XDG_STATE_HOME/chimp/tmux, carpetas 0700; la jaula tapa
//   ~/.local/state/chimp entera). Un servidor por proyecto: listar, matar y adjuntarse no necesitan filtrar.
// - Una sesión de tmux "chimp" por servidor; cada sesión de terminal de chimp es una VENTANA con su nombre (único por
//   proyecto, validSessionName). A lo más `max` vivas (8). `remain-on-exit on`: una ventana cuyo comando terminó se queda
//   con su salida y su código hasta stop(). Un servidor sin ventanas se apaga solo (tmux, `exit-empty`).
// - Cada llamada a tmux va con `env` explícito (tmuxServerEnv: PATH, HOME, LANG, USER, SHELL y TERM xterm-256color; sin
//   llaves ni TMUX): la primera arranca el servidor y le deja ese entorno. Las ventanas no lo heredan: su comando
//   (window-command.ts) empieza con `env -i`.
// - El comando de una ventana: la cadena de shell de windowCommand (siempre `env -i`, con la jaula o sin ella), que se
//   guarda en `<carpeta de la ventana>/run.sh` (0600) y corre con `/bin/sh run.sh` (tmux no acepta comandos de más de
//   ~16 KB y la cadena de la jaula es larga). start() la pide (`build`) solo después de revisar el nombre y el tope.
// - Identidad: start() guarda en la ventana su panel (@chimp_pane), el pid del panel (@chimp_pid), si va en la jaula
//   (@chimp_jailed), el comando que se muestra (@chimp_cmd, el `label` en base64; nunca la cadena de la jaula) y la hora
//   (@chimp_started): una instancia nueva de chimp los ve igual. send/capture/select/stop apuntan SIEMPRE a ese panel
//   (`-t %N`, nunca a la ventana) y fallan si ya no está o si su pid cambió: una ventana hecha a mano (`C-b c`), un
//   panel que el usuario agregó (`C-b "`, que se vuelve el activo) o un `respawn-pane -k` corren FUERA de la jaula.
// - Formatos de tmux: `-c` se expande como formato (`#(cmd)` correría en el servidor, sin jaula): va con tmuxPath
//   (`#` → `##`). Los nombres son validSessionName (sin `#`), los -F son constantes y los valores de set-option no se
//   expanden.
// - Puertos: los de la sesión del pid del panel (tools/procs.ts, como los trabajos). Con la jaula y la red apagada
//   (`--unshare-net`) el servidor escucha en otro espacio de red y no aparece (ni se alcanza desde fuera).
// - stop() mata la ventana (tmux manda SIGHUP; después SIGTERM y SIGKILL a lo que quede de su sesión) y borra su carpeta
//   (el /tmp de la jaula, el filtro y run.sh).
import { closeSync, openSync, rmSync, writeSync } from "node:fs"
import { basename, join, resolve } from "node:path"
import { credentialEnvName, credentialEnvValue, projectHash, trustedBinary } from "../sandbox/bwrap"
import { removeTree } from "../sandbox/runtime"
import { CHILD_ENV_DENY } from "../secrets"
import { portOf, sessionAlive, sessionPorts, signalSession } from "../tools/procs"
import { ToolError } from "../tools/types"
import { badNameError, prepareWindowDir, privateDir, validSessionName, windowDir } from "./window-command"

export { validSessionName } from "./window-command"

/** Las teclas que se pueden mandar a una ventana (session_send `keys`): una lista cerrada. */
export const SEND_KEYS = ["C-c", "C-d", "C-z", "C-l", "Enter", "Escape", "Tab", "Up", "Down", "Left", "Right", "BSpace"] as const
export type SendKey = (typeof SEND_KEYS)[number]

/** Tope de sesiones de terminal vivas por proyecto (config `sessions.max`). */
export const MAX_SESSIONS = 8
/** La sesión de tmux de chimp en su servidor (una por proyecto). */
export const TMUX_SESSION = "chimp"
/** La configuración propia del servidor (nunca ~/.tmux.conf). */
export const TMUX_CONF = join(import.meta.dir, "..", "..", "assets", "tmux.conf")
/** La versión mínima de tmux. */
export const TMUX_MIN = { major: 3, minor: 2 }

/** Tope de espera de cada llamada a tmux. */
const TMUX_TIMEOUT_MS = 5000
/** Texto por llamada a send-keys (en caracteres; tmux corta los mensajes de más de ~16 KB). */
const TEXT_CHUNK = 2000
/** Tamaño de la ventana antes de que se adjunte un cliente (después manda el cliente). */
const DETACHED_SIZE = ["-x", "200", "-y", "50"]

export interface TermWindow {
  name: string
  /** El comando que se muestra (el `label` de start, "" si no hubo; en una ajena, el proceso de su panel). */
  command: string
  alive: boolean
  /** El código de salida de una ventana terminada (null si sigue viva o si murió por una señal). */
  exitCode: number | null
  /** La señal que la terminó (si fue así). */
  signal?: number
  /** Cuándo se creó (Date.now()). */
  startedAt: number
  panePid: number | null
  /** Los puertos TCP en los que escucha (sin repetir, ordenados). */
  ports: number[]
  /** ¿La creó chimp (y su panel sigue siendo el que creó)? Una ajena solo se lista. */
  own: boolean
  /** ¿Corre en la jaula? (false en una ajena). */
  jailed: boolean
}

export interface TermServerOptions {
  project: string
  /** La carpeta de los sockets y de las ventanas: $XDG_STATE_HOME/chimp/tmux (chimpTmuxDir) en producción. */
  stateDir: string
  /** La configuración de tmux (TMUX_CONF). */
  conf: string
  /** El entorno explícito de tmux (tmuxServerEnv); de todos modos se le quitan TMUX, TMUX_PANE y las llaves. */
  env: Record<string, string>
  /** tmux (ruta absoluta); por omisión findTmux. */
  tmuxBin?: string
  max?: number
}

/** El socket del servidor de un proyecto: `<estado>/<hash del proyecto>.sock`. */
export function tmuxSocket(stateDir: string, project: string): string {
  return join(resolve(stateDir), `${projectHash(project)}.sock`)
}

/** tmux de un lugar de confianza (los del sistema y las entradas absolutas del PATH fuera de `avoid`), o null. */
export function findTmux(path: string | undefined, avoid: string[] = []): string | null {
  return trustedBinary("tmux", avoid, path) ?? null
}

/** La versión de tmux (`tmux -V`: "tmux 3.4", "tmux next-3.5", "tmux 3.3a"), o null. */
export function tmuxVersion(bin: string): { major: number; minor: number; text: string } | null {
  try {
    const r = Bun.spawnSync([bin, "-V"], { env: { PATH: "/usr/bin:/bin" }, stdin: "ignore", stdout: "pipe", stderr: "ignore", timeout: 3000 })
    const text = r.stdout?.toString().trim() ?? ""
    const m = /^tmux (?:next-)?(\d+)\.(\d+)/.exec(text)
    return r.exitCode === 0 && m ? { major: Number(m[1]), minor: Number(m[2]), text } : null
  } catch {
    return null
  }
}

/** ¿Esta versión alcanza (≥ 3.2)? */
export function tmuxSupported(v: { major: number; minor: number } | null): boolean {
  return !!v && (v.major > TMUX_MIN.major || (v.major === TMUX_MIN.major && v.minor >= TMUX_MIN.minor))
}

/** Las variables que pasan del entorno de chimp al servidor de tmux. */
const SERVER_ENV = ["PATH", "HOME", "LANG", "LC_ALL", "LC_CTYPE", "USER", "LOGNAME", "SHELL"]

/** El entorno del servidor de tmux: PATH, HOME, LANG (y LC_ALL/LC_CTYPE), USER, LOGNAME, SHELL y TERM xterm-256color. */
export function tmuxServerEnv(src: Record<string, string | undefined> = process.env): Record<string, string> {
  const out: Record<string, string> = {}
  for (const k of SERVER_ENV) {
    const v = src[k]
    if (typeof v === "string") out[k] = v
  }
  out.TERM = "xterm-256color"
  return safeEnv(out)
}

/** Sin TMUX/TMUX_PANE (sería el servidor del usuario), CHILD_ENV_DENY ni nada con forma de credencial. */
function safeEnv(env: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(env)) {
    if (k === "TMUX" || k === "TMUX_PANE" || CHILD_ENV_DENY.includes(k) || credentialEnvName(k) || credentialEnvValue(v)) continue
    out[k] = v
  }
  return out
}

/** Un argumento para tmux: tmux 3 corta los comandos en un argumento que TERMINA en `;` (y "\;" lo vuelve ";"), así que
 * esa `;` final se escribe `\;` (un "x\;" queda "x\\;", que tmux devuelve a "x\;"). */
export function tmuxArg(a: string): string {
  return a.endsWith(";") ? `${a.slice(0, -1)}\\;` : a
}

/** Una ruta para un argumento que tmux expande como formato (`-c` de new-session, new-window y respawn-pane): `#` se
 * escribe `##`. Sin esto, una carpeta llamada `x#(cmd)` correría `cmd` con /bin/sh en el servidor de tmux, FUERA de la
 * jaula, y `C#Tests` (un `#T`) terminaría en otra carpeta. */
export function tmuxPath(p: string): string {
  return p.replaceAll("#", "##")
}

/** Parte un texto en trozos de a lo más `n` caracteres sin partir un carácter (los pares sustitutos van juntos). */
function chunks(text: string, n: number): string[] {
  const cps = Array.from(text)
  const out: string[] = []
  for (let i = 0; i < cps.length; i += n) out.push(cps.slice(i, i + n).join(""))
  return out
}

/** El error de una ventana o un panel que chimp no creó (en inglés: va al modelo). */
function notOwnError(name: string): string {
  return `the terminal session "${name}" was not started by chimp (a window or pane made by hand in tmux, or its process was replaced); chimp only writes to, reads and stops the sessions it started`
}

/** Lo que TermServer.start corre: la cadena de shell de windowCommand (siempre con `env -i`; con la jaula o sin ella). */
export interface WindowSpec {
  argv: string
  jailed: boolean
}

interface Row extends TermWindow {
  id: string
  /** El panel de chimp (%N) de una ventana propia; null si no es de chimp. */
  pane: string | null
}

// Un renglón por panel de la sesión (list-panes -s): las opciones @chimp_* de la ventana se leen desde el panel. El
// nombre va al final (una ventana hecha a mano puede tener cualquier nombre).
const PANES = [
  "#{window_id}",
  "#{pane_id}",
  "#{pane_pid}",
  "#{pane_dead}",
  "#{pane_dead_status}",
  "#{pane_dead_signal}",
  "#{pane_active}",
  "#{window_activity}",
  "#{@chimp_pane}",
  "#{@chimp_pid}",
  "#{@chimp_jailed}",
  "#{@chimp_started}",
  "#{@chimp_cmd}",
  "#{pane_current_command}",
  "#{window_name}",
].join("\t")

interface PaneLine {
  win: string
  pane: string
  pid: number | null
  dead: boolean
  status: string
  signal: string
  active: boolean
  activity: string
  chimpPane: string
  chimpPid: string
  chimpJailed: string
  started: string
  cmd: string
  current: string
  name: string
}

function parsePane(line: string): PaneLine | null {
  const f = line.split("\t")
  if (f.length < 15) return null
  const [win, pane, pid, dead, status, signal, active, activity, chimpPane, chimpPid, chimpJailed, started, cmd, current] = f as [string, string, string, string, string, string, string, string, string, string, string, string, string, string]
  return {
    win,
    pane,
    pid: /^\d+$/.test(pid) ? Number(pid) : null,
    dead: dead === "1",
    status,
    signal,
    active: active === "1",
    activity,
    chimpPane,
    chimpPid,
    chimpJailed,
    started,
    cmd,
    current,
    name: f.slice(14).join("\t"),
  }
}

function decode(b64: string): string {
  try {
    return b64 ? Buffer.from(b64, "base64").toString("utf8") : ""
  } catch {
    return ""
  }
}

export class TermServer {
  readonly socket: string
  readonly project: string
  readonly stateDir: string
  readonly max: number
  private readonly conf: string
  private readonly env: Record<string, string>
  private readonly bin: string | null

  constructor(o: TermServerOptions) {
    this.project = resolve(o.project)
    this.stateDir = resolve(o.stateDir)
    this.socket = tmuxSocket(this.stateDir, this.project)
    this.conf = resolve(o.conf)
    this.env = safeEnv(o.env)
    this.max = o.max ?? MAX_SESSIONS
    this.bin = o.tmuxBin ?? findTmux(o.env.PATH, [this.project])
  }

  /** Corre `tmux -S <socket> -f <conf> <args>` con el entorno explícito, desde `/` (el servidor que arranca no se queda
   * con la carpeta del proyecto) y con tope de tiempo. */
  private async run(args: string[]): Promise<{ code: number; out: string; err: string }> {
    if (!this.bin) throw new ToolError("tmux is not installed (sudo apt install tmux); terminal sessions need tmux 3.2 or newer")
    try {
      privateDir(this.stateDir)
    } catch (e) {
      throw new ToolError(`the terminal sessions' folder can not be used: ${(e as Error).message}`)
    }
    const proc = Bun.spawn([this.bin, "-S", this.socket, "-f", this.conf, ...args.map(tmuxArg)], { cwd: "/", env: this.env, stdin: "ignore", stdout: "pipe", stderr: "pipe" })
    let late = false
    const timer = setTimeout(() => {
      late = true
      proc.kill("SIGKILL")
    }, TMUX_TIMEOUT_MS)
    try {
      const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited])
      if (late) return { code: -1, out, err: `tmux did not answer in ${TMUX_TIMEOUT_MS / 1000} s` }
      return { code, out, err }
    } finally {
      clearTimeout(timer)
    }
  }

  /** Corre tmux y lanza un ToolError con su mensaje si falla. */
  private async must(args: string[], what: string): Promise<string> {
    const r = await this.run(args)
    if (r.code !== 0) throw new ToolError(`${what}: ${r.err.trim().split("\n")[0] || `tmux exit code ${r.code}`}`)
    return r.out
  }

  /** ¿Vive el servidor del proyecto (con su sesión "chimp")? */
  async alive(): Promise<boolean> {
    if (!this.bin) return false
    return (await this.run(["has-session", "-t", `=${TMUX_SESSION}`])).code === 0
  }

  /**
   * Las ventanas de la sesión "chimp", en el orden de las pestañas. Una ventana es de chimp (`own`) solo si su panel
   * @chimp_pane sigue en ella con el pid @chimp_pid (lo que start() guardó): una ventana hecha a mano (`C-b c`), un panel
   * del usuario (`C-b "`/`%`, que se vuelve el activo) o un `respawn-pane -k` (mismo id, otro proceso) no cuentan, y todo
   * lo de una ventana propia (vivo, código, pid, puertos) sale de SU panel, no del activo.
   */
  private async rows(): Promise<Row[]> {
    if (!this.bin) return []
    const r = await this.run(["list-panes", "-s", "-t", `=${TMUX_SESSION}`, "-F", PANES])
    if (r.code !== 0) return []
    const wins = new Map<string, PaneLine[]>()
    for (const line of r.out.split("\n")) {
      const p = line ? parsePane(line) : null
      if (!p) continue
      const l = wins.get(p.win)
      if (l) l.push(p)
      else wins.set(p.win, [p])
    }
    const out: Row[] = []
    for (const [id, panes] of wins) {
      const first = panes[0]!
      const mine = /^%\d+$/.test(first.chimpPane) && /^\d+$/.test(first.chimpPid) ? panes.find((p) => p.pane === first.chimpPane && p.pid === Number(first.chimpPid)) : undefined
      const p = mine ?? panes.find((x) => x.active) ?? first
      const alive = !p.dead
      const sig = !alive && /^\d+$/.test(p.signal) && Number(p.signal) > 0 ? Number(p.signal) : undefined
      const row: Row = {
        id,
        pane: mine ? mine.pane : null,
        name: first.name,
        // el comando que se muestra: el `label` de start (nunca la cadena de la jaula); de una ajena, su proceso
        command: mine ? decode(first.cmd) : p.current,
        alive,
        exitCode: !alive && sig === undefined && /^-?\d+$/.test(p.status) ? Number(p.status) : null,
        startedAt: mine && /^\d+$/.test(first.started) ? Number(first.started) : /^\d+$/.test(first.activity) ? Number(first.activity) * 1000 : 0,
        panePid: p.pid,
        ports: alive && p.pid ? [...new Set(sessionPorts(p.pid).map(portOf))].sort((a, b) => a - b) : [],
        own: !!mine,
        jailed: !!mine && first.chimpJailed === "1",
      }
      if (sig !== undefined) row.signal = sig
      out.push(row)
    }
    return out
  }

  /** Las ventanas del proyecto (vivas y terminadas, propias y ajenas), en el orden de las pestañas. */
  async list(): Promise<TermWindow[]> {
    return (await this.rows()).map(({ id: _id, pane: _pane, ...w }) => w)
  }

  /** La ventana propia `name` (con su panel). Error si no hay ninguna con ese nombre o si la que hay no es de chimp. */
  private async own(name: string): Promise<Row & { pane: string }> {
    if (!validSessionName(name)) throw new ToolError(badNameError(name))
    const same = (await this.rows()).filter((r) => r.name === name)
    const w = same.find((r) => r.own && r.pane)
    if (w) return w as Row & { pane: string }
    throw new ToolError(same.length ? notOwnError(name) : `no terminal session named "${name}"`)
  }

  /**
   * Crea la ventana `name` en `cwd` con lo que devuelve `build` (windowCommand). Primero revisa el nombre, que no haya
   * una VIVA con ese nombre, que no haya una ajena con ese nombre y el tope (`max` vivas de chimp); solo entonces llama a
   * `build` (que prepara la carpeta de la ventana). Una terminada de chimp con ese nombre se reemplaza en el mismo panel
   * (respawn-pane: misma pestaña). La cadena va a `<carpeta de la ventana>/run.sh` (0600) y tmux corre `/bin/sh run.sh`.
   * Guarda en la ventana su panel, el pid del panel, si va en la jaula, el comando que se muestra (`label`, por omisión
   * "") y la hora: send/capture/select/stop solo tocan ese panel.
   */
  async start(name: string, build: () => WindowSpec, cwd: string, label = ""): Promise<TermWindow> {
    if (!validSessionName(name)) throw new ToolError(badNameError(name))
    const rows = await this.rows()
    const same = rows.filter((r) => r.name === name)
    if (same.some((r) => !r.own)) throw new ToolError(`${notOwnError(name)}; close that tmux window or pick another name`)
    const mine = same.find((r) => r.own && r.pane)
    if (mine?.alive) throw new ToolError(`a terminal session named "${name}" is already running; pick another name or stop it first`)
    const running = rows.filter((r) => r.own && r.alive).length
    if (running >= this.max) throw new ToolError(`too many terminal sessions (${running} running, at most ${this.max}); stop one first`)
    let spec: WindowSpec
    try {
      spec = build()
    } catch (e) {
      throw e instanceof ToolError ? e : new ToolError((e as Error).message)
    }
    if (!spec?.argv) throw new ToolError("a terminal session needs a command")
    let dir: string
    try {
      dir = prepareWindowDir(this.stateDir, this.project, name)
    } catch (e) {
      throw new ToolError(`the terminal session's folder can not be prepared: ${(e as Error).message}`)
    }
    const script = join(dir, "run.sh")
    rmSync(script, { force: true })
    // O_EXCL: nunca sigue un enlace plantado; 0600
    const fd = openSync(script, "wx", 0o600)
    try {
      writeSync(fd, `${spec.argv}\n`)
    } finally {
      closeSync(fd)
    }
    const cmd = ["/bin/sh", script]
    const at = tmuxPath(resolve(cwd))
    const startedAt = Date.now()
    let made: { id: string; pane: string; pid: number }
    try {
      if (mine?.pane) {
        await this.must(["respawn-pane", "-k", "-t", mine.pane, "-c", at, "--", ...cmd], `could not start the terminal session "${name}"`)
        const pid = (await this.must(["display-message", "-p", "-t", mine.pane, "#{pane_pid}"], `could not start the terminal session "${name}"`)).trim()
        if (!/^\d+$/.test(pid)) throw new ToolError(`could not start the terminal session "${name}": its pane has no process`)
        made = { id: mine.id, pane: mine.pane, pid: Number(pid) }
      } else made = await this.create(name, at, cmd)
    } catch (e) {
      removeTree(dir)
      throw e
    }
    const opts: [string, string][] = [
      ["@chimp_pid", String(made.pid)],
      ["@chimp_pane", made.pane],
      ["@chimp_jailed", spec.jailed ? "1" : "0"],
      ["@chimp_cmd", Buffer.from(label, "utf8").toString("base64")],
      ["@chimp_started", String(startedAt)],
    ]
    for (const [k, v] of opts) await this.must(["set-option", "-w", "-t", made.id, k, v], "could not label the terminal session")
    const w = (await this.rows()).find((r) => r.id === made.id)
    if (!w) throw new ToolError(`the terminal session "${name}" ended before it could be listed`)
    const { id: _id, pane: _pane, ...out } = w
    return out
  }

  /** Una ventana nueva en la sesión "chimp" (o la sesión con su primera ventana, que arranca el servidor). Devuelve el
   * id de la ventana (@N), el de su panel (%N) y el pid del panel. `cwd` ya escapado (tmuxPath). */
  private async create(name: string, cwd: string, cmd: string[]): Promise<{ id: string; pane: string; pid: number }> {
    const fmt = "#{window_id}\t#{pane_id}\t#{pane_pid}"
    for (let attempt = 0; ; attempt++) {
      const r = (await this.alive())
        ? await this.run(["new-window", "-d", "-t", `=${TMUX_SESSION}:`, "-n", name, "-c", cwd, "-P", "-F", fmt, "--", ...cmd])
        : await this.run(["new-session", "-d", "-s", TMUX_SESSION, "-n", name, "-c", cwd, ...DETACHED_SIZE, "-P", "-F", fmt, "--", ...cmd])
      const m = /^(@\d+)\t(%\d+)\t(\d+)$/.exec(r.out.trim())
      if (r.code === 0 && m) {
        // el título del panel y la barra: chimp · <proyecto> (set-option toma un panel: "=chimp" solo no lo encuentra).
        // El valor no se vuelve a expandir como formato al dibujar la barra (tmux 3.4: un `#(…)` queda literal)
        await this.run(["set-option", "-t", `=${TMUX_SESSION}:`, "@chimp_project", basename(this.project) || this.project])
        return { id: m[1]!, pane: m[2]!, pid: Number(m[3]) }
      }
      // otra instancia de chimp creó la sesión (o el servidor se estaba apagando) al mismo tiempo: una vez más
      if (attempt >= 1) throw new ToolError(`could not start the terminal session "${name}": ${r.err.trim().split("\n")[0] || `tmux exit code ${r.code}`}`)
      await Bun.sleep(100)
    }
  }

  /** Escribe en el panel de chimp de una ventana viva: `text` literal (send-keys -l), luego `keys` (solo SEND_KEYS) y,
   * con `enter`, Enter. Nunca a la ventana (su panel activo puede ser uno del usuario). */
  async send(name: string, o: { text?: string; keys?: string[]; enter?: boolean }): Promise<void> {
    const bad = (o.keys ?? []).filter((k) => !(SEND_KEYS as readonly string[]).includes(k))
    if (bad.length) throw new ToolError(`unknown key${bad.length > 1 ? "s" : ""} ${bad.map((k) => JSON.stringify(k)).join(", ")}: use ${SEND_KEYS.join(", ")}`)
    const w = await this.own(name)
    if (!w.alive) throw new ToolError(`the terminal session "${name}" has exited (${w.signal ? `signal ${w.signal}` : `exit code ${w.exitCode ?? "?"}`}); stop it or start it again`)
    for (const part of o.text ? chunks(o.text, TEXT_CHUNK) : []) await this.must(["send-keys", "-t", w.pane, "-l", "--", part], `could not write to "${name}"`)
    if (o.keys?.length) await this.must(["send-keys", "-t", w.pane, ...o.keys], `could not send keys to "${name}"`)
    if (o.enter) await this.must(["send-keys", "-t", w.pane, "Enter"], `could not send keys to "${name}"`)
  }

  /** La pantalla del panel de chimp de una ventana más las últimas `lines` líneas de su historial (capture-pane -p -J),
   * sin las líneas vacías del final. */
  async capture(name: string, lines: number): Promise<string> {
    const w = await this.own(name)
    const n = Math.max(0, Math.min(Math.floor(Number.isFinite(lines) ? lines : 0), 10000))
    const out = await this.must(["capture-pane", "-p", "-J", "-t", w.pane, "-S", `-${n}`], `could not read "${name}"`)
    return out.replace(/\s+$/, "")
  }

  /** Mata una ventana de chimp (y su jaula; también los paneles que el usuario le agregó) y borra su carpeta. Error si
   * no existe (su carpeta se borra igual) o si no es de chimp. */
  async stop(name: string): Promise<void> {
    if (!validSessionName(name)) throw new ToolError(badNameError(name))
    const dir = windowDir(this.stateDir, this.project, name)
    if (!(await this.rows()).some((r) => r.name === name)) {
      removeTree(dir)
      throw new ToolError(`no terminal session named "${name}"`)
    }
    const w = await this.own(name)
    const pid = w.alive ? w.panePid : null
    const r = await this.run(["kill-window", "-t", w.pane])
    if (r.code !== 0 && (await this.rows()).some((x) => x.id === w.id)) throw new ToolError(`could not stop "${name}": ${r.err.trim().split("\n")[0] || `tmux exit code ${r.code}`}`)
    // tmux manda SIGHUP al grupo del panel; lo que quede de su sesión, SIGTERM y luego SIGKILL
    if (pid) {
      const until = Date.now() + 1000
      while (Date.now() < until && sessionAlive(pid)) await Bun.sleep(25)
      if (sessionAlive(pid)) {
        signalSession(pid, "SIGTERM")
        const until2 = Date.now() + 1000
        while (Date.now() < until2 && sessionAlive(pid)) await Bun.sleep(25)
        if (sessionAlive(pid)) signalSession(pid, "SIGKILL")
      }
    }
    removeTree(dir)
  }

  /** Hace actual la ventana `name` y su panel de chimp (la pestaña que ve un cliente adjunto). */
  async select(name: string): Promise<void> {
    const w = await this.own(name)
    await this.must(["select-window", "-t", w.pane], `could not select "${name}"`)
    await this.must(["select-pane", "-t", w.pane], `could not select "${name}"`)
  }

  /** Cuántos clientes están adjuntos al servidor (0 si no vive). */
  async clients(): Promise<number> {
    if (!this.bin) return 0
    const r = await this.run(["list-clients", "-F", "#{client_name}"])
    return r.code === 0 ? r.out.split("\n").filter(Boolean).length : 0
  }

  /** El argv para adjuntarse (el panel lateral o /attach): `tmux -S <socket> -f <conf> attach-session -t =chimp`. */
  attachArgv(): string[] {
    return [this.bin ?? "tmux", "-S", this.socket, "-f", this.conf, "attach-session", "-t", `=${TMUX_SESSION}`]
  }
}
