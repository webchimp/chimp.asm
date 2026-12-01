// Piezas comunes de los perfiles: cuerpo de error en sus tres formas, tiempos de espera y la clasificación genérica (§8.6).
import type { ErrorClass } from "../types"

export const MAX_MINUTE_WAIT_MS = 20_000

export function errorBody(body: unknown): { message: string; code?: unknown; details?: unknown[]; status?: string; metadata?: unknown } {
  const b = Array.isArray(body) ? body[0] : body
  if (typeof b === "string") return { message: b.slice(0, 500) }
  const e = b && typeof b === "object" ? ((b as { error?: unknown }).error ?? b) : undefined
  if (typeof e === "string") return { message: e.slice(0, 500) }
  if (e && typeof e === "object") {
    const o = e as Record<string, unknown>
    return {
      message: String(o.message ?? o.error ?? "").slice(0, 500),
      code: o.code,
      details: Array.isArray(o.details) ? o.details : undefined,
      status: typeof o.status === "string" ? o.status : undefined,
      metadata: o.metadata,
    }
  }
  return { message: "" }
}

/** Milisegundos a esperar según retry-after (s o fecha HTTP) o x-ratelimit-reset (ms epoch, s epoch o s relativos). */
export function retryAfterMs(h: Headers, now: number): number | undefined {
  const ra = h.get("retry-after")
  if (ra) {
    if (/^\d+(\.\d+)?$/.test(ra)) return Math.round(Number(ra) * 1000)
    const t = Date.parse(ra)
    if (!Number.isNaN(t)) return Math.max(0, t - now)
  }
  const reset = h.get("x-ratelimit-reset") ?? h.get("x-ratelimit-reset-requests")
  if (reset && /^\d+(\.\d+)?$/.test(reset)) {
    const v = Number(reset)
    // ms epoch: más de 1e12, o ya en el futuro respecto a `now` (un reloj de prueba con `now` chico)
    if (v > 1e12 || v >= now) return Math.max(0, v - now)
    if (v > 1e9) return Math.max(0, v * 1000 - now) // s epoch
    return Math.round(v * 1000)
  }
  const m = reset ? /^(?:(\d+)m)?(\d+(?:\.\d+)?)s$/.exec(reset) : null // "1m30s" (Groq)
  if (m) return Math.round((Number(m[1] ?? 0) * 60 + Number(m[2])) * 1000)
  return undefined
}

const SIZE_RE = /context length|context window|maximum context|too many tokens|request too large|prompt is too long|reduce the length/i

export function genericParseError(status: number, headers: Headers, body: unknown, now: number): ErrorClass {
  const e = errorBody(body)
  if (status === 401 || status === 403) return { kind: "auth" }
  if (status === 402) return { kind: "payment" }
  if (status === 404) return { kind: "catalog" }
  if (status === 413) return { kind: "size" }
  if (status === 429) {
    const wait = retryAfterMs(headers, now)
    if (/per[- ]?day|daily|quota exceeded for metric.*day/i.test(e.message) || (wait !== undefined && wait > 3_600_000)) return { kind: "daily", ...(wait !== undefined ? { resetAt: now + wait } : {}) }
    return { kind: "minute", ...(wait !== undefined ? { retryAfterMs: wait } : {}) }
  }
  if (status === 400 && SIZE_RE.test(e.message)) return { kind: "size" }
  if (status === 400 && /tool_use_failed|failed to call a function|invalid tool call/i.test(`${e.message} ${String(e.code)}`)) return { kind: "tool-call" }
  if (status === 400 && /thought_signature|tool_call_id|reasoning_details|reasoning_content|messages\.\d+/i.test(e.message)) return { kind: "history" }
  return { kind: "transient" }
}
