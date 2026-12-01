// El ÚNICO módulo de chimp que llama a fetch (spec SP5 §7.5; test/architecture.test.ts lo exige). Antes de abrir una
// conexión comprueba, en orden: (1) la URL (sin credenciales; https salvo loopback para llm/catalog, http(s) para la web;
// para llm/catalog el host exacto del perfil; para web_fetch/link_check, que el nivel no sea local salvo web.inLocal y que
// no apunte a una dirección privada); (2) para llm, que la política de datos del proveedor quepa en el nivel del proyecto
// y que haya consentimiento; (3) para llm, redacción de llaves en el cuerpo (el modelo ve el marcador, no el valor). Si
// algo falla lanza EgressDenied y nunca llama a fetch.
//
// Redirecciones: llm/catalog no las siguen (redirect "error": la llave nunca viaja a otro host). web_fetch/link_check las
// siguen aquí a mano (redirect "manual"), hasta MAX_REDIRECTS, revalidando cada salto (esquema, credenciales, dirección
// privada; loopback solo si todos los saltos anteriores también lo eran) y quitando los encabezados sensibles al cambiar
// de origen. Quien llama recibe la respuesta final, nunca un 3xx con Location.
//
// La redacción de llaves en los logs y en los mensajes de error es solo para eso: las respuestas no se tocan.
import type { DataPolicy, PrivacyLevel } from "../providers/types"
import { levelAllows } from "../providers/types"
import { LOADED_MIN_CHARS, redactSecrets } from "../secrets"
import { EgressDenied } from "./egress-error"
import { checkPublicUrl, defaultResolver, isIpLiteral, isLoopbackHost, normalizeHost, type Resolver } from "./url-safety"

export { EgressDenied }
export type Purpose = "llm" | "catalog" | "web_fetch" | "link_check"
const PURPOSES: readonly string[] = ["llm", "catalog", "web_fetch", "link_check"]

export interface EgressProvider {
  id: string
  /** host[:puerto] del perfil (new URL(baseUrl).host). */
  host: string
  dataPolicy: DataPolicy
}

export interface EgressRequest {
  url: string
  init?: RequestInit
  provider?: EgressProvider
  /** web_fetch/link_check con permiso explícito para localhost. */
  allowLoopback?: boolean
}

export interface EgressContext {
  level(): PrivacyLevel
  /** true si el usuario aceptó a ese proveedor; puede abrir el diálogo (la petición espera). */
  consent(provider: string): Promise<boolean>
  secretValues(): string[]
  webInLocal: boolean
  resolve?: Resolver
  fetchImpl?: typeof fetch
  /** Log de depuración (cada línea ya redactada). */
  log?: (line: string) => void
}

export type Egress = (req: EgressRequest, purpose: Purpose) => Promise<Response>

/** Saltos de redirección que se siguen en web_fetch/link_check (spec §11.3 y §12: ≤ 5, cada uno revalidado). */
export const MAX_REDIRECTS = 5
const REDIRECT_STATUS = new Set([301, 302, 303, 307, 308])

const SENSITIVE_HEADERS = /^(?:authorization|proxy-authorization|x-api-key|api-key|x-goog-api-key|cookie|set-cookie)$/i
/** Parámetros de la URL que pueden llevar una llave (?key= de Gemini, ?token=, ?sig=…): en el log van como [REDACTED]. */
const SENSITIVE_PARAM = /key|token|secret|sig|auth|pass/i
/** Opciones de fetch propias de Bun que saltarían las comprobaciones (socket unix, proxy, TLS sin verificar). */
const BUN_FETCH_OPTIONS = ["unix", "proxy", "tls"] as const

export function redactHeaders(h: HeadersInit | undefined): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [k, v] of new Headers(h)) out[k] = SENSITIVE_HEADERS.test(k) ? "[REDACTED]" : v
  return out
}

/** La URL para el log: sin credenciales ni fragmento y con los parámetros sensibles cambiados por [REDACTED]. */
function redactUrl(u: URL): string {
  const q = [...u.searchParams].map(([k, v]) => `${encodeURIComponent(k)}=${SENSITIVE_PARAM.test(k) ? "[REDACTED]" : encodeURIComponent(v)}`)
  return `${u.protocol}//${u.host}${u.pathname}${q.length ? "?" + q.join("&") : ""}`
}

/** http sin cifrar a un proveedor de modelos: solo "localhost" o una dirección loopback literal (nunca un nombre del DNS). */
const plainHttpOk = (u: URL) => {
  const h = normalizeHost(u.hostname)
  return h === "localhost" || (isIpLiteral(h) && isLoopbackHost(h))
}

function checkShape(url: URL, purpose: Purpose): void {
  if (url.username || url.password) throw new EgressDenied("URLs with credentials are not allowed")
  const web = purpose === "web_fetch" || purpose === "link_check"
  if (url.protocol === "https:") return
  if (url.protocol === "http:" && (web || plainHttpOk(url))) return
  throw new EgressDenied(`only https is allowed (${url.protocol})`)
}

/** Las opciones del siguiente salto: 303 (y 301/302 de un POST) pasan a GET sin cuerpo; a otro origen, sin encabezados sensibles. */
function redirectInit(init: RequestInit, status: number, from: URL, to: URL): RequestInit {
  const method = (init.method ?? "GET").toUpperCase()
  const headers = new Headers(init.headers)
  let next: RequestInit = { ...init }
  if ((status === 303 && method !== "HEAD") || ((status === 301 || status === 302) && method === "POST")) {
    next = { ...next, method: "GET", body: null }
    for (const h of ["content-type", "content-length", "content-encoding", "content-language", "content-location"]) headers.delete(h)
  }
  if (from.origin !== to.origin) for (const k of [...headers.keys()]) if (SENSITIVE_HEADERS.test(k)) headers.delete(k)
  return { ...next, headers }
}

/**
 * Quita llaves del mensaje (y de las demás cadenas propias, como `path` en los errores de Bun) de un error de fetch, sin
 * cambiar su clase ni su identidad (AbortError sigue siendo AbortError). La URL completa se cambia por la redactada.
 */
function scrubError(e: unknown, url: URL, values: string[]): unknown {
  if (typeof e !== "object" || e === null) return e
  const clean = (s: string) => redactSecrets(s.split(url.href).join(redactUrl(url)), values).text
  const keys = new Set([...Object.getOwnPropertyNames(e), "message", "stack"])
  for (const k of keys) {
    let v: unknown
    try {
      v = (e as Record<string, unknown>)[k]
    } catch {
      continue
    }
    if (typeof v !== "string") continue
    const c = clean(v)
    if (c === v) continue
    try {
      Object.defineProperty(e, k, { value: c, configurable: true, writable: true, enumerable: false })
    } catch {
      // propiedad no configurable: se deja (no se conoce ninguna así en los errores de fetch)
    }
  }
  return e
}

export function createEgress(ctx: EgressContext): Egress {
  const resolve = ctx.resolve ?? defaultResolver
  const log = (line: string) => {
    if (ctx.log) ctx.log(redactSecrets(line, ctx.secretValues()).text)
  }
  const send = async (url: URL, init: RequestInit, purpose: Purpose): Promise<Response> => {
    log(`egress ${purpose} ${init.method ?? "GET"} ${redactUrl(url)} ${JSON.stringify(redactHeaders(init.headers))}`)
    // se busca en cada llamada (no al cargar el módulo): las pruebas espían globalThis.fetch
    const f = ctx.fetchImpl ?? globalThis.fetch
    try {
      return await f(url.toString(), init)
    } catch (e) {
      throw scrubError(e, url, ctx.secretValues())
    }
  }

  const web = async (url0: URL, init0: RequestInit, allowLoopback: boolean, purpose: Purpose): Promise<Response> => {
    let url = url0
    let init = init0
    let loopOk = allowLoopback
    for (let hop = 0; ; hop++) {
      await checkPublicUrl(url, { resolve, allowLoopback: loopOk })
      const res = await send(url, { ...init, redirect: "manual" }, purpose)
      const location = REDIRECT_STATUS.has(res.status) ? res.headers.get("location") : null
      if (location === null) return res
      await res.body?.cancel().catch(() => {})
      if (hop >= MAX_REDIRECTS) throw new EgressDenied(`too many redirects (more than ${MAX_REDIRECTS})`)
      let next: URL
      try {
        next = new URL(location, url)
      } catch {
        throw new EgressDenied("the redirect has an invalid location")
      }
      checkShape(next, purpose)
      init = redirectInit(init, res.status, url, next)
      // localhost con permiso solo mientras toda la cadena siga en localhost: un sitio público no puede redirigir a él
      loopOk = loopOk && isLoopbackHost(url.hostname)
      url = next
    }
  }

  return async (req, purpose) => {
    if (!PURPOSES.includes(purpose)) throw new EgressDenied(`unknown purpose ${String(purpose)}`)
    let url: URL
    try {
      url = new URL(req.url)
    } catch {
      throw new EgressDenied("invalid URL")
    }
    checkShape(url, purpose)
    for (const k of BUN_FETCH_OPTIONS)
      if ((req.init as Record<string, unknown> | undefined)?.[k] !== undefined) throw new EgressDenied(`the fetch option "${k}" is not allowed`)
    const level = ctx.level()
    let init: RequestInit = { ...req.init }
    if (purpose === "llm" || purpose === "catalog") {
      const p = req.provider
      if (!p) throw new EgressDenied(`${purpose} requests need a provider`)
      if (url.host !== p.host.toLowerCase()) throw new EgressDenied(`host ${url.host} is not the host of ${p.id}`)
      if (level === "local") throw new EgressDenied(`the project privacy level is local: nothing is sent to ${p.id}`)
      if (purpose === "llm") {
        if (!levelAllows(level, p.dataPolicy)) throw new EgressDenied(`${p.id} (${p.dataPolicy}) is not allowed at the ${level} level`)
        if (!(await ctx.consent(p.id))) throw new EgressDenied(`no consent for ${p.id} (see /privacy)`)
        if (init.body !== undefined && init.body !== null) {
          if (typeof init.body !== "string") throw new EgressDenied("llm request bodies must be text (keys in them are redacted)")
          const r = redactSecrets(init.body, ctx.secretValues())
          if (r.count > 0) log(`egress: redacted ${r.count} secret(s) in the request to ${p.id}`)
          init = { ...init, body: r.text }
        }
      }
      return send(url, { ...init, redirect: "error" }, purpose)
    }
    if (level === "local" && !ctx.webInLocal) throw new EgressDenied("the project privacy level is local: no web access")
    // una petición de la web nunca lleva una llave cargada (ni en la URL, ni en un encabezado, ni en el cuerpo)
    const values = ctx.secretValues().filter((v) => v.length >= LOADED_MIN_CHARS)
    const carried = [req.url, url.href, ...new Headers(init.headers).values(), typeof init.body === "string" ? init.body : ""]
    if (values.some((v) => carried.some((s) => s.includes(v)))) throw new EgressDenied("the request carries a loaded API key")
    return web(url, init, req.allowLoopback === true, purpose)
  }
}
