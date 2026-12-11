// Cliente de chat/completions compatible con OpenAI, sin SDK (spec SP5 §5.3), parametrizado por un perfil. Todo pasa por
// egress (purpose "llm" para generar, "catalog" para /models y /key). Las herramientas solo se ejecutan cuando la
// respuesta terminó completa: este cliente nunca ejecuta nada, solo devuelve la respuesta.
//
// La llave solo viaja en el encabezado Authorization y solo al host del perfil (egress lo comprueba y no sigue
// redirecciones); ningún mensaje de error de este archivo incluye el cuerpo de la respuesta ni la llave.
//
// Log de depuración (opción `log`, spec §8.6): de cada error HTTP o SSE se guardan el status, el código, el mensaje y lo que
// OpenRouter agrega en `metadata` (`provider_name`, `raw`), recortados y redactados; nunca la llave ni el cuerpo de la petición.
import { cachedJson } from "../catalog/models-dev"
import { CALL_ID_RE, type AssistantMsg, type ToolCallRecord } from "../core/conversation"
import { EgressDenied, type Egress } from "../net/egress"
import { redactSecrets } from "../secrets"
import { toOpenAIMessages, toOpenAITools } from "./openai-translate"
import { errorBody, refusalNote } from "./profiles/common"
import type { ProviderProfile } from "./profiles/types"
import { sseData, StreamAssembler, toRunCalls } from "./sse"
import { ProviderError, type GenRequest, type GenResult, type ModelInfo, type ModelProvider, type PrivacyLevel, type StreamEvent } from "./types"

export const FIRST_EVENT_MS = 120_000
export const IDLE_MS = 90_000
/** Tope de la espera del primer evento cuando la pasarela manda keep-alive (el modelo sigue en cola o pensando, SP7). */
export const FIRST_EVENT_MAX_MS = 240_000
/** Un keep-alive de hace más que esto ya no cuenta: la conexión se quedó callada del todo. */
export const KEEPALIVE_RECENT_MS = 30_000
/** Tope de un GET de catálogo (/models, /key). */
export const CATALOG_MS = 15_000

/** Edad máxima de la lista /models en caché (spec §5.4). */
export const MODELS_CACHE_MS = 6 * 3_600_000
const MAX_MODELS = 5000

/** Una lista de modelos leída de la caché, validada: solo entradas con id y los campos con su tipo (lo demás se descarta). */
export function modelList(v: unknown): ModelInfo[] {
  if (!Array.isArray(v)) return []
  const out: ModelInfo[] = []
  for (const m of v.slice(0, MAX_MODELS)) {
    if (typeof m !== "object" || m === null || Array.isArray(m)) continue
    const x = m as Record<string, unknown>
    if (typeof x.id !== "string" || x.id.length === 0 || x.id.length > 300 || /[\x00-\x1f]/.test(x.id)) continue
    const pos = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n) && n > 0
    out.push({
      id: x.id,
      tools: x.tools === true,
      vision: x.vision === true,
      reasoning: x.reasoning === true,
      parallelCalls: x.parallelCalls !== false,
      ...(pos(x.context) ? { context: Math.floor(x.context) } : {}),
      maxOutput: pos(x.maxOutput) ? Math.floor(x.maxOutput) : 8192,
      ...(x.deprecated === true ? { deprecated: true } : {}),
      ...(x.reasoningMandatory === true ? { reasoningMandatory: true as const } : {}),
    })
  }
  return out
}

/** El cuerpo de una respuesta de error: JSON si se puede, si no el texto. */
const parseBody = (text: string): unknown => {
  try {
    return JSON.parse(text)
  } catch {
    return text
  }
}

/** ¿`raw` es, tal cual (sin reparar), un objeto JSON? */
const strictObject = (raw: string): boolean => {
  try {
    const v: unknown = JSON.parse(raw)
    return typeof v === "object" && v !== null && !Array.isArray(v)
  } catch {
    return false
  }
}

/**
 * El id de llamada que guarda la conversación: el del proveedor si cumple CALL_ID_RE; si no (espacios, "/", "+", más de
 * 128 caracteres…), uno determinista con la posición y un hash del original, para que sanitizeMsg no lo tire al
 * restaurar la sesión y la llamada no pierda su resultado.
 */
export function safeCallId(id: string, index: number): string {
  if (CALL_ID_RE.test(id)) return id
  let h = 0x811c9dc5
  for (let i = 0; i < id.length; i++) {
    h ^= id.charCodeAt(i)
    h = Math.imul(h, 0x01000193) >>> 0
  }
  return `call_${index}_${h.toString(16).padStart(8, "0")}`
}

/** Status de un error que llega como evento SSE: su `code` numérico (429, 400…); si no trae uno, 502. */
const sseErrorStatus = (body: unknown): number => {
  const c = errorBody(body).code
  const n = typeof c === "number" ? c : typeof c === "string" && /^\d{3}$/.test(c.trim()) ? Number(c) : Number.NaN
  return Number.isInteger(n) && n >= 400 && n <= 599 ? n : 502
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
      /** catalogMs: tope de /models y /key (CATALOG_MS si no se da). firstEventMaxMs y keepAliveRecentMs: hasta dónde y
       * con qué keep-alive se estira la espera del primer evento (FIRST_EVENT_MAX_MS y KEEPALIVE_RECENT_MS si no se dan). */
      timeouts?: { firstEventMs: number; idleMs: number; catalogMs?: number; firstEventMaxMs?: number; keepAliveRecentMs?: number }
      now?: () => number
      /** Capacidades del catálogo (Task 20) para modelos que /models no describe. */
      info?: (model: string) => Partial<ModelInfo> | undefined
      /** Log de depuración: una línea por error del proveedor (ver logError). */
      log?: (line: string) => void
      /** Caché de /models (cachedJson, 6 h); sin ella loadModels siempre va a la red. */
      modelsCachePath?: string
    },
  ) {
    this.id = o.profile.id
    this.base = new URL((o.baseUrl ?? o.profile.baseUrl).replace(/\/+$/, "") + "/")
  }

  /** Una línea del log de depuración con lo que dice un error (status, código, mensaje, provider_name y raw de
   * OpenRouter), recortada y redactada. Un log que falla no cambia el error. */
  private logError(where: string, status: number, body: unknown) {
    if (!this.o.log) return
    const clip = (v: unknown, n: number) => {
      const s = typeof v === "string" ? v : JSON.stringify(v) ?? String(v)
      return JSON.stringify(s.length > n ? s.slice(0, n) + "…" : s)
    }
    const e = errorBody(body)
    const meta = typeof e.metadata === "object" && e.metadata !== null && !Array.isArray(e.metadata) ? (e.metadata as Record<string, unknown>) : {}
    const parts = [`provider ${this.id} ${where}: HTTP ${status}`]
    if (e.code !== undefined) parts.push(`code=${clip(e.code, 40)}`)
    if (e.message) parts.push(`message=${clip(e.message, 300)}`)
    if (meta.provider_name !== undefined) parts.push(`provider_name=${clip(meta.provider_name, 80)}`)
    if (meta.raw !== undefined) parts.push(`raw=${clip(meta.raw, 500)}`)
    try {
      this.o.log(redactSecrets(parts.join(" "), [this.o.key]).text)
    } catch {
      // sin log
    }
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

  /** GET de catálogo (/models, /key) con tope de CATALOG_MS y la señal de quien llama: errores ya clasificados como ProviderError. */
  private async getJson(path: string, signal?: AbortSignal): Promise<unknown> {
    if (signal?.aborted) throw new ProviderError({ kind: "transient" }, `${this.id} ${path}: cancelled`)
    const ac = new AbortController()
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      ac.abort(new Error("timeout"))
    }, this.o.timeouts?.catalogMs ?? CATALOG_MS)
    const onAbort = () => ac.abort(new Error("cancelled"))
    signal?.addEventListener("abort", onAbort, { once: true })
    const fail = (what: string) => new ProviderError({ kind: "transient" }, `${this.id} ${path}: ${timedOut ? "no response within the time limit" : signal?.aborted ? "cancelled" : what}`)
    try {
      let r: Response
      try {
        r = await this.o.egress({ url: this.url(path), init: { method: "GET", headers: this.headers(), signal: ac.signal }, provider: this.egressProvider("") }, "catalog")
      } catch (e) {
        if (e instanceof EgressDenied) throw new ProviderError({ kind: "privacy", ...(e.consent ? { consent: true as const } : {}) }, e.message)
        throw fail("the connection failed")
      }
      if (!r.ok) {
        const body = parseBody(await r.text().catch(() => ""))
        if (ac.signal.aborted) throw fail("the connection failed")
        this.logError(path, r.status, body)
        throw new ProviderError(this.o.profile.parseError(r.status, r.headers, body, this.now()), `${this.id} ${path}: HTTP ${r.status}${refusalNote(r.status, body)}`, r.status)
      }
      try {
        return await r.json()
      } catch {
        throw fail("the response is not JSON")
      }
    } finally {
      clearTimeout(timer)
      signal?.removeEventListener("abort", onAbort)
    }
  }

  /** Vuelve a pedir /models (tras un 404 del modelo): siempre a la red; con caché, también la reescribe. */
  async refreshModels(signal?: AbortSignal): Promise<ModelInfo[]> {
    return this.fetchModels(0, signal)
  }
  /** La lista al arrancar: de la caché si tiene menos de 6 h (MODELS_CACHE_MS); si no (o sin caché), de la red. */
  async loadModels(signal?: AbortSignal): Promise<ModelInfo[]> {
    return this.fetchModels(MODELS_CACHE_MS, signal)
  }
  private async fetchModels(maxAgeMs: number, signal?: AbortSignal): Promise<ModelInfo[]> {
    const download = () => this.o.profile.catalog((p) => this.getJson(p, signal))
    const path = this.o.modelsCachePath
    // lo que viene de la caché no es de confianza (archivo del usuario): se valida campo por campo
    this.list = path ? modelList(await cachedJson<unknown>(path, maxAgeMs, this.now(), download)) : await download()
    return this.list
  }
  models(): ModelInfo[] {
    return this.list
  }
  async keyInfo(signal?: AbortSignal): Promise<{ rpdLimit?: number; rpdRemaining?: number }> {
    return this.o.profile.keyInfo ? this.o.profile.keyInfo((p) => this.getJson(p, signal)) : {}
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

  /** ¿El modelo ve imágenes? (la lista de /models y, si no está ahí, el catálogo). Sin saberlo, no: un modelo ciego que
   * recibe una imagen en línea falla la petición. */
  sees(model: string): boolean {
    return (this.list.find((m) => m.id === model)?.vision ?? this.o.info?.(model)?.vision) === true
  }

  private body(req: GenRequest): Record<string, unknown> {
    // los ids de la historia ya van traducidos; los de la respuesta nueva son del proveedor y se guardan tal cual.
    // Con un modelo que ve, las imágenes de los dos últimos pasos van en línea (Task 47); la sub-llamada de visión (clase
    // vision, Task 50) siempre: el ruteo ya solo eligió modelos que ven. Su razonamiento, al mínimo como el de aux
    const { messages } = toOpenAIMessages(req.conv.messages, req.system, {
      key: `${this.id}:${req.model}`,
      ...(req.flatten ? { flatten: true } : {}),
      ...(this.o.profile.idFormat ? { idFormat: this.o.profile.idFormat } : {}),
      ...(this.o.profile.fillerSignature ? { fillerSignature: this.o.profile.fillerSignature } : {}),
      vision: req.class === "vision" || this.sees(req.model),
    })
    const aux = req.class === "aux" || req.class === "vision"
    // lo que se sabe del modelo (/models y, si no está ahí, el catálogo): el perfil ajusta el esfuerzo (p. ej. un
    // razonamiento obligatorio nunca recibe uno que lo apague)
    const info = this.list.find((m) => m.id === req.model) ?? this.o.info?.(req.model)
    const b: Record<string, unknown> = {
      model: req.model,
      messages,
      stream: true,
      stream_options: { include_usage: true },
      max_tokens: req.maxTokens,
      ...((aux ? this.o.profile.reasoning.aux?.(req.model, info) : undefined) ?? this.o.profile.reasoning.params?.(aux ? false : req.think, req.model, info) ?? {}),
      ...(this.o.profile.requestExtras?.(req, this.o.level()) ?? {}),
    }
    if (req.tools.length) {
      b.tools = toOpenAITools(req.tools)
      b.tool_choice = "auto"
      const par = this.o.profile.parallelToolCalls?.(req.model)
      if (par !== undefined) b.parallel_tool_calls = par
    }
    for (const p of this.o.profile.dropParams) delete b[p]
    return b
  }

  async generate(req: GenRequest, onEvent: (e: StreamEvent) => void, signal: AbortSignal): Promise<GenResult> {
    const t0 = this.now()
    const origin = { provider: this.id, model: req.model }
    // Esc antes de empezar: nada sale (ni se abre el diálogo de consentimiento)
    if (signal.aborted) return { msg: { role: "assistant", content: "", reasoning: "", origin }, finish: "interrupted", ttftMs: 0, ms: 0 }
    const body = this.body(req)
    const ac = new AbortController()
    const onAbort = () => ac.abort(new Error("user"))
    signal.addEventListener("abort", onAbort, { once: true })
    const to = this.o.timeouts ?? { firstEventMs: FIRST_EVENT_MS, idleMs: IDLE_MS }
    const firstMax = this.o.timeouts?.firstEventMaxMs ?? FIRST_EVENT_MAX_MS
    const recent = this.o.timeouts?.keepAliveRecentMs ?? KEEPALIVE_RECENT_MS
    let timer: ReturnType<typeof setTimeout> | undefined
    let armed = false
    let timedOut = false
    // las cuentas del primer evento van con el reloj real (el de setTimeout), no con this.now()
    let firstAt = 0
    let lastComment = Number.NEGATIVE_INFINITY
    let waitingFirst = true
    const expire = () => {
      // sin nada de la respuesta todavía, un keep-alive reciente dice que la pasarela sigue esperando al modelo: la espera
      // se estira de a poco (si los keep-alive paran, vence) hasta el tope. El silencio a media respuesta no se estira (SP7)
      if (waitingFirst) {
        const t = Date.now()
        const left = firstAt + firstMax - t
        if (left > 0 && t - lastComment <= recent) {
          timer = setTimeout(expire, Math.min(recent, left))
          return
        }
      }
      timedOut = true
      ac.abort(new Error("timeout"))
    }
    const arm = (ms: number) => {
      armed = true
      clearTimeout(timer)
      timer = setTimeout(expire, ms)
    }
    const armFirst = () => {
      firstAt = Date.now()
      arm(to.firstEventMs)
    }
    const asm = new StreamAssembler({
      extrasFields: this.o.profile.reasoning.extrasFields,
      onError: (b) => {
        const status = sseErrorStatus(b)
        this.logError(`${req.model} (stream)`, status, b)
        return new ProviderError(this.o.profile.parseError(status, new Headers(), b, this.now()), `${this.id} ${req.model}: the model stopped with an error (${status})${refusalNote(status, b)}`, status, asm.visible)
      },
    })
    const sse = { done: false }
    let ttft = 0
    let interrupted = false
    let headers: Record<string, string> = {}
    try {
      let res: Response
      try {
        // el temporizador del primer evento arranca cuando egress manda la petición (ya con consentimiento): el
        // diálogo de consentimiento puede quedarse abierto lo que haga falta
        res = await this.o.egress(
          { url: this.url("chat/completions"), init: { method: "POST", headers: this.headers(), body: JSON.stringify(body), signal: ac.signal }, provider: this.egressProvider(req.model), onDispatch: armFirst },
          "llm",
        )
      } catch (e) {
        if (e instanceof EgressDenied) throw new ProviderError({ kind: "privacy", ...(e.consent ? { consent: true as const } : {}) }, e.message)
        throw e
      }
      // una salida sin onDispatch: el primer evento cuenta desde los encabezados
      if (!armed) armFirst()
      headers = Object.fromEntries([...res.headers.entries()].filter(([k]) => k.startsWith("x-ratelimit") || k === "retry-after"))
      if (!res.ok) {
        const parsed = parseBody(await res.text().catch(() => ""))
        this.logError(req.model, res.status, parsed)
        throw new ProviderError(this.o.profile.parseError(res.status, res.headers, parsed, this.now()), `${this.id} ${req.model}: HTTP ${res.status}${refusalNote(res.status, parsed)}`, res.status)
      }
      if (!res.body) throw new ProviderError({ kind: "transient" }, `${this.id} ${req.model}: empty response`)
      // los relojes solo se reinician con un chunk que trae algo de la respuesta: los comentarios de keep-alive
      // (": OPENROUTER PROCESSING") y los chunks vacíos no, o un modelo trabado espera hasta el 504 de la pasarela (SP7);
      // el keep-alive solo cuenta para estirar la espera del primer evento (expire)
      const onComment = () => {
        lastComment = Date.now()
      }
      for await (const data of sseData(res.body, { state: sse, onComment })) {
        let json: unknown
        try {
          json = JSON.parse(data)
        } catch {
          continue
        }
        const seen = asm.progress
        for (const e of asm.push(json)) {
          if (!ttft && (e.type === "content" || e.type === "reasoning" || e.type === "call-delta")) ttft = this.now() - t0
          onEvent(e)
        }
        if (asm.progress !== seen) {
          waitingFirst = false
          arm(to.idleMs)
        }
      }
    } catch (e) {
      if (signal.aborted && !timedOut) interrupted = true
      else if (e instanceof ProviderError) throw e
      // venció un reloj: el modelo no contesta (stalled: el ruteo no lo reintenta, pasa al siguiente)
      else if (timedOut) throw new ProviderError({ kind: "transient", stalled: true }, `${this.id} ${req.model}: no response within the time limit`, undefined, asm.visible)
      else throw new ProviderError({ kind: "transient" }, `${this.id} ${req.model}: the connection failed`, undefined, asm.visible)
    } finally {
      clearTimeout(timer)
      signal.removeEventListener("abort", onAbort)
    }
    const r = asm.result()
    // cerrado sin [DONE] y sin finish_reason: el servidor o un proxy cortó la respuesta (no es una respuesta completa)
    if (!interrupted && !sse.done && r.finish === null)
      throw new ProviderError({ kind: "transient" }, `${this.id} ${req.model}: the stream ended before the answer was complete`, undefined, asm.visible)
    // finish "length": una llamada cuyos argumentos no son ya un objeto JSON se cortó a medias; repararla escribiría un
    // archivo truncado, así que se devuelve como inválida (nunca se ejecuta)
    const truncated = r.finish === "length"
    const ids = r.calls.map((c, i) => (c.id !== undefined ? safeCallId(c.id, i) : undefined))
    const toolCalls: ToolCallRecord[] = (interrupted ? [] : toRunCalls(r.calls)).map((c, i): ToolCallRecord => {
      const id = ids[i]
      const idPart = id !== undefined ? { id } : {}
      return c.ok && (!truncated || strictObject(c.raw)) ? { ...idPart, name: c.name, arguments: c.arguments } : { ...idPart, name: "", arguments: "", invalidRaw: c.raw }
    })
    const callExtras: Record<string, Record<string, unknown>> = {}
    if (!interrupted)
      r.calls.forEach((c, i) => {
        const id = ids[i]
        if (c.extra && id !== undefined) callExtras[id] = c.extra
      })
    const hasExtras = Object.keys(r.messageExtras).length > 0 || Object.keys(callExtras).length > 0
    const msg: AssistantMsg = {
      role: "assistant",
      content: r.content,
      reasoning: r.reasoning,
      ...(toolCalls.length ? { toolCalls } : {}),
      origin,
      ...(hasExtras ? { extras: { key: `${this.id}:${req.model}`, data: { message: r.messageExtras, calls: callExtras } } } : {}),
      ...(r.usage ? { usage: r.usage } : {}),
    }
    const finish = interrupted ? "interrupted" : truncated ? "length" : toolCalls.length ? "tool_calls" : "stop"
    return { msg, finish, ...(r.usage ? { usage: r.usage } : {}), ttftMs: ttft, ms: this.now() - t0, headers }
  }
}
