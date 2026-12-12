// Las sesiones de terminal de una corrida de chimp (SP10 §3 y §5): el servidor de tmux del proyecto (term/tmux.ts),
// perezoso, con lo que la corrida necesita alrededor.
//
// - Disponibilidad (checkTmux): `sessions.enabled` false las apaga; "auto" y true, solo con un tmux de confianza ≥ 3.3
//   (sin él las herramientas no se ofrecen y `--doctor` dice cómo instalarlo).
// - El servidor se crea la primera vez que hace falta (nunca al arrancar: el aviso de arranque solo mira si el socket
//   existe, sin lanzar tmux ni crear carpetas) para la raíz del proyecto ya resuelta.
// - Antes de cada uso, con la jaula activa (guard): la carpeta de los sockets tiene que quedar tapada por la jaula
//   (`~/.local/state/chimp` o una de sus `hidden`), y la carpeta de estado tiene que ser LA MISMA que cuando se levantó la
//   jaula (BashJail.stateMoved: si se borró y se creó otra vez, las jaulas vivas tapan la vieja y un socket nuevo quedaría
//   a su alcance; desde ahí se pediría a tmux una ventana fuera de la jaula). Si no, nada de tmux corre.
// - Lo que la política necesita saber sin esperar a tmux (view: SessionView): de cada ventana propia, la identidad de su
//   panel (pid y hora de arranque), si corre en la jaula y si la creó el modelo en esta corrida. Sale del último listado y
//   de lo que esta corrida arrancó; una ventana que se creó otra vez (otra identidad) pierde lo que se sabía de ella
//   (también el "allow sends to <name> for this run" del usuario, que va atado a la identidad).
// - Con la jaula o sin ella, tmux nunca corre desde dentro del proyecto (un `tmux` plantado en él): checkTmux evita la
//   carpeta de trabajo y la raíz que se adivina sin git; server() revisa la raíz ya resuelta.
// - La fila de estado (onChange): cuántas ventanas propias viven y los puertos en los que escuchan; refresh() la pone al
//   día (después de cada herramienta o comando y con el sondeo del controlador).
import { existsSync, realpathSync } from "node:fs"
import { isAbsolute, join, relative, resolve } from "node:path"
import { CHIMP_STATE_REL, type BashJail } from "../sandbox/runtime"
import { ToolError } from "../tools/types"
import { findTmux, SIGNAL_KEYS, TermServer, TMUX_CONF, tmuxServerEnv, tmuxSocket, tmuxSupported, tmuxVersion, type TermWindow, type WindowSpec } from "./tmux"

// (SIGNAL_KEYS vive en term/tmux.ts, junto a SEND_KEYS; se reexporta aquí)
export { SIGNAL_KEYS }

/** Lo que chimp sabe de una ventana propia (la política decide con esto y la ejecución revisa que siga igual). */
export interface SessionView {
  /** El pid del panel cuando chimp supo de la ventana (con `started`, su identidad: otra = la ventana se creó otra vez). */
  pid: number | null
  started: number
  jailed: boolean
  /** La creó el modelo (session_start) en esta corrida de chimp. */
  agent: boolean
}

/** La identidad del panel de una ventana (null si no se sabe su pid). */
export function sessionIdentity(v: SessionView): string | null {
  return v.pid === null ? null : `${v.pid}-${v.started}`
}

/** ¿Cambió la ventana desde que la política decidió? (el motivo, o null). Solo cuenta lo que la decisión dio por sabido. */
export function staleView(assumed: SessionView, now: SessionView | undefined): string | null {
  if (!now) return null
  if (assumed.pid !== null && (now.pid !== assumed.pid || now.started !== assumed.started)) return "it was started again"
  if (assumed.jailed && !now.jailed) return "it now runs outside the sandbox"
  if (assumed.agent && !now.agent) return "it is no longer one the model started in this run"
  return null
}

/** La sección `sessions` de config.json (config-sections.ts). */
export interface SessionsSettings {
  enabled: "auto" | boolean
  autoSplit: boolean
  max: number
  splitSize: number
}

/** Si hay sesiones de terminal: el tmux de confianza y su versión, o por qué no. `off`: apagadas en la configuración. */
export type TmuxCheck = { ok: true; bin: string; version: string } | { ok: false; why: string; off?: true }

/**
 * ¿Hay sesiones de terminal? `sessions.enabled` false: no (off). Si no, un tmux de confianza (los del sistema y las
 * entradas absolutas del PATH fuera de `avoid`; o `bin`, ya elegido: pruebas; null = no instalado) de versión ≥ 3.3.
 */
export function checkTmux(s: Pick<SessionsSettings, "enabled">, o: { path?: string; avoid?: string[]; bin?: string | null } = {}): TmuxCheck {
  if (s.enabled === false) return { ok: false, why: "off (sessions.enabled is false in config.json)", off: true }
  const bin = o.bin !== undefined ? o.bin : findTmux(o.path, o.avoid ?? [])
  if (!bin) return { ok: false, why: "tmux is not installed (sudo apt install tmux); terminal sessions need tmux 3.3 or newer" }
  const v = tmuxVersion(bin)
  if (!v) return { ok: false, why: `${bin} -V did not answer; terminal sessions need tmux 3.3 or newer` }
  if (!tmuxSupported(v)) return { ok: false, why: `${v.text} is too old: terminal sessions need tmux 3.3 or newer (sudo apt install tmux, or a newer release)` }
  return { ok: true, bin, version: v.text }
}

/** Lo que la fila de estado muestra: las ventanas propias vivas y sus puertos (sin repetir, ordenados). */
export interface SessionStatus {
  count: number
  ports: number[]
}

export interface TerminalSessionsOptions {
  settings: SessionsSettings
  /** tmux (de checkTmux). */
  bin: string
  /** La carpeta de los sockets y las ventanas: chimpTmuxDir() en producción. */
  stateDir: string
  /** El entorno de chimp (de él sale tmuxServerEnv: PATH, HOME, LANG, USER, SHELL; sin llaves ni TMUX). */
  env: Record<string, string | undefined>
  /** La raíz del proyecto (el controlador la resuelve al arrancar). */
  project: () => string
  /** La jaula de bash de la corrida (null: sin jaula configurada). */
  jail: () => BashJail | null
  /** La fila de estado cambió. */
  onChange?: (s: SessionStatus) => void
  /** Se creó la ventana `name` (el panel lateral de sessions.autoSplit, term/pane.ts), con su origen. Nunca hace fallar
   * el arranque. */
  onStarted?: (name: string, origin: SessionOrigin) => Promise<void>
}

/** ¿p es root o queda debajo? (léxico, ya resueltas). */
function within(p: string, root: string): boolean {
  const rel = relative(root, p)
  return rel === "" || (rel !== ".." && !rel.startsWith("../") && !isAbsolute(rel))
}

/** Quién creó una ventana en esta corrida: el modelo (session_start) o el usuario (/sessions new). */
export type SessionOrigin = "agent" | "user"

/** La ruta real (o la misma, si no existe). */
function real(p: string): string {
  try {
    return realpathSync(p)
  } catch {
    return resolve(p)
  }
}

export class TerminalSessions {
  private srv: TermServer | null = null
  /** Lo que se sabe de cada ventana propia (`at`: el turno de `epoch` en que esta corrida la tocó). */
  private views = new Map<string, SessionView & { at: number }>()
  /** Sube con cada arranque: un listado que empezó antes no borra lo que pasó mientras tanto. */
  private epoch = 0
  private status: SessionStatus = { count: 0, ports: [] }
  private refreshing: Promise<SessionStatus> | null = null

  constructor(private o: TerminalSessionsOptions) {}

  get stateDir(): string {
    return resolve(this.o.stateDir)
  }

  get project(): string {
    return resolve(this.o.project())
  }

  get settings(): SessionsSettings {
    return this.o.settings
  }

  /** El socket del servidor del proyecto (para mostrarlo y para saber si existe sin lanzar tmux). */
  get socket(): string {
    return tmuxSocket(this.stateDir, this.project)
  }

  /** La fila de estado de ahora. */
  get current(): SessionStatus {
    return this.status
  }

  /**
   * Con la jaula activa, nada de tmux corre si la carpeta de los sockets no queda tapada por ella o si la carpeta de
   * estado cambió desde que se levantó (stateMoved). Sin jaula (apagada o sin bwrap) no hay nada que esquivar.
   */
  private guard(): void {
    const j = this.o.jail()
    if (!j || j.status().kind !== "jailed") return
    const moved = j.stateMoved()
    if (moved)
      throw new ToolError(
        `chimp's state folder ${moved} was deleted or replaced while chimp was running, so processes already running in the sandbox could reach the terminal sessions' socket; terminal sessions are off until chimp restarts`,
      )
    const info = j.jail()
    const roots = [join(info.home, CHIMP_STATE_REL), ...(info.hidden ?? [])].map((r) => resolve(r))
    if (!roots.some((r) => within(this.stateDir, r)))
      throw new ToolError(`the terminal sessions' folder ${this.stateDir} is not hidden from the sandbox (it must be inside ~/${CHIMP_STATE_REL} or $XDG_STATE_HOME/chimp); terminal sessions are off`)
  }

  /** El servidor de tmux del proyecto (se crea la primera vez; otro si la raíz del proyecto cambió). Pasa por guard(). */
  server(): TermServer {
    this.guard()
    const project = this.project
    // un tmux de dentro del proyecto (plantado en él) nunca corre: checkTmux solo pudo evitar la raíz adivinada
    if (within(real(this.o.bin), real(project))) throw new ToolError(`${this.o.bin} is inside the project; terminal sessions only use a tmux installed outside it (sudo apt install tmux)`)
    if (!this.srv || this.srv.project !== project)
      this.srv = new TermServer({ project, stateDir: this.stateDir, conf: TMUX_CONF, env: tmuxServerEnv(this.o.env), tmuxBin: this.o.bin, max: this.o.settings.max })
    return this.srv
  }

  /** ¿Existe el socket del servidor del proyecto? (sin lanzar tmux ni crear carpetas). */
  exists(): boolean {
    return existsSync(this.socket)
  }

  /** Las ventanas del proyecto (sin servidor: ninguna, sin lanzar tmux). Pone al día la caché y la fila de estado. */
  async list(): Promise<TermWindow[]> {
    const e0 = this.epoch
    if (!this.exists()) {
      this.remember([], e0)
      return []
    }
    const ws = await this.server().list()
    this.remember(ws, e0)
    return ws
  }

  /** Lo que se sabe de la ventana propia `name` (último listado y lo que hizo esta corrida; undefined si no se sabe). */
  view(name: string): SessionView | undefined {
    const v = this.views.get(name)
    if (!v) return undefined
    const { at: _at, ...out } = v
    return out
  }


  /** Cuántas ventanas (vivas o no, propias o ajenas) dio el último listado: sin ninguna, el sondeo no llama a tmux (el
   * servidor ya se apagó; tmux deja el archivo del socket). */
  get windows(): number {
    return this.count
  }
  private count = 0

  /** Pone al día lo que se sabe de las ventanas con un listado que empezó en el turno `e0`. Una ventana con la misma
   * identidad conserva su origen; una nueva u otra con ese nombre empieza sin origen. Lo que esta corrida arrancó después
   * de `e0` se queda aunque el listado no lo traiga. */
  private remember(ws: TermWindow[], e0: number): void {
    this.count = ws.length
    const views = new Map<string, SessionView & { at: number }>()
    for (const w of ws) {
      if (!w.own) continue
      const prev = this.views.get(w.name)
      const same = !!prev && prev.pid === w.panePid && prev.started === w.startedAt
      views.set(w.name, { pid: w.panePid, started: w.startedAt, jailed: w.jailed, agent: same ? prev.agent : false, at: same ? prev.at : e0 })
    }
    for (const [n, v] of this.views) if (v.at > e0 && !views.has(n)) views.set(n, v)
    this.views = views
    const live = ws.filter((w) => w.own && w.alive)
    const next: SessionStatus = { count: live.length, ports: [...new Set(live.flatMap((w) => w.ports))].sort((a, b) => a - b) }
    if (next.count === this.status.count && next.ports.join(",") === this.status.ports.join(",")) return
    this.status = next
    this.o.onChange?.(next)
  }

  /** Pone al día la fila de estado (nunca lanza; las llamadas simultáneas comparten una). */
  refresh(): Promise<SessionStatus> {
    if (this.refreshing) return this.refreshing
    const p = this.list()
      .then(() => this.status)
      .catch(() => this.status)
      .finally(() => {
        this.refreshing = null
      })
    this.refreshing = p
    return p
  }

  /** Crea la ventana (TermServer.start: revisa nombre, duplicado, ajena y tope antes de `build`) en `cwd`, con su origen. */
  async start(name: string, build: () => WindowSpec, cwd: string, label: string, origin: SessionOrigin = "user"): Promise<TermWindow> {
    const w = await this.server().start(name, build, cwd, label)
    this.views.set(name, { pid: w.panePid, started: w.startedAt, jailed: w.jailed, agent: origin === "agent", at: ++this.epoch })
    this.count = Math.max(this.count, 1)
    // el panel lateral (autoSplit): si no se puede, la sesión sigue creada
    if (this.o.onStarted) await this.o.onStarted(name, origin).catch(() => {})
    void this.refresh()
    return w
  }

  /** Escribe en la ventana lo que la política ya aprobó (TermServer.send: solo el panel de chimp, verificado). */
  async send(name: string, o: { text?: string; keys?: string[]; enter?: boolean }, expect?: { pid: number | null; started: number }): Promise<void> {
    await this.server().send(name, o, expect)
  }

  async capture(name: string, lines: number): Promise<string> {
    return this.server().capture(name, lines)
  }

  /** Mata la ventana propia `name` (su panel, su jaula y su carpeta) y pone al día la fila de estado. */
  async stop(name: string): Promise<void> {
    try {
      await this.server().stop(name)
    } finally {
      this.views.delete(name)
      await this.refresh()
    }
  }
}
