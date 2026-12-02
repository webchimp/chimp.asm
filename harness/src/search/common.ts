// Lo común de los buscadores de web_search (tareas WS y WS2): el resultado, el error con un mensaje para el modelo, la
// cadena de buscadores, la limpieza de títulos y fragmentos (sin etiquetas, entidades decodificadas, una sola línea), la
// URL normalizada para quitar repetidos y la lectura simple de HTML (atributos y elementos por clase) que comparten
// DuckDuckGo y Mojeek. Nada de aquí abre conexiones: la red solo pasa por net/egress.ts.
// Tarea B3: las fuentes especializadas (Wikipedia, Stack Exchange, GitHub) comparten el cuerpo JSON (con gzip
// descomprimido aquí si fetch no lo hizo, con el mismo tope), los encabezados de una API y el límite de peticiones.
import type { SearchProvider } from "../config-sections"
import { decodeEntities } from "../tools/html-text"
import { readCapped, TooLarge, USER_AGENT } from "../tools/web-fetch"

export interface SearchResult {
  title: string
  url: string
  snippet: string
}

/** Los buscadores, en el orden de la cadena "auto". */
export type SearchEngine = "searxng" | "brave" | "duckduckgo" | "mojeek"

/** De dónde busca web_search (tarea B3): la web (la cadena de buscadores) o una API pública sin llave. */
export type SearchSource = "web" | "wikipedia" | "stackoverflow" | "github"
export const SEARCH_SOURCES: readonly SearchSource[] = ["web", "wikipedia", "stackoverflow", "github"]

/** Lo que contesta una fuente especializada: los resultados y notas breves para el final de la salida (cuota, lo saltado). */
export interface SourceAnswer {
  results: SearchResult[]
  notes: string[]
}

/** Los encabezados de las APIs (Wikipedia y GitHub piden un agente que diga quién es); nunca una llave. */
export const API_HEADERS: Readonly<Record<string, string>> = Object.freeze({ "user-agent": USER_AGENT, accept: "application/json" })

/**
 * Un error de búsqueda con un mensaje para el modelo (nunca lleva la llave). `short`: el motivo en pocas palabras para la
 * etiqueta de la salida cuando otro buscador contestó ("blocked", "rate limited", "unavailable"…).
 */
export class SearchError extends Error {
  constructor(
    message: string,
    readonly short = "failed",
  ) {
    super(message)
  }
}

/** 429, 5xx u otro código sin resultados: el error de `name` (p. ej. "Mojeek") con su motivo corto. */
export function httpFailure(name: string, status: number): SearchError {
  if (status === 429) return new SearchError(`${name} rate limit, try again later`, "rate limited")
  if (status >= 500) return new SearchError(`${name} is unavailable (HTTP ${status})`, "unavailable")
  return new SearchError(`${name} answered HTTP ${status}`, `HTTP ${status}`)
}

/**
 * La cadena de buscadores: un proveedor explícito es solo ese; "auto" = SearXNG (si está configurado) → Brave (si hay
 * llave) → DuckDuckGo → Mojeek. La herramienta intenta cada uno a lo más una vez, en orden.
 */
export function searchChain(s: { provider: SearchProvider; searxng: string }, braveKey: boolean): SearchEngine[] {
  if (s.provider !== "auto") return [s.provider]
  return [...(s.searxng ? (["searxng"] as const) : []), ...(braveKey ? (["brave"] as const) : []), "duckduckgo", "mojeek"]
}

/** Tope de la respuesta de un buscador (una página de resultados de DuckDuckGo pesa ~30 KB; la de Brave, menos). */
export const SEARCH_MAX_BYTES = 2 * 1024 * 1024
export const SNIPPET_MAX_CHARS = 300
const TITLE_MAX_CHARS = 200

/** El cuerpo como texto UTF-8, hasta SEARCH_MAX_BYTES (si pasa, TooLarge de web-fetch.ts). */
export async function readBody(res: Response): Promise<string> {
  return new TextDecoder().decode(await readCapped(res, SEARCH_MAX_BYTES))
}

/**
 * El cuerpo JSON de una API, hasta SEARCH_MAX_BYTES. fetch descomprime solo; si aun así llega gzip (Stack Exchange
 * siempre comprime), se descomprime aquí y el tope vale para lo descomprimido (una bomba de gzip = TooLarge). Un cuerpo
 * que no es JSON = SearchError de `name`.
 */
export async function readJson(res: Response, name: string): Promise<unknown> {
  let bytes = await readCapped(res, SEARCH_MAX_BYTES)
  if (bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b) {
    try {
      bytes = await readCapped(new Response(new Blob([new Uint8Array(bytes)]).stream().pipeThrough(new DecompressionStream("gzip"))), SEARCH_MAX_BYTES)
    } catch (e) {
      if (e instanceof TooLarge) throw e
      throw new SearchError(`${name} returned a damaged gzip answer`, "bad answer")
    }
  }
  try {
    return JSON.parse(new TextDecoder().decode(bytes))
  } catch {
    throw new SearchError(`${name} returned an answer that is not JSON`, "bad answer")
  }
}

/** 12345 → "12.3k", 1500000 → "1.5M" (estrellas de GitHub). */
export function compactCount(n: number): string {
  const short = (v: number, unit: string) => `${(Math.round(v * 10) / 10).toString()}${unit}`
  if (n >= 999_950) return short(n / 1_000_000, "M")
  if (n >= 1000) return short(n / 1000, "k")
  return String(n)
}

/** Una espera para el modelo: "6 s", "15 min", "11 h". */
export function waitText(ms: number): string {
  const s = Math.max(1, Math.ceil(ms / 1000))
  if (s < 120) return `${s} s`
  if (s < 2 * 3600) return `${Math.ceil(s / 60)} min`
  return `${Math.ceil(s / 3600)} h`
}

/**
 * Un límite de peticiones en memoria (tarea B3): a lo más `perWindow` en `windowMs` (ventana deslizante) y, además, un
 * bloqueo que pone el servidor (reset, retry-after, backoff). wait() = los milisegundos que faltan (0: se puede mandar).
 */
export class RateGate {
  private stamps: number[] = []
  private until = 0
  constructor(
    private readonly perWindow: number,
    private readonly windowMs: number,
    private readonly now: () => number = Date.now,
  ) {}
  wait(): number {
    const t = this.now()
    this.stamps = this.stamps.filter((s) => t - s < this.windowMs)
    const window = this.stamps.length >= this.perWindow ? this.stamps[0]! + this.windowMs - t : 0
    return Math.max(0, this.until - t, window)
  }
  /** Una petición sale ahora. */
  take(): void {
    this.stamps.push(this.now())
  }
  /** El servidor pidió esperar hasta `t` (ms); un bloqueo más corto no acorta el que ya hay. */
  blockUntil(t: number): void {
    this.until = Math.max(this.until, t)
  }
}

/** Los encabezados de un navegador común: las versiones HTML de DuckDuckGo y Mojeek bloquean a los agentes que no se le parecen. */
export const BROWSER_HEADERS: Readonly<Record<string, string>> = Object.freeze({
  "user-agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  accept: "text/html,application/xhtml+xml;q=0.9,*/*;q=0.8",
  "accept-language": "en-US,en;q=0.9,es;q=0.8",
})

const clip = (s: string, max: number) => (s.length > max ? `${s.slice(0, max - 1).trimEnd()}…` : s)

/**
 * Texto de una línea a partir de HTML: las etiquetas de texto (b, strong, em…) se quitan sin espacio, las demás valen un
 * espacio; luego las entidades, los caracteres de control y los espacios repetidos.
 */
export function cleanText(html0: string, max = SNIPPET_MAX_CHARS): string {
  // tarea B3: con muchos "<" sin cerrar, [^>]* costaba O(n²) (un cuerpo hostil de 64 KiB bloqueaba segundos el proceso,
  // sin que el Esc ni el tope de tiempo lo cortaran). Dos defensas: las etiquetas no cruzan otro "<" ([^<>]*: lineal) y
  // la entrada se recorta a 4× el máximo (basta para el texto que queda); una etiqueta que el recorte dejó abierta al
  // final se quita.
  const html = html0.length > max * 4 ? html0.slice(0, max * 4).replace(/<[^<>]*$/, "") : html0
  const text = decodeEntities(html.replace(/<\/?(?:b|strong|em|i|u|mark|span|a|small|code|wbr)\b[^<>]*>/gi, "").replace(/<[^<>]*>/g, " "))
  return clip(text.replace(/[\u0000-\u001f\u007f \s]+/g, " ").trim(), max)
}

export const cleanTitle = (html: string) => cleanText(html, TITLE_MAX_CHARS)

/** La URL de un resultado (sin fragmento) y su clave para los repetidos (además sin la diagonal final); null si no es http(s). */
export function resultUrl(raw: string): { url: string; key: string } | null {
  let u: URL
  try {
    u = new URL(raw.trim())
  } catch {
    return null
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return null
  u.hash = ""
  return { url: u.toString(), key: `${u.protocol}//${u.host}${u.pathname.replace(/\/+$/, "")}${u.search}` }
}

/** Los primeros `max` resultados con URL http(s), sin repetidos (misma URL salvo fragmento y diagonal final). */
export function dedupe(results: SearchResult[], max: number): SearchResult[] {
  const seen = new Set<string>()
  const out: SearchResult[] = []
  for (const r of results) {
    const u = resultUrl(r.url)
    if (u === null || seen.has(u.key)) continue
    seen.add(u.key)
    out.push({ ...r, url: u.url })
    if (out.length >= max) break
  }
  return out
}

// ---- lectura simple de HTML (cadenas y expresiones simples, sin dependencias) ----

/** Tope del contenido de un enlace o fragmento (evita recorrer el resto de la página por una etiqueta sin cerrar). */
const INNER_MAX = 8000

/** Valor de un atributo de una etiqueta (comillas dobles, simples o sin comillas), sin decodificar. */
export function attr(tag: string, name: string): string | null {
  const m = new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'>]+))`, "i").exec(tag)
  return m ? (m[1] ?? m[2] ?? m[3] ?? "") : null
}

export const classes = (tag: string): string[] => (attr(tag, "class") ?? "").split(/\s+/).filter((c) => c !== "")

/** El contenido de un elemento `tag` cuya etiqueta de apertura termina en `from` (hasta su cierre o INNER_MAX caracteres). */
function innerFrom(html: string, from: number, tag: string): string {
  const rest = html.slice(from, from + INNER_MAX)
  const close = new RegExp(`</${tag}\\s*>`, "i").exec(rest)
  return close ? rest.slice(0, close.index) : rest
}

/** El primer elemento `tags` (p. ej. "a" o "a|div|td") con la clase `cls` en `html`: la etiqueta de apertura y su contenido. */
export function byClass(html: string, tags: string, cls: string): { open: string; inner: string } | null {
  for (const m of html.matchAll(new RegExp(`<(${tags})\\b[^>]*>`, "gi"))) {
    if (!classes(m[0]).includes(cls)) continue
    return { open: m[0], inner: innerFrom(html, m.index + m[0].length, m[1]!) }
  }
  return null
}

/** El primer elemento `tag` de `html` (cualquier clase): la etiqueta de apertura y su contenido. */
export function firstTag(html: string, tag: string): { open: string; inner: string } | null {
  const m = new RegExp(`<${tag}\\b[^>]*>`, "i").exec(html)
  return m ? { open: m[0], inner: innerFrom(html, m.index + m[0].length, tag) } : null
}
