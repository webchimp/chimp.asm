// Tipos comunes de proveedores y sesiones (spec SP5 §5.1 y Decisión 1 del plan).
// - ModelProvider: un proveedor HTTP de modelos (openai-compat + perfil). El ruteo (router/) elige entre ellos.
// - ProviderSession: lo que el núcleo (core/loop.ts) le pide a la sesión activa en cada fase del turno. La sesión local
//   (providers/local.ts) hace todo dentro de la caché KV del motor; la de la nube (providers/cloud.ts) usa un ModelProvider.
import type { ChimpConfig } from "../config"
import type { AgentEvent } from "../agent/events"
import type { ParsedCall } from "../agent/parse"
import type { ToolSpec } from "../agent/template"
import type { AssistantMsg, ContentPart, Conversation, Msg, ToolResultStatus } from "../core/conversation"
import type { ToolRegistry } from "../tools/registry"

export type PrivacyLevel = "local" | "no-train" | "any"
export type DataPolicy = "local" | "no-train" | "trains"
export type TaskClass = "heavy" | "fast" | "aux" | "vision"

const LEVEL_RANK: Record<PrivacyLevel, number> = { local: 0, "no-train": 1, any: 2 }
const POLICY_RANK: Record<DataPolicy, number> = { local: 0, "no-train": 1, trains: 2 }
/** ¿Un nivel de proyecto permite mandar datos a un destino con esta política? */
export const levelAllows = (level: PrivacyLevel, policy: DataPolicy): boolean => POLICY_RANK[policy] <= LEVEL_RANK[level]

export interface ModelInfo {
  id: string
  tools: boolean
  vision: boolean
  reasoning: boolean
  parallelCalls: boolean
  /** Ventana en tokens; undefined si el catálogo no la dice (window() usa su valor por omisión). */
  context?: number
  maxOutput: number
  deprecated?: boolean
  /** El modelo no se deja apagar el razonamiento (OpenRouter: reasoning.mandatory de /models): un esfuerzo "none" o
   * "minimal" da 400, así que el perfil pide al menos "low". */
  reasoningMandatory?: true
}

export interface GenRequest {
  conv: Conversation
  model: string
  tools: ToolSpec[]
  maxTokens: number
  think: boolean
  class: TaskClass
  system: string
  /** Aplanar el turno en curso (reintento tras un 400 de historial ajeno, spec §8.6). */
  flatten?: boolean
}

export type StreamEvent =
  | { type: "reasoning"; text: string }
  | { type: "content"; text: string }
  | { type: "call-delta"; index: number; id?: string; name?: string; args?: string }
  | { type: "visible" }

export type GenFinish = "stop" | "tool_calls" | "length" | "ctx" | "interrupted"

export interface GenResult {
  msg: AssistantMsg
  finish: GenFinish
  usage?: { prompt: number; completion: number; cached?: number }
  ttftMs: number
  ms: number
  /** Encabezados de límites que vio la respuesta (x-ratelimit-*), para el limitador. */
  headers?: Record<string, string>
}

export interface ModelProvider {
  id: string
  models(): ModelInfo[]
  /** Vuelve a pedir /models (tras un 404 del modelo, spec §8.6); los que no tienen lista no lo implementan. */
  refreshModels?(signal?: AbortSignal): Promise<ModelInfo[]>
  dataPolicy(model: string): DataPolicy
  /** Deja listo lo que haga falta para generar sobre `conv` (HTTP: nada). */
  prepare(conv: Conversation, signal: AbortSignal): Promise<void>
  generate(req: GenRequest, onEvent: (e: StreamEvent) => void, signal: AbortSignal): Promise<GenResult>
  /** Tokens de `texts`: estimados en la nube (§9). */
  measure(texts: string[], model: string): Promise<number[]>
  window(model: string): { context: number; maxOutput: number; perRequest?: number }
  /** ¿El modelo ve imágenes? (las de los dos últimos pasos van en línea, Task 47). Sin esto, se supone que no. */
  sees?(model: string): boolean
}

/** Clases de error del spec §8.6. */
export type ErrorClass =
  | { kind: "minute"; retryAfterMs?: number }
  | { kind: "daily"; resetAt?: number }
  | { kind: "size" }
  | { kind: "auth" }
  | { kind: "payment" }
  | { kind: "catalog" }
  | { kind: "tool-call" }
  | { kind: "history" }
  /** `stalled`: el modelo no contestó (504/524 de pasarela o venció el reloj del stream); reintentarlo sería volver a
   * esperar, así que el ruteo pasa directo al siguiente modelo y lo deja en cooldown (SP7). `gateway`: la pasarela no
   * llegó al modelo (502/503, o un error en el stream sin código); con ruteo automático pasa al siguiente, un modelo
   * fijado con /model se reintenta una vez. */
  | { kind: "transient"; stalled?: true; gateway?: true }
  /** `consent`: el usuario negó (o cerró con Esc) el consentimiento del proveedor: fuera del turno, no un fallo del modelo. */
  | { kind: "privacy"; consent?: true }

/** Error de un proveedor ya clasificado. `visible`: ya había texto o llamadas en pantalla cuando falló. */
export class ProviderError extends Error {
  constructor(
    readonly cls: ErrorClass,
    message: string,
    readonly status?: number,
    readonly visible = false,
  ) {
    super(message)
  }
}

/** Una llamada lista para ejecutarse: la de parse.ts más el id del proveedor (nube). */
export type RunCall = ParsedCall & { callId?: string }

/** El resultado de una llamada que ya pasó por el ToolRunner (corrió o no). */
export interface CallResult {
  content: string
  status: ToolResultStatus
  /** La herramienta llegó a ejecutarse. */
  ran: boolean
  callId?: string
  name?: string
  /** Imágenes del resultado (screenshot, view_image: Task 47). */
  parts?: ContentPart[]
}

/** Lo que dejó un paso de generación. `atLimit`: se cortó en el límite de salida (maxTokensPerTurn en el motor local);
 * `cutAt`: solo la nube, el max_tokens en el que se cortó (el núcleo le pide seguir en pasos más chicos si no quedó
 * ninguna llamada que correr; sin él, como el motor local, el turno termina). `delegate`: el ruteo cayó al motor local
 * (cargado) y este paso lo debe generar la sesión local, sobre la misma conversación (spec §8.5); `why`: el fallo de la
 * nube que lo causó, para el único aviso del cambio. */
export type StepOutcome = { kind: "error" } | { kind: "answer"; calls: RunCall[]; interrupted: boolean; atLimit: boolean; cutAt?: number } | { kind: "delegate"; to: "local"; why?: string }

/** La pregunta del turno en curso (para devolverla a la entrada si el turno termina sin respuesta). */
export interface TurnQuestion {
  text: string
  uid?: string
  msg?: Msg
  added: boolean
  /** Las guardias ya empezaron el turno antes de tener su mensaje (`/skill`, `/comando`: sus `!` van en ese turno). */
  started?: boolean
}

/** Estado de la operación ocupada en curso, compartido entre el núcleo y la sesión activa. */
export interface TurnState {
  interrupted: boolean
  /** Resultados de llamadas que ya corrieron y todavía no están en la conversación (ni en un resumen). */
  pendingResults: CallResult[] | undefined
  /** La última compactación ya reemplazó la conversación por el resumen. */
  compactReplaced: boolean
  question: TurnQuestion | undefined
}

/** Lo que el núcleo le da a una sesión. */
export interface AgentHost {
  readonly conv: Conversation
  readonly config: ChimpConfig
  readonly tools: ToolRegistry
  readonly turn: TurnState
  readonly think: boolean
  /** Nota de entorno (y memoria) del primer mensaje del usuario; "" si no hay. */
  readonly env: string
  withEnvIfFirst(text: string): string
  emit(e: AgentEvent): void
  safeEmit(e: AgentEvent): void
  id(prefix: string): string
  /** Contesta como perdidas las llamadas que ya pasaron por el ToolRunner (las que corrieron dicen que corrieron). */
  answerLost(results: CallResult[], reason: string): Promise<void>
  /** Task 38: la nota de las skills activas que la sesión local pone al final del resumen al compactar ("" sin ninguna). */
  skillsNote?: () => string
}

/** La sesión activa (Decisión 1). Cada método corre dentro de una operación ocupada del núcleo. */
export interface ProviderSession {
  readonly id: string
  /** Al arrancar: deja lista la conversación vacía (local: especiales y prompt de sistema en la caché). */
  init(): Promise<void>
  /** Ponerse al día con la conversación (local: reconstruir la caché). true si tuvo que resumirla. */
  prepare(): Promise<boolean>
  clear(): Promise<void>
  /** `body`: la conversación sin el sistema, ya limpia (sanitizeMsg) y con la nota de entorno. */
  restore(body: Msg[]): Promise<void>
  /** Antes de agregar la pregunta: hacer espacio. El contenido final (con la nota si es la primera) o null si no cabe (ya avisó). */
  admitUser(text: string): Promise<string | null>
  appendUser(msg: Msg): Promise<void>
  generateStep(): Promise<StepOutcome>
  appendResults(results: CallResult[]): Promise<void>
  /** Resultados cortos que deben quedar pase lo que pase (llamadas omitidas o perdidas). */
  appendToolNotes(msgs: Msg[], opts?: { evenIfInterrupted?: boolean }): Promise<void>
  dropLast(): Promise<void>
  /** Quita messages[index…] (/undo). Local: TRUNC a kvStart[index] o, si no se sabe, queda por reconstruir. */
  truncateTo(index: number): Promise<void>
  /** Vuelve a poner mensajes quitados por /undo (/redo). Local: quedan por reconstruir (se releen en el siguiente turno). */
  appendRestored(msgs: Msg[]): Promise<void>
  compact(pending?: string[], opts?: { fromTranscript?: boolean; continueTask?: boolean }): Promise<void>
  interrupt(): void
  /** Al terminar cada operación ocupada (avisos de caché, medidor de contexto). */
  settle(): void
  /** Tras una respuesta sin llamadas (aviso de contexto casi lleno). */
  afterAnswer(): void
  /** Caracteres de salida que se le dejan a cada herramienta (ToolContext.maxOutputChars) para la siguiente petición;
   * sin esto, config.toolOutputMaxChars (la sesión local). */
  toolOutputChars?(): number
  /** ¿El modelo activo ve imágenes? (Task 50) Local: nunca; nube: ModelInfo.vision del modelo pegado (o del siguiente). Sin
   * esto, no: las imágenes nuevas se describen con la sub-llamada de visión (core/vision.ts). Opcional solo para las
   * sesiones de prueba; las dos de verdad lo implementan. */
  seesImages?(): boolean
}
