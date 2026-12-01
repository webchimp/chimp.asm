// La sesión de la nube (spec SP5 §5.1, §9): la conversación vive en `messages` (sin caché); cada paso manda todo por un
// ModelProvider que elige el ruteo (router/router.ts: modelo fijado con /model o ruteo automático con fallback).
// Esc aborta el fetch: lo generado queda como respuesta cerrada y las llamadas incompletas se descartan.
//
// Invariantes:
// - El prompt de sistema es el de la nube (o.system), fijo para el modelo; la nota de entorno y la memoria del proyecto
//   viajan en el primer mensaje del usuario (withEnvIfFirst), una sola vez. messages[0] (el sistema local) no se toca.
// - Toda llamada de una respuesta guardada recibe un resultado: las válidas corren; las inválidas (JSON roto, o cortadas
//   por el límite de salida: el proveedor nunca las devuelve como ejecutables) pasan por el ToolRunner como error con su
//   id. Así el historial que se manda en el siguiente paso siempre es válido.
// - Cada llamada guardada tiene id (las que el proveedor mandó sin id reciben uno aquí): el resultado lo lleva y el
//   ToolRunner sabe que viene de la nube.
// - Fallback a media respuesta: si el ruteo pasa a otro modelo (o repite) después de que el intento anterior mostró algo,
//   esa respuesta se descarta en la UI (assistant-discard) antes de empezar la nueva; nada de lo descartado llega a
//   `messages` y ninguna herramienta se ejecutó (solo corren cuando la respuesta terminó completa).
// - Un 400 de historial ajeno se reintenta una vez con el turno en curso aplanado (lo decide el ruteo, spec §8.6).
// - Contexto (spec §9, Task 30): los tokens se estiman con el Estimator (anclado en usage.prompt de cada respuesta, por
//   modelo; nada se guarda en los mensajes). Antes de agregar la pregunta y antes de cada paso, si la petición pasaría del
//   80 % de la ventana efectiva del modelo activo: una tarea fast escala a heavy; si aun así no cabe, se compacta con la
//   cadena aux (Router.runAux). La salida de cada herramienta se recorta a mín(40,000 caracteres, 25 % de la ventana libre).
// - max_tokens: el ruteo y la compactación cuentan con el de la clase (maxTokensFor: maxTokensPerTurn, fast 2,048); la
//   petición heavy a un modelo manda más si cabe (maxTokensAt: mín(maxOutput del modelo, routing.cloudMaxTokens), nunca
//   menos que maxTokensPerTurn, recortado a la ventana libre con piso de 4,096): un archivo grande en una sola llamada no
//   se corta en los 8,192 pensados para el motor local. Un corte sin llamadas que correr lo reporta `cutAt` (el núcleo
//   le pide al modelo seguir en pasos más chicos).
import type { ParsedAssistant } from "../agent/parse"
import { CONTINUE_TASK, PENDING_RESULTS_HEADER, PENDING_RESULTS_SEPARATOR, SUMMARY_ACK, SUMMARY_HEADER, SUMMARY_REQUEST } from "../agent/prompt"
import type { ToolSpec } from "../agent/template"
import { SMALLER_STEPS, type AssistantMsg, type Msg, type ToolCallRecord } from "../core/conversation"
import { errMsg, Interrupted, isInterrupt } from "../core/errors"
import type { EndReason } from "../engine/protocol"
import { FAST_MAX_OUTPUT_TOKENS } from "../router/classify"
import { label, type Router, type RouteResult } from "../router/router"
import type { Candidate } from "../router/select"
import { effectiveWindow, Estimator, FALLBACK_RATIO } from "./estimate"
import type { AgentHost, CallResult, GenFinish, GenRequest, ProviderSession, RunCall, StepOutcome, StreamEvent, TaskClass } from "./types"

export interface CloudOptions {
  router: Router
  system: (c: Candidate) => string
  maxTokens: number
  /** Tope de la salida de las herramientas para el modelo de la siguiente petición; por omisión el de la ventana libre (§9). */
  outputLimit?: (c: Candidate) => { chars: number; lines: number }
  /** Tokens que necesita la siguiente petición (estimación + max_tokens); por omisión estimate() + max_tokens de la clase. */
  need?: () => number
  /**
   * Tras una compactación, mensajes que se agregan al final (Task 38: vuelve a adjuntar las skills activas). `measure`:
   * tokens de un texto con el Estimator del modelo activo; `room`: lo más que deberían sumar (un cuarto de la ventana
   * efectiva del modelo activo: con una ventana chica, re-adjuntar 15,000 tokens obligaría a compactar otra vez).
   */
  afterCompact?: (o: { measure: (text: string) => number; room: number }) => Msg[]
}
/** Fracción de la ventana efectiva del modelo activo que pueden ocupar los mensajes de afterCompact. */
export const AFTER_COMPACT_SHARE = 0.25
export const CLOUD_OUTPUT_DEFAULT = { chars: 40000, lines: 2000 }
/** Lo mínimo que se le deja a la salida de una herramienta aunque la ventana libre sea casi nula (se compacta antes del
 * siguiente paso de todos modos). */
export const CLOUD_OUTPUT_MIN_CHARS = 2000
/** Tokens máximos de un pedido auxiliar (el resumen de /compact). */
export const AUX_MAX_TOKENS = 1024
/** Fracción de la ventana efectiva a la que se compacta (spec §9). */
export const COMPACT_AT = 0.8
/** Piso de max_tokens al recortarlo a la ventana libre de un modelo (en vez de saltarlo). */
export const CLOUD_MIN_OUTPUT_TOKENS = 4096
/** Herramientas que no se mandan en la clase fast (cada definición cuesta tokens contra los 8K de Groq, spec §9). */
export const FAST_HIDDEN_TOOLS = ["screenshot", "view_image", "skill"]
const NO_CAND: Candidate = { ref: "", provider: "", model: "", local: false }

/** Recorta un resultado a `chars` caracteres y `lines` líneas (el medio se quita: inicio y final son lo útil). */
export function clipOutput(s: string, lim: { chars: number; lines: number }): string {
  let out = s
  const ls = out.split("\n")
  if (ls.length > lim.lines) out = [...ls.slice(0, Math.floor(lim.lines / 2)), `… [${ls.length - lim.lines} lines cut]`, ...ls.slice(ls.length - Math.ceil(lim.lines / 2))].join("\n")
  if (out.length > lim.chars) out = out.slice(0, Math.floor(lim.chars / 2)) + `\n… [${out.length - lim.chars} characters cut]\n` + out.slice(out.length - Math.ceil(lim.chars / 2))
  return out
}

export class CloudSession implements ProviderSession {
  readonly id = "cloud"
  private abort = new AbortController()
  private callSeq = 0
  /** Tokens de la conversación por modelo, anclados en el usage de cada respuesta (spec §9). Las imágenes cuentan
   * IMAGE_TOKENS solo si el modelo las ve (van en línea, Task 47). */
  readonly est = new Estimator((ref) => this.sees(ref))
  /** max_tokens de la última petición (para el error de una llamada cortada por el límite). */
  private lastMax: number
  /** La compactación automática ya falló en este turno: no se vuelve a intentar en cada paso. */
  private compactFailed = false

  constructor(
    private h: AgentHost,
    private o: CloudOptions,
  ) {
    this.lastMax = o.maxTokens
  }

  private get messages(): Msg[] {
    return this.h.conv.messages
  }
  /** La conversación sin messages[0] (el sistema local: la nube manda el suyo). */
  private body(): Msg[] {
    return this.messages.slice(1)
  }
  private notice(level: "info" | "warn" | "error", text: string) {
    this.h.emit({ type: "notice", level, text })
  }
  /** El modelo que contestó el último paso de esta tarea (o el fijado con /model); undefined si no hay ninguno de la nube. */
  get lastCandidate(): Candidate | undefined {
    const c = this.o.router.sticky ?? this.o.router.pinned()
    return c && !c.local ? c : undefined
  }
  /** El modelo de la siguiente petición: el pegado (o fijado) o, sin él, el primero de la cadena de la clase. */
  private active(): Candidate | null {
    return this.lastCandidate ?? this.o.router.first()
  }
  /** Las herramientas de una clase: en fast, las cortas y sin screenshot, view_image ni skill (spec §9). Con las que solo
   * ve la nube (web_fetch sin web.inLocal). */
  private specsFor(cls: TaskClass): ToolSpec[] {
    return cls === "fast" ? this.h.tools.specs("short", { cloud: true }).filter((s) => !FAST_HIDDEN_TOOLS.includes(s.name)) : this.h.tools.specs("full", { cloud: true })
  }
  private toolsChars(cls: TaskClass): number {
    return JSON.stringify(this.specsFor(cls)).length
  }
  /** max_tokens con el que cuentan el ruteo y la compactación (fast: a lo más FAST_MAX_OUTPUT_TOKENS). */
  private maxTokensFor(cls: TaskClass): number {
    return cls === "fast" ? Math.min(this.o.maxTokens, FAST_MAX_OUTPUT_TOKENS) : this.o.maxTokens
  }
  /**
   * max_tokens de la petición a `c` con un prompt de `prompt` tokens. fast: el de la clase. Si no: mín(maxOutput del
   * modelo —si se sabe—, routing.cloudMaxTokens), nunca menos que maxTokensFor; si la ventana efectiva no deja tanto, lo
   * que deja (piso CLOUD_MIN_OUTPUT_TOKENS): el modelo se usa con menos salida en vez de saltarse.
   */
  maxTokensAt(c: Candidate, cls: TaskClass, prompt: number): number {
    const base = this.maxTokensFor(cls)
    const p = cls === "fast" || c.local ? null : this.o.router.provider(c.provider)
    if (!p) return base
    const out = p.window(c.model).maxOutput
    const cap = this.h.config.routing.cloudMaxTokens
    const budget = Math.max(base, out > 0 ? Math.min(out, cap) : cap)
    const w = this.windowOf(c)
    if (w <= 0) return budget
    return Math.min(budget, Math.max(Math.min(base, CLOUD_MIN_OUTPUT_TOKENS), w - prompt))
  }
  /** ¿El modelo "<proveedor>:<modelo>" ve imágenes? Sin proveedor conocido, sí (la estimación más alta). */
  private sees(ref: string): boolean {
    const i = ref.indexOf(":")
    const p = i > 0 ? this.o.router.provider(ref.slice(0, i)) : null
    return p ? (p.sees?.(ref.slice(i + 1)) ?? false) : true
  }
  /** ¿El modelo activo (el pegado o fijado; sin él, el primero de la cadena) ve imágenes? Sin modelo o sin saberlo, no. */
  seesImages(): boolean {
    const c = this.active()
    const p = c && !c.local ? this.o.router.provider(c.provider) : null
    return p?.sees?.(c!.model) === true
  }
  private systemFor(c: Candidate | null): string {
    return this.o.system(c ?? NO_CAND)
  }
  /** Ventana efectiva de un modelo (§9): con el límite por petición, el tope aprendido y cloudCompactAtTokens; 0 sin proveedor. */
  windowOf(c: Candidate): number {
    const p = c.local ? null : this.o.router.provider(c.provider)
    if (!p) return 0
    const w = p.window(c.model)
    const cap = this.o.router.windowCap(c.ref)
    return effectiveWindow({ context: w.context, ...(w.perRequest !== undefined ? { perRequest: w.perRequest } : {}), ...(cap !== undefined ? { cap } : {}), compactAt: this.h.config.routing.cloudCompactAtTokens })
  }
  /** Tokens de la siguiente petición sin max_tokens (sistema, herramientas de la clase, `msgs`) para el modelo `c`. */
  private estimateWith(c: Candidate | null, msgs: Msg[], cls: TaskClass = this.o.router.cls): number {
    return this.est.estimate(c?.ref ?? "", msgs, this.systemFor(c), this.toolsChars(cls))
  }
  /** Tokens estimados de la siguiente petición (sin max_tokens) con el modelo activo. */
  estimate(): number {
    return this.estimateWith(this.active(), this.body())
  }
  /**
   * La petición de un mensaje nuevo si la tarea fuera de la clase `cls` (para clasificarla, spec §8.2): sistema,
   * herramientas de la clase, historial, el mensaje (con la nota de entorno si es el primero) y el max_tokens de la clase.
   */
  requestEstimate(text: string, cls: TaskClass): number {
    const c = this.lastCandidate ?? null
    return this.estimateWith(c, [...this.body(), { role: "user", content: this.h.withEnvIfFirst(text) }], cls) + this.maxTokensFor(cls)
  }
  private need(): number {
    return this.o.need ? this.o.need() : this.estimate() + this.maxTokensFor(this.o.router.cls)
  }
  /** El tope de la salida de las herramientas para el modelo `c`: 40,000 caracteres y 2,000 líneas, o menos si la ventana
   * libre es chica (25 % de ella, en caracteres con el ratio del modelo). */
  outputLimit(c: Candidate): { chars: number; lines: number } {
    if (this.o.outputLimit) return this.o.outputLimit(c)
    const w = this.windowOf(c)
    if (w <= 0) return CLOUD_OUTPUT_DEFAULT
    const free = w - this.estimateWith(c, this.body())
    const ratio = this.est.ratio(c.ref) ?? FALLBACK_RATIO
    return { chars: Math.max(CLOUD_OUTPUT_MIN_CHARS, Math.min(CLOUD_OUTPUT_DEFAULT.chars, Math.floor(0.25 * free * ratio))), lines: CLOUD_OUTPUT_DEFAULT.lines }
  }
  /** Lo que el ToolRunner deja de salida a cada herramienta (ToolContext.maxOutputChars) para el modelo de la siguiente petición. */
  toolOutputChars(): number {
    const c = this.active()
    return c ? this.outputLimit(c).chars : CLOUD_OUTPUT_DEFAULT.chars
  }

  /**
   * Antes de agregar la pregunta (`extra`) y antes de cada paso: si la petición pasaría del 80 % de la ventana efectiva del
   * modelo activo, una tarea fast (sin pin) escala a heavy; si sigue sin caber, se compacta con la cadena aux. Si la
   * compactación falla se avisa y se sigue (el ruteo dirá si de verdad no cabe); no se reintenta en el mismo turno.
   */
  private async makeRoom(continueTask: boolean, extra: Msg[] = []): Promise<void> {
    if (this.compactFailed) return
    for (;;) {
      const c = this.active()
      const w = c ? this.windowOf(c) : 0
      if (!c || w <= 0) return
      if (this.estimateWith(c, [...this.body(), ...extra]) + this.maxTokensFor(this.o.router.cls) <= COMPACT_AT * w) return
      if (this.o.router.cls === "fast" && this.o.router.pin === null) {
        this.o.router.escalate("the conversation no longer fits a fast model")
        continue
      }
      break
    }
    if (this.messages.length <= 1) return
    try {
      await this.compact(undefined, { continueTask })
    } catch (e) {
      if (this.h.turn.interrupted || isInterrupt(e)) throw e
      this.compactFailed = true
      this.notice("warn", `Could not compact the conversation (${errMsg(e)}); continuing without compacting.`)
    }
  }

  async init(): Promise<void> {
    if (this.messages.length === 0) this.h.conv.messages = [{ role: "system", content: "" }]
  }
  async prepare(): Promise<boolean> {
    return false
  }
  async clear(): Promise<void> {
    this.h.conv.messages = [this.messages[0] ?? { role: "system", content: "" }]
  }
  async restore(body: Msg[]): Promise<void> {
    this.h.conv.messages = [this.messages[0] ?? { role: "system", content: "" }, ...body]
  }
  async admitUser(text: string): Promise<string | null> {
    this.h.emit({ type: "status", status: "reading" })
    this.compactFailed = false
    await this.makeRoom(false, [{ role: "user", content: this.h.withEnvIfFirst(text) }])
    return this.h.withEnvIfFirst(text)
  }
  async appendUser(msg: Msg): Promise<void> {
    this.messages.push(msg)
    this.settle()
  }

  /** Las llamadas que el proveedor mandó sin id reciben uno propio (único en la conversación). */
  private withCallIds(msg: AssistantMsg): AssistantMsg {
    const calls = msg.toolCalls
    if (!calls?.some((c) => !c.id)) return msg
    const used = new Set<string>()
    for (const m of this.messages) if (m.role === "assistant") for (const c of m.toolCalls ?? []) if (c.id) used.add(c.id)
    for (const c of calls) if (c.id) used.add(c.id)
    const fresh = () => {
      let id: string
      do id = `chimp_call_${++this.callSeq}`
      while (used.has(id))
      used.add(id)
      return id
    }
    return { ...msg, toolCalls: calls.map((c): ToolCallRecord => (c.id ? c : { ...c, id: fresh() })) }
  }

  /** El error de una llamada inválida: cortada por el límite de salida, o con argumentos que no son JSON. */
  private invalidError(finish: GenFinish): string {
    return finish === "length" ? `the reply was cut at the output limit of ${this.lastMax} tokens before this call's arguments were complete. ${SMALLER_STEPS}` : "the arguments are not valid JSON"
  }

  generateStep(): Promise<StepOutcome> {
    return this.step(false)
  }

  /** Un paso: el ruteo elige el modelo (y cae a otro si falla); `compacted`: ya se compactó en este paso por tamaño. */
  private async step(compacted: boolean): Promise<StepOutcome> {
    this.abort = new AbortController()
    if (this.h.turn.interrupted) throw new Interrupted()
    // a media tarea (resultados de herramientas): si ya no cabe, fast escala o se compacta antes de mandar
    if (!compacted) {
      await this.makeRoom(true)
      this.abort = new AbortController()
      if (this.h.turn.interrupted) throw new Interrupted()
    }
    let id = this.h.id("a")
    /** Lo que llevó la última petición (para anclar la estimación con su usage). */
    let sent = { system: "", toolsChars: 0 }
    // la burbuja (assistant-start) se abre con lo primero visible: durante las esperas y los intentos sin nada en
    // pantalla no queda una burbuja vacía "generando"
    let started = false
    let reasoning = ""
    let content = ""
    let callOpen = false
    let tokens = 0
    let t0 = performance.now()
    let current: Candidate | null = null
    const open = (c: Candidate) => {
      if (started) return
      started = true
      this.h.emit({ type: "assistant-start", id, think: this.h.think, origin: { provider: c.provider, model: c.model } })
    }
    const build = (c: Candidate, f: { flatten: boolean }): GenRequest => {
      if (started) {
        // otro intento después de algo visible: la respuesta anterior se descarta en la UI
        this.h.safeEmit({ type: "assistant-discard", id })
        id = this.h.id("a")
        started = false
      }
      reasoning = content = ""
      callOpen = false
      tokens = 0
      t0 = performance.now()
      current = c
      this.h.emit({ type: "status", status: "generating" })
      // la clase puede cambiar entre intentos (un 413 escala fast a heavy): herramientas y max_tokens de la de ahora
      const cls = this.o.router.cls
      const tools = this.specsFor(cls)
      const system = this.o.system(c)
      sent = { system, toolsChars: JSON.stringify(tools).length }
      this.lastMax = this.maxTokensAt(c, cls, this.est.estimate(c.ref, this.body(), system, sent.toolsChars))
      return {
        conv: this.h.conv,
        model: c.model,
        tools,
        maxTokens: this.lastMax,
        think: this.h.think,
        class: cls,
        system,
        ...(f.flatten ? { flatten: true } : {}),
      }
    }
    const onEvent = (e: StreamEvent) => {
      if (e.type === "reasoning") reasoning += e.text
      else if (e.type === "content") content += e.text
      else if (e.type === "call-delta") callOpen = true
      else return
      if (current) open(current)
      tokens++
      const secs = (performance.now() - t0) / 1000
      this.h.emit({ type: "assistant-delta", id, raw: "", tokens, tokPerSec: secs > 0 ? tokens / secs : 0, reasoning, content, callOpen })
    }
    let r: RouteResult
    try {
      r = await this.o.router.run(build, this.need(), onEvent, this.abort.signal)
    } catch (e) {
      if (started) this.h.safeEmit({ type: "assistant-discard", id })
      if (this.h.turn.interrupted || isInterrupt(e)) return { kind: "answer", calls: [], interrupted: true, atLimit: false }
      throw e
    }
    if (r.kind !== "ok") {
      if (started) this.h.safeEmit({ type: "assistant-discard", id })
      if (r.kind === "local") return { kind: "delegate", to: "local", ...(r.why ? { why: r.why } : {}) }
      if (r.kind === "compact") {
        if (compacted || this.messages.length <= 2) {
          this.notice("error", "The request is too large for every available model, even after compacting. /clear starts over; /model local uses the local engine.")
          return { kind: "error" }
        }
        this.notice("info", "The conversation is too large for the available models: compacting it and answering again.")
        await this.compact(undefined, { continueTask: true })
        return this.step(true)
      }
      // un consentimiento negado no es un error: el usuario lo eligió (I4)
      this.notice(r.refused ? "warn" : "error", r.why)
      return { kind: "error" }
    }
    const res = r.result
    // el ancla: el tamaño exacto de la petición que llevaba la conversación de ahora (antes de agregar la respuesta)
    if (res.usage && res.usage.prompt > 0) this.est.anchor(r.cand.ref, res.usage.prompt, this.body(), sent.system, sent.toolsChars)
    const origin = { provider: r.cand.provider, model: r.cand.model }
    if (res.finish === "interrupted" && res.msg.content === "" && !res.msg.reasoning && !res.msg.toolCalls?.length) {
      if (started) this.h.safeEmit({ type: "assistant-discard", id })
      return { kind: "answer", calls: [], interrupted: true, atLimit: false }
    }
    // una respuesta sin nada en el stream (o un proveedor que no lo manda) abre su burbuja aquí
    open(r.cand)
    const msg = this.withCallIds(res.msg)
    const error = this.invalidError(res.finish)
    const parsed: ParsedAssistant = {
      reasoning: msg.reasoning ?? "",
      thinkingOpen: false,
      content: msg.content,
      calls: (msg.toolCalls ?? []).map((c) => (c.invalidRaw !== undefined ? { ok: false as const, raw: c.invalidRaw, error } : { ok: true as const, name: c.name, arguments: c.arguments as Record<string, unknown>, raw: "" })),
      callOpen: false,
    }
    const reason: EndReason = res.finish === "interrupted" ? "int" : res.finish === "length" ? "limit" : "eos"
    this.h.emit({ type: "assistant-end", id, parsed, reason, tokens: res.usage?.completion ?? tokens, ms: res.ms, origin })
    this.messages.push(msg)
    this.settle()
    const calls: RunCall[] = (msg.toolCalls ?? []).map((c): RunCall =>
      c.invalidRaw !== undefined
        ? { ok: false, raw: c.invalidRaw, error, ...(c.id ? { callId: c.id } : {}) }
        : { ok: true, name: c.name, arguments: c.arguments as Record<string, unknown>, raw: "", ...(c.id ? { callId: c.id } : {}) },
    )
    return { kind: "answer", calls, interrupted: res.finish === "interrupted", atLimit: res.finish === "length", ...(res.finish === "length" ? { cutAt: this.lastMax } : {}) }
  }

  async appendResults(results: CallResult[]): Promise<void> {
    const c = this.active()
    const lim = c ? this.outputLimit(c) : CLOUD_OUTPUT_DEFAULT
    for (const r of results)
      this.messages.push({ role: "tool", content: clipOutput(r.content, lim), ...(r.callId ? { toolCallId: r.callId } : {}), ...(r.name ? { name: r.name } : {}), status: r.status, ...(r.parts ? { parts: r.parts } : {}) })
    this.h.turn.pendingResults = undefined
    this.settle()
  }
  async appendToolNotes(msgs: Msg[]): Promise<void> {
    this.messages.push(...msgs)
  }
  async dropLast(): Promise<void> {
    if (this.messages.length > 1) this.messages.pop()
  }
  async truncateTo(index: number): Promise<void> {
    if (index >= 1) this.messages.length = Math.min(index, this.messages.length)
  }
  async appendRestored(msgs: Msg[]): Promise<void> {
    this.messages.push(...msgs)
  }

  /** Resumen con la cadena aux del nivel (Router.runAux, spec §9); si ninguno de ella puede, con el modelo activo de la
   * tarea. Misma forma que la compactación local. Un resumen vacío o cortado por el límite de salida es un error (la
   * conversación queda como estaba). */
  async compact(pending?: string[], opts: { fromTranscript?: boolean; continueTask?: boolean } = {}): Promise<void> {
    if (this.messages.length <= 1 && !pending) return
    this.h.emit({ type: "status", status: "compacting" })
    const before = this.estimate()
    this.abort = new AbortController()
    if (this.h.turn.interrupted) throw new Interrupted()
    const ask: Msg = { role: "user", content: SUMMARY_REQUEST }
    const conv = { messages: [...this.messages, ask] }
    const act = this.active()
    // el modelo aux todavía no se sabe: la conversación medida con el modelo activo (sin herramientas)
    const need = this.est.estimate(act?.ref ?? "", [...this.body(), ask], this.systemFor(act), 0) + AUX_MAX_TOKENS
    const r = await this.o.router.runAux(
      (c, f) => ({ conv, model: c.model, tools: [], maxTokens: AUX_MAX_TOKENS, think: false, class: "aux", system: this.o.system(c), ...(f.flatten ? { flatten: true } : {}) }),
      need,
      this.abort.signal,
      { fallback: act },
    )
    if (r.kind === "local") throw new Error("no cloud model is available to summarize the conversation right now; /model local uses the local engine")
    if (r.kind === "compact") throw new Error("the conversation is too long for every available model; /clear starts over")
    if (r.kind === "none") throw new Error(r.why)
    const who = label(r.cand)
    const res = r.result
    if (res.finish === "interrupted") throw new Interrupted()
    const thought = (res.msg.reasoning ?? "").trim() !== ""
    if (res.finish === "length")
      throw new Error(
        res.msg.content.trim() === "" && thought
          ? `${who} spent its whole output limit of ${AUX_MAX_TOKENS} tokens reasoning and wrote no summary; the conversation was not compacted`
          : `${who}: the summary was cut off by the output limit of ${AUX_MAX_TOKENS} tokens; the conversation was not compacted`,
      )
    const summary = res.msg.content.trim()
    if (!summary) throw new Error(`${who} returned an empty summary${thought ? " (it only wrote reasoning)" : ""}; the conversation was not compacted`)
    const system = this.messages[0]!
    const env = this.h.env
    let next: Msg[]
    if (pending) next = [system, { role: "user", content: env + SUMMARY_HEADER + summary + PENDING_RESULTS_HEADER + pending.join(PENDING_RESULTS_SEPARATOR) + CONTINUE_TASK }]
    else if (opts.continueTask) next = [system, { role: "user", content: env + SUMMARY_HEADER + summary + CONTINUE_TASK }]
    else next = [system, { role: "user", content: env + SUMMARY_HEADER + summary }, { role: "assistant", content: SUMMARY_ACK, reasoning: "" }]
    // Task 38: las skills activas se vuelven a adjuntar al final (mensajes nuevos: nada se cambia en su lugar)
    if (this.o.afterCompact) {
      const ref = act?.ref ?? ""
      const w = act ? this.windowOf(act) : 0
      const room = w > 0 ? Math.floor(AFTER_COMPACT_SHARE * w) : Infinity
      next.push(...this.o.afterCompact({ measure: (text) => this.est.estimate(ref, [{ role: "user", content: text }], "", 0), room }))
    }
    this.h.conv.messages = next
    this.h.turn.compactReplaced = true
    this.h.safeEmit({ type: "compacted", before, after: this.estimate(), summary })
  }

  interrupt(): void {
    this.abort.abort()
  }
  /** El medidor de contexto: tokens estimados contra la ventana efectiva del modelo activo (0 sin ninguno). */
  settle(): void {
    const c = this.active()
    this.h.safeEmit({ type: "context", pos: this.estimate(), ctx: c ? this.windowOf(c) : 0 })
  }
  afterAnswer(): void {}
}
