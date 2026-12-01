// Lo común de los buscadores de web_search (tarea WS): el resultado, el error con un mensaje para el modelo, la limpieza
// de títulos y fragmentos (sin etiquetas, entidades decodificadas, una sola línea) y la URL normalizada para quitar
// repetidos. Nada de aquí abre conexiones: la red solo pasa por net/egress.ts.
import { decodeEntities } from "../tools/html-text"
import { readCapped } from "../tools/web-fetch"

export interface SearchResult {
  title: string
  url: string
  snippet: string
}

/**
 * Un error de búsqueda con un mensaje para el modelo (nunca lleva la llave). `fallback`: Brave no está disponible por
 * ahora (429, 5xx o la red) y se puede intentar una vez con DuckDuckGo.
 */
export class SearchError extends Error {
  constructor(
    message: string,
    readonly fallback = false,
  ) {
    super(message)
  }
}

/** Tope de la respuesta de un buscador (una página de resultados de DuckDuckGo pesa ~30 KB; la de Brave, menos). */
export const SEARCH_MAX_BYTES = 2 * 1024 * 1024
export const SNIPPET_MAX_CHARS = 300
const TITLE_MAX_CHARS = 200

/** El cuerpo como texto UTF-8, hasta SEARCH_MAX_BYTES (si pasa, TooLarge de web-fetch.ts). */
export async function readBody(res: Response): Promise<string> {
  return new TextDecoder().decode(await readCapped(res, SEARCH_MAX_BYTES))
}

const clip = (s: string, max: number) => (s.length > max ? `${s.slice(0, max - 1).trimEnd()}…` : s)

/**
 * Texto de una línea a partir de HTML: las etiquetas de texto (b, strong, em…) se quitan sin espacio, las demás valen un
 * espacio; luego las entidades, los caracteres de control y los espacios repetidos.
 */
export function cleanText(html: string, max = SNIPPET_MAX_CHARS): string {
  const text = decodeEntities(html.replace(/<\/?(?:b|strong|em|i|u|mark|span|a|small|code|wbr)\b[^>]*>/gi, "").replace(/<[^>]*>/g, " "))
  return clip(text.replace(/[\u0000-\u001f\u007f \s]+/g, " ").trim(), max)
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
