// NVIDIA build (spec SP5 §5.4): sin presence_penalty/frequency_penalty (422), ids "hosted" (z-ai/glm-5.3-flash),
// reasoning_content de regreso junto con las llamadas (Kimi), acceso gratis por modelo confirmado en el primer uso (un 403/404
// = sin acceso: disabled(catalog)). Graba entradas y salidas: solo en el nivel any.
import type { ModelInfo } from "../types"
import { errorBody, genericParseError } from "./common"
import type { ProviderProfile } from "./types"

export const NVIDIA_KNOWN: Record<string, Partial<ModelInfo>> = {
  "nvidia/nemotron-3-ultra-550b-a55b": { tools: true, reasoning: true, vision: false, context: 1_000_000, maxOutput: 65536 },
  "moonshotai/kimi-k3.1-pro": { tools: true, reasoning: true, vision: false, context: 262_144, maxOutput: 32768 },
  "z-ai/glm-5.3-flash": { tools: true, reasoning: true, vision: false, context: 200_000, maxOutput: 32768 },
  "nvidia/nemotron-3.5-super-vl-120b-a12b": { tools: true, reasoning: true, vision: true, context: 1_000_000, maxOutput: 32768 },
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v)

export const nvidiaProfile: ProviderProfile = {
  id: "nvidia",
  baseUrl: "https://integrate.api.nvidia.com/v1",
  dataPolicy: () => "trains",
  dropParams: ["presence_penalty", "frequency_penalty"],
  reasoning: { extrasFields: ["reasoning_content"] },
  limits: { rpm: 40 },
  parseError(status, headers, body, now) {
    // errorBody ya lee { "detail": "…" }, la forma que usa NVIDIA en estos rechazos
    if ((status === 403 || status === 404) && /not found|not available|no access|not entitled|function/i.test(errorBody(body).message)) return { kind: "catalog" }
    return genericParseError(status, headers, body, now)
  },
  async catalog(get) {
    const v = await get("/models")
    const data = isObj(v) && Array.isArray(v.data) ? v.data : []
    return data
      .filter((m): m is Record<string, unknown> => isObj(m) && typeof m.id === "string")
      .map((m) => {
        const k = NVIDIA_KNOWN[m.id as string] ?? {}
        return { id: m.id as string, tools: k.tools ?? false, vision: k.vision ?? false, reasoning: k.reasoning ?? false, parallelCalls: true, context: k.context ?? 32768, maxOutput: k.maxOutput ?? 8192 }
      })
  },
}
