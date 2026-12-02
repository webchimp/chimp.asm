// La sesión del motor local (spec SP5 §5.2): lo que hacía el Agent de agent/agent.ts con la caché KV del motor, movido
// aquí sin cambios en SP5 M0 (el turno neutral quedó en core/loop.ts). El comentario de abajo es el de agent/agent.ts.
//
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
// - Tras cada GEN la caché queda igual a la plantilla del turno (matchTemplate): un Esc o el límite cortan la respuesta
//   donde sea y la plantilla la escribe a su manera; se re-lee solo la cola que difiere desde un corte seguro (seamOk),
//   con la misma cota de costo que quitar el razonamiento. Tras un Esc una cola chica entra en el momento; una grande, o
//   una que no entró, queda pendiente (`pending`: la caché tiene el mensaje hasta el corte, nunca se saca entero) y
//   rebuild() la completa al inicio de la siguiente operación.
// - Todo texto que se alimenta empieza con "\0<|im_start|>" o "\0<|im_end|>" (salvo esa cola) y termina en "\n". Si es largo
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
// - Cambio de proveedor (SP5 Task 22): otra sesión (la nube) puede cambiar `messages` entre operaciones. `synced` son
//   los objetos de mensaje que esta sesión conocía al terminar su último gancho (la misma identidad: nunca se compara el
//   contenido); al empezar cada gancho, syncFromConversation() busca el primero distinto y marca por reconstruir desde
//   ahí (TRUNC al prefijo común y solo se alimenta lo nuevo). Lo que escribió otro origen se ve con localView(): sin
//   razonamiento ni formas marcadas. El primer mensaje del usuario que escribió otra sesión recibe la nota de entorno
//   de esta (como restore()), así el motor ve siempre una sola nota, la local.
import type { AgentEvent, AgentStatus } from "../agent/events"
import { parseAssistant, parseAssistantTokens, type ParsedAssistant } from "../agent/parse"
import { CONTINUE_TASK, joinEnvNote, PENDING_RESULTS_HEADER, PENDING_RESULTS_SEPARATOR, stripEnvNote, SUMMARY_ACK, SUMMARY_HEADER, SUMMARY_REQUEST } from "../agent/prompt"
import {
  MARK,
  PREAMBLE,
  SPECIAL_TEXTS,
  generationPrompt,
  lastQueryIndex,
  noNul,
  renderAssistant,
  renderChunks,
  renderSystem,
  renderToolGroup,
  renderUser,
  special,
  splitThink,
  type Chunk,
  type ToolCallRecord,
} from "../agent/template"
import { transcript, type Msg } from "../core/conversation"
import { withImageMarkers } from "../images"
import { ContextFull, EngineNotLoaded, Interrupted, errMsg, isInt } from "../core/errors"
import { EngineCrashed, EngineError, utf8UnitBytes, type EngineClient, type GenResult } from "../engine/client"
import type { EndReason } from "../engine/protocol"
import type { AgentHost, CallResult, ProviderSession, StepOutcome } from "./types"

/** El texto que lee el motor local de un mensaje: con imágenes (Task 47), el contenido más el marcador de cada una que
 * todavía no nombra (el motor no ve; nunca bytes). Determinista: no lee el disco. */
export const localText = (m: Msg): string => ("parts" in m && m.parts ? withImageMarkers(m.content, m.parts) : m.content)

/** La conversación como la ve el motor local: los asistentes de otro origen sin razonamiento (spec §4.4: el razonamiento de
 * la nube se descarta) ni formas marcadas (solo valen las que generó este motor), y los mensajes con imágenes con su
 * marcador de texto (localText). Mensajes nuevos: nunca cambia uno en su lugar. */
export function localView(msgs: Msg[]): Msg[] {
  return msgs.map((m): Msg => {
    if (m.role === "assistant" && m.origin && m.origin.provider !== "local")
      return { role: "assistant", content: m.content, reasoning: "", ...(m.toolCalls ? { toolCalls: m.toolCalls.map(({ rawArguments: _a, rawArgumentsMarked: _b, invalidRawMarked: _c, ...c }) => c) } : {}) }
    if ((m.role === "tool" || m.role === "user") && m.parts) {
      const content = localText(m)
      return content === m.content ? m : { ...m, content }
    }
    return m
  })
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
/** Motivo de la pérdida de resultados cuando el Esc llega mientras se leían. */
export const LOST_BY_ESC = "interrupted by the user before this result was read"
/** Tamaño de cada MFEED de un texto largo: ~60-80 tokens, unos 10 s a ~7 tok/s (prefill token por token);
 * cada pedazo es un evento prefill-progress. */
export const FEED_PIECE_BYTES = 256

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
  for (let i = 0; i < text.length; i++) off[i + 1] = off[i]! + utf8UnitBytes(text.charCodeAt(i))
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

/** Resultado de un GEN. `full`: se llenó el contexto; `kept`: aun así la respuesta quedó (cerrada) en la
 * conversación; si no, se deshizo (y `parsed` está vacío). */
interface GenOutcome {
  parsed: ParsedAssistant
  reason: EndReason
  tokens: number
  full: boolean
  kept: boolean
}

/** Opciones de feed()/feedSure(). */
interface FeedOptions {
  /** Entra aunque haya un Esc (cierres cortos del turno). */
  evenIfInterrupted?: boolean
  /** El texto es la cola de un turno generado (matchTemplate): no empieza con un especial. */
  seam?: boolean
}

/** Tras un Esc, una cola de a lo más estos tokens entra en el momento, como el cierre del turno (no se puede
 * interrumpir: ~2 s a ~7 tok/s); una más larga queda pendiente para el inicio de la siguiente pregunta. */
export const ESC_TAIL_MAX_TOKENS = 16

/** El turno tal como lo dejó un GEN en la caché: dónde empezó lo generado, sus ids y piezas (sin el EOS cambiado por el
 * cierre de la plantilla), `ends` del cliente y el vaciado del decodificador si la última pieza lo lleva. */
interface GenTurn {
  think: boolean
  /** El turno terminó por un Esc (END int, o un Esc que llegó al terminar). */
  esc: boolean
  genAt: number
  ids: readonly number[]
  pieces: readonly string[]
  ends?: readonly boolean[]
  flush?: string
}

/** Un corte en la caché de un turno: [desde el inicio de su texto (caracteres), tokens desde su inicio]. */
type Cut = readonly [number, number]

/**
 * La cola de un turno que no entró (tras un Esc, o un Esc o una falla mientras entraba): la caché tiene el mensaje
 * `index` hasta `at` (su texto es `raw.slice(0, chars)`); falta el resto. rebuild() lo completa al inicio de la siguiente
 * operación, recalculando el corte contra la forma que tendrá entonces. Vale mientras el mensaje y la caché sigan así.
 */
interface PendingTail {
  index: number
  msg: Msg
  start: number
  at: number
  chars: number
  /** El texto del turno tal como lo dejó el GEN (para saber dónde es frontera del pre-tokenizador en la caché). */
  raw: string
  /** Los cortes limpios de la caché hasta `chars`. */
  cuts: Cut[]
}

/** ¿Empieza en `p` un especial marcado, o termina justo ahí uno? (el texto entre especiales se tokeniza aparte) */
function atSpecialEdge(text: string, p: number): boolean {
  if (text[p] === MARK) return true
  for (const s of SPECIAL_TEXTS) if (p > s.length && text.startsWith(s, p - s.length) && text[p - s.length - 1] === MARK) return true
  return false
}

/**
 * ¿Partir `text` en `p` deja los mismos tokens que el texto entero? (el pre-tokenizador tiene una frontera ahí y cada
 * lado se tokeniza igual): en el borde de un especial marcado, en un corte de feedCutOk, o antes de un espacio o
 * tabulador que sigue a algo que no es espacio (ninguna alternativa del pre-tokenizador que empieza antes lo toma).
 * `cacheSide`: solo importa que lo de antes de `p` sea un pedazo completo (para la caché); el lado que se alimenta
 * necesita además que lo de después se lea igual solo (feedCutOk).
 */
function seamOk(text: string, p: number, cacheSide = false): boolean {
  if (p === 0 || p === text.length || atSpecialEdge(text, p) || feedCutOk(text, p)) return true
  if (!cacheSide) return false
  const prev = text[p - 1]!
  const c = prev.charCodeAt(0)
  return (text[p] === " " || text[p] === "\t") && !isWs(prev) && prev !== MARK && !(c >= 0xd800 && c <= 0xdbff)
}

/**
 * El último corte de `cuts` (en orden) donde la caché y `target` son el mismo texto (`known`: lo que la caché tiene de
 * verdad, hasta `barrier`) y que es frontera del pre-tokenizador en los dos (`raw`: el texto del turno como salió del
 * GEN). Siempre hay uno: el inicio del turno.
 */
function bestCut(raw: string, known: string, cuts: readonly Cut[], target: string, barrier = Infinity): Cut {
  let same = 0
  const most = Math.min(known.length, target.length, barrier)
  while (same < most && known[same] === target[same]) same++
  for (let i = cuts.length - 1; i >= 0; i--) {
    const p = cuts[i]![0]
    if (p <= same && seamOk(target, p) && seamOk(raw, p, true)) return cuts[i]!
  }
  return [0, 0]
}

export interface LocalOptions {
  /** null: motor perezoso (spec §8.8), todavía sin cargar; setEngine() lo pone. Usar la sesión sin él lanza EngineNotLoaded. */
  engine: EngineClient | null
  /** El prompt de sistema local (estático). */
  system: string
  /** Bytes máximos de cada MFEED de un texto largo (por omisión FEED_PIECE_BYTES; 0 = nunca partir). */
  feedPieceBytes?: number
  /** Caché de prefijo en disco: con la caché del motor vacía, el preámbulo se carga con LOAD si está guardado; si
   * no, se lee con MFEED y se guarda con SAVE. Sin ella, siempre MFEED. */
  prefixCache?: PrefixStore
}

/** La sesión del motor local: lo que hacía el Agent con la caché KV (spec SP5 §5.2). */
export class LocalSession implements ProviderSession {
  readonly id = "local"
  /** null hasta que se carga el motor (perezoso); las comprobaciones de `alive` lo toleran, el resto pasa por `eng`. */
  engine: EngineClient | null
  /** Posición de la caché donde empieza cada mensaje (undefined: va dentro del pedazo de otro). */
  kvStart: (number | undefined)[] = []
  /** Tokens de razonamiento de cada mensaje de asistente en la caché (para decidir si conviene quitarlos). */
  thinkTokens: number[] = []
  private specialsLoaded = false
  /** Ids de fin de turno (<|im_end|>, <|endoftext|>) del modelo cargado. Público solo para inspección (pruebas). */
  eos: number[] = []
  /** Ids que el motor reconoce como especiales (por MTOKENIZE de "\0" + texto). Público solo para inspección. */
  specialIds = new Set<number>()
  /** Los textos de SPECIAL_TEXTS que son especiales en el modelo cargado: la forma para el motor solo marca
   * esos (template.ts). Antes de cargarlos, todos (no se renderiza nada para el motor antes de loadSpecials).
   * Público solo para inspección. */
  wire: ReadonlySet<string> = new Set(SPECIAL_TEXTS)
  private thinkEndId: number | undefined
  /** Tokens del bloque vacío "<think>\n\n</think>\n\n" del prompt de generación sin razonamiento. */
  private noThinkTokens = 0
  private warned80 = false
  /** null: la caché refleja `messages`. Si no, el índice del primer mensaje que falta en la caché. */
  private staleFrom: number | null = null
  /** Si se conoce: la posición de la caché donde termina lo válido (el mensaje `staleFrom` empezaría ahí). */
  private staleAt: number | undefined
  /** Ya se avisó (evento cache valid:false) que la caché está por reconstruir. */
  private staleAnnounced = false
  /** La lectura larga en curso (prefill-progress): desde qué posición de la caché y cuántos tokens en total.
   * La abre refeedFrom (con el total ya contado) o feed() con un texto de varios pedazos. */
  private reading: { start: number; total: number; cached?: boolean; cachedTokens?: number } | null = null
  /** Ya se avisó "prefix cache disabled: …" en esta sesión. */
  private prefixWarned = false
  /** Los objetos de mensaje tal como los dejó el último gancho de esta sesión (kvStart, thinkTokens y staleFrom hablan
   * de estos). Si `messages` ya no empieza con ellos, otra sesión cambió la conversación (syncFromConversation). */
  private synced: Msg[] = []
  /** La cola de un turno que falta en la caché (matchTemplate); rebuild() la completa. */
  private pending: PendingTail | null = null

  constructor(
    private h: AgentHost,
    private o: LocalOptions,
  ) {
    this.engine = o.engine
  }

  /** El motor para usarlo: sin motor cargado, EngineNotLoaded (el controlador lo carga antes con ensureEngine()). */
  private get eng(): EngineClient {
    if (!this.engine) throw new EngineNotLoaded()
    return this.engine
  }

  // Puentes al estado del núcleo: así el código movido queda igual (this.messages, this.interrupted…).
  private get messages(): Msg[] {
    return this.h.conv.messages
  }
  private set messages(v: Msg[]) {
    this.h.conv.messages = v
  }
  private get interrupted(): boolean {
    return this.h.turn.interrupted
  }
  private set interrupted(v: boolean) {
    this.h.turn.interrupted = v
  }
  private get pendingResults(): CallResult[] | undefined {
    return this.h.turn.pendingResults
  }
  private set pendingResults(v: CallResult[] | undefined) {
    this.h.turn.pendingResults = v
  }
  private get compactReplaced(): boolean {
    return this.h.turn.compactReplaced
  }
  private set compactReplaced(v: boolean) {
    this.h.turn.compactReplaced = v
  }
  /** La pregunta del send() en curso. */
  private get turnQ() {
    return this.h.turn.question
  }
  private get think(): boolean {
    return this.h.think
  }
  private get env(): string {
    return this.h.env
  }
  private withEnvIfFirst(text: string): string {
    return this.h.withEnvIfFirst(text)
  }
  private emit(e: AgentEvent) {
    this.h.emit(e)
  }
  /** Para limpiar tras un error: un callback roto de la UI no debe tapar el error original. */
  private safeEmit(e: AgentEvent) {
    this.h.safeEmit(e)
  }
  private status(s: AgentStatus) {
    this.emit({ type: "status", status: s })
  }
  /** Un id de evento del núcleo (`id` ya es el nombre de la sesión). */
  private newId(prefix: string) {
    return this.h.id(prefix)
  }
  private notice(level: "info" | "warn" | "error", text: string) {
    this.emit({ type: "notice", level, text })
  }
  private checkInterrupt() {
    if (this.interrupted) throw new Interrupted()
  }

  get ctx(): number {
    return this.engine?.ready.ctx ?? 0
  }
  get pos(): number {
    return this.engine?.pos ?? 0
  }
  /** false: la caché del motor está a medias (tras un Esc); el siguiente send()/compact() la reconstruye. */
  get cacheValid(): boolean {
    return this.staleFrom === null
  }

  /** Cambia de motor (tras reiniciarlo) conservando la conversación. Llamar luego a restore(messages); si
   * no, el siguiente send() la vuelve a cargar solo. */
  setEngine(engine: EngineClient): void {
    this.engine = engine
    // los ids especiales se vuelven a pedir al motor nuevo
    this.specialsLoaded = false
    this.eos = []
    this.specialIds = new Set()
    this.wire = new Set(SPECIAL_TEXTS)
    if (this.messages.length > 0) this.markStale(0)
  }

  private emitContext() {
    this.emit({ type: "context", pos: this.pos, ctx: this.ctx })
  }
  private systemMsg(): Msg {
    return { role: "system", content: noNul(this.o.system) }
  }

  /** El prompt de sistema que espera la siguiente conversación (/skills reload, Decisión 12); null: ninguno. */
  private nextSystem: string | null = null
  /** /skills reload: la lista nueva de skills del prompt local vale desde la siguiente conversación (/clear, /resume), nunca
   * a media conversación (cambiar el prompt de sistema obligaría a releerla entera). */
  setNextSystem(system: string): void {
    this.nextSystem = system === this.o.system ? null : system
  }
  /** Una conversación nueva empieza (Agent.clear, Agent.restore de otra): toma el prompt pendiente, si hay. */
  adoptNextSystem(): void {
    if (this.nextSystem === null) return
    this.o.system = this.nextSystem
    this.nextSystem = null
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
    if (this.staleFrom === null || this.staleAnnounced || this.engine?.alive !== true) return
    // solo falta la cola de una respuesta cortada: se lee al inicio del siguiente mensaje como una lectura ("reading"),
    // sin aviso ni "rebuilding the engine cache" (la caché no se reconstruye)
    if (this.livePending()) return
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
    this.pending = null
    this.kvStart = msgs.map(() => undefined)
    this.thinkTokens = msgs.map(() => 0)
    this.warned80 = false
    this.staleFrom = 0
    this.staleAt = undefined
    this.synced = []
  }

  /**
   * Si otra sesión cambió la conversación entre operaciones (agregó mensajes, compactó, deshizo, la reemplazó), marca por
   * reconstruir desde el primer mensaje que ya no es el mismo objeto: el siguiente rebuild() hace TRUNC al final del
   * prefijo común y alimenta solo lo nuevo (o resume, si ya no cabe). Además:
   * - un grupo de resultados es un solo pedazo: se empieza en su primer resultado;
   * - si el último turno de esta sesión deja de ser el último (hay una pregunta nueva después), su razonamiento sale de
   *   la caché como lo haría stripPreviousThinking (con la misma cota de costo);
   * - el primer mensaje del usuario escrito por otra sesión lleva la nota de entorno de esta (la memoria local), como
   *   restore(); y el mensaje de sistema siempre es el local.
   */
  private syncFromConversation() {
    const msgs = this.messages
    const synced = this.synced
    let i = 0
    while (i < synced.length && i < msgs.length && synced[i] === msgs[i]) i++
    if (i === synced.length && i === msgs.length) return
    let from = i
    // el mensaje de sistema es el local (otra sesión pudo crear uno vacío)
    const sys = this.systemMsg()
    if (msgs[0]?.role === "system" && msgs[0].content !== sys.content) {
      msgs[0] = sys
      from = 0
    }
    // la nota de entorno local en el primer mensaje del usuario que escribió otra sesión
    const env = this.env
    const first = msgs.findIndex((m) => m.role === "user")
    if (env && first >= from) {
      const m = msgs[first]!
      const content = joinEnvNote(env, stripEnvNote(m.content))
      if (content !== m.content) msgs[first] = { ...m, content } as Msg
    }
    // un grupo de resultados de herramientas es un solo pedazo de la caché
    while (from > 0 && msgs[from - 1]?.role === "tool" && (msgs[from]?.role === "tool" || synced[from]?.role === "tool")) from--
    // dónde empieza el mensaje `from` en la caché (el final del prefijo común), si se sabe
    let end: number | undefined
    if (this.staleFrom === null || from < this.staleFrom) end = from < synced.length ? this.kvStart[from] : this.staleFrom === null ? this.pos : undefined
    // el último turno de esta sesión pasa al historial: sin su razonamiento si re-leerlo es barato (stripPreviousThinking)
    const q0 = lastQueryIndex(msgs.slice(0, from))
    if (end !== undefined && q0 > 0 && msgs[q0]!.role === "user" && lastQueryIndex(msgs) >= from) {
      let k = -1
      let saved = 0
      for (let j = q0 + 1; j < from; j++) {
        if (msgs[j]!.role !== "assistant") continue
        if (k < 0) k = j
        saved += this.thinkTokens[j] ?? 0
      }
      const start = k >= 0 ? this.kvStart[k] : undefined
      if (start !== undefined && saved > 0 && end - start - saved <= this.h.config.stripThinkingMaxRefeed) {
        from = k
        end = start
      }
    }
    this.kvStart.length = Math.min(this.kvStart.length, msgs.length)
    this.thinkTokens.length = Math.min(this.thinkTokens.length, msgs.length)
    while (this.kvStart.length < msgs.length) this.kvStart.push(undefined)
    while (this.thinkTokens.length < msgs.length) this.thinkTokens.push(0)
    for (let j = from; j < msgs.length; j++) this.thinkTokens[j] = 0
    const before = this.staleFrom
    this.markStale(from)
    if (from > 0 && end !== undefined && this.staleFrom === Math.min(from, msgs.length) && (before === null || from < before)) this.staleAt = end
    this.warned80 = false
    // como /redo: la interfaz sabe que la caché está a medias, sin el aviso de falla (no lo es)
    if (!this.staleAnnounced && this.engine?.alive === true) {
      this.staleAnnounced = true
      this.safeEmit({ type: "cache", valid: false })
    }
  }

  /** Un gancho de ProviderSession: primero se pone al día con lo que cambió otra sesión (salvo `replaces`: init, clear y
   * restore reemplazan la conversación); al final, pase lo que pase, recuerda los mensajes que conoce. */
  private async hook<T>(f: () => Promise<T>, replaces = false): Promise<T> {
    if (!replaces) this.syncFromConversation()
    try {
      return await f()
    } finally {
      this.synced = [...this.messages]
    }
  }

  /** Los pedazos (forma para el motor) de la plantilla desde el mensaje k, en la forma que tendrán cuando
   * llegue la siguiente pregunta (sin razonamiento en el historial). El pedazo PREAMBLE cuenta como el 0. */
  private nextChunks(k: number): Chunk[] {
    const n = this.messages.length
    return renderChunks(localView([...this.messages, { role: "user", content: "" }]), this.h.tools.specs(), this.wire).filter((c) => {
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
    if (k === 0) await this.eng.reset()
    else await this.eng.trunc(base)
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
    // la cola pendiente de una respuesta cortada: solo lo que falta del mensaje (luego, lo que siga)
    const p = this.livePending()
    const head = p ? await this.planPending(p) : null
    this.checkInterrupt()
    let k: number
    let base: number
    if (this.staleAt !== undefined && this.staleFrom > 0) {
      k = this.staleFrom
      base = this.staleAt
    } else {
      k = this.chunkStart(this.staleFrom)
      base = k === 0 ? 0 : this.kvStart[k]!
    }
    let chunks = this.nextChunks(k)
    if (head) {
      chunks = chunks.slice(1)
      base = head.at
    }
    const limit = Math.min(this.ctx * 0.9, this.h.config.maxRefeedTokens)
    let total = head?.tokens ?? 0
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
    } else if (p && head) await this.feedPending(p, head, chunks, total)
    else await this.refeedFrom(k, base, chunks, total)
    if (this.staleAnnounced && this.staleFrom === null) {
      this.staleAnnounced = false
      this.emit({ type: "cache", valid: true })
    }
    return summarized
  }

  /**
   * Lo que falta de la cola pendiente `p`. Primero contra la forma que tendrá el mensaje con la siguiente pregunta (la de
   * historial, sin razonamiento: como lo dejaría stripPreviousThinking); si esa cola cuesta de más, contra la forma actual
   * y la que conserva el bloque <think> (el razonamiento o el bloque vacío se quedan, como un razonamiento caro de quitar):
   * la primera que cuesta a lo más stripThinkingMaxRefeed, o si ninguna, la más barata (la caché ya está a medias: algo
   * hay que alimentar). `withThink`: la forma elegida tiene bloque <think>.
   */
  private async planPending(p: PendingTail): Promise<{ at: number; cut: Cut; tail: string; tokens: number; withThink: boolean }> {
    const msg = p.msg as Extract<Msg, { role: "assistant" }>
    const known = p.raw.slice(0, p.chars)
    const forms: [string, boolean][] = [[this.nextChunks(p.index)[0]!.text, false]]
    const nowThink = !msg.toolCalls?.length || splitThink(msg).reasoning.trim() !== ""
    for (const w of nowThink ? [true] : [false, true]) {
      const f = renderAssistant(msg, w, this.wire)
      if (!forms.some(([t]) => t === f)) forms.push([f, w])
    }
    let best: { at: number; cut: Cut; tail: string; tokens: number; withThink: boolean } | null = null
    for (const [form, w] of forms) {
      const cut = bestCut(p.raw, known, p.cuts, form)
      const tail = form.slice(cut[0])
      const plan = { at: p.start + cut[1], cut, tail, tokens: await this.countTokens(tail), withThink: w }
      if (plan.tokens <= this.h.config.stripThinkingMaxRefeed) return plan
      if (!best || plan.tokens < best.tokens) best = plan
    }
    return best!
  }

  /**
   * Completa la cola pendiente (TRUNC al corte nuevo y su resto, con avance de lectura) y luego lee `chunks` (lo que va
   * después del mensaje). Con un Esc, la caché queda en el corte y la cola sigue pendiente.
   */
  private async feedPending(p: PendingTail, head: { at: number; cut: Cut; tail: string; withThink: boolean }, chunks: Chunk[], total: number) {
    // lo que la caché tendrá mientras falte la cola: el mensaje hasta el corte nuevo (antes o igual al de ahora)
    this.setPending({ ...p, at: head.at, chars: head.cut[0], cuts: p.cuts.filter((c) => c[1] <= head.cut[1]) })
    await this.eng.trunc(head.at)
    const own = total > 0 && this.reading === null
    if (own) {
      this.reading = { start: this.pos, total }
      this.emitProgress(0)
    }
    try {
      this.checkInterrupt()
      if (head.tail) await this.feedSure(head.tail, { seam: true })
      this.pending = null
      this.kvStart[p.index] = p.start
      this.setThinkTokens(p.index, head.withThink)
      this.staleFrom = p.index + 1
      this.staleAt = this.pos
      this.emitProgress()
      await this.refeedFrom(p.index + 1, this.pos, chunks, total)
      if (own && this.pos - this.reading!.start < total) this.emitProgress(total)
    } finally {
      if (own) this.reading = null
    }
  }

  // ---------- motor ----------

  /** `seam`: la cola de un turno generado que lo iguala a la plantilla (matchTemplate) empieza donde la caché y la
   * plantilla dejan de coincidir, en un corte seguro (seamOk), no en un especial. */
  private checkBoundary(text: string, seam = false) {
    const head = seam || text.startsWith(special("<|im_start|>", this.wire)) || text.startsWith(special("<|im_end|>", this.wire))
    if (!head || !text.endsWith("\n"))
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
  private async feed(text: string, opts: FeedOptions = {}) {
    this.checkBoundary(text, opts.seam)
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
        await this.eng.mfeed(pieces[i]!)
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
  private async feedSure(text: string, opts: FeedOptions = {}) {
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
    const engine = this.eng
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
        return await this.eng.mtokenize(text)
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
      this.eng.specialText.set(id, s)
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
    if (this.staleFrom === null && this.engine?.alive === true) {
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
    if (!fed && this.engine?.alive === true) this.markStale(idx)
    if (err !== undefined) throw err
  }

  /** Deshace en la caché lo alimentado desde `start` (un turno a medias). */
  private async rollbackTo(start: number) {
    if (this.engine?.alive !== true) return
    try {
      await this.eng.trunc(start)
    } catch {
      this.markStale(this.messages.length)
    }
  }

  /** Quita el último mensaje de la conversación y, si estaba en la caché, también de ahí. */
  dropLast(): Promise<void> {
    return this.hook(() => this.doDropLast())
  }
  private async doDropLast(): Promise<void> {
    const i = this.messages.length - 1
    if (i < 0) return
    const start = this.kvStart[i]
    this.messages.pop()
    this.kvStart.pop()
    this.thinkTokens.pop()
    if (this.staleFrom !== null && this.staleFrom <= i) return // ya faltaba desde antes: se reconstruye
    if (this.engine?.alive !== true) return
    this.staleFrom = null
    this.staleAt = undefined
    if (start === undefined) this.markStale(i)
    else await this.rollbackTo(start)
  }

  /**
   * /undo: quita messages[index…] (index ≥ 1: el sistema nunca se quita) y, si estaban en la caché, también de ahí con
   * un TRUNC al inicio del mensaje `index`. Así la caché queda como al terminar el turno anterior (igual a la plantilla
   * para la siguiente pregunta). Si no se sabe dónde empieza (va dentro del pedazo de otro, o ya faltaba), lo que quede
   * se reconstruye antes del siguiente mensaje.
   */
  truncateTo(index: number): Promise<void> {
    return this.hook(() => this.doTruncateTo(index))
  }
  private async doTruncateTo(index: number): Promise<void> {
    if (!Number.isInteger(index) || index < 1 || index >= this.messages.length) return
    const start = this.kvStart[index]
    const stale = this.staleFrom !== null && this.staleFrom <= index
    this.messages.length = index
    this.kvStart.length = index
    this.thinkTokens.length = index
    this.warned80 = false
    if (stale) return // ya faltaba desde antes: se reconstruye
    this.staleFrom = null
    this.staleAt = undefined
    if (start === undefined || this.engine?.alive !== true) this.markStale(index)
    else await this.rollbackTo(start)
  }

  /**
   * /redo: vuelve a poner los mensajes que quitó /undo. No se alimentan ahora: quedan por reconstruir y se leen antes
   * del siguiente mensaje (o /compact). Se avisa a la interfaz que la caché está a medias, sin el aviso de "no se pudo
   * poner al día" (no es una falla).
   */
  appendRestored(msgs: Msg[]): Promise<void> {
    return this.hook(() => this.doAppendRestored(msgs))
  }
  private async doAppendRestored(msgs: Msg[]): Promise<void> {
    if (msgs.length === 0) return
    const from = this.messages.length
    for (const m of msgs) {
      this.messages.push(m)
      this.kvStart.push(undefined)
      this.thinkTokens.push(0)
    }
    this.markStale(from)
    if (!this.staleAnnounced && this.engine?.alive === true) {
      this.staleAnnounced = true
      this.safeEmit({ type: "cache", valid: false })
    }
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
  genReserve(): number {
    return Math.min(this.h.config.maxTokensPerTurn, GEN_RESERVE_MAX, Math.max(GEN_RESERVE_MIN, Math.floor(this.ctx * GEN_RESERVE_FRACTION)))
  }

  private needsRoomForGen(): boolean {
    return this.pos > this.ctx * 0.95 || this.ctx - this.pos < this.genReserve()
  }

  /** Hasta dónde pueden llenar la caché los resultados de herramientas. */
  resultsLimit(): number {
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
      await this.eng.trunc(this.kvStart[q]!)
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
      await this.appendKeep([last], renderUser(localText(last), this.wire))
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
    if (refeed > this.h.config.stripThinkingMaxRefeed) return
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
    const id = this.newId("a")
    const discarded = (tokens: number): GenOutcome => ({ parsed: parseAssistant("", think), reason: "ctx", tokens, full: true, kept: false })
    const discard = async () => {
      await this.rollbackTo(start)
      this.safeEmit({ type: "assistant-discard", id })
    }
    const want = this.h.config.maxTokensPerTurn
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
      r = await this.eng.gen({ max, temp: s.temp, topP: s.topP, seed: 0, stop: this.eos }, (t) => {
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
      if (last !== undefined && this.eos.includes(last)) await this.eng.trunc(r.pos - 1)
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
    // La caché tiene el turno tal como salió del GEN; la plantilla lo escribe a su manera (sobre todo tras un Esc o el
    // límite: contenido sin espacios en los bordes, una llamada sin cerrar cerrada; y con llamadas sin razonamiento, sin el
    // bloque <think> vacío): se iguala re-leyendo solo la cola que difiere (matchTemplate). Con el contexto lleno no (se
    // compacta o se descarta). Ojo: si la cola lanza (un Esc o una falla mientras entraba, sin Esc antes), generate() lanza
    // con el mensaje YA agregado y su cola pendiente; el ciclo contesta sus llamadas como omitidas.
    if (!full) {
      const eosId = r.ids.at(-1)
      const kept = eosId !== undefined && this.eos.includes(eosId) ? r.ids.length - 1 : r.ids.length
      await this.matchTemplate(index, start, {
        think,
        esc: this.interrupted || r.reason === "int",
        genAt: r.pos - r.ids.length,
        ids: r.ids.slice(0, kept),
        pieces: r.pieces.slice(0, kept),
        ...(r.ends ? { ends: r.ends.slice(0, kept) } : {}),
        // el vaciado del decodificador va en la última pieza (si fue el EOS, se fue con él: `ends` ya marca ese corte)
        ...(r.flush && kept === r.ids.length ? { flush: r.flush } : {}),
      })
    }
    return { parsed, reason: full ? "ctx" : r.reason, tokens: r.tokens, full, kept: true }
  }

  /**
   * Iguala a la plantilla el turno `index` recién generado (empieza en `start`). La caché tiene el prompt de generación, lo
   * generado y el cierre; la plantilla escribe el mensaje como quedará al final de este paso: con su bloque <think> si es
   * el último (sin llamadas) o si tiene razonamiento. bestCut() da el último corte donde la caché y la plantilla son el
   * mismo texto, frontera de tokens en la caché sin un carácter UTF-8 partido y frontera del pre-tokenizador en los dos
   * textos (así la caché tiene los mismos ids que si leyera la plantilla de una vez); se hace TRUNC ahí y se alimenta solo
   * el resto de la plantilla (la cola).
   *
   * - Una cola de más de stripThinkingMaxRefeed tokens no se alimenta (la misma cota que quitar el razonamiento). Si la
   *   plantilla quita el bloque <think> vacío (llamadas sin razonamiento), antes se prueba la forma que lo conserva (cierra
   *   lo demás con unos tokens; el bloque queda por quitar, como un razonamiento). Si tampoco, la caché se queda como
   *   salió del GEN.
   * - Sin Esc la cola entra en el momento (si cabe en el contexto; si no, se queda como salió del GEN). Un Esc mientras
   *   entra la deja pendiente y lanza.
   * - Tras un Esc el turno ya termina: una cola de a lo más ESC_TAIL_MAX_TOKENS entra como el cierre (sin poder
   *   interrumpirla); una más grande, una que no cabe o una que falla queda pendiente. chimp queda libre de inmediato.
   * Pendiente: la caché queda con el mensaje hasta el corte (nunca se saca entero) y rebuild() alimenta el resto al
   * inicio de la siguiente operación, recalculando el corte contra la forma que tendrá entonces (resolvePending).
   */
  private async matchTemplate(index: number, start: number, g: GenTurn): Promise<void> {
    const msg = this.messages[index]
    if (msg?.role !== "assistant" || this.staleFrom !== null || this.kvStart[index] !== start) return
    const withThink = !msg.toolCalls?.length || splitThink(msg).reasoning.trim() !== ""
    const target = renderAssistant(msg, withThink, this.wire)
    // la caché del turno como texto (forma para el motor) y sus cortes limpios
    const gpTokens = g.genAt - start
    let raw = generationPrompt(g.think, this.wire)
    const cuts: Cut[] = [[0, 0]]
    if (!g.think && this.noThinkTokens > 0) cuts.push([generationPrompt(true, this.wire).length, gpTokens - this.noThinkTokens])
    cuts.push([raw.length, gpTokens])
    // hasta dónde puede coincidir: un 0x00 generado está en la caché como byte (en el mensaje es U+FFFD), y el vaciado del
    // decodificador (U+FFFD) está en la caché como los bytes de un carácter partido
    let barrier = Infinity
    g.ids.forEach((id, i) => {
      const p = g.pieces[i] ?? ""
      if (p.includes(MARK)) barrier = Math.min(barrier, raw.length + p.indexOf(MARK))
      if (g.flush && i === g.ids.length - 1 && p.endsWith(g.flush)) barrier = Math.min(barrier, raw.length + p.length - g.flush.length)
      raw += this.specialIds.has(id) && p !== "" ? MARK + noNul(p) : noNul(p)
      if (this.cleanAfter(g, i)) cuts.push([raw.length, gpTokens + i + 1])
    })
    raw += `${special("<|im_end|>", this.wire)}\n`
    cuts.push([raw.length, this.pos - start])
    // ya es la forma de historial (la de la siguiente pregunta, sin bloque <think>; p. ej. un modelo que no abrió <think>):
    // ponerle ahora el bloque vacío solo obligaría a quitarlo otra vez
    // (con una barrera el texto puede coincidir sin que coincidan los bytes de la caché)
    if (barrier === Infinity && (raw === target || raw === renderAssistant(msg, false, this.wire))) return
    // la forma de la plantilla; si su cola cuesta de más y la plantilla quita el bloque <think> vacío (llamadas sin
    // razonamiento), la forma que lo conserva: una llamada grande cortada se cierra con unos tokens y el bloque queda como
    // un razonamiento por quitar (thinkTokens), igual que si quitarlo costara de más
    let plan: { cut: Cut; tail: string; cost: number; withThink: boolean } | null = null
    for (const w of withThink ? [true] : [false, true]) {
      const form = w === withThink ? target : renderAssistant(msg, w, this.wire)
      const cut = bestCut(raw, raw, cuts, form, barrier)
      const tail = form.slice(cut[0])
      const cost = await this.countTokens(tail)
      if (cost <= this.h.config.stripThinkingMaxRefeed) {
        plan = { cut, tail, cost, withThink: w }
        break
      }
    }
    if (!plan) return
    const { cut, tail, cost } = plan
    const fits = start + cut[1] + cost <= this.ctx
    const pending = { index, msg, start, at: start + cut[1], chars: cut[0], raw, cuts: cuts.filter((c) => c[1] <= cut[1]) }
    if (!g.esc) {
      if (fits) await this.feedTail(pending, tail, plan.withThink, false)
      return
    }
    if (cost <= ESC_TAIL_MAX_TOKENS && fits) await this.feedTail(pending, tail, plan.withThink, true)
    else {
      this.setPending(pending)
      await this.eng.trunc(pending.at)
    }
  }

  /** ¿Cortar tras el id `i` deja la caché sin bytes de un carácter partido? Con `ends` del cliente, eso; sin él (un
   * GenResult armado a mano), si la pieza no está vacía y lo que sigue es ASCII, un especial o el cierre. */
  private cleanAfter(g: GenTurn, i: number): boolean {
    if (g.ends) return g.ends[i] === true
    if ((g.pieces[i] ?? "") === "") return false
    if (i + 1 >= g.ids.length || this.specialIds.has(g.ids[i + 1]!)) return true
    const next = g.pieces[i + 1] ?? ""
    return next !== "" && next.charCodeAt(0) < 0x80
  }

  /** La caché tiene el mensaje `p.index` hasta `p.at` y le falta el resto (queda por reconstruir desde ese mensaje, que
   * empieza en `p.start`). */
  private setPending(p: PendingTail) {
    this.pending = p
    this.staleFrom = p.index
    this.staleAt = p.start
    for (let i = p.index; i < this.kvStart.length; i++) this.kvStart[i] = undefined
  }

  /** La cola pendiente, si sigue valiendo (el mismo mensaje, la caché donde quedó); si no, se olvida (lo que falte se
   * re-lee desde el inicio del mensaje, como cualquier caché por reconstruir). */
  private livePending(): PendingTail | null {
    const p = this.pending
    if (!p) return null
    if (this.staleFrom === p.index && this.staleAt === p.start && this.messages[p.index] === p.msg && this.pos === p.at && this.engine?.alive === true) return p
    this.pending = null
    return null
  }

  /**
   * TRUNC al corte y alimenta la cola (forma para el motor, `seam`). Si no entra (un Esc, una falla), feed() ya deshizo lo
   * suyo: la caché queda en el corte y la cola pendiente. `closing`: tras un Esc, entra aunque lo haya y una falla no
   * lanza (el turno ya termina); si no, lanza.
   */
  private async feedTail(p: PendingTail, tail: string, withThink: boolean, closing: boolean) {
    this.setPending(p)
    try {
      await this.eng.trunc(p.at)
      if (tail) await this.feedSure(tail, { evenIfInterrupted: closing, seam: true })
    } catch (e) {
      if (closing && !(e instanceof EngineCrashed)) return
      throw e
    }
    this.pending = null
    this.kvStart[p.index] = p.start
    this.staleFrom = null
    this.staleAt = undefined
    this.setThinkTokens(p.index, withThink)
    this.emitContext()
  }

  /** Tokens de razonamiento del mensaje `i` tras completar su cola en la forma con o sin bloque <think>: sin bloque, nada
   * que quitar después; con el bloque vacío (un modelo que no abrió <think>, o llamadas sin razonamiento cuya forma sin
   * bloque costaba de más), ese bloque; con razonamiento, el que ya se contó. */
  private setThinkTokens(i: number, withThink: boolean) {
    const m = this.messages[i]
    if (!withThink) this.thinkTokens[i] = 0
    else if (m?.role === "assistant" && splitThink(m).reasoning.trim() === "") this.thinkTokens[i] = this.noThinkTokens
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
    // con imágenes (Task 47): el motor lee el contenido más el marcador que le falte (localText); el mensaje guarda el
    // contenido recortado y sus partes, y localView lo vuelve a ver igual que lo que se alimentó
    const render = (t: string[]) => renderToolGroup(t.map((x, i) => withImageMarkers(x, results[i]!.parts)), this.wire)
    const fitted = await this.fitTexts(contents, render, room, MIN_RESULT_CHARS)
    if (!fitted) {
      try {
        await this.doCompact(contents.map((x, i) => withImageMarkers(x, results[i]!.parts)))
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
      await this.h.answerLost(results, LOST_BY_ESC)
      this.emitContext()
      return
    }
    fitted.forEach((content, i) => {
      const parts = results[i]!.parts
      this.messages.push({ role: "tool", content, status: results[i]!.status, ...(parts ? { parts } : {}) })
      this.kvStart.push(i === 0 ? start : undefined)
      this.thinkTokens.push(0)
    })
    this.pendingResults = undefined
    this.emitContext()
  }

  // ---------- compactar ----------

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
    // Task 38: las skills activas, solo sus nombres, al final del resumen (determinista: la caché sigue igual a la plantilla)
    const note = this.h.skillsNote?.() ?? ""
    const shown = summary
    if (note) summary = `${summary}\n\n${note}`
    const system = this.systemMsg()
    let next: Msg[]
    if (pending) {
      const sysTokens = sysKnown ?? (await this.countTokens(renderSystem(system.content, this.h.tools.specs(), this.wire)))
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
      this.safeEmit({ type: "compacted", before, after: this.pos, summary: shown })
      this.safeEmit({ type: "context", pos: this.pos, ctx: this.ctx })
    }
  }

  private async genSummary(): Promise<string> {
    this.checkInterrupt()
    const max = Math.min(SUMMARY_MAX_TOKENS, this.ctx - this.pos)
    if (max <= 0) throw new ContextFull("the context is full: there is no room to write the summary")
    const r = await this.eng.gen({ max, temp: SAMPLING.noThink.temp, topP: SAMPLING.noThink.topP, seed: 0, stop: this.eos })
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
    await this.eng.reset()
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

  // ---------- ganchos de ProviderSession (envoltura del código movido) ----------

  // Cada gancho pasa por hook(): se pone al día con lo que cambió otra sesión y al final recuerda los mensajes (synced).

  init(): Promise<void> {
    return this.hook(async () => {
      await this.loadSpecials()
      this.setConversation([this.systemMsg()])
      await this.rebuild()
    }, true)
  }

  prepare(): Promise<boolean> {
    return this.hook(() => this.rebuild())
  }

  clear(): Promise<void> {
    return this.hook(async () => {
      this.setConversation([this.systemMsg()])
      await this.rebuild()
    }, true)
  }

  restore(body: Msg[]): Promise<void> {
    return this.hook(async () => {
      this.setConversation([this.systemMsg(), ...body])
      await this.rebuild()
    }, true)
  }

  admitUser(text: string): Promise<string | null> {
    return this.hook(() => this.doAdmitUser(text))
  }

  /** El principio del turno de antes, hasta antes de crear el mensaje (mismos avisos, mismo orden). */
  private async doAdmitUser(text: string): Promise<string | null> {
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
      return null
    }
    // con solo el prompt de sistema no hay nada que compactar: si el mensaje cabe, se acepta
    if (this.pos + need > this.ctx * 0.95 && this.messages.length > 1) {
      await this.doCompact()
      this.checkInterrupt()
      this.status("reading")
    }
    if (this.pos + need > this.ctx) {
      this.notice("error", `The message is too long for the context (${need} tokens).`)
      return null
    }
    return this.withEnvIfFirst(text)
  }

  appendUser(msg: Msg): Promise<void> {
    return this.hook(async () => {
      await this.append(msg, renderUser(localText(msg), this.wire))
      // la pregunta ya está en la conversación (como antes, antes del evento context: si ese evento lanza, send() la
      // quita de la conversación y la devuelve a la entrada)
      const q = this.turnQ
      if (q?.msg === msg) q.added = true
      this.emitContext()
    })
  }

  generateStep(): Promise<StepOutcome> {
    return this.hook(() => this.doGenerateStep())
  }

  /** El cuerpo del ciclo del turno de antes, hasta la decisión sobre las llamadas. */
  private async doGenerateStep(): Promise<StepOutcome> {
    // otra sesión pudo escribir este turno (la nube delegó el paso al motor local, Task 29): hook() ya marcó lo nuevo por
    // leer y aquí se alimenta solo eso (TRUNC al prefijo común), así la caché sigue igual a la plantilla. En un turno
    // solo local no hay nada pendiente y esto no hace nada.
    if (this.staleFrom !== null) {
      await this.rebuild()
      this.checkInterrupt()
    }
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
      return { kind: "error" }
    }
    return { kind: "answer", calls: g.parsed.calls, interrupted: g.reason === "int", atLimit: g.reason === "limit" }
  }

  appendResults(results: CallResult[]): Promise<void> {
    return this.hook(() => this.feedToolResults(results))
  }

  appendToolNotes(msgs: Msg[], opts: { evenIfInterrupted?: boolean } = {}): Promise<void> {
    return this.hook(() => this.appendKeep(msgs, renderToolGroup(msgs.map(localText), this.wire), opts))
  }

  compact(pending?: string[], opts: { fromTranscript?: boolean; continueTask?: boolean } = {}): Promise<void> {
    return this.hook(() => this.doCompact(pending, opts))
  }

  interrupt(): void {
    this.engine?.interrupt()
  }

  /** El motor local no ve imágenes (solo sus marcadores de texto): las nuevas las describe la sub-llamada de visión. */
  seesImages(): boolean {
    return false
  }

  /** La parte del motor del cierre de cada operación ocupada (después de busy = false y antes del status idle). */
  settle(): void {
    // una operación que no pasó por ningún gancho (p. ej. /undo que solo restauró archivos) igual se pone al día
    this.syncFromConversation()
    if (this.staleFrom === null && this.staleAnnounced) {
      // se había avisado que estaba a medias y ya volvió a estar al día (p. ej. una compactación)
      this.staleAnnounced = false
      this.safeEmit({ type: "cache", valid: true })
    }
    this.announceStale()
    this.safeEmit({ type: "context", pos: this.pos, ctx: this.ctx })
    this.synced = [...this.messages]
  }

  afterAnswer(): void {
    this.warnIfFull()
  }
}
