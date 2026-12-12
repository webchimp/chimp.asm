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
// - Lo que la política necesita saber sin esperar a tmux (cachedJailed): si cada ventana propia corre en la jaula, según
//   el último listado o arranque. Escribir en una ventana fuera de la jaula pregunta como `sandbox: false`.
// - La fila de estado (onChange): cuántas ventanas propias viven y los puertos en los que escuchan; refresh() la pone al
//   día (después de cada herramienta o comando y con el sondeo del controlador).
import { existsSync } from "node:fs"
import { isAbsolute, join, relative, resolve } from "node:path"
import { CHIMP_STATE_REL, type BashJail } from "../sandbox/runtime"
import { ToolError } from "../tools/types"
import { findTmux, TermServer, TMUX_CONF, tmuxServerEnv, tmuxSocket, tmuxSupported, tmuxVersion, type TermWindow, type WindowSpec } from "./tmux"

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
}

/** ¿p es root o queda debajo? (léxico, ya resueltas). */
function within(p: string, root: string): boolean {
  const rel = relative(root, p)
  return rel === "" || (rel !== ".." && !rel.startsWith("../") && !isAbsolute(rel))
}

export class TerminalSessions {
  private srv: TermServer | null = null
  /** Si cada ventana propia corre en la jaula (último listado o arranque). */
  private jailed = new Map<string, boolean>()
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
    if (!this.exists()) {
      this.remember([])
      return []
    }
    const ws = await this.server().list()
    this.remember(ws)
    return ws
  }

  /** ¿La ventana propia `name` corre en la jaula? (último listado o arranque; undefined si no se sabe). */
  cachedJailed(name: string): boolean | undefined {
    return this.jailed.get(name)
  }

  /** Cuántas ventanas (vivas o no, propias o ajenas) dio el último listado: sin ninguna, el sondeo no llama a tmux (el
   * servidor ya se apagó; tmux deja el archivo del socket). */
  get windows(): number {
    return this.count
  }
  private count = 0

  private remember(ws: TermWindow[]): void {
    this.count = ws.length
    this.jailed = new Map(ws.filter((w) => w.own).map((w) => [w.name, w.jailed]))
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

  /** Crea la ventana (TermServer.start: revisa nombre, duplicado, ajena y tope antes de `build`). */
  async start(name: string, build: () => WindowSpec, cwd: string, label: string): Promise<TermWindow> {
    const w = await this.server().start(name, build, cwd, label)
    this.jailed.set(name, w.jailed)
    this.count = Math.max(this.count, 1)
    void this.refresh()
    return w
  }

  async send(name: string, o: { text?: string; keys?: string[]; enter?: boolean }): Promise<void> {
    await this.server().send(name, o)
  }

  async capture(name: string, lines: number): Promise<string> {
    return this.server().capture(name, lines)
  }

  /** Mata la ventana propia `name` (su panel, su jaula y su carpeta) y pone al día la fila de estado. */
  async stop(name: string): Promise<void> {
    try {
      await this.server().stop(name)
    } finally {
      this.jailed.delete(name)
      await this.refresh()
    }
  }
}
