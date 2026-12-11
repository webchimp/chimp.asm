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
      message: String(o.message ?? o.error ?? o.detail ?? "").slice(0, 500),
      code: o.code,
      details: Array.isArray(o.details) ? o.details : undefined,
      status: typeof o.status === "string" ? o.status : undefined,
      metadata: o.metadata,
    }
  }
  return { message: "" }
}

/** "1h2m3s", "2m59.56s", "500ms" (Groq) en milisegundos; undefined si no tiene esa forma. */
function durationMs(s: string): number | undefined {
  const m = /^(?:(\d+(?:\.\d+)?)h)?(?:(\d+(?:\.\d+)?)m(?!s))?(?:(\d+(?:\.\d+)?)s)?(?:(\d+(?:\.\d+)?)ms)?$/.exec(s)
  if (!m || (m[1] ?? m[2] ?? m[3] ?? m[4]) === undefined) return undefined
  return Math.round(Number(m[1] ?? 0) * 3_600_000 + Number(m[2] ?? 0) * 60_000 + Number(m[3] ?? 0) * 1000 + Number(m[4] ?? 0))
}

/**
 * Milisegundos a esperar según retry-after (s o fecha HTTP) o x-ratelimit-reset (ms epoch > 1e12, s epoch > 1e9 o s
 * relativos; o una duración "1m30s"). `now` es el reloj real en ms epoch. undefined si no hay un valor que se entienda.
 */
export function retryAfterMs(h: Headers, now: number): number | undefined {
  const ra = h.get("retry-after")?.trim()
  if (ra) {
    if (/^\d+(\.\d+)?$/.test(ra)) return Math.round(Number(ra) * 1000)
    // solo una fecha HTTP ("Wed, 02 Dec 2026 00:00:00 GMT"): Date.parse("-1") daría el año -1
    const t = /[a-z]/i.test(ra) ? Date.parse(ra) : Number.NaN
    if (!Number.isNaN(t)) return Math.max(0, t - now)
  }
  const reset = (h.get("x-ratelimit-reset") ?? h.get("x-ratelimit-reset-requests"))?.trim()
  if (!reset) return undefined
  if (/^\d+(\.\d+)?$/.test(reset)) {
    const v = Number(reset)
    if (v > 1e12) return Math.max(0, Math.round(v - now)) // ms epoch
    if (v > 1e9) return Math.max(0, Math.round(v * 1000 - now)) // s epoch
    return Math.round(v * 1000) // s relativos
  }
  return durationMs(reset)
}

const SIZE_RE = /context length|context window|maximum context|too many tokens|request too large|prompt is too long|reduce the length/i
const MODERATION_RE = /flagged|moderation/i
const DATA_POLICY_RE = /data policy/i

/** Un 403 de moderación o un 404 por política de datos: quien arma el mensaje del error lo dice (sin el cuerpo). */
export function refusalNote(status: number, body: unknown): string {
  const m = errorBody(body).message
  if (status === 403 && MODERATION_RE.test(m)) return " (refused by the provider's moderation)"
  if (status === 404 && DATA_POLICY_RE.test(m)) return " (no endpoint of this model matches the data policy)"
  return ""
}

export function genericParseError(status: number, headers: Headers, body: unknown, now: number): ErrorClass {
  const e = errorBody(body)
  // 403 de moderación (OpenRouter: "Your input was flagged"): la llave sirve, así que no es auth (deshabilitaría el
  // proveedor). No hay una clase "rechazado" en §8.6: transitorio, para que el ruteo pase a otro modelo.
  if (status === 403 && MODERATION_RE.test(e.message)) return { kind: "transient" }
  if (status === 401 || status === 403) return { kind: "auth" }
  if (status === 402) return { kind: "payment" }
  // OpenRouter: ningún endpoint de ese modelo cumple la política de datos (data_collection: "deny"): es privacidad, no catálogo
  if (status === 404 && DATA_POLICY_RE.test(e.message)) return { kind: "privacy" }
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
  // pasarela: el modelo de atrás no contestó (un 504 de OpenRouter llega tras ~300 s, el 524 de Cloudflare igual); otro
  // intento sería otra espera
  if (status === 504 || status === 524) return { kind: "transient", stalled: true }
  // la pasarela no llegó al modelo (caído, sin capacidad): suele ser breve; el ruteo decide si reintentar (SP7)
  if (status === 502 || status === 503) return { kind: "transient", gateway: true }
  return { kind: "transient" }
}
