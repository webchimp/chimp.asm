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
// - El comando de una ventana: un argv (tal cual) o una cadena de shell (windowCommand), que se guarda en
//   `<carpeta de la ventana>/run.sh` (0600) y corre con `/bin/sh run.sh` (tmux no acepta comandos de más de ~16 KB y la
//   cadena de la jaula es larga). El comando que se muestra (`label`) y la hora de arranque van en opciones de usuario de
//   la ventana (@chimp_cmd en base64, @chimp_started): una instancia nueva de chimp los ve igual.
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
  /** El comando que se muestra (el `label` de start; si no hay, el de tmux). */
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

/** Parte un texto en trozos de a lo más `n` caracteres sin partir un carácter (los pares sustitutos van juntos). */
function chunks(text: string, n: number): string[] {
  const cps = Array.from(text)
  const out: string[] = []
  for (let i = 0; i < cps.length; i += n) out.push(cps.slice(i, i + n).join(""))
  return out
}

interface Row extends TermWindow {
  id: string
}

const FORMAT = ["#{window_id}", "#{window_name}", "#{pane_pid}", "#{pane_dead}", "#{pane_dead_status}", "#{pane_dead_signal}", "#{@chimp_started}", "#{@chimp_cmd}", "#{window_activity}", "#{pane_start_command}"].join("\t")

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

  private async rows(): Promise<Row[]> {
    if (!this.bin) return []
    const r = await this.run(["list-windows", "-t", `=${TMUX_SESSION}`, "-F", FORMAT])
    if (r.code !== 0) return []
    const out: Row[] = []
    for (const line of r.out.split("\n")) {
      if (!line) continue
      const f = line.split("\t")
      if (f.length < 10) continue
      const [id, name, pid, dead, status, signal, started, cmd, activity, startCmd] = f as [string, string, string, string, string, string, string, string, string, string]
      const alive = dead !== "1"
      const panePid = /^\d+$/.test(pid) ? Number(pid) : null
      let command = ""
      try {
        command = cmd ? Buffer.from(cmd, "base64").toString("utf8") : ""
      } catch {
        command = ""
      }
      const sig = !alive && /^\d+$/.test(signal) && Number(signal) > 0 ? Number(signal) : undefined
      const row: Row = {
        id,
        name,
        command: command || startCmd,
        alive,
        exitCode: !alive && sig === undefined && /^-?\d+$/.test(status) ? Number(status) : null,
        startedAt: /^\d+$/.test(started) ? Number(started) : /^\d+$/.test(activity) ? Number(activity) * 1000 : 0,
        panePid,
        ports: alive && panePid ? [...new Set(sessionPorts(panePid).map(portOf))].sort((a, b) => a - b) : [],
      }
      if (sig !== undefined) row.signal = sig
      out.push(row)
    }
    return out
  }

  /** Las ventanas del proyecto (vivas y terminadas), en el orden de las pestañas. */
  async list(): Promise<TermWindow[]> {
    return (await this.rows()).map(({ id: _id, ...w }) => w)
  }

  private async find(name: string): Promise<Row> {
    if (!validSessionName(name)) throw new ToolError(badNameError(name))
    const w = (await this.rows()).find((r) => r.name === name)
    if (!w) throw new ToolError(`no terminal session named "${name}"`)
    return w
  }

  /**
   * Crea la ventana `name` con `argv` (un argv tal cual, o una cadena de shell de windowCommand) en `cwd`. Error si el
   * nombre no sirve, si ya hay una VIVA con ese nombre o si ya hay `max` vivas; una terminada con ese nombre se reemplaza
   * (respawn-window: misma pestaña). `label`: el comando que se muestra en list() (por omisión, el de tmux).
   */
  async start(name: string, argv: string[] | string, cwd: string, label?: string): Promise<TermWindow> {
    if (!validSessionName(name)) throw new ToolError(badNameError(name))
    if (Array.isArray(argv) ? argv.length === 0 || !argv[0] : !argv) throw new ToolError("a terminal session needs a command")
    const rows = await this.rows()
    const same = rows.find((r) => r.name === name)
    if (same?.alive) throw new ToolError(`a terminal session named "${name}" is already running; pick another name or stop it first`)
    const running = rows.filter((r) => r.alive).length
    if (running >= this.max) throw new ToolError(`too many terminal sessions (${running} running, at most ${this.max}); stop one first`)
    let dir: string
    try {
      dir = prepareWindowDir(this.stateDir, this.project, name)
    } catch (e) {
      throw new ToolError(`the terminal session's folder can not be prepared: ${(e as Error).message}`)
    }
    let cmd: string[]
    if (typeof argv === "string") {
      const script = join(dir, "run.sh")
      rmSync(script, { force: true })
      // O_EXCL: nunca sigue un enlace plantado; 0600
      const fd = openSync(script, "wx", 0o600)
      try {
        writeSync(fd, `${argv}\n`)
      } finally {
        closeSync(fd)
      }
      cmd = ["/bin/sh", script]
    } else cmd = argv
    const at = resolve(cwd)
    const startedAt = Date.now()
    let id: string
    if (same) {
      await this.must(["respawn-window", "-k", "-t", same.id, "-c", at, "--", ...cmd], `could not start the terminal session "${name}"`)
      id = same.id
    } else id = await this.create(name, at, cmd)
    await this.must(["set-option", "-w", "-t", id, "@chimp_cmd", Buffer.from(label ?? (typeof argv === "string" ? argv : argv.join(" ")), "utf8").toString("base64")], "could not label the terminal session")
    await this.must(["set-option", "-w", "-t", id, "@chimp_started", String(startedAt)], "could not label the terminal session")
    const w = (await this.rows()).find((r) => r.id === id)
    if (!w) throw new ToolError(`the terminal session "${name}" ended before it could be listed`)
    const { id: _id, ...out } = w
    return out
  }

  /** Una ventana nueva en la sesión "chimp" (o la sesión con su primera ventana, que arranca el servidor). Devuelve el
   * id de la ventana (@N). */
  private async create(name: string, cwd: string, cmd: string[]): Promise<string> {
    for (let attempt = 0; ; attempt++) {
      const r = (await this.alive())
        ? await this.run(["new-window", "-d", "-t", `=${TMUX_SESSION}:`, "-n", name, "-c", cwd, "-P", "-F", "#{window_id}", "--", ...cmd])
        : await this.run(["new-session", "-d", "-s", TMUX_SESSION, "-n", name, "-c", cwd, ...DETACHED_SIZE, "-P", "-F", "#{window_id}", "--", ...cmd])
      const id = r.out.trim()
      if (r.code === 0 && /^@\d+$/.test(id)) {
        // el título del panel y la barra: chimp · <proyecto> (set-option toma un panel: "=chimp" solo no lo encuentra)
        await this.run(["set-option", "-t", `=${TMUX_SESSION}:`, "@chimp_project", basename(this.project) || this.project])
        return id
      }
      // otra instancia de chimp creó la sesión (o el servidor se estaba apagando) al mismo tiempo: una vez más
      if (attempt >= 1) throw new ToolError(`could not start the terminal session "${name}": ${r.err.trim().split("\n")[0] || `tmux exit code ${r.code}`}`)
      await Bun.sleep(100)
    }
  }

  /** Escribe en una ventana viva: `text` literal (send-keys -l), luego `keys` (solo SEND_KEYS) y, con `enter`, Enter. */
  async send(name: string, o: { text?: string; keys?: string[]; enter?: boolean }): Promise<void> {
    const bad = (o.keys ?? []).filter((k) => !(SEND_KEYS as readonly string[]).includes(k))
    if (bad.length) throw new ToolError(`unknown key${bad.length > 1 ? "s" : ""} ${bad.map((k) => JSON.stringify(k)).join(", ")}: use ${SEND_KEYS.join(", ")}`)
    const w = await this.find(name)
    if (!w.alive) throw new ToolError(`the terminal session "${name}" has exited (${w.signal ? `signal ${w.signal}` : `exit code ${w.exitCode ?? "?"}`}); stop it or start it again`)
    for (const part of o.text ? chunks(o.text, TEXT_CHUNK) : []) await this.must(["send-keys", "-t", w.id, "-l", "--", part], `could not write to "${name}"`)
    if (o.keys?.length) await this.must(["send-keys", "-t", w.id, ...o.keys], `could not send keys to "${name}"`)
    if (o.enter) await this.must(["send-keys", "-t", w.id, "Enter"], `could not send keys to "${name}"`)
  }

  /** La pantalla de una ventana más las últimas `lines` líneas de su historial (capture-pane -p -J), sin las líneas
   * vacías del final. */
  async capture(name: string, lines: number): Promise<string> {
    const w = await this.find(name)
    const n = Math.max(0, Math.min(Math.floor(Number.isFinite(lines) ? lines : 0), 10000))
    const out = await this.must(["capture-pane", "-p", "-J", "-t", w.id, "-S", `-${n}`], `could not read "${name}"`)
    return out.replace(/\s+$/, "")
  }

  /** Mata una ventana (y su jaula) y borra su carpeta. Error si no existe (su carpeta se borra igual). */
  async stop(name: string): Promise<void> {
    if (!validSessionName(name)) throw new ToolError(badNameError(name))
    const dir = windowDir(this.stateDir, this.project, name)
    const w = (await this.rows()).find((r) => r.name === name)
    if (!w) {
      removeTree(dir)
      throw new ToolError(`no terminal session named "${name}"`)
    }
    const pid = w.alive ? w.panePid : null
    const r = await this.run(["kill-window", "-t", w.id])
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

  /** Hace actual la ventana `name` (la pestaña que ve un cliente adjunto). */
  async select(name: string): Promise<void> {
    const w = await this.find(name)
    await this.must(["select-window", "-t", w.id], `could not select "${name}"`)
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
