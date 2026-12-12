// El controlador une motor, agente, sesiones, permisos y la TUI (sin React: se prueba solo).
//
// - Un solo turno o comando a la vez: los mensajes que llegan mientras el agente trabaja van a una cola
//   (Esc la vacía); los comandos que necesitan al agente quieto (/clear, /compact, /resume) avisan si no lo está.
// - Permisos: el agente pregunta con ask(req, signal); el diálogo se cierra al contestar o cuando la señal
//   se aborta (Esc), y una respuesta tardía se ignora.
// - El motor se lanza con el comando dado (asm-moe --serve o el motor falso); si se cae, se reinicia hasta 3
//   veces en 5 minutos y la conversación se vuelve a leer. Motor perezoso (spec §8.8, `engine.start`): al arrancar solo
//   con el nivel o el pin local, "eager" o sin modelos de la nube; si no, ensureEngine() lo carga cuando hace falta (con
//   su avance en la fila de estado), avisando antes si otro asm-moe --serve del usuario ya corre.
// - Salida idempotente: interrumpe, espera un poco a que el agente cierre el turno, guarda la sesión
//   (escritura atómica de SessionStore) y manda QUIT (el cliente mata el motor si no sale en 3 s).
//   Las señales de EXIT_SIGNALS hacen lo mismo; un error no atrapado guarda, mata el motor y sale con 1.
// - opencode (SP9 A2): si está disponible, task ofrece el tipo opencode; su servidor (uno por sesión, en la jaula de bash)
//   lo arranca el primer task opencode y exit()/fatal() lo apagan antes de borrar la carpeta /tmp de la jaula.
// - Sesiones: si para volver a leer la conversación (/resume, o tras una caída del motor) el agente tuvo que
//   resumirla, se sigue en una sesión nueva y el archivo original conserva la transcripción completa.
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { basename, dirname, join } from "node:path"
import { Agent, type PrefixStore } from "../agent/agent"
import type { AgentEvent, DialogAnswer, PermissionReply, PermissionRequest } from "../agent/events"
import { envNote, LOCAL_PREAMBLE_MAX_CHARS, localPreambleFits, systemPrompt } from "../agent/prompt"
import { renderSystem } from "../agent/template"
import { dataDir, THEME_NAMES, validRule, type ChimpConfig, type ThemeName } from "../config"
import {
  CheckpointRecorder,
  checkpointShas,
  HARD_LINK_WHY,
  pruneStore,
  readIndex,
  summarize,
  type Snapshots,
  type StoreIndexEntry,
} from "../control/checkpoints"
import { TreeSnapshotter } from "../control/snapshot-git"
import { SnapshotStore } from "../control/snapshots"
import { newestCheckpoints, type Checkpoint } from "../control/types"
import { LOCAL_ORIGIN, type ContentPart, type ImageRef, type Msg } from "../core/conversation"
import type { ToolGuard } from "../core/tool-runner"
import { routerVision } from "../core/vision"
import { EngineClient, type EngineCrashed } from "../engine/client"
import { findOtherEngines } from "../engine/others"
import { Browser } from "../browser/launch"
import { imagesDir, storeImage } from "../images"
import type { Catalog } from "../catalog/models-dev"
import { FormatGuard } from "../hooks/format-on-edit"
import { ImpeccableGuard, impeccableStatus, type ImpeccableStatus } from "../hooks/impeccable"
import { LinkCheckGuard } from "../hooks/link-check"
import { shownArgv, VerifyGuard, type SessionAnswers, type VerifyCmd } from "../hooks/verify"
import { notificationInput } from "../hooks/format"
import { hookEnv, runHook, specsFrom, type HookSpec } from "../hooks/runner"
import { hookCount, hookSources, sourceJson, TrustStore, type HookSource } from "../hooks/trust"
import { findMemoryFiles, fitMemory, initPrompt, loadMemory, memoryBlock, memoryTokens, type MemoryFile } from "../memory"
import type { Egress } from "../net/egress"
import { PermissionPolicy, trustedProgram } from "../permissions"
import { modelForMode, type Mode } from "../control/modes"
import { REPEATED_CALL_RULE } from "../control/loop-detect"
import { isPermissionMode, nextPermissionMode, PERMISSION_MODES, permissionModeLines, permissionModeNotice, type PermissionMode } from "../control/permission-modes"
import { isSensitivePath, SensitiveReadGuard } from "../control/sensitive"
import { commandDirs, commandsReport, discoverCommandsReport, expandCommand, type CustomCommand } from "../commands/custom"
import { consentProviders, harden, OPENCODE_CONSENT, PrivacyState, PROVIDER_TERMS, providersAllowed, readRepoLevel, resolvePrivacy, type ConsentStore, type PrivacyResolution } from "../privacy"
import { projectRoot, projectRootGuess } from "../project"
import { CloudSession } from "../providers/cloud"
import { parseModelRef, profilesFor, ProviderSet } from "../providers/registry"
import { levelAllows, type DataPolicy, type PrivacyLevel, type TaskClass } from "../providers/types"
import { Limiter } from "../router/limiter"
import { abortableSleep, Router, type RouteDeps } from "../router/router"
import { expandChain } from "../router/select"
import { RouterState, routerStatePath } from "../router/state"
import { groupItems, LOCAL_ITEM_MODEL, pickerItems, quotaLine, usageText, type KeyInfo, type PickerItem, type SessionUsage } from "../router/usage"
import { BashJail, jailedLauncher, OPENCODE_XDG_INSIDE, USER_HOOKS_OUTSIDE, type JailOptions } from "../sandbox/runtime"
import { childScrubNames, redactSecrets, type Secrets } from "../secrets"
import { newSessionId, titleOf, type SessionStore, type SubagentTranscript } from "../sessions"

/** La fecha de HOY en el calendario local (AAAA-MM-DD), no la UTC: de noche en México ya sería "mañana". */
export function localDate(d = new Date()): string {
  const p = (n: number) => String(n).padStart(2, "0")
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
}
import { discoverSkills, skillRoots, type Skill } from "../skills/discover"
import { translateAllowedTools } from "../skills/commands"
import { CLOUD_LISTING_TOKENS, fitLocalSkills, LOCAL_LISTING_TOKENS, skillsListing } from "../skills/listing"
import { skillAllowRules, skillPrepare } from "../skills/prepare"
import { ALL_TOOLS, ToolRegistry } from "../tools/registry"
import { makeSkillTool } from "../tools/skill"
import { taskTool } from "../tools/task"
import { directLauncher, opencodeBaseEnv, type OpencodeLauncher } from "../opencode/server"
import { checkOpencode, OpencodeWorker, privateXdg, type OpencodeCheck, type OpencodeLaunch } from "../opencode/worker"
import type { SubagentRun, Tool, ToolContext } from "../tools/types"
import { isInside } from "../tools/util"
import { makeScreenshotTool } from "../tools/screenshot"
import { JOB_TOOLS } from "../tools/job-tools"
import { makeSessionTools, sessionState, sessionTable, startSession } from "../tools/session-tools"
import { attachCommandText, attachEnv, SidePane, type PaneOutcome, type SidePaneOptions } from "../term/pane"
import { checkTmux, TerminalSessions, type SessionOrigin, type TmuxCheck } from "../term/sessions"
import { validSessionName } from "../term/window-command"
import { fmtUptime, JobManager } from "../tools/jobs"
import { makeViewImageTool, readImageFile } from "../tools/view-image"
import { makeWebFetchTool } from "../tools/web-fetch"
import { makeWebSearchTool, SEARCH_DEFAULTS } from "../tools/web-search"
import type { AppActions } from "../ui/App"
import { ResumeError } from "../ui/suspend"
import type { FileMatches, PastedImage } from "../ui/components/InputBar"
import type { InputHistory } from "../ui/history-store"
import type { ChoiceRequest, UiStore } from "../ui/state"
import { CommandRegistry, invocationMessage, reattachSkills, skillBody, skillsReport, type PaletteItem } from "./command-registry"
import { COMMANDS, helpText, parseCommand } from "./commands"
import { itemsFromMessages, type SubagentLoader } from "./history"
import { expandMentions, expandMentionsWithImages, FileIndex } from "./mentions"
import { Notifier, NOTIFY_DEFAULTS, notifyTitle } from "./notify"
import { makeSubagentRunner, type ChildGuardOptions } from "./subagents"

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
  /** chimp --dangerously-skip-permissions: la corrida empieza en el modo bypass y Shift+Tab / /permissions lo ofrecen. */
  skipPermissions?: boolean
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
  /** HOME para la memoria global (`~/.claude/CLAUDE.md`) y las importaciones con `~/`. Sin ella no se busca memoria
   * global (solo la del proyecto): así ninguna prueba lee la del usuario; main.tsx pasa la real. */
  memoryHome?: string
  /** Carpeta de `AGENTS.md` global (por omisión `<memoryHome>/.config/chimp`; main.tsx pasa la de config.json). */
  memoryConfigDir?: string
  /** Llaves de los proveedores (secrets.ts), cargadas en main.tsx antes de quitarlas de process.env. */
  secrets?: Secrets
  /** Problemas al leer secrets.json (sin llaves): se avisan al arrancar. */
  secretProblems?: string[]
  /** El nivel de privacidad de la sesión (privacy.ts), ya resuelto (egress lo lee). Sin él, start() lo resuelve con
   * `config.privacy` y la raíz del proyecto (y pregunta si es "ask"). */
  privacy?: PrivacyState
  /** La resolución del nivel cuando es "ask" (main.tsx: `privacy` queda en local hasta que se elija): start() pregunta. */
  privacyAsk?: PrivacyResolution
  /** Hay una terminal para preguntar (main.tsx: process.stdin.isTTY; las pruebas lo ponen a mano). Sin ella, un nivel
   * "ask" queda en local para la sesión sin guardarse. */
  interactive?: boolean
  /** El consentimiento por proveedor (consent.json). */
  consent?: ConsentStore
  /** El catálogo de modelos (capacidades y ventanas). */
  catalog?: Catalog
  /** El punto único de salida HTTP; sin él no hay proveedores de la nube (/model solo ofrece el motor local). */
  egress?: Egress
  /** Los proveedores de la nube (pruebas: con el servidor falso); por omisión se arman en start() con lo de arriba. */
  providers?: ProviderSet
  /** Carpeta de la caché de /models (6 h) de los proveedores que arma start(); sin ella, sin caché (pruebas). */
  modelsCacheDir?: string
  /** Log de depuración (errores de los proveedores, redactados). */
  debugLog?: (line: string) => void
  /** Otros `asm-moe --serve` del mismo usuario (engine/others.ts), para avisar antes de lanzar el motor (pruebas: uno
   * falso). Por omisión se buscan en /proc solo si el comando es el motor real (asm-moe): el falso no compite. */
  otherEngines?: () => { pid: number; cmd: string }[]
  /** trust.json de los hooks (hooks/trust.ts; por omisión `<memoryConfigDir>/trust.json`). Sin ninguno de los dos, los
   * hooks del proyecto y los importados nunca corren y /hooks trust no está disponible. */
  trustPath?: string
  /** El navegador sin ventana que encontró main.tsx (browser/launch.ts findBrowser, spec §13.2); con él se registra la
   * herramienta screenshot (también en el preámbulo local: su reporte de texto sirve sin visión, spec §15.1) y el
   * navegador se lanza la primera vez que se usa. Sin ella (pruebas, ningún navegador) no hay screenshot. */
  browserPath?: string | null
  /** Escribe los avisos (BEL, OSC 777, OSC 9;4; app/notify.ts) a la terminal: main.tsx pasa rendererWriter(renderer).
   * Sin él no se escribe nada (pruebas: uno falso que las guarda). */
  terminalWrite?: (seq: string) => void
  /** Windows Terminal (WT_SESSION): el progreso OSC 9;4 en la pestaña mientras corre un turno. */
  terminalProgress?: boolean
  /** Reloj en ms (monótono; por omisión performance.now()) del límite de frecuencia del guardado a media vuelta
   * (STEP_SAVE_MS) y de los avisos (`notify.minTurnSeconds`); las pruebas pasan uno falso. */
  now?: () => number
  /** La jaula de bash (SP8, sandbox/runtime.ts): lo del sistema que necesita (HOME, entorno, uid, carpeta temporal, la de
   * configuración de chimp); el modo y la red salen de `config.sandbox`. Sin ella (pruebas), bash corre sin jaula como
   * antes; main.tsx pasa la real. `probe`, `probePlan`, `version` y `registry`: para pruebas. */
  sandbox?: Omit<JailOptions, "settings" | "project" | "cwd" | "notice" | "notify" | "bypass">
  /** El trabajador opencode (SP9 A2): HOME (el `~/` de opencode.bin) y el entorno base de su servidor. Sin ella (pruebas),
   * task no tiene el tipo opencode; main.tsx pasa la real. Pruebas: `check` (la comprobación del binario), `launch` (el
   * servidor falso, en lugar del lanzador directo; con `opencode.jail` true la jaula se exige igual), y los topes. */
  opencode?: { home: string; env?: Record<string, string | undefined>; check?: () => OpencodeCheck; launch?: OpencodeLauncher; taskMs?: number; graceMs?: number; watchMs?: number }
  /**
   * Las sesiones de terminal (SP10, term/): la carpeta de los sockets y las ventanas (chimpTmuxDir()) y el entorno de chimp
   * (por omisión process.env). Sin ella (pruebas), no hay sesiones de terminal; main.tsx pasa la real. Pruebas: `tmuxBin`
   * (el tmux a usar; null = no instalado), `pollMs` (el sondeo de la fila de estado; 0 = sin sondeo) y las esperas de las
   * herramientas. `pane`: el panel lateral de Windows Terminal (term/pane.ts: su entorno y el lanzador de wt.exe; sin él
   * no hay panel: /split lo dice y autoSplit no hace nada; las pruebas pasan uno falso, nunca wt.exe). `attach`: corre
   * `tmux attach` con la interfaz suspendida (ui/suspend.ts) y devuelve su código; sin él, /attach muestra el comando
   * para otra terminal.
   */
  terminal?: {
    stateDir: string
    env?: Record<string, string | undefined>
    tmuxBin?: string | null
    pollMs?: number
    startWaitMs?: number
    sendWaitMs?: number
    pane?: Omit<SidePaneOptions, "avoid">
    attach?: (argv: string[], env: Record<string, string>) => Promise<number>
  }
  /** Al terminar: código 0 en una salida normal; 1 y el error tras un error fatal (fatal()). */
  onExit: (code: number, error?: unknown) => void
}

/** Las señales que cierran chimp limpiamente (guardar la sesión y QUIT al motor). En la TUI Ctrl+C es una
 * tecla, no una señal: un SIGINT viene de fuera (kill -INT). Son también las `exitSignals` del renderer de
 * OpenTUI (que con ellas solo restaura la terminal): con SIGABRT, SIGPIPE o SIGBUS el proceso seguía vivo con
 * el motor y sin interfaz. Un EPIPE interno (escribir al motor caído) no entrega SIGPIPE en Bun. */
export const EXIT_SIGNALS = ["SIGTERM", "SIGHUP", "SIGINT", "SIGQUIT", "SIGABRT", "SIGPIPE", "SIGBUS"] as const

/** Guardado a media vuelta (SP7 Task 3): como mucho uno cada tanto, contando desde el inicio del turno o el último. */
export const STEP_SAVE_MS = 10_000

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

/** Una petición de permiso en la cola del diálogo. */
interface PendingPermission {
  req: PermissionRequest
  /** La clave de su diálogo, única en el controlador (`req.id` puede repetirse entre agentes): la interfaz contesta con ella. */
  dialogId: string
  /** Esc: un "no", o con escSkips (verificador, formateador) solo saltar esta vez (m4). */
  esc: PermissionReply
  /** La resuelve y la saca de la cola (una sola vez). */
  answer: (a: PermissionReply) => void
  /** La resuelve "cancelled" cuando ya salió de la cola (cancelPermissions). */
  cancel: () => void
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

/** Un argumento que parece una llave (patrones de redactSecrets) o es larguísimo no se repite en pantalla. */
const looksSecret = (s: string) => s.length > 64 || redactSecrets(s, []).count > 0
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

/** Fecha y hora locales (AAAA-MM-DD HH:MM) de una fecha ISO. */
function localTime(iso: string): string {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return iso
  const p = (n: number) => String(n).padStart(2, "0")
  return `${localDate(d)} ${p(d.getHours())}:${p(d.getMinutes())}`
}

/** Cuánto espera exit() a que el agente cierre el turno interrumpido antes de guardar. */
const EXIT_SETTLE_MS = 2000
/** Reinicios del motor permitidos en RESTART_WINDOW_MS. */
const MAX_RESTARTS = 3
const RESTART_WINDOW_MS = 5 * 60_000
/** link-check (Task 43): archivos más grandes no se revisan. */
const LINK_CHECK_MAX_BYTES = 2 << 20
/** La señal de las guardias mientras no hay agente (nunca se aborta). */
const NEVER_ABORTED = new AbortController().signal
/** El aviso de un guardado con un turno en curso cuyo punto de control abierto no se pudo leer (Agent.openCheckpoint). */
const CHECKPOINT_NOT_SAVED = "Could not save the /undo checkpoint of the turn in progress"
/** Una pregunta con imágenes pegadas volvió a la entrada (interrumpida, con error o con /undo): el texto vuelve, ellas no. */
const IMAGES_NOT_RESTORED = "The pasted images were not restored; paste them again."
/** El mensaje del usuario llevaba imágenes pegadas (alt "Image #n"; las de @ llevan su ruta). */
const hasPastedImages = (m: Msg | undefined) => m?.role === "user" && (m.parts ?? []).some((p) => p.type === "image" && /^Image #\d+$/.test(p.alt ?? ""))
/** Cada cuánto se pone al día la fila de estado de las sesiones de terminal (puertos, ventanas que terminaron). */
const SESSION_POLL_MS = 5000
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

/**
 * ¿El motor local se carga al arrancar? (spec §8.8, `engine.start`): "auto" solo con el nivel local o el pin local (si
 * no, cuando el ruteo lo necesita); "eager" siempre; "never" nunca (solo /model local lo carga).
 */
export function shouldLoadAtStart(start: "auto" | "eager" | "never", level: PrivacyLevel, pin: string | null): boolean {
  if (start === "never") return false
  if (start === "eager") return true
  return level === "local" || pin === "local"
}

/** El comando lanza el motor real (asm-moe), no el falso: solo entonces se buscan otros motores corriendo. */
function isRealEngine(command: readonly string[]): boolean {
  return command.length > 0 && basename(command[0]!) === "asm-moe"
}

export class Controller implements AppActions {
  agent: Agent | null = null
  engine: EngineClient | null = null
  readonly files: FileIndex
  readonly history?: InputHistory
  /** La política de permisos de la sesión (con su modo: ask, edits o auto). */
  readonly policy: PermissionPolicy
  /** El motor local recibe las descripciones cortas (presupuesto del preámbulo, Task 13). web_fetch (Task 42) y web_search
   * (tarea WS) solo con la salida a la red (egress); sin web.inLocal las ven solo las sesiones de la nube (en el nivel
   * local egress las niega y el preámbulo local no cambia). */
  private tools: ToolRegistry
  /** Las herramientas de siempre (con las de la web) y las que solo ve la nube: start() rehace el registro con skill. */
  private baseTools: Tool[]
  private baseCloudOnly: string[]
  /** Las skills de esta corrida (Task 36), descubiertas al arrancar; sus carpetas reales son raíces de solo lectura. */
  private skills: Skill[] = []
  private skillReadRoots: string[] = []
  /** Las listas de skills de los prompts de sistema: la local (cabe en el preámbulo local) y la de la nube. */
  private localSkillsText = ""
  private cloudSkillsText = ""
  /** Huellas de los cuerpos de skills ya entregados en esta conversación (se vacía con /clear, /resume y al compactar). */
  private skillsLoaded = new Set<string>()
  /** Las skills cargadas en esta conversación (Task 37): sus skills.allow valen mientras estén aquí (/clear las quita; /resume pone las de la sesión que sigan existiendo). */
  private skillsActive = new Set<string>()
  /** El cuerpo de cada skill activa tal como se entregó (con sus sustituciones y la salida de sus `!`): lo que se vuelve
   * a adjuntar tras una compactación en la nube (Task 38). */
  private skillBodies = new Map<string, string>()
  /** Lo del descubrimiento que /skills muestra: los choques de nombres entre carpetas y lo que no se cargó. */
  private skillCollisions: { name: string; kept: string; ignored: string }[] = []
  private skillProblems: string[] = []
  /** Lo que pasa al cargar una skill (skillPrepare: pesadas, `!` por permisos, allowed-tools del turno, skills.allow):
   * lo comparten la herramienta skill y `/nombre` (Task 38). null sin skills. */
  private prepareSkill: ReturnType<typeof skillPrepare> | null = null
  /** La herramienta skill va en el preámbulo local (si no, solo la ve la nube o no existe). */
  private localSkillTool = false
  /** Los comandos propios en Markdown (Task 39), descubiertos al arrancar y con /skills reload; lo que /skills muestra de ellos. */
  private commands: CustomCommand[] = []
  private commandCollisions: { name: string; kept: string; ignored: string }[] = []
  private commandProblems: string[] = []
  /** El detector de impeccable (Task 46): la guardia (apagada hasta que impeccableStatus la enciende) y lo que /hooks dice. */
  private impeccable: ImpeccableGuard | null = null
  private impeccableWhy = "checking…"
  /** La revisión más reciente (una vieja que termina tarde no pisa a la nueva). */
  private impeccableSeq = 0
  /** Los comandos "/": los de chimp, las skills y los comandos propios. */
  readonly registry: CommandRegistry = new CommandRegistry({ builtin: COMMANDS, skills: () => this.skills, custom: () => this.commands })
  private sessionId = newSessionId()
  private createdAt = new Date().toISOString()
  /** Las peticiones de permiso vivas, en orden de llegada (spec SP6 §4.4): el diálogo muestra la primera; contestarla
   * (una sola vez) la saca y muestra la siguiente. */
  private permissionQueue: PendingPermission[] = []
  /** El contador de las claves de los diálogos de permiso (dialogId). */
  private permissionSeq = 0
  /** Los mensajes en espera: un texto, un texto con imágenes pegadas, o una skill o un comando propio invocado con
   * `/nombre args` (`typed`: lo que escribió el usuario; `name`: el nombre como se escribió, p. ej. `cmd:review`). */
  private queue: (
    | string
    | { typed: string; images: PastedImage[] }
    | { typed: string; skill: Skill; args: string }
    | { typed: string; cmd: CustomCommand; args: string; name: string }
  )[] = []
  private draining = false
  /** Un comando que usa al agente (/clear, /compact, /resume) está corriendo. */
  private commandBusy = false
  private restarts: number[] = []
  private restarting = false
  private exiting = false
  private exitPromise: Promise<void> | null = null
  /** Aborta el arranque del motor (salir durante la precarga). */
  private startAbort = new AbortController()
  /** El turno en curso: el texto escrito y el que se mandó (con los archivos adjuntos); `pasted`: llevaba imágenes pegadas
   * (si la pregunta vuelve a la entrada, ellas no vuelven: se avisa). */
  private turnText: { typed: string; sent: string; pasted: boolean } | null = null
  /** El reloj del guardado a media vuelta (ControllerOptions.now). */
  private readonly now: () => number
  /** Cuándo empezó el turno en curso o se guardó a media vuelta por última vez (stepSave). */
  private stepSavedAt = 0
  /** Un guardado a media vuelta ya falló en este turno (se avisa una sola vez). */
  private stepSaveWarned = false
  /** Hubo una compactación (el agente resumió la conversación) desde que se puso en false. */
  private sawCompacted = false
  /** Los respaldos de /undo de esta corrida (undefined: apagados o no se pudieron preparar). */
  private snapshots: Snapshots | undefined
  /** La limpieza de respaldos del arranque (pruebas: esperar a que termine). */
  pruning: Promise<void> = Promise.resolve()
  private undoAsks = 0
  /** La memoria del proyecto de esta corrida (se lee al arrancar; null antes o si no se pudo leer). */
  private memory: { files: MemoryFile[]; text: string; used: number; total: number; trimmed: boolean } | null = null
  /** La memoria con el tope de la nube (memory.cloudMaxBytes, en bytes); se calcula la primera vez que hace falta. */
  private cloudMemory: { text: string; used: number; total: number; trimmed: boolean } | null = null
  /** La raíz del proyecto que usó la búsqueda de memoria (para /init desde una subcarpeta). */
  private memoryRoot: string | null = null
  /** Los proveedores de la nube con llave (null: esta corrida no tiene salida a la red). */
  private providers: ProviderSet | null = null
  /** La sesión de la nube del ruteo (null: esta corrida no tiene proveedores de la nube). */
  private cloud: CloudSession | null = null
  /** El ruteo (Task 29): pin = /model fijo; sin pin, automático. null sin proveedores de la nube. */
  router: Router | null = null
  /** Las dependencias del ruteo (makeRouter): el Router de cada subagente se arma sobre ellas (estado, limitador,
   * consentimiento y uso compartidos con el padre). */
  private routeDeps: RouteDeps | null = null
  /** El runner de la herramienta task (spec SP6 §4.2): null sin subagents.enabled o sin proveedores de la nube. */
  private subagentRun: SubagentRun | null = null
  /** Las respuestas de la sesión a los verificadores y formateadores ("a", "n"): las comparten las guardias del agente
   * principal y las de cada subagente (lo que se contestó en uno ya no se pregunta en otro). */
  private verifyAnswers: SessionAnswers = { allowed: new Set(), off: new Set() }
  private formatAnswers: SessionAnswers = { allowed: new Set(), off: new Set() }
  /** La nota de entorno de esta corrida (cwd, fecha, plataforma, git), fijada al arrancar. */
  private env: { cwd: string; date: string; platform: string; gitRepo: boolean } | null = null
  /** Lo que refreshImpeccable encendió (las guardias de impeccable de los subagentes empiezan con esto). */
  private impeccableTarget: { launcher: string; exts: string[] } | null = null
  /** Estado por modelo y telemetría (router.json, se guarda al terminar cada turno). */
  private routerState: RouterState | null = null
  /** El limitador del cliente del ruteo (la línea de cuotas lee lo que queda en el minuto). */
  private limiter: Limiter | null = null
  /** Peticiones y tokens de esta sesión por modelo de la nube ("proveedor:modelo"), para /usage. */
  private sessionUsage: SessionUsage = new Map()
  /** Lo que dijo /key por proveedor y las peticiones de hoy que llevaba entonces (`at`). */
  private keyInfos: Record<string, { rpdLimit?: number; rpdRemaining?: number; at: number }> = {}
  /** Proveedores cuya lista /models y /key ya se pidieron en esta corrida. */
  private listsAsked = new Set<string>()
  /** Los diálogos de opciones (choose) en orden de llegada: el primero es el abierto; al contestarlo se abre el siguiente. */
  private choices: { id: string; req: ChoiceRequest; resolve: (k: string | null) => void }[] = []
  /** El consentimiento que se está preguntando por proveedor: las peticiones simultáneas comparten el mismo diálogo. */
  private consentAsks = new Map<string, Promise<boolean | null>>()
  /** El nivel de privacidad vigente (el de main.tsx, que egress lee en cada petición, o uno propio). */
  readonly privacy: PrivacyState
  /** La raíz del proyecto (la clave de privacy.projects); la carpeta de trabajo hasta que start() la resuelve. */
  private projectRootPath: string
  /** La carga perezosa del motor en curso (ensureEngine): las peticiones simultáneas comparten esta. */
  private engineLoading: Promise<EngineClient> | null = null
  /** La última carga perezosa falló: el ruteo ya no cae solo al motor local (un /model local lo vuelve a intentar). */
  private lazyFailed = false
  /** El modo de los mensajes (Tab, /plan, /build; spec §14.2); el agente lo recibe al crearse y en cada cambio. */
  private mode: Mode = "build"
  /** Los modelos de modo no permitidos que ya se avisaron (un aviso por modo, modelo y nivel). */
  private modeWarned = new Set<string>()
  /** Las fuentes de hooks leídas (al arrancar, con /hooks y /hooks trust): lo que corre sale de esta lectura. */
  private hookSrc: HookSource[] = []
  /** Los hooks que corren: los de la configuración del usuario y los de fuentes confiadas (con su JSON exacto). */
  private hookSpecs: HookSpec[] = []
  /** Las fuentes sin confianza ya avisadas en esta corrida (un aviso por fuente). */
  private hookWarned = new Set<string>()
  /** El navegador de screenshot (perezoso: la primera captura lo lanza; exit() y fatal() lo cierran). */
  private browser: Browser | null = null
  private browserStarting: Promise<Browser> | null = null
  /** screenshot no cupo en el preámbulo local (web.inLocal): solo la ven las sesiones de la nube (se avisa al arrancar). */
  private screenshotCloudOnly = false
  /**
   * Los trabajos en segundo plano (bash con run_in_background): viven mientras viva chimp; exit() y fatal() los matan.
   * /clear no los toca. La fila de estado muestra cuántos corren.
   */
  readonly jobs: JobManager
  /** Los avisos al terminar un turno largo o al esperar al usuario (app/notify.ts). */
  private notifier: Notifier
  /** La jaula de bash (SP8): se resuelve en start() con la raíz del proyecto; null sin ControllerOptions.sandbox. */
  jail: BashJail | null = null
  /** opencode (SP9 A2): la comprobación del binario (null: apagado o sin ControllerOptions.opencode) y si task ofrece el
   * tipo opencode. */
  private readonly opencodeCheck: OpencodeCheck | null
  private readonly opencodeOffered: boolean
  /** El servidor de opencode de la sesión (perezoso: lo arranca el primer task opencode; exit() y fatal() lo apagan). */
  opencodeWorker: OpencodeWorker | null = null
  /** Las sesiones de terminal (SP10): si hay tmux ≥ 3.3 (null sin ControllerOptions.terminal) y el servidor de tmux del
   * proyecto, perezoso (null si no hay sesiones). Sobreviven a chimp: exit() y fatal() solo paran el sondeo. */
  private readonly terminalCheck: TmuxCheck | null
  readonly terminal: TerminalSessions | null
  /** El sondeo de la fila de estado de las sesiones (puertos, ventanas que terminaron). */
  private sessionPoll: ReturnType<typeof setInterval> | null = null
  /** El panel lateral de Windows Terminal (null sin sesiones de terminal o sin ControllerOptions.terminal.pane). */
  readonly pane: SidePane | null
  /** autoSplit ya avisó una vez en esta corrida por qué no hay panel. */
  private paneNoticed = false
  /** autoSplit ya avisó que llegó al tope de paneles de la corrida. */
  private paneCapNoticed = false
  /** Ya se creó alguna sesión de terminal en esta corrida (autoSplit: del modelo, solo la primera abre el panel). */
  private sessionStarted = false

  constructor(private o: ControllerOptions) {
    this.now = o.now ?? (() => performance.now())
    this.notifier = new Notifier({
      settings: () => o.config.notify ?? NOTIFY_DEFAULTS,
      ...(o.terminalWrite ? { write: o.terminalWrite } : {}),
      ...(o.now ? { now: o.now } : {}),
      progress: o.terminalProgress === true,
      title: notifyTitle(o.cwd),
      hooks: () => this.hookSpecs,
      // como los Stop: en la raíz del proyecto, con el entorno mínimo (sin llaves) y el tope de tiempo de cada hook
      runHook: (h, input) =>
        runHook(h, input, {
          cwd: this.memoryRoot ?? o.cwd,
          env: hookEnv({ project: this.memoryRoot ?? o.cwd, ...(o.config.providers ? { providers: o.config.providers } : {}) }),
        }),
      input: (kind, message) => notificationInput({ sessionId: this.sessionId, cwd: o.cwd, kind, message }),
      notice: (t, level) => this.info(t, level),
    })
    const egress = o.egress
    const web = egress
      ? [
          makeWebFetchTool({ egress }),
          // web_search (tarea WS): la llave de Brave se pide en cada búsqueda (nunca se copia aquí)
          makeWebSearchTool({ egress, braveKey: () => o.secrets?.get("brave"), settings: () => o.config.web?.search ?? SEARCH_DEFAULTS }),
        ]
      : []
    // screenshot (Task 49): solo si main.tsx encontró un navegador; también en local (spec §15.1)
    const browserPath = o.browserPath ?? null
    const shot = browserPath
      ? [
          makeScreenshotTool({
            browser: () => this.ensureBrowser(browserPath),
            level: () => this.level,
            imagesDir: imagesDir(),
            // Esc a media captura: se cierra el navegador (su grupo de procesos); la siguiente captura lanza otro
            onAbort: () => void this.closeBrowser().catch(() => {}),
          }),
        ]
      : []
    // view_image (Task 50): solo para la nube (el motor local no ve: nunca en su prompt ni en sus herramientas)
    const view = makeViewImageTool({ imagesDir: imagesDir(), project: () => this.memoryRoot ?? o.cwd })
    this.jobs = new JobManager({ onChange: (n) => this.store.dispatch({ type: "jobs", running: n }) })
    // el trabajador opencode (SP9 A2): con "auto", solo si el binario existe y es la versión fija; con true, siempre (la
    // tarea dice por qué no corre); una vez al crear el controlador (`--version`: ~0.1 s)
    const oc = o.config.opencode
    this.opencodeCheck = o.opencode && o.config.subagents.enabled && oc.enabled !== false ? (o.opencode.check?.() ?? checkOpencode(oc, o.opencode.home)) : null
    this.opencodeOffered = this.opencodeCheck !== null && (this.opencodeCheck.ok || oc.enabled === true)
    // task (spec SP6 §4): los subagentes corren en la nube; subagents.enabled false la quita
    const sub = o.config.subagents.enabled ? [taskTool({ opencode: this.opencodeOffered })] : []
    // las sesiones de terminal (SP10): solo con tmux ≥ 3.3 de confianza y sessions.enabled distinto de false. Nunca un
    // tmux de dentro del proyecto: la raíz todavía no se resolvió (git), así que se evita la más amplia posible (como
    // --doctor); TerminalSessions.server() revisa además la ya resuelta
    const term = o.terminal
    const sessions = o.config.sessions
    this.terminalCheck = term
      ? checkTmux(sessions, { path: (term.env ?? process.env).PATH, avoid: [...new Set([o.cwd, projectRootGuess(o.cwd)])], ...(term.tmuxBin !== undefined ? { bin: term.tmuxBin } : {}) })
      : null
    this.terminal =
      term && this.terminalCheck?.ok
        ? new TerminalSessions({
            settings: sessions,
            bin: this.terminalCheck.bin,
            stateDir: term.stateDir,
            env: term.env ?? process.env,
            project: () => this.memoryRoot ?? o.cwd,
            jail: () => this.jail,
            onChange: (s) => this.store.dispatch({ type: "sessions", count: s.count, ports: s.ports }),
            // el panel lateral de Windows Terminal al crear una sesión (sessions.autoSplit, sin clientes adjuntos)
            onStarted: (name, origin) => this.autoSplit(name, origin),
          })
        : null
    // el panel lateral (SP10 §4): wt.exe nunca de dentro de la carpeta de trabajo ni de la raíz del proyecto
    this.pane = this.terminal && term?.pane ? new SidePane({ ...term.pane, avoid: () => [...new Set([o.cwd, projectRootGuess(o.cwd), this.memoryRoot ?? o.cwd])] }) : null
    const sessionTools = this.terminal
      ? makeSessionTools({
          sessions: () => this.terminal,
          secretValues: () => o.secrets?.values() ?? [],
          ...(term?.startWaitMs !== undefined ? { startWaitMs: term.startWaitMs } : {}),
          ...(term?.sendWaitMs !== undefined ? { sendWaitMs: term.sendWaitMs } : {}),
        })
      : []
    this.baseTools = [...ALL_TOOLS, ...web, ...shot, view, ...JOB_TOOLS, ...sessionTools, ...sub]
    // job_output y job_kill no caben en el preámbulo local (1,500 tokens): solo la nube; el local tiene run_in_background y
    // lee el registro o detiene el grupo con bash (el resultado del trabajo lo dice). Las cuatro de las sesiones de terminal
    // tampoco caben: solo la nube (el usuario las maneja con /sessions)
    this.baseCloudOnly = [
      ...(o.config.web?.inLocal === true ? [] : ["web_fetch", "web_search"]),
      "view_image",
      ...JOB_TOOLS.map((t) => t.spec.name),
      ...sessionTools.map((t) => t.spec.name),
      ...sub.map((t) => t.spec.name),
    ]
    // screenshot en el local solo si el preámbulo sigue cabiendo en 1,500 tokens (con web.inLocal no cabe: solo la nube)
    if (shot.length > 0 && !localPreambleFits(new ToolRegistry(this.baseTools, { variant: "short", cloudOnly: this.baseCloudOnly }).specs())) {
      this.baseCloudOnly = [...this.baseCloudOnly, "screenshot"]
      this.screenshotCloudOnly = true
    }
    this.tools = new ToolRegistry(this.baseTools, { variant: "short", cloudOnly: this.baseCloudOnly })
    // el modo de permiso empieza en el de la configuración del usuario (o.config: nunca la del proyecto)
    this.policy = new PermissionPolicy(o.config.permissions, o.cwd, {
      ...(o.protectedDirs ? { protectedDirs: o.protectedDirs } : {}),
      readRoots: () => this.skillReadRoots,
      projectRoot: () => this.memoryRoot,
      // con la jaula configurada (activa, o "on" sin servir), `sandbox: false` siempre pregunta
      sandboxed: () => (this.jail?.status().kind ?? "off") !== "off",
      // las sesiones de terminal: lo que se sabe de cada ventana (identidad del panel, jaula, quién la creó)
      ...(this.terminal ? { sessionWindow: (name: string) => this.terminal?.view(name) } : {}),
    })
    if (o.skipPermissions) this.policy.mode = "bypass"
    if (this.policy.mode !== "ask") o.store.dispatch({ type: "permission-mode", mode: this.policy.mode })
    this.files = new FileIndex(o.cwd)
    if (o.history) this.history = o.history
    this.privacy = o.privacy ?? new PrivacyState({ level: "local", source: "not resolved yet" })
    this.projectRootPath = o.cwd
  }

  private get store() {
    return this.o.store
  }
  private info(text: string, level: "info" | "warn" | "error" = "info") {
    this.store.dispatch({ type: "info", level, text })
  }
  private dispatchQueue() {
    this.store.dispatch({ type: "queue", queued: this.queue.map((q) => (typeof q === "string" ? q : q.typed)) })
  }

  /** Los eventos del agente van al store; una pregunta devuelta regresa como la escribió el usuario (sin sus imágenes
   * pegadas: se avisa). El
   * aviso del agente de que el turno falló por la caída del motor no se muestra: onCrash() ya avisa de esa
   * caída (y del reinicio), así que una caída da un solo aviso de error. */
  private onAgentEvent(e: AgentEvent) {
    // un evento de un subagente (spec SP6 §4.5) va tal cual al store: nunca cuenta como del padre (ni skills, ni
    // privacidad, ni la pregunta devuelta a la entrada)
    if (e.type === "subagent") {
      this.store.dispatch(e)
      return
    }
    // los avisos (app/notify.ts): el turno empieza con el primer estado ocupado y termina con su turn-end (el "idle" de
    // después, o el de una operación sin turno como /compact, solo quita el progreso)
    if (e.type === "status") {
      if (e.status === "idle") this.notifier.idle()
      else this.notifier.turnStart()
    } else if (e.type === "turn-end") this.notifier.turnEnd(e.reason)
    if (e.type === "notice" && e.engineStopped) return
    if (e.type === "compacted") {
      this.sawCompacted = true
      // el resumen ya no trae los cuerpos de las skills: la siguiente llamada los vuelve a entregar
      this.skillsLoaded.clear()
    }
    let lost = false
    if (e.type === "user-returned" && this.turnText && e.text === this.turnText.sent) {
      lost = this.turnText.pasted
      e = { ...e, text: this.turnText.typed }
    }
    this.store.dispatch(e)
    if (lost) this.info(IMAGES_NOT_RESTORED, "warn")
    // el ruteo cambió de modelo: la insignia dice quién ve los datos ahora
    if (e.type === "route") this.store.dispatch({ type: "privacy", level: this.level, seenBy: e.provider })
  }

  // ---------- motor ----------

  private async spawnEngine(): Promise<EngineClient> {
    // duración con el reloj monótono: el del sistema puede atrasarse de golpe (WSL, NTP) y daba precargas negativas
    const t0 = performance.now()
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
        writePersisted(this.o.statePath, { ...readPersisted(this.o.statePath), lastLoadMs: Math.round(performance.now() - t0) })
      } catch {
        // sin estado persistente solo se pierde la estimación de la barra
      }
    }
    engine.onCrash((e) => void this.onCrash(e))
    return engine
  }

  /** Avisa de cada `asm-moe --serve` del mismo usuario que ya corre (spec §8.8): los dos competirán. Nunca lo toca. */
  private warnOtherEngines(): void {
    let others: { pid: number; cmd: string }[] = []
    try {
      const scan =
        this.o.otherEngines ??
        (isRealEngine(this.o.engineCommand) ? () => findOtherEngines({ uid: process.getuid?.() ?? -1, selfPids: [process.pid] }) : () => [])
      others = scan()
    } catch {
      // solo es un aviso
    }
    for (const x of others) {
      const text = `another engine (pid ${x.pid}) is running; both will compete for the CPU.`
      this.info(text, "warn")
      // en el arranque también en el splash (la transcripción todavía no se ve)
      if (this.store.getState().phase === "loading") this.store.dispatch({ type: "loading-line", line: text })
    }
  }

  /** ¿El ruteo puede caer al motor local? Cargado y vivo; o perezoso sin cargar (lo carga ensureEngine), salvo con
   * engine.start "never" o si la última carga perezosa falló. */
  private localAvailable(): boolean {
    if (this.engine?.alive === true) return true
    return this.engine === null && this.o.config.engine.start !== "never" && !this.lazyFailed
  }

  /**
   * El motor local, cargándolo si hace falta (motor perezoso, spec §8.8): /model local, el ruteo que cae al local, el nivel
   * o el pin local a media sesión. Avisa de otro motor antes de lanzarlo; el avance va en la fila de estado (acción
   * `engine`). Las llamadas simultáneas comparten la misma carga. Al terminar, la sesión local queda con el motor (la
   * conversación se lee la primera vez que se use, con la caché de prefijo).
   */
  async ensureEngine(): Promise<EngineClient> {
    if (this.engine?.alive) return this.engine
    if (this.engineLoading) return this.engineLoading
    const p = (async () => {
      // un reinicio tras una caída ya está lanzando uno
      while (this.restarting && !this.exiting) await Bun.sleep(20)
      if (this.engine?.alive) return this.engine
      if (this.exiting) throw new Error("chimp is exiting")
      this.warnOtherEngines()
      // el modelo como lo muestra la interfaz (main.tsx: el del archivo, o "fake-engine")
      const ui = this.store.getState()
      const bytes = this.o.modelBytes ?? ui.loading.modelBytes
      const size = bytes > 0 ? `, ${(bytes / 1e9).toFixed(1)} GB` : ""
      this.info(`Loading the local engine (${ui.model || this.modelName()}${size}); the progress is in the status row.`)
      const t0 = performance.now()
      this.store.dispatch({ type: "engine", loaded: false, loading: true, startedAt: Date.now() })
      let engine: EngineClient
      try {
        engine = await this.spawnEngine()
      } catch (e) {
        this.lazyFailed = true
        this.store.dispatch({ type: "engine", loaded: false, loading: false })
        throw new Error(`Could not load the local engine: ${errMsg(e)}`)
      }
      if (this.exiting) {
        await engine.quit()
        throw new Error("chimp is exiting")
      }
      this.engine = engine
      this.lazyFailed = false
      this.agent?.attachEngine(engine)
      this.store.dispatch({ type: "engine", loaded: true, loading: false })
      this.info(`Local engine loaded in ${((performance.now() - t0) / 1000).toFixed(1)} s.`)
      return engine
    })()
    this.engineLoading = p
    try {
      return await p
    } finally {
      this.engineLoading = null
    }
  }

  /**
   * La jaula de bash (SP8 §3), una vez, con la raíz del proyecto: `sandbox.mode` (solo de la configuración del usuario),
   * la prueba de bwrap con el plan real y la siembra del registro de git. "auto" sin jaula avisa una vez; "on" sin jaula
   * avisa y cada bash falla con el motivo. En bypass, una línea dice si la jaula está activa.
   */
  private startJail(): void {
    const s = this.o.sandbox
    if (!s || this.jail) return
    this.jail = new BashJail({
      ...s,
      settings: this.o.config.sandbox,
      project: this.memoryRoot ?? this.o.cwd,
      cwd: this.o.cwd,
      notice: (level, text) => this.info(text, level),
      notify: (text) => this.notifier.git(text),
      bypass: () => this.policy.mode === "bypass",
    })
    this.jail.start()
    if (this.policy.mode === "bypass") this.info(this.bypassJailLine(), "warn")
  }

  /** La línea del modo bypass sobre la jaula (al arrancar en bypass y al pasar a bypass). */
  private bypassJailLine(): string {
    const st = this.jail?.status()
    if (st?.kind === "jailed") return `Bypass with the sandbox active: bash (and the verifier and formatter) still run read-only outside the project with keys and ~/.ssh hidden; sandbox: false runs outside it without asking. ${USER_HOOKS_OUTSIDE}`
    if (st?.kind === "broken") return `Bypass with sandbox.mode "on" and no working sandbox: bash commands fail (${st.why}); sandbox: false runs outside it without asking. ${USER_HOOKS_OUTSIDE}`
    return `Bypass without a sandbox: bash can write anywhere and read your keys${st?.kind === "off" && st.why ? ` (${st.why})` : ""}.`
  }

  /**
   * Arranque. Con el motor al inicio (shouldLoadAtStart, o sin ningún modelo de la nube que pueda contestar), en dos fases
   * que muestra el splash: la precarga del modelo hasta READY ("loaded") y la lectura del prompt de sistema
   * (agent.init(), con prefill-progress); la app queda lista ("ready") con el prompt de sistema en la caché, salvo que el
   * usuario la salte con Esc (se lee antes del primer mensaje). Con el motor perezoso (spec §8.8) no hay precarga: la app
   * queda lista en seguida con la sesión de la nube y la cabecera dice "local engine: not loaded".
   */
  async start(): Promise<void> {
    const t0 = performance.now()
    // secrets.json rechazado (permisos, dueño, enlace, tamaño o JSON): se sigue sin esas llaves y se dice por qué
    for (const p of this.o.secretProblems ?? []) this.info(`API keys: ${p}`, "warn")
    // un modo de permiso que no es "ask" desde la configuración del usuario: se dice al arrancar
    if (this.policy.mode === "bypass") this.info(permissionModeNotice("bypass"), "warn")
    else if (this.policy.mode !== "ask") this.info(`${permissionModeNotice(this.policy.mode)} (permissions.mode in config.json)`, this.policy.mode === "auto" ? "warn" : "info")
    if (this.screenshotCloudOnly) this.info("screenshot does not fit in the local engine's prompt together with web.inLocal: only cloud models get it.")
    // el nivel de privacidad se resuelve (y, si es "ask", se pregunta mientras el motor carga el modelo: hasta la respuesta
    // el nivel es local)
    let known: (asking: boolean) => void = () => {}
    const levelKnown = new Promise<boolean>((r) => (known = r))
    const privacyReady = this.settlePrivacy(known)
    await levelKnown
    // los proveedores y el ruteo antes del motor: deciden si hace falta cargarlo ya
    this.providers =
      this.o.providers ??
      (this.o.egress && this.o.catalog && this.o.secrets
        ? new ProviderSet({
            secrets: this.o.secrets,
            egress: this.o.egress,
            level: () => this.level,
            catalog: this.o.catalog,
            config: this.o.config,
            ...(this.o.debugLog ? { log: this.o.debugLog } : {}),
            ...(this.o.modelsCacheDir ? { modelsCacheDir: this.o.modelsCacheDir } : {}),
          })
        : null)
    const router = this.providers ? this.makeRouter(this.providers) : null
    // las listas /models (filtro por lista y comodines como "openrouter:*") y la cuota de /key, en segundo plano
    this.refreshProviderLists()
    const start = this.o.config.engine.start
    // sin ningún modelo de la nube que pueda contestar, cada mensaje va al motor local: se carga ya (salvo "never")
    const eager = shouldLoadAtStart(start, this.level, router?.pin ?? this.o.config.routing.pin) || (start !== "never" && !router?.hasCloud())
    if (eager) {
      this.warnOtherEngines()
      try {
        this.engine = await this.spawnEngine()
      } catch (e) {
        // el arranque falló: un diálogo de privacidad abierto se cierra (local en esta sesión, sin guardar)
        this.cancelChoices()
        await privacyReady
        if (!this.exiting) this.store.dispatch({ type: "failed", error: errMsg(e) })
        return
      }
      if (this.exiting) {
        await this.engine.quit()
        return
      }
      this.store.dispatch({ type: "loaded", ms: Math.round(performance.now() - t0) })
    } else this.store.dispatch({ type: "engine", loaded: false, loading: false })
    // antes de crear el agente: el nivel ya está elegido
    await privacyReady
    if (this.exiting) {
      await this.engine?.quit()
      return
    }
    // un nivel "ask" contestado con no-train o any: ahora sí se piden las listas
    this.refreshProviderLists()
    const gitRepo = existsSync(`${this.o.cwd}/.git`)
    const snapshots = await this.makeSnapshots()
    await this.loadProjectMemory(snapshots?.project)
    // la jaula de bash, con la raíz del proyecto ya resuelta (una prueba de bwrap; la siembra de git va en segundo plano)
    this.startJail()
    // opencode.enabled true sin opencode que sirva: se dice una vez (cada task opencode dirá por qué no corre)
    if (this.opencodeOffered && this.opencodeCheck && !this.opencodeCheck.ok) this.info(`opencode.enabled is true, but opencode is not available: ${this.opencodeCheck.why}`, "warn")
    // sessions.enabled true sin tmux que sirva: se dice una vez ("auto" sin tmux: nada, solo --doctor lo explica)
    if (this.terminalCheck && !this.terminalCheck.ok && this.o.config.sessions.enabled === true) this.info(`sessions.enabled is true, but terminal sessions are not available: ${this.terminalCheck.why}`, "warn")
    // los comandos propios y las skills (con la raíz del proyecto ya resuelta): la herramienta skill y las listas de los
    // prompts de sistema; los comandos antes, para que el aviso de choques de nombres de las skills ya los vea
    const cmds = this.discoverCommandsAll()
    if (cmds) this.applyCommands(cmds, true)
    this.loadSkills()
    // hooks (Task 41): los del usuario corren; los del proyecto y los importados de Claude Code, solo tras /hooks trust
    this.loadHooks(true)
    // las herramientas que nombra el prompt de la nube (con web_fetch y web_search si hay salida a la red)
    const names = this.tools.specs("full", { cloud: true }).map((s) => s.name)
    // la fecha se fija al arrancar (la nota es la misma en toda la corrida); la memoria, con el tope de la sesión activa
    const env = { cwd: this.o.cwd, date: localDate(), platform: `${process.platform} (${process.arch})`, gitRepo }
    this.env = env
    // subagentes (spec SP6 §4.2): solo con proveedores de la nube; la herramienta task dice por qué no corre sin ellos
    this.subagentRun = this.o.config.subagents.enabled && router ? this.makeSubagents(router, snapshots) : null
    this.agent = new Agent({
      engine: this.engine,
      // motor perezoso: la sesión local lo pide al usarse sin él (nivel o pin local a media sesión, el ruteo que cae al
      // local); con "never" solo /model local lo carga
      ...(start !== "never" ? { loadEngine: () => this.ensureEngine() } : {}),
      tools: this.tools,
      policy: this.policy,
      config: this.o.config,
      cwd: this.o.cwd,
      system: systemPrompt({ kind: "local", tools: this.tools.specs().map((t) => t.name) }, this.localSkillsText),
      envNote: () => envNote(env, this.cloudActive() ? this.cloudMemoryText() : (this.memory?.text ?? "")),
      ask: (r, signal) => this.ask(r, signal),
      emit: (e) => this.onAgentEvent(e),
      confirmHeavy: (skill, tokens, signal) => this.confirmHeavy(skill, tokens, signal),
      // la sesión se guarda también entre los pasos de un turno largo (SP7 Task 3)
      onStep: () => this.stepSave(),
      jobs: this.jobs,
      ...(this.jail ? { sandbox: this.jail } : {}),
      // tras compactar con el motor local: los nombres de las skills activas al final del resumen (Task 38)
      skillsNote: () => reattachSkills(this.activeSkillList(), true).note,
      // hooks PostToolUse y Stop (Task 41): solo los que corren (hookSpecs se rehace con /hooks y /hooks trust)
      hooks: () => this.hookSpecs,
      sessionId: () => this.sessionId,
      prefixCache: this.o.prefixCache,
      ...(snapshots ? { snapshots } : {}),
      // la carpeta de planes del modo plan: la de la raíz del proyecto (y la de la carpeta de trabajo)
      project: this.memoryRoot ?? this.o.cwd,
      // las guardias del controlador (archivos sensibles, formateador, link-check, impeccable, verificación); cada
      // subagente recibe las suyas de la misma fábrica
      guards: this.makeGuards({
        signal: () => this.agent?.signal ?? NEVER_ABORTED,
        emit: (e) => this.onAgentEvent(e),
        ask: (r, signal) => this.ask(r, signal),
        // con la sesión de la nube activa, leer un archivo sensible pregunta (su contenido iría al proveedor)
        target: () => {
          const t = this.cloudTarget()
          return t ? `${t.provider} · ${t.model}` : this.cloudActive() ? "a cloud model" : null
        },
        notice: (t, level) => this.info(t, level),
        parent: true,
      }),
      // la herramienta task (spec SP6 §4): el runner de subagentes de esta corrida
      ...(this.subagentRun ? { subagent: this.subagentRun } : {}),
      // la sub-llamada de visión (Task 50): las imágenes nuevas, si el modelo activo no ve, con la cadena vision del nivel
      // (en el nivel local, solo la nota); sin proveedores de la nube, la nota de por qué no hay revisión
      level: () => this.level,
      vision: router
        ? routerVision(router, () => this.agent?.signal ?? NEVER_ABORTED)
        : async () => {
            throw new Error("no cloud provider has a key (chimp --set-key <provider>)")
          },
      // ruteo (Task 29): cada mensaje elige la sesión (local si el nivel es local o el pin es "local") y el modelo
      ...(router
        ? {
            router,
            // el modelo de cada modo (config modes) dentro del nivel
            modeRoute: (m: Mode) => this.modeRoute(m),
            cloud: (h) =>
              (this.cloud = new CloudSession(h, {
                router,
                system: (c) => systemPrompt({ kind: "cloud", provider: c.provider, model: c.model, tools: names }, this.cloudSkillsText),
                maxTokens: this.o.config.maxTokensPerTurn,
                // tras compactar en la nube: los cuerpos de las skills activas, con el Estimator del modelo activo (Task 38)
                afterCompact: ({ measure, room }) =>
                  reattachSkills(this.activeSkillList(), false, { measure, total: room, body: (s) => this.skillBodies.get(s.name) ?? null }).msgs,
              })),
          }
        : {}),
    })
    this.agent.think = this.store.getState().think
    this.agent.mode = this.mode
    // impeccable: el saludo a su lanzador va en segundo plano (no retrasa el arranque); hasta entonces, apagado
    void this.refreshImpeccable()
    // sin motor: la sesión de la nube queda activa (el ruteo elige de todos modos en cada mensaje)
    if (!this.engine) {
      const cloud = this.agent.cloudSession()
      if (cloud) this.agent.setSession(cloud)
    }
    try {
      // la sesión local sin motor no tiene nada que leer todavía (engine.start "never" sin nube)
      if (this.engine || this.agent.session !== this.agent.local) await this.agent.init()
    } catch (e) {
      if (!this.exiting) this.store.dispatch({ type: "failed", error: errMsg(e) })
      return
    }
    if (this.exiting) return
    this.store.dispatch({ type: "ready", ctx: this.engine?.ready.ctx ?? 0 })
    // sin llaves para este nivel cada mensaje va directo al motor local: se dice una vez aquí, no en cada mensaje
    if (router && this.level !== "local" && !router.hasCloud())
      this.info(
        this.engine
          ? `No cloud provider with a key can be used at the ${this.level} level: the local engine answers (chimp --set-key <provider> adds a key).`
          : `No cloud provider with a key can be used at the ${this.level} level, and the local engine is off (engine.start "never"): /model local loads it, or chimp --set-key <provider> adds a key.`,
      )
    else if (!this.engine && !router?.hasCloud()) this.info(`The local engine is off (engine.start "never"): /model local loads it.`)
    this.snapshots = snapshots
    if (snapshots) this.pruneInBackground(snapshots)
    // las sesiones de terminal que siguen de una corrida anterior (aviso) y el sondeo de la fila de estado
    this.sessionsStarting = this.startSessions()
    if (this.o.resume !== undefined) await this.withAgent(() => this.doResume(this.o.resume!))
  }

  /** El aviso de las sesiones de terminal al arrancar (pruebas: esperarlo). */
  sessionsStarting: Promise<void> = Promise.resolve()

  /**
   * Al arrancar (SP10 §2): si el servidor de tmux del proyecto sigue vivo (su socket existe; sin él no se lanza tmux), el
   * aviso `2 terminal sessions still running (dev, test) — /sessions`; luego el sondeo de la fila de estado (puertos y
   * ventanas que terminan solas), que solo llama a tmux mientras el último listado tenga ventanas (sin ninguna, el
   * servidor ya se apagó: tmux deja el archivo del socket).
   */
  private async startSessions(): Promise<void> {
    const t = this.terminal
    if (!t || this.exiting) return
    if (t.exists()) {
      try {
        const ws = await t.list()
        const live = ws.filter((w) => w.own && w.alive).map((w) => w.name)
        const ended = ws.filter((w) => w.own && !w.alive).map((w) => w.name)
        if (live.length)
          this.info(`${live.length} terminal session${live.length === 1 ? "" : "s"} still running (${live.join(", ")}) — /sessions${ended.length ? `; ended: ${ended.join(", ")}` : ""}`)
        else if (ended.length) this.info(`Terminal session${ended.length === 1 ? "" : "s"} of this project that ended: ${ended.join(", ")} — /sessions kill all closes them`)
      } catch (e) {
        this.info(`Terminal sessions: ${errMsg(e)}`, "warn")
      }
    }
    const every = this.o.terminal?.pollMs ?? SESSION_POLL_MS
    if (every > 0 && !this.exiting) {
      this.sessionPoll = setInterval(() => {
        if (t.windows > 0) void t.refresh()
      }, every)
      this.sessionPoll.unref?.()
    }
  }

  /** Para el sondeo de las sesiones de terminal (las sesiones siguen: sobreviven a chimp). */
  private stopSessionPoll(): void {
    if (this.sessionPoll) clearInterval(this.sessionPoll)
    this.sessionPoll = null
  }

  /**
   * Las guardias del controlador para un agente: las del agente principal (`parent`: su impeccable es el que enciende
   * refreshImpeccable) y unas NUEVAS para cada subagente (spec SP6 §4.2), con la señal, los eventos, los diálogos y el
   * destino de ese agente. El orden importa: archivos sensibles, formateador (antes de link-check y de la verificación),
   * link-check, impeccable y la verificación. Las respuestas de la sesión ("a", "n") al formateador y a la verificación
   * son las mismas para todas (verifyAnswers, formatAnswers).
   */
  private makeGuards(o: ChildGuardOptions & { notice?: (t: string, level: "info" | "warn") => void; parent?: boolean }): ToolGuard[] {
    const project = this.memoryRoot ?? this.o.cwd
    const notice = o.notice ?? ((text: string, level: "info" | "warn") => o.emit({ type: "notice", level, text }))
    const verifyVia = { signal: o.signal, emit: o.emit, ask: o.ask }
    const impeccable = new ImpeccableGuard({
      ...(this.impeccableTarget ? { launcher: this.impeccableTarget.launcher, exts: this.impeccableTarget.exts } : {}),
      project,
      cwd: this.o.cwd,
      sessionId: () => this.sessionId,
      emit: o.emit,
      notice,
      signal: o.signal,
      providers: this.o.config.providers ?? {},
    })
    if (o.parent) this.impeccable = impeccable
    return [
      // leer un archivo sensible con la nube pregunta (su contenido iría al proveedor)
      new SensitiveReadGuard({ cwd: this.o.cwd, target: o.target }),
      // formateador al editar (Task 45, apagado por omisión): antes de link-check y de la verificación; el permiso es el
      // de la verificación (regla format:<comando>, solo de la configuración del usuario)
      new FormatGuard({
        project,
        cwd: this.o.cwd,
        config: () => this.o.config.hooks.builtin.format,
        which: (bin) => trustedProgram(bin, project),
        ask: (_label, _rule, v, toolId) => this.askVerify(v, toolId, "format", verifyVia),
        session: this.formatAnswers,
        sandbox: () => this.jail,
        notice: (t) => notice(t, "warn"),
        emit: o.emit,
        signal: o.signal,
        providers: this.o.config.providers ?? {},
      }),
      // link-check (Task 43): tras write_file/edit_file en archivos web, los recursos que no existen (solo lo nuevo de
      // la sesión y solo si hay algo roto); lo remoto por egress "link_check", fuera del nivel local
      ...(this.o.config.hooks.builtin.linkCheck
        ? [
            new LinkCheckGuard({
              project,
              cwd: this.o.cwd,
              level: () => this.level,
              ...(this.o.egress ? { egress: this.o.egress } : {}),
              webInLocal: () => this.o.config.web?.inLocal === true,
              read: (p) => {
                try {
                  // un archivo enorme (un bundle minificado) no se revisa
                  return statSync(p).size > LINK_CHECK_MAX_BYTES ? null : readFileSync(p, "utf8")
                } catch {
                  return null
                }
              },
              sessionId: () => this.sessionId,
              emit: o.emit,
              signal: o.signal,
            }),
          ]
        : []),
      // impeccable (Task 46): tras ediciones de interfaz, el verbo hook del lanzador de la skill PERSONAL (o detect --json);
      // la del padre empieza apagada y la enciende refreshImpeccable cuando el saludo responde; la de un hijo, como esté
      impeccable,
      // verificación después de editar (Task 44): tsc/ruff/cargo check/go vet o un comando propio de la configuración
      // del usuario (nunca de <proyecto>/.chimp/config.json), una vez por respuesta, con permiso la primera vez
      new VerifyGuard({
        project,
        cwd: this.o.cwd,
        config: () => this.o.config.hooks.builtin.verify,
        which: (bin) => trustedProgram(bin, project),
        ask: (_label, _rule, v, toolId) => this.askVerify(v, toolId, "verify", verifyVia),
        session: this.verifyAnswers,
        sandbox: () => this.jail,
        notice: (t) => notice(t, "warn"),
        emit: o.emit,
        signal: o.signal,
        providers: this.o.config.providers ?? {},
      }),
    ]
  }

  /**
   * El runner de la herramienta task (spec SP6 §4.2, src/app/subagents.ts): cada hijo con su Router sobre las RouteDeps
   * del padre, el pin y el modo del padre, guardias nuevas de makeGuards, los diálogos del padre (con ⑂) y sus eventos
   * envueltos (onAgentEvent los manda tal cual al store).
   */
  private makeSubagents(router: Router, snapshots: Snapshots | undefined): SubagentRun | null {
    const deps = this.routeDeps
    const env = this.env
    if (!deps || !env) return null
    return makeSubagentRunner({
      config: this.o.config,
      cwd: this.o.cwd,
      project: this.memoryRoot ?? this.o.cwd,
      policy: this.policy,
      level: () => this.level,
      pin: () => router.pin,
      // el modo del TURNO del padre (un comando con agent: plan lo pone en plan aunque la interfaz diga build)
      mode: () => this.agent?.currentMode ?? this.mode,
      // el /think de la sesión (el del agente), no config.think
      think: () => this.agent?.think ?? this.o.config.think,
      // los mismos hooks que recibe el agente principal (un hijo general los corre; explore, no)
      hooks: () => this.hookSpecs,
      sessionId: () => this.sessionId,
      routeDeps: deps,
      hasCloud: () => router.hasCloud(),
      baseTools: () => this.baseTools,
      guards: (g) => this.makeGuards(g),
      ...(snapshots ? { snapshots } : {}),
      ask: (r, signal) => this.ask(r, signal),
      emit: (e) => this.onAgentEvent(e),
      // el prompt de la nube del padre, sin la lista de skills (el hijo no tiene la herramienta skill)
      systemFor: (c, tools) => systemPrompt({ kind: "cloud", provider: c.provider, model: c.model, tools }),
      // el hijo siempre es de la nube: la memoria con el tope de la nube
      envNote: () => envNote(env, this.cloudMemoryText()),
      jobs: this.jobs,
      ...(this.jail ? { sandbox: this.jail } : {}),
      // junto a la sesión de ahora (spec SP6 §4.5): /resume y /undo rehacen la tarjeta con ella
      saveTranscript: (callId, t) => this.saveSubagentTranscript(callId, t),
      // el trabajador opencode (SP9 A2): el servidor de la sesión, perezoso
      ...(this.opencodeOffered
        ? {
            opencode: {
              model: this.o.config.opencode.model,
              unavailable: () => (this.opencodeCheck?.ok ? null : (this.opencodeCheck?.why ?? "off")),
              // OpenCode Zen recibe el proyecto: la respuesta guardada en consent.json (también la de /privacy consent o
              // --consent) o el diálogo de consentimiento (las tareas simultáneas comparten uno; Esc no guarda nada)
              consent: async () => {
                const known = this.o.consent?.get(OPENCODE_CONSENT)
                if (known !== undefined) return known
                return (await this.askConsent(OPENCODE_CONSENT)) === true
              },
              // a media tarea: lo guardado ahora (un /privacy consent opencode off retira el permiso; sin almacén no hay qué retirar)
              consentNow: () => (this.o.consent ? this.o.consent.get(OPENCODE_CONSENT) === true : true),
              server: (model: string, signal: AbortSignal) => this.ensureOpencodeWorker().ensure(model, signal),
              ...(this.o.opencode?.taskMs !== undefined ? { taskMs: this.o.opencode.taskMs } : {}),
              ...(this.o.opencode?.graceMs !== undefined ? { graceMs: this.o.opencode.graceMs } : {}),
              ...(this.o.opencode?.watchMs !== undefined ? { watchMs: this.o.opencode.watchMs } : {}),
            },
          }
        : {}),
    })
  }

  /** El servidor de opencode de la sesión (se crea la primera vez; el proceso lo arranca ensure()). */
  private ensureOpencodeWorker(): OpencodeWorker {
    if (this.opencodeWorker) return this.opencodeWorker
    const oc = this.o.opencode!
    const project = this.memoryRoot ?? this.o.cwd
    this.opencodeWorker = new OpencodeWorker({
      settings: this.o.config.opencode,
      bin: this.opencodeCheck!.path,
      project,
      env: opencodeBaseEnv(oc.env ?? process.env, project),
      prepare: () => this.opencodeLaunch(project),
      // la capacidad loopback redacta las llaves cargadas en los cuerpos (el trabajador reenvía los prompts a Zen)
      loopback: { secretValues: () => this.o.secrets?.values() ?? [], ...(this.o.debugLog ? { log: this.o.debugLog } : {}) },
    })
    return this.opencodeWorker
  }

  /**
   * Cómo se lanza el servidor de opencode (spec §2.3): con `opencode.jail` (por omisión), dentro de la jaula de bash (el
   * mismo plan, con la red encendida) y su XDG en la carpeta /tmp de la sesión de la jaula; si la jaula no está activa, no
   * se lanza (el motivo vuelve como el error de la tarea). Con `jail: false`, directo, con una carpeta XDG propia.
   */
  private opencodeLaunch(project: string): OpencodeLaunch {
    if (this.o.config.opencode.jail) {
      const st = this.jail?.status()
      if (!this.jail || st?.kind !== "jailed") {
        const why = st && st.kind !== "jailed" && st.why ? ` (${st.why})` : ""
        throw new Error(`opencode runs inside chimp's sandbox, and the sandbox is not active${why}; install bubblewrap (sudo apt install bubblewrap), or set opencode.jail to false in config.json to run it without the sandbox`)
      }
      const j = this.jail.jail()
      return { launch: this.o.opencode?.launch ?? jailedLauncher(j, project), xdgDir: join(j.tmpDir, "opencode-xdg"), xdgInside: OPENCODE_XDG_INSIDE }
    }
    return { launch: this.o.opencode?.launch ?? directLauncher, ...privateXdg() }
  }

  /** Guarda la transcripción de un subagente junto a la sesión; si no se puede, solo avisa (el turno sigue). */
  private saveSubagentTranscript(callId: string, t: SubagentTranscript): void {
    try {
      this.o.sessions.saveSubagent(this.sessionId, callId, t)
    } catch (e) {
      this.info(`Could not save the subagent transcript: ${errMsg(e)}`, "warn")
    }
  }

  /** Las transcripciones guardadas de los subagentes de la sesión `id` (las tarjetas task de itemsFromMessages). */
  private subagentLoader(id: string): SubagentLoader {
    const dir = imagesDir()
    return (callId) => this.o.sessions.loadSubagent(id, callId, dir)
  }

  /**
   * La memoria del proyecto (memory.ts): AGENTS.md / CLAUDE.md de la raíz del proyecto a la carpeta actual y la global,
   * con el tope de tokens del motor local. Va con la nota de entorno del primer mensaje de cada conversación (nunca en
   * el prompt de sistema). Un error al leerla no impide arrancar: se sigue sin memoria y se avisa.
   */
  private async loadProjectMemory(project?: string): Promise<void> {
    try {
      let root = project
      if (root === undefined) {
        try {
          root = await projectRoot(this.o.cwd)
        } catch {
          root = this.o.cwd
        }
      }
      this.memoryRoot = root
      this.cloudMemory = null
      const home = this.o.memoryHome
      const paths = findMemoryFiles({
        cwd: this.o.cwd,
        projectRoot: root,
        home: home ?? root,
        configDir: this.o.memoryConfigDir ?? join(home ?? root, ".config", "chimp"),
        // sin HOME de memoria: solo la del proyecto
        global: home !== undefined,
      })
      const files = loadMemory(paths, { followImports: this.o.config.memory.followImports, home: home ?? root, projectRoot: root })
      this.memory = { files, ...fitMemory(files, { max: this.o.config.memory.localMaxTokens, measure: memoryTokens }) }
      if (this.memory.trimmed)
        this.info(`Project memory trimmed: ${this.memory.used} of ${this.memory.total} tokens (estimated); see /memory.`, "warn")
    } catch (e) {
      this.memory = null
      this.info(`Could not read the project memory (AGENTS.md / CLAUDE.md): ${errMsg(e)}`, "warn")
    }
  }

  /**
   * Las skills (Task 36, spec SP5 §10): descubre las de skills.extraDirs y las del proyecto y, con `memoryHome`, las de
   * ~/.config/chimp/skills y ~/.claude/skills (sin él ninguna prueba lee las del usuario). Avisa una vez de los problemas
   * y los choques de nombres. Con skills que el modelo puede usar, registra la herramienta skill y arma las listas: la de
   * la nube (1,500 tokens) y la local, que cabe en el preámbulo local (≤ 1,500 tokens con las herramientas; las pesadas
   * fuera); si en local no cabe ni un nombre, skill queda solo para la nube y el preámbulo local no cambia. Todo es
   * determinista (orden por nombre, sin fechas): el mismo proyecto con las mismas skills da el mismo prefijo local.
   */
  /** Descubre las skills (sin avisar nada todavía); null si no se pudieron leer (con el aviso). */
  private discoverAll(): ReturnType<typeof discoverSkills> | null {
    const project = this.memoryRoot ?? this.o.cwd
    const home = this.o.memoryHome
    const cfg = this.o.config.skills
    try {
      const roots = skillRoots({ home: home ?? project, configDir: this.o.memoryConfigDir ?? join(home ?? project, ".config", "chimp"), extraDirs: cfg.extraDirs, project })
      // sin HOME: ni ~/.config/chimp/skills ni ~/.claude/skills (solo extraDirs y las del proyecto)
      return discoverSkills(home === undefined ? roots.filter((r) => !r.source.startsWith("~/")) : roots, { disabled: cfg.disabled })
    } catch (e) {
      this.info(`Could not read the skills: ${errMsg(e)}`, "warn")
      return null
    }
  }

  /** Toma una lista de skills descubierta: la lista, sus raíces de solo lectura y lo que /skills muestra. Con `warn`, avisa
   * de los problemas y de los choques (los de carpetas y los de nombres con los comandos de chimp). */
  private applySkills(found: ReturnType<typeof discoverSkills>, warn: boolean): void {
    if (warn) {
      for (const p of found.problems) this.info(`Skills: ${p}`, "warn")
      for (const c of found.collisions) this.info(`Skills: "${c.name}" from ${c.ignored} is ignored; the one from ${c.kept} is used.`, "warn")
    }
    this.skills = found.skills
    this.skillCollisions = found.collisions
    this.skillProblems = found.problems
    if (warn) for (const c of this.registry.collisions()) this.info(`Skills: ${c}.`, "warn")
    // las raíces de solo lectura: las carpetas reales de las skills, salvo una que contenga HOME, la configuración o los
    // datos de chimp (una skill personal enlazada a ~ abriría ~/.ssh y secrets.json sin preguntar)
    let data = this.o.dataDir
    try {
      data ??= dataDir()
    } catch {
      // una ruta XDG inválida: sin esa guarda (las demás siguen)
    }
    const guarded = [this.o.memoryHome ?? homedir(), this.o.memoryConfigDir, data].filter((d): d is string => typeof d === "string" && d !== "")
    this.skillReadRoots = found.skills.map((s) => s.dir).filter((d) => d !== "/" && !guarded.some((g) => isInside(g, d)))
  }

  /**
   * Los comandos propios (Task 39): las carpetas de commandDirs; sin `memoryHome` ni ~/.config/chimp/commands ni
   * ~/.claude/commands (ninguna prueba lee los del usuario). null si no se pudieron leer (con el aviso).
   */
  private discoverCommandsAll(): ReturnType<typeof discoverCommandsReport> | null {
    const project = this.memoryRoot ?? this.o.cwd
    const home = this.o.memoryHome
    try {
      const dirs = commandDirs({ home: home ?? project, configDir: this.o.memoryConfigDir ?? join(home ?? project, ".config", "chimp"), project, extraSkillDirs: this.o.config.skills.extraDirs })
      // las dos primeras son las de HOME
      return discoverCommandsReport(home === undefined ? dirs.slice(2) : dirs)
    } catch (e) {
      this.info(`Could not read the custom commands: ${errMsg(e)}`, "warn")
      return null
    }
  }

  /** Toma la lista de comandos propios; con `warn`, avisa de lo que no se cargó y de los choques entre carpetas. */
  private applyCommands(found: ReturnType<typeof discoverCommandsReport>, warn: boolean): void {
    this.commands = found.commands
    this.commandCollisions = found.collisions
    this.commandProblems = found.problems
    if (!warn) return
    for (const p of found.problems) this.info(`Commands: ${p}`, "warn")
    for (const c of found.collisions) this.info(`Commands: /${c.name} from ${c.ignored} is ignored; the one from ${c.kept} is used.`, "warn")
  }

  /** Las skills activas de esta conversación, por nombre (determinista: el mismo conjunto da la misma nota y el mismo mensaje). */
  private activeSkillList(): Skill[] {
    return [...this.skillsActive]
      .sort()
      .map((n) => this.skills.find((s) => s.name === n))
      .filter((s): s is Skill => s !== undefined)
  }

  private loadSkills(): void {
    const project = this.memoryRoot ?? this.o.cwd
    const cfg = this.o.config.skills
    // `!` por permisos, allowed-tools (personales, solo el turno), skills.allow (solo de la configuración del usuario); el
    // cuerpo entregado se guarda para volver a adjuntarlo tras una compactación en la nube
    const prepare = skillPrepare({
      policy: this.policy,
      localMaxTokens: cfg.localMaxTokens,
      allow: cfg.allow,
      localActive: () => this.agent?.session.id === "local",
      requestCloud: () => this.agent?.requestCloud(),
      active: this.skillsActive,
    })
    this.prepareSkill = async (s, body, ctx) => {
      const r = await prepare(s, body, ctx)
      if (r.ok) this.skillBodies.set(s.name, r.body)
      return r
    }
    const found = this.discoverAll()
    if (!found) return
    this.applySkills(found, true)
    this.warnSkillPermissions(found.skills)
    if (!found.skills.some((s) => s.modelInvocable)) return
    const localMax = cfg.localMaxTokens
    const tool = makeSkillTool({
      // con el motor local, las pesadas no van en la lista; cargar una pregunta antes (confirmHeavy)
      skills: () => this.skills,
      projectDir: project,
      sessionId: () => this.sessionId,
      loaded: this.skillsLoaded,
      prepare: this.prepareSkill,
    })
    const registry = (local: boolean) =>
      new ToolRegistry([...this.baseTools, tool], { variant: "short", cloudOnly: local ? this.baseCloudOnly : [...this.baseCloudOnly, "skill"] })
    const preamble = (listing: string, withTool: boolean) => {
      const specs = registry(withTool).specs()
      return renderSystem(systemPrompt({ kind: "local", tools: specs.map((t) => t.name) }, listing), specs)
    }
    const fit = fitLocalSkills(this.skills, { localMaxTokens: localMax, maxChars: LOCAL_PREAMBLE_MAX_CHARS, preamble })
    this.tools = registry(fit.withTool)
    this.localSkillTool = fit.withTool
    this.localSkillsText = fit.listing.text
    this.cloudSkillsText = skillsListing(this.skills, { budgetTokens: CLOUD_LISTING_TOKENS, local: false, localMaxTokens: localMax }).text
    const { heavy, omitted } = fit.listing
    if (heavy.length > 0) this.info(`Skills larger than ${localMax} tokens are not listed for the local engine (loading one there asks first): ${heavy.join(", ")}.`)
    const light = this.skills.filter((s) => s.modelInvocable && !heavy.includes(s.name)).length
    if (!fit.withTool && light > 0) this.info("The skills list does not fit in the local engine's prompt: skills are used only with cloud models.")
    else if (omitted.length > 0) this.info(`The local engine's skills list has no room for: ${omitted.join(", ")} (cloud models see them).`)
  }

  /**
   * Avisos de permisos de las skills (Task 37, spec §10.5), una vez al arrancar: las allowed-tools de una skill del proyecto
   * no aprueban nada (un repositorio ajeno no puede pre-aprobar comandos); las de `Bash` de una personal que no se traducen
   * (equivaldrían a permitir cualquier comando); y las reglas inválidas de skills.allow.
   */
  private warnSkillPermissions(skills: Skill[]): void {
    for (const s of skills) {
      if (s.allowedTools.length === 0) continue
      if (s.scope !== "personal") {
        this.info(`Skills: the allowed-tools of the project skill ${s.name} are ignored (a repository cannot pre-approve tools; skills.allow in ~/.config/chimp/config.json can).`, "warn")
        continue
      }
      translateAllowedTools(s.allowedTools, s.dir, (entry, why) => {
        if (/^Bash\b/.test(entry.trim())) this.info(`Skills: ${s.name}: allowed-tools "${entry}" is ignored (${why}); it will ask as usual.`, "warn")
      })
    }
    for (const [name, rules] of Object.entries(this.o.config.skills.allow)) {
      const bad = rules.filter((r) => !validRule(r))
      if (bad.length > 0) this.info(`Skills: skills.allow of ${name} has invalid rules that are ignored: ${bad.join(", ")}.`, "warn")
      // skills.allow vale solo para una skill personal: la del proyecto que se llama igual no recibe esas reglas
      if (skills.some((s) => s.name === name && s.scope === "project"))
        this.info(`Skills: skills.allow of ${name} applies only to a personal skill; the project skill ${name} does not get those rules.`, "warn")
    }
  }

  // ---------- hooks (Task 41, spec SP5 §11) ----------

  /** trust.json (null: sin dónde guardarlo; los hooks ajenos nunca corren). */
  private trustStore(): TrustStore | null {
    const p = this.o.trustPath ?? (this.o.memoryConfigDir ? join(this.o.memoryConfigDir, "trust.json") : null)
    return p ? new TrustStore(p) : null
  }

  /** ¿La fuente corre? La del usuario siempre; las demás, con su JSON exacto confiado en trust.json. */
  private hookTrusted(s: HookSource, store = this.trustStore()): boolean {
    if (s.userOwned) return true
    try {
      return store?.isTrusted(s.path, sourceJson(s)) === true
    } catch {
      return false
    }
  }

  /**
   * Lee las fuentes de hooks (la raíz del proyecto ya resuelta; ~/.claude solo con `memoryHome`: ninguna prueba lee la
   * del usuario) y rehace la lista de los que corren. Con `warn`, avisa una vez por fuente sin confianza y de los
   * problemas de lectura.
   */
  private loadHooks(warn: boolean): void {
    try {
      this.hookSrc = hookSources({ config: this.o.config, project: this.memoryRoot ?? this.o.cwd, ...(this.o.memoryHome !== undefined ? { home: this.o.memoryHome } : {}) })
    } catch (e) {
      this.hookSrc = []
      this.info(`Could not read the hooks: ${errMsg(e)}`, "warn")
    }
    const store = this.trustStore()
    const specs: HookSpec[] = []
    for (const s of this.hookSrc) {
      const runs = this.hookTrusted(s, store)
      if (runs)
        specs.push(
          ...specsFrom(s.groups.PostToolUse, s.source),
          ...specsFrom(s.groups.Stop, s.source, "Stop"),
          ...specsFrom(s.groups.Notification ?? [], s.source, "Notification"),
        )
      if (!warn) continue
      for (const p of s.problems) this.info(`Hooks: ${p}`, "warn")
      const count = hookCount(s)
      if (!runs && count > 0 && !this.hookWarned.has(s.path)) {
        this.hookWarned.add(s.path)
        this.info(`Hooks in ${s.source} are not run until you review them with /hooks and run /hooks trust.`, "warn")
      }
    }
    this.hookSpecs = specs
  }

  /** Las líneas de los hooks de una fuente: evento, matcher (y paths) y comando, sin caracteres de control y acotados. */
  private hookLines(s: HookSource, max = 20): string[] {
    const clean = (t: string, n: number) => {
      const one = t.replace(/[\x00-\x1f\x7f-\x9f]+/g, " ").trim()
      return one.length > n ? `${one.slice(0, n - 1)}…` : one
    }
    const lines: string[] = []
    for (const ev of ["PostToolUse", "Stop", "Notification"] as const)
      for (const g of s.groups[ev] ?? []) {
        const when =
          ev === "Stop"
            ? "Stop"
            : ev === "Notification"
              ? `Notification ${clean(g.matcher || "*", 40)}`
              : `PostToolUse ${clean(g.matcher || "*", 40)}${g.paths?.length ? ` ${clean(g.paths.join(","), 40)}` : ""}`
        for (const h of g.hooks) lines.push(`    ${when}  ${clean(h.command, 100)}${h.timeout ? `  (${h.timeout} s)` : ""}`)
      }
    return lines.length > max ? [...lines.slice(0, max), `    … ${lines.length - max} more`] : lines
  }

  /** /hooks: cada fuente con su estado y sus hooks, los integrados y cómo confiar. */
  private hooksReport(): string {
    const store = this.trustStore()
    const out = ["Hooks"]
    if (this.hookSrc.length === 0) out.push("  None. Add them to hooks.PostToolUse / hooks.Stop / hooks.Notification in ~/.config/chimp/config.json (Claude Code format).")
    let waiting = 0
    for (const s of this.hookSrc) {
      const count = hookCount(s)
      const runs = this.hookTrusted(s, store)
      if (!runs && count > 0) waiting++
      out.push(`  ${s.source}  ${count === 0 ? "no usable hooks" : runs ? "trusted" : "waiting for /hooks trust"}`)
      out.push(...this.hookLines(s))
      for (const p of s.problems) out.push(`    ! ${p}`)
    }
    const b = this.o.config.hooks.builtin
    const ext = (v: boolean | "auto" | readonly unknown[]) => (v === "auto" ? "auto" : v === true ? "on" : v === false ? "off" : `custom (${v.length})`)
    out.push(`  Built-in: link-check ${b.linkCheck ? "on" : "off"} · verify ${ext(b.verify)} · format ${ext(b.format)} · impeccable ${ext(b.impeccable)}`)
    out.push(`  impeccable: ${this.impeccableWhy}`)
    if (!this.o.config.hooks.importClaude) out.push("  Claude Code settings (.claude/settings*.json) are not read: hooks.importClaude is off.")
    if (waiting > 0)
      out.push(
        store
          ? `  ${waiting === 1 ? "1 source" : `${waiting} sources`} waiting: review the commands, then /hooks trust (asked again if they change).`
          : "  Trust is not available in this run (no chimp configuration folder): those hooks do not run.",
      )
    return out.join("\n")
  }

  /** /hooks [trust]: listar, o confiar en las fuentes pendientes (con un diálogo que muestra sus comandos). */
  private async hooksCommand(arg: string): Promise<void> {
    // se vuelve a leer: lo que se muestra (y se confía) es lo que hay ahora en los archivos
    this.loadHooks(false)
    if (!arg) {
      // impeccable también se revisa otra vez (la skill, .impeccable/config.json, el saludo)
      await this.refreshImpeccable()
      this.info(this.hooksReport())
      return
    }
    const words = arg.trim().split(/\s+/)
    if (words[0]!.toLowerCase() === "impeccable" && words.length <= 2) {
      await this.impeccableCommand((words[1] ?? "").toLowerCase())
      return
    }
    if (arg.toLowerCase() !== "trust") {
      this.info(`Unknown argument "${looksSecret(arg) ? "<argument hidden>" : arg}". Use /hooks to list the hooks, /hooks trust to run the ones waiting for trust or /hooks impeccable on|off.`, "warn")
      return
    }
    const store = this.trustStore()
    const pending = this.hookSrc.filter((s) => hookCount(s) > 0 && !this.hookTrusted(s, store))
    if (pending.length === 0) {
      this.info("No hooks are waiting for trust.")
      return
    }
    if (!store) {
      this.info("Trust is not available in this run (no chimp configuration folder): the hooks of the project and of Claude Code do not run.", "warn")
      return
    }
    // la huella es la del JSON que se muestra: si el archivo cambia después, se pregunta otra vez
    const snapshot = pending.map((s) => ({ s, json: sourceJson(s) }))
    const k = await this.choose({
      title: "Run these hooks?",
      lines: [
        // la ruta exacta del archivo que se confía (el nombre corto "<project>/…" no dice de qué proyecto)
        ...pending.flatMap((s) => [s.path.replace(/[\x00-\x1f\x7f-\x9f]/g, "?"), ...this.hookLines(s, 8).map((l) => l.slice(2))]),
        "They run as shell commands with your user after tools and answers. Saved by their exact content: any change asks again.",
      ],
      options: [
        { key: "y", label: "yes, run them" },
        { key: "n", label: "no", highlight: true },
      ],
    })
    if (k !== "y") {
      this.info("Hooks not trusted: they stay off.")
      return
    }
    try {
      for (const { s, json } of snapshot) store.trust(s.path, json)
    } catch (e) {
      this.info(`Could not save the trust: ${errMsg(e)}`, "error")
      return
    }
    this.loadHooks(false)
    this.info(`Trusted: ${pending.map((s) => s.source).join(", ")}. Their hooks run from now on.`)
  }

  /**
   * Revisa impeccable (Task 46) y enciende o apaga su guardia: la skill llamada impeccable que ganó el descubrimiento (las
   * personales van primero; una del proyecto no corre), hooks.builtin.impeccable, .impeccable/config.json y el saludo.
   */
  private async refreshImpeccable(): Promise<void> {
    const seq = ++this.impeccableSeq
    let st: ImpeccableStatus
    try {
      st = await impeccableStatus({
        skill: this.skills.find((s) => s.name === "impeccable"),
        project: this.memoryRoot ?? this.o.cwd,
        setting: this.o.config.hooks.builtin.impeccable,
        providers: this.o.config.providers ?? {},
      })
    } catch (e) {
      st = { active: false, why: `could not be checked: ${errMsg(e)}`, exts: [] }
    }
    if (seq !== this.impeccableSeq) return
    this.impeccableWhy = st.why
    this.impeccableTarget = st.active && st.launcher ? { launcher: st.launcher, exts: st.exts } : null
    this.impeccable?.set(this.impeccableTarget)
  }

  /** /hooks impeccable [on|off]: el estado, o encenderlo/apagarlo (hooks.builtin.impeccable en la configuración del usuario). */
  private async impeccableCommand(v: string): Promise<void> {
    if (v !== "" && v !== "on" && v !== "off") {
      this.info(`Unknown argument "${looksSecret(v) ? "<argument hidden>" : v}". Use /hooks impeccable on or /hooks impeccable off.`, "warn")
      return
    }
    if (v !== "") {
      const on = v === "on"
      this.o.config.hooks = { ...this.o.config.hooks, builtin: { ...this.o.config.hooks.builtin, impeccable: on } }
      try {
        this.o.saveConfigPatch?.({ hooks: { builtin: { impeccable: on } } } as never)
      } catch (e) {
        this.info(`impeccable is ${v} for this session, but it could not be saved: ${errMsg(e)}`, "warn")
      }
    }
    await this.refreshImpeccable()
    this.info(`impeccable: ${this.impeccableWhy}`)
  }

  /** Las skills de la conversación anterior ya no están en esta (/clear, /resume): sus skills.allow dejan de valer. */
  private forgetActiveSkills(): void {
    for (const n of this.skillsActive) this.policy.setSkillRules(n, null)
    this.skillsActive.clear()
    this.skillBodies.clear()
  }

  /**
   * /skills reload (Decisión 12): vuelve a descubrir las skills. La herramienta skill, `/nombre` y la lista de la nube usan la
   * lista nueva desde ya; el prompt local (su lista es parte del prefijo en la caché) la toma en la siguiente conversación.
   * El juego de herramientas no cambia a media corrida: si antes no había ninguna skill que el modelo pudiera cargar, la
   * herramienta skill llega al reiniciar chimp.
   */
  private reloadSkills(): void {
    // los comandos propios también (antes de las skills: el aviso de choques de nombres ya ve los nuevos)
    const cmds = this.discoverCommandsAll()
    if (cmds) {
      const was = new Set(this.commands.map((c) => c.name))
      this.applyCommands(cmds, true)
      const added = cmds.commands.filter((c) => !was.has(c.name)).map((c) => c.name)
      const gone = [...was].filter((n) => !cmds.commands.some((c) => c.name === n))
      const delta = [added.length ? `new: ${added.join(", ")}` : "", gone.length ? `gone: ${gone.join(", ")}` : ""].filter(Boolean).join("; ")
      if (cmds.commands.length > 0 || delta) this.info(`${cmds.commands.length} custom command${cmds.commands.length === 1 ? "" : "s"}${delta ? ` (${delta})` : ""}.`)
    }
    const found = this.discoverAll()
    if (!found) return
    const before = new Set(this.skills.map((s) => s.name))
    this.applySkills(found, true)
    this.warnSkillPermissions(found.skills)
    // impeccable puede haber llegado o desaparecido
    void this.refreshImpeccable()
    // las activas que ya no están dejan de valer (sus skills.allow también)
    for (const n of [...this.skillsActive])
      if (!found.skills.some((s) => s.name === n)) {
        this.skillsActive.delete(n)
        this.skillBodies.delete(n)
        this.policy.setSkillRules(n, null)
      }
    const localMax = this.o.config.skills.localMaxTokens
    const hasTool = this.tools.get("skill") !== undefined
    this.cloudSkillsText = hasTool ? skillsListing(this.skills, { budgetTokens: CLOUD_LISTING_TOKENS, local: false, localMaxTokens: localMax }).text : ""
    if (hasTool && this.localSkillTool) {
      // la lista local con el mismo juego de herramientas: lo que quepa en el tope duro del preámbulo
      const specs = this.tools.specs()
      const room = LOCAL_PREAMBLE_MAX_CHARS - renderSystem(systemPrompt({ kind: "local", tools: specs.map((t) => t.name) }, ""), specs).length - 2
      this.localSkillsText = skillsListing(this.skills, { budgetTokens: LOCAL_LISTING_TOKENS, local: true, localMaxTokens: localMax, maxChars: Math.max(0, room) }).text
      this.agent?.local.setNextSystem(systemPrompt({ kind: "local", tools: specs.map((t) => t.name) }, this.localSkillsText))
    }
    const added = found.skills.filter((s) => !before.has(s.name)).map((s) => s.name)
    const removed = [...before].filter((n) => !found.skills.some((s) => s.name === n))
    const delta = [added.length ? `new: ${added.join(", ")}` : "", removed.length ? `gone: ${removed.join(", ")}` : ""].filter(Boolean).join("; ")
    this.info(`${found.skills.length} skill${found.skills.length === 1 ? "" : "s"}${delta ? ` (${delta})` : ""}.`)
    if (!hasTool && found.skills.some((s) => s.modelInvocable)) this.info("The model gets the skill tool when chimp starts again; /<name> works now.")
    if (this.agent?.session.id === "local") this.info("Skills reloaded; the local engine uses the new list from the next conversation (/clear).")
    else this.info("Skills reloaded; cloud models use the new list from the next message.")
  }

  /**
   * Una skill pesada con el motor local (spec §10.7): cargarla, pasar la tarea a la nube (solo si el nivel no es local y hay
   * un modelo de la nube) o cancelar. Esc o chimp saliendo: cancelar.
   */
  private async confirmHeavy(skill: string, tokens: number, signal?: AbortSignal): Promise<"load" | "cloud" | "cancel"> {
    const cloudOk = this.level !== "local" && this.router?.hasCloud() === true && this.router.pin !== "local"
    const k = await this.choose(
      {
        title: `Load the skill ${skill}?`,
        lines: [`It costs about ${tokens} tokens (about ${Math.ceil(tokens / 7 / 60)} min of reading on the local engine).`],
        options: [{ key: "l", label: "load it" }, ...(cloudOk ? [{ key: "c", label: "move this task to the cloud" }] : []), { key: "x", label: "cancel", highlight: true }],
      },
      signal,
    )
    return k === "l" ? "load" : k === "c" && cloudOk ? "cloud" : "cancel"
  }

  /** El nivel de privacidad vigente ("local" hasta que se resuelve). */
  private get level(): PrivacyLevel {
    return this.privacy.level
  }

  // ---------- privacidad y consentimiento ----------

  /**
   * El nivel de privacidad de esta corrida (privacy.ts resolvePrivacy con la raíz del proyecto): el que trae main.tsx o
   * el de `config.privacy`; con "ask", el diálogo (una vez por proyecto: la respuesta se guarda en privacy.projects).
   * Termina con el evento `privacy` que dibuja la insignia de la cabecera.
   */
  private async settlePrivacy(known: (asking: boolean) => void = () => {}): Promise<void> {
    try {
      let root = this.o.cwd
      try {
        root = await projectRoot(this.o.cwd)
      } catch {
        // sin raíz: la carpeta de trabajo
      }
      this.projectRootPath = root
      let ask = this.o.privacyAsk ?? null
      if (!this.o.privacy) {
        const r = resolvePrivacy(this.o.config.privacy, root)
        if (r.level === "ask") ask = r
        else this.privacy.set(r.level, r.source)
      }
      // el nivel ya se sabe (con "ask", local hasta la respuesta): start() decide si carga el motor
      known(ask !== null)
      if (ask) await this.askPrivacyLevel(root, ask)
    } catch (e) {
      // nunca más abierto que local si algo falla al resolverlo
      this.privacy.set("local", "local after an error resolving the privacy level")
      this.info(`Could not resolve the privacy level (${errMsg(e)}): local for this session.`, "warn")
      known(false)
    }
    this.store.dispatch({ type: "privacy", level: this.privacy.level, seenBy: "local" })
  }

  /** El diálogo del nivel ("ask" y el proyecto sin nivel): local resaltado; Esc o sin terminal, local sin guardar. Un
   * nivel del propio repositorio (.chimp/config.json) endurece la respuesta. */
  private async askPrivacyLevel(root: string, r: PrivacyResolution): Promise<void> {
    const repoLine = r.repo ? [`This repository's .chimp/config.json allows at most ${r.repo}: a looser answer is hardened to it.`] : []
    const k = this.o.interactive
      ? await this.choose({
          title: "Privacy level for this project",
          lines: [
            root,
            "local     only the local engine: chimp sends nothing to model providers (commands you approve can still use the network)",
            "no-train  providers that do not train on it: " + providersAllowed("no-train").join(", "),
            "any       also NVIDIA build (records data, evaluation only) and free Gemini (trains)",
            ...repoLine,
            "Saved for this project in ~/.config/chimp/config.json; change it later with /privacy.",
          ],
          options: [
            { key: "l", label: "local", highlight: true },
            { key: "n", label: "no-train" },
            { key: "a", label: "any" },
          ],
        })
      : null
    const chosen: PrivacyLevel = k === "n" ? "no-train" : k === "a" ? "any" : "local"
    const level = r.repo ? harden(chosen, r.repo) : chosen
    const source =
      k === null
        ? this.o.interactive
          ? "this session (not saved)"
          : "privacy.default (ask; no terminal to ask: local for this session, not saved)"
        : level !== chosen
          ? `<project>/.chimp/config.json (hardens the config: "${root}")`
          : `config: "${root}"`
    this.privacy.set(level, source)
    if (k === null) return
    try {
      this.o.saveConfigPatch?.({ privacy: { projects: { [root]: chosen } } } as never)
    } catch (e) {
      this.info(`Privacy level ${level} is on for this session, but it could not be saved: ${errMsg(e)}`, "warn")
    }
  }

  /**
   * Abre un diálogo de opciones y espera la tecla (null = Esc o chimp saliendo). Con otro diálogo abierto, este espera en
   * la cola (en orden de llegada) y se muestra cuando aquel se contesta: un diálogo nunca cancela a otro.
   */
  choose(req: Omit<ChoiceRequest, "id">, signal?: AbortSignal): Promise<string | null> {
    if (this.exiting || signal?.aborted) return Promise.resolve(null)
    return new Promise((resolve) => {
      const id = `choice-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
      this.choices.push({ id, req: { ...req, id }, resolve })
      if (this.choices.length === 1) {
        this.store.dispatch({ type: "choice", request: this.choices[0]!.req })
        // un diálogo que se abre a mitad de un turno largo: el aviso de espera (app/notify.ts)
        this.notifier.waiting(req.title)
      }
      // `signal` (p. ej. el Esc del turno): el diálogo se quita sin respuesta (abierto o en la cola)
      signal?.addEventListener(
        "abort",
        () => {
          const i = this.choices.findIndex((c) => c.id === id)
          if (i < 0) return
          this.choices.splice(i, 1)
          if (i === 0) this.store.dispatch({ type: "choice", request: this.choices[0]?.req ?? null })
          resolve(null)
        },
        { once: true },
      )
    })
  }

  /** La respuesta del diálogo de opciones: solo cuenta para el abierto (una respuesta vieja se ignora); abre el siguiente. */
  answerChoice(id: string, key: string | null): void {
    const open = this.choices[0]
    if (!open || open.id !== id) return
    this.notifier.attended()
    this.choices.shift()
    this.store.dispatch({ type: "choice", request: this.choices[0]?.req ?? null })
    open.resolve(key)
  }

  /** Cierra el diálogo abierto y los de la cola sin respuesta (null): arranque fallido o chimp saliendo. */
  private cancelChoices(): void {
    const all = this.choices
    if (!all.length) return
    this.choices = []
    this.store.dispatch({ type: "choice", request: null })
    for (const c of all) c.resolve(null)
  }

  /**
   * El diálogo de consentimiento de un proveedor (la primera vez que los datos irían a él, o /model con un "no"
   * guardado). Guarda la respuesta en consent.json (vale para todos los proyectos); null: Esc, nada se guarda. Las
   * peticiones simultáneas por el mismo proveedor comparten un solo diálogo y su respuesta.
   */
  askConsent(provider: string): Promise<boolean | null> {
    const asking = this.consentAsks.get(provider)
    if (asking) return asking
    const p = this.askConsentOnce(provider).finally(() => {
      if (this.consentAsks.get(provider) === p) this.consentAsks.delete(provider)
    })
    this.consentAsks.set(provider, p)
    return p
  }

  private async askConsentOnce(provider: string): Promise<boolean | null> {
    const t = PROVIDER_TERMS[provider] ?? { line: `${provider} is a custom provider; its data policy is the one declared in config.json.`, url: "" }
    const k = await this.choose({
      title: `Send conversations and files to ${provider}? (all projects)`,
      lines: [t.line, t.url, `The answer is saved for every project; /privacy consent ${provider} off withdraws it.`].filter(Boolean),
      options: [
        // "s" (sí) también contesta que sí: la tecla de la spec §7.4
        { key: "y", label: "yes (always)", alias: ["s"] },
        { key: "n", label: "no (exclude it; reversible with /privacy)" },
      ],
    })
    if (k === null) return null
    const yes = k === "y" || k === "s"
    try {
      this.o.consent?.set(provider, yes)
    } catch (e) {
      this.info(`Could not save the consent for ${provider}: ${errMsg(e)}`, "warn")
    }
    // un "no" anterior (o un Esc) dejó sus modelos fuera en esta sesión: con el sí vuelven a ser candidatos
    if (yes) this.routerState?.clearDisabled(["privacy", "consent"], provider)
    return yes
  }

  /** /privacy: el nivel, su origen y quién ve los datos; cambiarlo (aflojar pregunta); el consentimiento global. */
  private async privacyCommand(arg: string): Promise<void> {
    const pv = this.privacy
    const root = this.projectRootPath
    if (!arg) {
      const who = pv.level === "local" ? "nobody: only the local engine" : providersAllowed(pv.level).join(", ")
      const consents = Object.entries(this.o.consent?.all() ?? {}).map(([p, y]) => `${p}: ${y ? "yes" : "no"}`).join(", ") || "none yet"
      const repo = readRepoLevel(root)
      const lines = [
        `Privacy level: ${pv.level} (from ${pv.source})`,
        `Who can see this project's data: ${who}`,
        `Provider consent (all projects): ${consents}`,
        ...(repo ? [`This repository's .chimp/config.json allows at most ${repo}.`] : []),
        pv.level !== "local"
          ? "Note: commands you approve still see your environment (minus API keys); the privacy level does not sandbox bash."
          : `Note: chimp sends nothing to model providers; commands you approve can still use the network${this.o.config.web?.inLocal ? ", and so can web_fetch and web_search (web.inLocal is on)" : ""} (the privacy level does not sandbox bash).`,
        "Change it with /privacy local | no-train | any; consent with /privacy consent <provider|all> [on|off].",
      ]
      this.info(lines.join("\n"))
      return
    }
    const cm = /^consent\s+(\S+)(?:\s+(on|off))?$/i.exec(arg)
    if (cm) {
      // consentimiento global (consent.json vale para todos los proyectos): "all" o un proveedor; "off" lo retira
      const target = cm[1]!.toLowerCase()
      const yes = (cm[2] ?? "on").toLowerCase() !== "off"
      const known = consentProviders(this.o.config.providers ?? {})
      if (target !== "all" && !known.includes(target)) {
        this.info(`Unknown provider "${looksSecret(cm[1]!) ? "<argument hidden>" : cm[1]}". Known: ${known.join(", ")} (or all).`, "warn")
        return
      }
      if (!this.o.consent) {
        this.info("Provider consent is not available in this run.", "warn")
        return
      }
      const ids = target === "all" ? known : [target]
      try {
        for (const p of ids) this.o.consent.set(p, yes)
      } catch (e) {
        this.info(`Could not save the consent: ${errMsg(e)}`, "error")
        return
      }
      // lo deshabilitado por privacidad o consentimiento en esta sesión se vuelve a evaluar con la respuesta nueva
      for (const p of ids) this.routerState?.clearDisabled(["privacy", "consent"], p)
      if (yes) this.refreshProviderLists()
      this.info(
        target === "all"
          ? yes
            ? `Consent recorded for: ${ids.join(", ")} (all projects; /privacy consent <provider> off to withdraw).`
            : `Consent withdrawn for: ${ids.join(", ")} (all projects).`
          : `Consent for ${target}: ${yes ? "yes" : "no"} (all projects).`,
      )
      return
    }
    const next = arg.toLowerCase() as PrivacyLevel
    if (!["local", "no-train", "any"].includes(next)) {
      this.info("Usage: /privacy [local | no-train | any] or /privacy consent <provider|all> [on|off]", "warn")
      return
    }
    const RANKS: Record<PrivacyLevel, number> = { local: 0, "no-train": 1, any: 2 }
    const prev = pv.level
    if (RANKS[next] > RANKS[prev]) {
      // solo los proveedores nuevos: "openrouter (data_collection: deny)" ya estaba en no-train (en any cambia su filtro)
      const id = (p: string) => p.replace(/\s*\(.*\)$/, "")
      const before = providersAllowed(prev)
      const added = providersAllowed(next).filter((p) => !before.some((b) => id(b) === id(p)))
      const widened = providersAllowed(next).filter((p) => before.some((b) => id(b) === id(p) && b !== p))
      const k = await this.choose({
        title: `Loosen the privacy level to ${next}?`,
        lines: [
          `This sends the project's data to: ${added.join(", ")}.`,
          ...widened.map((p) => `${p} (already allowed) is no longer limited to data_collection: deny; its free endpoints may log or train.`),
          "What was already sent stays sent.",
          root,
        ],
        options: [
          { key: "y", label: "yes" },
          { key: "n", label: "no", highlight: true },
        ],
      })
      if (k !== "y") {
        this.info("Privacy level unchanged.")
        return
      }
    }
    // el repositorio solo endurece: lo guardado es lo que pidió el usuario; lo vigente, lo más estricto de los dos
    const repo = readRepoLevel(root)
    const level = repo ? harden(next, repo) : next
    pv.set(level, level !== next ? `<project>/.chimp/config.json (hardens the config: "${root}")` : `config: "${root}"`)
    // otro nivel: lo que se negó por privacidad o consentimiento se vuelve a evaluar (el filtro por nivel va primero)
    this.routerState?.clearDisabled(["privacy", "consent"])
    let saved = true
    try {
      this.o.saveConfigPatch?.({ privacy: { projects: { [root]: next } } } as never)
    } catch (e) {
      saved = false
      this.info(`Privacy level ${level} is on for this session, but it could not be saved: ${errMsg(e)}`, "warn")
    }
    const t = this.cloudTarget()
    this.store.dispatch({ type: "privacy", level, seenBy: t ? t.provider : "local" })
    // otro nivel, otras cadenas: las listas (si ahora se puede salir a la red) y la línea de cuotas
    this.refreshProviderLists()
    this.publishQuota()
    const capped = level !== next ? ` (this repository's .chimp/config.json caps it at ${repo})` : ""
    // endurecer no recupera nada (spec §7.3): la UI lo dice
    const sent = RANKS[level] < RANKS[prev] ? " What was already sent stays sent." : ""
    const policy = t ? (this.providers?.get(t.provider)?.dataPolicy(t.model) ?? "trains") : "trains"
    const blocked = t && (level === "local" || !levelAllows(level, policy)) ? `\n${t.provider} · ${t.model} is not allowed at this level: its requests are refused; /model local goes back to the local engine.` : ""
    if (saved) this.info(`Privacy level: ${level}${capped} for ${root}; it applies from the next request.${sent}${blocked}`, blocked ? "warn" : "info")
  }

  /**
   * El ruteo de esta corrida (spec §8.4–§8.6): router.json en la carpeta de datos, el limitador sembrado con el RPM de
   * cada perfil, el consentimiento guardado (sin respuesta todavía no salta: egress pregunta), el motor local como
   * respaldo solo si ya está cargado, y el `pin` de la configuración (routing.pin) al arrancar.
   */
  private makeRouter(set: ProviderSet): Router {
    const path = this.o.dataDir ? join(this.o.dataDir, "router.json") : routerStatePath()
    const state = new RouterState({ path, now: Date.now })
    this.routerState = state
    const profiles = profilesFor(this.o.config)
    const limiter = new Limiter(Date.now)
    this.limiter = limiter
    const deps: RouteDeps = {
      set,
      state,
      limiter,
      // el uso de la sesión por modelo (/usage)
      onResult: (c, res) => {
        const u = this.sessionUsage.get(c.ref) ?? { requests: 0, prompt: 0, completion: 0 }
        u.requests++
        u.prompt += res.usage?.prompt ?? 0
        u.completion += res.usage?.completion ?? 0
        this.sessionUsage.set(c.ref, u)
      },
      level: () => this.level,
      chains: () => this.o.config.routing.chains,
      consent: (p) => this.o.consent?.get(p),
      // motor perezoso: también sin cargar todavía (lo carga ensureEngine al delegar), salvo "never" o tras una carga fallida
      localReady: () => this.localAvailable(),
      now: Date.now,
      sleep: abortableSleep,
      random: Math.random,
      maxAttempts: this.o.config.routing.maxAttempts,
      maxWaitMs: this.o.config.routing.maxWaitMs,
      emit: (e) => this.onAgentEvent(e),
      vision: (p, m) => set.get(p)?.models().find((x) => x.id === m)?.vision ?? this.o.catalog?.info(p, m)?.vision === true,
      rpm: (p) => (Object.hasOwn(profiles, p) ? profiles[p]!.limits.rpm : undefined),
      compactAt: () => this.o.config.routing.cloudCompactAtTokens,
    }
    // los subagentes arman su Router sobre estas mismas dependencias (spec SP6 §4.2)
    this.routeDeps = deps
    const r = new Router(deps)
    r.pin = this.o.config.routing.pin
    this.router = r
    return r
  }

  /**
   * Las listas /models de los proveedores con llave (una vez, en segundo plano; caché de 6 h con modelsCacheDir) y la
   * cuota diaria de /key (OpenRouter). Nunca en el nivel local (egress tampoco lo dejaría) ni para un proveedor con un "no"
   * guardado. Sin las listas, el filtro por lista no aplica y "openrouter:*" no da ningún modelo. Al llegar, se redibuja
   * la línea de cuotas.
   */
  private refreshProviderLists(): void {
    const set = this.providers
    if (!set || this.level === "local" || this.exiting) return
    const signal = this.startAbort.signal
    for (const id of set.enabledIds()) {
      const p = set.get(id)
      if (!p || this.listsAsked.has(id) || this.o.consent?.get(id) === false) continue
      this.listsAsked.add(id)
      const fail = (what: string) => (e: unknown) => {
        // se vuelve a intentar con el siguiente cambio de nivel o de consentimiento
        this.listsAsked.delete(id)
        this.o.debugLog?.(`${what}: ${id}: ${errMsg(e)}`)
      }
      if (!p.models().length) p.loadModels(signal).then(() => {}, fail("models"))
      p.keyInfo(signal).then((k) => {
        if (k.rpdLimit === undefined && k.rpdRemaining === undefined) return
        this.keyInfos[id] = { ...k, at: this.dayRequestsOf(id) }
        this.publishQuota()
      }, fail("key"))
    }
  }

  /** Las peticiones de hoy (telemetría) de un proveedor: para descontar de lo que dijo /key las que se hicieron después. */
  private dayRequestsOf(provider: string): number {
    const day = new Date().toISOString().slice(0, 10)
    let n = 0
    for (const [ref, t] of this.routerState?.all() ?? []) if (ref.startsWith(`${provider}:`) && t.day === day) n += t.dayRequests
    return n
  }

  /** Lo que dijo /key de cada proveedor, con lo restante al día: menos las peticiones hechas desde que se preguntó. */
  private keyInfo(): KeyInfo {
    const out: KeyInfo = {}
    for (const [p, k] of Object.entries(this.keyInfos)) {
      const used = Math.max(0, this.dayRequestsOf(p) - k.at)
      out[p] = { ...(k.rpdLimit !== undefined ? { rpdLimit: k.rpdLimit } : {}), ...(k.rpdRemaining !== undefined ? { rpdRemaining: Math.max(0, k.rpdRemaining - used) } : {}) }
    }
    return out
  }

  /** Las referencias de las cadenas de `levels` (todas las clases, sin repetir), con los comodines expandidos con las
   * listas /models que ya se tengan, y el pin si no está en ellas. */
  private chainRefs(levels: PrivacyLevel[]): string[] {
    const out: string[] = []
    const add = (r: string) => {
      if (!out.includes(r)) out.push(r)
    }
    const chains = this.o.config.routing.chains
    for (const level of levels)
      for (const cls of ["heavy", "fast", "aux", "vision"] as const)
        for (const r of expandChain(cls, level, chains)) {
          const m = /^([a-z0-9-]+):\*(vision)?$/.exec(r)
          if (!m) {
            add(r)
            continue
          }
          for (const x of this.providers?.get(m[1]!)?.models() ?? []) if (m[2] ? x.vision : x.tools) add(`${m[1]}:${x.id}`)
        }
    const pin = this.router?.pin
    if (pin && pin !== "local") add(pin)
    return out
  }

  /** La línea de cuotas de la fila de estado (tras cada turno y al llegar /key); vacía en el nivel local. */
  private publishQuota(): void {
    const state = this.routerState
    const limiter = this.limiter
    if (!state || !limiter) return
    const text = this.level === "local" ? "" : quotaLine({ limiter, refs: this.chainRefs([this.level]), state, keyInfo: this.keyInfo(), now: Date.now() })
    if ((this.store.getState().quotas["*"] ?? "") !== text) this.store.dispatch({ type: "quota", provider: "*", text })
  }

  /** /usage: lo de la sesión y del día por proveedor, la telemetría por modelo y lo que queda de cada cuota. */
  private usageReport(): string {
    const state = this.routerState
    if (!state) return "Usage: this run has no cloud providers (the local engine has no quota)."
    return usageText({
      state,
      session: this.sessionUsage,
      keyInfo: this.keyInfo(),
      ...(this.limiter ? { limiter: this.limiter } : {}),
      refs: this.chainRefs([this.level]),
      now: Date.now(),
    })
  }

  /** Cómo se describe el modelo activo ("auto (last: groq:qwen/qwen3.8-27b)", "nvidia:x (pinned)", "local"). */
  private activeModel(): string {
    const pin = this.router?.pin ?? null
    const last = this.cloudTarget()
    if (pin !== null && pin !== "local") return `${pin} (pinned)`
    if (this.router && pin === null && this.level !== "local") return `auto${last ? ` (last: ${last.provider}:${last.model})` : ""}`
    return "local (Qwen3-30B-A3B)"
  }

  /** El selector de modelo (/model sin argumento): auto, local y los modelos de las cadenas con su estado. */
  private openPicker(): void {
    const set = this.providers
    const state = this.routerState
    const pin = this.router?.pin ?? null
    const current = pin === "local" || !this.router ? "local" : (pin ?? "auto")
    const levels: PrivacyLevel[] = [this.level, ...(["any", "no-train"] as const).filter((l) => l !== this.level)]
    const now = Date.now()
    const engineReady = this.engine?.alive === true
    const loading = this.engineLoading !== null
    let items: PickerItem[] = set && state
      ? pickerItems({
          set,
          state,
          level: this.level,
          consent: (p) => this.o.consent?.get(p),
          refs: this.chainRefs(levels),
          localReady: engineReady,
          localLoading: loading,
          now,
          compactAt: this.o.config.routing.cloudCompactAtTokens,
        })
      : [{ ref: "local", provider: "local", model: LOCAL_ITEM_MODEL, status: engineReady ? "ok" : loading ? "loading…" : "not loaded (loads on select)", context: 32768, window: 32768, vision: false, tools: true, selectable: true }]
    if (this.o.config.engine.start === "never" && !engineReady && items[0]?.ref === "local") items[0] = { ...items[0], status: "off (loads on select)" }
    if (this.router) {
      const auto: PickerItem = {
        ref: "auto",
        provider: "auto",
        model: this.level === "local" ? "local level: the local engine answers" : "first available model for each task",
        status: this.level === "local" ? "local only" : this.router.hasCloud() || pin !== null ? "on" : "no cloud model",
        context: 0,
        vision: false,
        tools: true,
        selectable: true,
      }
      items = [auto, ...items]
    }
    items = groupItems(items)
    // una nota por proveedor en su encabezado: sin llave (y cómo ponerla), sin consentimiento, o lo que queda de su cuota
    // y de dónde viene la llave (describe() nunca muestra la llave)
    const notes: Record<string, string> = {}
    const keyInfo = this.keyInfo()
    for (const p of new Set(items.map((i) => i.provider))) {
      if (p === "auto" || p === "local") continue
      const source = this.o.secrets?.describe(p)
      if (!set?.get(p)) notes[p] = source && source.startsWith("no key") ? source : `no key · chimp --set-key ${p}`
      else if (this.o.consent?.get(p) === false) notes[p] = `no consent · /privacy consent ${p} on`
      else {
        const q = state && this.limiter ? quotaLine({ limiter: this.limiter, refs: items.filter((i) => i.provider === p).map((i) => i.ref), state, keyInfo, now }) : ""
        const left = q ? q.slice(p.length + 1).replace(/ today$/, " left today").replace(/ rpm$/, " rpm left") : ""
        const note = [left, source ?? ""].filter(Boolean).join(" · ")
        if (note) notes[p] = note
      }
    }
    const at = items.findIndex((i) => i.ref === current && i.selectable)
    const selected = at >= 0 ? at : Math.max(0, items.findIndex((i) => i.selectable))
    this.store.dispatch({ type: "picker", picker: { items, selected, current, active: this.activeModel(), level: this.level, notes } })
  }

  /** Lo elegido en el selector: lo mismo que /model <ref>, /model auto o /model local; null (Esc) solo lo cierra. */
  pickModel(ref: string | "auto" | null): void {
    if (!this.store.getState().picker) return
    this.store.dispatch({ type: "picker", picker: null })
    if (ref === null || this.exiting) return
    void this.modelCommand(ref)
  }

  /** Guarda router.json (al terminar cada turno). Un error no interrumpe nada: va al log de depuración. */
  private saveRouterState(): void {
    try {
      this.routerState?.save()
    } catch (e) {
      this.o.debugLog?.(`router: could not save router.json: ${errMsg(e)}`)
    }
  }

  /** ¿La sesión activa es la de la nube? */
  private cloudActive(): boolean {
    return this.cloud !== null && this.agent !== null && this.agent.session === this.cloud
  }

  /** El modelo de la nube de la sesión activa (el que contestó el último paso, o el fijado); null con el motor local. */
  private cloudTarget(): { provider: string; model: string } | null {
    if (!this.cloudActive()) return null
    const c = this.cloud!.lastCandidate
    return c ? { provider: c.provider, model: c.model } : null
  }

  /** La memoria con el tope de la nube (memory.cloudMaxBytes, medido en bytes UTF-8 del bloque). */
  private cloudMemoryFit(): { text: string; used: number; total: number; trimmed: boolean } {
    if (!this.cloudMemory) {
      const files = this.memory?.files ?? []
      this.cloudMemory = fitMemory(files, { max: this.o.config.memory.cloudMaxBytes, measure: (s) => Buffer.byteLength(memoryBlock(s)) })
    }
    return this.cloudMemory
  }
  private cloudMemoryText(): string {
    return this.cloudMemoryFit().text
  }

  /** /memory: qué archivos, cuántos tokens y a quién se mandan. */
  private memoryReport(): string {
    const m = this.memory
    if (!m || m.files.length === 0) return "No project memory: create AGENTS.md (or CLAUDE.md) in the project, or ~/.config/chimp/AGENTS.md."
    const t = this.cloudTarget()
    const c = t ? this.cloudMemoryFit() : null
    return [
      t && c
        ? `Project memory (${c.used} of ${c.total} bytes${c.trimmed ? ", trimmed" : ""}); sent to: ${t.provider} (${t.model})`
        : `Project memory (${m.used} of ${m.total} tokens, estimated${m.trimmed ? ", trimmed" : ""}); sent to: local engine`,
      ...m.files.map((f) => `  ${f.label}  ${Buffer.byteLength(f.text)} bytes`),
      "It goes with the first message of each conversation; changes to these files apply the next time chimp starts.",
      "@imports are " + (this.o.config.memory.followImports ? "followed (depth 3; from project files only inside the project)." : "not followed (memory.followImports)."),
    ].join("\n")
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

  /**
   * Limpieza de respaldos viejos (spec §14.1), una vez al arrancar y en segundo plano (nunca bloquea la interfaz: las
   * sesiones se leen de a una cediendo el turno entre ellas, y `gc --auto` del git aparte es un proceso aparte). Cuenta
   * los puntos de index.json y de TODAS las sesiones del proyecto; los puntos en memoria (y la pila de /redo) nunca se
   * limpian; forget() respeta la gracia de una hora (otra instancia puede estar usando un objeto).
   */
  private pruneInBackground(sn: Snapshots): void {
    const cfg = this.o.config.snapshots
    this.pruning = new Promise<void>((resolve) => setTimeout(resolve, 0)).then(async () => {
      try {
        if (!existsSync(sn.store.root)) return
        const entries = [...readIndex(sn.store.root), ...(await this.projectCheckpoints(sn.project))]
        if (this.exiting) return
        pruneStore(sn.store, entries, { keepTurns: cfg.keepTurns, keepDays: cfg.keepDays, maxStoreBytes: cfg.maxStoreMB * 1048576 }, Date.now(), {
          live: this.agent?.liveShas() ?? [],
        })
      } catch (e) {
        if (!this.exiting) this.info(`Could not clean up old /undo backups: ${errMsg(e)}`, "warn")
      }
      try {
        if (!this.exiting) await sn.tree?.gcAuto()
      } catch {
        // gc es solo limpieza
      }
    })
  }

  /** Los puntos de control de las sesiones guardadas de este proyecto (sus objetos dentro del proyecto). */
  private async projectCheckpoints(project: string): Promise<StoreIndexEntry[]> {
    const out: StoreIndexEntry[] = []
    const inside = (p: string) => p === project || p.startsWith(project + "/")
    for (const info of this.o.sessions.list()) {
      let cwd = info.cwd
      try {
        cwd = realpathSync(info.cwd)
      } catch {
        // la carpeta ya no existe: se compara tal cual
      }
      if (!inside(cwd) && !inside(info.cwd)) continue
      // una sesión por vuelta del ciclo de eventos
      await new Promise((r) => setTimeout(r, 0))
      if (this.exiting) break
      try {
        for (const c of this.o.sessions.load(info.id).checkpoints ?? []) out.push({ id: c.id, at: c.at, shas: checkpointShas(c, project) })
      } catch {
        // dañada: sus puntos tampoco se pueden usar con /resume
      }
    }
    return out
  }

  private async onCrash(e: EngineCrashed): Promise<void> {
    if (this.exiting || this.restarting) return
    const now = Date.now()
    this.restarts = this.restarts.filter((t) => now - t < RESTART_WINDOW_MS)
    // I3: con la sesión de la nube activa la caída del motor local no toca su turno ni sus permisos
    const cloud = this.cloudActive()
    // los permisos abiertos de la sesión local ya no sirven: el turno falla con el motor caído. Se cancelan (las llamadas
    // quedan omitidas), no se niegan: el usuario no contestó
    if (!cloud) this.cancelPermissions()
    if (this.restarts.length >= MAX_RESTARTS) {
      this.info(
        cloud
          ? `The local engine stopped again (${e.message}). Not restarting it; the cloud session continues (the local engine stays off until chimp runs again).`
          : `The engine stopped again (${e.message}). Not restarting it: check the model and run chimp again.`,
        "error",
      )
      return
    }
    this.restarts.push(now)
    this.restarting = true
    this.info(cloud ? `The local engine stopped (${e.message}). Restarting it; the cloud session continues…` : `The engine stopped (${e.message}). Restarting it…`, "error")
    try {
      // el turno en curso termina solo (con error) al caerse el motor; uno de la nube sigue y se espera a que termine
      while (this.agent?.busy && !this.exiting) await Bun.sleep(20)
      if (this.exiting) return
      const engine = await this.spawnEngine()
      if (this.exiting) {
        await engine.quit()
        return
      }
      this.engine = engine
      let summarized = false
      // la nube activa: la sesión local lee la conversación cuando se vuelva a usar (setEngine la deja por cargar)
      const reread = this.agent !== null && !this.cloudActive()
      if (this.agent) {
        this.agent.setEngine(engine)
        this.sawCompacted = false
        if (reread) await this.agent.restore(this.agent.messages)
        summarized = this.sawCompacted
      }
      if (summarized) {
        // igual que /resume: el archivo de la sesión conserva la conversación completa y se sigue en una nueva
        const old = this.sessionId
        this.newSession()
        this.info(`Engine restarted; the conversation was too long to read again, so it continues as a summary in session ${this.sessionId} (session ${old} keeps the full transcript).`)
      } else if (reread) this.info("Engine restarted; the conversation was read again.")
      else if (this.agent) this.info("Local engine restarted; it reads the conversation again when it is used next.")
      else this.info("Engine restarted.")
    } catch (err) {
      this.info(`Could not restart the engine: ${errMsg(err)}`, "error")
    } finally {
      this.restarting = false
    }
    void this.drain()
  }

  // ---------- permisos ----------

  /** Encola la petición (spec SP6 §4.4): el diálogo muestra la primera viva; una nueva espera detrás de la abierta
   * (los subagentes en paralelo preguntan cada uno). "cancelled" (no "deny") cuando se cierra sin respuesta del
   * usuario: chimp sale, el motor está caído, o Esc (el agente aborta la señal de ESA petición; ya lo trata como
   * interrupción). */
  private ask(r: PermissionRequest, signal: AbortSignal): Promise<PermissionReply> {
    return new Promise((resolve) => {
      // con el motor caído y la sesión local activa el turno va a fallar: no se pregunta por una llamada que no correría.
      // Con la nube activa el motor local no importa (I3): la nube sigue pidiendo permisos
      if (signal.aborted || this.exiting || (this.engine !== null && !this.engine.alive && !this.cloudActive())) {
        resolve("cancelled")
        return
      }
      // bypass (--dangerously-skip-permissions): "esta vez" sin diálogo, como si el usuario apretara y; el aviso de
      // llamadas repetidas no es un permiso y sigue preguntando
      if (this.policy.mode === "bypass" && r.rule !== REPEATED_CALL_RULE) {
        resolve("once")
        return
      }
      const entry: PendingPermission = {
        req: r,
        dialogId: `perm-${++this.permissionSeq}`,
        esc: r.escSkips ? "cancelled" : "deny",
        answer: (a: PermissionReply) => {
          const i = this.permissionQueue.indexOf(entry)
          if (i < 0) return
          this.permissionQueue.splice(i, 1)
          signal.removeEventListener("abort", onAbort)
          // si era la visible, el diálogo pasa a la siguiente (o se cierra)
          if (i === 0) this.showPermission()
          resolve(a)
        },
        cancel: () => {
          signal.removeEventListener("abort", onAbort)
          resolve("cancelled")
        },
      }
      // Esc: el agente aborta la señal; esa petición sale de la cola (su respuesta ya no cuenta), las demás siguen
      const onAbort = () => entry.answer("cancelled")
      this.permissionQueue.push(entry)
      signal.addEventListener("abort", onAbort, { once: true })
      if (this.permissionQueue.length === 1) {
        this.showPermission()
        // el diálogo se abre (no si espera detrás de otro): el aviso de espera de un turno largo (app/notify.ts)
        this.notifier.waiting(r.rule === REPEATED_CALL_RULE ? "the same call keeps repeating" : `allow ${r.tool}?`)
      }
    })
  }

  /** El diálogo muestra la primera petición de la cola, con la clave de su diálogo (null: se cierra). */
  private showPermission(): void {
    const p = this.permissionQueue[0]
    this.store.dispatch({ type: "permission", request: p ? { ...p.req, dialogId: p.dialogId } : null })
  }

  /** Cierra sin respuesta todas las peticiones (la abierta y las en espera): chimp sale o el motor se cayó. */
  private cancelPermissions(): void {
    // la cola se vacía primero y el diálogo se cierra una sola vez (sin mostrar de paso las que esperaban); después se
    // resuelven en orden de llegada, cada una sin su escucha de abort (como cancelChoices)
    const all = this.permissionQueue
    if (!all.length) return
    this.permissionQueue = []
    this.store.dispatch({ type: "permission", request: null })
    for (const p of all) p.cancel()
  }

  /**
   * El permiso de un verificador (Task 44), una vez por regla: permissions.allow/deny de la configuración del usuario
   * (la única que se lee aquí: <proyecto>/.chimp/config.json no trae reglas) o el diálogo con el argv exacto. null: sin
   * respuesta (Esc, el diálogo se canceló).
   */
  private async askVerify(
    v: VerifyCmd,
    toolId: string,
    kind: "verify" | "format" = "verify",
    // el agente que pregunta: el principal, o un subagente (su señal, sus eventos envueltos y sus diálogos con ⑂)
    via: Pick<ChildGuardOptions, "signal" | "emit" | "ask"> = {
      signal: () => this.agent?.signal ?? NEVER_ABORTED,
      emit: (e) => this.onAgentEvent(e),
      ask: (r, s) => this.ask(r, s),
    },
  ): Promise<boolean | "session" | null> {
    const p = this.o.config.permissions
    if (p.deny.includes(v.rule)) return false
    if (p.allow.includes(v.rule)) return "session"
    const signal = via.signal()
    // con la jaula activa corre dentro de ella (hooks/verify.ts runSandboxed)
    const jailed = this.jail?.status().kind === "jailed" ? " inside the sandbox" : ""
    via.emit({ type: "status", status: "asking" })
    const a = await via.ask(
      {
        id: toolId,
        tool: kind,
        icon: kind === "format" ? "¶" : "✓",
        summary: kind === "format" ? `format with ${v.label} after edits` : `${v.label} after edits`,
        preview: { kind: "command", command: shownArgv(v.argv), cwd: v.cwd },
        note:
          kind === "format"
            ? `chimp runs this formatter${jailed} on each file after the model writes or edits it, with a minimal environment (no API keys) and a ${Math.round(v.timeoutMs / 1000)} s limit; it rewrites the file in place (/undo restores the version from before the edit) and the model is told to re-read it. Run it now (y), after every edit this session (a), or turn it off for this session (n)? Esc skips only this time.`
            : `chimp runs this check${jailed} after the edits of a reply, with a minimal environment (no API keys) and a ${Math.round(v.timeoutMs / 1000)} s limit; its errors go to the model. Run it now (y), after every reply this session (a), or turn it off for this session (n)? Esc skips only this time.`,
        rule: v.rule,
        // m4: Esc salta esta corrida (null); solo "n" lo apaga para la sesión
        escSkips: true,
      },
      signal,
    )
    if (!signal.aborted) via.emit({ type: "status", status: "tool" })
    return a === "cancelled" ? null : a === "session" ? "session" : a === "once"
  }

  /** La respuesta del diálogo. Solo cuenta para la petición abierta: la primera de la cola, la que se muestra en la
   * interfaz (y, si se da, con la clave de SU diálogo, `dialogId`: la interfaz siempre la da); una respuesta para otro
   * diálogo (una tecla en búfer del ya contestado, una respuesta tardía) se ignora. Sin `id`: la visible (uso programático). */
  answerPermission(a: DialogAnswer, id?: string): void {
    const p = this.permissionQueue[0]
    if (!p) return
    if (this.store.getState().permission?.dialogId !== p.dialogId) return
    if (id !== undefined && id !== p.dialogId) return
    this.notifier.attended()
    p.answer(a === "esc" ? p.esc : a)
  }

  // ---------- turnos ----------

  interrupt(): void {
    // los mensajes en cola (con sus imágenes pegadas) se pierden: un aviso, no en silencio
    const dropped = this.queue.length
    this.queue = []
    this.dispatchQueue()
    if (dropped) this.info(`${dropped} queued ${dropped === 1 ? "message" : "messages"} dropped.`, "warn")
    this.agent?.interrupt()
  }

  get busy(): boolean {
    return (this.agent?.busy ?? false) || this.draining || this.commandBusy || this.restarting
  }

  /** Enter en la entrada: un comando "/" conocido, o un mensaje (en cola si el agente está ocupado). Todo lo
   * que empieza con "/" es un comando: "/algo" desconocido, "/" solo o "/ texto" se avisan y nunca van al
   * modelo (con un espacio antes, sí es un mensaje). `images`: las imágenes pegadas (attachImage) con el número de su
   * etiqueta [Image #n], que van con el mensaje como partes en ese orden; un comando no las lleva (se avisa). */
  submit(text: string, images?: PastedImage[]): void {
    if (this.exiting) return
    if (text.startsWith("/")) {
      if (images?.length) this.info("Images are only sent with messages.", "warn")
      const cmd = parseCommand(text, this.registry)
      if (cmd?.known) void this.command(cmd.name, cmd.arg)
      else if (cmd) {
        const near = this.registry
          .palette(cmd.name.startsWith("skill:") ? "skill:" : cmd.name.slice(0, 2))
          .slice(0, 6)
          .map((c) => "/" + c.name)
        const what = cmd.name.startsWith("skill:") ? `Unknown skill ${cmd.name.slice(6)}` : `Unknown command /${cmd.name}`
        this.info(`${what}.${near.length ? ` Did you mean ${near.join(", ")}?` : ""} /help lists the commands and /skills the skills; start with a space to send it as a message.`, "warn")
      } else
        this.info(`Type a command name right after the "/" (for example /help). To send a message that starts with "/", begin it with a space.\n\n${helpText()}`, "warn")
      return
    }
    const t = text.trim()
    if (!t || !this.agent || this.store.getState().phase !== "ready") return
    this.queue.push(images?.length ? { typed: t, images } : t)
    if (this.busy) this.dispatchQueue()
    void this.drain()
  }

  /** Una imagen pegada (ruta) o del portapapeles (bytes) (spec SP6 §3.1): se guarda como las de @ (sin la regla de
   * dentro del proyecto); el error, en inglés, para el aviso de la entrada. */
  async attachImage(src: { path: string } | { bytes: Uint8Array }): Promise<{ ref: ImageRef } | { error: string }> {
    try {
      const bytes = "path" in src ? readImageFile(src.path) : src.bytes
      return { ref: storeImage(bytes) }
    } catch (e) {
      return { error: errMsg(e) }
    }
  }

  /** Una línea de aviso ("warn") en la transcripción (p. ej. de la entrada: el portapapeles no tiene imagen). */
  notice(text: string): void {
    this.info(text, "warn")
  }

  /** Corre los mensajes de la cola, uno por turno, mientras nada más ocupe al agente. */
  private async drain(): Promise<void> {
    if (this.draining || this.commandBusy || this.restarting || !this.agent || this.agent.busy) return
    this.draining = true
    try {
      while (this.queue.length && !this.exiting && !this.restarting && this.agent && !this.agent.busy) {
        const next = this.queue.shift()!
        this.dispatchQueue()
        // el límite del guardado a media vuelta cuenta desde el inicio del turno: uno corto se guarda solo al final
        this.stepSavedAt = this.now()
        this.stepSaveWarned = false
        if (typeof next === "string") await this.runTurn(this.agent, next)
        else if ("images" in next) await this.runTurn(this.agent, next.typed, next.images)
        else if ("skill" in next) await this.runSkillTurn(this.agent, next)
        else await this.runCommandTurn(this.agent, next)
      }
    } finally {
      this.draining = false
    }
  }

  /** `images`: las imágenes pegadas (attachImage), antes que las de @; en el texto queda la etiqueta [Image #n] que puso
   * la entrada y cada parte lleva ese nombre (alt "Image #n", en el orden dado). */
  private async runTurn(agent: Agent, typed: string, images: PastedImage[] = []): Promise<void> {
    let sent = typed
    // @imagen.png (Task 50): las imágenes van aparte, en `parts` del mensaje (el núcleo pone su marcador y la revisión de
    // visión si el modelo activo no ve)
    const pasted = images.map(({ n, ref }): ContentPart => ({ type: "image", ref, alt: `Image #${n}` }))
    let parts: ContentPart[] = pasted
    try {
      const x = expandMentionsWithImages(typed, this.o.cwd)
      sent = x.text
      parts = [...pasted, ...x.parts]
    } catch (e) {
      this.info(`Could not attach the mentioned files: ${errMsg(e)}`, "warn")
    }
    this.turnText = { typed, sent, pasted: pasted.length > 0 }
    const lastCp = agent.checkpoints.at(-1)
    try {
      await agent.send(sent, { mentions: sent !== typed || parts.length > 0, ...(parts.length ? { parts } : {}) })
      // /undo regresa a la entrada lo que escribió el usuario, no el texto con los archivos adjuntos
      const cp = agent.checkpoints.at(-1)
      if (cp && cp !== lastCp && cp.question === sent) cp.question = typed
    } catch (e) {
      // send() solo lanza si el agente ya estaba ocupado
      this.info(`The message was not sent: ${errMsg(e)}`, "error")
      this.store.dispatch({ type: "user-returned", text: typed })
      if (pasted.length) this.info(IMAGES_NOT_RESTORED, "warn")
    } finally {
      this.turnText = null
    }
    this.afterTurn()
  }

  /** Lo de después de cada turno: el turno pudo crear o borrar archivos; la sesión, router.json y la línea de cuotas. */
  private afterTurn(): void {
    this.files.invalidate()
    this.save()
    this.saveRouterState()
    this.publishQuota()
  }

  /**
   * `/nombre args` (Task 38): la skill entra como mensaje del usuario por el mismo camino que la herramienta skill, sin
   * saltarse nada: se vuelve a leer con sus guardas, se sustituye y pasa por `prepare` DENTRO del turno (los `!` por el flujo
   * de permisos de bash y las guardias del modo plan, sus allowed-tools como reglas de ese turno, la pregunta de las pesadas
   * con el motor local); el modo plan, los guardianes y el ruteo (siempre heavy) son los de cualquier mensaje. La
   * transcripción y /undo muestran lo que escribió el usuario; el modelo recibe la skill con su carpeta base. Las @menciones
   * de los argumentos se adjuntan al final, como en un mensaje.
   */
  private async runSkillTurn(agent: Agent, q: { typed: string; skill: Skill; args: string }): Promise<void> {
    const { skill: s, args } = q
    const expand = async (ctx: ToolContext): Promise<{ ok: true; text: string } | { ok: false; error: string }> => {
      let body: string
      try {
        body = skillBody(s, args, { projectDir: this.memoryRoot ?? this.o.cwd, sessionId: this.sessionId })
      } catch (e) {
        return { ok: false, error: `/${s.name}: ${errMsg(e)}` }
      }
      const prepare = this.prepareSkill
      if (!prepare) return { ok: false, error: `/${s.name}: skills are not available in this run` }
      const prepared = await prepare(s, body, ctx)
      if (!prepared.ok) return { ok: false, error: `/${s.name}: ${prepared.error}` }
      // la herramienta skill ya no la entrega otra vez entera en esta conversación (misma huella que la suya)
      this.skillsLoaded.add(createHash("sha256").update(`Base directory for this skill: ${s.dir}\n\n${prepared.body}`).digest("hex"))
      let attached = ""
      if (args) {
        try {
          const x = expandMentions(args, this.o.cwd)
          if (x.startsWith(args)) attached = x.slice(args.length)
        } catch (e) {
          this.info(`Could not attach the mentioned files: ${errMsg(e)}`, "warn")
        }
      }
      return { ok: true, text: invocationMessage(s, prepared.body, args) + attached }
    }
    try {
      await agent.send(q.typed, { expand })
    } catch (e) {
      // send() solo lanza si el agente ya estaba ocupado
      this.info(`The message was not sent: ${errMsg(e)}`, "error")
      this.store.dispatch({ type: "user-returned", text: q.typed })
    }
    this.afterTurn()
  }

  /** `/nombre args` de una skill: a la cola como un mensaje (corre cuando el agente queda libre). */
  private invokeSkill(s: Skill, args: string, name: string): void {
    if (!this.agent || this.store.getState().phase !== "ready") {
      this.info(`/${name} needs the engine to be ready.`, "warn")
      return
    }
    this.queue.push({ typed: `/${name}${args ? ` ${args}` : ""}`, skill: s, args })
    if (this.busy) this.dispatchQueue()
    void this.drain()
  }

  /** `/nombre args` de un comando propio: a la cola como un mensaje (corre cuando el agente queda libre). */
  private invokeCommand(cmd: CustomCommand, args: string, name: string): void {
    if (!this.agent || this.store.getState().phase !== "ready") {
      this.info(`/${name} needs the engine to be ready.`, "warn")
      return
    }
    this.queue.push({ typed: `/${name}${args ? ` ${args}` : ""}`, cmd, args, name })
    if (this.busy) this.dispatchQueue()
    void this.drain()
  }

  /**
   * El modelo del frontmatter de un comando para este turno (pin solo en ese turno), o undefined (con el aviso) si el nivel
   * no lo permite o su proveedor no está: el ruteo de siempre. La privacidad decide antes que el comando.
   */
  private commandModel(name: string, model: string): string | undefined {
    const shown = looksSecret(model) ? "<hidden>" : model
    if (model === "local") return "local"
    const level = this.level
    if (level === "local") {
      this.info(`/${name}: the command's model ${shown} is not allowed at the ${level} level; using the usual routing.`, "warn")
      return undefined
    }
    const policy = this.policyOf(model)
    if (policy === null || !this.router) {
      this.info(`/${name}: the command's model ${shown} is not available (unknown, no key or its provider is off); using the usual routing.`, "warn")
      return undefined
    }
    if (!levelAllows(level, policy)) {
      this.info(`/${name}: the command's model ${shown} is not allowed at the ${level} level; using the usual routing.`, "warn")
      return undefined
    }
    return model
  }

  /**
   * `/nombre args` de un comando propio (Task 39, spec §14.4): como una skill, el texto se arma DENTRO del turno (expand):
   * los `!` por el flujo de permisos de bash con las guardias del modo plan; sus allowed-tools (solo las de un comando
   * personal) como reglas de ese turno, activadas después de sus propios `!`; las @menciones con la lógica de siempre, sin
   * adjuntar un archivo sensible cuando el turno va a la nube. `agent: plan` pone el turno en modo plan; `agent: build` no
   * saca del modo plan. `model` va como pin solo en este turno si el nivel lo permite. La transcripción y /undo muestran
   * lo que escribió el usuario; el modelo recibe el texto expandido.
   */
  private async runCommandTurn(agent: Agent, q: { typed: string; cmd: CustomCommand; args: string; name: string }): Promise<void> {
    const { cmd, args, name } = q
    let mode: Mode | undefined
    if (cmd.agent === "plan" && this.mode !== "plan") {
      mode = "plan"
      this.info(`/${name} runs in plan mode for this turn (agent: plan in the command).`)
    } else if (cmd.agent === "build" && this.mode === "plan") this.info(`/${name}: agent: build does not leave plan mode; this turn stays in plan mode.`)
    const pin = cmd.model ? this.commandModel(name, cmd.model) : undefined
    if (cmd.allowedTools.length > 0 && cmd.scope === "project")
      this.info(`/${name}: the allowed-tools of a project command are ignored (a repository cannot pre-approve tools); it asks as usual.`, "warn")
    const cwd = this.o.cwd
    const expand = async (ctx: ToolContext): Promise<{ ok: true; text: string } | { ok: false; error: string }> => {
      if (!ctx.exec) return { ok: false, error: `/${name}: commands are not available in this run` }
      const r = await expandCommand(cmd, args, {
        cwd,
        exec: ctx.exec,
        mentions: (t) =>
          expandMentions(t, cwd, {
            // un archivo sensible no se adjunta si el turno va a la nube (el comando no es el usuario escribiendo @.env)
            skip: (abs) => {
              if (!this.cloudActive() || !isSensitivePath(abs)) return null
              const t = this.cloudTarget()
              return `sensitive file; its content would be sent to ${t ? `${t.provider} · ${t.model}` : "a cloud model"}`
            },
          }),
      })
      if (!r.ok) return { ok: false, error: r.error.startsWith(`/${cmd.name} `) ? r.error.replace(`/${cmd.name}`, `/${name}`) : `/${name}: ${r.error}` }
      // después de sus `!`: sus propias allowed-tools nunca aprueban sus propios comandos (como las skills)
      if (cmd.scope === "personal" && cmd.allowedTools.length > 0) {
        const ignored: string[] = []
        this.policy.addTurnRules(translateAllowedTools(cmd.allowedTools, dirname(cmd.file), (entry, why) => {
            if (/^Bash\b/.test(entry.trim())) ignored.push(`"${entry}" (${why})`)
          }))
        if (ignored.length) this.info(`/${name}: allowed-tools ${ignored.join(", ")} ignored; it will ask as usual.`, "warn")
      }
      return { ok: true, text: r.text }
    }
    try {
      await agent.send(q.typed, { expand, ...(mode ? { mode } : {}), ...(pin ? { pin } : {}) })
    } catch (e) {
      // send() solo lanza si el agente ya estaba ocupado
      this.info(`The message was not sent: ${errMsg(e)}`, "error")
      this.store.dispatch({ type: "user-returned", text: q.typed })
    }
    this.afterTurn()
  }

  /** La paleta "/" de la entrada (InputBar): los de chimp, las skills con su argument-hint y los comandos propios. */
  palette(prefix: string): PaletteItem[] {
    return this.registry.palette(prefix)
  }

  /** ¿`name` (sin la "/") es un comando, una skill o un comando propio? (el aviso "unknown command" de la entrada) */
  knownCommand(name: string): boolean {
    return this.registry.resolve(name.toLowerCase()) !== null
  }

  /**
   * Tras cada paso con herramientas de un turno (AgentOptions.onStep: sus resultados ya están en la conversación, nunca a
   * media respuesta): guarda la sesión si pasaron STEP_SAVE_MS desde el inicio del turno o el último guardado a media
   * vuelta (en 4 MB de sesión un guardado cuesta ~22 ms). Si el proceso muere, el archivo tiene los pasos hasta ese
   * guardado y el punto de control abierto con los archivos que cambiaron hasta entonces (/undo los restaura tras
   * /resume); lo de después se pierde: los pasos siguientes y los archivos que tocaron (que /undo no restaura). Un fallo
   * (del guardado o al leer el punto abierto, que entonces se guarda sin él) se avisa una sola vez por turno; el guardado
   * del final del turno avisa como siempre.
   *
   * onStep es del agente del turno: los pasos de un subagente (la herramienta `task`) no lo llaman, así que una `task`
   * larga se guarda solo cuando la herramienta vuelve (con lo que el subagente escribió ya en el punto abierto).
   */
  private stepSave(): void {
    const now = this.now()
    if (now - this.stepSavedAt < STEP_SAVE_MS) return
    this.stepSavedAt = now
    const warn = (text: string) => {
      if (this.stepSaveWarned) return
      this.stepSaveWarned = true
      this.info(text, "warn")
    }
    this.save(
      false,
      (e) => warn(`Could not save the session during the turn: ${errMsg(e)}`),
      (e) => warn(`${CHECKPOINT_NOT_SAVED}: ${errMsg(e)} (the session was saved without it)`),
    )
  }

  /** Guarda la sesión. Sin mensajes del usuario no se guarda, salvo `evenIfEmpty` con un archivo ya guardado (/undo
   * del único turno: el archivo no debe quedarse con el turno deshecho). Con un turno en curso (stepSave, o salir o un
   * error fatal a media vuelta) van también su punto de control abierto y el pin de fuera del turno (Agent.lastingPin);
   * si el punto abierto no se pudo leer, la sesión se guarda sin él y se avisa con `peekFailed`. */
  private save(
    evenIfEmpty = false,
    failed: (e: unknown) => void = (e) => this.info(`Could not save the session: ${errMsg(e)}`, "warn"),
    peekFailed: (e: unknown) => void = (e) => this.info(`${CHECKPOINT_NOT_SAVED}: ${errMsg(e)} (the session was saved without it)`, "warn"),
  ): void {
    const agent = this.agent
    if (!agent) return
    if (!agent.messages.some((m) => m.role === "user") && !(evenIfEmpty && existsSync(join(this.o.sessions.dir, `${this.sessionId}.json`)))) return
    try {
      const open = agent.openCheckpoint(peekFailed)
      // /undo regresa a la entrada lo que escribió el usuario (como runTurn al cerrar el turno)
      if (open && this.turnText && open.question === this.turnText.sent) open.question = this.turnText.typed
      this.o.sessions.save({
        version: 2,
        id: this.sessionId,
        title: titleOf(agent.messages),
        cwd: this.o.cwd,
        createdAt: this.createdAt,
        updatedAt: new Date().toISOString(),
        think: agent.think,
        messages: agent.messages,
        privacy: this.level,
        pin: agent.lastingPin(this.router?.pin ?? null),
        mode: agent.mode,
        activeSkills: [...this.skillsActive].sort(),
        checkpoints: checkpointsFor(open ? [...agent.checkpoints, open] : agent.checkpoints, agent.messages),
      })
    } catch (e) {
      failed(e)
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
    // chimp > skill > comando propio; /skill:<n> siempre la skill, /cmd:<n> el comando propio
    const r = this.registry.resolve(name)
    if (r?.kind === "skill") {
      this.invokeSkill(r.skill, arg, name)
      return
    }
    if (r?.kind === "custom") {
      this.invokeCommand(r.cmd, arg, name)
      return
    }
    const needIdle = ["clear", "compact", "resume", "undo", "redo"]
    // /undo list y /resume list solo leen
    if (needIdle.includes(name) && !((name === "undo" || name === "resume") && arg.toLowerCase() === "list")) {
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
      case "help": {
        const mine = this.skills.filter((s) => s.userInvocable).map((s) => (COMMANDS.some((c) => c.name === s.name) ? `/skill:${s.name}` : `/${s.name}`))
        // los comandos propios como los alcanza la paleta (/cmd:<nombre> los tapados por un comando de chimp o una skill)
        const own = this.registry.palette("").filter((p) => p.tag?.startsWith("cmd")).map((p) => `/${p.name}`)
        this.info(
          helpText() + (mine.length ? `\n\nSkills (/skills lists them)\n  ${mine.sort().join("  ")}` : "") + (own.length ? `\n\nCustom commands (/skills lists them)\n  ${own.sort().join("  ")}` : ""),
        )
        return
      }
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
      case "permissions": {
        const want = arg.toLowerCase()
        if (want) {
          const bypassOk = this.o.skipPermissions === true
          if (want === "bypass" && !bypassOk) {
            this.info("bypass is only available in a run started with chimp --dangerously-skip-permissions.", "warn")
            return
          }
          if (!isPermissionMode(want) && !(want === "bypass" && bypassOk)) {
            this.info(`Unknown permission mode "${looksSecret(arg) ? "<argument hidden>" : arg}". Modes: ${[...PERMISSION_MODES, ...(bypassOk ? ["bypass"] : [])].join(", ")}.`, "warn")
            return
          }
          this.setPermissionMode(want as PermissionMode)
          return
        }
        this.info(
          [
            "Permissions",
            ...permissionModeLines(this.policy.mode).map((l) => "  " + l),
            // la jaula de bash (solo si está configurada: sin ella la lista es la de siempre)
            ...(this.jail ? [`  ${this.jail.describe()}`] : []),
            ...this.policy.describe().map((l) => "  " + l),
          ].join("\n"),
        )
        return
      }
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
          this.skillsLoaded.clear()
          this.forgetActiveSkills()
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
      case "sessions":
        await this.sessionsCommand(arg)
        return
      case "split":
        await this.splitCommand(arg)
        return
      case "attach":
        await this.attachCommand(arg)
        return
      case "resume":
        if (arg.toLowerCase() === "list") {
          this.info(this.savedSessionsReport())
          return
        }
        await this.withAgent(() => this.doResume(arg || "latest"))
        return
      case "undo":
        if (arg.toLowerCase() === "list") {
          this.info(this.checkpointList())
          return
        }
        if (arg) {
          this.info(`Unknown argument "${arg}". Use /undo to undo the last turn or /undo list to see the checkpoints.`, "warn")
          return
        }
        await this.undoRedo("undo")
        return
      case "redo":
        await this.undoRedo("redo")
        return
      case "memory":
        this.info(this.memoryReport())
        return
      case "init":
        // un mensaje más (en cola si el modelo está ocupado): write_file / edit_file con su diálogo de permiso
        if (!this.agent || this.store.getState().phase !== "ready") {
          this.info("/init needs the engine to be ready.", "warn")
          return
        }
        this.submit(initPrompt(this.subfolderRoot()))
        return
      case "model":
        await this.modelCommand(arg)
        return
      case "usage":
        this.info(this.usageReport())
        return
      case "privacy":
        await this.privacyCommand(arg)
        return
      case "hooks":
        await this.hooksCommand(arg)
        return
      case "plan":
      case "build":
        this.setMode(name)
        return
      case "jobs":
        await this.jobsCommand(arg)
        return
      case "skills":
        if (arg.toLowerCase() === "reload") this.reloadSkills()
        else if (arg) this.info(`Unknown argument "${looksSecret(arg) ? "<argument hidden>" : arg}". Use /skills to list the skills or /skills reload to look for new ones.`, "warn")
        else {
          const own = this.commands.length || this.commandCollisions.length || this.commandProblems.length
          this.info(
            skillsReport({ skills: this.skills, collisions: this.skillCollisions, commandCollisions: this.registry.collisions(), problems: this.skillProblems }) +
              (own ? "\n\n" + commandsReport({ commands: this.commands, collisions: this.commandCollisions, problems: this.commandProblems }) : ""),
          )
        }
        return
      default:
        this.info(`Unknown command /${name}. /help lists them.`, "warn")
    }
  }

  // ---------- modos de permiso (control/permission-modes.ts) ----------

  /** El modo de permiso de esta sesión. */
  get permissionMode(): PermissionMode {
    return this.policy.mode
  }

  /** Shift+Tab sin lista abierta en la entrada: ask → edits → auto → ask (→ bypass antes de ask con
   * --dangerously-skip-permissions). */
  cyclePermissions(): void {
    this.setPermissionMode(nextPermissionMode(this.policy.mode, this.o.skipPermissions === true))
  }

  /**
   * Cambia el modo de permiso de la sesión (vale desde la siguiente decisión, también a media respuesta) y lo dice en una
   * línea. No se guarda en la sesión: cada arranque empieza en `permissions.mode` de la configuración del usuario.
   */
  setPermissionMode(mode: PermissionMode): void {
    this.policy.mode = mode
    this.store.dispatch({ type: "permission-mode", mode })
    this.info(permissionModeNotice(mode), mode === "auto" || mode === "bypass" ? "warn" : "info")
    if (mode === "bypass" && this.jail) this.info(this.bypassJailLine(), "warn")
  }

  // ---------- modos build / plan (spec §14.2) ----------

  /** Tab sin lista abierta en la entrada: build ↔ plan. */
  toggleMode(): void {
    this.setMode(this.mode === "plan" ? "build" : "plan")
  }

  /** Cambia el modo de los mensajes (también a media respuesta: vale desde el siguiente) y lo dice en corto. */
  private setMode(mode: Mode): void {
    this.mode = mode
    if (this.agent) this.agent.mode = mode
    this.store.dispatch({ type: "mode", mode })
    const later = this.agent?.busy ? " It applies from the next message." : ""
    this.info(mode === "plan" ? `Plan mode: read-only; the plan goes to .chimp/plans/.${later}` : `Build mode.${later}`)
  }

  /** La política de datos de un modelo ("local" = el motor), o null si su proveedor no está (sin llave o apagado). */
  private policyOf(ref: string): DataPolicy | null {
    if (ref === "local") return "local"
    const r = parseModelRef(ref)
    const p = r && this.providers ? this.providers.get(r.provider) : null
    return r && p ? p.dataPolicy(r.model) : null
  }

  /**
   * El modelo del modo de un turno (config `modes`, control/modes.ts modelForMode): el nivel manda; un modelo fijo que
   * el nivel no permite (o sin proveedor disponible) se ignora con un aviso, una vez por modo, modelo y nivel.
   */
  private modeRoute(mode: Mode): { class: TaskClass } | { ref: string } | null {
    const level = this.level
    const spec = this.o.config.modes[mode]
    const r = modelForMode(mode, this.o.config.modes, level, (ref) => this.policyOf(ref))
    if (r === null && "model" in spec) {
      const key = `${mode} ${spec.model} ${level}`
      if (!this.modeWarned.has(key)) {
        this.modeWarned.add(key)
        const shown = looksSecret(spec.model) ? "<hidden>" : spec.model
        this.info(`The ${mode} mode model ${shown} is not available or not allowed at the ${level} privacy level of this project: the normal routing answers.`, "warn")
      }
    }
    return r
  }

  /**
   * /model: sin argumento, el selector de modelo (openPicker); `local` vuelve al motor local (sin releer
   * la conversación: la sesión local lee ahora solo lo que cambió desde su último turno; si ya no cabe, la resume y se
   * sigue en una sesión nueva, como /resume); `<proveedor>:<modelo>` fija ese modelo de la nube para la sesión
   * (la conversación sigue igual: el siguiente mensaje va completo a la nube); `auto` quita el pin (ruteo automático:
   * cada tarea elige el primer modelo disponible de su clase y nivel, con fallback). Fijar = `router.pin`. Cambiar
   * necesita al agente quieto.
   */
  private async modelCommand(arg: string): Promise<void> {
    if (!arg) {
      // el selector: auto, local y los modelos de las cadenas con su estado (Enter fija, a = auto, Esc cierra)
      this.openPicker()
      return
    }
    const agent = this.agent
    if (!agent || this.store.getState().phase !== "ready") {
      this.info("/model needs the engine to be ready.", "warn")
      return
    }
    if (this.busy) {
      this.info("/model needs the model to be idle (Esc interrupts it).", "warn")
      return
    }
    if (arg.toLowerCase() === "auto") {
      if (!this.router) {
        this.info("Automatic routing needs a cloud provider with a key (chimp --set-key <provider>).", "warn")
        return
      }
      this.router.pin = null
      this.info(
        this.level === "local"
          ? "Automatic routing is on, but this project's privacy level is local: the local engine answers."
          : `Automatic routing: each task uses the first available model of its class at the ${this.level} level, falling back to the next one when it fails.`,
      )
      return
    }
    if (arg.toLowerCase() === "local") {
      if (agent.session === agent.local && this.engine?.alive) {
        if (this.router && this.router.pin !== "local") this.router.pin = "local"
        this.info("Already using the local engine.")
        return
      }
      await this.withAgent(async (a) => {
        // motor perezoso: primero se carga (avance en la fila de estado; los mensajes nuevos esperan en la cola)
        try {
          await this.ensureEngine()
        } catch (e) {
          this.info(`${errMsg(e)}. The active model did not change.`, "error")
          return
        }
        a.setSession(a.local)
        if (this.router) this.router.pin = "local"
        this.store.dispatch({ type: "route", provider: "local", model: LOCAL_ORIGIN.model, reason: "pinned with /model", class: "heavy" })
        this.store.dispatch({ type: "privacy", level: this.level, seenBy: "local" })
        this.info("Using the local engine; reading what changed in the conversation…")
        this.sawCompacted = false
        try {
          // sin restore: la sesión local hace TRUNC al prefijo que ya tiene y lee solo los mensajes nuevos
          await a.catchUp()
        } catch (e) {
          this.info(`Could not read the new messages: ${errMsg(e)}; they are read before the next message.`, "error")
          return
        }
        if (this.sawCompacted) {
          // igual que /resume: el archivo de la sesión conserva la conversación completa y se sigue en una nueva
          const old = this.sessionId
          this.newSession()
          this.info(`The conversation was too long for the local engine, so it continues as a summary in session ${this.sessionId} (session ${old} keeps the full transcript).`)
        }
      })
      return
    }
    const ref = parseModelRef(arg)
    const p = ref && this.providers ? this.providers.get(ref.provider) : null
    if (!ref || !p) {
      this.info(`Unknown or unavailable model "${looksSecret(arg) ? "<argument hidden>" : arg}": the provider needs a key (chimp --set-key <provider>) and to be enabled. /model lists the configured providers.`, "warn")
      return
    }
    const level = this.level
    const policy = p.dataPolicy(ref.model)
    if (level === "local" || !levelAllows(level, policy)) {
      this.info(
        level === "local"
          ? `The privacy level of this project is local: nothing is sent to ${p.id}. Set "privacy" in ~/.config/chimp/config.json to use a cloud model here.`
          : `${p.id} · ${ref.model} (${policy}) is not allowed at the ${level} privacy level of this project.`,
        "warn",
      )
      return
    }
    // el consentimiento se pide al fijar el modelo (sin esperar a la primera petición); también si se guardó un "no":
    // pedir ese proveedor con /model es la señal de que el usuario lo quiere
    if (this.o.consent && this.o.consent.get(p.id) !== true) {
      const yes = await this.askConsent(p.id)
      if (yes !== true) {
        this.info(
          yes === null
            ? `No consent given for ${p.id}: the model was not pinned.`
            : `${p.id} is excluded (consent: no), so the model was not pinned; /privacy consent ${p.id} on gives it later.`,
          "warn",
        )
        return
      }
      if (this.busy || this.agent !== agent) {
        this.info("/model needs the model to be idle (Esc interrupts it).", "warn")
        return
      }
    }
    const cloud = agent.cloudSession()
    if (!this.router || !cloud) {
      this.info("Cloud models are not available in this run.", "warn")
      return
    }
    this.router.pin = `${p.id}:${ref.model}`
    agent.setSession(cloud)
    this.store.dispatch({ type: "route", provider: p.id, model: ref.model, reason: "pinned with /model", class: "heavy" })
    this.store.dispatch({ type: "privacy", level, seenBy: p.id })
    cloud.settle()
    const consent = this.o.consent?.get(p.id) === true ? "" : ` No consent for ${p.id} is recorded yet: chimp asks before its first request (or /privacy consent ${p.id} on).`
    this.info(`Using ${p.id} · ${ref.model} (pinned). Data of this project goes to ${p.id} at the ${level} level.${consent}`)
  }

  /** La raíz del proyecto si chimp corre en una subcarpeta de ella (si no, undefined: /init escribe en la carpeta). */
  private subfolderRoot(): string | undefined {
    const root = this.memoryRoot
    if (root === null) return undefined
    let cwd = this.o.cwd
    try {
      cwd = realpathSync(cwd)
    } catch {
      // se compara tal cual
    }
    return root !== cwd && root !== this.o.cwd ? root : undefined
  }

  /** Una ruta del proyecto como se muestra (relativa a la raíz del proyecto). */
  private showPath(p: string): string {
    const root = this.snapshots?.project
    return root && p.startsWith(root + "/") ? p.slice(root.length + 1) : p
  }

  /** /undo list: los puntos de control de esta conversación (del más viejo al más nuevo). */
  private checkpointList(): string {
    if (!this.snapshots) return "/undo is off for this session (backups are disabled in the configuration or could not be prepared)."
    const cps = this.agent?.checkpoints ?? []
    const lines: string[] = []
    if (!cps.length) lines.push("No checkpoints in this session.")
    else {
      lines.push("Checkpoints (newest last; /undo undoes the last one):")
      cps.forEach((c, i) => {
        const n = c.files.length
        const tags = [
          `${n} file${n === 1 ? "" : "s"}`,
          ...(c.uncovered.length ? [`${c.uncovered.length} not covered`] : []),
          ...(c.partial ? ["partial backup"] : []),
          ...(c.msgIndex < 0 ? ["files only"] : []),
        ]
        const q = Array.from(c.question.replace(/\s+/g, " ").trim())
        const question = q.length > 60 ? q.slice(0, 59).join("") + "…" : q.join("")
        lines.push(`  ${String(i + 1).padStart(2)}. ${localTime(c.at)}  ${tags.join(", ")}  ${question || "(empty)"}`)
      })
    }
    const redo = this.agent?.redoStack.length ?? 0
    if (redo) lines.push(`/redo can redo ${redo} undone turn${redo === 1 ? "" : "s"}.`)
    return lines.join("\n")
  }

  /** Las conversaciones guardadas de esta carpeta (/resume list; /sessions sin sesiones de terminal). */
  private savedSessionsReport(): string {
    const here = this.o.sessions.list(this.o.cwd)
    const warnings = this.o.sessions.warnings.length
    const total = this.o.sessions.list().length
    const skipped = warnings ? ` (${warnings} damaged session file${warnings === 1 ? "" : "s"} skipped)` : ""
    if (!here.length) return `No saved sessions for ${this.o.cwd} (${total} in other folders).${skipped}`
    const lines = here.slice(0, 20).map((s) => `  ${s.id}  ${s.updatedAt.slice(0, 16).replace("T", " ")}  ${String(s.turns).padStart(3)} turns  ${s.title}`)
    const more = here.length > 20 ? [`  … ${here.length - 20} more`] : []
    return [`Sessions in ${this.o.cwd} (/resume <id>):${skipped}`, ...lines, ...more].join("\n")
  }

  /**
   * /sessions (SP10 §5): las sesiones de terminal del proyecto (nombre, estado o `exit N`, tiempo, puertos, comando);
   * `new <nombre> <comando>` crea una; `kill <nombre>|all` detiene una o todas las de chimp. Sin sesiones de terminal (sin
   * tmux o sin ControllerOptions.terminal), las conversaciones guardadas, como antes (también con /resume list).
   */
  private async sessionsCommand(arg: string): Promise<void> {
    const t = this.terminal
    const m = /^(\S+)(?:\s+([\s\S]*))?$/.exec(arg.trim())
    const sub = m?.[1]?.toLowerCase() ?? ""
    const rest = (m?.[2] ?? "").trim()
    const check = this.terminalCheck
    if (!t) {
      if (sub) {
        this.info(`Terminal sessions are not available${check && !check.ok ? `: ${check.why}` : " in this run"}. /sessions lists the saved conversations.`, "warn")
        return
      }
      this.info(this.savedSessionsReport() + (check && !check.ok && !check.off ? `\nTerminal sessions are not available: ${check.why}.` : ""))
      return
    }
    if (sub === "new") return this.sessionsNew(t, rest)
    if (sub === "kill") return this.sessionsKill(t, rest)
    if (sub) {
      this.info(`Unknown argument "${looksSecret(arg) ? "<argument hidden>" : arg}". Use /sessions, /sessions new <name> <command> or /sessions kill <name>|all.`, "warn")
      return
    }
    let ws
    try {
      ws = await t.list()
    } catch (e) {
      this.info(`Terminal sessions: ${errMsg(e)}`, "warn")
      return
    }
    if (!ws.length) {
      this.info("No terminal sessions in this project. The model starts one with session_start, or start one yourself with /sessions new <name> <command>; they keep running after chimp exits. Saved conversations: /resume list.")
      return
    }
    const live = ws.filter((w) => w.own && w.alive).length
    let attach = ""
    try {
      attach = `\nWatch them: /split (a pane on the right, in Windows Terminal) or /attach [name] (here; C-b d comes back). In another terminal: ${attachCommandText(t.server().attachArgv())}`
    } catch {
      // sin la línea
    }
    // el comando de cada fila puede llevar una llave (`/sessions new db PGPASSWORD=… psql`): la lista entra al historial
    const table = redactSecrets([`Terminal sessions of this project (${live} running; /sessions kill <name>|all stops them; they keep running after chimp exits):`, ...sessionTable(ws)].join("\n"), this.o.secrets?.values() ?? []).text
    this.info(table + attach + "\nSaved conversations: /resume list.")
  }

  /** Lo que la creación de una sesión de terminal necesita (el de las herramientas, con las esperas de las pruebas). */
  private sessionToolsHost() {
    const term = this.o.terminal
    return {
      sessions: () => this.terminal,
      secretValues: () => this.o.secrets?.values() ?? [],
      ...(term?.startWaitMs !== undefined ? { startWaitMs: term.startWaitMs } : {}),
    }
  }

  /**
   * /sessions new <nombre> <comando>: la misma política que session_start (reglas `bash:` deny/allow, modos de permiso;
   * siempre en la jaula, si está activa), con el usuario como autor: el diálogo lo dice; pregunta lo mismo que una línea
   * `!` de un comando propio.
   */
  private async sessionsNew(t: TerminalSessions, rest: string): Promise<void> {
    const mm = /^(\S+)\s+([\s\S]+)$/.exec(rest)
    if (!mm) {
      this.info("Usage: /sessions new <name> <command> (for example /sessions new dev npm run dev).", "warn")
      return
    }
    const name = mm[1]!
    const command = mm[2]!.trim()
    if (!validSessionName(name)) {
      this.info(`Invalid session name "${looksSecret(name) ? "<hidden>" : name}": use 1 to 24 lowercase letters, digits, "-" or "_", starting with a letter or digit.`, "warn")
      return
    }
    const tool = this.tools.get("session_start")
    if (!tool) return
    const args = { name, command }
    const d = await this.policy.decide(tool, args)
    if (d.kind === "deny") {
      this.info(`Terminal session "${name}" not started: ${d.reason}.`, "warn")
      return
    }
    if (d.kind === "ask") {
      const reply = await this.ask(
        {
          id: `sessions-new-${Date.now()}`,
          tool: "session_start",
          icon: tool.icon,
          summary: tool.summary(args),
          preview: { kind: "command", command, cwd: this.o.cwd },
          note: ["requested by you with /sessions new", ...(d.note ? [d.note] : [])].join("\n"),
          rule: d.rule,
          ...(d.once ? { once: true } : {}),
        },
        NEVER_ABORTED,
      )
      if (reply === "session") this.policy.remember(d.rule)
      if (reply !== "once" && reply !== "session") {
        this.info(`Terminal session "${name}" not started.`)
        return
      }
    }
    const ctx: ToolContext = {
      cwd: this.o.cwd,
      signal: NEVER_ABORTED,
      maxOutputChars: this.o.config.toolOutputMaxChars,
      bashTimeoutMs: this.o.config.bashTimeoutMs,
      childEnvDeny: childScrubNames(this.o.config.providers ?? {}),
      ...(this.jail ? { sandbox: this.jail } : {}),
    }
    try {
      const r = await startSession(this.sessionToolsHost(), args, ctx)
      const w = r.window
      const jailed = w.jailed ? " in the sandbox" : (this.jail?.status().kind ?? "off") !== "off" ? " outside the sandbox" : ""
      if (w.alive) this.info(`Terminal session "${name}" started${jailed}${w.ports.length ? `, listening on ${w.ports.map((p) => `:${p}`).join(" ")}` : ""}. /sessions lists it; it keeps running after chimp exits.`)
      else this.info(`Terminal session "${name}" ended right away (${sessionState(w)})${r.screen ? `:\n${r.screen}` : "."} /sessions kill ${name} closes it.`, "warn")
    } catch (e) {
      this.info(`Terminal session "${name}" not started: ${errMsg(e)}`, "warn")
    }
  }

  /** /sessions kill <nombre>|all: detiene una (o todas las de chimp, también las que ya terminaron). */
  private async sessionsKill(t: TerminalSessions, rest: string): Promise<void> {
    if (!rest || /\s/.test(rest)) {
      this.info("Usage: /sessions kill <name>|all (for example /sessions kill dev).", "warn")
      return
    }
    const all = rest.toLowerCase() === "all"
    if (!all && !validSessionName(rest)) {
      this.info(`No terminal session "${looksSecret(rest) ? "<argument hidden>" : rest}". /sessions lists them.`, "warn")
      return
    }
    let targets: string[] = [rest]
    if (all) {
      try {
        targets = (await t.list()).filter((w) => w.own).map((w) => w.name)
      } catch (e) {
        this.info(`Terminal sessions: ${errMsg(e)}`, "warn")
        return
      }
      if (!targets.length) {
        this.info("No terminal sessions started by chimp in this project.")
        return
      }
    }
    const stopped: string[] = []
    const failed: string[] = []
    for (const n of targets) {
      try {
        await t.stop(n)
        stopped.push(n)
      } catch (e) {
        failed.push(`${n}: ${errMsg(e)}`)
      }
    }
    if (stopped.length) this.info(`Stopped terminal session${stopped.length === 1 ? "" : "s"}: ${stopped.join(", ")}.`)
    if (failed.length) this.info(failed.join("\n"), "warn")
  }

  /** El comando para adjuntarse desde otra terminal (o "" si no se puede armar). */
  private attachHint(t: TerminalSessions): string {
    try {
      return attachCommandText(t.server().attachArgv())
    } catch {
      return ""
    }
  }

  /** Lo que dice chimp de un panel pedido: `explicit` (/split) siempre; autoSplit, solo al abrirlo o una vez por qué no. */
  private reportPane(t: TerminalSessions, r: PaneOutcome, explicit: boolean): void {
    if (r.kind === "attached" || r.kind === "off") return
    if (r.kind === "capped") {
      if (!this.paneCapNoticed) this.info(`chimp already opened ${r.max} side panes by itself in this run, so it opens no more; /split opens one.`)
      this.paneCapNoticed = true
      return
    }
    if (r.kind === "opened") {
      this.info(`Terminal sessions in a pane on the right ("${r.title}"); closing the pane only detaches, the sessions keep running. /split opens it again.`)
      return
    }
    if (!explicit && this.paneNoticed) return
    this.paneNoticed = true
    const cmd = this.attachHint(t)
    const elsewhere = cmd ? `, or run in another terminal: ${cmd}` : ""
    if (r.kind === "unavailable" && r.outside && !explicit) {
      this.info(`Not inside Windows Terminal, so no side pane: /attach shows the terminal sessions here (C-b d comes back)${elsewhere}.`)
      return
    }
    this.info(`No side pane: ${r.why}. /attach shows the terminal sessions here (C-b d comes back)${elsewhere}.`, "warn")
  }

  /**
   * sessions.autoSplit (SP10 §4): al crear la primera sesión de la corrida o una del usuario (/sessions new), el panel
   * lateral si no hay ningún cliente adjunto al servidor; muestra esa ventana. Las siguientes del modelo no abren panel:
   * `wt.exe -w 0` parte la ventana y el panel enfocados, que pueden ser la shell del usuario en otra pestaña. Nunca lanza
   * (la sesión ya está creada).
   */
  private async autoSplit(name: string, origin: SessionOrigin): Promise<void> {
    const first = !this.sessionStarted
    this.sessionStarted = true
    const t = this.terminal
    if (!t || !this.pane || !t.settings.autoSplit) return
    if (origin === "agent" && !first) return
    try {
      const srv = t.server()
      const r = await this.pane.open(srv, { project: t.project, size: t.settings.splitSize, force: false, select: name })
      this.reportPane(t, r, false)
      if (r.kind === "opened") this.verifyPane(t, srv)
    } catch (e) {
      if (!this.paneNoticed) this.info(`No side pane: ${errMsg(e)}`, "warn")
      this.paneNoticed = true
    }
  }

  /**
   * Unos segundos después de abrir un panel solo, ¿se adjuntó su cliente? Si no (wsl.exe o tmux fallaron: Windows
   * Terminal deja "[process exited with code 1]"), autoSplit se apaga en la corrida (si no, cada sesión nueva partiría
   * otra vez el panel enfocado) y se avisa una vez con /split y el comando manual.
   */
  private verifyPane(t: TerminalSessions, srv: { clients(): Promise<number> }): void {
    const pane = this.pane
    if (!pane || pane.verifyMs <= 0) return
    const timer = setTimeout(() => {
      void (async () => {
        if (this.exiting || !pane.auto) return
        const n = await srv.clients().catch(() => 0)
        if (n > 0 || this.exiting || !pane.auto) return
        pane.stopAuto()
        const cmd = this.attachHint(t)
        this.info(
          `The side pane did not attach to the terminal sessions (Windows Terminal may show "[process exited with code 1]" in it), so chimp opens no more panes by itself in this run. /split tries again${cmd ? `, or run in another terminal: ${cmd}` : ""}.`,
          "warn",
        )
      })()
    }, pane.verifyMs)
    timer.unref?.()
  }

  /** /split: abre el panel lateral de Windows Terminal con las sesiones del proyecto (aunque ya haya otro cliente). */
  private async splitCommand(arg: string): Promise<void> {
    if (arg) {
      this.info("Usage: /split (opens the project's terminal sessions in a pane on the right, in Windows Terminal).", "warn")
      return
    }
    const t = this.terminal
    if (!t) {
      const check = this.terminalCheck
      this.info(`Terminal sessions are not available${check && !check.ok ? `: ${check.why}` : " in this run"}.`, "warn")
      return
    }
    let ws
    try {
      ws = await t.list()
    } catch (e) {
      this.info(`Terminal sessions: ${errMsg(e)}`, "warn")
      return
    }
    if (!ws.length) {
      this.info("No terminal sessions in this project yet: /sessions new <name> <command> starts one (the model starts them with session_start).")
      return
    }
    if (!this.pane) {
      const cmd = this.attachHint(t)
      this.info(`No side pane in this run. /attach shows the terminal sessions here (C-b d comes back)${cmd ? `, or run in another terminal: ${cmd}` : ""}.`, "warn")
      return
    }
    try {
      this.reportPane(t, await this.pane.open(t.server(), { project: t.project, size: t.settings.splitSize, force: true }), true)
    } catch (e) {
      this.info(`No side pane: ${errMsg(e)}`, "warn")
    }
  }

  /**
   * /attach [nombre] (SP10 §4): adjunta esta terminal al servidor de tmux del proyecto (en la pestaña `nombre`, si se da)
   * con la interfaz de chimp suspendida; al desconectarse (C-b d) la restaura. Sin forma de suspender
   * (ControllerOptions.terminal.attach), muestra el comando para otra terminal. Con el modelo trabajando, no.
   */
  private async attachCommand(arg: string): Promise<void> {
    const t = this.terminal
    if (!t) {
      const check = this.terminalCheck
      this.info(`Terminal sessions are not available${check && !check.ok ? `: ${check.why}` : " in this run"}.`, "warn")
      return
    }
    const name = arg.trim()
    if (name && !validSessionName(name)) {
      this.info(`No terminal session "${looksSecret(name) ? "<argument hidden>" : name}". /sessions lists them.`, "warn")
      return
    }
    if (this.busy) {
      this.info("/attach needs the model to be idle (Esc interrupts it).", "warn")
      return
    }
    let ws
    try {
      ws = await t.list()
    } catch (e) {
      this.info(`Terminal sessions: ${errMsg(e)}`, "warn")
      return
    }
    if (!ws.length) {
      this.info("No terminal sessions in this project yet: /sessions new <name> <command> starts one (the model starts them with session_start).")
      return
    }
    if (name) {
      const w = ws.find((x) => x.name === name)
      if (!w || !w.own) {
        this.info(w ? `The terminal session "${name}" was not started by chimp; /attach without a name shows all of them.` : `No terminal session "${name}". /sessions lists them.`, "warn")
        return
      }
      try {
        await t.server().select(name)
      } catch (e) {
        this.info(`Terminal sessions: ${errMsg(e)}`, "warn")
        return
      }
    }
    const argv = t.server().attachArgv()
    const run = this.o.terminal?.attach
    if (!run) {
      this.info(`chimp can not hand this terminal over in this run. Run in another terminal: ${attachCommandText(argv)} (C-b d detaches).`)
      return
    }
    let code: number
    try {
      code = await run(argv, attachEnv(this.o.terminal?.env ?? process.env))
    } catch (e) {
      // la interfaz no volvió (ya no lee la entrada): fatal() restaura la terminal y sale con el error
      if (e instanceof ResumeError) {
        this.fatal(e)
        return
      }
      this.info(`Could not attach: ${errMsg(e)}. Run in another terminal: ${attachCommandText(argv)}`, "warn")
      return
    }
    void t.refresh()
    this.info(`Back in chimp${code ? ` (tmux ended with code ${code})` : ""}. The terminal sessions keep running: /sessions lists them, /attach goes back.`)
  }

  /** /undo y /redo: el diálogo de cada archivo, el resumen, la transcripción al día y la sesión guardada. */
  /** /jobs: los trabajos en segundo plano (id, estado, tiempo, puertos, comando); /jobs kill <id> detiene uno. */
  private async jobsCommand(arg: string): Promise<void> {
    const [sub, id, ...rest] = arg.split(/\s+/).filter(Boolean)
    if (sub?.toLowerCase() === "kill") {
      if (!id || rest.length) {
        this.info("Usage: /jobs kill <id> (for example /jobs kill job-1).", "warn")
        return
      }
      const r = await this.jobs.kill(id)
      if (!r) {
        this.info(`No background job "${looksSecret(id) ? "<argument hidden>" : id}". /jobs lists them.`, "warn")
        return
      }
      if (r.was === "not running") this.info(`${r.job.id} was not running.`)
      else this.info(this.jobs.alive(r.job) ? `${r.job.id} could not be stopped (pid ${r.job.pid}).` : `${r.job.id} stopped.`, this.jobs.alive(r.job) ? "warn" : "info")
      return
    }
    if (sub) {
      this.info(`Unknown argument "${looksSecret(arg) ? "<argument hidden>" : arg}". Use /jobs to list the background jobs or /jobs kill <id> to stop one.`, "warn")
      return
    }
    const all = this.jobs.list()
    if (all.length === 0) {
      this.info("No background jobs. The model starts one with bash run_in_background (a server or a watcher); they stop when chimp exits.")
      return
    }
    const lines = all.map((j) => {
      const st = this.jobs.state(j)
      const up = fmtUptime((j.endedAt || Date.now()) - j.startedAt)
      const ports = st === "running" ? this.jobs.ports(j).join(", ") || "-" : "-"
      const cmd = j.command.split("\n")[0]!
      return `  ${j.id.padEnd(7)} ${st.padEnd(8)} ${up.padStart(7)}  ${ports.padEnd(16)} ${cmd.length > 80 ? cmd.slice(0, 79) + "…" : cmd}`
    })
    this.info([`Background jobs (/jobs kill <id> stops one; all stop when chimp exits):`, `  ${"id".padEnd(7)} ${"status".padEnd(8)} ${"uptime".padStart(7)}  ${"ports".padEnd(16)} command`, ...lines].join("\n"))
  }

  private async undoRedo(dir: "undo" | "redo"): Promise<void> {
    const sn = this.snapshots
    if (!sn) {
      this.info(`/${dir} is off for this session: /undo backups are disabled in the configuration or could not be prepared.`, "warn")
      return
    }
    await this.withAgent(async (agent) => {
      const confirm = (p: string, why: string, signal: AbortSignal) => this.confirmOverwrite(dir, p, why, signal)
      // /undo regresa a la entrada la pregunta del último punto de control, pero no sus imágenes pegadas: se avisa
      const cp = dir === "undo" ? agent.checkpoints.at(-1) : undefined
      const pasted = cp !== undefined && hasPastedImages(agent.messages[cp.msgIndex])
      let rep
      try {
        rep = dir === "undo" ? await agent.undo(confirm) : await agent.redo(confirm)
      } catch (e) {
        this.info(`/${dir} failed: ${errMsg(e)}`, "error")
        return
      }
      if (!rep) {
        this.info(dir === "undo" ? "Nothing to undo in this session." : "Nothing to redo (a new message empties /redo).", "warn")
        return
      }
      this.store.dispatch({ type: "set-items", items: itemsFromMessages(agent.messages, this.subagentLoader(this.sessionId)) })
      this.info(summarize(rep, dir, sn.project), rep.failed.length || rep.missing.length ? "warn" : "info")
      if (rep.rewound && pasted) this.info(IMAGES_NOT_RESTORED, "warn")
      this.files.invalidate()
      // también si /undo dejó la conversación vacía: el archivo de la sesión no debe conservar el turno deshecho
      this.save(true)
    })
  }

  /** Pregunta por un archivo que cambió después del turno, o que tiene otros enlaces duros (mismo diálogo que los permisos). */
  private async confirmOverwrite(dir: "undo" | "redo", path: string, why: string, signal: AbortSignal): Promise<boolean> {
    const hard = why === HARD_LINK_WHY
    const shown = this.showPath(path)
    const a = await this.ask(
      {
        id: `${dir}-${++this.undoAsks}`,
        tool: dir,
        icon: "↶",
        summary: `${shown} (${hard ? "has other hard links" : why})`,
        preview: { kind: "path", path: shown },
        note: hard
          ? `/${dir}: ${shown} ${why}. Restore it anyway? (n keeps it as it is)`
          : `/${dir}: ${shown}: ${why}. Overwrite it with the backup? (n keeps your version)`,
        rule: hard ? "breaking hard links" : "overwriting",
      },
      signal,
    )
    return a === "once" || a === "session"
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
    this.store.dispatch({ type: "set-items", items: itemsFromMessages(s.messages, this.subagentLoader(s.id)) })
    this.info(`Resuming "${s.title}" (reading the conversation again…)`)
    this.sawCompacted = false
    // otra conversación: las skills de la anterior ya no están en ella; vuelven las de la sesión que sigan existiendo
    // (antes de leerla: si se resume para caber, el resumen ya las nombra)
    this.skillsLoaded.clear()
    this.forgetActiveSkills()
    const skills = this.restoreSkills(s.activeSkills ?? [])
    // el modelo fijado de la sesión, si todavía se puede usar (antes de leerla: un pin de la nube la lee la nube, sin
    // releerla entera en el motor local)
    const prevPin = this.router?.pin ?? null
    const prevSession = agent.session
    const { route: prevRoute, privacy: prevPrivacy } = this.store.getState()
    const pin = this.restorePin(agent, s.pin ?? null, s.privacy ?? "local")
    try {
      agent.think = s.think
      this.store.dispatch({ type: "set-think", think: s.think })
      // el modo con el que se guardó (la cabecera lo muestra)
      this.mode = agent.mode = s.mode === "plan" ? "plan" : "build"
      this.store.dispatch({ type: "mode", mode: this.mode })
      // un plan escrito mientras vivió la sesión (de su inicio a su último guardado; lo posterior es de otra) se cita al
      // pasar a build, si su último mensaje fue en plan
      const since = Date.parse(s.createdAt)
      const until = Date.parse(s.updatedAt)
      await agent.restore(s.messages, { ...(Number.isFinite(since) ? { planSince: since } : {}), ...(Number.isFinite(until) ? { planUntil: until } : {}) })
    } catch (e) {
      // la conversación quedó a medias: ningún punto puede rebobinarla
      agent.checkpoints = checkpointsFor(agent.checkpoints, agent.messages, false)
      // y nada de la sesión que no se pudo retomar queda puesto: ni sus skills (con sus skills.allow) ni su pin
      this.forgetActiveSkills()
      if (pin !== null && this.router) {
        this.router.pin = prevPin
        if (!agent.busy) agent.setSession(prevSession)
        // la cabecera vuelve al modelo y a la insignia de antes (los que puso restorePin eran del pin deshecho)
        this.store.dispatch({ type: "set-header", route: prevRoute, privacy: prevPrivacy })
      }
      this.info(`Could not resume: ${errMsg(e)}`, "error")
      return
    }
    // los puntos de control de la sesión (para /undo después de /resume). Si la conversación se resumió para caber, o
    // cambió de largo al limpiarla, sus turnos ya no se pueden quitar de ella: /undo solo restaura los archivos
    const intact = !this.sawCompacted && agent.messages.length === s.messages.length
    agent.checkpoints = checkpointsFor(s.checkpoints ?? [], agent.messages, intact)
    const back = [pin ? `pinned: ${pin}` : "", skills.length ? `active skills: ${skills.join(", ")}` : ""].filter(Boolean).join("; ")
    if (this.sawCompacted) {
      // la conversación se resumió para caber: se sigue en una sesión nueva y el archivo original queda intacto
      this.newSession()
      this.info(`Resumed session ${s.id} as a summary; it continues as session ${this.sessionId}${back ? ` (${back})` : ""}.`)
    } else {
      this.sessionId = s.id
      this.createdAt = s.createdAt
      this.info(`Resumed session ${s.id}${back ? ` (${back})` : ""}.`)
    }
  }

  /**
   * Las skills activas de una sesión retomada (/resume, --resume): vuelven las que siguen existiendo en esta corrida (el
   * descubrimiento ya quitó las de skills.disabled), con sus skills.allow como al cargarlas; sus cuerpos, si una
   * compactación los pide, se leen del disco. Las que ya no están se avisan en una línea. Devuelve las restauradas.
   */
  private restoreSkills(names: string[]): string[] {
    const back: string[] = []
    const gone: string[] = []
    for (const n of names) {
      const s = this.skills.find((x) => x.name === n)
      if (!s) {
        gone.push(n)
        continue
      }
      this.skillsActive.add(n)
      const allow = skillAllowRules(s, this.o.config.skills.allow)
      if (allow.length > 0) this.policy.setSkillRules(n, allow)
      back.push(n)
    }
    if (gone.length > 0) this.info(`Skills of the resumed session that are no longer available were not restored: ${gone.join(", ")}.`, "warn")
    return back
  }

  /** Lo que queda en uso cuando no se restaura un pin (para el aviso): el pin de ahora, el ruteo o el motor local. */
  private modelInUse(): string {
    const pin = this.router?.pin ?? null
    if (pin === "local") return "the local engine stays pinned"
    if (pin !== null) return `${looksSecret(pin) ? "<hidden>" : pin} stays pinned`
    return this.router && this.level !== "local" && this.router.hasCloud() ? "automatic routing chooses the model" : "the local engine answers"
  }

  /**
   * El pin de una sesión retomada: se vuelve a fijar solo si el modelo sigue disponible en esta corrida, el nivel de
   * privacidad del proyecto lo deja, el nivel con que se grabó la sesión (`recorded`) también lo dejaba y su proveedor
   * tiene el consentimiento guardado (al retomar no se pregunta: /model lo pide); si no, no se fija y se avisa en una línea
   * que dice qué queda en uso. `recorded` NO es un piso de privacidad: el nivel del proyecto es la decisión vigente y manda
   * en el ruteo; solo evita fijar solo, sin que el usuario lo pida, un modelo de la nube que la sesión no podía usar
   * (/model lo fija). Sin pin guardado queda el de ahora (el de routing.pin o el de un /model de esta corrida). Un pin de
   * la nube activa la sesión de la nube, como /model. Devuelve el pin fijado, o null.
   */
  private restorePin(agent: Agent, pin: string | null, recorded: PrivacyLevel): string | null {
    if (pin === null) return null
    const shown = looksSecret(pin) ? "<hidden>" : pin.replace(/[\x00-\x1f\x7f-\x9f]/g, "?")
    if (pin === "local") {
      // sin ruteo cada mensaje va al motor local de todos modos
      if (!this.router) return null
      if (!this.localAvailable()) {
        const why = this.o.config.engine.start === "never" ? ` (engine.start "never")` : " (it could not be loaded)"
        this.info(`The resumed session was pinned to the local engine, which is off in this run${why}, so it was not pinned (${this.modelInUse()}); /model local loads it.`, "warn")
        return null
      }
      this.router.pin = "local"
      if (this.engine?.alive) agent.setSession(agent.local)
      this.store.dispatch({ type: "route", provider: "local", model: LOCAL_ORIGIN.model, reason: "pinned with /model", class: "heavy" })
      this.store.dispatch({ type: "privacy", level: this.level, seenBy: "local" })
      return "local"
    }
    const ref = parseModelRef(pin)
    const p = ref && this.providers ? this.providers.get(ref.provider) : null
    const cloud = agent.cloudSession()
    if (!ref || !p || !this.router || !cloud) {
      this.info(`The resumed session's model ${shown} is not available in this run (no key, or the provider is off), so it was not pinned (${this.modelInUse()}).`, "warn")
      return null
    }
    const level = this.level
    const policy = p.dataPolicy(ref.model)
    if (level === "local" || !levelAllows(level, policy)) {
      this.info(`The resumed session's model ${shown} is not allowed at the ${level} privacy level of this project, so it was not pinned (${this.modelInUse()}).`, "warn")
      return null
    }
    const was = harden(level, recorded)
    if (was === "local" || !levelAllows(was, policy)) {
      this.info(
        `The resumed session was recorded at the ${was} privacy level, which does not allow its model ${shown}, so it was not pinned again automatically; ${this.modelInUse()} at the project's ${level} level (/model ${shown} pins it).`,
        "warn",
      )
      return null
    }
    const consent = this.o.consent?.get(p.id)
    if (this.o.consent && consent !== true) {
      const inUse = this.modelInUse()
      this.info(
        consent === false
          ? `${p.id} is excluded (consent: no), so the resumed session's model ${shown} was not pinned (${inUse}); /privacy consent ${p.id} on gives it later.`
          : `No consent for ${p.id} is recorded, so the resumed session's model ${shown} was not pinned (${inUse}); /model ${shown} asks for it.`,
        "warn",
      )
      return null
    }
    this.router.pin = `${p.id}:${ref.model}`
    agent.setSession(cloud)
    this.store.dispatch({ type: "route", provider: p.id, model: ref.model, reason: "pinned with /model", class: "heavy" })
    this.store.dispatch({ type: "privacy", level, seenBy: p.id })
    return this.router.pin
  }

  // ---------- navegador (screenshot) ----------

  /** El navegador vivo, o uno nuevo (las capturas simultáneas comparten el arranque). Uno que se cayó se reemplaza. */
  private async ensureBrowser(path: string): Promise<Browser> {
    if (this.exiting) throw new Error("chimp is exiting")
    if (this.browser?.alive) return this.browser
    if (this.browser) {
      const dead = this.browser
      this.browser = null
      await dead.close()
    }
    this.browserStarting ??= Browser.launch({ path, noSandbox: this.o.config.browser.noSandbox })
      .then(async (b) => {
        // salir mientras arrancaba: no queda vivo
        if (this.exiting) {
          await b.close()
          throw new Error("chimp is exiting")
        }
        this.browser = b
        return b
      })
      .finally(() => {
        this.browserStarting = null
      })
    return await this.browserStarting
  }

  /** Cierra el navegador (mata su grupo de procesos y borra el perfil temporal). */
  private async closeBrowser(): Promise<void> {
    const b = this.browser
    this.browser = null
    await b?.close()
  }

  // ---------- salida ----------

  /** Salir (Ctrl+C dos veces, /exit). Idempotente: varias llamadas comparten la misma salida. */
  exit(): Promise<void> {
    if (this.exitPromise) return this.exitPromise
    this.exiting = true
    this.exitPromise = (async () => {
      try {
        // sin avisos al salir, y el progreso de la pestaña se quita
        this.notifier.close()
        this.queue = []
        // los diálogos de opciones (el abierto y los en cola) se cierran sin respuesta (nivel: local sin guardar;
        // consentimiento: no)
        this.cancelChoices()
        if (this.permissionQueue.length > 0) {
          this.cancelPermissions()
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
        // las sesiones de terminal NO mueren con chimp (es su objetivo): solo se deja de sondearlas
        this.stopSessionPoll()
        // los trabajos en segundo plano mueren con chimp
        this.jobs.dispose()
        await Promise.all([this.engine?.quit(), this.closeBrowser().catch(() => {})])
      } catch {
        // salir siempre
      } finally {
        this.stopSessionPoll()
        try {
          this.jobs.dispose()
        } catch {
          // salir siempre
        }
        // el servidor de opencode (cierra su stdin; antes de borrar la carpeta /tmp de la jaula, donde vive su XDG)
        try {
          await this.opencodeWorker?.stop()
        } catch {
          // salir siempre
        }
        // la carpeta /tmp de la sesión de la jaula (después de los trabajos, que la usaban)
        try {
          this.jail?.dispose()
        } catch {
          // salir siempre
        }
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
      this.notifier.close()
    } catch {
      // seguir
    }
    try {
      this.cancelPermissions()
    } catch {
      // seguir
    }
    try {
      this.cancelChoices()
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
    try {
      this.browser?.killNow()
    } catch {
      // seguir
    }
    try {
      this.jobs.dispose()
    } catch {
      // seguir
    }
    this.stopSessionPoll()
    try {
      // el primer paso de stop() es síncrono: cierra el stdin de opencode (y la jaula lo mata con chimp)
      void this.opencodeWorker?.stop().catch(() => {})
    } catch {
      // seguir
    }
    try {
      this.jail?.dispose()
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
