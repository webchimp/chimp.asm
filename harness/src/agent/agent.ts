// El ciclo del agente (spec §4.3, §4.6). Arma el texto de la plantilla de Qwen3, lo alimenta al motor
// mensaje por mensaje (guardando la posición de la caché donde empieza cada uno), genera, ejecuta las
// herramientas pedidas y sigue hasta una respuesta sin llamadas.
//
// Invariantes:
// - Un mensaje entra a `messages` solo después de que su FEED entró; `kvStart[i]` es la posición de la
//   caché donde empieza (undefined: va dentro del pedazo de otro, p. ej. el 2.º resultado de un grupo).
// - Toda carga de FEED empieza con <|im_start|> o <|im_end|> y termina en "\n": el motor reconoce los
//   tokens especiales solo dentro de una misma carga, así que ninguno queda partido entre dos FEED.
// - Los FEED de cierre y de re-lectura corta (cerrar el turno, quitar el razonamiento, reconstruir tras
//   compactar) no se dejan interrumpir: un ERR INT (p. ej. un SIGINT tardío) se reintenta. Los FEED largos
//   (pregunta del usuario, resultados) sí: con ERR INT la caché no cambió y el mensaje no se agrega.
import type { ChimpConfig } from "../config"
import { EngineCrashed, EngineError, type EngineClient, type GenResult } from "../engine/client"
import type { EndReason } from "../engine/protocol"
import type { Decision, PermissionAnswer, PermissionPolicy } from "../permissions"
import type { ToolRegistry } from "../tools/registry"
import type { Preview, ToolContext } from "../tools/types"
import { displayPath, validateArgs } from "../tools/util"
import type { AgentEvent, AgentStatus, PermissionRequest, TurnEndReason } from "./events"
import { parseAssistant, type ParsedAssistant, type ParsedCall } from "./parse"
import { SUMMARY_ACK, SUMMARY_HEADER, SUMMARY_REQUEST } from "./prompt"
import {
  PREAMBLE,
  generationPrompt,
  lastQueryIndex,
  renderChunks,
  renderSystem,
  renderToolGroup,
  renderUser,
  type Msg,
  type ToolCallRecord,
} from "./template"

export interface AgentOptions {
  engine: EngineClient
  tools: ToolRegistry
  policy: PermissionPolicy
  config: ChimpConfig
  cwd: string
  system: string
  ask: (req: PermissionRequest) => Promise<PermissionAnswer>
  emit: (e: AgentEvent) => void
}

export const SAMPLING = {
  think: { temp: 0.6, topP: 0.95 },
  noThink: { temp: 0.7, topP: 0.8 },
} as const

export class ContextFull extends Error {}

/** El usuario interrumpió (Esc) una operación larga (compactar, re-leer). */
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
/** Tokens que se dejan libres tras los resultados de herramientas (para que el modelo responda). */
export const RESULT_RESERVE = 512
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

const isInt = (e: unknown) => e instanceof EngineError && e.code === "INT"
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

  /** Cambia de motor (tras reiniciarlo) conservando la conversación; luego llamar a restore(messages). */
  setEngine(engine: EngineClient): void {
    if (this.busy) throw new Error("the agent is busy")
    this.o.engine = engine
    this.eos = [] // los ids especiales se vuelven a pedir al motor nuevo (restore/init)
  }

  private emit(e: AgentEvent) {
    this.o.emit(e)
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

  /** Empieza una operación ocupada (send, compact, restore): Esc la interrumpe. */
  private begin() {
    if (this.busy) throw new Error("the agent is busy")
    this.busy = true
    this.interrupted = false
    this.abort = new AbortController()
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

  /** FEED que no se deja interrumpir: un ERR INT (la caché no cambió) se reintenta. */
  private async feedSure(text: string) {
    for (let i = 0; ; i++) {
      try {
        return await this.feed(text)
      } catch (e) {
        if (i < 5 && isInt(e)) continue
        throw e
      }
    }
  }

  /** TOKENIZE con reintento: el motor real contesta ERR INT si le llega un SIGINT perdido. */
  private async tokenize(text: string): Promise<number[]> {
    for (let i = 0; ; i++) {
      try {
        return await this.o.engine.tokenize(text)
      } catch (e) {
        if (i < 5 && isInt(e)) continue
        throw e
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
    this.eos = ["<|im_end|>", "<|endoftext|>"].map((s) => ids.get(s)).filter((x): x is number => x !== undefined)
    this.thinkEndId = ids.get("</think>")
    this.noThinkTokens = (await this.tokenize(generationPrompt(false).slice(generationPrompt(true).length))).length
  }

  /** Alimenta el texto de un mensaje y, si entra, lo agrega a la conversación. */
  private async append(m: Msg, text: string, opts: { thinkTokens?: number; sure?: boolean } = {}) {
    const start = this.pos
    if (opts.sure) await this.feedSure(text)
    else await this.feed(text)
    this.messages.push(m)
    this.kvStart.push(start)
    this.thinkTokens.push(opts.thinkTokens ?? 0)
  }

  /** RESET y solo el prompt de sistema. */
  private async resetToSystem() {
    await this.o.engine.reset()
    this.messages = []
    this.kvStart = []
    this.thinkTokens = []
    this.warned80 = false
    await this.append({ role: "system", content: this.o.system }, renderSystem(this.o.system, this.o.tools.specs()), { sure: true })
  }

  /** Dónde termina el prompt de sistema en la caché. */
  private get systemEnd(): number {
    return this.messages.length > 1 ? (this.kvStart[1] ?? this.pos) : this.pos
  }

  async init(): Promise<void> {
    if (this.busy) throw new Error("the agent is busy")
    await this.loadSpecials()
    await this.resetToSystem()
    this.emitContext()
  }

  interrupt(): void {
    if (!this.busy) return
    this.interrupted = true
    this.abort.abort()
    this.o.engine.interrupt()
  }

  // ---------- un turno ----------

  async send(text: string): Promise<TurnEndReason> {
    this.begin()
    const end = (reason: TurnEndReason): TurnEndReason => {
      this.emit({ type: "turn-end", reason })
      return reason
    }
    try {
      this.status("reading")
      await this.stripPreviousThinking()
      const userText = renderUser(text)
      const need = (await this.countTokens(userText)) + 256
      if (this.systemEnd + need > this.ctx) {
        this.notice("error", `The message is too long for the context (${need} tokens, ${this.ctx - this.systemEnd} available).`)
        return end("error")
      }
      if (this.pos + need > this.ctx * 0.95) {
        await this.doCompact()
        this.status("reading")
      }
      if (this.pos + need > this.ctx) {
        this.notice("error", `The message is too long for the context (${need} tokens).`)
        return end("error")
      }
      this.emit({ type: "user", id: this.id("u"), text })
      await this.append({ role: "user", content: text }, userText)
      this.emitContext()
      for (let step = 0; step < this.o.config.maxToolSteps; step++) {
        const g = await this.generate()
        if (g.reason === "int" || this.interrupted) return end("interrupted")
        if (g.reason === "ctx") {
          this.notice("error", "The context filled up during the answer. Use /compact and ask again.")
          return end("error")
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
      if (e instanceof Interrupted || isInt(e)) return end("interrupted")
      this.notice("error", e instanceof EngineCrashed ? `The engine stopped: ${e.message}` : errMsg(e))
      return end("error")
    } finally {
      this.busy = false
      this.emitContext()
      this.status("idle")
    }
  }

  private warnIfFull() {
    if (!this.warned80 && this.pos > this.ctx * 0.8) {
      this.warned80 = true
      const pct = Math.round((100 * this.pos) / this.ctx)
      this.notice("warn", `Context ${pct}% full. Run /compact to summarize (it runs by itself at 95%).`)
    }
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
    const withNext: Msg[] = [...this.messages, { role: "user", content: "" }]
    const chunks = renderChunks(withNext, this.o.tools.specs()).filter((c) => c.index >= k && c.index < this.messages.length)
    await this.o.engine.trunc(start)
    for (const c of chunks) {
      this.kvStart[c.index] = this.pos
      await this.feedSure(c.text)
    }
    for (let i = k; i < this.messages.length; i++) this.thinkTokens[i] = 0
  }

  private async generate(): Promise<{ parsed: ParsedAssistant; reason: EndReason }> {
    const start = this.pos
    const think = this.think
    await this.feed(generationPrompt(think))
    const id = this.id("a")
    this.status("generating")
    this.emit({ type: "assistant-start", id, think })
    const s = think ? SAMPLING.think : SAMPLING.noThink
    let raw = ""
    let n = 0
    let thinkEnd = 0
    const t0 = performance.now()
    const r: GenResult = await this.o.engine.gen(
      { max: this.o.config.maxTokensPerTurn, temp: s.temp, topP: s.topP, seed: 0, stop: this.eos },
      (t) => {
        raw += t.text
        if (!t.flush) n++
        if (t.id === this.thinkEndId && !t.flush) thinkEnd = n
        const secs = (performance.now() - t0) / 1000
        this.emit({ type: "assistant-delta", id, raw, tokens: n, tokPerSec: secs > 0 ? n / secs : 0 })
      },
    )
    // Cierre del turno: si el último token es un EOS se cambia por "<|im_end|>\n" (como la plantilla);
    // si no (límite, interrupción) se agrega. Con la caché llena no cabe nada.
    if (r.reason !== "ctx") {
      const last = r.ids.at(-1)
      if (last !== undefined && this.eos.includes(last)) await this.o.engine.trunc(r.pos - 1)
      await this.feedSure("<|im_end|>\n")
    }
    const parsed = parseAssistant(r.text, think)
    const toolCalls: ToolCallRecord[] = parsed.calls.map((c) =>
      c.ok
        ? { name: c.name, arguments: c.arguments, ...(c.rawArguments !== undefined ? { rawArguments: c.rawArguments } : {}) }
        : { name: "", arguments: "", invalidRaw: c.raw },
    )
    this.messages.push({
      role: "assistant",
      content: parsed.content,
      reasoning: parsed.reasoning,
      ...(toolCalls.length ? { toolCalls } : {}),
    })
    this.kvStart.push(start)
    // razonamiento en la caché: hasta </think>; todo si quedó abierto (interrumpido); sin razonamiento,
    // el bloque vacío del prompt (la plantilla lo quita del historial).
    this.thinkTokens.push(think ? (parsed.thinkingOpen ? n : thinkEnd) : this.noThinkTokens)
    this.emit({ type: "assistant-end", id, parsed, reason: r.reason, tokens: r.tokens, ms: r.ms })
    this.emitContext()
    return { parsed, reason: r.reason }
  }

  private toolCtx(): ToolContext {
    return {
      cwd: this.o.cwd,
      signal: this.abort.signal,
      maxOutputChars: this.o.config.toolOutputMaxChars,
      bashTimeoutMs: this.o.config.bashTimeoutMs,
    }
  }

  private async runCalls(calls: ParsedCall[]): Promise<string[]> {
    const results: string[] = []
    for (const c of calls) {
      const id = this.id("t")
      const t0 = performance.now()
      const finish = (ok: boolean, output: string, extra: { denied?: boolean; display?: Preview } = {}) => {
        this.emit({ type: "tool-end", id, ok, denied: extra.denied ?? false, output, display: extra.display, durationMs: performance.now() - t0 })
        results.push(output)
      }
      if (this.interrupted) {
        this.emit({ type: "tool-start", id, name: c.ok ? c.name : "invalid", icon: "!", summary: "", args: c.ok ? c.arguments : {} })
        finish(false, "Error: interrupted by the user before this call ran.")
        continue
      }
      if (!c.ok) {
        this.emit({ type: "tool-start", id, name: "invalid", icon: "!", summary: c.raw.slice(0, 80), args: {} })
        finish(false, `Error: ${c.error}. Write the call again as <tool_call>\n{"name": "<tool>", "arguments": {...}}\n</tool_call> with valid JSON.`)
        continue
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
        continue
      }
      // Argumentos inválidos: el error va al modelo sin preguntarle al usuario por una llamada que fallaría.
      let d: Decision
      try {
        validateArgs(tool.spec, args)
        d = this.o.policy.check(tool, args)
      } catch (e) {
        finish(false, `Error: ${errMsg(e)}`)
        continue
      }
      if (d.kind === "deny") {
        finish(false, `Error: permission denied (${d.reason}).`, { denied: true })
        continue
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
          continue
        }
        const note = preview.kind === "diff" ? preview.note : undefined
        const ans = await this.o.ask({ id, tool: c.name, icon: tool.icon, summary, preview, ...(note ? { note } : {}), rule: d.rule })
        if (this.interrupted) {
          finish(false, "Error: interrupted by the user; this call did not run.", { denied: true })
          continue
        }
        if (ans === "deny") {
          finish(false, "Error: the user denied this tool call. Do not retry it; ask the user how to continue.", { denied: true })
          continue
        }
        if (ans === "session") this.o.policy.remember(d.rule)
        // lo aprobado obliga: si el archivo cambió desde la vista previa, la herramienta falla
        if (preview.kind === "diff") expectedHash = preview.baseHash
      }
      this.status("tool")
      this.emit({ type: "tool-status", id, status: "running" })
      const r = await this.o.tools.run(c.name, args, this.toolCtx(), {
        ...(d.kind === "allow" && d.env ? { env: d.env } : {}),
        ...(expectedHash !== undefined ? { expectedHash } : {}),
      })
      finish(r.ok, r.output, { display: r.display })
    }
    return results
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

  private async feedToolResults(results: string[]) {
    const room = Math.floor(this.ctx * 0.95 - this.pos - RESULT_RESERVE)
    const fitted = await this.fitTexts(results, renderToolGroup, room, MIN_RESULT_CHARS)
    if (!fitted) {
      await this.doCompact(results)
      return
    }
    let res = fitted
    const start = this.pos
    try {
      await this.feed(renderToolGroup(res))
    } catch (e) {
      if (!isInt(e)) throw e
      // Esc mientras se leían los resultados: el modelo recibe un aviso corto en su lugar.
      this.interrupted = true
      res = results.map(() => "Error: interrupted by the user before this result was read.")
      await this.feedSure(renderToolGroup(res))
    }
    res.forEach((content, i) => {
      this.messages.push({ role: "tool", content })
      this.kvStart.push(i === 0 ? start : undefined)
      this.thinkTokens.push(0)
    })
    this.emitContext()
  }

  // ---------- compactar ----------

  /** /compact: el modelo resume, RESET y se alimenta sistema + resumen (spec §4.6). Con `pending`
   * (resultados de herramientas que ya no caben) el resumen los incluye y el ciclo sigue.
   * Lanza si el agente está ocupado o si falla (la conversación queda como estaba, salvo que ya se
   * hubiera vaciado la caché: entonces queda solo el sistema y se avisa). Esc la cancela sin lanzar. */
  async compact(pending?: string[], opts: { fromTranscript?: boolean } = {}): Promise<void> {
    this.begin()
    try {
      await this.doCompact(pending, opts)
    } catch (e) {
      if (e instanceof Interrupted || isInt(e)) {
        this.notice("warn", "Compaction interrupted.")
        return
      }
      throw e
    } finally {
      this.busy = false
      this.emitContext()
      this.status("idle")
    }
  }

  private async doCompact(pending?: string[], opts: { fromTranscript?: boolean } = {}): Promise<void> {
    this.status("compacting")
    const before = this.pos
    // en la caché: pedir el resumen (~120 tokens) y generarlo (hasta 1024) caben en el 5 % libre de 32k
    const inPlace = !opts.fromTranscript && this.ctx - this.pos >= SUMMARY_ROOM
    let summary: string
    if (inPlace) {
      try {
        summary = await this.summarizeInPlace()
      } catch (e) {
        // la conversación sigue igual: se quita de la caché el pedido y el resumen a medias
        if (this.o.engine.alive) await this.o.engine.trunc(before).catch(() => {})
        throw e
      }
    } else {
      try {
        summary = await this.summarizeFromTranscript()
      } catch (e) {
        await this.dropConversation(e)
        throw e
      }
    }
    await this.resetToSystem()
    if (pending) {
      const head = SUMMARY_HEADER + summary + "\n\nResults of the tool calls you made just before the compaction:\n\n"
      const tail = "\n\nContinue the task."
      const render = (t: string[]) => renderUser(head + t.join("\n\n---\n\n") + tail)
      const room = Math.floor(this.ctx * 0.95 - this.pos - RESULT_RESERVE)
      const fitted = (await this.fitTexts(pending, render, room, 0)) ?? pending.map(() => "(output dropped: it did not fit in the context)")
      const content = head + fitted.join("\n\n---\n\n") + tail
      await this.append({ role: "user", content }, renderUser(content), { sure: true })
    } else {
      await this.append({ role: "user", content: SUMMARY_HEADER + summary }, renderUser(SUMMARY_HEADER + summary), { sure: true })
      const ack: Msg = { role: "assistant", content: SUMMARY_ACK, reasoning: "" }
      await this.append(ack, `<|im_start|>assistant\n${SUMMARY_ACK}<|im_end|>\n`, { sure: true })
    }
    this.emit({ type: "compacted", before, after: this.pos, summary })
    this.emitContext()
  }

  /** La caché ya se vació y no se pudo resumir: queda solo el sistema (si el motor sigue vivo). */
  private async dropConversation(cause: unknown) {
    if (!this.o.engine.alive) return
    try {
      await this.resetToSystem()
      this.notice(
        "warn",
        cause instanceof Interrupted || isInt(cause)
          ? "Summarizing was interrupted; the earlier conversation was dropped from the context."
          : `The earlier conversation could not be summarized (${errMsg(cause)}) and was dropped from the context.`,
      )
    } catch {
      // el error original es el que importa
    }
  }

  private async genSummary(): Promise<string> {
    const r = await this.o.engine.gen({ max: SUMMARY_MAX_TOKENS, temp: SAMPLING.noThink.temp, topP: SAMPLING.noThink.topP, seed: 0, stop: this.eos })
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
    await this.o.engine.reset()
    let maxChars = TRANSCRIPT_MAX_TOKENS * 4
    const limit = Math.min(this.ctx * 0.7, TRANSCRIPT_MAX_TOKENS)
    for (;;) {
      const text = renderUser(`${SUMMARY_REQUEST}\n\n<conversation>\n${transcript(this.messages, maxChars)}\n</conversation>`) + generationPrompt(false)
      const n = await this.countTokens(text)
      if (n <= limit || maxChars < 2000) {
        await this.feed(text)
        return this.genSummary()
      }
      maxChars = Math.floor(maxChars / 2)
    }
  }

  // ---------- limpiar y recargar ----------

  async clear(): Promise<void> {
    if (this.busy) throw new Error("the agent is busy")
    this.interrupted = false
    await this.resetToSystem()
    this.emitContext()
  }

  /** Vuelve a cargar una conversación (para /resume o tras reiniciar el motor con setEngine). Si leerla
   * costaría más de min(90 % del contexto, maxRefeedTokens) tokens, se resume en su lugar. */
  async restore(msgs: Msg[]): Promise<void> {
    this.begin()
    this.status("reading")
    try {
      if (this.eos.length === 0) await this.loadSpecials()
      const body = msgs[0]?.role === "system" ? msgs.slice(1) : msgs
      const all: Msg[] = [{ role: "system", content: this.o.system }, ...body]
      const chunks = renderChunks(all, this.o.tools.specs())
      const limit = Math.min(this.ctx * 0.9, this.o.config.maxRefeedTokens)
      let total = 0
      for (const c of chunks) {
        total += await this.countTokens(c.text)
        if (total > limit) break
      }
      await this.o.engine.reset()
      this.messages = all
      this.kvStart = all.map(() => undefined)
      this.thinkTokens = all.map(() => 0)
      this.warned80 = false
      if (total > limit) {
        await this.doCompact(undefined, { fromTranscript: true })
        return
      }
      try {
        for (const c of chunks) {
          const at = this.pos
          await this.feed(c.text)
          this.kvStart[c.index === PREAMBLE ? 0 : c.index] = at
        }
      } catch (e) {
        if (isInt(e)) throw new Interrupted()
        throw e
      }
      this.emitContext()
    } catch (e) {
      if (e instanceof Interrupted) {
        // la caché quedó a medias: se empieza solo con el sistema
        if (this.messages.length > 1 && this.o.engine.alive) await this.dropConversation(e)
        this.emitContext()
        return
      }
      throw e
    } finally {
      this.busy = false
      this.status("idle")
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
