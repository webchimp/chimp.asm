// Textos de telemetría (spec SP5 §8.7): estado de cada modelo para el selector, /usage y la fila de cuotas.
// Nada de red ni de relojes reales aquí: el estado, el limitador, lo que dijo /key y la hora llegan como argumentos.
import { effectiveWindow } from "../providers/estimate"
import type { ProviderSet } from "../providers/registry"
import { levelAllows, type PrivacyLevel } from "../providers/types"
import { health } from "./health"
import type { Limiter } from "./limiter"
import type { RouterState } from "./state"

export interface PickerItem {
  /** "proveedor:modelo", "local" o "auto". */
  ref: string
  provider: string
  model: string
  /** En texto: ok, not tried yet, cooldown 23 s, exhausted until 02:00, no key, not allowed by privacy, no consent… */
  status: string
  /** La ventana del modelo (lista del proveedor o catálogo; 32,768 si nadie la dice). */
  context: number
  vision: boolean
  tools: boolean
  selectable: boolean
  /** La ventana que chimp usa por petición (§9: contexto, tope por petición, compactación y el tope aprendido tras un 413). */
  window?: number
}

/** Lo que dijo GET /key de un proveedor (OpenRouter): peticiones gratis por día. `limit_remaining` NO va aquí: son
 * créditos en dólares, no peticiones. */
export type KeyInfo = Record<string, { rpdLimit?: number; rpdRemaining?: number }>

/** Lo de la sesión por modelo ("proveedor:modelo"; una clave sin ":" cuenta como el proveedor entero). */
export type SessionUsage = Map<string, { requests: number; prompt: number; completion: number }>

const hhmm = (t: number) => new Date(t).toTimeString().slice(0, 5)
const providerOf = (ref: string) => (ref.includes(":") ? ref.slice(0, ref.indexOf(":")) : ref)
const num = (n: number) => Math.round(n).toLocaleString("en-US")
/** El día UTC de la telemetría (RouterState cuenta dayRequests por día UTC). */
const utcDay = (t: number) => new Date(t).toISOString().slice(0, 10)

/** 32768 → "32K", 131072 → "128K", 128000 → "128K", 1048576 → "1M", 7372 → "7.2K" (base 1024 salvo los redondos en miles). */
export function fmtCtx(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return "?"
  const dec = n % 1000 === 0
  const k = dec ? 1000 : 1024
  if (n >= k * k) {
    const m = n / (k * k)
    return `${Number.isInteger(m) ? m : m.toFixed(1)}M`
  }
  if (n >= k) {
    const v = n / k
    return `${v >= 10 || Number.isInteger(v) ? Math.round(v) : v.toFixed(1)}K`
  }
  return String(n)
}

/** El modelo local del selector: lo que contesta el motor NASM. */
export const LOCAL_ITEM_MODEL = "qwen3-30b-a3b"

export function pickerItems(o: {
  set: ProviderSet
  state: RouterState
  level: PrivacyLevel
  consent: (p: string) => boolean | undefined
  refs: string[]
  localReady: boolean
  now: number
  /** routing.cloudCompactAtTokens: con él, `window` es la ventana efectiva de cada modelo (la de router.ts). */
  compactAt?: number
  /** El motor local se está cargando (estado "loading…"). */
  localLoading?: boolean
}): PickerItem[] {
  const items: PickerItem[] = [
    {
      ref: "local",
      provider: "local",
      model: LOCAL_ITEM_MODEL,
      status: o.localReady ? "ok" : o.localLoading ? "loading…" : "not loaded (loads on select)",
      context: 32768,
      window: 32768,
      vision: false,
      tools: true,
      selectable: true,
    },
  ]
  const seen = new Set<string>(["local"])
  for (const ref of o.refs) {
    if (ref === "local" || ref.includes("*") || ref.startsWith("@") || seen.has(ref)) continue
    const i = ref.indexOf(":")
    if (i <= 0 || i === ref.length - 1) continue
    seen.add(ref)
    const provider = ref.slice(0, i)
    const model = ref.slice(i + 1)
    const p = o.set.get(provider)
    const info = p?.models().find((m) => m.id === model)
    let status: string
    let selectable = false
    if (!p) status = "no key"
    else if (!levelAllows(o.level, p.dataPolicy(model))) status = "not allowed by privacy"
    else if (o.consent(provider) === false) status = "no consent"
    else {
      const s = o.state.get(ref)
      status =
        s.kind === "cooldown"
          ? `cooldown ${Math.ceil((s.until - o.now) / 1000)} s`
          : s.kind === "exhausted"
            ? `exhausted until ${hhmm(s.until)}`
            : s.kind === "disabled"
              ? `disabled (${s.reason})`
              : s.kind === "unknown"
                ? "not tried yet"
                : "ok"
      selectable = s.kind !== "disabled"
    }
    const w = p?.window(model)
    const context = w?.context ?? info?.context ?? 0
    const item: PickerItem = { ref, provider, model, status, context, vision: info?.vision ?? false, tools: info?.tools ?? true, selectable }
    if (w && o.compactAt !== undefined) {
      const cap = o.state.windowCap(ref)
      item.window = effectiveWindow({ context: w.context, ...(w.perRequest !== undefined ? { perRequest: w.perRequest } : {}), ...(cap !== undefined ? { cap } : {}), compactAt: o.compactAt })
    }
    items.push(item)
  }
  return items
}

/** Los items agrupados por proveedor (en el orden en que aparece cada uno; "auto" y "local" primero), sin reordenar
 * dentro de cada grupo. */
export function groupItems(items: PickerItem[]): PickerItem[] {
  const order: string[] = []
  for (const it of items) if (!order.includes(it.provider)) order.push(it.provider)
  const rank = (p: string) => (p === "auto" ? -2 : p === "local" ? -1 : order.indexOf(p))
  return items.map((it, i) => ({ it, i })).sort((a, b) => rank(a.it.provider) - rank(b.it.provider) || a.i - b.i).map((x) => x.it)
}

/** Las peticiones del día (UTC) de un proveedor según la telemetría. */
function dayRequests(state: RouterState, provider: string, now: number): number {
  const day = utcDay(now)
  let n = 0
  for (const [ref, t] of state.all()) if (providerOf(ref) === provider && t.day === day) n += t.dayRequests
  return n
}

/** Lo que queda hoy de la cuota diaria según /key: lo que dijo (remaining) o, si solo dijo el tope, el tope menos las
 * peticiones de hoy (estimado: "~"). undefined sin tope conocido. */
function dailyLeft(o: { state: RouterState; keyInfo: KeyInfo; now: number }, provider: string): string | undefined {
  const k = Object.hasOwn(o.keyInfo, provider) ? o.keyInfo[provider] : undefined
  if (!k || k.rpdLimit === undefined) return undefined
  if (k.rpdRemaining !== undefined) return `${Math.max(0, k.rpdRemaining)}/${k.rpdLimit}`
  return `~${Math.max(0, k.rpdLimit - dayRequests(o.state, provider, o.now))}/${k.rpdLimit}`
}

/**
 * La fila de cuotas: lo que queda de cada proveedor de `refs` (uno por proveedor, el primero que sepa algo), p. ej.
 * "nvidia 31/40 rpm · openrouter 37/50 today · gemini exhausted until 02:00". Agotado gana; luego la cuota diaria de
 * /key; luego el limitador del cliente (peticiones que quedan en el minuto).
 */
export function quotaLine(o: { limiter: Limiter; refs: string[]; state: RouterState; keyInfo: KeyInfo; now: number }): string {
  const parts: string[] = []
  const seen = new Set<string>()
  const providers: string[] = []
  for (const ref of o.refs) {
    const i = ref.indexOf(":")
    if (i <= 0) continue
    const p = ref.slice(0, i)
    if (!providers.includes(p)) providers.push(p)
  }
  for (const p of providers) {
    const mine = o.refs.filter((r) => r.startsWith(`${p}:`) && !r.includes("*"))
    // agotado: todos sus modelos de la lista (un proveedor con un modelo agotado y otro libre todavía sirve)
    const ex = mine.map((r) => o.state.get(r)).filter((s) => s.kind === "exhausted") as { kind: "exhausted"; until: number }[]
    if (mine.length && ex.length === mine.length) {
      parts.push(`${p} exhausted until ${hhmm(Math.min(...ex.map((s) => s.until)))}`)
      seen.add(p)
      continue
    }
    const day = dailyLeft(o, p)
    if (day) {
      parts.push(`${p} ${day} today`)
      seen.add(p)
      continue
    }
    for (const r of mine) {
      const left = o.limiter.remaining(r)
      if (!left) continue
      parts.push(`${p} ${left.left}/${left.capacity} rpm`)
      seen.add(p)
      break
    }
  }
  return parts.join(" · ")
}

/**
 * /usage: peticiones y tokens de la sesión por proveedor, las peticiones de hoy (telemetría de router.json), lo que queda
 * de cada cuota conocida y, por modelo, la telemetría del ruteo (TTFT y tok/s, promedios con decaimiento).
 */
export function usageText(o: { state: RouterState; session: SessionUsage; keyInfo: KeyInfo; limiter?: Limiter; refs?: string[]; now?: number }): string {
  const now = o.now ?? Date.now()
  const today = utcDay(now)
  const sess = new Map<string, { requests: number; prompt: number; completion: number }>()
  for (const [ref, s] of o.session) {
    const p = providerOf(ref)
    const d = sess.get(p) ?? { requests: 0, prompt: 0, completion: 0 }
    d.requests += s.requests
    d.prompt += s.prompt
    d.completion += s.completion
    sess.set(p, d)
  }
  const day = new Map<string, number>()
  for (const [ref, t] of o.state.all()) if (t.day === today) day.set(providerOf(ref), (day.get(providerOf(ref)) ?? 0) + t.dayRequests)
  const providers = [...new Set([...sess.keys(), ...day.keys()])]
  if (!providers.length) return "Usage: no cloud requests yet (this session or today). The local engine has no quota."
  const rows = providers.map((p) => {
    const s = sess.get(p) ?? { requests: 0, prompt: 0, completion: 0 }
    const left = dailyLeft({ state: o.state, keyInfo: o.keyInfo, now }, p)
    const rpm = o.limiter && o.refs ? o.refs.filter((r) => r.startsWith(`${p}:`)).map((r) => o.limiter!.remaining(r)).find((x) => x !== undefined) : undefined
    const quota = [left ? `${left} free requests left today` : "", rpm ? `${rpm.left}/${rpm.capacity} this minute` : ""].filter(Boolean).join(" · ")
    return {
      p,
      session: `${s.requests} req · ${num(s.prompt + s.completion)} tokens (${num(s.prompt)} in, ${num(s.completion)} out)`,
      today: `${day.get(p) ?? 0} req`,
      quota,
    }
  })
  const wp = Math.max(8, ...rows.map((r) => r.p.length))
  const ws = Math.max(7, ...rows.map((r) => r.session.length))
  const wt = Math.max(5, ...rows.map((r) => r.today.length))
  const lines = [
    "Usage (this session · today, UTC day):",
    `  ${"provider".padEnd(wp)}  ${"session".padEnd(ws)}  ${"today".padEnd(wt)}  quota left`,
    ...rows.map((r) => `  ${r.p.padEnd(wp)}  ${r.session.padEnd(ws)}  ${r.today.padEnd(wt)}  ${r.quota || "-"}`.trimEnd()),
  ]
  // por modelo: los de esta sesión y los usados hoy, con la telemetría del ruteo
  const models = o.state
    .all()
    .filter(([ref, t]) => o.session.has(ref) || t.day === today)
    .sort((a, b) => b[1].lastAt - a[1].lastAt)
    .slice(0, 12)
  if (models.length) {
    const wm = Math.max(5, ...models.map(([ref]) => ref.length))
    lines.push("", "Models (router telemetry; TTFT and speed are running averages):")
    for (const [ref, t] of models) {
      const s = o.session.get(ref)
      const speed = t.ok > 0 ? `TTFT ${t.ttftMs < 1000 ? `${Math.round(t.ttftMs)} ms` : `${(t.ttftMs / 1000).toFixed(1)} s`} · ${t.tokPerSec.toFixed(t.tokPerSec < 10 ? 1 : 0)} tok/s` : "no answer yet"
      const counts = `${t.ok} ok${t.fail ? ` · ${t.fail} failed` : ""}${s ? ` · session ${s.requests} req, ${num(s.prompt + s.completion)} tokens` : ""}`
      lines.push(`  ${ref.padEnd(wm)}  ${speed} · ${counts} · health ${health(t, now).toFixed(2)}`)
    }
  }
  if (Object.hasOwn(o.keyInfo, "openrouter"))
    lines.push("", "OpenRouter's free requests come from its /key (free_model_daily_requests, or the plan: 50 a day, 1,000 with credits); its limit_remaining is credit in dollars, not requests.")
  return lines.join("\n")
}
