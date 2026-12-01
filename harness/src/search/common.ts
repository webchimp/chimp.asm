// Lo común de los buscadores de web_search (tareas WS y WS2): el resultado, el error con un mensaje para el modelo, la
// cadena de buscadores, la limpieza de títulos y fragmentos (sin etiquetas, entidades decodificadas, una sola línea), la
// URL normalizada para quitar repetidos y la lectura simple de HTML (atributos y elementos por clase) que comparten
// DuckDuckGo y Mojeek. Nada de aquí abre conexiones: la red solo pasa por net/egress.ts.
import type { SearchProvider } from "../config-sections"
import { decodeEntities } from "../tools/html-text"
import { readCapped } from "../tools/web-fetch"

export interface SearchResult {
  title: string
  url: string
  snippet: string
}

/** Los buscadores, en el orden de la cadena "auto". */
export type SearchEngine = "searxng" | "brave" | "duckduckgo" | "mojeek"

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
export function cleanText(html: string, max = SNIPPET_MAX_CHARS): string {
  const text = decodeEntities(html.replace(/<\/?(?:b|strong|em|i|u|mark|span|a|small|code|wbr)\b[^>]*>/gi, "").replace(/<[^>]*>/g, " "))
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
