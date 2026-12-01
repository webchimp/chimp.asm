// Cloudflare Workers AI (spec SP5 §5.4): cuota diaria en neurons (reinicio 00:00 UTC). La llave SOLO de
// CHIMP_CLOUDFLARE_AI_TOKEN o secrets.json (secrets.ts): nunca CLOUDFLARE_API_TOKEN.
import { nextUtcMidnight } from "../../router/resets"
import type { ModelInfo } from "../types"
import { errorBody, genericParseError } from "./common"
import type { ProviderProfile } from "./types"

const KNOWN: ModelInfo[] = [
  { id: "@cf/openai/gpt-oss-120b", tools: true, vision: false, reasoning: true, parallelCalls: false, context: 128_000, maxOutput: 16384 },
  { id: "@cf/qwen/qwen3.8-27b", tools: true, vision: false, reasoning: true, parallelCalls: true, context: 262_144, maxOutput: 16384 },
]

export function cloudflareProfile(accountId: string): ProviderProfile {
  return {
    id: "cloudflare",
    baseUrl: `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}/ai/v1`,
    dataPolicy: () => "no-train",
    dropParams: [],
    reasoning: { extrasFields: [] },
    limits: {},
    dailyResetAt: nextUtcMidnight,
    parseError(status, headers, body, now) {
      const errs = (body as { errors?: { message?: unknown }[] } | null)?.errors
      const msg = `${errorBody(body).message} ${Array.isArray(errs) ? errs.map((e) => String(e?.message ?? "")).join(" ") : ""}`
      if (/neurons|daily free allocation/i.test(msg)) return { kind: "daily", resetAt: nextUtcMidnight(now) }
      return genericParseError(status, headers, body, now)
    },
    async catalog() {
      return KNOWN
    },
  }
}
