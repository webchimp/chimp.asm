// La sesión de la nube (spec SP5 §5.1, §9): la conversación vive en `messages` (sin caché); cada paso manda todo por un
// ModelProvider. M2: el modelo lo fija /model (pick devuelve siempre el mismo); M3 cambia `pick` por el ruteo con fallback.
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
// - Un 400 de historial ajeno se reintenta una vez con el turno en curso aplanado a texto (spec §8.6).
import type { ParsedAssistant } from "../agent/parse"
import { CONTINUE_TASK, PENDING_RESULTS_HEADER, PENDING_RESULTS_SEPARATOR, SUMMARY_ACK, SUMMARY_HEADER, SUMMARY_REQUEST } from "../agent/prompt"
import type { AssistantMsg, Msg, ToolCallRecord } from "../core/conversation"
import { Interrupted } from "../core/errors"
import type { EndReason } from "../engine/protocol"
import { ProviderError, type AgentHost, type CallResult, type ErrorClass, type GenFinish, type GenRequest, type ModelProvider, type ProviderSession, type RunCall, type StepOutcome } from "./types"

export interface CloudTarget {
  provider: ModelProvider
  model: string
}
export interface CloudOptions {
  pick: () => Promise<CloudTarget>
  system: (t: CloudTarget) => string
  maxTokens: number
  outputLimit: (t: CloudTarget) => { chars: number; lines: number }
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

/** Qué hacer ante cada clase de error con el modelo fijado (M2: sin fallback; el turno termina con el aviso). */
function errorHint(c: ErrorClass, provider: string): string {
  switch (c.kind) {
    case "auth":
      return `the key was rejected; set it again with chimp --set-key ${provider}`
    case "payment":
      return "the account has no credit for this model"
    case "catalog":
      return "the provider does not know this model; check the name (/model shows the configured providers)"
    case "daily":
      return c.resetAt ? `daily quota used up until ${new Date(c.resetAt).toISOString().slice(0, 16).replace("T", " ")} UTC` : "daily quota used up"
    case "minute":
      return c.retryAfterMs !== undefined ? `rate limited; try again in ${Math.ceil(c.retryAfterMs / 1000)} s` : "rate limited; try again in a moment"
    case "size":
      return "the conversation is too long for this model; /compact or /clear"
    case "privacy":
      return "not allowed by the privacy settings"
    case "history":
      return "the provider rejected the conversation history"
    case "tool-call":
      return "the model wrote a malformed tool call"
    default:
      return "the request failed; try again"
  }
}

export class CloudSession implements ProviderSession {
  readonly id = "cloud"
  lastTarget: CloudTarget | undefined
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
  /** Tokens estimados de la conversación (Task 30 lo cambia por la estimación anclada). */
  estimate(): number {
    let chars = 0
    for (const m of this.messages) {
      chars += m.content.length
      if (m.role === "assistant") for (const c of m.toolCalls ?? []) chars += c.name.length + (c.invalidRaw ?? (typeof c.arguments === "string" ? c.arguments : JSON.stringify(c.arguments))).length
    }
    return Math.ceil(chars / 3.2)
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

  /** Un pedido al modelo con eventos de la UI (si `show`); null si el Esc llegó antes de que hubiera algo. */
  private async ask(req: GenRequest, t: CloudTarget, show: boolean): Promise<{ msg: AssistantMsg; finish: GenFinish } | null> {
    this.abort = new AbortController()
    if (this.h.turn.interrupted) throw new Interrupted()
    const id = this.h.id("a")
    const origin = { provider: t.provider.id, model: t.model }
    let reasoning = ""
    let content = ""
    let callOpen = false
    let tokens = 0
    const t0 = performance.now()
    if (show) {
      this.h.emit({ type: "status", status: "generating" })
      this.h.emit({ type: "assistant-start", id, think: req.think, origin })
    }
    let r
    try {
      r = await t.provider.generate(
        req,
        (e) => {
          if (!show) return
          if (e.type === "reasoning") reasoning += e.text
          else if (e.type === "content") content += e.text
          else if (e.type === "call-delta") callOpen = true
          else return
          tokens++
          const secs = (performance.now() - t0) / 1000
          this.h.emit({ type: "assistant-delta", id, raw: "", tokens, tokPerSec: secs > 0 ? tokens / secs : 0, reasoning, content, callOpen })
        },
        this.abort.signal,
      )
    } catch (e) {
      if (show) this.h.safeEmit({ type: "assistant-discard", id })
      throw e
    }
    if (r.finish === "interrupted" && r.msg.content === "" && !r.msg.reasoning && !r.msg.toolCalls?.length) {
      if (show) this.h.safeEmit({ type: "assistant-discard", id })
      return null
    }
    const msg = this.withCallIds(r.msg)
    if (show) {
      const parsed: ParsedAssistant = {
        reasoning: msg.reasoning ?? "",
        thinkingOpen: false,
        content: msg.content,
        calls: (msg.toolCalls ?? []).map((c) => (c.invalidRaw !== undefined ? { ok: false as const, raw: c.invalidRaw, error: this.invalidError(r.finish) } : { ok: true as const, name: c.name, arguments: c.arguments as Record<string, unknown>, raw: "" })),
        callOpen: false,
      }
      const reason: EndReason = r.finish === "interrupted" ? "int" : r.finish === "length" ? "limit" : "eos"
      this.h.emit({ type: "assistant-end", id, parsed, reason, tokens: r.usage?.completion ?? tokens, ms: r.ms, origin })
    }
    return { msg, finish: r.finish }
  }

  /** `ask` con el reintento de §8.6: un 400 de historial ajeno se repite una vez con el turno en curso aplanado. */
  private async askFlattening(req: GenRequest, t: CloudTarget, show: boolean): Promise<{ msg: AssistantMsg; finish: GenFinish } | null> {
    try {
      return await this.ask(req, t, show)
    } catch (e) {
      if (!(e instanceof ProviderError) || e.cls.kind !== "history" || e.visible || req.flatten) throw e
      return await this.ask({ ...req, flatten: true }, t, show)
    }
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

  private errorText(e: ProviderError, t: CloudTarget): string {
    const where = e.message.startsWith(`${t.provider.id} `) ? e.message : `${t.provider.id} · ${t.model}: ${e.message}`
    return `${where} (${errorHint(e.cls, t.provider.id)}).`
  }

  async generateStep(): Promise<StepOutcome> {
    const t = await this.o.pick()
    this.lastTarget = t
    const req: GenRequest = { conv: this.h.conv, model: t.model, tools: this.h.tools.specs("full"), maxTokens: this.o.maxTokens, think: this.h.think, class: "heavy", system: this.o.system(t) }
    let got: { msg: AssistantMsg; finish: GenFinish } | null
    try {
      got = await this.askFlattening(req, t, true)
    } catch (e) {
      if (e instanceof ProviderError) {
        this.notice("error", this.errorText(e, t))
        return { kind: "error" }
      }
      throw e
    }
    if (got === null) return { kind: "answer", calls: [], interrupted: true, atLimit: false }
    this.messages.push(got.msg)
    this.settle()
    const error = this.invalidError(got.finish)
    const calls: RunCall[] = (got.msg.toolCalls ?? []).map((c): RunCall =>
      c.invalidRaw !== undefined
        ? { ok: false, raw: c.invalidRaw, error, ...(c.id ? { callId: c.id } : {}) }
        : { ok: true, name: c.name, arguments: c.arguments as Record<string, unknown>, raw: "", ...(c.id ? { callId: c.id } : {}) },
    )
    return { kind: "answer", calls, interrupted: got.finish === "interrupted", atLimit: got.finish === "length" }
  }

  async appendResults(results: CallResult[]): Promise<void> {
    const lim = this.lastTarget ? this.o.outputLimit(this.lastTarget) : CLOUD_OUTPUT_DEFAULT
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

  /** Resumen con el mismo modelo (M2; desde M3, la cadena aux del nivel). Misma forma que la compactación local. */
  async compact(pending?: string[], opts: { fromTranscript?: boolean; continueTask?: boolean } = {}): Promise<void> {
    if (this.messages.length <= 1 && !pending) return
    this.h.emit({ type: "status", status: "compacting" })
    const before = this.estimate()
    const t = this.lastTarget ?? (await this.o.pick())
    this.lastTarget = t
    const conv = { messages: [...this.messages, { role: "user" as const, content: SUMMARY_REQUEST }] }
    const got = await this.askFlattening({ conv, model: t.model, tools: [], maxTokens: AUX_MAX_TOKENS, think: false, class: "aux", system: this.o.system(t) }, t, false)
    if (got === null || got.finish === "interrupted") throw new Interrupted()
    if (got.finish === "length") throw new Error("the summary was cut off by the output limit; the conversation was not compacted")
    const summary = got.msg.content.trim()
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
    const t = this.lastTarget
    this.h.safeEmit({ type: "context", pos: this.estimate(), ctx: t ? t.provider.window(t.model).context : 0 })
  }
  afterAnswer(): void {}
}
