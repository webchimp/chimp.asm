// Stack Exchange sin llave para web_search con source "stackoverflow" (tarea B3): GET a
// https://api.stackexchange.com/2.3/search/advanced (site=stackoverflow, por relevancia, con el cuerpo de la pregunta)
// por la salida única (net/egress.ts, propósito web_search como DuckDuckGo y Mojeek: nivel, https, direcciones privadas,
// redirecciones revalidadas, ninguna llave). La API siempre comprime: fetch lo descomprime y, si no, readJson (con el
// mismo tope). Cada resultado: el título, el enlace de la pregunta y un fragmento con votos, respuestas (y si hay una
// aceptada), etiquetas, si está cerrada y el principio del cuerpo.
// Cuota sin llave: 300 peticiones al día por IP. Se respeta aquí: `backoff` (segundos que la API pide esperar antes de la
// siguiente) y una cuota agotada (quota_remaining 0, hasta las 00:00 UTC) hacen que la siguiente búsqueda falle sin
// mandar nada; con poca cuota (≤ 20) la salida termina con una nota. El error throttle_violation (error_id 502) es un
// mensaje claro y también bloquea la siguiente (los segundos de su mensaje, o hasta la medianoche UTC si es la cuota);
// los demás errores de la API dicen solo su nombre (mensajes fijos: el texto del servidor no llega al modelo). Los
// límites viven en memoria: son por proceso de chimp.
import type { Egress } from "../net/egress"
import { API_HEADERS, cleanText, cleanTitle, httpFailure, RateGate, readJson, SearchError, waitText, type SearchResult, type SourceAnswer } from "./common"

export const SE_URL = "https://api.stackexchange.com/2.3/search/advanced"
export const SE_SITE = "stackoverflow"
/** Peticiones al día por IP sin llave (la API lo dice en quota_max). */
export const SE_DAILY_QUOTA = 300
/** Con esta cuota o menos, la salida lo avisa. */
const SE_LOW_QUOTA = 20

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v)
const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined)
const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`

/** La búsqueda avanzada por relevancia, con el filtro withbody (el cuerpo de la pregunta para el fragmento). */
export function stackExchangeUrl(query: string, max: number, site = SE_SITE): string {
  const u = new URL(SE_URL)
  for (const [k, v] of Object.entries({ order: "desc", sort: "relevance", q: query, site, pagesize: String(max), filter: "withbody" })) u.searchParams.set(k, v)
  return u.toString()
}

/** Los resultados de una respuesta de /search/advanced y lo que dice de la cuota (lo que no tiene enlace se salta). */
export function parseStackExchange(data: unknown): { results: SearchResult[]; quotaRemaining?: number; quotaMax?: number; backoff?: number } {
  const items = isObj(data) && Array.isArray(data.items) ? data.items : []
  const results: SearchResult[] = []
  for (const q of items) {
    if (!isObj(q) || typeof q.link !== "string") continue
    const answers = num(q.answer_count) ?? 0
    const tags = Array.isArray(q.tags) ? q.tags.filter((t): t is string => typeof t === "string").slice(0, 5) : []
    const extras = [
      plural(num(q.score) ?? 0, "vote"),
      `${plural(answers, "answer")}${q.accepted_answer_id !== undefined && q.accepted_answer_id !== null ? " (accepted)" : ""}`,
      ...(tags.length > 0 ? [`[${tags.join(", ")}]`] : []),
      ...(q.closed_date !== undefined && q.closed_date !== null ? ["closed"] : []),
    ].join(" · ")
    const body = typeof q.body === "string" ? q.body : ""
    results.push({ title: cleanTitle(typeof q.title === "string" ? q.title : ""), url: q.link, snippet: cleanText(body.trim() ? `${extras} — ${body}` : extras) })
  }
  const d = isObj(data) ? data : {}
  return { results, quotaRemaining: num(d.quota_remaining), quotaMax: num(d.quota_max), backoff: num(d.backoff) }
}

/** El estado de la cuota de una corrida: el backoff que pidió la API y la cuota diaria agotada. */
export interface StackExchangeState {
  backoff: RateGate
  quota: RateGate
  /** Tras un throttle_violation: hasta lo que diga su mensaje ("available in N seconds"). */
  throttle: RateGate
}
export const stackExchangeState = (now: () => number = Date.now): StackExchangeState => ({
  backoff: new RateGate(Infinity, 0, now),
  quota: new RateGate(Infinity, 0, now),
  throttle: new RateGate(Infinity, 0, now),
})

/** La siguiente medianoche UTC (cuando se renueva la cuota diaria). */
const nextUtcMidnight = (t: number) => {
  const d = new Date(t)
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1)
}

const throttled = (ms: number) => new SearchError(`Stack Exchange rate limit or daily quota reached (without a key: ${SE_DAILY_QUOTA} requests a day per IP): try again in ${waitText(ms)}`, "rate limited")

/**
 * Hasta cuándo esperar tras un throttle_violation: los segundos de su mensaje ("more requests available in N seconds");
 * si no los dice y habla de la cuota, hasta la medianoche UTC; si no, un minuto. El mensaje del servidor solo se lee
 * aquí: nunca llega a la salida (los errores de las fuentes son mensajes fijos).
 */
export function throttleUntil(message: string, t: number): number {
  const s = /available in (\d{1,7}) seconds?/i.exec(message)
  if (s) return t + Number(s[1]) * 1000
  return /quota/i.test(message) ? nextUtcMidnight(t) : t + 60_000
}

export async function searchStackExchange(egress: Egress, query: string, max: number, signal: AbortSignal, state: StackExchangeState, now: () => number = Date.now): Promise<SourceAnswer> {
  const quotaWait = state.quota.wait()
  if (quotaWait > 0) throw new SearchError(`Stack Exchange daily quota without a key is used up (${SE_DAILY_QUOTA} requests a day per IP): try again in ${waitText(quotaWait)}`, "rate limited")
  const throttleWait = state.throttle.wait()
  if (throttleWait > 0) throw throttled(throttleWait)
  const backoffWait = state.backoff.wait()
  if (backoffWait > 0) throw new SearchError(`Stack Exchange asked to wait between searches (backoff): try again in ${waitText(backoffWait)}`, "rate limited")
  const res = await egress({ url: stackExchangeUrl(query, max), init: { method: "GET", headers: { ...API_HEADERS }, signal } }, "web_search")
  if (!res.ok && res.status !== 400) {
    await res.body?.cancel().catch(() => {})
    throw httpFailure("Stack Exchange", res.status)
  }
  const data = await readJson(res, "Stack Exchange")
  // backoff también puede venir en una respuesta de error
  const backoff = isObj(data) && typeof data.backoff === "number" && data.backoff > 0 ? data.backoff : 0
  if (backoff > 0) state.backoff.blockUntil(now() + backoff * 1000)
  // los errores de la API vienen como JSON (HTTP 400): error_id 502 = throttle_violation (límite o cuota); el texto
  // del servidor no se repite (mensajes fijos; solo un nombre de error con forma de identificador)
  if (isObj(data) && data.error_id !== undefined) {
    if (data.error_id === 502 || data.error_name === "throttle_violation") {
      const until = throttleUntil(typeof data.error_message === "string" ? data.error_message : "", now())
      state.throttle.blockUntil(until)
      throw throttled(until - now())
    }
    const name = typeof data.error_name === "string" && /^[a-z_]{1,40}$/.test(data.error_name) ? data.error_name : Number.isInteger(data.error_id) ? `error ${String(data.error_id)}` : "error"
    throw new SearchError(`Stack Exchange rejected the search (${name})`, "error")
  }
  if (!res.ok) throw httpFailure("Stack Exchange", res.status)
  const p = parseStackExchange(data)
  const notes: string[] = []
  if (p.quotaRemaining !== undefined && p.quotaRemaining <= SE_LOW_QUOTA) {
    notes.push(`Stack Exchange quota without a key: ${p.quotaRemaining} of ${p.quotaMax ?? SE_DAILY_QUOTA} requests left today.`)
    if (p.quotaRemaining <= 0) state.quota.blockUntil(nextUtcMidnight(now()))
  }
  return { results: p.results, notes }
}
