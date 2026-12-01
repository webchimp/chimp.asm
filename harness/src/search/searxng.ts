// SearXNG del usuario para web_search (tarea WS2): GET <base>/search?q=…&format=json a la instancia de
// web.search.searxng (config del usuario; nunca de un archivo del proyecto) por la salida única (net/egress.ts, propósito
// web_search con `searxng: true`: solo al origen exacto configurado, el único al que se permite http y una dirección
// loopback o privada, y con redirect "error"). Los resultados salen de results[].{title,url,content}. Errores: 403 =
// la instancia no tiene el formato json activo; 429 = su limitador; 5xx o la red = no disponible; sin resultados y con
// unresponsive_engines = sus buscadores no contestaron (en la cadena "auto" se pasa al siguiente y se dice).
import type { Egress } from "../net/egress"
import { cleanText, cleanTitle, httpFailure, readBody, SearchError, type SearchResult } from "./common"

export const SEARXNG_NO_JSON = 'SearXNG refused format=json (add "json" to search.formats in its settings.yml)'
export const SEARXNG_MISSING = 'no SearXNG instance: set "web.search.searxng" to its base URL, or set "web.search.provider" to "auto"'

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v)

/** <base>/search?q=…&format=json (la ruta de la base se conserva: "http://host/searx" → "http://host/searx/search"). */
export function searxngUrl(base: string, query: string): string {
  const u = new URL(base)
  u.pathname = `${u.pathname.replace(/\/+$/, "")}/search`
  u.search = ""
  u.hash = ""
  u.searchParams.set("q", query)
  u.searchParams.set("format", "json")
  return u.toString()
}

/** Los resultados de una respuesta JSON de SearXNG y los nombres de sus buscadores que no contestaron. */
export function parseSearxng(data: unknown): { results: SearchResult[]; unresponsive: string[] } {
  const list = isObj(data) && Array.isArray(data.results) ? data.results : []
  const results: SearchResult[] = []
  for (const r of list) {
    if (!isObj(r) || typeof r.url !== "string") continue
    results.push({ title: cleanTitle(typeof r.title === "string" ? r.title : ""), url: r.url, snippet: cleanText(typeof r.content === "string" ? r.content : "") })
  }
  const un = isObj(data) && Array.isArray(data.unresponsive_engines) ? data.unresponsive_engines : []
  const unresponsive = un.map((e) => (Array.isArray(e) ? e[0] : e)).filter((e): e is string => typeof e === "string").map((e) => cleanTitle(e))
  return { results, unresponsive }
}

export async function searchSearxng(egress: Egress, base: string, query: string, signal: AbortSignal): Promise<SearchResult[]> {
  if (!base) throw new SearchError(SEARXNG_MISSING, "not configured")
  const res = await egress(
    { url: searxngUrl(base, query), init: { method: "GET", headers: { accept: "application/json", "accept-language": "en-US,en;q=0.9,es;q=0.8" }, signal }, searxng: true },
    "web_search",
  )
  if (!res.ok) await res.body?.cancel().catch(() => {})
  if (res.status === 403) throw new SearchError(SEARXNG_NO_JSON, "json disabled")
  if (!res.ok) throw httpFailure("SearXNG", res.status)
  let data: unknown
  try {
    data = JSON.parse(await readBody(res))
  } catch (e) {
    if (e instanceof SyntaxError) throw new SearchError("SearXNG returned an answer that is not JSON", "bad answer")
    throw e
  }
  const { results, unresponsive } = parseSearxng(data)
  if (results.length === 0 && unresponsive.length > 0) throw new SearchError(`SearXNG: its engines did not answer (${[...new Set(unresponsive)].slice(0, 6).join(", ")})`, "engines failed")
  return results
}
