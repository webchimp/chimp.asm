// El controlador une motor, agente, sesiones, permisos y la TUI (sin React: se prueba solo).
//
// - Un solo turno o comando a la vez: los mensajes que llegan mientras el agente trabaja van a una cola
//   (Esc la vacía); los comandos que necesitan al agente quieto (/clear, /compact, /resume) avisan si no lo está.
// - Permisos: el agente pregunta con ask(req, signal); el diálogo se cierra al contestar o cuando la señal
//   se aborta (Esc), y una respuesta tardía se ignora.
// - El motor se lanza con el comando dado (asm-moe --serve o el motor falso); si se cae, se reinicia hasta 3
//   veces en 5 minutos y la conversación se vuelve a leer.
// - Salida idempotente: interrumpe, espera un poco a que el agente cierre el turno, guarda la sesión
//   (escritura atómica de SessionStore) y manda QUIT (el cliente mata el motor si no sale en 3 s).
//   Las señales de EXIT_SIGNALS hacen lo mismo; un error no atrapado guarda, mata el motor y sale con 1.
// - Sesiones: si para volver a leer la conversación (/resume, o tras una caída del motor) el agente tuvo que
//   resumirla, se sigue en una sesión nueva y el archivo original conserva la transcripción completa.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { basename, dirname, join } from "node:path"
import { Agent, type PrefixStore } from "../agent/agent"
import type { AgentEvent, PermissionReply, PermissionRequest } from "../agent/events"
import { envNote, systemPrompt } from "../agent/prompt"
import { dataDir, THEME_NAMES, type ChimpConfig, type ThemeName } from "../config"
import { CheckpointRecorder, type Snapshots } from "../control/checkpoints"
import { TreeSnapshotter } from "../control/snapshot-git"
import { SnapshotStore } from "../control/snapshots"
import { newestCheckpoints, type Checkpoint } from "../control/types"
import type { Msg } from "../core/conversation"
import { EngineClient, type EngineCrashed } from "../engine/client"
import { PermissionPolicy, type PermissionAnswer } from "../permissions"
import { projectRoot } from "../project"
import { newSessionId, titleOf, type SessionStore } from "../sessions"

/** La fecha de HOY en el calendario local (AAAA-MM-DD), no la UTC: de noche en México ya sería "mañana". */
export function localDate(d = new Date()): string {
  const p = (n: number) => String(n).padStart(2, "0")
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
}
import { ToolRegistry } from "../tools/registry"
import type { AppActions } from "../ui/App"
import type { FileMatches } from "../ui/components/InputBar"
import type { InputHistory } from "../ui/history-store"
import type { UiStore } from "../ui/state"
import { helpText, matchCommands, parseCommand } from "./commands"
import { itemsFromMessages } from "./history"
import { expandMentions, FileIndex } from "./mentions"

export interface ControllerOptions {
  config: ChimpConfig
  /** La carpeta del usuario (donde trabajan las herramientas). */
  cwd: string
  engineCommand: string[]
  /** Carpeta donde corre el proceso del motor (por omisión `cwd`; chimp usa la del harness). */
  engineCwd?: string
  store: UiStore
  sessions: SessionStore
  /** Archivo con datos persistentes pequeños (duración de la última precarga). */
  statePath: string
  resume?: string
  /** Guarda claves en config.json (/theme). Puede lanzar ConfigError: se muestra como aviso. */
  saveConfigPatch?: (p: Partial<ChimpConfig>) => void
  /** Historial de la entrada entre sesiones (HistoryFile). */
  history?: InputHistory
  /** Carpetas donde escribir siempre pregunta (por omisión, la de config.json). */
  protectedDirs?: string[]
  /** Cuánto esperar el READY del motor, exacto (pruebas). Por omisión readyTimeoutFor(): la mayor entre
   * `config.readyTimeoutMs`, `modelBytes` a 40 MB/s y 3 × la última precarga (0 = sin límite). */
  readyTimeoutMs?: number
  /** Tamaño del modelo en bytes (para la espera mínima del READY). */
  modelBytes?: number
  /** Guardar la duración de la precarga en `statePath` (por omisión sí; chimp --fake no: la del motor falso
   * no dice nada del modelo real). */
  recordLoadMs?: boolean
  /** Caché de prefijo en disco del prompt de sistema (engine/prefix-cache.ts); sin ella, siempre se lee con MFEED. */
  prefixCache?: PrefixStore
  /** Carpeta de datos de chimp (respaldos de /undo en `<dataDir>/snapshots`); por omisión dataDir() de config.ts. */
  dataDir?: string
  /** Al terminar: código 0 en una salida normal; 1 y el error tras un error fatal (fatal()). */
  onExit: (code: number, error?: unknown) => void
}

/** Las señales que cierran chimp limpiamente (guardar la sesión y QUIT al motor). En la TUI Ctrl+C es una
 * tecla, no una señal: un SIGINT viene de fuera (kill -INT). Son también las `exitSignals` del renderer de
 * OpenTUI (que con ellas solo restaura la terminal): con SIGABRT, SIGPIPE o SIGBUS el proceso seguía vivo con
 * el motor y sin interfaz. Un EPIPE interno (escribir al motor caído) no entrega SIGPIPE en Bun. */
export const EXIT_SIGNALS = ["SIGTERM", "SIGHUP", "SIGINT", "SIGQUIT", "SIGABRT", "SIGPIPE", "SIGBUS"] as const

/** Instala en `proc` las señales de salida y los manejadores de errores no atrapados (que llaman a fatal()). */
export function installProcessHandlers(
  proc: { on(event: string, listener: (...args: unknown[]) => void): unknown },
  c: { exit(): Promise<void>; fatal(error: unknown): void },
): void {
  for (const sig of EXIT_SIGNALS) proc.on(sig, () => void c.exit())
  proc.on("uncaughtException", (e) => c.fatal(e))
  proc.on("unhandledRejection", (e) => c.fatal(e))
}

interface PersistedState {
  lastLoadMs?: number
}

export function readPersisted(path: string): PersistedState {
  try {
    const v: unknown = JSON.parse(readFileSync(path, "utf8"))
    if (!v || typeof v !== "object" || Array.isArray(v)) return {}
    const ms = (v as PersistedState).lastLoadMs
    return typeof ms === "number" && Number.isFinite(ms) && ms > 0 ? { lastLoadMs: ms } : {}
  } catch {
    return {}
  }
}

function writePersisted(path: string, s: PersistedState): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  const tmp = `${path}.${process.pid}.tmp`
  writeFileSync(tmp, JSON.stringify(s) + "\n", { mode: 0o600 })
  renameSync(tmp, path)
}

const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e))

/**
 * Los puntos de control con el índice validado contra `messages`: uno que no cae en un mensaje del usuario (o con
 * `intact` false: la conversación se resumió o cambió de largo) queda en -1 (/undo solo restaura sus archivos). Así un
 * archivo de sesión nunca guarda un índice que parseSession descartaría. Pasado el tope de la sesión quedan los más
 * nuevos (como al leerla).
 */
export function checkpointsFor(cps: readonly Checkpoint[], messages: readonly Msg[], intact = true): Checkpoint[] {
  return newestCheckpoints(cps).map((c) => (intact && c.msgIndex >= 0 && messages[c.msgIndex]?.role === "user" ? c : { ...c, msgIndex: -1 }))
}

/** Cuánto espera exit() a que el agente cierre el turno interrumpido antes de guardar. */
const EXIT_SETTLE_MS = 2000
/** Reinicios del motor permitidos en RESTART_WINDOW_MS. */
const MAX_RESTARTS = 3
const RESTART_WINDOW_MS = 5 * 60_000
/** Espera mínima del READY por omisión (config readyTimeoutMs). */
export const MIN_READY_TIMEOUT_MS = 120_000
/** Lectura del modelo que se supone en el peor caso (un disco lento): 40 MB/s. 18.6 GB → 465 s. */
export const SLOW_DISK_BYTES_PER_S = 40_000_000

/**
 * Cuánto esperar el READY (ms; 0 = sin límite): la mayor entre la mínima configurada (`minMs`, por omisión
 * 120 s), el modelo leído a 40 MB/s y 3 × la duración de la última precarga. Así la primera precarga desde
 * un disco lento (sin `lastLoadMs`) no se corta.
 */
export function readyTimeoutFor(o: { minMs?: number; modelBytes?: number; lastLoadMs?: number } = {}): number {
  const min = o.minMs ?? MIN_READY_TIMEOUT_MS
  if (min === 0) return 0
  const disk = Math.ceil(((o.modelBytes ?? 0) / SLOW_DISK_BYTES_PER_S) * 1000)
  return Math.max(min, disk, 3 * (o.lastLoadMs ?? 0))
}

export class Controller implements AppActions {
  agent: Agent | null = null
  engine: EngineClient | null = null
  readonly files: FileIndex
  readonly history?: InputHistory
  private policy: PermissionPolicy
  private tools = new ToolRegistry()
  private sessionId = newSessionId()
  private createdAt = new Date().toISOString()
  /** La petición de permiso abierta: contestarla (una sola vez) cierra el diálogo. */
  private pending: { id: string; answer: (a: PermissionReply) => void } | null = null
  private queue: string[] = []
  private draining = false
  /** Un comando que usa al agente (/clear, /compact, /resume) está corriendo. */
  private commandBusy = false
  private restarts: number[] = []
  private restarting = false
  private exiting = false
  private exitPromise: Promise<void> | null = null
  /** Aborta el arranque del motor (salir durante la precarga). */
  private startAbort = new AbortController()
  /** El turno en curso: el texto escrito y el que se mandó (con los archivos adjuntos). */
  private turnText: { typed: string; sent: string } | null = null
  /** Hubo una compactación (el agente resumió la conversación) desde que se puso en false. */
  private sawCompacted = false

  constructor(private o: ControllerOptions) {
    this.policy = new PermissionPolicy(o.config.permissions, o.cwd, o.protectedDirs ? { protectedDirs: o.protectedDirs } : {})
    this.files = new FileIndex(o.cwd)
    if (o.history) this.history = o.history
  }

  private get store() {
    return this.o.store
  }
  private info(text: string, level: "info" | "warn" | "error" = "info") {
    this.store.dispatch({ type: "info", level, text })
  }
  private dispatchQueue() {
    this.store.dispatch({ type: "queue", queued: [...this.queue] })
  }

  /** Los eventos del agente van al store; una pregunta devuelta regresa como la escribió el usuario. El
   * aviso del agente de que el turno falló por la caída del motor no se muestra: onCrash() ya avisa de esa
   * caída (y del reinicio), así que una caída da un solo aviso de error. */
  private onAgentEvent(e: AgentEvent) {
    if (e.type === "notice" && e.engineStopped) return
    if (e.type === "compacted") this.sawCompacted = true
    if (e.type === "user-returned" && this.turnText && e.text === this.turnText.sent) e = { ...e, text: this.turnText.typed }
    this.store.dispatch(e)
  }

  // ---------- motor ----------

  private async spawnEngine(): Promise<EngineClient> {
    const t0 = Date.now()
    const timeoutMs =
      this.o.readyTimeoutMs ??
      readyTimeoutFor({ minMs: this.o.config.readyTimeoutMs, modelBytes: this.o.modelBytes, lastLoadMs: readPersisted(this.o.statePath).lastLoadMs })
    let engine: EngineClient
    try {
      engine = await EngineClient.start({
        command: this.o.engineCommand,
        cwd: this.o.engineCwd ?? this.o.cwd,
        // las líneas de diagnóstico solo se muestran en el arranque (el splash)
        onStderr: (line) => {
          if (this.store.getState().phase === "loading") this.store.dispatch({ type: "loading-line", line })
        },
        signal: this.startAbort.signal,
        timeoutMs,
      })
    } catch (e) {
      // el cliente ya mató el proceso; un mensaje que diga qué revisar
      if (!this.exiting && /not ready after/.test(errMsg(e)))
        throw new Error(
          `The engine did not report READY within ${(timeoutMs / 1000).toFixed(timeoutMs < 10_000 ? 1 : 0)} s, so it was stopped. ` +
            `Reading the model from a slow disk can take longer: raise the limit with chimp --ready-timeout SECONDS ` +
            `(0 = no limit) or "readyTimeoutMs" in config.json. It may also be out of memory; run chimp --doctor to check the paths.`,
        )
      throw e
    }
    if (this.o.recordLoadMs !== false) {
      try {
        writePersisted(this.o.statePath, { ...readPersisted(this.o.statePath), lastLoadMs: Date.now() - t0 })
      } catch {
        // sin estado persistente solo se pierde la estimación de la barra
      }
    }
    engine.onCrash((e) => void this.onCrash(e))
    return engine
  }

  /**
   * Arranque en dos fases que muestra el splash: la precarga del modelo hasta READY ("loaded") y la lectura
   * del prompt de sistema (agent.init(), con prefill-progress). La app queda lista ("ready") solo con el
   * prompt de sistema en la caché, salvo que el usuario la salte con Esc (se lee antes del primer mensaje).
   */
  async start(): Promise<void> {
    const t0 = Date.now()
    try {
      this.engine = await this.spawnEngine()
    } catch (e) {
      if (!this.exiting) this.store.dispatch({ type: "failed", error: errMsg(e) })
      return
    }
    if (this.exiting) {
      await this.engine.quit()
      return
    }
    this.store.dispatch({ type: "loaded", ms: Date.now() - t0 })
    const gitRepo = existsSync(`${this.o.cwd}/.git`)
    const snapshots = await this.makeSnapshots()
    this.agent = new Agent({
      engine: this.engine,
      tools: this.tools,
      policy: this.policy,
      config: this.o.config,
      cwd: this.o.cwd,
      system: systemPrompt(),
      envNote: envNote({ cwd: this.o.cwd, date: localDate(), platform: `${process.platform} (${process.arch})`, gitRepo }),
      ask: (r, signal) => this.ask(r, signal),
      emit: (e) => this.onAgentEvent(e),
      prefixCache: this.o.prefixCache,
      ...(snapshots ? { snapshots } : {}),
    })
    this.agent.think = this.store.getState().think
    try {
      await this.agent.init()
    } catch (e) {
      if (!this.exiting) this.store.dispatch({ type: "failed", error: errMsg(e) })
      return
    }
    if (this.exiting) return
    this.store.dispatch({ type: "ready", ctx: this.engine.ready.ctx })
    if (this.o.resume !== undefined) await this.withAgent(() => this.doResume(this.o.resume!))
  }

  /**
   * Los respaldos de /undo (config `snapshots`): almacén por proyecto en `<dataDir>/snapshots/<sha256(raíz)>` y el git
   * aparte para bash. Nada se crea en disco hasta el primer respaldo. Si no se pueden preparar, chimp sigue sin ellos y
   * lo avisa.
   */
  private async makeSnapshots(): Promise<Snapshots | undefined> {
    const cfg = this.o.config.snapshots
    if (!cfg.enabled) return undefined
    try {
      const project = await projectRoot(this.o.cwd)
      const root = SnapshotStore.rootFor(this.o.dataDir ?? dataDir(), project)
      const store = new SnapshotStore(root, cfg.maxFileMB * 1048576, project)
      const tree = new TreeSnapshotter({
        project,
        gitDir: join(root, "git"),
        maxTreeFiles: cfg.maxTreeFiles,
        maxTreeBytes: cfg.maxTreeMB * 1048576,
        home: process.env.HOME || homedir(),
      })
      return { store, tree, recorder: new CheckpointRecorder(store), project }
    } catch (e) {
      this.info(`/undo backups are off for this session: ${errMsg(e)}`, "warn")
      return undefined
    }
  }

  private async onCrash(e: EngineCrashed): Promise<void> {
    if (this.exiting || this.restarting) return
    const now = Date.now()
    this.restarts = this.restarts.filter((t) => now - t < RESTART_WINDOW_MS)
    // un permiso abierto ya no sirve: el turno falla con el motor caído. Se cancela (la llamada queda
    // omitida), no se niega: el usuario no contestó
    this.pending?.answer("cancelled")
    if (this.restarts.length >= MAX_RESTARTS) {
      this.info(`The engine stopped again (${e.message}). Not restarting it: check the model and run chimp again.`, "error")
      return
    }
    this.restarts.push(now)
    this.restarting = true
    this.info(`The engine stopped (${e.message}). Restarting it…`, "error")
    try {
      // el turno en curso termina solo (con error) al caerse el motor
      while (this.agent?.busy && !this.exiting) await Bun.sleep(20)
      if (this.exiting) return
      const engine = await this.spawnEngine()
      if (this.exiting) {
        await engine.quit()
        return
      }
      this.engine = engine
      let summarized = false
      if (this.agent) {
        this.agent.setEngine(engine)
        this.sawCompacted = false
        await this.agent.restore(this.agent.messages)
        summarized = this.sawCompacted
      }
      if (summarized) {
        // igual que /resume: el archivo de la sesión conserva la conversación completa y se sigue en una nueva
        const old = this.sessionId
        this.newSession()
        this.info(`Engine restarted; the conversation was too long to read again, so it continues as a summary in session ${this.sessionId} (session ${old} keeps the full transcript).`)
      } else this.info("Engine restarted; the conversation was read again.")
    } catch (err) {
      this.info(`Could not restart the engine: ${errMsg(err)}`, "error")
    } finally {
      this.restarting = false
    }
    void this.drain()
  }

  // ---------- permisos ----------

  /** Abre el diálogo. "cancelled" (no "deny") cuando se cierra sin respuesta del usuario: chimp sale, el
   * motor está caído, Esc (el agente ya lo trata como interrupción) u otra petición lo reemplaza. */
  private ask(r: PermissionRequest, signal: AbortSignal): Promise<PermissionReply> {
    return new Promise((resolve) => {
      // con el motor caído el turno va a fallar: no se pregunta por una llamada que no correría
      if (signal.aborted || this.exiting || (this.engine !== null && !this.engine.alive)) {
        resolve("cancelled")
        return
      }
      const entry = {
        id: r.id,
        answer: (a: PermissionReply) => {
          if (this.pending !== entry) return
          this.pending = null
          signal.removeEventListener("abort", onAbort)
          this.store.dispatch({ type: "permission", request: null })
          resolve(a)
        },
      }
      // Esc: el agente aborta la señal; el diálogo se cierra (la respuesta ya no cuenta)
      const onAbort = () => entry.answer("cancelled")
      this.pending?.answer("cancelled")
      this.pending = entry
      signal.addEventListener("abort", onAbort, { once: true })
      this.store.dispatch({ type: "permission", request: r })
    })
  }

  /** La respuesta del diálogo. Solo cuenta para la petición abierta: la que se muestra en la interfaz (y,
   * si se da, con ese `id`); una respuesta para otra petición (vieja o tardía) se ignora. */
  answerPermission(a: PermissionAnswer, id?: string): void {
    const p = this.pending
    if (!p) return
    if (this.store.getState().permission?.id !== p.id) return
    if (id !== undefined && id !== p.id) return
    p.answer(a)
  }

  // ---------- turnos ----------

  interrupt(): void {
    this.queue = []
    this.dispatchQueue()
    this.agent?.interrupt()
  }

  get busy(): boolean {
    return (this.agent?.busy ?? false) || this.draining || this.commandBusy || this.restarting
  }

  /** Enter en la entrada: un comando "/" conocido, o un mensaje (en cola si el agente está ocupado). Todo lo
   * que empieza con "/" es un comando: "/algo" desconocido, "/" solo o "/ texto" se avisan y nunca van al
   * modelo (con un espacio antes, sí es un mensaje). */
  submit(text: string): void {
    if (this.exiting) return
    if (text.startsWith("/")) {
      const cmd = parseCommand(text)
      if (cmd?.known) void this.command(cmd.name, cmd.arg)
      else if (cmd) {
        const near = matchCommands(cmd.name.slice(0, 2)).map((c) => "/" + c.name)
        this.info(`Unknown command /${cmd.name}.${near.length ? ` Did you mean ${near.join(", ")}?` : ""} /help lists the commands; start with a space to send it as a message.`, "warn")
      } else
        this.info(`Type a command name right after the "/" (for example /help). To send a message that starts with "/", begin it with a space.\n\n${helpText()}`, "warn")
      return
    }
    const t = text.trim()
    if (!t || !this.agent || this.store.getState().phase !== "ready") return
    this.queue.push(t)
    if (this.busy) this.dispatchQueue()
    void this.drain()
  }

  /** Corre los mensajes de la cola, uno por turno, mientras nada más ocupe al agente. */
  private async drain(): Promise<void> {
    if (this.draining || this.commandBusy || this.restarting || !this.agent || this.agent.busy) return
    this.draining = true
    try {
      while (this.queue.length && !this.exiting && !this.restarting && this.agent && !this.agent.busy) {
        const next = this.queue.shift()!
        this.dispatchQueue()
        await this.runTurn(this.agent, next)
      }
    } finally {
      this.draining = false
    }
  }

  private async runTurn(agent: Agent, typed: string): Promise<void> {
    let sent = typed
    try {
      sent = expandMentions(typed, this.o.cwd)
    } catch (e) {
      this.info(`Could not attach the mentioned files: ${errMsg(e)}`, "warn")
    }
    this.turnText = { typed, sent }
    const lastCp = agent.checkpoints.at(-1)
    try {
      await agent.send(sent)
      // /undo regresa a la entrada lo que escribió el usuario, no el texto con los archivos adjuntos
      const cp = agent.checkpoints.at(-1)
      if (cp && cp !== lastCp && cp.question === sent) cp.question = typed
    } catch (e) {
      // send() solo lanza si el agente ya estaba ocupado
      this.info(`The message was not sent: ${errMsg(e)}`, "error")
      this.store.dispatch({ type: "user-returned", text: typed })
    } finally {
      this.turnText = null
    }
    // el turno pudo crear o borrar archivos
    this.files.invalidate()
    this.save()
  }

  private save(): void {
    const agent = this.agent
    if (!agent || !agent.messages.some((m) => m.role === "user")) return
    try {
      this.o.sessions.save({
        version: 2,
        id: this.sessionId,
        title: titleOf(agent.messages),
        cwd: this.o.cwd,
        createdAt: this.createdAt,
        updatedAt: new Date().toISOString(),
        think: agent.think,
        messages: agent.messages,
        privacy: "local",
        pin: null,
        mode: "build",
        activeSkills: [],
        checkpoints: checkpointsFor(agent.checkpoints, agent.messages),
      })
    } catch (e) {
      this.info(`Could not save the session: ${errMsg(e)}`, "warn")
    }
  }

  private newSession() {
    this.sessionId = newSessionId()
    this.createdAt = new Date().toISOString()
  }

  // ---------- comandos ----------

  /** Corre `f` con el agente reservado (los mensajes nuevos esperan en la cola); luego sigue con la cola. */
  private async withAgent(f: (agent: Agent) => Promise<void>): Promise<void> {
    const agent = this.agent
    if (!agent) return
    this.commandBusy = true
    try {
      await f(agent)
    } finally {
      this.commandBusy = false
    }
    void this.drain()
  }

  async command(name: string, arg: string): Promise<void> {
    if (this.exiting) return
    const needIdle = ["clear", "compact", "resume"]
    if (needIdle.includes(name)) {
      if (!this.agent || this.store.getState().phase !== "ready") {
        this.info(`/${name} needs the engine to be ready.`, "warn")
        return
      }
      if (this.busy) {
        this.info(`/${name} needs the model to be idle (Esc interrupts it).`, "warn")
        return
      }
    }
    switch (name) {
      case "help":
        this.info(helpText())
        return
      case "exit":
        await this.exit()
        return
      case "think":
      case "no_think": {
        const on = name === "think"
        if (this.agent) this.agent.think = on
        this.store.dispatch({ type: "set-think", think: on })
        this.info(on ? "Thinking on (temp 0.6, top-p 0.95)." : "Thinking off (temp 0.7, top-p 0.8).")
        return
      }
      case "theme": {
        const cur = this.store.getState().theme
        const next: ThemeName | undefined = arg
          ? THEME_NAMES.find((t) => t === arg.toLowerCase())
          : THEME_NAMES[(THEME_NAMES.indexOf(cur) + 1) % THEME_NAMES.length]
        if (!next) {
          this.info(`Unknown theme "${arg}". Themes: ${THEME_NAMES.join(", ")}.`, "warn")
          return
        }
        this.store.dispatch({ type: "set-theme", theme: next })
        try {
          this.o.saveConfigPatch?.({ theme: next })
        } catch (e) {
          this.info(`Theme ${next} is on for this session, but it could not be saved: ${errMsg(e)}`, "warn")
        }
        return
      }
      case "permissions":
        this.info(["Permissions", ...this.policy.describe().map((l) => "  " + l)].join("\n"))
        return
      case "clear":
        await this.withAgent(async (agent) => {
          this.save()
          try {
            await agent.clear()
          } catch (e) {
            this.info(`Could not clear the conversation: ${errMsg(e)}`, "error")
            return
          }
          this.newSession()
          this.files.invalidate()
          this.store.dispatch({ type: "clear-items" })
        })
        return
      case "compact":
        await this.withAgent(async (agent) => {
          try {
            await agent.compact()
          } catch (e) {
            this.info(`Compaction failed: ${errMsg(e)}`, "error")
          }
          this.save()
        })
        return
      case "sessions": {
        const here = this.o.sessions.list(this.o.cwd)
        const warnings = this.o.sessions.warnings.length
        const total = this.o.sessions.list().length
        const skipped = warnings ? ` (${warnings} damaged session file${warnings === 1 ? "" : "s"} skipped)` : ""
        if (!here.length) {
          this.info(`No saved sessions for ${this.o.cwd} (${total} in other folders).${skipped}`)
          return
        }
        const lines = here.slice(0, 20).map((s) => `  ${s.id}  ${s.updatedAt.slice(0, 16).replace("T", " ")}  ${String(s.turns).padStart(3)} turns  ${s.title}`)
        const more = here.length > 20 ? [`  … ${here.length - 20} more`] : []
        this.info([`Sessions in ${this.o.cwd} (/resume <id>):${skipped}`, ...lines, ...more].join("\n"))
        return
      }
      case "resume":
        await this.withAgent(() => this.doResume(arg || "latest"))
        return
      default:
        this.info(`Unknown command /${name}. /help lists them.`, "warn")
    }
  }

  /** /resume y --resume: carga la sesión (la más reciente de esta carpeta con "latest"). */
  async resume(idOrLatest: string): Promise<void> {
    if (this.busy) {
      this.info("/resume needs the model to be idle (Esc interrupts it).", "warn")
      return
    }
    await this.withAgent(() => this.doResume(idOrLatest))
  }

  private async doResume(idOrLatest: string): Promise<void> {
    const agent = this.agent
    if (!agent) return
    let id = idOrLatest
    if (id === "latest" || id === "") {
      const here = this.o.sessions.list(this.o.cwd)
      if (!here.length) {
        this.info("There is no session to resume in this folder.", "warn")
        return
      }
      id = here[0]!.id
    }
    let s
    try {
      s = this.o.sessions.load(id)
    } catch (e) {
      this.info(`Could not resume: ${errMsg(e)}`, "error")
      return
    }
    // una sesión de otra carpeta no se retoma aquí: sus rutas y comandos son de allá, y al guardarla se
    // cambiaría su carpeta
    if (s.cwd !== this.o.cwd) {
      this.info(`Session ${s.id} belongs to ${s.cwd}; run chimp there to resume it (chimp --resume ${s.id}).`, "warn")
      return
    }
    // lo que había se guarda antes de reemplazarlo
    this.save()
    // la transcripción muestra la sesión tal como se guardó; los avisos del agente (p. ej. que la resumió) van después
    this.store.dispatch({ type: "set-items", items: itemsFromMessages(s.messages) })
    this.info(`Resuming "${s.title}" (reading the conversation again…)`)
    this.sawCompacted = false
    try {
      agent.think = s.think
      this.store.dispatch({ type: "set-think", think: s.think })
      await agent.restore(s.messages)
    } catch (e) {
      // la conversación quedó a medias: ningún punto puede rebobinarla
      agent.checkpoints = checkpointsFor(agent.checkpoints, agent.messages, false)
      this.info(`Could not resume: ${errMsg(e)}`, "error")
      return
    }
    // los puntos de control de la sesión (para /undo después de /resume). Si la conversación se resumió para caber, o
    // cambió de largo al limpiarla, sus turnos ya no se pueden quitar de ella: /undo solo restaura los archivos
    const intact = !this.sawCompacted && agent.messages.length === s.messages.length
    agent.checkpoints = checkpointsFor(s.checkpoints ?? [], agent.messages, intact)
    if (this.sawCompacted) {
      // la conversación se resumió para caber: se sigue en una sesión nueva y el archivo original queda intacto
      this.newSession()
      this.info(`Resumed session ${s.id} as a summary; it continues as session ${this.sessionId}.`)
    } else {
      this.sessionId = s.id
      this.createdAt = s.createdAt
      this.info(`Resumed session ${s.id}.`)
    }
  }

  // ---------- salida ----------

  /** Salir (Ctrl+C dos veces, /exit). Idempotente: varias llamadas comparten la misma salida. */
  exit(): Promise<void> {
    if (this.exitPromise) return this.exitPromise
    this.exiting = true
    this.exitPromise = (async () => {
      try {
        this.queue = []
        if (this.pending) {
          this.pending.answer("cancelled")
          // que el agente reciba la cancelación antes que el Esc de abajo (con el Esc primero la llamada
          // quedaría como "interrupted by the user")
          await Bun.sleep(0)
        }
        this.startAbort.abort()
        const agent = this.agent
        if (agent?.busy) {
          agent.interrupt()
          const until = Date.now() + EXIT_SETTLE_MS
          while (agent.busy && Date.now() < until) await Bun.sleep(20)
        }
        this.save()
        await this.engine?.quit()
      } catch {
        // salir siempre
      } finally {
        if (!this.fatalDone) this.o.onExit(0)
      }
    })()
    return this.exitPromise
  }

  private fatalDone = false

  /**
   * Un error no atrapado (uncaughtException / unhandledRejection): sin esperar nada, guarda la sesión si se
   * puede, mata el motor (y un arranque en curso) y llama a onExit(1, error), que restaura la terminal,
   * escribe el error y sale. Cada paso va en su try: un fallo en uno no impide los demás. Una sola vez.
   */
  fatal(error: unknown): void {
    if (this.fatalDone) return
    this.fatalDone = true
    this.exiting = true
    this.queue = []
    try {
      this.pending?.answer("cancelled")
    } catch {
      // seguir
    }
    try {
      this.startAbort.abort()
    } catch {
      // seguir
    }
    try {
      this.save()
    } catch {
      // seguir
    }
    try {
      this.engine?.kill()
    } catch {
      // seguir
    }
    this.o.onExit(1, error)
  }

  // ---------- para la interfaz ----------

  async searchFiles(query: string): Promise<FileMatches> {
    const paths = await this.files.rank(query)
    return { paths, partial: this.files.truncated }
  }

  modelName(): string {
    return basename(this.o.config.modelPath).replace(/\.asmbin$/, "")
  }
}
