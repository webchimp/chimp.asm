// web_search (tareas WS y WS2): busca en la web y devuelve títulos, URLs y fragmentos; para leer un resultado, web_fetch.
// Todo pasa por la salida única (net/egress.ts, propósito web_search): nivel de privacidad (negado en local salvo
// web.inLocal), https y sin direcciones privadas (salvo el origen exacto del SearXNG que configuró el usuario).
// Buscador (config web.search.provider): "auto" = la cadena SearXNG (si web.search.searxng) → Brave (si hay llave) →
// DuckDuckGo → Mojeek; cada falla (bloqueo, la red, 429/5xx, una llave rechazada, sin respuesta a tiempo) pasa al
// siguiente, a lo más un intento por buscador, y la salida dice quién contestó y a quién se saltó
// ("mojeek; duckduckgo blocked"). Un proveedor explícito ("duckduckgo" | "mojeek" | "brave" | "searxng") usa solo ese
// (error si no sirve). Una negación de egress (el nivel) o la interrupción del usuario detienen la cadena. La llave de
// Brave solo viaja a api.search.brave.com (egress lo exige) y nunca aparece en la salida ni en los errores.
// Sin consentimiento por buscador: lo único que sale es la consulta (el nivel ya decide si hay web). Permiso: la regla
// "web_search" (sin forma por host); sin regla, el diálogo pregunta con "search: <consulta>", como web_fetch, que tampoco
// se auto-permite. En el modo plan se permite (solo lee). Los nombres de los buscadores viven en la config, no en la
// descripción de la herramienta (el presupuesto del preámbulo local).
// La salida empieza con WEB_HEADER (contenido no confiable) y lista los resultados sin repetidos, con URLs http(s).
import { EgressDenied, type Egress } from "../net/egress"
import { searchBrave } from "../search/brave"
import { dedupe, SearchError, searchChain, type SearchEngine, type SearchResult } from "../search/common"
import { searchDuckDuckGo } from "../search/duckduckgo"
import { searchMojeek } from "../search/mojeek"
import { searchSearxng } from "../search/searxng"
import type { SearchProvider } from "../config-sections"
import { ToolError, type Tool, type ToolContext } from "./types"
import { int, str } from "./util"
import { TooLarge, WEB_HEADER, WEB_TIMEOUT_MS } from "./web-fetch"

export const SEARCH_QUERY_MAX = 400
export const SEARCH_MAX_RESULTS = 20
export type SearchSettings = { provider: SearchProvider; maxResults: number; searxng: string }
export const SEARCH_DEFAULTS: SearchSettings = { provider: "auto", maxResults: 8, searxng: "" }
/** Lo que se sugiere cuando los buscadores sin llave bloquean. */
export const SEARCH_HINT = 'for reliable search set a Brave key (chimp --set-key brave) or a SearXNG instance ("web.search.searxng")'

const ENGINE_NAMES: Record<SearchEngine, string> = { searxng: "SearXNG", brave: "Brave", duckduckgo: "DuckDuckGo", mojeek: "Mojeek" }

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

const seconds = (ms: number) => (ms >= 1000 ? `${Math.round(ms / 1000)} s` : `${ms} ms`)

export function makeWebSearchTool(o: {
  egress: Egress
  /** La llave de Brave cargada (secrets.ts), o undefined. */
  braveKey: () => string | undefined
  /** config web.search (la del usuario). */
  settings: () => SearchSettings
  /** Tope de cada intento (un buscador de la cadena). */
  timeoutMs?: number
}): Tool {
  const timeoutMs = o.timeoutMs ?? WEB_TIMEOUT_MS
  const defaultMax = Math.max(1, Math.min(SEARCH_MAX_RESULTS, o.settings().maxResults))

  /** Un intento con un buscador, con su propio tope de tiempo; un tope vencido, un cuerpo enorme o la red = SearchError. */
  const attempt = async (engine: SearchEngine, query: string, max: number, key: string | undefined, settings: SearchSettings, user: AbortSignal): Promise<SearchResult[]> => {
    const ac = new AbortController()
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      ac.abort()
    }, timeoutMs)
    const onAbort = () => ac.abort()
    if (user.aborted) ac.abort()
    else user.addEventListener("abort", onAbort, { once: true })
    try {
      switch (engine) {
        case "searxng":
          return await searchSearxng(o.egress, settings.searxng, query, ac.signal)
        case "brave":
          if (!key) throw new SearchError('no Brave key: set one with chimp --set-key brave, or set "web.search.provider" to "auto"', "no key")
          return await searchBrave(o.egress, key, query, max, ac.signal)
        case "duckduckgo":
          return await searchDuckDuckGo(o.egress, query, ac.signal)
        case "mojeek":
          return await searchMojeek(o.egress, query, ac.signal)
      }
    } catch (e) {
      if (e instanceof EgressDenied || user.aborted) throw e
      if (timedOut) throw new SearchError(`no response within ${seconds(timeoutMs)}`, "timed out")
      if (e instanceof SearchError) throw e
      if (e instanceof TooLarge) throw new SearchError("the search response is too large", "too large")
      throw new SearchError(`${ENGINE_NAMES[engine]} is unavailable (${e instanceof Error ? e.message : String(e)})`, "unavailable")
    } finally {
      clearTimeout(timer)
      user.removeEventListener("abort", onAbort)
    }
  }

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
      const chain = searchChain(settings, key !== undefined && key !== "")
      const failed: { engine: SearchEngine; error: SearchError }[] = []
      try {
        for (const engine of chain) {
          try {
            const results = await attempt(engine, query, max, key, settings, ctx.signal)
            // quién contestó y, si hubo, a quién se saltó y por qué ("mojeek; duckduckgo blocked")
            const label = failed.length === 0 ? engine : `${engine}; ${failed.map((f) => `${f.engine} ${f.error.short}`).join(", ")}`
            return { ok: true, output: format(query, label, dedupe(results, max)) }
          } catch (e) {
            if (!(e instanceof SearchError) || ctx.signal.aborted) throw e
            failed.push({ engine, error: e })
          }
        }
        const blocked = failed.some((f) => f.error.short === "blocked" || f.error.short === "rate limited")
        const hint = blocked && !chain.includes("brave") && !chain.includes("searxng") ? `; ${SEARCH_HINT}` : ""
        const msg = failed.length === 1 ? failed[0]!.error.message : `all search engines failed: ${failed.map((f) => `${f.engine}: ${f.error.message}`).join(" · ")}`
        return { ok: false, output: `Error: ${msg}${hint}` }
      } catch (e) {
        const msg =
          e instanceof EgressDenied
            ? e.message
            : ctx.signal.aborted
              ? "interrupted by the user"
              : `the search failed (${e instanceof Error ? e.message : String(e)})`
        return { ok: false, output: `Error: ${msg}` }
      }
    },
  }
}
