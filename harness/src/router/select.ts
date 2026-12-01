// router/select.ts — candidatos de una clase y nivel, en orden, con el motivo de cada uno que se salta (evento route y
// selector de modelo). La privacidad filtra primero: un modelo que no cabe en el nivel nunca aparece como opción.
// Consentimiento (tri-estado de ConsentStore): solo un "no" guardado salta al proveedor; sin respuesta todavía (undefined)
// el candidato sigue, porque egress pregunta antes de la primera petición (spec SP5 §7) y un "no" ahí lo deja disabled.
import type { Chains } from "../config-sections"
import { levelAllows, type DataPolicy, type PrivacyLevel, type TaskClass } from "../providers/types"
import { DEFAULT_CHAINS } from "./default-chains"
import { health, reorderByHealth } from "./health"
import type { RouterState } from "./state"

export interface Candidate {
  ref: string
  provider: string
  model: string
  local: boolean
}

export interface SelectContext {
  cls: TaskClass
  level: PrivacyLevel
  chains: Chains
  state: RouterState
  hasKey(provider: string): boolean
  /** Ids que el proveedor anunció en /models (null = no se sabe todavía). */
  available(provider: string): string[] | null
  dataPolicy(provider: string, model: string): DataPolicy
  /** true = sí, false = un "no" guardado (se salta), undefined = sin preguntar (egress pregunta: no se salta). */
  consent(provider: string): boolean | undefined
  /** Ventana efectiva en tokens (§9). */
  window(ref: string): number
  /** Tokens estimados de la petición + max_tokens. */
  need: number
  localReady: boolean
  startOfTask: boolean
  /** Excluidos para esta petición (p. ej. tras un 413). */
  exclude?: Set<string>
  /** ¿El modelo ve imágenes? (ModelInfo.vision). Lo usa "<proveedor>:*vision"; sin esto ese comodín no da ninguno. */
  vision?(provider: string, model: string): boolean
  /** Hora (ms) para la puntuación de salud; por omisión Date.now(). */
  now?: number
}

export function expandChain(cls: TaskClass, level: PrivacyLevel, chains: Chains, depth = 0): string[] {
  const own = chains[cls]?.[level]
  const list = own && own.length ? own : DEFAULT_CHAINS[cls][level]
  const out: string[] = []
  for (const r of list) {
    if (r === "@heavy" && depth === 0) out.push(...expandChain("heavy", level, chains, 1))
    else if (r !== "@heavy") out.push(r)
  }
  return [...new Set(out)]
}

const fmt = (t: number) => new Date(t).toISOString().slice(11, 16) + " UTC"

/** "p:modelo" → { provider, model } como parseModelRef de providers/registry (sin importarlo: este módulo queda hoja). */
function splitRef(ref: string): { provider: string; model: string } | null {
  const i = ref.indexOf(":")
  if (i <= 0 || i === ref.length - 1) return null
  return { provider: ref.slice(0, i), model: ref.slice(i + 1) }
}

export function candidates(c: SelectContext): { ok: Candidate[]; skipped: { ref: string; why: string }[] } {
  const ok: Candidate[] = []
  const skipped: { ref: string; why: string }[] = []
  const refs: string[] = []
  for (const r of expandChain(c.cls, c.level, c.chains)) {
    const m = /^([a-z0-9-]+):\*(vision)?$/.exec(r)
    if (!m) {
      refs.push(r)
      continue
    }
    const provider = m[1]!
    const avail = c.available(provider)
    if (avail === null) {
      // sin la lista del proveedor el comodín no se puede expandir; la privacidad se revisa en cada id ya expandido
      skipped.push({ ref: r, why: c.hasKey(provider) ? "the provider's model list is not known yet" : "no key" })
      continue
    }
    // "*vision": solo los que ven; sin saberlo, ninguno (mejor "sin revisión visual" que mandar imágenes a un modelo ciego)
    for (const id of avail) if (!m[2] || c.vision?.(provider, id) === true) refs.push(`${provider}:${id}`)
  }
  for (const ref of new Set(refs)) {
    if (c.exclude?.has(ref)) {
      skipped.push({ ref, why: "excluded for this request" })
      continue
    }
    if (ref === "local") {
      if (!c.localReady) skipped.push({ ref, why: "the local engine is not loaded" })
      else ok.push({ ref, provider: "local", model: "qwen3-30b-a3b", local: true })
      continue
    }
    const parsed = splitRef(ref)
    if (!parsed) {
      skipped.push({ ref, why: "not a provider:model reference" })
      continue
    }
    const { provider, model } = parsed
    if (!levelAllows(c.level, c.dataPolicy(provider, model))) {
      skipped.push({ ref, why: `not allowed at the ${c.level} level` })
      continue
    }
    if (!c.hasKey(provider)) {
      skipped.push({ ref, why: "no key" })
      continue
    }
    if (c.consent(provider) === false) {
      skipped.push({ ref, why: "no consent" })
      continue
    }
    const avail = c.available(provider)
    if (avail && !avail.includes(model)) {
      skipped.push({ ref, why: "not in the provider's model list" })
      continue
    }
    const st = c.state.get(ref)
    if (st.kind === "disabled") {
      skipped.push({ ref, why: `disabled (${st.reason})` })
      continue
    }
    if (st.kind === "exhausted") {
      skipped.push({ ref, why: `daily quota used up until ${fmt(st.until)}` })
      continue
    }
    if (st.kind === "cooldown" && c.startOfTask) {
      skipped.push({ ref, why: "cooling down" })
      continue
    }
    const w = Math.min(c.window(ref), c.state.windowCap(ref) ?? Infinity)
    if (w < c.need) {
      skipped.push({ ref, why: `context too small (${w} < ${c.need} tokens)` })
      continue
    }
    ok.push({ ref, provider, model, local: false })
  }
  // salud (§8.7): solo desempata dentro de la cadena ya filtrada por privacidad; los poco sanos pasan después de los sanos
  const now = c.now ?? Date.now()
  return { ok: reorderByHealth(ok, (ref) => health(c.state.telemetry(ref), now)), skipped }
}
