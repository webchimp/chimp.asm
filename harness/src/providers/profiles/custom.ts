// Un proveedor propio de config.json (spec SP5 §5.4): solo los quirks genéricos; la política de datos la declara el usuario
// (sin declarar = "trains": solo se usa en el nivel any).
import type { ProviderEntry } from "../../config-sections"
import type { ModelInfo } from "../types"
import { genericParseError } from "./common"
import type { ProviderProfile } from "./types"

export function customProfile(id: string, e: ProviderEntry): ProviderProfile {
  const policy = e.dataPolicy === "no-train" ? "no-train" : "trains"
  return {
    id,
    baseUrl: (e.baseUrl ?? "").replace(/\/+$/, ""),
    dataPolicy: () => policy,
    dropParams: [],
    // reasoning_details: gateways al estilo OpenRouter (p. ej. freeai.com) mandan el razonamiento cifrado ahí y lo esperan
    // de regreso intacto; solo vuelve el que el proveedor mandó
    reasoning: { extrasFields: ["reasoning_content", "reasoning_details"] },
    limits: {},
    parseError: genericParseError,
    async catalog() {
      const sees = new Set(e.vision ?? [])
      return (e.models ?? []).map((m): ModelInfo => ({ id: m, tools: true, vision: sees.has(m), reasoning: false, parallelCalls: true, maxOutput: 0 }))
    },
  }
}
