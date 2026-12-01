// Cliente de chat/completions compatible con OpenAI, sin SDK (spec SP5 §5.3), parametrizado por un perfil. Todo pasa por
// egress (purpose "llm" para generar, "catalog" para /models y /key). Las herramientas solo se ejecutan cuando la
// respuesta terminó completa: este cliente nunca ejecuta nada, solo devuelve la respuesta.
//
// La llave solo viaja en el encabezado Authorization y solo al host del perfil (egress lo comprueba y no sigue
// redirecciones); ningún mensaje de error de este archivo incluye el cuerpo de la respuesta ni la llave.
import type { AssistantMsg, ToolCallRecord } from "../core/conversation"
import { EgressDenied, type Egress } from "../net/egress"
import { toOpenAIMessages, toOpenAITools } from "./openai-translate"
import type { ProviderProfile } from "./profiles/types"
import { sseData, StreamAssembler, toRunCalls } from "./sse"
import { ProviderError, type GenRequest, type GenResult, type ModelInfo, type ModelProvider, type PrivacyLevel, type StreamEvent } from "./types"

export const FIRST_EVENT_MS = 120_000
export const IDLE_MS = 90_000

/** El cuerpo de una respuesta de error: JSON si se puede, si no el texto. */
const parseBody = (text: string): unknown => {
  try {
    return JSON.parse(text)
  } catch {
    return text
  }
}

export class OpenAICompatProvider implements ModelProvider {
  readonly id: string
  private base: URL
  private list: ModelInfo[] = []

  constructor(
    private o: {
      profile: ProviderProfile
      key: string
      egress: Egress
      level: () => PrivacyLevel
      baseUrl?: string
      timeouts?: { firstEventMs: number; idleMs: number }
      now?: () => number
      /** Capacidades del catálogo (Task 20) para modelos que /models no describe. */
      info?: (model: string) => Partial<ModelInfo> | undefined
    },
  ) {
    this.id = o.profile.id
    this.base = new URL((o.baseUrl ?? o.profile.baseUrl).replace(/\/+$/, "") + "/")
  }

  private now() {
    return (this.o.now ?? Date.now)()
  }
  private url(path: string) {
    return new URL(path.replace(/^\/+/, ""), this.base).toString()
  }
  private egressProvider(model: string) {
    return { id: this.id, host: this.base.host, dataPolicy: this.dataPolicy(model) }
  }
  private headers(): Record<string, string> {
    return { ...this.o.profile.headers, Authorization: `Bearer ${this.o.key}`, "Content-Type": "application/json" }
  }

  /** GET de catálogo (/models, /key): errores ya clasificados como ProviderError. */
  private async getJson(path: string): Promise<unknown> {
    let r: Response
    try {
      r = await this.o.egress({ url: this.url(path), init: { method: "GET", headers: this.headers() }, provider: this.egressProvider("") }, "catalog")
    } catch (e) {
      if (e instanceof EgressDenied) throw new ProviderError({ kind: "privacy" }, e.message)
      throw new ProviderError({ kind: "transient" }, `${this.id} ${path}: the connection failed`)
    }
    if (!r.ok) throw new ProviderError(this.o.profile.parseError(r.status, r.headers, parseBody(await r.text().catch(() => "")), this.now()), `${this.id} ${path}: HTTP ${r.status}`, r.status)
    try {
      return await r.json()
    } catch {
      throw new ProviderError({ kind: "transient" }, `${this.id} ${path}: the response is not JSON`)
    }
  }

  async refreshModels(): Promise<ModelInfo[]> {
    this.list = await this.o.profile.catalog((p) => this.getJson(p))
    return this.list
  }
  models(): ModelInfo[] {
    return this.list
  }
  async keyInfo(): Promise<{ rpdLimit?: number; rpdRemaining?: number }> {
    return this.o.profile.keyInfo ? this.o.profile.keyInfo((p) => this.getJson(p)) : {}
  }
  dataPolicy(model: string) {
    return this.o.profile.dataPolicy(model, this.o.level())
  }
  async prepare(): Promise<void> {}
  async measure(texts: string[]): Promise<number[]> {
    return texts.map((t) => Math.ceil(t.length / 3.0))
  }
  window(model: string) {
    const m = this.list.find((x) => x.id === model) ?? this.o.info?.(model)
    return { context: m?.context ?? 32768, maxOutput: m?.maxOutput ?? 8192, ...(this.o.profile.limits.tpmPerRequest ? { perRequest: this.o.profile.limits.tpmPerRequest } : {}) }
  }

  private body(req: GenRequest): { body: Record<string, unknown>; ids: Map<string, string> } {
    const { messages, ids } = toOpenAIMessages(req.conv.messages, req.system, { key: `${this.id}:${req.model}`, ...(this.o.profile.idFormat ? { idFormat: this.o.profile.idFormat } : {}) })
    const b: Record<string, unknown> = {
      model: req.model,
      messages,
      stream: true,
      stream_options: { include_usage: true },
      max_tokens: req.maxTokens,
      ...(this.o.profile.reasoning.params?.(req.think, req.model) ?? {}),
      ...(this.o.profile.requestExtras?.(req, this.o.level()) ?? {}),
    }
    if (req.tools.length) {
      b.tools = toOpenAITools(req.tools)
      b.tool_choice = "auto"
      const par = this.o.profile.parallelToolCalls?.(req.model)
      if (par !== undefined) b.parallel_tool_calls = par
    }
    for (const p of this.o.profile.dropParams) delete b[p]
    return { body: b, ids }
  }

  async generate(req: GenRequest, onEvent: (e: StreamEvent) => void, signal: AbortSignal): Promise<GenResult> {
    const t0 = this.now()
    const { body, ids } = this.body(req)
    const ac = new AbortController()
    const onAbort = () => ac.abort(new Error("user"))
    signal.addEventListener("abort", onAbort, { once: true })
    if (signal.aborted) onAbort()
    const to = this.o.timeouts ?? { firstEventMs: FIRST_EVENT_MS, idleMs: IDLE_MS }
    let timer: ReturnType<typeof setTimeout> | undefined
    let timedOut = false
    const arm = (ms: number) => {
      clearTimeout(timer)
      timer = setTimeout(() => {
        timedOut = true
        ac.abort(new Error("timeout"))
      }, ms)
    }
    arm(to.firstEventMs)
    const asm = new StreamAssembler({
      extrasFields: this.o.profile.reasoning.extrasFields,
      onError: (b) => new ProviderError(this.o.profile.parseError(502, new Headers(), b, this.now()), `${this.id} ${req.model}: the model stopped with an error`, 502, asm.visible),
    })
    let ttft = 0
    let interrupted = false
    let headers: Record<string, string> = {}
    try {
      let res: Response
      try {
        res = await this.o.egress({ url: this.url("chat/completions"), init: { method: "POST", headers: this.headers(), body: JSON.stringify(body), signal: ac.signal }, provider: this.egressProvider(req.model) }, "llm")
      } catch (e) {
        if (e instanceof EgressDenied) throw new ProviderError({ kind: "privacy" }, e.message)
        throw e
      }
      headers = Object.fromEntries([...res.headers.entries()].filter(([k]) => k.startsWith("x-ratelimit") || k === "retry-after"))
      if (!res.ok) {
        const text = await res.text().catch(() => "")
        throw new ProviderError(this.o.profile.parseError(res.status, res.headers, parseBody(text), this.now()), `${this.id} ${req.model}: HTTP ${res.status}`, res.status)
      }
      if (!res.body) throw new ProviderError({ kind: "transient" }, `${this.id} ${req.model}: empty response`)
      for await (const data of sseData(res.body, () => arm(to.idleMs))) {
        let json: unknown
        try {
          json = JSON.parse(data)
        } catch {
          continue
        }
        for (const e of asm.push(json)) {
          if (!ttft && (e.type === "content" || e.type === "reasoning" || e.type === "call-delta")) ttft = this.now() - t0
          onEvent(e)
        }
      }
    } catch (e) {
      if (signal.aborted && !timedOut) interrupted = true
      else if (e instanceof ProviderError) throw e
      else throw new ProviderError({ kind: "transient" }, timedOut ? `${this.id} ${req.model}: no response within the time limit` : `${this.id} ${req.model}: the connection failed`, undefined, asm.visible)
    } finally {
      clearTimeout(timer)
      signal.removeEventListener("abort", onAbort)
    }
    const r = asm.result()
    // ids enviados → ids de la conversación (una respuesta nueva trae los del proveedor, que no están en el mapa)
    const back = new Map([...ids].map(([a, b]) => [b, a]))
    const toolCalls: ToolCallRecord[] = (interrupted ? [] : toRunCalls(r.calls)).map((c): ToolCallRecord => {
      const id = c.callId !== undefined ? (back.get(c.callId) ?? c.callId) : undefined
      return c.ok ? { ...(id !== undefined ? { id } : {}), name: c.name, arguments: c.arguments } : { ...(id !== undefined ? { id } : {}), name: "", arguments: "", invalidRaw: c.raw }
    })
    const callExtras = interrupted ? {} : Object.fromEntries(r.calls.filter((c) => c.extra && c.id).map((c) => [c.id!, c.extra!]))
    const hasExtras = Object.keys(r.messageExtras).length > 0 || Object.keys(callExtras).length > 0
    const msg: AssistantMsg = {
      role: "assistant",
      content: r.content,
      reasoning: r.reasoning,
      ...(toolCalls.length ? { toolCalls } : {}),
      origin: { provider: this.id, model: req.model },
      ...(hasExtras ? { extras: { key: `${this.id}:${req.model}`, data: { message: r.messageExtras, calls: callExtras } } } : {}),
      ...(r.usage ? { usage: r.usage } : {}),
    }
    const finish = interrupted ? "interrupted" : toolCalls.length ? "tool_calls" : r.finish === "length" ? "length" : "stop"
    return { msg, finish, ...(r.usage ? { usage: r.usage } : {}), ttftMs: ttft, ms: this.now() - t0, headers }
  }
}
