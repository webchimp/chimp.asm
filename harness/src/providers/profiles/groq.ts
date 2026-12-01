// Groq (spec SP5 §5.4): 413 por TPM si prompt + max_tokens > 8K (no se reintenta), reasoning_format parsed/hidden con
// herramientas, 400 tool_use_failed → un reintento y luego otro modelo, encabezados x-ratelimit-*; gpt-oss sin llamadas
// paralelas. No entrena (no-train). La cuota diaria se reinicia según x-ratelimit-reset-requests: sin dailyResetAt.
import type { ModelInfo } from "../types"
import { genericParseError } from "./common"
import type { ProviderProfile } from "./types"

export const GROQ_KNOWN: Record<string, Partial<ModelInfo>> = {
  "qwen/qwen3.8-27b": { tools: true, reasoning: true, vision: false, context: 131_072, maxOutput: 16384 },
  "openai/gpt-oss-120b": { tools: true, reasoning: true, vision: false, context: 131_072, maxOutput: 32768, parallelCalls: false },
  "openai/gpt-oss-20b": { tools: true, reasoning: true, vision: false, context: 131_072, maxOutput: 32768, parallelCalls: false },
}
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v)

export const groqProfile: ProviderProfile = {
  id: "groq",
  baseUrl: "https://api.groq.com/openai/v1",
  dataPolicy: () => "no-train",
  dropParams: [],
  // aux: gpt-oss acepta reasoning_effort low/medium/high (por omisión medium); los demás, solo el formato
  reasoning: { params: (on) => ({ reasoning_format: on ? "parsed" : "hidden" }), aux: (model) => ({ reasoning_format: "hidden", ...(model.includes("gpt-oss") ? { reasoning_effort: "low" } : {}) }), extrasFields: [] },
  limits: { rpm: 30, rpd: 1000, tpmPerRequest: 8000 },
  parseError: genericParseError,
  parallelToolCalls: (model) => (model.includes("gpt-oss") ? false : undefined),
  async catalog(get) {
    const v = await get("/models")
    const data = isObj(v) && Array.isArray(v.data) ? v.data : []
    return data
      .filter((m): m is Record<string, unknown> => isObj(m) && typeof m.id === "string" && m.active !== false)
      .map((m) => {
        const k = GROQ_KNOWN[m.id as string] ?? {}
        const ctx = typeof m.context_window === "number" && m.context_window > 0 ? m.context_window : k.context
        return { id: m.id as string, tools: k.tools ?? false, vision: k.vision ?? false, reasoning: k.reasoning ?? false, parallelCalls: k.parallelCalls ?? true, ...(ctx !== undefined ? { context: ctx } : {}), maxOutput: k.maxOutput ?? 8192 }
      })
  },
}
