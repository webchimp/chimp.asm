// Limitador del lado del cliente (spec SP5 §8.4): un balde de fichas por par proveedor:modelo, sembrado con los límites
// conocidos (OpenRouter 20 RPM; Groq 30; NVIDIA ~40) y ajustado con los encabezados x-ratelimit-*: mejor esperar 2 s aquí
// que gastar un 429.
import { retryAfterMs } from "../providers/profiles/common"

interface Bucket {
  capacity: number
  tokens: number
  refillPerMs: number
  at: number
  blockedUntil: number
}

/** Un encabezado dice cuánto esperar como máximo: más que esto no se bloquea el par (lo decide el ruteo, no un encabezado). */
const MAX_BLOCK_MS = 24 * 3_600_000

export class Limiter {
  private b = new Map<string, Bucket>()
  constructor(private now: () => number) {}

  seed(ref: string, o: { rpm?: number }): void {
    if (!o.rpm || !Number.isFinite(o.rpm) || o.rpm <= 0 || this.b.has(ref)) return
    this.b.set(ref, { capacity: o.rpm, tokens: o.rpm, refillPerMs: o.rpm / 60_000, at: this.now(), blockedUntil: 0 })
  }
  private refill(x: Bucket) {
    const t = this.now()
    x.tokens = Math.min(x.capacity, x.tokens + (t - x.at) * x.refillPerMs)
    x.at = t
  }
  /** Cuánto esperar antes de la siguiente petición (0 = ya). */
  waitMs(ref: string): number {
    const x = this.b.get(ref)
    if (!x) return 0
    this.refill(x)
    const block = Math.max(0, x.blockedUntil - this.now())
    const tok = x.tokens >= 1 ? 0 : Math.ceil((1 - x.tokens) / x.refillPerMs)
    return Math.max(block, tok)
  }
  take(ref: string): void {
    const x = this.b.get(ref)
    if (!x) return
    this.refill(x)
    x.tokens = Math.max(0, x.tokens - 1)
  }
  /**
   * Con x-ratelimit-remaining-requests en 0, el balde se vacía hasta el reinicio que diga el proveedor
   * (x-ratelimit-reset-requests o x-ratelimit-reset: "2m59.56s", "500ms", "1h2m3s", segundos, o ms/s epoch).
   */
  adjust(ref: string, headers: Record<string, string>): void {
    const low = new Map<string, string>()
    for (const [k, v] of Object.entries(headers)) if (typeof v === "string") low.set(k.toLowerCase(), v)
    const rem = (low.get("x-ratelimit-remaining-requests") ?? low.get("x-ratelimit-remaining"))?.trim()
    if (rem === undefined || rem === "") return
    const n = Number(rem)
    if (!Number.isFinite(n) || n > 0) return
    // solo los encabezados de reinicio (nunca retry-after de otra cosa); el de peticiones gana al genérico
    const reset = low.get("x-ratelimit-reset-requests") ?? low.get("x-ratelimit-reset")
    let wait: number | undefined
    if (reset !== undefined) {
      try {
        wait = retryAfterMs(new Headers({ "x-ratelimit-reset": reset }), this.now())
      } catch {
        wait = undefined // valor que Headers no acepta
      }
    }
    let x = this.b.get(ref)
    if (!x) {
      // sin reinicio entendible, un minuto de espera; con él, solo el bloqueo hasta el reinicio
      x = { capacity: 1, tokens: wait === undefined ? 0 : 1,refillPerMs: 1 / 60_000, at: this.now(), blockedUntil: 0 }
      this.b.set(ref, x)
    }
    if (wait !== undefined) x.blockedUntil = this.now() + Math.min(wait, MAX_BLOCK_MS)
  }
  describe(ref: string): string | undefined {
    const x = this.b.get(ref)
    if (!x) return undefined
    this.refill(x)
    return `${Math.floor(x.capacity - x.tokens)}/${x.capacity} rpm`
  }
  /** Las peticiones que quedan en este minuto (0 mientras un encabezado lo bloquea) y el tope; undefined sin balde. */
  remaining(ref: string): { left: number; capacity: number } | undefined {
    const x = this.b.get(ref)
    if (!x) return undefined
    this.refill(x)
    return { left: x.blockedUntil > this.now() ? 0 : Math.floor(x.tokens), capacity: x.capacity }
  }
}
