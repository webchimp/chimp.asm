// Gemini por su endpoint compatible con OpenAI (spec SP5 §5.4, "beta"): error envuelto en arreglo, RetryInfo.retryDelay en el
// cuerpo, PerDay / limit: 0 = cuota diaria hasta la medianoche del Pacífico, thought_signature por llamada en extra_content
// (el ensamblador la guarda en extras y la traducción la regresa solo al mismo modelo), llamadas sin index en streaming.
// La capa gratis entrena con los datos: solo en el nivel any.
import { nextPacificMidnight } from "../../router/resets"
import type { ModelInfo } from "../types"
import { errorBody, genericParseError } from "./common"
import type { ProviderProfile } from "./types"

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v)

export const geminiProfile: ProviderProfile & { fillerSignature?: string } = {
  id: "gemini",
  baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
  dataPolicy: () => "trains",
  dropParams: [],
  reasoning: { params: (on) => ({ reasoning_effort: on ? "medium" : "minimal" }), extrasFields: [] },
  limits: { rpm: 5, rpdByModel: { "gemini-4-hydrogen": 20, "gemini-3.8-flash": 20, "gemini-3.5-flash-lite": 500 } },
  dailyResetAt: nextPacificMidnight,
  parseError(status, headers, body, now) {
    const e = errorBody(body)
    if (status === 429) {
      const details = e.details ?? []
      const perDay = /limit: 0|PerDay/i.test(e.message) || details.some((d) => isObj(d) && Array.isArray(d.violations) && d.violations.some((v) => isObj(v) && /PerDay/i.test(String(v.quotaId))))
      if (perDay) return { kind: "daily", resetAt: nextPacificMidnight(now) }
      const ri = details.find((d) => isObj(d) && String(d["@type"]).endsWith("RetryInfo")) as { retryDelay?: string } | undefined
      const m = ri?.retryDelay ? /^(\d+(?:\.\d+)?)s$/.exec(ri.retryDelay) : null
      return { kind: "minute", ...(m ? { retryAfterMs: Math.round(Number(m[1]) * 1000) } : {}) }
    }
    if (status === 400 && /thought_signature/i.test(e.message)) return { kind: "history" }
    return genericParseError(status, headers, body, now)
  },
  async catalog(get) {
    const v = await get("/models")
    const data = isObj(v) && Array.isArray(v.data) ? v.data : []
    // sin context: la visión y el contexto reales salen del catálogo (mergeInfo)
    return data
      .filter((m): m is Record<string, unknown> => isObj(m) && typeof m.id === "string")
      .map((m): ModelInfo => ({ id: String(m.id).replace(/^models\//, ""), tools: true, vision: false, reasoning: true, parallelCalls: true, maxOutput: 0 }))
  },
}
