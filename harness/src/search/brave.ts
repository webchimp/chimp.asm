// Brave Search (con llave) para web_search (tarea WS): GET a la API web por la salida única (net/egress.ts, propósito
// web_search con el proveedor SEARCH_PROVIDER: la llave solo viaja en x-subscription-token, solo a api.search.brave.com
// por https y sin redirecciones). Los resultados salen de web.results[].{title,url,description} (sin etiquetas ni
// entidades). Errores: 401/403 = llave rechazada; 429, 5xx o una falla de la red = Brave no disponible por ahora (la
// herramienta intenta una vez con DuckDuckGo y lo dice). Ningún mensaje lleva la llave.
import { EgressDenied, SEARCH_PROVIDER, type Egress } from "../net/egress"
import { cleanText, cleanTitle, readBody, SearchError, type SearchResult } from "./common"

export const BRAVE_URL = `https://${SEARCH_PROVIDER.host}/res/v1/web/search`
export const BRAVE_REJECTED = "Brave key rejected (chimp --set-key brave)"
export const BRAVE_RATE_LIMIT = "Brave rate limit; try again later"

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v)

/** Los resultados de una respuesta de la API web de Brave (lo que no tiene la forma esperada se salta). */
export function parseBrave(data: unknown): SearchResult[] {
  const web = isObj(data) ? data.web : undefined
  const results = isObj(web) ? web.results : undefined
  if (!Array.isArray(results)) return []
  const out: SearchResult[] = []
  for (const r of results) {
    if (!isObj(r) || typeof r.url !== "string") continue
    out.push({ title: cleanTitle(typeof r.title === "string" ? r.title : ""), url: r.url, snippet: cleanText(typeof r.description === "string" ? r.description : "") })
  }
  return out
}

export async function searchBrave(egress: Egress, key: string, query: string, count: number, signal: AbortSignal): Promise<SearchResult[]> {
  const url = new URL(BRAVE_URL)
  url.searchParams.set("q", query)
  url.searchParams.set("count", String(count))
  let res: Response
  try {
    res = await egress({ url: url.toString(), init: { method: "GET", headers: { accept: "application/json", "x-subscription-token": key }, signal }, provider: SEARCH_PROVIDER }, "web_search")
  } catch (e) {
    // negada por la política, interrumpida o vencida: tal cual (DuckDuckGo no cambiaría nada); la red: no disponible
    if (e instanceof EgressDenied || signal.aborted) throw e
    throw new SearchError(`Brave is unavailable (${e instanceof Error ? e.message : String(e)})`, true)
  }
  if (!res.ok) await res.body?.cancel().catch(() => {})
  if (res.status === 401 || res.status === 403) throw new SearchError(BRAVE_REJECTED)
  if (res.status === 429) throw new SearchError(BRAVE_RATE_LIMIT, true)
  if (res.status >= 500) throw new SearchError(`Brave is unavailable (HTTP ${res.status})`, true)
  if (!res.ok) throw new SearchError(`Brave answered HTTP ${res.status}`)
  let data: unknown
  try {
    data = JSON.parse(await readBody(res))
  } catch (e) {
    if (e instanceof SyntaxError) throw new SearchError("Brave returned an answer that is not JSON")
    throw e
  }
  return parseBrave(data)
}
