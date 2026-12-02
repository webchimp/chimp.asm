// Líneas de `chimp --doctor` para los proveedores (spec SP5 §6.3). /models y /key no gastan cuota; --probe hace una
// llamada mínima por modelo (gasta una petición) y nunca prueba modelos con menos de 100 RPD salvo que se nombren.
// Ninguna línea incluye una llave.
import type { ChimpConfig } from "./config"
import { KNOWN_PROVIDERS } from "./config-sections"
import type { ConsentStore, PrivacyResolution } from "./privacy"
import { parseModelRef, profilesFor, type ProviderSet } from "./providers/registry"
import type { PrivacyLevel, TaskClass } from "./providers/types"
import { expandChain } from "./router/select"
import { searchChain, type SearchEngine } from "./search/common"
import { redactSecrets, type Secrets } from "./secrets"

/** Por debajo de esto (peticiones diarias del modelo), --probe no lo prueba salvo que se nombre (spec §6.3). */
export const PROBE_MIN_RPD = 100
/** Tope de cada llamada de --probe: --doctor no se queda colgado esperando a un modelo. */
export const PROBE_MS = 30_000

/**
 * --probe: una llamada mínima por modelo (`max_tokens: 1`, sin herramientas, sin razonar) para confirmar el acceso
 * gratis; gasta una petición por modelo. Los modelos con menos de PROBE_MIN_RPD peticiones diarias se saltan salvo que
 * estén en `named`. En orden y de uno en uno (sin ráfagas contra el límite por minuto). Ningún `why` lleva una llave.
 */
export async function probeModels(o: { set: Pick<ProviderSet, "get">; refs: string[]; named: string[]; rpdByModel: (ref: string) => number | undefined; secretValues?: string[] }): Promise<{ ref: string; ok: boolean; why?: string }[]> {
  const out: { ref: string; ok: boolean; why?: string }[] = []
  for (const ref of o.refs) {
    const r = parseModelRef(ref)
    if (!r) {
      out.push({ ref, ok: false, why: "not a provider:model reference" })
      continue
    }
    const rpd = o.rpdByModel(ref)
    if (rpd !== undefined && rpd < PROBE_MIN_RPD && !o.named.includes(ref)) {
      out.push({ ref, ok: false, why: "skipped: fewer than 100 requests per day (name it to probe it)" })
      continue
    }
    const p = o.set.get(r.provider)
    if (!p) {
      out.push({ ref, ok: false, why: "no key" })
      continue
    }
    const ac = new AbortController()
    const timer = setTimeout(() => ac.abort(new Error("timeout")), PROBE_MS)
    try {
      const res = await p.generate(
        { conv: { messages: [{ role: "system", content: "" }, { role: "user", content: "Reply with OK." }] }, model: r.model, tools: [], maxTokens: 1, think: false, class: "fast", system: "Reply with OK." },
        () => {},
        ac.signal,
      )
      out.push(res.finish === "interrupted" ? { ref, ok: false, why: `no response within ${PROBE_MS / 1000} s` } : { ref, ok: true })
    } catch (e) {
      // el mensaje puede citar la respuesta del proveedor: se redacta por si trae una llave
      out.push({ ref, ok: false, why: redactSecrets((e as Error).message, o.secretValues ?? []).text })
    } finally {
      clearTimeout(timer)
    }
  }
  return out
}

/**
 * Los modelos de las cadenas del nivel que --probe sin nombres prueba: todas las clases, en orden y sin repetir; los
 * comodines "<p>:*" y "<p>:*vision" con la lista /models del proveedor (`models`; sin ella, nada); nunca "local".
 */
export function probeRefs(o: { config: ChimpConfig; level: PrivacyLevel; models: (provider: string) => { id: string; vision: boolean }[] | null }): string[] {
  const out: string[] = []
  for (const cls of ["heavy", "fast", "aux", "vision"] as TaskClass[])
    for (const ref of expandChain(cls, o.level, o.config.routing.chains)) {
      if (ref === "local") continue
      const w = /^([a-z0-9-]+):\*(vision)?$/.exec(ref)
      if (w) for (const m of o.models(w[1]!) ?? []) out.push(...(!w[2] || m.vision ? [`${w[1]}:${m.id}`] : []))
      else out.push(ref)
    }
  return [...new Set(out)]
}

/** Las líneas de --probe: "probe" y una por modelo (ok, el fallo o por qué se saltó). En el nivel local, nada sale. */
export async function probeLines(o: { set: ProviderSet; config: ChimpConfig; level: PrivacyLevel; named: string[]; secretValues: string[] }): Promise<string[]> {
  if (o.level === "local") return ["probe        not contacted (this project is local)"]
  const profiles = profilesFor(o.config)
  const refs = o.named.length
    ? o.named
    : probeRefs({
        config: o.config,
        level: o.level,
        models: (id) => {
          const p = o.set.get(id)
          const list = p?.models() ?? []
          return list.length ? list.filter((m) => m.tools).map((m) => ({ id: m.id, vision: p!.sees(m.id) })) : null
        },
      })
  const rpdByModel = (ref: string) => {
    const r = parseModelRef(ref)
    const lim = r && Object.hasOwn(profiles, r.provider) ? profiles[r.provider]!.limits.rpdByModel : undefined
    return r && lim && Object.hasOwn(lim, r.model) ? lim[r.model] : undefined
  }
  const t0 = performance.now()
  const res = await probeModels({ set: o.set, refs, named: o.named, rpdByModel, secretValues: o.secretValues })
  const lines = res.map((r) => `  ${r.ref}  ${r.ok ? "ok" : r.why!.startsWith("skipped") ? r.why : `failed (${r.why})`}`)
  const sent = res.filter((r) => r.ok || !/^(?:skipped|no key|not a provider)/.test(r.why ?? "")).length
  return [`probe        ${sent} request${sent === 1 ? "" : "s"} (${Math.round(performance.now() - t0)} ms)`, ...lines]
}

export async function providerLines(o: { set: ProviderSet; secrets: Secrets; consent: ConsentStore; config: ChimpConfig; level: PrivacyLevel; probe: boolean | string[] }): Promise<string[]> {
  const out = ["providers"]
  const ids = [...new Set([...KNOWN_PROVIDERS, ...Object.keys(o.config.providers)])]
  for (const id of ids) {
    const name = id.padEnd(11)
    if (Object.hasOwn(o.config.providers, id) && o.config.providers[id]?.enabled === false) {
      out.push(`  ${name} disabled`)
      continue
    }
    if (!o.secrets.get(id)) {
      out.push(`  ${name} ${o.secrets.describe(id)}`)
      continue
    }
    const parts = [o.secrets.describe(id)]
    const p = Object.hasOwn(profilesFor(o.config), id) ? o.set.get(id) : null
    if (!p) parts.push("profile not available yet")
    else if (o.level === "local") parts.push("not contacted (this project is local)")
    else {
      // /models y /key tienen su propio tope de 15 s (CATALOG_MS): --doctor no se queda colgado
      try {
        parts.push(`/models ok (${(await p.refreshModels()).length})`)
      } catch (e) {
        // el mensaje puede citar la respuesta del proveedor: se redacta por si trae una llave
        parts.push(`/models failed (${redactSecrets((e as Error).message, o.secrets.values()).text})`)
      }
      try {
        const k = await p.keyInfo()
        if (k.rpdRemaining !== undefined && k.rpdLimit !== undefined) parts.push(`today: ${k.rpdRemaining}/${k.rpdLimit} free requests left`)
        else if (k.rpdLimit !== undefined) parts.push(`free requests: ${k.rpdLimit}/day`)
      } catch {
        // sin /key
      }
    }
    const c = o.consent.get(id)
    parts.push(`consent: ${c === undefined ? "not asked yet" : c ? "yes" : "no"}`)
    out.push(`  ${name} ${parts.join(" · ")}`)
  }
  return out
}

export const privacyLine = (r: PrivacyResolution, project: string) => `privacy      this project (${project}): ${r.level} (${r.source})`

/**
 * El buscador de web_search (tareas WS y WS2): la cadena que se intentaría, en orden (SearXNG con su URL, Brave con de
 * dónde viene la llave, nunca la llave), o el proveedor explícito. Sin contactar a nadie; en un proyecto local (sin
 * web.inLocal) se dice que no se usa.
 */
export function searchLine(o: { secrets: Secrets; config: ChimpConfig; level: PrivacyLevel }): string {
  const s = o.config.web.search
  const key = o.secrets.get("brave") !== undefined
  const show = (e: SearchEngine): string => (e === "brave" ? `brave (${o.secrets.describe("brave")})` : e === "searxng" ? `searxng (${s.searxng})` : e)
  let what: string
  if (s.provider === "brave" && !key) what = `brave: ${o.secrets.describe("brave")}`
  else if (s.provider === "searxng" && !s.searxng) what = "searxng: not configured (web.search.searxng)"
  else if (s.provider !== "auto") what = `${show(s.provider)} only (web.search.provider)`
  else {
    const chain = searchChain(s, key).map(show).join(" → ")
    const tips = [...(key ? [] : ["no Brave key: chimp --set-key brave"]), ...(s.searxng ? [] : ["no SearXNG: web.search.searxng"])]
    what = tips.length === 2 ? `${chain} (${tips.join(" · ")})` : chain
  }
  const local = o.level === "local" && !o.config.web.inLocal ? " · not used (this project is local)" : ""
  return `search       ${what}${local}`
}
