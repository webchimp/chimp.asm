// El ciclo del agente (spec §4.3, §4.6). Arma el texto de la plantilla de Qwen3, lo alimenta al motor
// mensaje por mensaje (guardando la posición de la caché donde empieza cada uno), genera, ejecuta las
// herramientas pedidas y sigue hasta una respuesta sin llamadas.
//
// Invariantes:
// - Todo va al motor con MFEED/MTOKENIZE en la forma "para el motor" de la plantilla (template.ts): solo los
//   especiales de la estructura llevan el marcador 0x00, y solo los que el modelo cargado tiene como especiales
//   (`wire`, de loadSpecials; el modelo sintético no tiene <tool_call>…); el contenido (mensajes, archivos, salidas de
//   herramientas, texto libre del modelo) va sin marcar, así que su texto nunca se vuelve un token especial.
//   Todo contenido cambia sus 0x00 por U+FFFD al crear el mensaje (noNul), no solo al mandarlo: así la
//   re-lectura y dump() === plantilla siguen iguales.
// - La estructura de cada respuesta se lee por los ids especiales que generó el modelo (parseAssistantTokens),
//   y al re-renderizar el turno se marcan justo esos (los textos que generó como texto común siguen siendo
//   texto).
// - Un mensaje entra a `messages` solo después de que su FEED entró; `kvStart[i]` es la posición de la
//   caché donde empieza (undefined: va dentro del pedazo de otro, p. ej. el 2.º resultado de un grupo, o
//   todavía no está en la caché).
// - Todo texto que se alimenta empieza con "\0<|im_start|>" o "\0<|im_end|>" y termina en "\n". Si es largo
//   (más de `feedPieceBytes`) va en varios MFEED partidos solo donde el pre-tokenizador de Qwen2 ya corta
//   (feedCutOk), así los ids son los mismos que de una vez; se emite `prefill-progress` tras cada pedazo, y
//   si uno falla (Esc, error) se deshace lo alimentado desde el primero (TRUNC): igual que un solo MFEED.
// - Frontera de confianza: las formas marcadas de un mensaje (los especiales que el modelo generó dentro del
//   texto) solo las crea este agente; las de un archivo de sesión se descartan al cargarlo (sanitizeMsg).
// - `messages` nunca se pierde por un Esc ni por una falla a medias. Si la caché deja de reflejarla (Esc a
//   media re-lectura o compactación, RESET para resumir una transcripción), se marca "por reconstruir"
//   (`staleFrom`: desde qué mensaje falta) y el siguiente send()/compact() la reconstruye primero.
// - Una pregunta nunca queda sin respuesta en `messages`: si el turno termina sin que el modelo haya empezado
//   a responder (Esc, error, sin espacio), la pregunta se quita (también de la caché) y se devuelve con el
//   evento `user-returned` para que la UI la regrese a la entrada.
// - Las llamadas que sí corrieron nunca se reportan como "no corrió": si sus resultados se pierden (Esc,
//   error o caída al alimentarlos), cada una se contesta con su estado real ("ran … output lost").
// - Esc: `interrupt()` interrumpe el GEN/FEED en curso (SIGINT); entre pasos (TOKENIZE, re-lecturas,
//   antes de cada GEN o compactación) se revisa `interrupted` y se lanza `Interrupted` dejando la caché
//   consistente. Solo el cierre corto de un turno ("<|im_end|>\n", las notas de llamadas omitidas) se
//   reintenta aunque haya un Esc: el Esc ya detuvo el GEN y el turno debe quedar bien formado.
// - Un GEN que falla (error del motor o del callback de la UI) se deshace: TRUNC al inicio del turno.
// - El prompt de sistema es estático (el preámbulo es el mismo prefijo de la caché en todo proyecto y día); la
//   nota de entorno (`envNote`) va al inicio del primer mensaje del usuario de cada conversación: la primera
//   pregunta, el resumen tras compactar y el primer mensaje del usuario de una sesión restaurada que no la
//   tenga. Es parte del contenido guardado; los eventos (`user`, `user-returned`) llevan el texto sin ella.
import type { ChimpConfig } from "../config"
import { EngineCrashed, EngineError, type EngineClient, type GenResult } from "../engine/client"
import type { EndReason } from "../engine/protocol"
import { runOptionsFor, type Decision, type PermissionPolicy } from "../permissions"
import type { ToolRegistry } from "../tools/registry"
import type { Preview, ToolContext } from "../tools/types"
import { displayPath, validateArgs } from "../tools/util"
import type { AgentEvent, AgentStatus, PermissionReply, PermissionRequest, TurnEndReason } from "./events"
import { parseAssistant, parseAssistantTokens, type ParsedAssistant, type ParsedCall } from "./parse"
import {
  CONTINUE_TASK,
  PENDING_RESULTS_HEADER,
  PENDING_RESULTS_SEPARATOR,
  SUMMARY_ACK,
  SUMMARY_HEADER,
  SUMMARY_REQUEST,
  hasEnvNote,
  stripEnvNote,
} from "./prompt"
import {
  MARK,
  PREAMBLE,
  SPECIAL_TEXTS,
  generationPrompt,
  lastQueryIndex,
  noNul,
  plainText,
  renderAssistant,
  renderChunks,
  renderSystem,
  renderToolGroup,
  renderUser,
  special,
  type Chunk,
  type MarkedParts,
  type Msg,
  type ToolCallRecord,
  type ToolResultStatus,
} from "./template"

export interface AgentOptions {
  engine: EngineClient
  tools: ToolRegistry
  policy: PermissionPolicy
  config: ChimpConfig
  cwd: string
  system: string
  /** Nota de entorno (prompt.ts envNote): va al inicio del primer mensaje del usuario de cada conversación. */
  envNote?: string
  /** `signal` se aborta con interrupt() (Esc): la UI debe cerrar el diálogo; la respuesta tardía se ignora.
   * "cancelled": el diálogo se cerró sin respuesta del usuario (motor caído, chimp saliendo). */
  ask: (req: PermissionRequest, signal: AbortSignal) => Promise<PermissionReply>
  emit: (e: AgentEvent) => void
  /** Bytes máximos de cada MFEED de un texto largo (por omisión FEED_PIECE_BYTES; 0 = nunca partir). */
  feedPieceBytes?: number
  /** Caché de prefijo en disco: con la caché del motor vacía, el preámbulo se carga con LOAD si está guardado; si
   * no, se lee con MFEED y se guarda con SAVE. Sin ella, siempre MFEED. */
  prefixCache?: PrefixStore
}

/** Avisos de PrefixStore.load para la UI. */
export interface PrefixLoadHooks {
  /** Justo antes del LOAD: hay una entrada para este preámbulo y se va a cargar. */
  loading?: (tokens: number) => void
  /** La entrada existía pero no sirvió (el motor la rechazó o no coincide); la caché del motor quedó vacía. */
  rejected?: (reason: string) => void
}

/** La caché de prefijo (engine/prefix-cache.ts): LOAD del preámbulo si está guardado, SAVE después de leerlo. */
export interface PrefixStore {
  load(engine: EngineClient, text: string, hooks?: PrefixLoadHooks): Promise<{ tokens: number; ms: number; loadMs: number } | null>
  save(engine: EngineClient, text: string): Promise<boolean>
  /** Por qué la caché no sirve (carpeta de otro usuario, no es carpeta…); null si va bien. Se avisa una vez. */
  problem?(): string | null
}

export const SAMPLING = {
  think: { temp: 0.6, topP: 0.95 },
  noThink: { temp: 0.7, topP: 0.8 },
} as const

export class ContextFull extends Error {}

/** El usuario interrumpió (Esc) una operación (turno, compactación, re-lectura). */
export class Interrupted extends Error {
  constructor() {
    super("interrupted by the user")
  }
}

/** Tokens máximos del resumen de /compact. */
export const SUMMARY_MAX_TOKENS = 1024
/** Espacio libre que necesita el resumen dentro de la caché (pedido + resumen). También es lo mínimo que
 * debe ocupar lo compactable para que compactar por falta de espacio sirva de algo. */
export const SUMMARY_ROOM = 1280
/** Tamaño máximo de la transcripción que se vuelve a leer cuando no hay espacio en la caché. */
export const TRANSCRIPT_MAX_TOKENS = 4096
/** Tokens que se dejan libres tras los resultados de herramientas (además de la reserva de generación). */
export const RESULT_RESERVE = 512
/** Reserva para generar: antes de cada GEN deben quedar libres
 * min(maxTokensPerTurn, GEN_RESERVE_MAX, max(GEN_RESERVE_MIN, GEN_RESERVE_FRACTION del contexto)); si no, se
 * compacta primero cuando sirve (4915 a 32k: los ciclos de herramientas compactan hacia el 85 %). */
export const GEN_RESERVE_MAX = 8192
export const GEN_RESERVE_MIN = 2048
export const GEN_RESERVE_FRACTION = 0.15
/** Tokens del cierre "<|im_end|>\n": un GEN nunca usa este último espacio, así el turno siempre se cierra. */
export const CLOSE_TOKENS = 2
/** Más de esto no se manda a TOKENIZE (el tokenizador del motor es cuadrático en fragmentos enormes): se
 * cuenta como un token por byte, una cota superior. */
export const TOKENIZE_MAX_BYTES = 256 * 1024
/** Cada TOKENIZE lleva a lo más esto: la respuesta "TOKS n id id …" (hasta 7 bytes por id) debe caber en
 * una línea del protocolo (MAX_LINE_BYTES, 64 KiB) y un token tiene al menos un byte. */
export const TOKENIZE_PIECE_BYTES = 8192
/** Antes de tokenizar resultados se recortan a `room * esto` caracteres (cota generosa de caracteres por token). */
const MAX_CHARS_PER_TOKEN = 6
/** Mínimo de caracteres por resultado al recortar; con menos se compacta. */
const MIN_RESULT_CHARS = 400
export const CUT_NOTE = "\n… [output cut to fit the context]"
/** Resultado de una llamada que no corrió por Esc. */
export const SKIPPED_NOTE = "Error: interrupted by the user before this call ran."
/** Motivo de la pérdida de resultados cuando el Esc llega mientras se leían. */
export const LOST_BY_ESC = "interrupted by the user before this result was read"
/** Resultado de las llamadas que siguen, en la misma respuesta, a una que el usuario negó (p. ej. "editar y
 * luego correr las pruebas": si se niega la edición, las pruebas no corren). */
export const DENIED_SKIP_NOTE = "Error: not run: an earlier call in this turn was denied by the user."
/** Resultado de una llamada cuyo diálogo de permiso se canceló sin respuesta (el motor se cayó o chimp salió)
 * y de las que la siguen en la misma respuesta: no es una negación del usuario. */
export const CANCELLED_NOTE = "Error: did not run: the engine stopped or chimp exited before the user answered."
/** Tamaño de cada MFEED de un texto largo: ~60-80 tokens, unos 10 s a ~7 tok/s (prefill token por token);
 * cada pedazo es un evento prefill-progress. */
export const FEED_PIECE_BYTES = 256

/** El resultado de una llamada que ya pasó por runCalls (corrió o no). */
interface CallResult {
  content: string
  status: ToolResultStatus
  /** La herramienta llegó a ejecutarse. */
  ran: boolean
}

/** La pregunta del turno en curso (para devolverla a la entrada si el turno termina sin respuesta). */
interface TurnQuestion {
  /** El texto tal como llegó a send(). */
  text: string
  /** El id del evento `user`, si ya se emitió. */
  uid?: string
  msg?: Msg
  /** Está en `messages` (alimentada o por reconstruir). */
  added: boolean
}

const isInt = (e: unknown) => e instanceof EngineError && e.code === "INT"
const isInterrupt = (e: unknown) => e instanceof Interrupted || isInt(e)
const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e))
const utf8 = new TextEncoder()

const MAX_SPECIAL_LEN = Math.max(...SPECIAL_TEXTS.map((s) => s.length))

/** Cortar el texto en `p` (0 < p < largo) partiría un par sustituto, dejaría un 0x00 al final de un pedazo,
 * un 0x00 suelto como último pedazo, o separaría un marcador de su especial (o partiría ese especial). */
function badCut(text: string, p: number): boolean {
  const c = text.charCodeAt(p - 1)
  if (c >= 0xd800 && c <= 0xdbff) return true
  if (text[p - 1] === MARK) return true
  if (text[p] === MARK && p + 1 === text.length) return true
  const from = Math.max(0, p - 1 - MAX_SPECIAL_LEN)
  for (let q = text.lastIndexOf(MARK, p - 1); q >= from; q = q > 0 ? text.lastIndexOf(MARK, q - 1) : -1) {
    for (const s of SPECIAL_TEXTS) if (p <= q + s.length && text.startsWith(s, q + 1)) return true
  }
  return false
}

/**
 * Parte un texto en pedazos para contarlos con MTOKENIZE: de preferencia tras un salto de línea, nunca dentro
 * de un par sustituto ni entre un marcador 0x00 y su especial (ni dentro de ese especial), y de preferencia
 * no dentro de algo que parezca un token especial (<…>). Ningún pedazo es solo un 0x00 ni termina en uno.
 * Cada pedazo ocupa a lo más `maxBytes` bytes UTF-8, salvo una unidad indivisible más grande (un carácter o
 * un marcador con su especial), que va sola.
 */
export function splitForTokenize(text: string, maxBytes: number): string[] {
  const maxUnits = Math.max(1, Math.floor(maxBytes / 3)) // una unidad UTF-16 ocupa a lo más 3 bytes
  const out: string[] = []
  let start = 0
  while (start < text.length) {
    let e = Math.min(text.length, start + maxUnits)
    if (e < text.length) {
      const nl = text.lastIndexOf("\n", e - 1)
      if (nl >= start + maxUnits / 2) e = nl + 1
      else {
        const lt = text.lastIndexOf("<", e - 1)
        const gt = lt >= 0 ? text.indexOf(">", lt) : -1
        if (lt > start && e - lt <= 32 && (gt < 0 || gt >= e)) e = lt
      }
      // hacia atrás hasta un corte permitido; si no hay ninguno después de `start`, hacia adelante
      let b = e
      while (b > start && badCut(text, b)) b--
      if (b > start) e = b
      else while (e < text.length && badCut(text, e)) e++
    }
    out.push(text.slice(start, e))
    start = e
  }
  return out
}

/** Espacio para el pre-tokenizador: `\s` de JS más U+0085 (contar de más solo quita cortes posibles). */
const isWs = (ch: string | undefined) => ch !== undefined && (ch === "\u0085" || /\s/u.test(ch))

/**
 * ¿Se puede partir un MFEED en `p` sin cambiar los ids? Sí si `p` es frontera de los pedazos del
 * pre-tokenizador de Qwen2 (moe/pretok.asm:
 * `(?i:'s|'t|'re|'ve|'m|'ll|'d)|[^\r\n\p{L}\p{N}]?\p{L}+|\p{N}| ?[^\s\p{L}\p{N}]+[\r\n]*|\s*[\r\n]+|\s+(?!\S)|\s+`)
 * en el texto entero y en cada lado; el BPE nunca cruza esas fronteras. Dos casos seguros:
 * - tras un "\n" seguido de algo que no es espacio: el pedazo que tiene ese "\n" (`\s*[\r\n]+` o
 *   ` ?[^\s\p{L}\p{N}]+[\r\n]*`) termina ahí y ninguna alternativa empieza con "\n" para seguir;
 * - antes de un " " entre dos caracteres que no son espacio: lo anterior (letras, un dígito, puntuación)
 *   termina antes del espacio, y lo que sigue empieza en él (" palabra", " )") o es el espacio solo (" 5").
 * Nunca corta tras un marcador 0x00 (los especiales no tienen "\n" ni " ", así que tampoco quedan partidos).
 */
export function feedCutOk(text: string, p: number): boolean {
  if (p <= 0 || p >= text.length) return false
  const prev = text[p - 1]!
  if (prev === MARK) return false
  if (prev === "\n") return !isWs(text[p])
  const c = prev.charCodeAt(0)
  if (c >= 0xd800 && c <= 0xdbff) return false
  const after = text[p + 1]
  return text[p] === " " && !isWs(prev) && after !== undefined && !isWs(after) && after !== MARK
}

/**
 * Parte un texto para alimentarlo en varios MFEED con los mismos ids que de una vez: solo en cortes de
 * feedCutOk, de preferencia tras un salto de línea. Cada pedazo ocupa a lo más `maxBytes` bytes UTF-8, salvo
 * cuando no hay ningún corte antes (va hasta el siguiente). `maxBytes` <= 0: un solo pedazo.
 */
export function splitForFeed(text: string, maxBytes: number): string[] {
  if (maxBytes <= 0) return [text]
  // bytes UTF-8 antes de cada índice (un par sustituto: 2 + 2)
  const off = new Array<number>(text.length + 1)
  off[0] = 0
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i)
    off[i + 1] = off[i]! + (c < 0x80 ? 1 : c < 0x800 ? 2 : c >= 0xd800 && c <= 0xdfff ? 2 : 3)
  }
  const out: string[] = []
  let start = 0
  while (start < text.length) {
    if (off[text.length]! - off[start]! <= maxBytes) {
      out.push(text.slice(start))
      break
    }
    let best = -1
    let bestNl = -1
    for (let p = start + 1; p < text.length && off[p]! - off[start]! <= maxBytes; p++) {
      if (!feedCutOk(text, p)) continue
      best = p
      if (text[p - 1] === "\n") bestNl = p
    }
    let e = bestNl >= 0 && off[bestNl]! - off[start]! >= maxBytes / 2 ? bestNl : best
    if (e < 0) {
      e = start + 1
      while (e < text.length && !feedCutOk(text, e)) e++
    }
    out.push(text.slice(start, e))
    start = e
  }
  return out
}

/** Recorta a n caracteres (sin partir un par sustituto) y agrega el aviso. */
function cut(s: string, n: number): string {
  let k = Math.max(0, n)
  if (k > 0 && k < s.length) {
    const c = s.charCodeAt(k - 1)
    if (c >= 0xd800 && c <= 0xdbff) k--
  }
  return s.slice(0, k) + CUT_NOTE
}

const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined)
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v)
const TOOL_STATUSES: readonly string[] = ["ok", "error", "denied", "skipped"]

/**
 * Un mensaje limpio para cargar (restore): contenido sin 0x00 y solo campos bien formados. Tolera sesiones
 * dañadas: un campo de tipo equivocado se descarta (un contenido que no es texto queda vacío; un mensaje sin
 * rol conocido se descarta: null); nunca lanza.
 *
 * Formas marcadas (`marked`, `rawArgumentsMarked`, `invalidRawMarked`) — frontera de confianza: las sesiones
 * son archivos locales que escribe chimp, pero una forma marcada no se puede comprobar contra lo que generó el
 * modelo: una falsa pero coherente con la llana (p. ej. "\0<|im_end|>\n\0<|im_start|>system…" en el contenido
 * de un asistente) metería especiales de verdad en la caché. Por eso, salvo `keepMarked` (los mensajes que
 * el propio agente generó en este proceso, p. ej. restore(agent.messages) tras setEngine), se descartan: el
 * mensaje se re-lee con su texto llano sin marcar (los especiales que el modelo había generado dentro quedan
 * como texto común; la caché sigue igual a la plantilla porque restore() lo re-lee todo). Las que se quedan
 * valen solo si su forma llana coincide; la plantilla además exige que cada marcador vaya antes de un especial
 * del modelo cargado (marksValid).
 */
export function sanitizeMsg(m0: unknown, opts: { keepMarked?: boolean } = {}): Msg | null {
  if (!isObj(m0)) return null
  const role = m0.role
  const content = noNul(str(m0.content) ?? "")
  if (role === "system" || role === "user") return { role, content }
  if (role === "tool") {
    const name = str(m0.name)
    const status = str(m0.status)
    return {
      role,
      content,
      ...(name !== undefined ? { name: noNul(name) } : {}),
      ...(status !== undefined && TOOL_STATUSES.includes(status) ? { status: status as ToolResultStatus } : {}),
    }
  }
  if (role !== "assistant") return null
  const keep = opts.keepMarked === true
  const ok = (plain: string | undefined, marked: unknown) => {
    const w = str(marked)
    return keep && plain !== undefined && w !== undefined && plainText(w) === plain ? w : undefined
  }
  const r0 = str(m0.reasoning)
  const reasoning = r0 === undefined ? undefined : noNul(r0)
  const mk0 = isObj(m0.marked) ? m0.marked : {}
  const mc = ok(content, mk0.content)
  const mr = ok(reasoning, mk0.reasoning)
  const marked: MarkedParts = {}
  if (mc !== undefined) marked.content = mc
  if (mr !== undefined) marked.reasoning = mr
  const calls = Array.isArray(m0.toolCalls)
    ? m0.toolCalls.filter(isObj).map((c): ToolCallRecord => {
        const a = c.arguments
        const r: ToolCallRecord = { name: noNul(str(c.name) ?? ""), arguments: typeof a === "string" ? noNul(a) : isObj(a) ? a : {} }
        const raw = str(c.rawArguments)
        const inv = str(c.invalidRaw)
        if (raw !== undefined) r.rawArguments = noNul(raw)
        if (inv !== undefined) r.invalidRaw = noNul(inv)
        const ra = ok(r.rawArguments, c.rawArgumentsMarked)
        const ir = ok(r.invalidRaw, c.invalidRawMarked)
        if (ra !== undefined) r.rawArgumentsMarked = ra
        if (ir !== undefined) r.invalidRawMarked = ir
        return r
      })
    : undefined
  return {
    role,
    content,
    ...(reasoning !== undefined ? { reasoning } : {}),
    ...(calls?.length ? { toolCalls: calls } : {}),
    ...(mc !== undefined || mr !== undefined ? { marked } : {}),
  }
}

/** Resultado de un GEN. `full`: se llenó el contexto; `kept`: aun así la respuesta quedó (cerrada) en la
 * conversación; si no, se deshizo (y `parsed` está vacío). */
interface GenOutcome {
  parsed: ParsedAssistant
  reason: EndReason
  tokens: number
  full: boolean
  kept: boolean
}

export class Agent {
  messages: Msg[] = []
  /** Posición de la caché donde empieza cada mensaje (undefined: va dentro del pedazo de otro). */
  kvStart: (number | undefined)[] = []
  /** Tokens de razonamiento de cada mensaje de asistente en la caché (para decidir si conviene quitarlos). */
  thinkTokens: number[] = []
  think: boolean
  busy = false
  private interrupted = false
  private abort = new AbortController()
  private specialsLoaded = false
  private eos: number[] = []
  /** Ids que el motor reconoce como especiales (por MTOKENIZE de "\0" + texto). */
  private specialIds = new Set<number>()
  /** Los textos de SPECIAL_TEXTS que son especiales en el modelo cargado: la forma para el motor solo marca
   * esos (template.ts). Antes de cargarlos, todos (no se renderiza nada para el motor antes de loadSpecials). */
  private wire: ReadonlySet<string> = new Set(SPECIAL_TEXTS)
  private thinkEndId: number | undefined
  /** Tokens del bloque vacío "<think>\n\n</think>\n\n" del prompt de generación sin razonamiento. */
  private noThinkTokens = 0
  private warned80 = false
  private seq = 0
  /** null: la caché refleja `messages`. Si no, el índice del primer mensaje que falta en la caché. */
  private staleFrom: number | null = null
  /** Si se conoce: la posición de la caché donde termina lo válido (el mensaje `staleFrom` empezaría ahí). */
  private staleAt: number | undefined
  /** Ya se avisó (evento cache valid:false) que la caché está por reconstruir. */
  private staleAnnounced = false
  /** La última compactación ya reemplazó la conversación por el resumen (aunque su re-lectura fallara). */
  private compactReplaced = false
  /** Resultados de llamadas que ya corrieron y todavía no están en `messages` (ni en un resumen). */
  private pendingResults: CallResult[] | undefined
  /** La pregunta del send() en curso. */
  private turnQ: TurnQuestion | undefined
  /** La lectura larga en curso (prefill-progress): desde qué posición de la caché y cuántos tokens en total.
   * La abre refeedFrom (con el total ya contado) o feed() con un texto de varios pedazos. */
  private reading: { start: number; total: number; cached?: boolean; cachedTokens?: number } | null = null
  /** Ya se avisó "prefix cache disabled: …" en este agente. */
  private prefixWarned = false

  constructor(private o: AgentOptions) {
    this.think = o.config.think
  }

  get engine(): EngineClient {
    return this.o.engine
  }
  get ctx(): number {
    return this.o.engine.ready.ctx
  }
  get pos(): number {
    return this.o.engine.pos
  }
  /** false: la caché del motor está a medias (tras un Esc); el siguiente send()/compact() la reconstruye. */
  get cacheValid(): boolean {
    return this.staleFrom === null
  }

  /** Cambia de motor (tras reiniciarlo) conservando la conversación. Llamar luego a restore(messages); si
   * no, el siguiente send() la vuelve a cargar solo. */
  setEngine(engine: EngineClient): void {
    if (this.busy) throw new Error("the agent is busy")
    this.o.engine = engine
    // los ids especiales se vuelven a pedir al motor nuevo
    this.specialsLoaded = false
    this.eos = []
    this.specialIds = new Set()
    this.wire = new Set(SPECIAL_TEXTS)
    if (this.messages.length > 0) this.markStale(0)
  }

  private emit(e: AgentEvent) {
    this.o.emit(e)
  }
  /** Para limpiar tras un error: un callback roto de la UI no debe tapar el error original. */
  private safeEmit(e: AgentEvent) {
    try {
      this.o.emit(e)
    } catch {
      // ignorado a propósito
    }
  }
  private status(s: AgentStatus) {
    this.emit({ type: "status", status: s })
  }
  private id(prefix: string) {
    return `${prefix}${++this.seq}`
  }
  private emitContext() {
    this.emit({ type: "context", pos: this.pos, ctx: this.ctx })
  }
  private notice(level: "info" | "warn" | "error", text: string) {
    this.emit({ type: "notice", level, text })
  }
  private systemMsg(): Msg {
    return { role: "system", content: noNul(this.o.system) }
  }
  private get env(): string {
    return noNul(this.o.envNote ?? "")
  }
  /** El contenido de una pregunta: con la nota de entorno si la conversación todavía no tiene mensajes del usuario. */
  private withEnvIfFirst(text: string): string {
    return this.messages.some((m) => m.role === "user") ? text : this.env + text
  }

  /** Empieza una operación ocupada (send, compact, restore, init, clear): Esc la interrumpe. */
  private begin() {
    if (this.busy) throw new Error("the agent is busy")
    this.busy = true
    this.interrupted = false
    this.abort = new AbortController()
    this.pendingResults = undefined
    this.compactReplaced = false
  }

  /** Cierre común de una operación ocupada. */
  private finish() {
    this.busy = false
    if (this.staleFrom === null && this.staleAnnounced) {
      // se había avisado que estaba a medias y ya volvió a estar al día (p. ej. una compactación)
      this.staleAnnounced = false
      this.safeEmit({ type: "cache", valid: true })
    }
    this.announceStale()
    this.safeEmit({ type: "context", pos: this.pos, ctx: this.ctx })
    this.safeEmit({ type: "status", status: "idle" })
  }

  private checkInterrupt() {
    if (this.interrupted) throw new Interrupted()
  }

  interrupt(): void {
    if (!this.busy) return
    this.interrupted = true
    this.abort.abort()
    this.o.engine.interrupt()
  }

  // ---------- caché por reconstruir ----------

  /** Los mensajes desde `from` ya no están (o no se sabe si están) en la caché. */
  private markStale(from: number) {
    const f = Math.max(0, Math.min(from, this.messages.length))
    if (this.staleFrom !== null && this.staleFrom <= f) return
    this.staleFrom = f
    this.staleAt = undefined
    for (let i = f; i < this.kvStart.length; i++) this.kvStart[i] = undefined
  }

  private announceStale() {
    if (this.staleFrom === null || this.staleAnnounced || !this.o.engine.alive) return
    this.staleAnnounced = true
    this.safeEmit({ type: "cache", valid: false })
    this.safeEmit({
      type: "notice",
      level: "warn",
      text: this.interrupted
        ? "The context was left incomplete by the interruption. The conversation is kept and will be read again before the next message."
        : "The context could not be brought up to date. The conversation is kept and will be read again before the next message.",
    })
  }

  /** Reemplaza la conversación (aún no está en la caché). */
  private setConversation(msgs: Msg[]) {
    this.messages = msgs
    this.kvStart = msgs.map(() => undefined)
    this.thinkTokens = msgs.map(() => 0)
    this.warned80 = false
    this.staleFrom = 0
    this.staleAt = undefined
  }

  /** Los pedazos (forma para el motor) de la plantilla desde el mensaje k, en la forma que tendrán cuando
   * llegue la siguiente pregunta (sin razonamiento en el historial). El pedazo PREAMBLE cuenta como el 0. */
  private nextChunks(k: number): Chunk[] {
    const n = this.messages.length
    return renderChunks([...this.messages, { role: "user", content: "" }], this.o.tools.specs(), this.wire).filter((c) => {
      const i = c.index === PREAMBLE ? 0 : c.index
      return i >= k && i < n
    })
  }

  /** El inicio de pedazo con posición conocida más cercano antes de `s` (0 si no hay). */
  private chunkStart(s: number): number {
    let k = Math.min(s, this.messages.length)
    while (k > 0 && (k >= this.messages.length || this.kvStart[k] === undefined)) k--
    return k
  }

  /**
   * TRUNC a `base` (RESET si k = 0) y alimenta los mensajes desde k en su forma "siguiente pregunta". Con
   * Esc a la mitad lanza Interrupted y la caché queda válida hasta el último pedazo que entró.
   */
  private async refeedFrom(k: number, base: number, chunks = this.nextChunks(k), total?: number): Promise<void> {
    this.staleFrom = k
    this.staleAt = undefined
    for (let i = k; i < this.messages.length; i++) {
      this.kvStart[i] = undefined
      this.thinkTokens[i] = 0
    }
    if (k === 0) await this.o.engine.reset()
    else await this.o.engine.trunc(base)
    this.staleAt = this.pos
    // con el total ya contado (rebuild), un solo avance para toda la lectura (el prompt de sistema al arrancar)
    const own = total !== undefined && total > 0 && this.reading === null
    if (own) {
      this.reading = { start: this.pos, total }
      this.emitProgress(0)
    }
    try {
      for (let j = 0; j < chunks.length; j++) {
        const c = chunks[j]!
        this.checkInterrupt()
        const at = this.pos
        if (c.index === PREAMBLE && at === 0 && this.o.prefixCache) await this.feedPreamble(c.text)
        else await this.feedSure(c.text)
        this.kvStart[c.index === PREAMBLE ? 0 : c.index] = at
        const nx = chunks[j + 1]
        this.staleFrom = nx ? (nx.index === PREAMBLE ? 0 : nx.index) : this.messages.length
        this.staleAt = this.pos
        this.emitProgress()
        // solo el preámbulo pudo venir de la caché de prefijo: lo que sigue se lee
        if (this.reading?.cached) {
          this.reading.cached = false
          this.reading.cachedTokens = undefined
        }
      }
      if (own && this.pos - this.reading!.start < total) this.emitProgress(total)
    } finally {
      if (own) this.reading = null
    }
    this.staleFrom = null
    this.staleAt = undefined
  }

  /**
   * Si la caché está por reconstruir: re-lee lo que falta o, si es demasiado, resume la transcripción (con
   * un aviso). true si resumió.
   */
  private async rebuild(): Promise<boolean> {
    if (!this.specialsLoaded) await this.loadSpecials()
    if (this.messages.length === 0) this.setConversation([this.systemMsg()])
    if (this.staleFrom === null) return false
    this.status("reading")
    let k: number
    let base: number
    if (this.staleAt !== undefined && this.staleFrom > 0) {
      k = this.staleFrom
      base = this.staleAt
    } else {
      k = this.chunkStart(this.staleFrom)
      base = k === 0 ? 0 : this.kvStart[k]!
    }
    const chunks = this.nextChunks(k)
    const limit = Math.min(this.ctx * 0.9, this.o.config.maxRefeedTokens)
    let total = 0
    let tooBig = false
    for (const c of chunks) {
      total += await this.countTokens(c.text)
      this.checkInterrupt()
      if (total > limit || base + total > this.ctx * 0.95) {
        tooBig = true
        break
      }
    }
    let summarized = false
    if (tooBig && this.messages.length > 1) {
      this.notice("info", "The conversation is too long to read again, so it is being summarized instead.")
      await this.doCompact(undefined, { fromTranscript: true })
      this.status("reading")
      summarized = true
    } else await this.refeedFrom(k, base, chunks, total)
    if (this.staleAnnounced && this.staleFrom === null) {
      this.staleAnnounced = false
      this.emit({ type: "cache", valid: true })
    }
    return summarized
  }

  // ---------- motor ----------

  private checkBoundary(text: string) {
    if (!(text.startsWith(special("<|im_start|>", this.wire)) || text.startsWith(special("<|im_end|>", this.wire))) || !text.endsWith("\n"))
      throw new Error(`internal error: a FEED must start with a marked special token and end with a newline (${JSON.stringify(text.slice(0, 40))})`)
  }

  private get pieceBytes(): number {
    return this.o.feedPieceBytes ?? FEED_PIECE_BYTES
  }

  /** prefill-progress de la lectura en curso (si hay una). */
  private emitProgress(done?: number) {
    const r = this.reading
    if (!r) return
    this.safeEmit({
      type: "prefill-progress",
      done: done ?? Math.max(0, Math.min(r.total, this.pos - r.start)),
      total: r.total,
      ...(r.cached ? { cached: true, ...(r.cachedTokens !== undefined ? { cachedTokens: r.cachedTokens } : {}) } : {}),
    })
  }

  /**
   * MFEED de un texto en la forma para el motor. Si es largo va en pedazos (splitForFeed: los mismos ids
   * que de una vez) con un prefill-progress tras cada uno. Todo o nada, como un solo MFEED: si un pedazo
   * falla, o llega un Esc entre pedazos (ERR INT, salvo `evenIfInterrupted`), se deshace lo alimentado.
   */
  private async feed(text: string, opts: { evenIfInterrupted?: boolean } = {}) {
    this.checkBoundary(text)
    const pieces = splitForFeed(text, this.pieceBytes)
    // los cierres cortos que deben entrar aunque haya un Esc no muestran avance (contar podría dar Interrupted)
    const own = pieces.length > 1 && this.reading === null && !opts.evenIfInterrupted
    const start = this.pos
    try {
      if (own) {
        let total = 0
        for (const p of pieces) total += await this.countTokens(p)
        this.reading = { start, total }
        this.emitProgress(0)
      }
      for (let i = 0; i < pieces.length; i++) {
        // un Esc entre pedazos no tiene MFEED en curso que lo reciba: se trata como el ERR INT de un solo MFEED
        if (i > 0 && this.interrupted && !opts.evenIfInterrupted) throw new EngineError("INT", [])
        await this.o.engine.mfeed(pieces[i]!)
        this.emitProgress()
      }
      // el conteo puede ser una cota (un pedazo enorme cuenta un token por byte): el final siempre llega
      if (own && this.pos - start < this.reading!.total) this.emitProgress(this.reading!.total)
    } catch (e) {
      if (this.pos !== start) await this.rollbackTo(start)
      if (e instanceof EngineError && e.code === "CTX") throw new ContextFull(`the context is full (${e.args.join(" / ")} tokens)`)
      throw e
    } finally {
      if (own) this.reading = null
    }
  }

  /**
   * FEED que reintenta un ERR INT perdido (un SIGINT tardío; la caché no cambió). Si el usuario sí pidió
   * interrumpir, lanza Interrupted en vez de reintentar, salvo `evenIfInterrupted` (cierres cortos de turno).
   */
  private async feedSure(text: string, opts: { evenIfInterrupted?: boolean } = {}) {
    for (let i = 0; ; i++) {
      try {
        return await this.feed(text, opts)
      } catch (e) {
        if (!isInt(e)) throw e
        if (this.interrupted && !opts.evenIfInterrupted) throw new Interrupted()
        if (i >= 5) throw e
      }
    }
  }

  /**
   * El preámbulo en una caché vacía: LOAD de la caché de prefijo si está; si no, MFEED como siempre y luego SAVE.
   * Una falla de la caché nunca impide leerlo: se avisa y se sigue con MFEED desde una caché vacía (solo una caída
   * del motor se propaga). El aviso del tiempo sale solo cuando la conversación es solo el sistema (arranque,
   * /clear), no en compactaciones.
   */
  private async feedPreamble(text: string) {
    const pc = this.o.prefixCache!
    const engine = this.o.engine
    const announce = this.messages.length <= 1
    const t0 = performance.now()
    let hit: { tokens: number; ms: number } | null = null
    let failed = false
    try {
      hit = await pc.load(engine, text, {
        loading: (tokens) => {
          // la UI (splash, fila de estado) muestra "cargando de la caché" en vez del avance del MFEED
          if (this.reading) {
            this.reading.cached = true
            this.reading.cachedTokens = tokens
            this.emitProgress(0)
          }
        },
        rejected: (reason) =>
          this.safeEmit({ type: "notice", level: "warn", text: `The prefix cache entry could not be used (${reason}); reading the system prompt instead.` }),
      })
    } catch (e) {
      if (e instanceof EngineCrashed) throw e
      failed = true
      this.safeEmit({ type: "notice", level: "warn", text: `The prefix cache failed (${errMsg(e)}); reading the system prompt instead.` })
    }
    if (this.reading?.cached && !hit) {
      this.reading.cached = false
      this.reading.cachedTokens = undefined
      this.emitProgress(0)
    }
    if (hit) {
      if (announce) this.notice("info", `System prompt loaded from the prefix cache (${hit.tokens} tokens in ${(hit.ms / 1000).toFixed(1)} s).`)
      return
    }
    // tras una falla la caché del motor puede no ser la que cree el cliente (un LOAD a medias vacía la del motor):
    // RESET la deja vacía y pone `pos` al día
    if (failed || engine.pos !== 0) await engine.reset()
    await this.feedSure(text)
    let saved = false
    try {
      saved = await pc.save(engine, text)
    } catch (e) {
      if (e instanceof EngineCrashed) throw e
    }
    this.warnDisabled(pc)
    if (announce) this.notice("info", `System prompt read in ${((performance.now() - t0) / 1000).toFixed(1)} s (${this.pos} tokens)${saved ? "; saved to the prefix cache" : ""}.`)
  }

  /** Un aviso, una sola vez, de por qué la caché de prefijo no sirve (carpeta de otro usuario, no es carpeta…). */
  private warnDisabled(pc: PrefixStore) {
    let why: string | null = null
    try {
      why = pc.problem?.() ?? null
    } catch {
      // el aviso no importa aquí
    }
    if (!why || this.prefixWarned) return
    this.prefixWarned = true
    this.safeEmit({ type: "notice", level: "warn", text: `prefix cache disabled: ${why}` })
  }

  /** MTOKENIZE; el motor real contesta ERR INT si le llega un SIGINT perdido: se reintenta, salvo Esc. */
  private async tokenize(text: string): Promise<number[]> {
    for (let i = 0; ; i++) {
      try {
        return await this.o.engine.mtokenize(text)
      } catch (e) {
        if (!isInt(e)) throw e
        if (this.interrupted) throw new Interrupted()
        if (i >= 5) throw e
      }
    }
  }

  /** Tokens de un texto en la forma para el motor, para presupuestar (no es exacto si se parte: cada corte
   * suma a lo más unos tokens). */
  private async countTokens(text: string): Promise<number> {
    const bytes = utf8.encode(text).length
    if (bytes > TOKENIZE_MAX_BYTES) return bytes
    if (bytes <= TOKENIZE_PIECE_BYTES) return (await this.tokenize(text)).length
    let n = 0
    for (const p of splitForTokenize(text, TOKENIZE_PIECE_BYTES)) n += (await this.tokenize(p)).length
    return n
  }

  /** Tokens especiales del modelo: los textos de SPECIAL_TEXTS que con el marcador dan un solo id (así
   * funciona igual con el modelo sintético). Primero todos juntos; si no salen uno por uno, de a uno. */
  private async loadSpecials() {
    const ids = new Map<string, number>()
    const all = await this.tokenize(SPECIAL_TEXTS.map((s) => MARK + s).join(""))
    if (all.length === SPECIAL_TEXTS.length) SPECIAL_TEXTS.forEach((s, i) => ids.set(s, all[i]!))
    else
      for (const s of SPECIAL_TEXTS) {
        const t = await this.tokenize(MARK + s)
        if (t.length === 1) ids.set(s, t[0]!)
      }
    this.specialIds = new Set()
    for (const [s, id] of ids) {
      this.specialIds.add(id)
      this.o.engine.specialText.set(id, s)
    }
    // la forma para el motor marca solo estos textos (los demás de la estructura van como texto común)
    this.wire = new Set(ids.keys())
    this.thinkEndId = ids.get("</think>")
    this.noThinkTokens = (await this.tokenize(generationPrompt(false, this.wire).slice(generationPrompt(true, this.wire).length))).length
    this.eos = ["<|im_end|>", "<|endoftext|>"].map((s) => ids.get(s)).filter((x): x is number => x !== undefined)
    this.specialsLoaded = true
  }

  /** Alimenta el texto de un mensaje y, si entra, lo agrega a la conversación. */
  private async append(m: Msg, text: string) {
    const start = this.pos
    await this.feed(text)
    this.messages.push(m)
    this.kvStart.push(start)
    this.thinkTokens.push(0)
  }

  /**
   * Agrega mensajes que deben quedar en la conversación pase lo que pase (resultados, la pregunta tras
   * compactar): se alimentan si la caché está al día; si el FEED falla, quedan marcados por reconstruir.
   */
  private async appendKeep(msgs: Msg[], text: string, opts: { evenIfInterrupted?: boolean } = {}) {
    const idx = this.messages.length
    const start = this.pos
    let fed = false
    let err: unknown
    if (this.staleFrom === null && this.o.engine.alive) {
      try {
        await this.feedSure(text, opts)
        fed = true
      } catch (e) {
        err = e
      }
    }
    msgs.forEach((m, i) => {
      this.messages.push(m)
      this.kvStart.push(fed && i === 0 ? start : undefined)
      this.thinkTokens.push(0)
    })
    if (!fed && this.o.engine.alive) this.markStale(idx)
    if (err !== undefined) throw err
  }

  /** Deshace en la caché lo alimentado desde `start` (un turno a medias). */
  private async rollbackTo(start: number) {
    if (!this.o.engine.alive) return
    try {
      await this.o.engine.trunc(start)
    } catch {
      this.markStale(this.messages.length)
    }
  }

  /** Quita el último mensaje de la conversación y, si estaba en la caché, también de ahí. */
  private async dropLast() {
    const i = this.messages.length - 1
    if (i < 0) return
    const start = this.kvStart[i]
    this.messages.pop()
    this.kvStart.pop()
    this.thinkTokens.pop()
    if (this.staleFrom !== null && this.staleFrom <= i) return // ya faltaba desde antes: se reconstruye
    if (!this.o.engine.alive) return
    this.staleFrom = null
    this.staleAt = undefined
    if (start === undefined) this.markStale(i)
    else await this.rollbackTo(start)
  }

  async init(): Promise<void> {
    this.begin()
    try {
      await this.loadSpecials()
      this.setConversation([this.systemMsg()])
      await this.rebuild()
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
  async send(text: string): Promise<TurnEndReason> {
    this.begin()
    const t: TurnQuestion = { text, added: false }
    this.turnQ = t
    try {
      let reason: TurnEndReason
      try {
        reason = await this.runTurn(noNul(text), t)
      } catch (e) {
        reason = await this.turnFailed(e)
      }
      try {
        await this.settleQuestion(t)
      } catch {
        // el resultado del turno es lo que importa
      }
      this.safeEmit({ type: "turn-end", reason })
      return reason
    } finally {
      this.turnQ = undefined
      this.finish()
    }
  }

  private async runTurn(text: string, t: TurnQuestion): Promise<TurnEndReason> {
    this.status("reading")
    await this.rebuild()
    this.checkInterrupt()
    await this.stripPreviousThinking()
    this.checkInterrupt()
    // la nota de entorno va solo en el primer mensaje del usuario; se decide de nuevo después de una compactación
    const need = (await this.countTokens(renderUser(this.withEnvIfFirst(text), this.wire))) + 256
    this.checkInterrupt()
    if (this.systemEnd + need > this.ctx) {
      this.notice("error", `The message is too long for the context (${need} tokens, ${this.ctx - this.systemEnd} available).`)
      return "error"
    }
    // con solo el prompt de sistema no hay nada que compactar: si el mensaje cabe, se acepta
    if (this.pos + need > this.ctx * 0.95 && this.messages.length > 1) {
      await this.doCompact()
      this.checkInterrupt()
      this.status("reading")
    }
    if (this.pos + need > this.ctx) {
      this.notice("error", `The message is too long for the context (${need} tokens).`)
      return "error"
    }
    const content = this.withEnvIfFirst(text)
    const userText = renderUser(content, this.wire)
    const msg: Msg = { role: "user", content }
    t.uid = this.id("u")
    t.msg = msg
    this.emit({ type: "user", id: t.uid, text })
    await this.append(msg, userText)
    t.added = true
    this.emitContext()
    for (let step = 0; step < this.o.config.maxToolSteps; step++) {
      this.checkInterrupt()
      // antes de cada GEN (también el primero): sin la reserva libre se compacta primero, si sirve
      if (this.needsRoomForGen() && this.canCompactForRoom()) {
        await this.compactForRoom()
        this.checkInterrupt()
      }
      let g = await this.generate(!this.canCompactForRoom())
      if (g.full && !g.kept && this.canCompactForRoom()) {
        // se llenó el contexto: el turno ya se deshizo; se compacta y se genera otra vez (una vez por paso)
        this.checkInterrupt()
        this.notice("info", "The context filled up during the answer: compacting the conversation and answering again.")
        await this.compactForRoom()
        this.checkInterrupt()
        g = await this.generate(true)
      }
      if (g.full) {
        this.notice(
          "error",
          g.kept
            ? `The context filled up during the answer (it was cut after ${g.tokens} tokens). Use /compact or /clear and ask again.`
            : "The context is full: there is no room for an answer. Use /compact or /clear and ask again.",
        )
        return "error"
      }
      if (g.reason === "int" || this.interrupted) {
        // llamadas ya escritas pero no ejecutadas: se contestan como omitidas (caché y mensajes iguales)
        await this.closeUnansweredCalls(SKIPPED_NOTE, true)
        return "interrupted"
      }
      if (g.parsed.calls.length === 0) {
        if (g.reason === "limit") this.notice("warn", `The answer stopped at the limit of ${this.o.config.maxTokensPerTurn} tokens.`)
        this.warnIfFull()
        return "done"
      }
      const results = await this.runCalls(g.parsed.calls)
      this.pendingResults = results
      await this.feedToolResults(results)
      if (this.interrupted) return "interrupted"
    }
    this.notice("warn", `Stopped after ${this.o.config.maxToolSteps} tool steps.`)
    return "limit"
  }

  /** Un turno que lanzó: las llamadas sin respuesta se contestan (con su estado real si ya corrieron). */
  private async turnFailed(e: unknown): Promise<TurnEndReason> {
    const interrupted = isInterrupt(e)
    try {
      if (this.pendingResults) await this.answerLost(this.pendingResults, interrupted ? LOST_BY_ESC : errMsg(e))
      else
        await this.closeUnansweredCalls(
          interrupted ? SKIPPED_NOTE : `Error: this call did not run (${errMsg(e)}).`,
          true,
          interrupted ? "skipped" : "error",
        )
    } catch {
      // el error original es el que importa
    }
    this.pendingResults = undefined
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
      await this.dropLast()
      t.added = false
    }
    if (!t.added) this.safeEmit({ type: "user-returned", ...(t.uid !== undefined ? { id: t.uid } : {}), text: t.text })
  }

  private warnIfFull() {
    if (!this.warned80 && this.pos > this.ctx * 0.8) {
      this.warned80 = true
      const pct = Math.round((100 * this.pos) / this.ctx)
      this.notice(
        "warn",
        `Context ${pct}% full. Run /compact to summarize it now; otherwise it is summarized automatically when a new message would pass 95% or when fewer than ${this.genReserve()} tokens are left for an answer.`,
      )
    }
  }

  /** Dónde termina el prompt de sistema en la caché. */
  private get systemEnd(): number {
    return this.messages.length > 1 ? (this.kvStart[1] ?? this.pos) : this.pos
  }

  /** Lo que se deja libre para que el modelo responda: min(maxTokensPerTurn, 8192, max(2048, 15 % del contexto)). */
  private genReserve(): number {
    return Math.min(this.o.config.maxTokensPerTurn, GEN_RESERVE_MAX, Math.max(GEN_RESERVE_MIN, Math.floor(this.ctx * GEN_RESERVE_FRACTION)))
  }

  private needsRoomForGen(): boolean {
    return this.pos > this.ctx * 0.95 || this.ctx - this.pos < this.genReserve()
  }

  /** Hasta dónde pueden llenar la caché los resultados de herramientas. */
  private resultsLimit(): number {
    return Math.min(this.ctx * 0.95 - RESULT_RESERVE, this.ctx - this.genReserve())
  }

  /**
   * Compactar para hacer espacio solo sirve si lo compactable ocupa más que un resumen (SUMMARY_ROOM): si la
   * conversación ya es casi solo un resumen, compactar otra vez no libera nada (evita ciclos sin progreso).
   */
  private canCompactForRoom(): boolean {
    const q = this.messages.length - 1
    const last = this.messages[q]
    const from = this.kvStart[1]
    if (last?.role === "user" && lastQueryIndex(this.messages) === q) {
      if (q <= 1) return false
      const to = this.kvStart[q]
      return from === undefined || to === undefined || to - from > SUMMARY_ROOM
    }
    if (this.messages.length <= 1) return false
    return from === undefined || this.pos - from > SUMMARY_ROOM
  }

  /**
   * Hace espacio para generar. Si lo último es la pregunta del usuario, se compacta lo anterior y la pregunta
   * se vuelve a poner tal cual (si la compactación falla, la pregunta sale de la conversación y vuelve a la
   * entrada); si es un ciclo de herramientas, se resume todo y se pide seguir la tarea.
   */
  private async compactForRoom(): Promise<void> {
    const q = this.messages.length - 1
    const last = this.messages[q]!
    if (last.role === "user" && lastQueryIndex(this.messages) === q) {
      await this.o.engine.trunc(this.kvStart[q]!)
      this.messages.pop()
      this.kvStart.pop()
      this.thinkTokens.pop()
      try {
        await this.doCompact()
      } catch (e) {
        // no se vuelve a poner: así no quedan dos preguntas seguidas; send() la devuelve a la entrada
        if (this.turnQ?.msg === last) this.turnQ.added = false
        throw e
      }
      this.status("reading")
      await this.appendKeep([last], renderUser(last.content, this.wire))
      return
    }
    await this.doCompact(undefined, { continueTask: true })
    this.status("reading")
  }

  /** Quita el razonamiento del ciclo anterior (como la plantilla) si re-leer lo que sigue cuesta a lo más
   * stripThinkingMaxRefeed tokens; si no, se queda (la caché difiere de la plantilla en eso). */
  private async stripPreviousThinking() {
    const q = lastQueryIndex(this.messages)
    if (q <= 0 || this.messages[q]!.role !== "user") return
    let k = -1
    let saved = 0
    for (let i = q + 1; i < this.messages.length; i++) {
      if (this.messages[i]!.role !== "assistant") continue
      if (k < 0) k = i
      saved += this.thinkTokens[i] ?? 0
    }
    if (k < 0 || saved === 0) return
    const start = this.kvStart[k]
    if (start === undefined) return
    const refeed = this.pos - start - saved
    if (refeed > this.o.config.stripThinkingMaxRefeed) return
    await this.refeedFrom(k, start)
  }

  /**
   * Un turno del asistente. El GEN nunca usa los últimos CLOSE_TOKENS de la caché (el cierre siempre
   * cabe). Si se llena el contexto: con `keepIfFull` la respuesta cortada se cierra y se guarda; si no, se
   * deshace (para compactar y reintentar). Cualquier otra falla deshace el turno y se relanza.
   */
  private async generate(keepIfFull: boolean): Promise<GenOutcome> {
    const start = this.pos
    const index = this.messages.length
    const think = this.think
    this.checkInterrupt()
    await this.feed(generationPrompt(think, this.wire))
    if (this.interrupted) {
      // Esc justo cuando terminaba el FEED del prompt: no se genera
      await this.rollbackTo(start)
      throw new Interrupted()
    }
    const id = this.id("a")
    const discarded = (tokens: number): GenOutcome => ({ parsed: parseAssistant("", think), reason: "ctx", tokens, full: true, kept: false })
    const discard = async () => {
      await this.rollbackTo(start)
      this.safeEmit({ type: "assistant-discard", id })
    }
    const want = this.o.config.maxTokensPerTurn
    const max = Math.min(want, this.ctx - this.pos - CLOSE_TOKENS)
    let raw = ""
    let n = 0
    let thinkEnd = 0
    let r: GenResult
    let full: boolean
    try {
      this.status("generating")
      this.emit({ type: "assistant-start", id, think })
      if (this.interrupted) {
        // Esc antes de mandar el GEN (un SIGINT sin GEN en curso se perdería): igual que END int 0
        await discard()
        throw new Interrupted()
      }
      if (max <= 0) {
        await discard()
        return discarded(0)
      }
      const s = think ? SAMPLING.think : SAMPLING.noThink
      const t0 = performance.now()
      r = await this.o.engine.gen({ max, temp: s.temp, topP: s.topP, seed: 0, stop: this.eos }, (t) => {
        raw += t.text
        if (!t.flush) n++
        // el PRIMER </think> cierra el razonamiento (como parseAssistantTokens); otro después es contenido
        if (thinkEnd === 0 && t.id === this.thinkEndId && !t.flush) thinkEnd = n
        const secs = (performance.now() - t0) / 1000
        this.emit({ type: "assistant-delta", id, raw, tokens: n, tokPerSec: secs > 0 ? n / secs : 0 })
      })
      if (r.reason === "int" && r.tokens === 0) {
        // Esc antes del primer token (END int 0): como el Esc tras el prompt, sin respuesta vacía en la
        // conversación; el turno se deshace y la pregunta vuelve a la entrada
        await discard()
        throw new Interrupted()
      }
      full = r.reason === "ctx" || (r.reason === "limit" && max < want && r.tokens >= max)
      if (full && (!keepIfFull || r.reason === "ctx")) {
        await discard()
        return discarded(r.tokens)
      }
      // Cierre del turno: si el último token es un EOS se cambia por "<|im_end|>\n" (como la plantilla);
      // si no (límite, interrupción) se agrega.
      const last = r.ids.at(-1)
      if (last !== undefined && this.eos.includes(last)) await this.o.engine.trunc(r.pos - 1)
      await this.feedSure(special("<|im_end|>", this.wire) + "\n", { evenIfInterrupted: true })
    } catch (e) {
      if (e instanceof Interrupted) throw e // ya se deshizo arriba
      if (e instanceof EngineCrashed) this.safeEmit({ type: "assistant-discard", id })
      else await discard()
      throw e
    }
    // la estructura por ids: un "<tool_call>" que el modelo escribió como texto sigue siendo texto
    const parsed = parseAssistantTokens(r.ids, r.pieces, think, this.specialIds)
    const toolCalls: ToolCallRecord[] = parsed.calls.map((c) =>
      c.ok
        ? {
            name: c.name,
            arguments: c.arguments,
            ...(c.rawArguments !== undefined ? { rawArguments: c.rawArguments } : {}),
            ...(c.rawArgumentsMarked !== undefined ? { rawArgumentsMarked: c.rawArgumentsMarked } : {}),
          }
        : { name: "", arguments: "", invalidRaw: c.raw, ...(c.rawMarked !== undefined ? { invalidRawMarked: c.rawMarked } : {}) },
    )
    const msg: Msg = {
      role: "assistant",
      content: parsed.content,
      reasoning: parsed.reasoning,
      ...(toolCalls.length ? { toolCalls } : {}),
      ...(parsed.marked ? { marked: parsed.marked } : {}),
    }
    this.messages.push(msg)
    this.kvStart.push(start)
    // razonamiento en la caché: hasta </think>; todo si quedó abierto (interrumpido); sin razonamiento,
    // el bloque vacío del prompt (la plantilla lo quita del historial).
    const thinkTokens = think ? (parsed.thinkingOpen ? n : thinkEnd) : this.noThinkTokens
    this.thinkTokens.push(thinkTokens)
    this.emit({ type: "assistant-end", id, parsed, reason: full ? "ctx" : r.reason, tokens: r.tokens, ms: r.ms })
    this.emitContext()
    // Con llamadas y sin razonamiento, la plantilla escribe este turno sin el bloque <think> vacío en cuanto
    // deja de ser el último mensaje (o sea, ya): se re-lee sin él si es barato (como al quitar el razonamiento).
    if (parsed.calls.length > 0 && parsed.reasoning.trim() === "" && thinkTokens > 0 && !this.interrupted && r.reason !== "int") {
      if ((await this.countTokens(renderAssistant(msg, false, this.wire))) <= this.o.config.stripThinkingMaxRefeed) await this.refeedFrom(index, start)
    }
    return { parsed, reason: full ? "ctx" : r.reason, tokens: r.tokens, full, kept: true }
  }

  private toolCtx(): ToolContext {
    return {
      cwd: this.o.cwd,
      signal: this.abort.signal,
      maxOutputChars: this.o.config.toolOutputMaxChars,
      bashTimeoutMs: this.o.config.bashTimeoutMs,
    }
  }

  /** Pregunta al usuario; null si llega un Esc antes de la respuesta (la señal se aborta para la UI). */
  private askUser(req: PermissionRequest): Promise<PermissionReply | null> {
    const signal = this.abort.signal
    if (signal.aborted) return Promise.resolve(null)
    return new Promise((resolve, reject) => {
      const onAbort = () => resolve(null)
      signal.addEventListener("abort", onAbort, { once: true })
      const done = () => signal.removeEventListener("abort", onAbort)
      let p: Promise<PermissionReply>
      try {
        p = Promise.resolve(this.o.ask(req, signal))
      } catch (e) {
        done()
        reject(e)
        return
      }
      p.then(
        (a) => {
          done()
          resolve(a)
        },
        (e) => {
          done()
          reject(e)
        },
      )
    })
  }

  private async runCalls(calls: ParsedCall[]): Promise<CallResult[]> {
    const results: CallResult[] = []
    /** Por qué las llamadas que quedan de esta respuesta no corren: el usuario negó una (pueden depender de
     * ella) o un diálogo se canceló sin respuesta (el motor se cayó o chimp sale; no es una negación). */
    let skipRest: string | null = null
    for (const c of calls) {
      const id = this.id("t")
      let tRun: number | undefined
      let waitMs: number | undefined
      let finished = false
      const finish = (ok: boolean, output0: string, extra: { denied?: boolean; skipped?: boolean; display?: Preview } = {}) => {
        if (finished) return
        finished = true
        const output = noNul(output0) // el resultado no trae 0x00 (sería un marcador falso)
        this.safeEmit({
          type: "tool-end",
          id,
          ok,
          denied: extra.denied ?? false,
          ...(extra.skipped ? { skipped: true } : {}),
          output,
          display: extra.display,
          durationMs: tRun === undefined ? 0 : performance.now() - tRun,
          ...(waitMs !== undefined ? { waitMs } : {}),
        })
        results.push({ content: output, status: ok ? "ok" : extra.skipped ? "skipped" : extra.denied ? "denied" : "error", ran: tRun !== undefined })
      }
      if (this.interrupted) {
        this.safeEmit({ type: "tool-start", id, name: c.ok ? c.name : "invalid", icon: "!", summary: "", args: c.ok ? c.arguments : {} })
        finish(false, SKIPPED_NOTE, { skipped: true })
        continue
      }
      if (skipRest !== null) {
        const tool = c.ok ? this.o.tools.get(c.name) : undefined
        let summary = ""
        try {
          summary = c.ok && tool ? tool.summary(c.arguments) : ""
        } catch {
          // un resumen roto no importa aquí
        }
        this.safeEmit({ type: "tool-start", id, name: c.ok ? c.name : "invalid", icon: tool?.icon ?? "!", summary, args: c.ok ? c.arguments : {} })
        finish(false, skipRest, { skipped: true })
        continue
      }
      try {
        const outcome = await this.runCall(c, id, finish, {
          started: () => {
            tRun = performance.now()
          },
          waited: (ms) => {
            waitMs = ms
          },
        })
        if (outcome === "user-denied") skipRest = DENIED_SKIP_NOTE
        else if (outcome === "cancelled") skipRest = CANCELLED_NOTE
      } catch (e) {
        finish(false, `Error: ${errMsg(e)}`)
      }
    }
    return results
  }

  private async runCall(
    c: ParsedCall,
    id: string,
    finish: (ok: boolean, output: string, extra?: { denied?: boolean; skipped?: boolean; display?: Preview }) => void,
    timing: { started: () => void; waited: (ms: number) => void },
  ): Promise<"user-denied" | "cancelled" | void> {
    if (!c.ok) {
      this.emit({ type: "tool-start", id, name: "invalid", icon: "!", summary: c.raw.slice(0, 80), args: {} })
      finish(false, `Error: ${c.error}. Write the call again as <tool_call>\n{"name": "<tool>", "arguments": {...}}\n</tool_call> with valid JSON.`)
      return
    }
    const tool = this.o.tools.get(c.name)
    const args = c.arguments
    let summary = ""
    try {
      summary = tool ? tool.summary(args) : ""
    } catch {
      // un resumen roto no detiene la llamada
    }
    this.emit({ type: "tool-start", id, name: c.name, icon: tool?.icon ?? "?", summary, args })
    if (!tool) {
      const r = await this.o.tools.run(c.name, args, this.toolCtx())
      finish(false, r.output)
      return
    }
    // Argumentos inválidos: el error va al modelo sin preguntarle al usuario por una llamada que fallaría.
    // decide() es asíncrona (verifica el repositorio para un git de solo lectura).
    let d: Decision
    try {
      validateArgs(tool.spec, args)
      d = await this.o.policy.decide(tool, args)
    } catch (e) {
      finish(false, `Error: ${errMsg(e)}`)
      return
    }
    if (this.interrupted) {
      finish(false, SKIPPED_NOTE, { skipped: true })
      return
    }
    if (d.kind === "deny") {
      finish(false, `Error: permission denied (${d.reason}).`, { denied: true })
      return
    }
    let expectedHash: string | undefined
    if (d.kind === "ask") {
      this.status("asking")
      this.emit({ type: "tool-status", id, status: "asking" })
      let preview: Preview
      try {
        preview = tool.preview
          ? await tool.preview(args, this.toolCtx())
          : { kind: "path", path: displayPath(tool.paths(args, this.o.cwd)[0] ?? this.o.cwd, this.o.cwd) }
      } catch (e) {
        preview = { kind: "error", message: errMsg(e) }
      }
      // La vista previa falla con lo mismo que fallaría la ejecución (old_string no está, ruta con ~…).
      if (preview.kind === "error") {
        finish(false, `Error: ${preview.message}`)
        return
      }
      const note = preview.kind === "diff" ? preview.note : undefined
      const t0 = performance.now()
      let ans: PermissionReply | null
      try {
        ans = await this.askUser({ id, tool: c.name, icon: tool.icon, summary, preview, ...(note ? { note } : {}), rule: d.rule })
      } finally {
        timing.waited(performance.now() - t0)
      }
      if (ans === null || this.interrupted) {
        finish(false, "Error: interrupted by the user; this call did not run.", { denied: true })
        return
      }
      if (ans === "cancelled") {
        finish(false, CANCELLED_NOTE, { skipped: true })
        return "cancelled"
      }
      if (ans === "deny") {
        finish(false, "Error: the user denied this tool call. Do not retry it; ask the user how to continue.", { denied: true })
        return "user-denied"
      }
      if (ans === "session") this.o.policy.remember(d.rule)
      // lo aprobado obliga: si el archivo cambió desde la vista previa, la herramienta falla
      if (preview.kind === "diff") expectedHash = preview.baseHash
    }
    this.status("tool")
    this.emit({ type: "tool-status", id, status: "running" })
    timing.started()
    const r = await this.o.tools.run(c.name, args, this.toolCtx(), {
      ...runOptionsFor(d),
      ...(expectedHash !== undefined ? { expectedHash } : {}),
    })
    finish(r.ok, r.output, { display: r.display })
  }

  /** Si el último mensaje es un asistente con llamadas sin respuesta, las contesta con `note` (por omisión
   * como omitidas; con `emitEvents` la UI recibe una tarjeta "omitida" por llamada). Solo para llamadas que
   * nunca pasaron por runCalls (las que sí pasaron van por answerLost). */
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
    await this.appendKeep(
      notes.map((content): Msg => ({ role: "tool", content, status })),
      renderToolGroup(notes, this.wire),
      { evenIfInterrupted: true },
    )
  }

  /**
   * Los resultados de llamadas que ya pasaron por runCalls no llegaron a la conversación (Esc, error o caída
   * al alimentarlos o al hacerles espacio): cada una se contesta con su estado real. Las que corrieron dicen
   * que corrieron y que su salida se perdió; las que no corrieron (negadas, omitidas, inválidas) llevan su
   * propio resultado, que es corto. Sin tarjetas nuevas: la UI ya recibió su tool-end.
   */
  private async answerLost(results: CallResult[], reason: string) {
    this.pendingResults = undefined // appendKeep agrega los mensajes aunque su FEED falle: nunca dos veces
    const notes = results.map((r) =>
      r.ran
        ? `Error: this call ran and ${r.status === "ok" ? "succeeded" : "failed"}, but its output was lost (${reason}). Do not assume it did nothing.`
        : r.content.length > 1000
          ? cut(r.content, 1000)
          : r.content,
    )
    await this.appendKeep(
      notes.map((content, i): Msg => ({ role: "tool", content, status: results[i]!.status })),
      renderToolGroup(notes, this.wire),
      { evenIfInterrupted: true },
    )
  }

  /**
   * Recorta textos para que `render(textos)` quepa en `room` tokens. Primero un tope por caracteres (así
   * nunca se tokenizan megabytes), luego se ajusta con TOKENIZE. null si cada texto quedaría con menos de
   * `minPer` caracteres o no se logra.
   */
  private async fitTexts(texts: string[], render: (t: string[]) => string, room: number, minPer: number): Promise<string[] | null> {
    if (texts.length === 0) return texts
    let res = texts
    const total = () => res.reduce((a, r) => a + r.length, 0)
    const maxChars = Math.max(0, Math.floor(room * MAX_CHARS_PER_TOKEN))
    if (total() > maxChars) {
      const per = Math.floor(maxChars / res.length)
      if (per < minPer) return null
      res = res.map((r) => (r.length > per ? cut(r, per) : r))
    }
    for (let attempt = 0; attempt < 6; attempt++) {
      const n = await this.countTokens(render(res))
      if (n <= room) return res
      const per = Math.floor(((Math.max(0, room) * Math.max(1, total())) / n / res.length) * 0.95)
      if (per < minPer) return null
      const next = res.map((r) => (r.length > per ? cut(r, per) : r))
      if (next.every((r, i) => r === res[i])) return null
      res = next
    }
    return null
  }

  /** Resultados de herramientas: caben (recortados si hace falta) dejando la reserva para generar; si no,
   * se compacta con ellos pendientes. Al terminar (o al quedar dentro de un resumen) ya no están pendientes;
   * si lanza antes, siguen en `pendingResults` y send() los contesta como perdidos. */
  private async feedToolResults(results: CallResult[]) {
    const contents = results.map((r) => r.content)
    const room = Math.floor(this.resultsLimit() - this.pos)
    const render = (t: string[]) => renderToolGroup(t, this.wire)
    const fitted = await this.fitTexts(contents, render, room, MIN_RESULT_CHARS)
    if (!fitted) {
      try {
        await this.doCompact(contents)
      } catch (e) {
        // si el resumen ya reemplazó la conversación, los resultados van dentro de él
        if (this.compactReplaced) this.pendingResults = undefined
        throw e
      }
      this.pendingResults = undefined
      return
    }
    const start = this.pos
    try {
      await this.feed(render(fitted))
    } catch (e) {
      if (!isInt(e)) throw e
      // Esc mientras se leían los resultados: el modelo recibe un aviso corto en su lugar.
      this.interrupted = true
      await this.answerLost(results, LOST_BY_ESC)
      this.emitContext()
      return
    }
    fitted.forEach((content, i) => {
      this.messages.push({ role: "tool", content, status: results[i]!.status })
      this.kvStart.push(i === 0 ? start : undefined)
      this.thinkTokens.push(0)
    })
    this.pendingResults = undefined
    this.emitContext()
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
      if (await this.rebuild()) return
      if (this.messages.length <= 1 && !pending?.length) {
        this.notice("info", "Nothing to compact yet.")
        return
      }
      await this.doCompact(pending?.map(noNul), opts)
    } catch (e) {
      if (isInterrupt(e)) {
        // si el resumen ya reemplazó la conversación, la compactación sí ocurrió (falta re-leerla: otro aviso)
        if (!this.compactReplaced) this.safeEmit({ type: "notice", level: "warn", text: "Compaction interrupted." })
        return
      }
      throw e
    } finally {
      this.finish()
    }
  }

  private async doCompact(pending?: string[], opts: { fromTranscript?: boolean; continueTask?: boolean } = {}): Promise<void> {
    if (this.messages.length <= 1 && !pending) return // solo el sistema: nada que resumir
    this.checkInterrupt()
    this.compactReplaced = false
    this.status("compacting")
    const before = this.pos
    const sysKnown = this.staleFrom === null && this.messages.length > 1 ? this.kvStart[1] : undefined
    // en la caché: pedir el resumen (~120 tokens) y generarlo (hasta 1024) caben en el 5 % libre de 32k
    const inPlace = !opts.fromTranscript && this.staleFrom === null && this.ctx - this.pos >= SUMMARY_ROOM
    let summary: string
    if (inPlace) {
      try {
        summary = await this.summarizeInPlace()
      } catch (e) {
        // la conversación sigue igual: se quita de la caché el pedido y el resumen a medias
        await this.rollbackTo(before)
        throw e
      }
    } else {
      // vacía la caché; si falla o se interrumpe, `messages` queda intacta y por reconstruir
      summary = await this.summarizeFromTranscript()
    }
    const system = this.systemMsg()
    let next: Msg[]
    if (pending) {
      const sysTokens = sysKnown ?? (await this.countTokens(renderSystem(system.content, this.o.tools.specs(), this.wire)))
      const head = SUMMARY_HEADER + summary + PENDING_RESULTS_HEADER
      const render = (t: string[]) => renderUser(this.env + head + t.join(PENDING_RESULTS_SEPARATOR) + CONTINUE_TASK, this.wire)
      const room = Math.floor(this.resultsLimit() - sysTokens)
      const fitted = (await this.fitTexts(pending, render, room, 0)) ?? pending.map(() => "(output dropped: it did not fit in the context)")
      next = [system, { role: "user", content: this.env + head + fitted.join(PENDING_RESULTS_SEPARATOR) + CONTINUE_TASK }]
    } else if (opts.continueTask) {
      next = [system, { role: "user", content: this.env + SUMMARY_HEADER + summary + CONTINUE_TASK }]
    } else {
      // el resumen es el primer mensaje del usuario de la conversación nueva: lleva la nota de entorno
      next = [system, { role: "user", content: this.env + SUMMARY_HEADER + summary }, { role: "assistant", content: SUMMARY_ACK, reasoning: "" }]
    }
    this.setConversation(next)
    this.compactReplaced = true
    try {
      await this.refeedFrom(0, 0)
    } finally {
      this.safeEmit({ type: "compacted", before, after: this.pos, summary })
      this.safeEmit({ type: "context", pos: this.pos, ctx: this.ctx })
    }
  }

  private async genSummary(): Promise<string> {
    this.checkInterrupt()
    const max = Math.min(SUMMARY_MAX_TOKENS, this.ctx - this.pos)
    if (max <= 0) throw new ContextFull("the context is full: there is no room to write the summary")
    const r = await this.o.engine.gen({ max, temp: SAMPLING.noThink.temp, topP: SAMPLING.noThink.topP, seed: 0, stop: this.eos })
    if (r.reason === "int" || this.interrupted) throw new Interrupted()
    // el resumen va como contenido (sin marcar): los ids especiales que haya generado quedan como texto
    const s = parseAssistantTokens(r.ids, r.pieces, false, this.specialIds).content.trim()
    if (!s) throw new Error("the model returned an empty summary")
    return s
  }

  private async summarizeInPlace(): Promise<string> {
    await this.feed(renderUser(SUMMARY_REQUEST, this.wire) + generationPrompt(false, this.wire))
    return this.genSummary()
  }

  /** Sin espacio para resumir en la caché: RESET y se resume una transcripción recortada (a lo más
   * TRANSCRIPT_MAX_TOKENS: sin prefill por lotes, leer cada token cuesta lo mismo que generarlo). La
   * transcripción es contenido: va sin marcar, así que no trae especiales de verdad. */
  private async summarizeFromTranscript(): Promise<string> {
    this.markStale(0)
    await this.o.engine.reset()
    let maxChars = TRANSCRIPT_MAX_TOKENS * 4
    const limit = Math.min(this.ctx * 0.7, TRANSCRIPT_MAX_TOKENS)
    for (;;) {
      const text =
        renderUser(`${SUMMARY_REQUEST}\n\n<conversation>\n${transcript(this.messages, maxChars)}\n</conversation>`, this.wire) + generationPrompt(false, this.wire)
      const n = await this.countTokens(text)
      this.checkInterrupt()
      if (n <= limit || maxChars < 2000) {
        await this.feed(text)
        return this.genSummary()
      }
      maxChars = Math.floor(maxChars / 2)
    }
  }

  // ---------- limpiar y recargar ----------

  async clear(): Promise<void> {
    this.begin()
    try {
      this.setConversation([this.systemMsg()])
      await this.rebuild()
    } catch (e) {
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
   * se descartan (ver la frontera de confianza en sanitizeMsg).
   */
  async restore(msgs: Msg[]): Promise<void> {
    this.begin()
    try {
      this.status("reading")
      const own = new Set<unknown>(this.messages)
      const list: unknown[] = Array.isArray(msgs) ? msgs : []
      const clean = list.map((m) => sanitizeMsg(m, { keepMarked: own.has(m) })).filter((m): m is Msg => m !== null)
      // el mensaje de sistema guardado se descarta: va el de este proceso (estático desde la nota de entorno),
      // así una sesión vieja también empieza con el preámbulo de siempre
      const body = clean[0]?.role === "system" ? clean.slice(1) : clean
      // el primer mensaje del usuario lleva siempre la nota de ESTE proceso (fecha de hoy): la guardada, si hay, se
      // reemplaza. Se relee desde 0 de todos modos y la nota queda fuera del preámbulo cacheado; con la misma nota
      // (reinicio tras una caída) el contenido no cambia
      const first = body.findIndex((m) => m.role === "user")
      if (this.env && first >= 0) body[first] = { ...body[first]!, content: this.env + stripEnvNote(body[first]!.content) } as Msg
      this.setConversation([this.systemMsg(), ...body])
      await this.rebuild()
    } catch (e) {
      if (!isInterrupt(e)) throw e
    } finally {
      this.finish()
    }
  }
}

/** Transcripción compacta para resumir: lo más reciente cabe completo; lo viejo se recorta. Usa la forma
 * llana de cada mensaje (sin marcadores) y va como contenido sin marcar. */
export function transcript(msgs: Msg[], maxChars: number): string {
  const lines: string[] = []
  let seenUser = false
  for (const m of msgs) {
    if (m.role === "system") continue
    if (m.role === "user") {
      lines.push(`USER: ${seenUser ? m.content : stripEnvNote(m.content)}`)
      seenUser = true
    }
    else if (m.role === "tool") lines.push(`TOOL RESULT: ${clip(m.content, 600)}`)
    else {
      if (m.content) lines.push(`ASSISTANT: ${m.content}`)
      for (const c of m.toolCalls ?? []) {
        const args = c.rawArguments ?? (typeof c.arguments === "string" ? c.arguments : JSON.stringify(c.arguments))
        lines.push(`TOOL CALL: ${c.invalidRaw !== undefined ? "(invalid) " + clip(c.invalidRaw, 300) : `${c.name} ${clip(args, 300)}`}`)
      }
    }
  }
  let out = lines.join("\n")
  if (out.length > maxChars) out = "[… older part omitted …]\n" + out.slice(out.length - maxChars)
  return noNul(out)
}

function clip(s: string, n: number) {
  return s.length > n ? s.slice(0, n) + " …" : s
}
