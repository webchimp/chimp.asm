// Estado de cada par proveedor:modelo (spec SP5 §8.4) y su telemetría (§8.7). Se guarda en ~/.local/share/chimp/router.json
// (0600) para que una cuota diaria agotada sobreviva a reiniciar chimp; los disabled de credenciales, saldo, privacidad o
// consentimiento valen solo en la sesión (se arreglan con una llave nueva o /privacy).
// El archivo no es de confianza al leerlo (puede estar corrupto u hostil): archivo regular, tamaño acotado, cada campo validado.
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from "node:fs"
import { dirname, join } from "node:path"
import { ensurePrivateDir, writeBytesAtomic } from "../control/snapshots"
import type { ErrorClass } from "../providers/types"
import { chimpDataDir } from "../xdg"
import { dailyResetAt } from "./resets"

export type ModelState =
  | { kind: "ok" }
  | { kind: "unknown" }
  | { kind: "cooldown"; until: number }
  | { kind: "exhausted"; until: number }
  | { kind: "disabled"; reason: "auth" | "payment" | "privacy" | "consent" | "catalog" }

export interface Telemetry {
  ok: number
  fail: number
  /** Promedios con decaimiento (α = 0.3). */
  ttftMs: number
  tokPerSec: number
  prompt: number
  completion: number
  /** Día (UTC, AAAA-MM-DD) de dayRequests. */
  day: string
  dayRequests: number
  lastAt: number
}

export function routerStatePath(env: Record<string, string | undefined> = process.env): string {
  return join(chimpDataDir(env), "router.json")
}

/** Tope del archivo al leerlo: un router.json de verdad pesa unos KiB. */
export const ROUTER_STATE_MAX_BYTES = 1024 * 1024
const MAX_ENTRIES = 5000
const MAX_KEY = 300
const NUM_FIELDS = ["ok", "fail", "ttftMs", "tokPerSec", "prompt", "completion", "dayRequests", "lastAt"] as const

const PERSIST = (s: ModelState) => s.kind === "cooldown" || s.kind === "exhausted" || (s.kind === "disabled" && s.reason === "catalog")
const EMA = (old: number, v: number, n: number) => (n <= 1 ? v : old * 0.7 + v * 0.3)
const COOLDOWN_DEFAULT_MS = 60_000

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v)
const num = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0
const clean = (v: number): number => (Number.isFinite(v) && v > 0 ? v : 0)
const BAD_KEYS = new Set(["__proto__", "constructor", "prototype"])
/** Una clave "proveedor:modelo" razonable: ni vacía, ni enorme, ni con caracteres de control, ni de las que contaminan prototipos. */
const goodKey = (k: string): boolean => k.length > 0 && k.length <= MAX_KEY && !BAD_KEYS.has(k) && !/[\x00-\x1f]/.test(k)

/** Entradas de un objeto leído del disco, acotadas en número y sin las claves peligrosas. */
function entries(v: unknown): [string, unknown][] {
  if (!isObj(v)) return []
  const out: [string, unknown][] = []
  for (const k of Object.keys(v)) {
    if (out.length >= MAX_ENTRIES) break
    if (goodKey(k)) out.push([k, v[k]])
  }
  return out
}

function parseState(s: unknown): ModelState | undefined {
  if (!isObj(s)) return undefined
  if ((s.kind === "cooldown" || s.kind === "exhausted") && num(s.until)) return { kind: s.kind, until: s.until }
  if (s.kind === "disabled" && s.reason === "catalog") return { kind: "disabled", reason: "catalog" }
  return undefined
}

function parseTelemetry(t: unknown): Telemetry | undefined {
  if (!isObj(t) || typeof t.day !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(t.day)) return undefined
  for (const f of NUM_FIELDS) if (!num(t[f])) return undefined
  return {
    ok: t.ok as number,
    fail: t.fail as number,
    ttftMs: t.ttftMs as number,
    tokPerSec: t.tokPerSec as number,
    prompt: t.prompt as number,
    completion: t.completion as number,
    day: t.day,
    dayRequests: t.dayRequests as number,
    lastAt: t.lastAt as number,
  }
}

/** El texto de router.json si es un archivo regular de tamaño razonable (sin seguir enlaces); undefined si no. */
function readBounded(path: string): string | undefined {
  try {
    const st = lstatSync(path)
    if (!st.isFile() || st.size > ROUTER_STATE_MAX_BYTES) return undefined
    const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
    try {
      const f = fstatSync(fd)
      if (!f.isFile() || f.size > ROUTER_STATE_MAX_BYTES) return undefined
      const buf = Buffer.alloc(f.size)
      let n = 0
      while (n < f.size) {
        const r = readSync(fd, buf, n, f.size - n, n)
        if (r <= 0) break
        n += r
      }
      return buf.subarray(0, n).toString("utf8")
    } finally {
      closeSync(fd)
    }
  } catch {
    return undefined
  }
}

export class RouterState {
  private states = new Map<string, ModelState>()
  private tel = new Map<string, Telemetry>()
  private caps = new Map<string, number>()

  constructor(private o: { path: string | null; now: () => number }) {
    if (!o.path) return
    const text = readBounded(o.path)
    if (text === undefined) return
    try {
      const v: unknown = JSON.parse(text)
      if (!isObj(v) || v.version !== 1) return
      for (const [k, s] of entries(v.states)) {
        const st = parseState(s)
        if (st) this.states.set(k, st)
      }
      for (const [k, t] of entries(v.telemetry)) {
        const tl = parseTelemetry(t)
        if (tl) this.tel.set(k, tl)
      }
      for (const [k, c] of entries(v.caps)) if (typeof c === "number" && Number.isFinite(c) && c >= 1024 && c <= 1e9) this.caps.set(k, Math.floor(c))
    } catch {
      // sin estado guardado
    }
  }

  get(ref: string): ModelState {
    const s = this.states.get(ref)
    if (!s) return { kind: "unknown" }
    if ((s.kind === "cooldown" || s.kind === "exhausted") && this.o.now() >= s.until) {
      this.states.set(ref, { kind: "ok" })
      return { kind: "ok" }
    }
    return s
  }
  set(ref: string, s: ModelState): void {
    this.states.set(ref, s)
  }
  /**
   * Quita los disabled con esos motivos (de un proveedor, o de todos): al cambiar el consentimiento o el nivel de
   * privacidad, lo que se negó antes puede valer ahora. (disabled(auth) solo se arregla con otra llave, que se lee al
   * arrancar: como no se guarda en router.json, reiniciar ya lo limpia.)
   */
  clearDisabled(reasons: Extract<ModelState, { kind: "disabled" }>["reason"][], provider?: string): void {
    for (const [ref, s] of this.states)
      if (s.kind === "disabled" && reasons.includes(s.reason) && (provider === undefined || ref.startsWith(`${provider}:`))) this.states.delete(ref)
  }

  /** La acción de la tabla §8.6 sobre el estado (los reintentos los decide router/run.ts). */
  applyError(ref: string, provider: string, cls: ErrorClass): ModelState {
    const now = this.o.now()
    let s: ModelState | null = null
    if (cls.kind === "minute") s = { kind: "cooldown", until: now + (cls.retryAfterMs ?? COOLDOWN_DEFAULT_MS) }
    else if (cls.kind === "daily") s = { kind: "exhausted", until: cls.resetAt ?? dailyResetAt(provider, now) }
    else if (cls.kind === "auth" || cls.kind === "payment" || cls.kind === "catalog" || cls.kind === "privacy") s = { kind: "disabled", reason: cls.kind }
    if (s) this.states.set(ref, s)
    // la telemetría de fallos la anota quien llama con recordFailure (el ruteo, una vez por intento)
    return s ?? this.get(ref)
  }

  private t(ref: string): Telemetry {
    const day = new Date(this.o.now()).toISOString().slice(0, 10)
    let t = this.tel.get(ref)
    if (!t) {
      t = { ok: 0, fail: 0, ttftMs: 0, tokPerSec: 0, prompt: 0, completion: 0, day, dayRequests: 0, lastAt: 0 }
      this.tel.set(ref, t)
    }
    if (t.day !== day) {
      t.day = day
      t.dayRequests = 0
    }
    return t
  }

  recordSuccess(ref: string, o: { ttftMs: number; ms: number; completion: number; prompt: number }): void {
    this.states.set(ref, { kind: "ok" })
    const t = this.t(ref)
    const ttft = clean(o.ttftMs)
    const completion = clean(o.completion)
    t.ok++
    t.dayRequests++
    t.ttftMs = EMA(t.ttftMs, ttft, t.ok)
    const gen = Math.max(1, clean(o.ms) - ttft) / 1000
    t.tokPerSec = EMA(t.tokPerSec, completion / gen, t.ok)
    t.prompt += clean(o.prompt)
    t.completion += completion
    t.lastAt = this.o.now()
  }
  recordFailure(ref: string): void {
    const t = this.t(ref)
    t.fail++
    t.dayRequests++
    t.lastAt = this.o.now()
  }
  telemetry(ref: string): Telemetry | undefined {
    return this.tel.get(ref)
  }
  all(): [string, Telemetry][] {
    return [...this.tel]
  }

  /** Ventana conocida más chica (tras un 413 o un 400 de contexto). */
  windowCap(ref: string): number | undefined {
    return this.caps.get(ref)
  }
  capWindow(ref: string, tokens: number): void {
    if (!Number.isFinite(tokens) || tokens <= 0) return
    const cur = this.caps.get(ref)
    this.caps.set(ref, Math.max(1024, Math.min(cur ?? Infinity, Math.floor(tokens * 0.9))))
  }

  save(): void {
    if (!this.o.path) return
    const states = Object.fromEntries([...this.states].filter(([, s]) => PERSIST(s)))
    const out = { version: 1, states, telemetry: Object.fromEntries(this.tel), caps: Object.fromEntries(this.caps) }
    ensurePrivateDir(dirname(this.o.path))
    writeBytesAtomic(this.o.path, new TextEncoder().encode(JSON.stringify(out) + "\n"), 0o600)
  }
}
