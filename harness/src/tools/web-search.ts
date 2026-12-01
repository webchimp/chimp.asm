// web_search (tarea WS): busca en la web y devuelve títulos, URLs y fragmentos; para leer un resultado, web_fetch. Todo pasa
// por la salida única (net/egress.ts, propósito web_search): nivel de privacidad (negado en local salvo web.inLocal), solo
// https, sin direcciones privadas. Buscador (config web.search.provider): "auto" = Brave si hay llave de Brave, si no
// DuckDuckGo; "brave" exige la llave; "duckduckgo" nunca usa la llave. Si Brave no está disponible (429, 5xx o la red) se
// intenta UNA vez con DuckDuckGo y la salida lo dice ("duckduckgo, brave unavailable"). La llave de Brave solo viaja a
// api.search.brave.com (egress lo exige) y nunca aparece en la salida ni en los errores.
// Sin consentimiento por buscador: lo único que sale es la consulta (el nivel ya decide si hay web). Permiso: la regla
// "web_search" (sin forma por host); sin regla, el diálogo pregunta con "search: <consulta>", como web_fetch, que tampoco
// se auto-permite. En el modo plan se permite (solo lee).
// La salida empieza con WEB_HEADER (contenido no confiable) y lista los resultados sin repetidos, con URLs http(s).
import { EgressDenied, type Egress } from "../net/egress"
import { searchBrave } from "../search/brave"
import { dedupe, SearchError, type SearchResult } from "../search/common"
import { searchDuckDuckGo } from "../search/duckduckgo"
import type { SearchProvider } from "../config-sections"
import { ToolError, type Tool, type ToolContext } from "./types"
import { int, str } from "./util"
import { TooLarge, WEB_HEADER, WEB_TIMEOUT_MS } from "./web-fetch"

export const SEARCH_QUERY_MAX = 400
export const SEARCH_MAX_RESULTS = 20
export const SEARCH_DEFAULTS: { provider: SearchProvider; maxResults: number } = { provider: "auto", maxResults: 8 }

/** La consulta en una línea (sin caracteres de control ni espacios repetidos), de 1 a 400 caracteres. */
function parseQuery(a: Record<string, unknown>): string {
  const q = str(a, "query").replace(/[\u0000-\u001f\u007f\s]+/g, " ").trim()
  if (q.length === 0 || q.length > SEARCH_QUERY_MAX) throw new ToolError(`query must have 1 to ${SEARCH_QUERY_MAX} characters`)
  return q
}

function format(query: string, label: string, list: SearchResult[]): string {
  const lines = [WEB_HEADER, `Results for ${JSON.stringify(query)} (${label}):`]
  if (list.length === 0) lines.push("No results.")
  list.forEach((r, i) => {
    lines.push(`${i + 1}. ${r.title || r.url}`, `   ${r.url}`)
    if (r.snippet) lines.push(`   ${r.snippet}`)
  })
  return lines.join("\n")
}

export function makeWebSearchTool(o: {
  egress: Egress
  /** La llave de Brave cargada (secrets.ts), o undefined. */
  braveKey: () => string | undefined
  /** config web.search. */
  settings: () => { provider: SearchProvider; maxResults: number }
  timeoutMs?: number
}): Tool {
  const timeoutMs = o.timeoutMs ?? WEB_TIMEOUT_MS
  const defaultMax = Math.max(1, Math.min(SEARCH_MAX_RESULTS, o.settings().maxResults))
  return {
    spec: {
      name: "web_search",
      description: "Search the web. Returns titles, URLs and snippets; open a result with web_fetch to read it.",
      parameters: {
        type: "object",
        properties: {
          query: { type: "string", description: `Search terms (1-${SEARCH_QUERY_MAX} characters).` },
          max_results: { type: "integer", description: `Number of results, 1-${SEARCH_MAX_RESULTS} (default ${defaultMax}).` },
        },
        required: ["query"],
      },
    },
    // la versión corta no repite "no confiable": la regla del prompt y WEB_HEADER ya lo dicen
    short: { description: "Search the web: titles, URLs, snippets.", params: { query: "Search terms.", max_results: "Max results (1-20)." } },
    kind: "exec",
    icon: "⌕",
    summary: (a) => str(a, "query"),
    paths: () => [],
    async preview(a, ctx: ToolContext) {
      return { kind: "command", command: `search: ${parseQuery(a)}`, cwd: ctx.cwd }
    },
    async run(a, ctx) {
      const query = parseQuery(a)
      const settings = o.settings()
      const max = Math.max(1, Math.min(SEARCH_MAX_RESULTS, int(a, "max_results", defaultMax)))
      const key = o.braveKey()
      const brave = settings.provider === "brave" || (settings.provider === "auto" && key !== undefined && key !== "")
      const ac = new AbortController()
      let timedOut = false
      const timer = setTimeout(() => {
        timedOut = true
        ac.abort()
      }, timeoutMs)
      const onAbort = () => ac.abort()
      if (ctx.signal.aborted) ac.abort()
      else ctx.signal.addEventListener("abort", onAbort, { once: true })
      try {
        let label = "duckduckgo"
        let results: SearchResult[]
        if (brave) {
          if (!key) throw new SearchError('no Brave key: set one with chimp --set-key brave, or set "web.search.provider" to "auto" or "duckduckgo"')
          try {
            results = await searchBrave(o.egress, key, query, max, ac.signal)
            label = "brave"
          } catch (e) {
            if (!(e instanceof SearchError) || !e.fallback) throw e
            // una sola vez, y la etiqueta lo dice: la consulta fue a DuckDuckGo
            try {
              results = await searchDuckDuckGo(o.egress, query, ac.signal)
            } catch (e2) {
              if (e2 instanceof SearchError || e2 instanceof EgressDenied) throw new SearchError(`${e.message}; DuckDuckGo: ${e2.message}`)
              throw e2
            }
            label = "duckduckgo, brave unavailable"
          }
        } else results = await searchDuckDuckGo(o.egress, query, ac.signal)
        return { ok: true, output: format(query, label, dedupe(results, max)) }
      } catch (e) {
        const msg =
          e instanceof EgressDenied || e instanceof SearchError
            ? e.message
            : e instanceof TooLarge
              ? "the search response is too large"
              : timedOut
                ? `no response within ${timeoutMs >= 1000 ? `${Math.round(timeoutMs / 1000)} s` : `${timeoutMs} ms`}`
                : ctx.signal.aborted
                  ? "interrupted by the user"
                  : `the search failed (${e instanceof Error ? e.message : String(e)})`
        return { ok: false, output: `Error: ${msg}` }
      } finally {
        clearTimeout(timer)
        ctx.signal.removeEventListener("abort", onAbort)
      }
    },
  }
}
