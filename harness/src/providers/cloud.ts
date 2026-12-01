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
import type { ParsedAssistant } from "../agent/parse"
import { CONTINUE_TASK, PENDING_RESULTS_HEADER, PENDING_RESULTS_SEPARATOR, SUMMARY_ACK, SUMMARY_HEADER, SUMMARY_REQUEST } from "../agent/prompt"
import type { AssistantMsg, Msg, ToolCallRecord } from "../core/conversation"
import { Interrupted, isInterrupt } from "../core/errors"
import type { EndReason } from "../engine/protocol"
import type { Router, RouteResult } from "../router/router"
import type { Candidate } from "../router/select"
import type { AgentHost, CallResult, GenFinish, GenRequest, ProviderSession, RunCall, StepOutcome, StreamEvent } from "./types"

export interface CloudOptions {
  router: Router
  system: (c: Candidate) => string
  maxTokens: number
  outputLimit: (c: Candidate) => { chars: number; lines: number }
  /** Tokens que necesita la siguiente petición (estimación + max_tokens); por omisión estimate() + maxTokens (Task 30 la ancla). */
  need?: () => number
}
export const CLOUD_OUTPUT_DEFAULT = { chars: 40000, lines: 2000 }
/** Tokens máximos de un pedido auxiliar (el resumen de /compact). */
export const AUX_MAX_TOKENS = 1024

/** Recorta un resultado a `chars` caracteres y `lines` líneas (el medio se quita: inicio y final son lo útil). */
export function clipOutput(s: string, lim: { chars: number; lines: number }): string {
  let out = s
  const ls = out.split("\n")
  if (ls.length > lim.lines) out = [...ls.slice(0, Math.floor(lim.lines / 2)), `… [${ls.length - lim.lines} lines cut]`, ...ls.slice(ls.length - Math.ceil(lim.lines / 2))].join("\n")
  if (out.length > lim.chars) out = out.slice(0, Math.floor(lim.chars / 2)) + `\n… [${out.length - lim.chars} characters cut]\n` + out.slice(out.length - Math.ceil(lim.chars / 2))
  return out
}

/** Tokens estimados de unos mensajes (Task 30 lo cambia por la estimación anclada). */
function estimateOf(messages: Msg[]): number {
  let chars = 0
  for (const m of messages) {
    chars += m.content.length
    if (m.role === "assistant") for (const c of m.toolCalls ?? []) chars += c.name.length + (c.invalidRaw ?? (typeof c.arguments === "string" ? c.arguments : JSON.stringify(c.arguments))).length
  }
  return Math.ceil(chars / 3.2)
}

export class CloudSession implements ProviderSession {
  readonly id = "cloud"
  private abort = new AbortController()
  private callSeq = 0

  constructor(
    private h: AgentHost,
    private o: CloudOptions,
  ) {}

  private get messages(): Msg[] {
    return this.h.conv.messages
  }
  private notice(level: "info" | "warn" | "error", text: string) {
    this.h.emit({ type: "notice", level, text })
  }
  /** El modelo que contestó el último paso de esta tarea (o el fijado con /model); undefined si no hay ninguno de la nube. */
  get lastCandidate(): Candidate | undefined {
    const c = this.o.router.sticky ?? this.o.router.pinned()
    return c && !c.local ? c : undefined
  }
  /** Tokens estimados de la conversación (Task 30 lo cambia por la estimación anclada). */
  estimate(): number {
    return estimateOf(this.messages)
  }
  private need(): number {
    return this.o.need ? this.o.need() : this.estimate() + this.o.maxTokens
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
    return finish === "length"
      ? `the answer reached the output limit of ${this.o.maxTokens} tokens and this call was cut off before its arguments were complete; write less in one call (for example, a long file in several edits)`
      : "the arguments are not valid JSON"
  }

  generateStep(): Promise<StepOutcome> {
    return this.step(false)
  }

  /** Un paso: el ruteo elige el modelo (y cae a otro si falla); `compacted`: ya se compactó en este paso por tamaño. */
  private async step(compacted: boolean): Promise<StepOutcome> {
    this.abort = new AbortController()
    if (this.h.turn.interrupted) throw new Interrupted()
    let id = this.h.id("a")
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
      return {
        conv: this.h.conv,
        model: c.model,
        tools: this.h.tools.specs("full"),
        maxTokens: this.o.maxTokens,
        think: this.h.think,
        class: this.o.router.cls,
        system: this.o.system(c),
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
      this.notice("error", r.why)
      return { kind: "error" }
    }
    const res = r.result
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
    return { kind: "answer", calls, interrupted: res.finish === "interrupted", atLimit: res.finish === "length" }
  }

  async appendResults(results: CallResult[]): Promise<void> {
    const c = this.lastCandidate
    const lim = c ? this.o.outputLimit(c) : CLOUD_OUTPUT_DEFAULT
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

  /** Resumen con el modelo que elige el ruteo (el fijado, o el de la tarea con su fallback; desde la Task 30, la cadena
   * aux del nivel). Misma forma que la compactación local. */
  async compact(pending?: string[], opts: { fromTranscript?: boolean; continueTask?: boolean } = {}): Promise<void> {
    if (this.messages.length <= 1 && !pending) return
    this.h.emit({ type: "status", status: "compacting" })
    const before = this.estimate()
    this.abort = new AbortController()
    if (this.h.turn.interrupted) throw new Interrupted()
    const conv = { messages: [...this.messages, { role: "user" as const, content: SUMMARY_REQUEST }] }
    const r = await this.o.router.run(
      (c, f) => ({ conv, model: c.model, tools: [], maxTokens: AUX_MAX_TOKENS, think: false, class: "aux", system: this.o.system(c), ...(f.flatten ? { flatten: true } : {}) }),
      estimateOf(conv.messages) + AUX_MAX_TOKENS,
      () => {},
      this.abort.signal,
    )
    if (r.kind === "local") throw new Error("no cloud model is available to summarize the conversation right now; /model local uses the local engine")
    if (r.kind === "compact") throw new Error("the conversation is too long for every available model; /clear starts over")
    if (r.kind === "none") throw new Error(r.why)
    if (r.result.finish === "interrupted") throw new Interrupted()
    if (r.result.finish === "length") throw new Error("the summary was cut off by the output limit; the conversation was not compacted")
    const summary = r.result.msg.content.trim()
    if (!summary) throw new Error("the model returned an empty summary")
    const system = this.messages[0]!
    const env = this.h.env
    let next: Msg[]
    if (pending) next = [system, { role: "user", content: env + SUMMARY_HEADER + summary + PENDING_RESULTS_HEADER + pending.join(PENDING_RESULTS_SEPARATOR) + CONTINUE_TASK }]
    else if (opts.continueTask) next = [system, { role: "user", content: env + SUMMARY_HEADER + summary + CONTINUE_TASK }]
    else next = [system, { role: "user", content: env + SUMMARY_HEADER + summary }, { role: "assistant", content: SUMMARY_ACK, reasoning: "" }]
    this.h.conv.messages = next
    this.h.turn.compactReplaced = true
    this.h.safeEmit({ type: "compacted", before, after: this.estimate(), summary })
  }

  interrupt(): void {
    this.abort.abort()
  }
  settle(): void {
    const c = this.lastCandidate
    const p = c ? this.o.router.provider(c.provider) : null
    this.h.safeEmit({ type: "context", pos: this.estimate(), ctx: c && p ? p.window(c.model).context : 0 })
  }
  afterAnswer(): void {}
}
