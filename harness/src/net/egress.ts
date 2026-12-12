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
//
// Cuerpos llm (desviación del brief y de spec §7.5.3, decidida en la revisión de la Task 16): el cuerpo tiene que ser
// JSON (los proveedores hacen JSON.stringify; otro texto se niega). Nunca se pasan regex sobre el JSON serializado
// (rompían el JSON con un `"` o un salto de línea, o juntaban un BEGIN de un mensaje con un END de otro): se recorre
// cada cadena del JSON (valores y claves; un número largo que es un valor cargado pasa a ser la cadena del marcador), se decodifica, se redacta con redactProviderKeys (solo prefijos de llaves conocidas, PEM dentro
// de una sola cadena y valores cargados de 16+ caracteres) y se vuelve a codificar. Las heurísticas genéricas
// (?key=, api-key:, Authorization:, Bearer) solo valen para los logs: en el cuerpo cambiaban código y documentación
// sin ninguna llave. Las herramientas que escriben archivos (tools/fs.ts) rechazan un [REDACTED:…] nuevo.
//
// El nivel de privacidad se vuelve a leer justo antes de cada fetch (después del consentimiento y de cada resolución
// DNS): si el proyecto se endurece mientras se espera, la petición se niega.
//
// web_search (tarea WS): el mismo nivel que la web (negado en local salvo web.inLocal), solo https, sin localhost y con la
// comprobación de direcciones privadas. Sin consentimiento por proveedor: lo único que sale es la consulta (decidido en
// el brief). Dos formas:
// - sin `provider` (DuckDuckGo): como web_fetch (sin llaves cargadas, redirecciones a mano revalidadas, ≤ MAX_REDIRECTS);
// - con `provider` = SEARCH_PROVIDER (Brave): la ÚNICA petición de la web que puede llevar una llave, y solo la de Brave
//   (ctx.keyFor("brave")), solo en el encabezado x-subscription-token, solo al host exacto api.search.brave.com por https
//   y con redirect "error" (la llave nunca viaja a otro host). Cualquier otra llave cargada en la URL, otro encabezado o
//   el cuerpo se niega como en el resto de la web.
// - con `searxng: true` (tarea WS2, la instancia SearXNG del usuario): solo al ORIGEN exacto de ctx.searxngBase, que
//   main.tsx toma de web.search.searxng de la config del USUARIO (los archivos del proyecto nunca lo fijan). Es la única
//   petición de búsqueda que puede ir por http o a una dirección loopback o privada (el usuario puede tenerla en su
//   máquina, su red o un VPS), y sin redirecciones (redirect "error": nada sigue a otro host). Sin llaves, como el resto.
//   Cualquier otra petición a ese mismo origen (web_fetch, una búsqueda sin la marca, un salto de una redirección) sigue
//   las reglas de siempre: https/privadas negadas.
// Los cuerpos de la web (web_fetch, link_check, web_search) tienen que ser texto: uno binario esquivaría la búsqueda de
// llaves cargadas.
//
// El servidor local de opencode (SP9 A1) NO es un propósito de este Egress (que nunca abre una dirección loopback salvo
// el http de un proveedor de modelos local o web_fetch con permiso): es una capacidad aparte, createLoopbackEgress(origen),
// que solo crea src/opencode/server.ts con el origen EXACTO (esquema, dirección y puerto) de la línea {"url":…} del
// servidor que arrancó, y src/opencode/setup.ts (SP9 B2) con http://127.0.0.1:<puerto> de chimp serve-api para leer su
// GET /v1/models (test/architecture.test.ts lo exige). Ver su comentario.
import type { DataPolicy, PrivacyLevel } from "../providers/types"
import { levelAllows } from "../providers/types"
import { LOADED_FRAGMENT_CHARS, PROVIDER_LOADED_MIN_CHARS, redactProviderKeys, redactSecrets } from "../secrets"
import { EgressDenied } from "./egress-error"
import { checkPublicUrl, defaultResolver, isIpLiteral, isLoopbackHost, normalizeHost, type Resolver } from "./url-safety"

export { EgressDenied }
export type Purpose = "llm" | "catalog" | "web_fetch" | "link_check" | "web_search"
const PURPOSES: readonly string[] = ["llm", "catalog", "web_fetch", "link_check", "web_search"]

/** El único buscador con llave: la llave solo viaja a este host exacto (por https, sin redirecciones). */
export const SEARCH_PROVIDER: Readonly<EgressProvider> = Object.freeze({ id: "brave", host: "api.search.brave.com", dataPolicy: "no-train" })
/** El encabezado que lleva la llave de Brave (el único lugar donde una petición de la web puede llevar una llave). */
const SEARCH_KEY_HEADER = "x-subscription-token"
/** Va en toda petición llm (valor 1): `chimp serve-api` rechaza la profundidad ≥ 1 (sin bucles chimp → chimp). */
export const DEPTH_HEADER = "x-chimp-depth"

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
  /** web_search a la instancia SearXNG del usuario (solo al origen de EgressContext.searxngBase). */
  searxng?: boolean
  /**
   * llm/catalog: se llama justo antes del fetch (ya resuelto el consentimiento y pasadas las comprobaciones): los proveedores
   * arrancan ahí el temporizador del primer evento, para que el diálogo de consentimiento no cuente como espera de red.
   */
  onDispatch?: () => void
}

export interface EgressContext {
  level(): PrivacyLevel
  /** true si el usuario aceptó a ese proveedor; puede abrir el diálogo (la petición espera). */
  consent(provider: string): Promise<boolean>
  secretValues(): string[]
  /** La llave cargada de un proveedor (solo se pide la de Brave, para web_search); sin ella, ninguna petición de
   * búsqueda puede llevar una llave. */
  keyFor?(provider: string): string | undefined
  webInLocal: boolean
  /**
   * La URL base de la instancia SearXNG del usuario (web.search.searxng de SU config; nunca de un archivo del proyecto),
   * o undefined. Su origen exacto es el único al que una búsqueda puede ir por http o a una dirección privada.
   */
  searxngBase?: string
  resolve?: Resolver
  fetchImpl?: typeof fetch
  /** Log de depuración (cada línea ya redactada). */
  log?: (line: string) => void
}

export type Egress = (req: EgressRequest, purpose: Purpose) => Promise<Response>

/** Saltos de redirección que se siguen en web_fetch/link_check (spec §11.3 y §12: ≤ 5, cada uno revalidado). */
export const MAX_REDIRECTS = 5
const REDIRECT_STATUS = new Set([301, 302, 303, 307, 308])

const SENSITIVE_HEADERS = /^(?:authorization|proxy-authorization|x-api-key|api-key|x-goog-api-key|x-subscription-token|cookie|set-cookie)$/i
/** Parámetros de la URL que pueden llevar una llave (?key= de Gemini, ?token=, ?sig=…): en el log van como [REDACTED]. */
const SENSITIVE_PARAM = /key|token|secret|sig|auth|pass/i
/**
 * Las únicas opciones de fetch que pasan: las que usan los proveedores, web_fetch y link_check (method, headers, body,
 * signal; redirect lo pone egress) y las estándar de RequestInit que no cambian adónde ni cómo se conecta. Todo lo demás
 * se niega: las propias de Bun (unix, proxy, tls, verbose, s3, decompress…) saltarían las comprobaciones o mandarían la
 * petición (con la llave) a la consola, y una opción nueva de una versión futura de Bun tampoco pasa sin revisarla.
 */
const INIT_KEYS: ReadonlySet<string> = new Set(["method", "headers", "body", "signal", "redirect", "cache", "credentials", "integrity", "keepalive", "mode", "priority", "referrer", "referrerPolicy"])
/**
 * Hasta esta profundidad se entra en una cadena del cuerpo que es a su vez JSON (los arguments de tool_calls, un
 * read_file de un .json). En la práctica no hay tope: cada nivel de JSON.stringify duplica las diagonales, así que el
 * nivel 32 necesitaría una cadena de gigabytes, y cada nivel cuesta una pasada lineal.
 */
const MAX_JSON_NESTING = 32
/** El recorrido de un error de fetch (cause, errors, propiedades de objetos simples): profundidad y nodos máximos. */
const MAX_SCRUB_DEPTH = 8
const MAX_SCRUB_NODES = 256

/** Copia de `init` con solo las opciones de INIT_KEYS; lanza EgressDenied si trae otra (con valor). */
function cleanInit(init: RequestInit | undefined): RequestInit {
  if (init === undefined || init === null) return {}
  if (typeof init !== "object") throw new EgressDenied("invalid fetch options")
  const src = init as Record<string | symbol, unknown>
  for (const k of Reflect.ownKeys(src))
    if ((typeof k !== "string" || !INIT_KEYS.has(k)) && src[k] !== undefined) throw new EgressDenied(`the fetch option "${String(k)}" is not allowed`)
  // un objeto nuevo: lo heredado por el prototipo (un `unix` en Object.prototype, p. ej.) tampoco llega a fetch
  const out: Record<string, unknown> = {}
  for (const k of INIT_KEYS) if (src[k] !== undefined) out[k] = src[k]
  return out as RequestInit
}

const isJson = (s: string): boolean => {
  try {
    JSON.parse(s)
    return true
  } catch {
    return false
  }
}

const IMAGE_DATA_URL = /^data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/]*={0,2}$/
const URL_KEY = /"url"\s*:\s*$/
/** json[from, to) (el interior de una cadena, sin las comillas) es un data URL de imagen PNG/JPEG/WebP en base64 estricto
 * (sin escapes) y es el valor de una clave "url" (image_url.url de chat/completions). */
function isImageDataUrl(json: string, from: number, to: number): boolean {
  if (!json.startsWith("data:image/", from)) return false
  if (!URL_KEY.test(json.slice(Math.max(0, from - 24), from - 1))) return false
  return IMAGE_DATA_URL.test(json.slice(from, to))
}

const isNumberChar = (c: string) => (c >= "0" && c <= "9") || c === "." || c === "e" || c === "E" || c === "+" || c === "-"

/**
 * Redacta cada cadena de un texto JSON válido (los valores y también las claves de los objetos: un archivo .json leído
 * con read_file puede tener la llave como clave) y deja todo lo demás byte a byte: solo las cadenas que cambian se
 * vuelven a codificar. Una cadena que también es JSON (objeto o arreglo) se recorre igual. Un número que es (o contiene)
 * un valor cargado se cambia por la cadena del marcador, así el JSON sigue siendo válido.
 */
function redactJsonText(json: string, values: string[], depth: number): { text: string; count: number } {
  let out = ""
  let at = 0
  let count = 0
  for (let i = 0; i < json.length; i++) {
    const c = json[i]!
    if (c === '"') {
      let j = i + 1
      while (j < json.length && json[j] !== '"') j += json[j] === "\\" ? 2 : 1
      // la imagen en línea de un modelo que ve (Task 47): el valor de "url" del cuerpo que es un data URL de imagen en
      // base64 estricto no se redacta (son bytes, no texto: un "+AIza…" al azar dentro del base64 rompería la imagen) y
      // tampoco se decodifica (puede pesar megas)
      if (depth === 0 && isImageDataUrl(json, i + 1, j)) {
        i = j
        continue
      }
      const s = JSON.parse(json.slice(i, j + 1)) as string
      const r = depth < MAX_JSON_NESTING && /^\s*[[{]/.test(s) && isJson(s) ? redactJsonText(s, values, depth + 1) : redactProviderKeys(s, values)
      if (r.count > 0) {
        out += json.slice(at, i) + JSON.stringify(r.text)
        at = j + 1
        count += r.count
      }
      i = j
    } else if (c === "-" || (c >= "0" && c <= "9")) {
      let j = i + 1
      while (j < json.length && isNumberChar(json[j]!)) j++
      // solo un número de 12+ caracteres puede ser un valor cargado (16+) o su principio/final truncado (12+)
      if (j - i >= LOADED_FRAGMENT_CHARS) {
        const r = redactProviderKeys(json.slice(i, j), values)
        if (r.count > 0) {
          out += json.slice(at, i) + JSON.stringify(r.text)
          at = j
          count += r.count
        }
      }
      i = j - 1
    }
  }
  return { text: out + json.slice(at), count }
}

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
  // web_search: solo https (también en cada salto de una redirección)
  if (url.protocol === "http:" && (web || (purpose !== "web_search" && plainHttpOk(url)))) return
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
 * Quita llaves de un error de fetch: de cada cadena propia (message, stack, `path` en los errores de Bun…) y, con un
 * recorrido acotado (profundidad MAX_SCRUB_DEPTH, MAX_SCRUB_NODES valores), de su `cause`, de todos los `errors` de un
 * AggregateError y de las propiedades de los objetos simples y arreglos que cuelgan de él (sin ciclos). Lo demás
 * (Response, Map, instancias de otras clases) no se recorre. Cada objeto se arregla en su lugar, sin cambiar su clase
 * ni su identidad (AbortError sigue siendo AbortError); si una propiedad no se deja cambiar (un objeto congelado), el
 * objeto se reemplaza por una copia limpia: un Error nuevo con el mismo prototipo (misma clase y nombre) o un objeto
 * nuevo, y quien lo contenía apunta a la copia. La URL completa se cambia por la redactada.
 */
function scrubError(e: unknown, url: URL, values: string[]): unknown {
  const clean = (s: string) => redactSecrets(s.split(url.href).join(redactUrl(url)), values).text
  const done = new Map<object, unknown>()
  let nodes = 0
  const walkable = (x: object) => {
    if (x instanceof Error || Array.isArray(x)) return true
    const p = Object.getPrototypeOf(x)
    return p === null || p === Object.prototype
  }
  const walk = (x: unknown, depth: number): unknown => {
    if (typeof x === "string") return ++nodes > MAX_SCRUB_NODES ? x : clean(x)
    if (typeof x !== "object" || x === null) return x
    if (done.has(x)) return done.get(x)
    if (depth > MAX_SCRUB_DEPTH || ++nodes > MAX_SCRUB_NODES || !walkable(x)) return x
    done.set(x, x)
    const changed = new Map<string, unknown>()
    const vals = new Map<string, unknown>()
    const keys = new Set(Reflect.ownKeys(x).filter((k): k is string => typeof k === "string"))
    if (x instanceof Error) for (const k of ["message", "stack", "cause", "errors"]) if (k in x) keys.add(k)
    for (const k of keys) {
      if (nodes > MAX_SCRUB_NODES) break
      let v: unknown
      try {
        v = (x as Record<string, unknown>)[k]
      } catch {
        continue
      }
      vals.set(k, v)
      const c = walk(v, depth + 1)
      if (c !== v) changed.set(k, c)
    }
    let frozen = false
    for (const [k, c] of changed) {
      const d = Object.getOwnPropertyDescriptor(x, k)
      const desc = d && "value" in d ? { ...d, value: c } : { value: c, writable: true, configurable: true, enumerable: d?.enumerable ?? false }
      if (!Reflect.defineProperty(x, k, desc)) frozen = true
    }
    if (!frozen) return x
    // no se dejó cambiar: una copia limpia (un Error de verdad con el mismo prototipo, o un objeto con el mismo prototipo)
    const copy: object = x instanceof Error ? new Error(String(changed.get("message") ?? (x as Error).message)) : Array.isArray(x) ? [] : Object.create(Object.getPrototypeOf(x) as object | null)
    if (x instanceof Error) Object.setPrototypeOf(copy, Object.getPrototypeOf(x) as object | null)
    for (const [k, v] of vals) {
      const d = Object.getOwnPropertyDescriptor(x, k)
      if (d === undefined && !changed.has(k)) continue // heredada (el prototipo de la copia ya la da)
      Reflect.defineProperty(copy, k, { value: changed.has(k) ? changed.get(k) : v, writable: true, configurable: true, enumerable: d?.enumerable ?? false })
    }
    done.set(x, copy)
    return copy
  }
  return walk(e, 0)
}

/** El origen de la instancia SearXNG configurada (http(s), sin credenciales), o null si no hay una válida. */
function searxngOrigin(base: string | undefined): string | null {
  if (base === undefined || base === "") return null
  try {
    const u = new URL(base)
    if ((u.protocol !== "http:" && u.protocol !== "https:") || u.username || u.password) return null
    return u.origin
  } catch {
    return null
  }
}

export function createEgress(ctx: EgressContext): Egress {
  const resolve = ctx.resolve ?? defaultResolver
  const sxOrigin = searxngOrigin(ctx.searxngBase)
  const log = (line: string) => {
    if (ctx.log) ctx.log(redactSecrets(line, ctx.secretValues()).text)
  }
  /** El nivel de privacidad del proyecto, leído en el momento: se llama antes del consentimiento y antes de cada fetch. */
  const gate = (purpose: Purpose, p: EgressProvider | undefined): void => {
    const level = ctx.level()
    if (purpose === "llm" || purpose === "catalog") {
      const id = p?.id ?? "?"
      if (level === "local") throw new EgressDenied(`the project privacy level is local: nothing is sent to ${id}`)
      if (purpose === "llm" && p && !levelAllows(level, p.dataPolicy)) throw new EgressDenied(`${id} (${p.dataPolicy}) is not allowed at the ${level} level`)
    } else if (level === "local" && !ctx.webInLocal) throw new EgressDenied("the project privacy level is local: no web access")
  }
  const send = async (url: URL, init: RequestInit, purpose: Purpose, p?: EgressProvider, onDispatch?: () => void): Promise<Response> => {
    // otra vez: el nivel pudo endurecerse mientras se esperaba el consentimiento o el DNS
    gate(purpose, p)
    log(`egress ${purpose} ${init.method ?? "GET"} ${redactUrl(url)} ${JSON.stringify(redactHeaders(init.headers))}`)
    // se busca en cada llamada (no al cargar el módulo): las pruebas espían globalThis.fetch
    const f = ctx.fetchImpl ?? globalThis.fetch
    onDispatch?.()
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
    // SearXNG del usuario: solo búsquedas, sin proveedor, al origen exacto configurado (http permitido si la base lo es)
    const sx = req.searxng === true
    if (sx) {
      if (purpose !== "web_search") throw new EgressDenied(`${purpose} requests do not go to SearXNG`)
      if (req.provider !== undefined) throw new EgressDenied("SearXNG requests do not take a provider")
      if (url.username || url.password) throw new EgressDenied("URLs with credentials are not allowed")
      if (sxOrigin === null) throw new EgressDenied("no SearXNG instance is configured (web.search.searxng)")
      if ((url.protocol !== "http:" && url.protocol !== "https:") || url.origin !== sxOrigin) throw new EgressDenied(`SearXNG requests only go to ${sxOrigin} (web.search.searxng)`)
    } else checkShape(url, purpose)
    let init = cleanInit(req.init)
    if (purpose === "llm" || purpose === "catalog") {
      const p = req.provider
      if (!p) throw new EgressDenied(`${purpose} requests need a provider`)
      if (url.host !== p.host.toLowerCase()) throw new EgressDenied(`host ${url.host} is not the host of ${p.id}`)
      gate(purpose, p)
      if (purpose === "llm") {
        if (!(await ctx.consent(p.id))) throw new EgressDenied(`no consent for ${p.id} (use /privacy consent ${p.id} on to give consent)`, p.id)
        if (init.body !== undefined && init.body !== null) {
          if (typeof init.body !== "string") throw new EgressDenied("llm request bodies must be text (keys in them are redacted)")
          if (!isJson(init.body)) throw new EgressDenied("llm request bodies must be JSON (keys are redacted in each text value)")
          const r = redactJsonText(init.body, ctx.secretValues(), 0)
          if (r.count > 0) log(`egress: redacted ${r.count} secret(s) in the request to ${p.id}`)
          init = { ...init, body: r.text }
        }
        // la marca de profundidad: si el proveedor es `chimp serve-api` (un custom que apunta a 127.0.0.1), la rechaza (508)
        // en lugar de volver a entrar al ruteo
        const headers = new Headers(init.headers)
        headers.set(DEPTH_HEADER, "1")
        init = { ...init, headers }
      }
      return send(url, { ...init, redirect: "error" }, purpose, p, req.onDispatch)
    }
    gate(purpose, undefined)
    if (init.body !== undefined && init.body !== null && typeof init.body !== "string") throw new EgressDenied("web request bodies must be text")
    // web_search con proveedor: solo Brave, al host exacto; su llave solo en x-subscription-token y solo la de Brave
    const search = purpose === "web_search" && req.provider !== undefined
    if (search) {
      const p = req.provider!
      if (p.id !== SEARCH_PROVIDER.id || p.host.toLowerCase() !== SEARCH_PROVIDER.host || url.host !== SEARCH_PROVIDER.host || url.protocol !== "https:")
        throw new EgressDenied(`search requests with a key only go to https://${SEARCH_PROVIDER.host}`)
    } else if (req.provider !== undefined) throw new EgressDenied(`${purpose} requests do not take a provider`)
    // una petición de la web nunca lleva una llave cargada de 16+ caracteres (ni en la URL, ni en un encabezado, ni en
    // el cuerpo); un valor más corto ("ollama") es texto común y negarlo bloquearía ollama.com. La única excepción es la
    // llave de Brave en su encabezado, en la petición de búsqueda de arriba.
    const values = ctx.secretValues().filter((v) => v.length >= PROVIDER_LOADED_MIN_CHARS)
    const headers = [...new Headers(init.headers)]
    const searchKey = search ? ctx.keyFor?.(SEARCH_PROVIDER.id) : undefined
    for (const [k, v] of headers)
      if (k === SEARCH_KEY_HEADER && search && (searchKey === undefined || v !== searchKey)) throw new EgressDenied(`the ${SEARCH_KEY_HEADER} header is not the loaded ${SEARCH_PROVIDER.id} key`)
    const carried = [req.url, url.href, ...headers.filter(([k]) => !(search && k === SEARCH_KEY_HEADER)).map(([, v]) => v), typeof init.body === "string" ? init.body : ""]
    if (values.some((v) => carried.some((s) => s.includes(v)))) throw new EgressDenied("the request carries a loaded API key")
    if (search) {
      // la dirección del host también tiene que ser pública; sin redirecciones (la llave no sigue a nadie)
      await checkPublicUrl(url, { resolve, allowLoopback: false })
      return send(url, { ...init, redirect: "error" }, purpose)
    }
    // SearXNG: el origen que el usuario configuró puede ser loopback o privado (es suyo); sin redirecciones
    if (sx) return send(url, { ...init, redirect: "error" }, purpose)
    // web_search sin proveedor (DuckDuckGo) nunca a localhost
    return web(url, init, purpose !== "web_search" && req.allowLoopback === true, purpose)
  }
}

/** Lo que necesita la capacidad loopback: los valores cargados (se redactan en los cuerpos), el log y, en pruebas, fetch. */
export interface LoopbackContext {
  secretValues(): string[]
  fetchImpl?: typeof fetch
  /** Log de depuración (cada línea ya redactada). */
  log?: (line: string) => void
}

/** Una petición al servidor local de opencode: la URL completa (tiene que ser del origen fijado) y las opciones de fetch. */
export type LoopbackEgress = (url: string, init?: RequestInit) => Promise<Response>

/**
 * La capacidad loopback (SP9 A1): una función atada al ORIGEN EXACTO `origin` (esquema + dirección + puerto) del servidor
 * de opencode que chimp arrancó; solo la crean src/opencode/server.ts, con la url de la línea {"url":…}, y
 * src/opencode/setup.ts, con 127.0.0.1:<puerto> de chimp serve-api (GET /v1/models). `origin` tiene que
 * ser http(s) a una dirección loopback LITERAL (127.0.0.0/8, ::1; nunca "localhost" ni otro nombre del DNS), sin
 * credenciales ni ruta: si no, lanza EgressDenied al crearla. Cada petición tiene que ir a ese mismo origen (otro puerto,
 * otra dirección loopback u otro esquema se niega), sin credenciales en la URL ni opciones de fetch fuera de INIT_KEYS, y
 * sin redirecciones (redirect "error"). No depende del nivel de privacidad: nada sale de la máquina en esta petición (lo
 * que el trabajador mande después lo decide quien lo arranca), y el interrupt o la respuesta a un permiso tienen que llegar
 * aunque el proyecto pase a local a media tarea. Puede llevar Authorization (el Basic con la contraseña aleatoria del
 * servidor; en el log va como [REDACTED]). El cuerpo, si lo hay, es JSON y se redacta valor por valor como el de llm (el
 * trabajador reenvía los prompts a un modelo); una llave cargada en la URL o en un encabezado se niega.
 */
export function createLoopbackEgress(origin: string, ctx: LoopbackContext): LoopbackEgress {
  let o: URL
  try {
    o = new URL(origin)
  } catch {
    throw new EgressDenied("the loopback origin is not a URL")
  }
  const oh = normalizeHost(o.hostname)
  if ((o.protocol !== "http:" && o.protocol !== "https:") || o.username || o.password || !isIpLiteral(oh) || !isLoopbackHost(oh) || origin.replace(/\/$/, "") !== o.origin)
    throw new EgressDenied(`the loopback origin must be http(s)://<literal loopback address>:<port> with no path (got ${o.protocol}//${o.host})`)
  const bound = o.origin
  const log = (line: string) => {
    if (ctx.log) ctx.log(redactSecrets(line, ctx.secretValues()).text)
  }
  return async (raw, init0) => {
    let url: URL
    try {
      url = new URL(raw)
    } catch {
      throw new EgressDenied("invalid URL")
    }
    if (url.username || url.password) throw new EgressDenied("URLs with credentials are not allowed")
    if (url.origin !== bound) throw new EgressDenied(`loopback requests only go to ${bound} (the opencode server chimp started), not ${url.protocol}//${url.host}`)
    let init = cleanInit(init0)
    const values = ctx.secretValues().filter((v) => v.length >= PROVIDER_LOADED_MIN_CHARS)
    const carried = [raw, url.href, ...[...new Headers(init.headers)].map(([, v]) => v)]
    if (values.some((v) => carried.some((s) => s.includes(v)))) throw new EgressDenied("the request carries a loaded API key")
    if (init.body !== undefined && init.body !== null) {
      if (typeof init.body !== "string" || !isJson(init.body)) throw new EgressDenied("loopback request bodies must be JSON text (keys are redacted in each text value)")
      const r = redactJsonText(init.body, ctx.secretValues(), 0)
      if (r.count > 0) log(`egress: redacted ${r.count} secret(s) in a loopback request`)
      init = { ...init, body: r.text }
    }
    init = { ...init, redirect: "error" }
    log(`egress loopback ${init.method ?? "GET"} ${redactUrl(url)} ${JSON.stringify(redactHeaders(init.headers))}`)
    // se busca en cada llamada (no al cargar el módulo): las pruebas espían globalThis.fetch
    const f = ctx.fetchImpl ?? globalThis.fetch
    try {
      return await f(url.toString(), init)
    } catch (e) {
      throw scrubError(e, url, ctx.secretValues())
    }
  }
}
