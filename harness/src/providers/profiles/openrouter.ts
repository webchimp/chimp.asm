// OpenRouter (spec SP5 §5.4): comentarios ": OPENROUTER PROCESSING", error como evento SSE con finish_reason "error",
// usage antes de [DONE], reasoning_details de regreso intacto, GET /key para los RPD, data_collection: "deny" en no-train,
// "openrouter/free" excluido (no determinista). Solo modelos ":free".
import type { ModelInfo, PrivacyLevel } from "../types"
import { genericParseError } from "./common"
import type { ProviderProfile } from "./types"

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v)

export const openrouterProfile: ProviderProfile = {
  id: "openrouter",
  baseUrl: "https://openrouter.ai/api/v1",
  headers: { "HTTP-Referer": "https://github.com/webchimp/chimp.asm", "X-Title": "chimp" },
  dataPolicy: (_model: string, level: PrivacyLevel) => (level === "no-train" ? "no-train" : "trains"),
  dropParams: [],
  reasoning: { params: (on) => ({ reasoning: { effort: on ? "medium" : "low" } }), extrasFields: ["reasoning_details"] },
  limits: { rpm: 20, rpd: 50 },
  parseError: genericParseError,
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
      out.push({
        id: m.id,
        tools: params.includes("tools"),
        vision: inputs.includes("image"),
        reasoning: params.includes("reasoning"),
        parallelCalls: true,
        context: typeof m.context_length === "number" ? m.context_length : 0,
        maxOutput: typeof top.max_completion_tokens === "number" ? top.max_completion_tokens : 8192,
      })
    }
    return out
  },
  async keyInfo(get) {
    const v = await get("/key")
    const d = isObj(v) && isObj(v.data) ? v.data : {}
    const f = isObj(d.free_model_daily_requests) ? d.free_model_daily_requests : {}
    return { ...(typeof f.limit === "number" ? { rpdLimit: f.limit } : {}), ...(typeof f.remaining === "number" ? { rpdRemaining: f.remaining } : {}) }
  },
}
