// OpenRouter (spec SP5 §5.4): comentarios ": OPENROUTER PROCESSING", error como evento SSE con finish_reason "error",
// usage antes de [DONE], reasoning_details de regreso intacto, GET /key para los RPD, data_collection: "deny" en no-train,
// "openrouter/free" excluido (no determinista). Solo modelos ":free".
import { nextUtcMidnight } from "../../router/resets"
import type { ErrorClass, ModelInfo, PrivacyLevel } from "../types"
import { errorBody, genericParseError, retryAfterMs } from "./common"
import type { ProviderProfile } from "./types"

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v)

/** RPD de los modelos :free: 50 sin créditos comprados (is_free_tier), 1000 con 10+ créditos. */
const FREE_TIER_RPD = 50
const PAID_TIER_RPD = 1000

/** La cuota diaria de OpenRouter se reinicia a la medianoche UTC (la misma función que usa el estado del ruteo). */
export { nextUtcMidnight }

/**
 * Clasificación genérica más lo propio de OpenRouter: un 429 puede traer los encabezados de límite solo dentro del cuerpo
 * (`error.metadata.headers`, X-RateLimit-Reset en ms epoch); se usan si la respuesta HTTP no los trae. Un 429 diario sin
 * momento de reinicio queda hasta la siguiente medianoche UTC.
 */
export function openrouterParseError(status: number, headers: Headers, body: unknown, now: number): ErrorClass {
  let h = headers
  const meta = errorBody(body).metadata
  if (retryAfterMs(headers, now) === undefined && isObj(meta) && isObj(meta.headers)) {
    h = new Headers(headers)
    for (const [k, v] of Object.entries(meta.headers)) if (typeof v === "string" || typeof v === "number") h.set(k, String(v))
  }
  const c = genericParseError(status, h, body, now)
  if (c.kind === "daily" && c.resetAt === undefined) return { kind: "daily", resetAt: nextUtcMidnight(now) }
  return c
}

export const openrouterProfile: ProviderProfile = {
  id: "openrouter",
  baseUrl: "https://openrouter.ai/api/v1",
  headers: { "HTTP-Referer": "https://github.com/webchimp/chimp.asm", "X-Title": "chimp" },
  dataPolicy: (_model: string, level: PrivacyLevel) => (level === "no-train" ? "no-train" : "trains"),
  dropParams: [],
  // aux: "minimal" (lo más bajo que acepta OpenRouter con esfuerzo; un modelo sin ese nivel lo mapea al suyo). Un modelo
  // con razonamiento obligatorio (reasoning.mandatory de /models: Muse Ember, Flint) recibe "low": "none" da 400 y
  // "minimal" no lo aceptan todos; nunca se omite el parámetro (su esfuerzo por omisión puede ser "max")
  reasoning: {
    params: (on) => ({ reasoning: { effort: on ? "medium" : "low" } }),
    aux: (_model, info) => ({ reasoning: { effort: info?.reasoningMandatory ? "low" : "minimal" } }),
    extrasFields: ["reasoning_details"],
  },
  limits: { rpm: 20, rpd: FREE_TIER_RPD },
  parseError: openrouterParseError,
  dailyResetAt: nextUtcMidnight,
  requestExtras: (_req, level) => (level === "no-train" ? { provider: { data_collection: "deny" } } : {}),
  async catalog(get) {
    const v = await get("/models")
    const data = isObj(v) && Array.isArray(v.data) ? v.data : []
    const out: ModelInfo[] = []
    for (const m of data) {
      if (!isObj(m) || typeof m.id !== "string" || !m.id.endsWith(":free") || m.id === "openrouter/free") continue
      const params = Array.isArray(m.supported_parameters) ? m.supported_parameters : []
      const arch = isObj(m.architecture) ? m.architecture : {}
      const inputs = Array.isArray(arch.input_modalities) ? arch.input_modalities : []
      const top = isObj(m.top_provider) ? m.top_provider : {}
      const mandatory = isObj(m.reasoning) && m.reasoning.mandatory === true
      out.push({
        id: m.id,
        tools: params.includes("tools"),
        vision: inputs.includes("image"),
        reasoning: mandatory || params.includes("reasoning"),
        parallelCalls: true,
        // sin context_length se deja sin ventana: window() usa su valor por omisión (un 0 la volvería inservible)
        ...(typeof m.context_length === "number" && m.context_length > 0 ? { context: m.context_length } : {}),
        maxOutput: typeof top.max_completion_tokens === "number" ? top.max_completion_tokens : 8192,
        ...(mandatory ? { reasoningMandatory: true as const } : {}),
      })
    }
    return out
  },
  /**
   * RPD de la llave: free_model_daily_requests si viene; si no, un rate_limit diario ({requests, interval: "1d"}); si
   * no, el plan según is_free_tier (50 o 1000). limit_remaining no se usa: son créditos en dólares, no peticiones.
   */
  async keyInfo(get) {
    const v = await get("/key")
    const d = isObj(v) && isObj(v.data) ? v.data : {}
    const f = isObj(d.free_model_daily_requests) ? d.free_model_daily_requests : undefined
    if (f && (typeof f.limit === "number" || typeof f.remaining === "number"))
      return { ...(typeof f.limit === "number" ? { rpdLimit: f.limit } : {}), ...(typeof f.remaining === "number" ? { rpdRemaining: f.remaining } : {}) }
    const rl = isObj(d.rate_limit) ? d.rate_limit : {}
    if (typeof rl.requests === "number" && rl.requests > 0 && typeof rl.interval === "string" && /^(1d|24h|day|daily)$/i.test(rl.interval.trim())) return { rpdLimit: rl.requests }
    if (typeof d.is_free_tier === "boolean") return { rpdLimit: d.is_free_tier ? FREE_TIER_RPD : PAID_TIER_RPD }
    return {}
  },
}
