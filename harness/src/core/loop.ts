// El ciclo del agente, neutral respecto del proveedor (spec SP5 §3). Lo que antes era Agent (agent/agent.ts) queda
// partido en tres:
// - este archivo: el turno (pregunta, pasos, llamadas, resultados), Esc, la pregunta devuelta a la entrada y las
//   operaciones ocupadas (send, compact, clear, restore, init);
// - core/tool-runner.ts: ejecutar las llamadas con permisos y guardias;
// - la sesión activa (providers/local.ts hoy; providers/cloud.ts desde M2): la conversación en el modelo.
// Invariantes que se conservan del agente de antes (ver el comentario de providers/local.ts): una pregunta nunca queda
// sin respuesta en `messages`; las llamadas que sí corrieron nunca se reportan como "no corrió"; las herramientas solo
// corren cuando la respuesta terminó completa.
import type { AgentEvent, AgentStatus, PermissionReply, PermissionRequest, TurnEndReason } from "../agent/events"
import { joinEnvNote, planNote, stripEnvNote, withModeNote } from "../agent/prompt"
import { noNul } from "../agent/template"
import type { ChimpConfig } from "../config"
import { appendIndex, applyCheckpoint, checkpointShas, JoinedSnapshotGuard, SnapshotGuard, type ConfirmOverwrite, type Snapshots, type UndoReport } from "../control/checkpoints"
import { LoopDetector, REPEATED_CALL_RULE } from "../control/loop-detect"
import { latestPlanFrom, PlanModeGuard, type Mode } from "../control/modes"
import { CHECKPOINT_LIMITS, newestCheckpoints, type Checkpoint, type FileChange } from "../control/types"
import { EngineCrashed, type EngineClient } from "../engine/client"
import type { PermissionPolicy } from "../permissions"
import { CUT_NOTE, LocalSession, LOST_BY_ESC, type PrefixStore } from "../providers/local"
import type { AgentHost, CallResult, PrivacyLevel, ProviderSession, TaskClass, TurnQuestion, TurnState } from "../providers/types"
import { classify } from "../router/classify"
import type { Router } from "../router/router"
import type { ToolRegistry } from "../tools/registry"
import type { BashSandbox, SubagentRun, ToolContext } from "../tools/types"
import { HooksGuard } from "../hooks/guard"
import type { HookSpec } from "../hooks/runner"
import { imagesDir, withImageMarkers } from "../images"
import { cutNote, hookNote, isCutNote, isHookNote, LOCAL_ORIGIN, sanitizeMsg, type ContentPart, type Conversation, type Msg, type ToolResultStatus } from "./conversation"
import { EngineNotLoaded, errMsg, Interrupted, isInterrupt } from "./errors"
import { SKIPPED_NOTE, ToolRunner, type ToolGuard } from "./tool-runner"
import { describeImages, USER_IMAGE_PROMPT, type VisionRun } from "./vision"
import type { JobManager } from "../tools/jobs"

export interface AgentOptions {
  /** null: motor perezoso (spec §8.8), sin cargar todavía; `loadEngine` lo carga cuando la sesión local hace falta. */
  engine: EngineClient | null
  /** Carga el motor local (Controller.ensureEngine, con su avance en la fila de estado) y lo pone en la sesión local con
   * attachEngine(). Se llama solo cuando la sesión local se va a usar sin motor; sin ella (engine.start "never") la sesión
   * local lanza EngineNotLoaded. */
  loadEngine?: () => Promise<unknown>
  tools: ToolRegistry
  policy: PermissionPolicy
  config: ChimpConfig
  cwd: string
  system: string
  /** Nota de entorno (prompt.ts envNote): va al inicio del primer mensaje del usuario de cada conversación. Una función
   * se llama cada vez que hace falta la nota (la memoria del proyecto tiene otro tope en la nube que en el motor local). */
  envNote?: string | (() => string)
  /** `signal` se aborta con interrupt() (Esc): la UI debe cerrar el diálogo; la respuesta tardía se ignora.
   * "cancelled": el diálogo se cerró sin respuesta del usuario (motor caído, chimp saliendo). */
  ask: (req: PermissionRequest, signal: AbortSignal) => Promise<PermissionReply>
  emit: (e: AgentEvent) => void
  /** Bytes máximos de cada MFEED de un texto largo (por omisión FEED_PIECE_BYTES; 0 = nunca partir). */
  feedPieceBytes?: number
  /** Caché de prefijo en disco: con la caché del motor vacía, el preámbulo se carga con LOAD si está guardado; si
   * no, se lee con MFEED y se guarda con SAVE. Sin ella, siempre MFEED. */
  prefixCache?: PrefixStore
  /** Respaldos de /undo: un punto de control por turno del usuario (control/checkpoints.ts). Sin ellos, ninguno. */
  snapshots?: Snapshots
  /** Guardias de más (p. ej. control/sensitive.ts): van antes de la de los respaldos (y después de la de llamadas
   * repetidas, que va primero). */
  guards?: ToolGuard[]
  /** El ruteo de la nube (SP5 Task 29). Con él (y `cloud`), cada send() clasifica la tarea, llama router.startTask y
   * elige la sesión: la de la nube si el nivel no es local y el pin no es "local"; si no, la local. Sin él, la sesión
   * activa es la que se fije con setSession/useSession (como hasta M2). */
  router?: Router
  /** Crea la sesión de la nube que usa `router` (una sola vez, la primera que hace falta). `requestEstimate`: los tokens
   * de la petición de un mensaje nuevo en una clase (para clasificarlo); `estimate`: los de la conversación. */
  cloud?: (h: AgentHost) => CloudLike
  /** El nivel de privacidad vigente (se lee en cada send()); sin él, local. */
  level?: () => PrivacyLevel
  /** La raíz del proyecto (carpeta de planes del modo plan, control/modes.ts); por omisión `cwd`. */
  project?: string
  /** El modelo del modo del turno (control/modes.ts modelForMode, ya con el nivel): `{ class }` = la clase de la tarea;
   * `{ ref }` = ese modelo solo en ese turno ("local" = el motor local); null = la clasificación de siempre. No se usa
   * con un pin de /model (el pin manda) ni con el nivel local. */
  modeRoute?: (mode: Mode) => { class: TaskClass } | { ref: string } | null
  /** Una skill pesada con el motor local (spec §10.7, Task 37): cargarla, pasar la tarea a la nube o cancelar. Sin él, se
   * cancela. `signal` se aborta con Esc (la UI debe quitar el diálogo). */
  confirmHeavy?: (skill: string, tokens: number, signal: AbortSignal) => Promise<"load" | "cloud" | "cancel">
  /** Task 38: la nota de las skills activas al final del resumen de una compactación local (AgentHost.skillsNote). */
  skillsNote?: () => string
  /** Task 41: los hooks vigentes (los del usuario y los de fuentes confiadas con /hooks trust); se lee en cada llamada.
   * Con ellos, PostToolUse corre tras cada herramienta que terminó bien (hooks/guard.ts) y Stop tras cada respuesta sin
   * llamadas. */
  hooks?: () => HookSpec[]
  /** El id de la sesión (session_id de la entrada de los hooks). */
  sessionId?: () => string
  /** La carpeta de imágenes (images.ts imagesDir()): restore() solo conserva las imágenes que viven ahí. */
  imagesDir?: string
  /**
   * Task 50: la sub-llamada de visión (core/vision.ts routerVision: la cadena vision del nivel con Router.runAux). Con
   * ella, si el modelo activo no ve (ProviderSession.seesImages), las imágenes nuevas de un paso (resultados de
   * screenshot/view_image, @imagen.png del usuario) se describen y el texto se agrega antes de que lleguen a la
   * conversación; en el nivel local, solo la nota. Sin ella, nada se describe.
   */
  vision?: VisionRun
  /** Los trabajos en segundo plano de la corrida (tools/jobs.ts): bash con run_in_background, job_output y job_kill. */
  jobs?: JobManager
  /** La jaula de bash de la corrida (sandbox/runtime.ts); sin ella, bash corre sin jaula. */
  sandbox?: BashSandbox
  /** Un subagente (spec SP6 §4.2) que comparte la política del padre: sus operaciones no borran las reglas del turno
   * (las allowed-tools de las skills del turno del padre siguen valiendo mientras corre y después). */
  child?: boolean
  /** El tope de pasos con herramientas de cada turno (subagents.maxSteps); por omisión config.maxToolSteps. */
  maxSteps?: number
  /** Con `snapshots` (los del padre): las escrituras van al punto de control ABIERTO del turno del padre
   * (control/checkpoints.ts JoinedSnapshotGuard) y este agente nunca abre, cierra ni guarda puntos de control propios (su
   * /undo no tiene nada que deshacer). Un `child` con `snapshots` siempre se une (aunque no lo diga): nunca abre un punto
   * de control propio que reemplace el abierto del padre. */
  joinSnapshots?: boolean
  /** Lanza un subagente (la herramienta task, spec SP6 §4): llega a las herramientas como ToolContext.subagent. */
  subagent?: SubagentRun
  /**
   * Tras cada paso con herramientas de un turno, con sus resultados ya en la conversación (después de appendResults) y
   * antes de pedir el paso siguiente: nunca a media respuesta (SP7 Task 3: el controlador guarda la sesión ahí, con su
   * límite de frecuencia; openCheckpoint() da el punto de control abierto). Un error suyo se ignora: el turno sigue.
   */
  onStep?: () => void
}

/** Opciones de un turno (send). */
export interface SendOptions {
  mentions?: boolean
  /**
   * `/nombre args` (Task 38): arma el mensaje DENTRO del turno, con el contexto de las herramientas del turno (ToolRunner.toolCtx:
   * los `!` por el flujo de permisos de bash, el diálogo de las skills pesadas, Esc), después de elegir la sesión y de
   * limpiar las reglas del turno anterior: las allowed-tools que active valen solo para este turno. Con él, `text` es lo
   * que muestra la transcripción y lo que vuelve a la entrada (lo que escribió el usuario); el modelo recibe lo que
   * devuelve. Un error termina el turno sin mandar nada (con el aviso).
   */
  expand?: (ctx: ToolContext) => Promise<{ ok: true; text: string } | { ok: false; error: string }>
  /** El modo de este turno (un comando propio con `agent:`, Task 39); por omisión el de `mode`. */
  mode?: Mode
  /** El modelo de este turno (un comando propio con `model:`, Task 39; "local" = el motor local), ya validado contra el
   * nivel: va como pin solo en este turno (al terminar vuelve el que había). Se ignora con el nivel local, con el pin
   * "local" de /model o sin modelos de la nube. */
  pin?: string
  /** Imágenes del mensaje (@imagen.png, Task 50): van en `parts` del mensaje del usuario; si el modelo activo no ve, el
   * contenido lleva además su marcador y la revisión de la sub-llamada de visión (o la nota de por qué no la hay). */
  parts?: ContentPart[]
}

/** La sesión de la nube vista desde el núcleo (providers/cloud.ts). */
export type CloudLike = ProviderSession & { estimate?(): number; requestEstimate?(text: string, cls: TaskClass): number }

/** Pasos con herramientas tras los que una tarea fast escala a heavy (spec §8.2). */
export const ESCALATE_AFTER_TOOL_STEPS = 3
/** Respuestas de la nube cortadas sin llamadas que correr tras las que el turno sigue solo (continueAfterCut). */
export const MAX_AUTO_CONTINUES = 2
/** Largo del motivo de un hook Stop en el aviso de la UI (el modelo recibe el motivo entero, con su tope de runner.ts). */
const STOP_REASON_SHOWN = 200

/** Recorta a n caracteres (sin partir un par sustituto) y agrega el aviso (para answerLost). */
function cutTo(s: string, n: number): string {
  let k = Math.max(0, n)
  if (k > 0 && k < s.length) {
    const c = s.charCodeAt(k - 1)
    if (c >= 0xd800 && c <= 0xdbff) k--
  }
  return s.slice(0, k) + CUT_NOTE
}

/** Lo que /redo necesita de un /undo. */
export interface RedoEntry {
  cp: Checkpoint
  /** Los mensajes que /undo quitó de la conversación ([] si no la rebobinó). */
  removed: Msg[]
  /** Los archivos que /undo dejó como estaban antes del turno: /redo vuelve a aplicar solo estos. */
  applied: FileChange[]
}

/** Pregunta por un archivo que cambió después del turno; `signal` se aborta con Esc (la respuesta ya no cuenta). */
export type UndoConfirm = (path: string, why: string, signal: AbortSignal) => Promise<boolean>

export class Agent {
  readonly conv: Conversation = { messages: [] }
  think: boolean
  busy = false
  /** La sesión del motor local (la única hasta M2). */
  readonly local: LocalSession
  /** Ejecuta las llamadas de cada respuesta (permisos, diálogos, omitidas, guardias). */
  readonly runner: ToolRunner
  private active: ProviderSession
  private seq = 0
  private abort = new AbortController()
  /** Esc de la operación en curso (el primero corta lo que corre; otro más corta también el respaldo de un bash). */
  private escapes = 0
  /** El estado de la operación ocupada en curso, compartido con la sesión activa. */
  private readonly turn: TurnState = { interrupted: false, pendingResults: undefined, compactReplaced: false, question: undefined }
  /** Los puntos de control de /undo de esta conversación (uno por turno que cambió archivos), del más viejo al más
   * nuevo. `msgIndex` = -1 cuando la conversación se reescribió (compactación) y el turno ya no se puede quitar de ella. */
  checkpoints: Checkpoint[] = []
  /** Pila de /redo: lo que deshizo cada /undo (el punto, los mensajes que quitó y los archivos que sí restauró). Se
   * vacía con cada mensaje nuevo, /clear y /resume. */
  redoStack: RedoEntry[] = []
  /** El modo de los mensajes que se manden (spec §14.2). Cambiarlo a media operación vale desde el siguiente mensaje. */
  mode: Mode = "build"
  /** El modo del turno en curso (el guardián del modo plan lo lee): se fija al empezar cada send(). */
  private turnMode: Mode = "build"
  /** El modo del turno en curso (el de `agent: plan` de un comando, aunque `mode` diga otra cosa); sin turno, `mode`. */
  get currentMode(): Mode {
    return this.busy ? this.turnMode : this.mode
  }
  /** El modo del último mensaje que quedó en la conversación: al pasar de plan a build, el siguiente cita el plan. */
  private lastMode: Mode = "build"
  /** Cuándo empezó en ESTA corrida la racha de mensajes en plan (Date.now()), o null: un plan escrito desde entonces es de
   * esta conversación. */
  private planRun: number | null = null
  /** La ventana guardada de una sesión retomada que terminó en plan (de su inicio a su último guardado; lo posterior lo
   * escribió otra sesión), o null: el respaldo si en esta corrida no se escribió ningún plan. */
  private planSaved: { since: number; until: number } | null = null
  /** El pin que puso el modelo del modo para el turno en curso (se quita al terminarlo), o null. */
  private modePin: string | null = null
  /** El pin que había antes del de este turno (el de un comando propio puede tapar el de /model): vuelve al terminar. */
  private modePinPrev: string | null = null
  /** Los hooks del ciclo (AgentOptions.hooks), o null sin ellos. */
  private readonly hooks: HooksGuard | null = null
  /** El turno ya siguió una vez por un hook Stop (stop_hook_active): no sigue otra vez. Se pone en false en cada send(). */
  private stopActive = false
  /** Los pasos con herramientas del último turno (send) y cómo terminó (null: ninguno todavía); lastAnswer(). */
  private lastSteps = 0
  private lastToolUses = 0
  private lastReason: TurnEndReason | null = null
  /** La pregunta del último turno (send): lastAnswer() solo mira los mensajes que la siguen. */
  private lastQuestion: TurnQuestion | null = null

  /** Este agente escribe en el punto de control abierto del padre (JoinedSnapshotGuard) y nunca abre, cierra ni guarda
   * uno propio: con `joinSnapshots`, o siendo un hijo con los `snapshots` del padre (abrir uno propio reemplazaría el
   * abierto del padre). */
  private get joined(): boolean {
    return this.o.snapshots !== undefined && (this.o.joinSnapshots === true || this.o.child === true)
  }

  constructor(private o: AgentOptions) {
    this.think = o.config.think
    this.local = new LocalSession(this.host(), { engine: o.engine, system: o.system, feedPieceBytes: o.feedPieceBytes, prefixCache: o.prefixCache })
    this.active = this.local
    const self = this
    this.runner = new ToolRunner({
      cwd: o.cwd,
      config: o.config,
      tools: o.tools,
      policy: o.policy,
      ask: (r, s) => o.ask(r, s),
      emit: (e) => self.emit(e),
      safeEmit: (e) => self.safeEmit(e),
      id: (p) => self.id(p),
      // `interrupted` y `abort` cambian en cada operación (begin): se leen en cada llamada
      get interrupted() {
        return self.turn.interrupted
      },
      get signal() {
        return self.abort.signal
      },
      // el tope de la sesión activa (nube: el de la ventana libre del modelo de la siguiente petición, spec §9); el
      // local sigue con config.toolOutputMaxChars
      maxOutputChars: () => self.active.toolOutputChars?.() ?? o.config.toolOutputMaxChars,
      // la sesión activa cambia con /model: se lee en cada llamada (los parámetros de la nube solo valen ahí, tarea B3)
      get cloud() {
        return self.active.id === "cloud"
      },
      ...(o.confirmHeavy ? { confirmHeavy: o.confirmHeavy } : {}),
      ...(o.jobs ? { jobs: o.jobs } : {}),
      ...(o.sandbox ? { sandbox: o.sandbox } : {}),
      ...(o.subagent ? { subagent: o.subagent } : {}),
    })
    for (const g of o.guards ?? []) this.runner.guards.push(g)
    if (o.snapshots) {
      const sn = o.snapshots
      const Guard = this.joined ? JoinedSnapshotGuard : SnapshotGuard
      this.runner.guards.push(
        new Guard({
          recorder: sn.recorder,
          store: sn.store,
          tree: sn.tree,
          project: sn.project,
          cwd: o.cwd,
          // "¿seguir sin respaldo?": la tarjeta pasa a "pide permiso" mientras el diálogo está abierto (nunca un diálogo
          // con la tarjeta "corriendo") y vuelve a "corriendo" (con su tiempo desde ahí) si el usuario acepta
          confirm: async (c, text, what) => {
            self.emit({ type: "status", status: "asking" })
            self.emit({ type: "tool-status", id: c.id, status: "asking" })
            const a = await self.askOrEsc({
              id: c.id,
              tool: c.name,
              icon: c.tool.icon,
              summary: `no backup (${what})`,
              preview: { kind: "path", path: String(c.args.path ?? sn.project) },
              note: text,
              rule: "no-backup",
            })
            if (a === "once" || a === "session") {
              self.emit({ type: "status", status: "tool" })
              self.emit({ type: "tool-status", id: c.id, status: "running" })
            }
            return a
          },
          escapes: () => self.escapes,
        }),
      )
    }
    // llamadas repetidas: al principio de la lista (una llamada omitida no pasa por el permiso ni se respalda)
    /** "Siempre en esta sesión" en el diálogo de llamadas repetidas: ya no se pregunta (las omisiones siguen). */
    let repeatsAllowed = false
    this.runner.guards.unshift(
      new LoopDetector({
        warnAt: o.config.loopDetect.warnAt,
        askAt: o.config.loopDetect.askAt,
        // la tarjeta pasa a "pide permiso" mientras el diálogo está abierto; Esc (null) o un diálogo sin respuesta
        // detienen el turno
        ask: async (c, n) => {
          if (repeatsAllowed) return "continue"
          self.emit({ type: "status", status: "asking" })
          self.emit({ type: "tool-status", id: c.id, status: "asking" })
          const a = await self.askOrEsc({
            id: c.id,
            tool: c.name,
            icon: c.tool.icon,
            summary: `repeated ${n} times`,
            preview: { kind: "command", command: `${c.name} ${JSON.stringify(c.args)}`, cwd: o.cwd },
            note: `The model called ${c.name} with the same arguments ${n} times in a row. Continue (y) or stop the turn (n)?`,
            rule: REPEATED_CALL_RULE,
          })
          if (a === "session") repeatsAllowed = true
          return a === "once" || a === "session" ? "continue" : "stop"
        },
        // un Esc ya interrumpió el turno: no se cuenta otro (el respaldo de un bash lo cortaría el segundo)
        stop: () => {
          if (!self.turn.interrupted) self.interrupt()
        },
      }),
    )
    // modo plan: justo después de la de llamadas repetidas (antes del permiso, de la de archivos sensibles y de los
    // respaldos): lo que el modo no permite se niega sin diálogo
    this.runner.guards.splice(1, 0, new PlanModeGuard({ mode: () => self.turnMode, cwd: o.cwd, project: o.project ?? o.cwd }))
    // hooks: al final (después del modo plan, de los archivos sensibles y de los respaldos): una llamada negada nunca llega
    // a afterRun, así que un hook no deshace una negación; su texto va después del de las demás guardias
    if (o.hooks) {
      const hooks = o.hooks
      this.hooks = new HooksGuard({
        hooks: () => hooks(),
        project: o.project ?? o.cwd,
        cwd: o.cwd,
        sessionId: () => o.sessionId?.() ?? "",
        emit: (e) => self.emit(e),
        notice: (text, level) => self.notice(level, text),
        signal: () => self.abort.signal,
        providers: o.config.providers ?? {},
      })
      this.runner.guards.push(this.hooks)
    }
  }

  /** Pregunta al usuario; null si llega un Esc antes de la respuesta; "cancelled" si el diálogo falla (sin respuesta). */
  private askOrEsc(req: PermissionRequest): Promise<PermissionReply | null> {
    const signal = this.abort.signal
    if (signal.aborted) return Promise.resolve(null)
    return new Promise((resolve) => {
      const onAbort = () => resolve(null)
      signal.addEventListener("abort", onAbort, { once: true })
      const done = (a: PermissionReply | null) => {
        signal.removeEventListener("abort", onAbort)
        resolve(a)
      }
      Promise.resolve()
        .then(() => this.o.ask(req, signal))
        .then(done, () => done("cancelled"))
    })
  }

  /** El anfitrión que ven las sesiones (lee el estado del agente en cada acceso). */
  private host(): AgentHost {
    const self = this
    return {
      conv: this.conv,
      get config() {
        return self.o.config
      },
      get tools() {
        return self.o.tools
      },
      turn: this.turn,
      get think() {
        return self.think
      },
      get env() {
        return self.env
      },
      withEnvIfFirst: (t) => self.withEnvIfFirst(t),
      emit: (e) => self.emit(e),
      safeEmit: (e) => self.safeEmit(e),
      id: (p) => self.id(p),
      answerLost: (r, why) => self.answerLost(r, why),
      skillsNote: () => self.o.skillsNote?.() ?? "",
    }
  }

  /** La sesión activa. */
  get session(): ProviderSession {
    return this.active
  }
  /** Crea una sesión con el anfitrión de este agente y la activa (entre operaciones). */
  useSession(make: (h: AgentHost) => ProviderSession): ProviderSession {
    if (this.busy) throw new Error("the agent is busy")
    this.active = make(this.host())
    return this.active
  }
  /** Activa una sesión ya creada (la local o una de la nube) entre operaciones. */
  setSession(s: ProviderSession): void {
    if (this.busy) throw new Error("the agent is busy")
    this.active = s
  }

  private cloudMade: CloudLike | null = null
  /** La sesión de la nube del ruteo (AgentOptions.cloud), creada la primera vez; null sin ruteo. No la activa. */
  cloudSession(): CloudLike | null {
    if (!this.o.cloud) return null
    this.cloudMade ??= this.o.cloud(this.host())
    return this.cloudMade
  }

  /**
   * Con ruteo: elige la sesión de esta tarea y la clasifica (spec §8.2, §8.5). Nivel local, pin "local" o ningún
   * proveedor de la nube con llave: el motor local (la privacidad decide antes que el ruteo). Si no, la nube: con pin, heavy; sin pin, fast o heavy según el
   * mensaje (largo, @adjuntos, skill —`/nombre`, Task 38: siempre heavy— y la petición fast estimada: sistema, herramientas
   * cortas, historial, mensaje y el max_tokens de fast, con el Estimator de la Task 30). Sin ruteo no hace nada.
   */
  private routeTask(text: string, mentions: boolean, skill = false, pin?: string): void {
    const router = this.o.router
    const cloud = this.cloudSession()
    if (!router || !cloud) return
    const level = this.o.level?.() ?? "local"
    // sin ningún proveedor de la nube con llave no se pasa por el ruteo (ni un aviso de fallback en cada mensaje)
    if (level === "local" || router.pin === "local" || !router.hasCloud() || pin === "local") {
      this.active = this.local
      router.startTask("heavy")
      return
    }
    if (pin !== undefined) {
      // el modelo de un comando propio (Task 39): pin solo en este turno; al terminar vuelve el de antes (releaseModePin)
      this.active = cloud
      this.modePinPrev = router.pin
      router.pin = pin
      this.modePin = pin
      router.startTask("heavy")
      return
    }
    // el modelo del modo (config modes, spec §14.2): solo sin pin de /model (el pin del usuario manda)
    const m = router.pin === null ? (this.o.modeRoute?.(this.turnMode) ?? null) : null
    if (m && "ref" in m && m.ref === "local") {
      this.active = this.local
      router.startTask("heavy")
      return
    }
    this.active = cloud
    if (m && "ref" in m) {
      // ese modelo como pin solo en este turno (send() lo quita al terminar)
      router.pin = m.ref
      this.modePin = m.ref
      router.startTask("heavy")
      return
    }
    if (m) {
      router.startTask(m.class)
      return
    }
    if (router.pin !== null || skill) {
      router.startTask("heavy")
      return
    }
    const estimate = cloud.requestEstimate ? cloud.requestEstimate(text, "fast") : (cloud.estimate?.() ?? 0) + Math.ceil(text.length / 3.2)
    router.startTask(classify({ text, mentions, skill, estimate }))
  }

  get messages(): Msg[] {
    return this.conv.messages
  }
  set messages(v: Msg[]) {
    this.conv.messages = v
  }
  /** Posición de la caché donde empieza cada mensaje (undefined: va dentro del pedazo de otro). */
  get kvStart(): (number | undefined)[] {
    return this.local.kvStart
  }
  /** Tokens de razonamiento de cada mensaje de asistente en la caché (para decidir si conviene quitarlos). */
  get thinkTokens(): number[] {
    return this.local.thinkTokens
  }
  /** El motor de la sesión local; EngineNotLoaded si todavía no se carga (motor perezoso). */
  get engine(): EngineClient {
    if (!this.local.engine) throw new EngineNotLoaded()
    return this.local.engine
  }
  get ctx(): number {
    return this.local.ctx
  }
  get pos(): number {
    return this.local.pos
  }
  /** false: la caché del motor está a medias (tras un Esc); el siguiente send()/compact() la reconstruye. */
  get cacheValid(): boolean {
    return this.local.cacheValid
  }

  /** Cambia de motor (tras reiniciarlo) conservando la conversación. Llamar luego a restore(messages); si
   * no, el siguiente send() la vuelve a cargar solo. */
  setEngine(engine: EngineClient): void {
    if (this.busy) throw new Error("the agent is busy")
    this.local.setEngine(engine)
  }

  /**
   * El motor perezoso recién cargado (Controller.ensureEngine). Si la sesión local no tenía motor, también a media
   * operación: la carga la pidió la propia operación (needLocal) antes de tocar la sesión local, así que nada la está
   * usando; la conversación queda por leer desde el principio (con la caché de prefijo, LOAD del preámbulo y luego lo
   * demás). Con un motor anterior (caído), como setEngine.
   */
  attachEngine(engine: EngineClient): void {
    if (this.local.engine !== null) this.setEngine(engine)
    else this.local.setEngine(engine)
  }

  /**
   * Motor perezoso: la sesión local se va a usar y todavía no hay motor; se carga (loadEngine) antes. Esc deja de esperar
   * (Interrupted) pero la carga sigue: el motor queda listo para después. Sin loadEngine la sesión local lanza
   * EngineNotLoaded al usarse.
   */
  private async needLocal(): Promise<void> {
    const load = this.o.loadEngine
    if (this.local.engine !== null || !load) return
    this.checkInterrupt()
    const signal = this.abort.signal
    await new Promise<void>((resolve, reject) => {
      const onAbort = () => reject(new Interrupted())
      signal.addEventListener("abort", onAbort, { once: true })
      load().then(
        () => {
          signal.removeEventListener("abort", onAbort)
          resolve()
        },
        (e: unknown) => {
          signal.removeEventListener("abort", onAbort)
          reject(e)
        },
      )
    })
    this.checkInterrupt()
  }

  // Lo que las pruebas de antes del corte leen del agente (privado: no es API).
  private get wire(): ReadonlySet<string> {
    return this.local.wire
  }
  private get specialIds(): Set<number> {
    return this.local.specialIds
  }
  private get eos(): number[] {
    return this.local.eos
  }
  private genReserve(): number {
    return this.local.genReserve()
  }
  private resultsLimit(): number {
    return this.local.resultsLimit()
  }

  private emit(e: AgentEvent) {
    this.observe(e)
    this.o.emit(e)
  }
  /** Para limpiar tras un error: un callback roto de la UI no debe tapar el error original. */
  private safeEmit(e: AgentEvent) {
    this.observe(e)
    try {
      this.o.emit(e)
    } catch {
      // ignorado a propósito
    }
  }
  /** Lo que el agente aprende de sus propios eventos: una compactación reescribió la conversación, así que ningún punto
   * de control (tampoco el del turno en curso) puede ya quitar su turno de ella; /undo solo restaura los archivos. */
  private observe(e: AgentEvent) {
    if (e.type !== "compacted") return
    for (const c of this.checkpoints) c.msgIndex = -1
    // /redo ya no puede devolver a la conversación lo que /undo quitó (sus archivos, sí)
    for (const r of this.redoStack) {
      r.cp.msgIndex = -1
      r.removed = []
    }
    // un subagente unido: el punto abierto es del turno del padre (su índice es de la conversación del padre)
    if (!this.joined) this.o.snapshots?.recorder.invalidateIndex()
  }

  /** Tras volver a cargar o reemplazar la conversación: el punto cuyo índice ya no cae en un mensaje del usuario (o
   * cuando la cantidad de mensajes cambió y los índices se corrieron) queda en -1. */
  private checkIndexes(expectedLength?: number) {
    const same = expectedLength === undefined || this.messages.length === expectedLength
    for (const c of this.checkpoints) if (c.msgIndex >= 0 && (!same || this.messages[c.msgIndex]?.role !== "user")) c.msgIndex = -1
    // /redo: los mensajes quitados solo vuelven a una conversación que sigue igual
    if (!same)
      for (const r of this.redoStack) {
        r.cp.msgIndex = -1
        r.removed = []
      }
  }

  /** Cierra el punto de control del turno (también tras un error o un Esc): los archivos que sí cambiaron se registran. */
  private closeCheckpoint(t: TurnQuestion) {
    this.runner.turnEnd()
    const rec = this.o.snapshots?.recorder
    // un subagente unido nunca cierra el punto de control: lo cierra el padre al terminar su turno
    if (!rec || this.joined) return
    let cp: Checkpoint | null = null
    try {
      cp = rec.end()
    } catch (e) {
      this.safeEmit({ type: "notice", level: "warn", text: `Could not record the /undo checkpoint of this turn: ${errMsg(e)}` })
    }
    if (!cp) return
    // la pregunta ya no está en su lugar (se quitó o la conversación cambió): solo se pueden restaurar los archivos
    if (cp.msgIndex >= 0 && (t.msg === undefined || this.messages[cp.msgIndex] !== t.msg)) cp.msgIndex = -1
    this.checkpoints.push(cp)
    // el índice del almacén (para la limpieza); si falla, la limpieza igual ve el punto en la sesión
    try {
      appendIndex(this.o.snapshots!.store.root, cp)
    } catch {
      // ignorado a propósito
    }
    // el tope de la sesión: se descartan los más viejos (igual que al guardarla y al leerla)
    if (this.checkpoints.length > CHECKPOINT_LIMITS.checkpoints) this.checkpoints = newestCheckpoints(this.checkpoints)
  }

  /** Un paso con herramientas terminó, con sus resultados en la conversación (AgentOptions.onStep). */
  private stepDone() {
    try {
      this.o.onStep?.()
    } catch {
      // el turno importa más que quien lo observa (el controlador avisa sus propias fallas)
    }
  }

  /**
   * El punto de control del turno en curso tal como quedaría si el turno terminara ahora (CheckpointRecorder.peek), con
   * el índice de su pregunta validado como al cerrarlo: lo guarda la sesión a media vuelta para que /undo lo tenga si el
   * proceso muere. Nunca se presenta como completo: lleva `partial` y la nota "el turno seguía cuando se guardó (hora)"
   * en `uncovered` (/undo lo dice; el guardado del final del turno lo reemplaza, así que solo se ve si el proceso murió).
   * null sin turno abierto, sin cambios todavía, en un subagente unido (el punto es del padre) o si no se pudo leer (con
   * `failed`, que recibe el error: el controlador lo cuenta en su aviso del guardado a media vuelta).
   */
  openCheckpoint(failed?: (e: unknown) => void): Checkpoint | null {
    const rec = this.o.snapshots?.recorder
    const t = this.turn.question
    if (!rec || this.joined || !this.busy || !t) return null
    let cp: Checkpoint | null
    try {
      cp = rec.peek({ unfinishedAt: new Date().toISOString() })
    } catch (e) {
      failed?.(e)
      return null
    }
    if (!cp) return null
    if (cp.msgIndex >= 0 && (t.msg === undefined || this.messages[cp.msgIndex] !== t.msg)) cp.msgIndex = -1
    return cp
  }

  /** El pin que debe guardarse en lugar de `pin` (el de Router.pin ahora): el de un comando o del modo vale solo en su
   * turno, así que a media vuelta se guarda el que vuelve al terminarlo. */
  lastingPin(pin: string | null): string | null {
    return this.modePin !== null && pin === this.modePin ? this.modePinPrev : pin
  }

  private status(s: AgentStatus) {
    this.emit({ type: "status", status: s })
  }
  private notice(level: "info" | "warn" | "error", text: string) {
    this.emit({ type: "notice", level, text })
  }
  private id(prefix: string) {
    return `${prefix}${++this.seq}`
  }
  private get env(): string {
    const e = this.o.envNote
    return noNul(typeof e === "function" ? e() : (e ?? ""))
  }
  /** El contenido de una pregunta: con la nota de entorno si la conversación todavía no tiene mensajes del usuario. */
  private withEnvIfFirst(text: string): string {
    return this.messages.some((m) => m.role === "user") ? text : joinEnvNote(this.env, text)
  }

  /** Empieza una operación ocupada (send, compact, restore, init, clear): Esc la interrumpe. */
  private begin() {
    if (this.busy) throw new Error("the agent is busy")
    this.busy = true
    this.turn.interrupted = false
    this.escapes = 0
    this.abort = new AbortController()
    this.turn.pendingResults = undefined
    this.turn.compactReplaced = false
    // las allowed-tools de una skill valen solo en su turno: ninguna operación empieza con las de otro (un subagente
    // corre dentro del turno del padre: las suyas siguen)
    if (!this.o.child) this.o.policy.clearTurnRules()
    this.cloudRequested = false
  }

  /** Cierre común de una operación ocupada. */
  private finish() {
    this.busy = false
    this.active.settle()
    this.safeEmit({ type: "status", status: "idle" })
  }

  private checkInterrupt() {
    if (this.turn.interrupted) throw new Interrupted()
  }

  /** La señal de la operación en curso (se aborta con Esc; cambia en cada operación): las guardias del controlador
   * (link-check, Task 43) la leen en cada llamada. */
  get signal(): AbortSignal {
    return this.abort.signal
  }

  interrupt(): void {
    if (!this.busy) return
    this.escapes++
    this.turn.interrupted = true
    this.abort.abort()
    this.active.interrupt()
  }

  async init(): Promise<void> {
    this.begin()
    try {
      await this.active.init()
    } catch (e) {
      if (!isInterrupt(e)) throw e
    } finally {
      this.finish()
    }
  }

  // ---------- un turno ----------

  /**
   * Un turno: la pregunta y el ciclo de herramientas. Nunca lanza por errores del motor o de herramientas
   * (los avisa con `notice` + `turn-end`); solo si ya estaba ocupado. Si la pregunta no quedó contestada en
   * la conversación, emite `user-returned` con el texto (la UI lo regresa a la entrada).
   */
  async send(text: string, opts: SendOptions = {}): Promise<TurnEndReason> {
    this.begin()
    // un mensaje nuevo: lo que deshizo /undo ya no se puede rehacer
    this.redoStack = []
    const t: TurnQuestion = { text, added: false }
    this.turn.question = t
    // el modo de este turno: cambiarlo mientras corre vale desde el siguiente mensaje
    this.turnMode = opts.mode ?? this.mode
    // un turno nuevo puede seguir una vez por un hook Stop
    this.stopActive = false
    this.lastSteps = 0
    this.lastToolUses = 0
    this.lastReason = null
    this.lastQuestion = t
    try {
      let reason: TurnEndReason
      try {
        this.routeTask(text, opts.mentions ?? (/(^|\s)@[\w./~-]/.test(text) || (opts.parts?.length ?? 0) > 0), opts.expand !== undefined, opts.pin)
        // `/skill` y `/comando`: sus `!` corren al armar el texto y ya son parte del turno (el respaldo de /undo los cubre);
        // el índice de su mensaje se conoce al agregarlo (runTurn). Si el texto no se manda, /undo solo restaura archivos
        if (opts.expand) {
          this.runner.turnStart(text, -1)
          t.started = true
        }
        const sent = opts.expand ? await this.expandTurn(opts.expand) : text
        reason = sent === null ? "error" : await this.runTurn(noNul(sent), t, noNul(text), opts.parts)
      } catch (e) {
        reason = await this.turnFailed(e)
      }
      try {
        // una nota de corte o de un hook Stop que se quedó sin respuesta (Esc o error en el paso siguiente) no se queda en
        // la conversación
        if (isCutNote(this.messages.at(-1)) || isHookNote(this.messages.at(-1))) await this.active.dropLast()
        await this.settleQuestion(t)
      } catch {
        // el resultado del turno es lo que importa
      }
      // el mensaje quedó en la conversación: su modo es el del último (uno devuelto a la entrada no cuenta)
      if (t.added) this.lastMode = this.turnMode
      this.lastReason = reason
      this.safeEmit({ type: "turn-end", reason })
      return reason
    } finally {
      // fin del turno por cualquier camino (terminado, error, Esc, caída del motor): las allowed-tools de sus skills se van
      // (las de un subagente son las del turno del padre: se van cuando termina el del padre)
      if (!this.o.child) this.o.policy.clearTurnRules()
      this.cloudRequested = false
      this.releaseModePin()
      this.closeCheckpoint(t)
      this.turn.question = undefined
      this.finish()
    }
  }

  /**
   * La respuesta final de un subagente (spec SP6 §4.2): el texto del último mensaje del asistente con texto DEL ÚLTIMO
   * TURNO ("" si ninguno: nunca el de un turno anterior), los pasos con herramientas y las llamadas a herramientas (`toolUses`) del último turno y cómo terminó (null
   * si todavía no hubo ninguno).
   */
  lastAnswer(): { text: string; steps: number; toolUses: number; reason: TurnEndReason | null } {
    const empty = { text: "", steps: this.lastSteps, toolUses: this.lastToolUses, reason: this.lastReason }
    const q = this.lastQuestion
    // la pregunta del turno no quedó en la conversación (se devolvió a la entrada): ese turno no contestó nada
    if (q && !q.added) return empty
    // desde la pregunta del turno; si ya no está (una compactación la reescribió), desde el último mensaje del usuario
    // que no es la nota de un hook (las notas de los hooks siguen el mismo turno)
    let from = q?.msg !== undefined ? this.messages.lastIndexOf(q.msg) : -1
    if (from < 0 && q) from = this.messages.findLastIndex((m) => m.role === "user" && !isHookNote(m))
    for (let i = this.messages.length - 1; i > from; i--) {
      const m = this.messages[i]!
      if (m.role === "assistant" && m.content.trim() !== "") return { ...empty, text: m.content.trim() }
    }
    return empty
  }

  /** Quita el pin que puso el modelo del modo para el turno (si nadie lo cambió mientras). */
  private releaseModePin(): void {
    const router = this.o.router
    if (this.modePin !== null && router && router.pin === this.modePin) router.pin = this.modePinPrev
    this.modePin = null
    this.modePinPrev = null
  }

  /**
   * El cuerpo del mensaje según el modo del turno (spec §14.2): en plan, la nota <mode> delante (la sesión le antepone
   * luego la nota de entorno si es el primero); el primer mensaje en build después de mensajes en plan empieza con una
   * línea que cita el plan más reciente escrito desde que se entró a plan (si hay uno). Con una sesión retomada que
   * terminó en plan hay dos ventanas: la de esta corrida (desde su primer mensaje en plan, abierta) y la guardada (cerrada
   * en su último guardado); se cita el más nuevo de la de esta corrida y, si no hay, el de la guardada. Así lo que otra
   * sesión escribió entre el último guardado y ahora nunca se cita.
   */
  private bodyFor(text: string): string {
    if (this.turnMode === "plan") {
      if (this.lastMode !== "plan") {
        // una racha nueva: la ventana guardada ya no es de esta racha
        this.planRun = Date.now()
        this.planSaved = null
      } else this.planRun ??= Date.now()
      return withModeNote(true, text)
    }
    if (this.lastMode === "plan") {
      const cwd = this.o.cwd
      const project = this.o.project ?? cwd
      const saved = this.planSaved
      const plan = (this.planRun !== null ? latestPlanFrom(cwd, project, this.planRun) : null) ?? (saved ? latestPlanFrom(cwd, project, saved.since, saved.until) : null)
      // con la cita delante no hay nada que confundir con una nota de modo: el texto va tal cual
      if (plan) return `The plan is in ${plan}.\n${text}`
    }
    return withModeNote(false, text)
  }

  /**
   * `/nombre args`: el mensaje se arma dentro del turno (SendOptions.expand). Si una skill pesada pidió la nube, el turno
   * empieza ahí (el cuerpo grande nunca se lee en el motor local). null: no se pudo (con el aviso); Esc lanza Interrupted.
   */
  private async expandTurn(expand: NonNullable<SendOptions["expand"]>): Promise<string | null> {
    const r = await expand(this.runner.toolCtx())
    this.checkInterrupt()
    if (!r.ok) {
      // un `!` anterior ya cambió archivos: quedan en el punto de control de este turno (sin mensaje en la conversación)
      const undo = this.o.snapshots?.recorder.hasBackedUpChanges ? "\nFiles changed by earlier ! lines can be restored with /undo." : ""
      this.notice("error", r.error + undo)
      return null
    }
    if (this.cloudRequested && this.active === this.local) {
      this.cloudRequested = false
      this.delegateToCloud()
    }
    return r.text
  }

  /** `text`: lo que recibe el modelo; `shown`: lo que muestra la transcripción (lo que escribió el usuario); `parts`: sus
   * imágenes (@imagen.png). */
  private async runTurn(text: string, t: TurnQuestion, shown = text, parts?: ContentPart[]): Promise<TurnEndReason> {
    let s = this.active
    if (s === this.local) await this.needLocal()
    let body = noNul(this.bodyFor(text))
    const imgs = parts?.length ? parts : undefined
    // un modelo que no ve: el marcador de cada imagen y la revisión de la sub-llamada (o la nota) en el texto, antes de
    // medirlo (la sesión local cuenta sus tokens en admitUser)
    if (imgs && !(s.seesImages?.() ?? false)) {
      body = withImageMarkers(body, imgs)
      if (this.o.vision) {
        const [d] = await describeImages({ results: [{ content: body, status: "ok", ran: false, parts: imgs }], run: this.o.vision, level: this.o.level?.() ?? "local", focusOf: () => "", prompt: () => USER_IMAGE_PROMPT })
        body = noNul(d!.content)
      }
      this.checkInterrupt()
    }
    const content = await s.admitUser(body)
    if (content === null) return "error"
    const msg: Msg = { role: "user", content, ...(imgs ? { parts: imgs } : {}) }
    t.uid = this.id("u")
    t.msg = msg
    this.emit({ type: "user", id: t.uid, text: shown, ...(imgs ? { images: imgs.filter((p) => p.type === "image").length } : {}) })
    await s.appendUser(msg)
    t.added = true
    if (t.started) this.runner.turnIndex(this.messages.lastIndexOf(msg))
    else this.runner.turnStart(t.text, this.messages.lastIndexOf(msg))
    let toolSteps = 0
    let cuts = 0
    const maxSteps = this.o.maxSteps ?? this.o.config.maxToolSteps
    for (let step = 0; step < maxSteps; step++) {
      this.checkInterrupt()
      // una skill pesada pidió pasar la tarea a la nube (Agent.requestCloud): el siguiente paso lo atiende la nube
      if (this.cloudRequested) {
        this.cloudRequested = false
        if (s === this.local) s = this.delegateToCloud() ?? s
      }
      const g = await s.generateStep()
      if (g.kind === "delegate") {
        // el ruteo cayó al motor local (cargado): este paso y los siguientes del turno los atiende la sesión local
        if (s === this.local) return "error"
        if (!(await this.delegateToLocal(t, g.why))) return "error"
        s = this.local
        step--
        continue
      }
      if (g.kind === "error") return "error"
      if (g.interrupted || this.turn.interrupted) {
        // llamadas ya escritas pero no ejecutadas: se contestan como omitidas (caché y mensajes iguales)
        await this.closeUnansweredCalls(SKIPPED_NOTE, true)
        return "interrupted"
      }
      // nube: cortada en el límite de salida sin ninguna llamada que correr (p. ej. un write_file enorme que el proveedor
      // no llegó a mandar): el turno sigue, hasta MAX_AUTO_CONTINUES veces
      const cut = g.cutAt !== undefined && g.atLimit && !g.calls.some((c) => c.ok)
      if (g.calls.length === 0) {
        if (cut && (await this.continueAfterCut(s, g.cutAt!, ++cuts, true))) continue
        if (g.atLimit) this.notice("warn", `The answer stopped at the limit of ${g.cutAt ?? this.o.config.maxTokensPerTurn} tokens.`)
        // hooks Stop: un bloqueo con motivo sigue el turno UNA vez (los cortes de la nube tienen su propio tope)
        if (this.hooks && (await this.continueAfterStop(s))) continue
        // las pasadas de Stop de las guardias (la profunda de impeccable, Task 46): solo una nota en la UI, al final real
        // del turno (después de la única continuación por un hook Stop); nunca siguen el turno
        await this.runner.stopPasses((text) => this.notice("info", text))
        s.afterAnswer()
        // Esc mientras corrían los hooks Stop: la respuesta ya está completa, pero el turno se cortó
        return this.turn.interrupted ? "interrupted" : "done"
      }
      let results = await this.runner.run(g.calls)
      this.lastSteps++
      this.lastToolUses += g.calls.length
      this.turn.pendingResults = results
      // imágenes nuevas y un modelo que no las ve: la sub-llamada de visión (Task 50) las describe antes de agregarlas;
      // resultados nuevos, nunca cambiados en su lugar (Task 22). Un Esc a media sub-llamada deja la nota y sigue: los
      // resultados se agregan y el turno termina como interrumpido
      if (this.o.vision && results.some((r) => r.parts?.length) && !(s.seesImages?.() ?? false)) {
        const calls = g.calls
        const ran = results
        // el foco es el argumento `focus` de la llamada screenshot que produjo cada resultado (misma posición: los
        // resultados van en el orden de las llamadas de la respuesta)
        const focusOf = (r: (typeof ran)[number]) => {
          const c = calls[ran.indexOf(r)]
          return c?.ok && typeof c.arguments.focus === "string" ? c.arguments.focus : ""
        }
        results = await describeImages({ results: ran, run: this.o.vision, level: this.o.level?.() ?? "local", focusOf })
        this.turn.pendingResults = results
      }
      await s.appendResults(results)
      this.stepDone()
      if (this.turn.interrupted) return "interrupted"
      // las llamadas cortadas ya recibieron su error (con el mismo consejo que la nota)
      if (cut && !(await this.continueAfterCut(s, g.cutAt!, ++cuts, false))) {
        this.notice("warn", `The answer stopped at the limit of ${g.cutAt} tokens.`)
        return "done"
      }
      // una tarea fast con varios pasos de herramientas ya no es una pregunta corta (spec §8.2)
      if (++toolSteps >= ESCALATE_AFTER_TOOL_STEPS && s !== this.local) this.o.router?.escalate(`${ESCALATE_AFTER_TOOL_STEPS} tool steps`)
    }
    this.notice("warn", `Stopped after ${maxSteps} tool steps.`)
    return "limit"
  }

  /**
   * Nube: la respuesta `n` del turno cortada en el límite de salida (`limit` tokens) sin llamadas que correr. Hasta
   * MAX_AUTO_CONTINUES veces se avisa y el turno sigue; con `note`, antes se agrega la nota que le pide al modelo seguir en
   * pasos más chicos (cutNote; sin llamadas no hay otro mensaje que se lo diga). false: ya no se sigue.
   */
  private async continueAfterCut(s: ProviderSession, limit: number, n: number, note: boolean): Promise<boolean> {
    if (n > MAX_AUTO_CONTINUES) return false
    // una respuesta cortada no era una tarea corta: la clase heavy da el presupuesto de salida completo del modelo
    if (this.o.router?.cls === "fast") this.o.router.escalate("the reply was cut at the output limit")
    this.notice("info", `Reply cut at ${limit} tokens; asking the model to continue in smaller steps.`)
    if (note) await s.appendUser(cutNote(limit))
    return true
  }

  /**
   * Los hooks Stop tras una respuesta sin llamadas (spec §11.1). Si uno bloquea con un motivo y el turno todavía no siguió
   * por un Stop, se agrega la nota "[hook <nombre>] <motivo>" (hookNote: entra con admitUser como cualquier pregunta, así
   * la caché local sigue igual a la plantilla) y el turno sigue: true. La segunda vez los hooks reciben
   * `stop_hook_active: true` y un bloqueo ya no sigue (un turno nunca se queda dando vueltas entre hooks). Nunca muta
   * mensajes: la nota es un objeto nuevo.
   */
  private async continueAfterStop(s: ProviderSession): Promise<boolean> {
    const st = await this.hooks!.runStop(this.stopActive)
    if (this.turn.interrupted || st.block === undefined || st.block === "" || this.stopActive) return false
    this.stopActive = true
    const name = st.name ?? "Stop"
    const note = hookNote(name, st.block)
    const content = await s.admitUser(note.content)
    if (content === null) return false
    const shown = st.block.length > STOP_REASON_SHOWN ? `${st.block.slice(0, STOP_REASON_SHOWN)}…` : st.block
    this.notice("info", `Hook ${name} asked to continue: ${shown.replace(/\s+/g, " ")}`)
    await s.appendUser(content === note.content ? note : { ...note, content })
    return true
  }

  /**
   * La sesión local toma el turno a la mitad (fallback del ruteo sin modelo de la nube): se pone al día leyendo solo lo
   * que escribió la nube (sincronía por identidad: TRUNC al prefijo común, nunca toda la conversación) y queda activa.
   * La pregunta del turno puede cambiar de objeto (la nota de entorno local en el primer mensaje): t.msg la sigue. false
   * si la conversación ya no cabía y se resumió: la pregunta vuelve a la entrada (está en el resumen, sin respuesta).
   */
  private async delegateToLocal(t: TurnQuestion, why?: string): Promise<boolean> {
    this.active = this.local
    this.emit({ type: "route", provider: LOCAL_ORIGIN.provider, model: LOCAL_ORIGIN.model, reason: "fallback: no cloud model available", class: this.o.router?.cls ?? "heavy" })
    // un solo aviso por el cambio: el fallo de la nube (si lo hubo) y quién sigue (con el motor perezoso, que primero se carga)
    const loading = this.local.engine === null && this.o.loadEngine ? " (loading it first)" : ""
    this.notice("info", `${why ? `${why}. ` : ""}No cloud model is available right now: the local engine continues this task${loading}.`)
    await this.needLocal()
    const qi = t.msg ? this.messages.indexOf(t.msg) : -1
    if (await this.local.prepare()) {
      this.notice("warn", "The conversation was too long for the local engine and was summarized; send the message again.")
      t.added = false
      return false
    }
    const now = qi >= 0 ? this.messages[qi] : undefined
    if (now !== undefined && now !== t.msg && now.role === "user") t.msg = now
    return true
  }

  /** Pedido de una skill pesada (Task 37): el siguiente paso del turno en curso lo atiende la nube, si el nivel lo permite. */
  private cloudRequested = false
  requestCloud(): void {
    if (this.busy) this.cloudRequested = true
  }

  /**
   * La nube toma el turno a la mitad (Agent.requestCloud, el "delegate" de la Task 29 al revés): solo si el nivel no es
   * local, hay ruteo con algún modelo de la nube y el pin no es "local". La sesión de la nube lee la conversación compartida
   * (no guarda estado propio); la local se pone al día sola la próxima vez que se use. null (con un aviso) si no se puede.
   */
  private delegateToCloud(): ProviderSession | null {
    const router = this.o.router
    const cloud = this.cloudSession()
    const level = this.o.level?.() ?? "local"
    if (level === "local" || !router || !cloud || !router.hasCloud() || router.pin === "local") {
      const why = level === "local" ? "the privacy level is local" : router?.pin === "local" ? "the model is pinned to local (/model auto)" : "no cloud model is available"
      this.notice("warn", `The task stays on the local engine: ${why}.`)
      return null
    }
    this.active = cloud
    router.startTask("heavy")
    this.notice("info", "A cloud model continues this task (the skill is large for the local engine).")
    return cloud
  }

  /** Un turno que lanzó: las llamadas sin respuesta se contestan (con su estado real si ya corrieron). */
  private async turnFailed(e: unknown): Promise<TurnEndReason> {
    const interrupted = isInterrupt(e)
    try {
      if (this.turn.pendingResults) await this.answerLost(this.turn.pendingResults, interrupted ? LOST_BY_ESC : errMsg(e))
      else
        await this.closeUnansweredCalls(
          interrupted ? SKIPPED_NOTE : `Error: this call did not run (${errMsg(e)}).`,
          true,
          interrupted ? "skipped" : "error",
        )
    } catch {
      // el error original es el que importa
    }
    this.turn.pendingResults = undefined
    if (interrupted) return "interrupted"
    this.safeEmit(
      e instanceof EngineCrashed
        ? { type: "notice", level: "error", text: `The engine stopped: ${e.message}`, engineStopped: true }
        : { type: "notice", level: "error", text: errMsg(e) },
    )
    return "error"
  }

  /** Si la pregunta quedó sin respuesta al final de la conversación se quita; si no está en la conversación,
   * vuelve a la entrada (`user-returned`). */
  private async settleQuestion(t: TurnQuestion) {
    if (t.added && t.msg !== undefined && this.messages.at(-1) === t.msg) {
      await this.active.dropLast()
      t.added = false
    }
    if (!t.added) this.safeEmit({ type: "user-returned", ...(t.uid !== undefined ? { id: t.uid } : {}), text: t.text })
  }

  /** Si el último mensaje es un asistente con llamadas sin respuesta, las contesta con `note` (por omisión
   * como omitidas; con `emitEvents` la UI recibe una tarjeta "omitida" por llamada). Solo para llamadas que
   * nunca pasaron por el ToolRunner (las que sí pasaron van por answerLost). */
  private async closeUnansweredCalls(note: string, emitEvents: boolean, status: ToolResultStatus = "skipped") {
    const last = this.messages.at(-1)
    if (last?.role !== "assistant" || !last.toolCalls?.length) return
    if (emitEvents)
      for (const c of last.toolCalls) {
        const id = this.id("t")
        const args = c.invalidRaw === undefined && typeof c.arguments === "object" ? c.arguments : {}
        this.safeEmit({ type: "tool-start", id, name: c.invalidRaw !== undefined ? "invalid" : c.name, icon: "!", summary: "", args })
        this.safeEmit({ type: "tool-end", id, ok: false, denied: false, ...(status === "skipped" ? { skipped: true } : {}), output: note, durationMs: 0 })
      }
    const notes = last.toolCalls.map(() => note)
    await this.active.appendToolNotes(
      notes.map((content): Msg => ({ role: "tool", content, status })),
      { evenIfInterrupted: true },
    )
  }

  /**
   * Los resultados de llamadas que ya pasaron por el ToolRunner no llegaron a la conversación (Esc, error o caída
   * al alimentarlos o al hacerles espacio): cada una se contesta con su estado real. Las que corrieron dicen
   * que corrieron y que su salida se perdió; las que no corrieron (negadas, omitidas, inválidas) llevan su
   * propio resultado, que es corto. Sin tarjetas nuevas: la UI ya recibió su tool-end.
   */
  async answerLost(results: CallResult[], reason: string): Promise<void> {
    this.turn.pendingResults = undefined // appendToolNotes agrega los mensajes aunque su FEED falle: nunca dos veces
    const notes = results.map((r) =>
      r.ran
        ? `Error: this call ran and ${r.status === "ok" ? "succeeded" : "failed"}, but its output was lost (${reason}). Do not assume it did nothing.`
        : r.content.length > 1000
          ? cutTo(r.content, 1000)
          : r.content,
    )
    await this.active.appendToolNotes(
      notes.map((content, i): Msg => ({ role: "tool", content, status: results[i]!.status })),
      { evenIfInterrupted: true },
    )
  }

  // ---------- compactar ----------

  /** /compact: el modelo resume, RESET y se alimenta sistema + resumen (spec §4.6). Con `pending`
   * (resultados de herramientas que ya no caben) el resumen los incluye y el ciclo sigue.
   * Si la caché estaba a medias, primero se reconstruye (y si eso ya resumió, no se resume otra vez).
   * Lanza si el agente está ocupado o si falla; la conversación nunca se pierde (si la caché ya se había
   * vaciado queda por reconstruir). Esc la cancela sin lanzar. Sin nada que compactar no hace nada. */
  async compact(pending?: string[], opts: { fromTranscript?: boolean } = {}): Promise<void> {
    this.begin()
    try {
      if (this.active === this.local) await this.needLocal()
      if (await this.active.prepare()) return
      if (this.messages.length <= 1 && !pending?.length) {
        this.notice("info", "Nothing to compact yet.")
        return
      }
      await this.active.compact(pending?.map(noNul), opts)
    } catch (e) {
      if (isInterrupt(e)) {
        // si el resumen ya reemplazó la conversación, la compactación sí ocurrió (falta re-leerla: otro aviso)
        if (!this.turn.compactReplaced) this.safeEmit({ type: "notice", level: "warn", text: "Compaction interrupted." })
        return
      }
      throw e
    } finally {
      this.finish()
    }
  }

  /**
   * Pone al día la sesión activa sin mandar nada (tras /model local: la sesión local relee solo lo que cambió otra
   * sesión, o lo resume si ya no cabe). true si resumió. Esc la detiene sin lanzar: lo que falte se lee antes del
   * siguiente mensaje.
   */
  async catchUp(): Promise<boolean> {
    this.begin()
    try {
      if (this.active === this.local) await this.needLocal()
      return await this.active.prepare()
    } catch (e) {
      if (isInterrupt(e)) return false
      throw e
    } finally {
      this.finish()
    }
  }

  // ---------- /undo y /redo ----------

  /** La pregunta de /undo con Esc: el Esc cierra el diálogo abierto (cuenta como "no") y ya no se pregunta más. */
  private undoConfirm(confirm: UndoConfirm): ConfirmOverwrite {
    return (path, why) => {
      const signal = this.abort.signal
      if (signal.aborted) return Promise.resolve(false)
      return new Promise<boolean>((resolve) => {
        const onAbort = () => resolve(false)
        signal.addEventListener("abort", onAbort, { once: true })
        const done = (a: boolean) => {
          signal.removeEventListener("abort", onAbort)
          resolve(a)
        }
        Promise.resolve()
          .then(() => confirm(path, why, signal))
          .then(
            (a) => done(a === true && !signal.aborted),
            () => done(false),
          )
      })
    }
  }

  /**
   * /undo: restaura los archivos del último turno con cambios (applyCheckpoint: solo esos archivos, preguntando por los
   * que cambiaron después) y, si se puede, quita ese turno de la conversación (y los que vinieron después) y devuelve su
   * pregunta a la entrada (evento user-returned). Tras una compactación (msgIndex -1) solo restaura los archivos. null
   * si no hay nada que deshacer.
   */
  async undo(confirm: UndoConfirm): Promise<UndoReport | null> {
    const sn = this.o.snapshots
    const cp = this.checkpoints.at(-1)
    if (!sn || !cp) return null
    this.begin()
    try {
      const rep = await applyCheckpoint(sn.store, cp, "undo", this.undoConfirm(confirm))
      this.checkpoints.pop()
      const entry: RedoEntry = { cp, removed: [], applied: rep.applied }
      this.redoStack.push(entry)
      const i = cp.msgIndex
      if (i >= 1 && i < this.messages.length && this.messages[i]!.role === "user") {
        const removed = this.messages.slice(i)
        try {
          await this.active.truncateTo(i)
        } catch (e) {
          this.safeEmit({ type: "notice", level: "warn", text: `Could not remove the turn from the conversation: ${errMsg(e)}` })
        }
        if (this.messages.length === i) {
          entry.removed = removed
          rep.rewound = true
          rep.turns = removed.filter((m) => m.role === "user" && !isHookNote(m)).length
          this.safeEmit({ type: "user-returned", text: cp.question })
        }
      }
      if (!rep.rewound) cp.msgIndex = -1
      return rep
    } finally {
      this.finish()
    }
  }

  /**
   * /redo: vuelve a dejar como los dejó el turno SOLO los archivos que restauró el último /undo (con las mismas
   * comprobaciones) y devuelve sus mensajes a la conversación si sigue como la dejó /undo (local: se releen antes del
   * siguiente mensaje). null si no hay nada que rehacer.
   */
  async redo(confirm: UndoConfirm): Promise<UndoReport | null> {
    const sn = this.o.snapshots
    const e = this.redoStack.at(-1)
    if (!sn || !e) return null
    this.begin()
    try {
      this.redoStack.pop()
      const rep = await applyCheckpoint(sn.store, { ...e.cp, files: e.applied }, "redo", this.undoConfirm(confirm))
      const i = e.cp.msgIndex
      if (e.removed.length > 0 && i >= 1 && this.messages.length === i) {
        try {
          await this.active.appendRestored(e.removed)
        } catch (err) {
          this.safeEmit({ type: "notice", level: "warn", text: `Could not put the turn back in the conversation: ${errMsg(err)}` })
        }
        if (this.messages[i] === e.removed[0]) {
          rep.rewound = true
          rep.turns = e.removed.filter((m) => m.role === "user" && !isHookNote(m)).length
        }
      }
      if (!rep.rewound) e.cp.msgIndex = -1
      this.checkpoints.push(e.cp)
      if (this.checkpoints.length > CHECKPOINT_LIMITS.checkpoints) this.checkpoints = newestCheckpoints(this.checkpoints)
      return rep
    } finally {
      this.finish()
    }
  }

  /** Los objetos del almacén que usan los puntos de esta conversación y la pila de /redo (la limpieza no los borra). */
  liveShas(): string[] {
    const out = new Set<string>()
    for (const c of [...this.checkpoints, ...this.redoStack.map((r) => r.cp)]) for (const s of checkpointShas(c)) out.add(s)
    return [...out]
  }

  // ---------- limpiar y recargar ----------

  async clear(): Promise<void> {
    this.begin()
    // conversación nueva (aunque falle a medias): /redo ya no aplica, y no hay plan de la anterior que citar
    this.redoStack = []
    this.lastMode = "build"
    this.planRun = null
    this.planSaved = null
    // /skills reload: el prompt local nuevo vale desde esta conversación (Decisión 12)
    this.local.adoptNextSystem()
    try {
      if (this.active === this.local) await this.needLocal()
      await this.active.clear()
      // conversación nueva: los puntos de la anterior se quedan en su sesión (el controlador la guardó antes)
      this.checkpoints = []
    } catch (e) {
      this.checkIndexes()
      if (!isInterrupt(e)) throw e
    } finally {
      this.finish()
    }
  }

  /**
   * Vuelve a cargar una conversación (para /resume o tras reiniciar el motor con setEngine), en la forma
   * que tendrá con la siguiente pregunta (sin razonamiento en el historial). Si leerla costaría más de
   * min(90 % del contexto, maxRefeedTokens) tokens, se resume en su lugar (con un aviso). Con Esc no lanza:
   * los mensajes quedan cargados y la caché por reconstruir. Cada mensaje se limpia al cargarlo (sanitizeMsg:
   * sin 0x00, campos mal formados descartados). Las formas marcadas solo se conservan en los mensajes que son
   * los objetos que generó este agente (restore(agent.messages) tras setEngine); las de un archivo de sesión
   * se descartan (ver la frontera de confianza en sanitizeMsg). Con otra conversación, el modo de su último mensaje del
   * usuario decide si el siguiente en build cita el plan (`planSince`/`planUntil`: la ventana guardada, la vida de la
   * sesión retomada; la de esta corrida tiene prioridad, ver bodyFor).
   */
  async restore(msgs: Msg[], opts: { planSince?: number; planUntil?: number } = {}): Promise<void> {
    this.begin()
    // otra conversación (/resume): /redo ya no aplica. La misma vuelta a leer (tras reiniciar el motor) lo conserva
    const other = msgs !== this.conv.messages
    if (other) {
      this.redoStack = []
      // otra conversación: el prompt local de /skills reload vale desde aquí (Decisión 12)
      this.local.adoptNextSystem()
    }
    // cuántos mensajes llegan (antes de cargarlos: `msgs` puede ser el mismo arreglo que se reemplaza)
    const count = Array.isArray(msgs) ? msgs.length : 0
    try {
      this.status("reading")
      const own = new Set<unknown>(this.messages)
      const list: unknown[] = Array.isArray(msgs) ? msgs : []
      // las imágenes (Task 47) solo se conservan si son del almacén: una referencia a otra ruta se descarta
      const dir = this.o.imagesDir ?? imagesDir()
      const clean = list.map((m) => sanitizeMsg(m, { keepMarked: own.has(m), imagesDir: dir })).filter((m): m is Msg => m !== null)
      // el mensaje de sistema guardado se descarta: va el de este proceso (estático desde la nota de entorno),
      // así una sesión vieja también empieza con el preámbulo de siempre
      const body = clean[0]?.role === "system" ? clean.slice(1) : clean
      // el primer mensaje del usuario lleva siempre la nota de ESTE proceso (fecha de hoy): la guardada, si hay, se
      // reemplaza. Se relee desde 0 de todos modos y la nota queda fuera del preámbulo cacheado; con la misma nota
      // (reinicio tras una caída) el contenido no cambia
      const first = body.findIndex((m) => m.role === "user")
      if (this.env && first >= 0) body[first] = { ...body[first]!, content: joinEnvNote(this.env, stripEnvNote(body[first]!.content)) } as Msg
      if (other) {
        // el modo del último mensaje de ESA conversación (no el de la anterior). Si terminó en plan, `planSince`-`planUntil`
        // (la vida de la sesión retomada; sin ellos, cualquier fecha) es la ventana guardada, y la de esta corrida empieza
        // vacía: el primer mensaje en build cita el plan más nuevo de la de esta corrida (la abre el primer mensaje en plan)
        // y, si no hay, el de la guardada (ver bodyFor). Si terminó en build, no hay ninguna
        const last = body.findLastIndex((m) => m.role === "user" && !isHookNote(m))
        const text = last < 0 ? "" : last === first ? stripEnvNote(body[last]!.content) : body[last]!.content
        this.lastMode = text.startsWith(planNote()) ? "plan" : "build"
        this.planRun = null
        this.planSaved = this.lastMode === "plan" ? { since: opts.planSince ?? 0, until: opts.planUntil ?? Infinity } : null
      }
      if (this.active === this.local) await this.needLocal()
      await this.active.restore(body)
    } catch (e) {
      if (!isInterrupt(e)) throw e
    } finally {
      // un mensaje descartado al limpiarlos corre los índices: esos puntos solo restauran archivos
      this.checkIndexes(count)
      this.finish()
    }
  }
}
