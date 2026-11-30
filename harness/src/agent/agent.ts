// El ciclo del agente (spec §4.3, §4.6). Arma el texto de la plantilla de Qwen3, lo alimenta al motor
// mensaje por mensaje (guardando la posición de la caché donde empieza cada uno), genera, ejecuta las
// herramientas pedidas y sigue hasta una respuesta sin llamadas.
//
// Invariantes:
// - Un mensaje entra a `messages` solo después de que su FEED entró; `kvStart[i]` es la posición de la
//   caché donde empieza (undefined: va dentro del pedazo de otro, p. ej. el 2.º resultado de un grupo, o
//   todavía no está en la caché).
// - Toda carga de FEED empieza con <|im_start|> o <|im_end|> y termina en "\n": el motor reconoce los
//   tokens especiales solo dentro de una misma carga, así que ninguno queda partido entre dos FEED.
// - `messages` nunca se pierde por un Esc ni por una falla a medias. Si la caché deja de reflejarla (Esc a
//   media re-lectura o compactación, RESET para resumir una transcripción), se marca "por reconstruir"
//   (`staleFrom`: desde qué mensaje falta) y el siguiente send()/compact() la reconstruye primero.
// - Esc: `interrupt()` interrumpe el GEN/FEED en curso (SIGINT); entre pasos (TOKENIZE, re-lecturas,
//   antes de cada GEN o compactación) se revisa `interrupted` y se lanza `Interrupted` dejando la caché
//   consistente. Solo el cierre corto de un turno ("<|im_end|>\n", las notas de llamadas omitidas) se
//   reintenta aunque haya un Esc: el Esc ya detuvo el GEN y el turno debe quedar bien formado.
// - Un GEN que falla (error del motor o del callback de la UI) se deshace: TRUNC al inicio del turno.
import type { ChimpConfig } from "../config"
import { EngineCrashed, EngineError, type EngineClient, type GenResult } from "../engine/client"
import type { EndReason } from "../engine/protocol"
import { runOptionsFor, type Decision, type PermissionAnswer, type PermissionPolicy } from "../permissions"
import type { ToolRegistry } from "../tools/registry"
import type { Preview, ToolContext } from "../tools/types"
import { displayPath, validateArgs } from "../tools/util"
import type { AgentEvent, AgentStatus, PermissionRequest, TurnEndReason } from "./events"
import { parseAssistant, type ParsedAssistant, type ParsedCall } from "./parse"
import {
  CONTINUE_TASK,
  PENDING_RESULTS_HEADER,
  PENDING_RESULTS_SEPARATOR,
  SUMMARY_ACK,
  SUMMARY_HEADER,
  SUMMARY_REQUEST,
} from "./prompt"
import {
  PREAMBLE,
  generationPrompt,
  lastQueryIndex,
  renderAssistant,
  renderChunks,
  renderSystem,
  renderToolGroup,
  renderUser,
  type Chunk,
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
  /** `signal` se aborta con interrupt() (Esc): la UI debe cerrar el diálogo; la respuesta tardía se ignora. */
  ask: (req: PermissionRequest, signal: AbortSignal) => Promise<PermissionAnswer>
  emit: (e: AgentEvent) => void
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
/** Espacio libre que necesita el resumen dentro de la caché (pedido + resumen). */
export const SUMMARY_ROOM = 1280
/** Tamaño máximo de la transcripción que se vuelve a leer cuando no hay espacio en la caché. */
export const TRANSCRIPT_MAX_TOKENS = 4096
/** Tokens que se dejan libres tras los resultados de herramientas (además de la reserva de generación). */
export const RESULT_RESERVE = 512
/** Tope de la reserva para generar: antes de cada GEN de un ciclo de herramientas deben quedar libres
 * min(maxTokensPerTurn, esto, 25 % del contexto); si no, se compacta primero. */
export const GEN_RESERVE_MAX = 8192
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

const isInt = (e: unknown) => e instanceof EngineError && e.code === "INT"
const isInterrupt = (e: unknown) => e instanceof Interrupted || isInt(e)
const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e))
const utf8 = new TextEncoder()

/**
 * Parte un texto en pedazos de a lo más `maxBytes` bytes UTF-8 para contarlos con TOKENIZE: de preferencia
 * tras un salto de línea, nunca dentro de un par sustituto ni de algo que parezca un token especial (<…>).
 */
export function splitForTokenize(text: string, maxBytes: number): string[] {
  const maxUnits = Math.max(8, Math.floor(maxBytes / 3)) // una unidad UTF-16 ocupa a lo más 3 bytes
  const out: string[] = []
  let start = 0
  while (start < text.length) {
    let e = Math.min(text.length, start + maxUnits)
    if (e < text.length) {
      const nl = text.lastIndexOf("\n", e - 1)
      if (nl >= start + maxUnits / 2) e = nl + 1
      else {
        const c = text.charCodeAt(e - 1)
        if (c >= 0xd800 && c <= 0xdbff) e--
        const lt = text.lastIndexOf("<", e - 1)
        const gt = lt >= 0 ? text.indexOf(">", lt) : -1
        if (lt > start && e - lt <= 32 && (gt < 0 || gt >= e)) e = lt
      }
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
  private eos: number[] = []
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
    this.eos = [] // los ids especiales se vuelven a pedir al motor nuevo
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

  /** Empieza una operación ocupada (send, compact, restore, init, clear): Esc la interrumpe. */
  private begin() {
    if (this.busy) throw new Error("the agent is busy")
    this.busy = true
    this.interrupted = false
    this.abort = new AbortController()
  }

  /** Cierre común de una operación ocupada. */
  private finish() {
    this.busy = false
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
      text: "The context was left incomplete by the interruption. The conversation is kept and will be read again before the next message.",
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

  /** Los pedazos de la plantilla desde el mensaje k, en la forma que tendrán cuando llegue la siguiente
   * pregunta (sin razonamiento en el historial). El pedazo PREAMBLE cuenta como el mensaje 0. */
  private nextChunks(k: number): Chunk[] {
    const n = this.messages.length
    return renderChunks([...this.messages, { role: "user", content: "" }], this.o.tools.specs()).filter((c) => {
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
  private async refeedFrom(k: number, base: number, chunks = this.nextChunks(k)): Promise<void> {
    this.staleFrom = k
    this.staleAt = undefined
    for (let i = k; i < this.messages.length; i++) {
      this.kvStart[i] = undefined
      this.thinkTokens[i] = 0
    }
    if (k === 0) await this.o.engine.reset()
    else await this.o.engine.trunc(base)
    this.staleAt = this.pos
    for (let j = 0; j < chunks.length; j++) {
      const c = chunks[j]!
      this.checkInterrupt()
      const at = this.pos
      await this.feedSure(c.text)
      this.kvStart[c.index === PREAMBLE ? 0 : c.index] = at
      const nx = chunks[j + 1]
      this.staleFrom = nx ? (nx.index === PREAMBLE ? 0 : nx.index) : this.messages.length
      this.staleAt = this.pos
    }
    this.staleFrom = null
    this.staleAt = undefined
  }

  /** Si la caché está por reconstruir: re-lee lo que falta o, si es demasiado, resume la transcripción. */
  private async rebuild(): Promise<void> {
    if (this.eos.length === 0) await this.loadSpecials()
    if (this.messages.length === 0) this.setConversation([{ role: "system", content: this.o.system }])
    if (this.staleFrom === null) return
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
    if (tooBig && this.messages.length > 1) await this.doCompact(undefined, { fromTranscript: true })
    else await this.refeedFrom(k, base, chunks)
    if (this.staleAnnounced && this.staleFrom === null) {
      this.staleAnnounced = false
      this.emit({ type: "cache", valid: true })
    }
  }

  // ---------- motor ----------

  private checkBoundary(text: string) {
    if (!(text.startsWith("<|im_start|>") || text.startsWith("<|im_end|>")) || !text.endsWith("\n"))
      throw new Error(`internal error: a FEED must start with a special token and end with a newline (${JSON.stringify(text.slice(0, 40))})`)
  }

  private async feed(text: string) {
    this.checkBoundary(text)
    try {
      await this.o.engine.feed(text)
    } catch (e) {
      if (e instanceof EngineError && e.code === "CTX") throw new ContextFull(`the context is full (${e.args.join(" / ")} tokens)`)
      throw e
    }
  }

  /**
   * FEED que reintenta un ERR INT perdido (un SIGINT tardío; la caché no cambió). Si el usuario sí pidió
   * interrumpir, lanza Interrupted en vez de reintentar, salvo `evenIfInterrupted` (cierres cortos de turno).
   */
  private async feedSure(text: string, opts: { evenIfInterrupted?: boolean } = {}) {
    for (let i = 0; ; i++) {
      try {
        return await this.feed(text)
      } catch (e) {
        if (!isInt(e)) throw e
        if (this.interrupted && !opts.evenIfInterrupted) throw new Interrupted()
        if (i >= 5) throw e
      }
    }
  }

  /** TOKENIZE; el motor real contesta ERR INT si le llega un SIGINT perdido: se reintenta, salvo Esc. */
  private async tokenize(text: string): Promise<number[]> {
    for (let i = 0; ; i++) {
      try {
        return await this.o.engine.tokenize(text)
      } catch (e) {
        if (!isInt(e)) throw e
        if (this.interrupted) throw new Interrupted()
        if (i >= 5) throw e
      }
    }
  }

  /** Tokens de un texto, para presupuestar (no es exacto si se parte: cada corte suma a lo más unos tokens). */
  private async countTokens(text: string): Promise<number> {
    const bytes = utf8.encode(text).length
    if (bytes > TOKENIZE_MAX_BYTES) return bytes
    if (bytes <= TOKENIZE_PIECE_BYTES) return (await this.tokenize(text)).length
    let n = 0
    for (const p of splitForTokenize(text, TOKENIZE_PIECE_BYTES)) n += (await this.tokenize(p)).length
    return n
  }

  /** Tokens especiales del modelo (por TOKENIZE: así funciona igual con el modelo sintético). */
  private async loadSpecials() {
    const want = ["<|endoftext|>", "<|im_start|>", "<|im_end|>", "<think>", "</think>", "<tool_call>", "</tool_call>", "<tool_response>", "</tool_response>"]
    const ids = new Map<string, number>()
    for (const s of want) {
      const t = await this.tokenize(s)
      if (t.length === 1) {
        ids.set(s, t[0]!)
        this.o.engine.specialText.set(t[0]!, s)
      }
    }
    this.thinkEndId = ids.get("</think>")
    this.noThinkTokens = (await this.tokenize(generationPrompt(false).slice(generationPrompt(true).length))).length
    this.eos = ["<|im_end|>", "<|endoftext|>"].map((s) => ids.get(s)).filter((x): x is number => x !== undefined)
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

  async init(): Promise<void> {
    this.begin()
    try {
      await this.loadSpecials()
      this.setConversation([{ role: "system", content: this.o.system }])
      await this.rebuild()
    } catch (e) {
      if (!isInterrupt(e)) throw e
    } finally {
      this.finish()
    }
  }

  // ---------- un turno ----------

  async send(text: string): Promise<TurnEndReason> {
    this.begin()
    const end = (reason: TurnEndReason): TurnEndReason => {
      this.safeEmit({ type: "turn-end", reason })
      return reason
    }
    try {
      this.status("reading")
      await this.rebuild()
      this.checkInterrupt()
      await this.stripPreviousThinking()
      this.checkInterrupt()
      const userText = renderUser(text)
      const need = (await this.countTokens(userText)) + 256
      this.checkInterrupt()
      if (this.systemEnd + need > this.ctx) {
        this.notice("error", `The message is too long for the context (${need} tokens, ${this.ctx - this.systemEnd} available).`)
        return end("error")
      }
      // con solo el prompt de sistema no hay nada que compactar: si el mensaje cabe, se acepta
      if (this.pos + need > this.ctx * 0.95 && this.messages.length > 1) {
        await this.doCompact()
        this.checkInterrupt()
        this.status("reading")
      }
      if (this.pos + need > this.ctx) {
        this.notice("error", `The message is too long for the context (${need} tokens).`)
        return end("error")
      }
      this.emit({ type: "user", id: this.id("u"), text })
      await this.append({ role: "user", content: text }, userText)
      this.emitContext()
      let retried = false
      for (let step = 0; step < this.o.config.maxToolSteps; step++) {
        this.checkInterrupt()
        // ciclo de herramientas: sin espacio para otra respuesta se compacta antes (los resultados van en el resumen)
        if (step > 0 && this.needsRoomForGen()) {
          await this.doCompact(undefined, { continueTask: true })
          this.checkInterrupt()
        }
        let g = await this.generate(retried || !this.canCompactForRoom())
        if (g.full && !g.kept && !retried) {
          // se llenó el contexto: el turno ya se deshizo; se compacta y se genera otra vez (una sola vez)
          retried = true
          this.checkInterrupt()
          if (this.canCompactForRoom()) {
            this.notice("info", "The context filled up during the answer: compacting the conversation and answering again.")
            await this.compactForRoom()
            this.checkInterrupt()
            g = await this.generate(true)
          }
        }
        if (g.full) {
          this.notice(
            "error",
            g.kept
              ? `The context filled up during the answer (it was cut after ${g.tokens} tokens). Use /compact or /clear and ask again.`
              : "The context is full: there is no room for an answer. Use /compact or /clear and ask again.",
          )
          return end("error")
        }
        if (g.reason === "int" || this.interrupted) {
          // llamadas ya escritas pero no ejecutadas: se contestan como omitidas (caché y mensajes iguales)
          await this.closeUnansweredCalls(SKIPPED_NOTE, true)
          return end("interrupted")
        }
        if (g.parsed.calls.length === 0) {
          if (g.reason === "limit") this.notice("warn", `The answer stopped at the limit of ${this.o.config.maxTokensPerTurn} tokens.`)
          this.warnIfFull()
          return end("done")
        }
        const results = await this.runCalls(g.parsed.calls)
        await this.feedToolResults(results)
        if (this.interrupted) return end("interrupted")
      }
      this.notice("warn", `Stopped after ${this.o.config.maxToolSteps} tool steps.`)
      return end("limit")
    } catch (e) {
      const interrupted = isInterrupt(e)
      try {
        await this.closeUnansweredCalls(interrupted ? SKIPPED_NOTE : `Error: this call did not run (${errMsg(e)}).`, true)
      } catch {
        // el error original es el que importa
      }
      if (interrupted) return end("interrupted")
      this.safeEmit({ type: "notice", level: "error", text: e instanceof EngineCrashed ? `The engine stopped: ${e.message}` : errMsg(e) })
      return end("error")
    } finally {
      this.finish()
    }
  }

  private warnIfFull() {
    if (!this.warned80 && this.pos > this.ctx * 0.8) {
      this.warned80 = true
      const pct = Math.round((100 * this.pos) / this.ctx)
      this.notice("warn", `Context ${pct}% full. Run /compact to summarize (it runs by itself at 95%).`)
    }
  }

  /** Dónde termina el prompt de sistema en la caché. */
  private get systemEnd(): number {
    return this.messages.length > 1 ? (this.kvStart[1] ?? this.pos) : this.pos
  }

  /** Lo que se deja libre para que el modelo responda: min(maxTokensPerTurn, 8192, 25 % del contexto). */
  private genReserve(): number {
    return Math.min(this.o.config.maxTokensPerTurn, GEN_RESERVE_MAX, Math.floor(this.ctx * 0.25))
  }

  private needsRoomForGen(): boolean {
    return this.pos > this.ctx * 0.95 || this.ctx - this.pos < this.genReserve()
  }

  /** Hasta dónde pueden llenar la caché los resultados de herramientas. */
  private resultsLimit(): number {
    return Math.min(this.ctx * 0.95 - RESULT_RESERVE, this.ctx - this.genReserve())
  }

  private canCompactForRoom(): boolean {
    const q = this.messages.length - 1
    const last = this.messages[q]
    if (last?.role === "user" && lastQueryIndex(this.messages) === q) return q > 1
    return this.messages.length > 1
  }

  /**
   * Hace espacio para generar. Si lo último es la pregunta del usuario, se compacta lo anterior y la pregunta
   * se vuelve a poner tal cual; si es un ciclo de herramientas, se resume todo y se pide seguir la tarea.
   * false si no hay nada que compactar.
   */
  private async compactForRoom(): Promise<boolean> {
    if (!this.canCompactForRoom()) return false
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
        // la pregunta nunca se pierde: queda al final, por reconstruir
        this.messages.push(last)
        this.kvStart.push(undefined)
        this.thinkTokens.push(0)
        if (this.o.engine.alive) this.markStale(this.messages.length - 1)
        throw e
      }
      await this.appendKeep([last], renderUser(last.content))
      return true
    }
    await this.doCompact(undefined, { continueTask: true })
    return true
  }

  /** Quita el razonamiento del ciclo anterior (como la plantilla) si re-leer lo que sigue es barato. */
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
    await this.feed(generationPrompt(think))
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
      if (max <= 0) {
        await discard()
        return discarded(0)
      }
      const s = think ? SAMPLING.think : SAMPLING.noThink
      const t0 = performance.now()
      r = await this.o.engine.gen({ max, temp: s.temp, topP: s.topP, seed: 0, stop: this.eos }, (t) => {
        raw += t.text
        if (!t.flush) n++
        if (t.id === this.thinkEndId && !t.flush) thinkEnd = n
        const secs = (performance.now() - t0) / 1000
        this.emit({ type: "assistant-delta", id, raw, tokens: n, tokPerSec: secs > 0 ? n / secs : 0 })
      })
      full = r.reason === "ctx" || (r.reason === "limit" && max < want && r.tokens >= max)
      if (full && (!keepIfFull || r.reason === "ctx")) {
        await discard()
        return discarded(r.tokens)
      }
      // Cierre del turno: si el último token es un EOS se cambia por "<|im_end|>\n" (como la plantilla);
      // si no (límite, interrupción) se agrega.
      const last = r.ids.at(-1)
      if (last !== undefined && this.eos.includes(last)) await this.o.engine.trunc(r.pos - 1)
      await this.feedSure("<|im_end|>\n", { evenIfInterrupted: true })
    } catch (e) {
      if (e instanceof EngineCrashed) this.safeEmit({ type: "assistant-discard", id })
      else await discard()
      throw e
    }
    const parsed = parseAssistant(r.text, think)
    const toolCalls: ToolCallRecord[] = parsed.calls.map((c) =>
      c.ok
        ? { name: c.name, arguments: c.arguments, ...(c.rawArguments !== undefined ? { rawArguments: c.rawArguments } : {}) }
        : { name: "", arguments: "", invalidRaw: c.raw },
    )
    const msg: Msg = {
      role: "assistant",
      content: parsed.content,
      reasoning: parsed.reasoning,
      ...(toolCalls.length ? { toolCalls } : {}),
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
      if ((await this.countTokens(renderAssistant(msg, false))) <= this.o.config.stripThinkingMaxRefeed) await this.refeedFrom(index, start)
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
  private askUser(req: PermissionRequest): Promise<PermissionAnswer | null> {
    const signal = this.abort.signal
    if (signal.aborted) return Promise.resolve(null)
    return new Promise((resolve, reject) => {
      const onAbort = () => resolve(null)
      signal.addEventListener("abort", onAbort, { once: true })
      const done = () => signal.removeEventListener("abort", onAbort)
      let p: Promise<PermissionAnswer>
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

  private async runCalls(calls: ParsedCall[]): Promise<{ content: string; status: ToolResultStatus }[]> {
    const results: { content: string; status: ToolResultStatus }[] = []
    for (const c of calls) {
      const id = this.id("t")
      let tRun: number | undefined
      let waitMs: number | undefined
      let finished = false
      const finish = (ok: boolean, output: string, extra: { denied?: boolean; skipped?: boolean; display?: Preview } = {}) => {
        if (finished) return
        finished = true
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
        results.push({ content: output, status: ok ? "ok" : extra.skipped ? "skipped" : extra.denied ? "denied" : "error" })
      }
      if (this.interrupted) {
        this.safeEmit({ type: "tool-start", id, name: c.ok ? c.name : "invalid", icon: "!", summary: "", args: c.ok ? c.arguments : {} })
        finish(false, SKIPPED_NOTE, { skipped: true })
        continue
      }
      try {
        await this.runCall(c, id, finish, {
          started: () => {
            tRun = performance.now()
          },
          waited: (ms) => {
            waitMs = ms
          },
        })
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
  ): Promise<void> {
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
      let ans: PermissionAnswer | null
      try {
        ans = await this.askUser({ id, tool: c.name, icon: tool.icon, summary, preview, ...(note ? { note } : {}), rule: d.rule })
      } finally {
        timing.waited(performance.now() - t0)
      }
      if (ans === null || this.interrupted) {
        finish(false, "Error: interrupted by the user; this call did not run.", { denied: true })
        return
      }
      if (ans === "deny") {
        finish(false, "Error: the user denied this tool call. Do not retry it; ask the user how to continue.", { denied: true })
        return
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
   * como omitidas; con `emitEvents` la UI recibe una tarjeta "omitida" por llamada). */
  private async closeUnansweredCalls(note: string, emitEvents: boolean, status: ToolResultStatus = "skipped") {
    const last = this.messages.at(-1)
    if (last?.role !== "assistant" || !last.toolCalls?.length) return
    if (emitEvents)
      for (const c of last.toolCalls) {
        const id = this.id("t")
        const args = c.invalidRaw === undefined && typeof c.arguments === "object" ? c.arguments : {}
        this.safeEmit({ type: "tool-start", id, name: c.invalidRaw !== undefined ? "invalid" : c.name, icon: "!", summary: "", args })
        this.safeEmit({ type: "tool-end", id, ok: false, denied: false, skipped: true, output: note, durationMs: 0 })
      }
    const notes = last.toolCalls.map(() => note)
    await this.appendKeep(
      notes.map((content): Msg => ({ role: "tool", content, status })),
      renderToolGroup(notes),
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
   * se compacta con ellos pendientes. */
  private async feedToolResults(results: { content: string; status: ToolResultStatus }[]) {
    const room = Math.floor(this.resultsLimit() - this.pos)
    const fitted = await this.fitTexts(
      results.map((r) => r.content),
      renderToolGroup,
      room,
      MIN_RESULT_CHARS,
    )
    if (!fitted) {
      try {
        await this.doCompact(results.map((r) => r.content))
      } catch (e) {
        // las llamadas sí corrieron: el modelo debe saber que sus resultados se perdieron
        await this.closeUnansweredCalls(
          "Error: the result of this call was lost (making room for it in the context was interrupted or failed).",
          false,
          "error",
        ).catch(() => {})
        throw e
      }
      return
    }
    const start = this.pos
    try {
      await this.feed(renderToolGroup(fitted))
    } catch (e) {
      if (!isInt(e)) throw e
      // Esc mientras se leían los resultados: el modelo recibe un aviso corto en su lugar.
      this.interrupted = true
      const notes = results.map(() => "Error: interrupted by the user before this result was read.")
      await this.appendKeep(
        notes.map((content, i): Msg => ({ role: "tool", content, status: results[i]!.status })),
        renderToolGroup(notes),
        { evenIfInterrupted: true },
      )
      this.emitContext()
      return
    }
    fitted.forEach((content, i) => {
      this.messages.push({ role: "tool", content, status: results[i]!.status })
      this.kvStart.push(i === 0 ? start : undefined)
      this.thinkTokens.push(0)
    })
    this.emitContext()
  }

  // ---------- compactar ----------

  /** /compact: el modelo resume, RESET y se alimenta sistema + resumen (spec §4.6). Con `pending`
   * (resultados de herramientas que ya no caben) el resumen los incluye y el ciclo sigue.
   * Lanza si el agente está ocupado o si falla; la conversación nunca se pierde (si la caché ya se había
   * vaciado queda por reconstruir). Esc la cancela sin lanzar. Sin nada que compactar no hace nada. */
  async compact(pending?: string[], opts: { fromTranscript?: boolean } = {}): Promise<void> {
    this.begin()
    try {
      if (this.messages.length <= 1 && !pending?.length) {
        await this.rebuild()
        this.notice("info", "Nothing to compact yet.")
        return
      }
      await this.doCompact(pending, opts)
    } catch (e) {
      if (isInterrupt(e)) {
        this.safeEmit({ type: "notice", level: "warn", text: "Compaction interrupted." })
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
    const system: Msg = { role: "system", content: this.o.system }
    let next: Msg[]
    if (pending) {
      const sysTokens = sysKnown ?? (await this.countTokens(renderSystem(this.o.system, this.o.tools.specs())))
      const head = SUMMARY_HEADER + summary + PENDING_RESULTS_HEADER
      const render = (t: string[]) => renderUser(head + t.join(PENDING_RESULTS_SEPARATOR) + CONTINUE_TASK)
      const room = Math.floor(this.resultsLimit() - sysTokens)
      const fitted = (await this.fitTexts(pending, render, room, 0)) ?? pending.map(() => "(output dropped: it did not fit in the context)")
      next = [system, { role: "user", content: head + fitted.join(PENDING_RESULTS_SEPARATOR) + CONTINUE_TASK }]
    } else if (opts.continueTask) {
      next = [system, { role: "user", content: SUMMARY_HEADER + summary + CONTINUE_TASK }]
    } else {
      next = [system, { role: "user", content: SUMMARY_HEADER + summary }, { role: "assistant", content: SUMMARY_ACK, reasoning: "" }]
    }
    this.setConversation(next)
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
    const s = parseAssistant(r.text, false).content.trim()
    if (!s) throw new Error("the model returned an empty summary")
    return s
  }

  private async summarizeInPlace(): Promise<string> {
    await this.feed(renderUser(SUMMARY_REQUEST) + generationPrompt(false))
    return this.genSummary()
  }

  /** Sin espacio para resumir en la caché: RESET y se resume una transcripción recortada (a lo más
   * TRANSCRIPT_MAX_TOKENS: sin prefill por lotes, leer cada token cuesta lo mismo que generarlo). */
  private async summarizeFromTranscript(): Promise<string> {
    this.markStale(0)
    await this.o.engine.reset()
    let maxChars = TRANSCRIPT_MAX_TOKENS * 4
    const limit = Math.min(this.ctx * 0.7, TRANSCRIPT_MAX_TOKENS)
    for (;;) {
      const text = renderUser(`${SUMMARY_REQUEST}\n\n<conversation>\n${transcript(this.messages, maxChars)}\n</conversation>`) + generationPrompt(false)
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
      this.setConversation([{ role: "system", content: this.o.system }])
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
   * min(90 % del contexto, maxRefeedTokens) tokens, se resume en su lugar. Con Esc no lanza: los mensajes
   * quedan cargados y la caché por reconstruir.
   */
  async restore(msgs: Msg[]): Promise<void> {
    this.begin()
    try {
      this.status("reading")
      const body = msgs[0]?.role === "system" ? msgs.slice(1) : msgs
      this.setConversation([{ role: "system", content: this.o.system }, ...body])
      await this.rebuild()
    } catch (e) {
      if (!isInterrupt(e)) throw e
    } finally {
      this.finish()
    }
  }
}

/** Transcripción compacta para resumir: lo más reciente cabe completo; lo viejo se recorta. */
export function transcript(msgs: Msg[], maxChars: number): string {
  const lines: string[] = []
  for (const m of msgs) {
    if (m.role === "system") continue
    if (m.role === "user") lines.push(`USER: ${m.content}`)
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
  return out
}

function clip(s: string, n: number) {
  return s.length > n ? s.slice(0, n) + " …" : s
}
