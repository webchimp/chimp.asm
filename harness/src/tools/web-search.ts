// web_search (tareas WS y WS2): busca en la web y devuelve títulos, URLs y fragmentos; para leer un resultado, web_fetch.
// Todo pasa por la salida única (net/egress.ts, propósito web_search): nivel de privacidad (negado en local salvo
// web.inLocal), https y sin direcciones privadas (salvo el origen exacto del SearXNG que configuró el usuario).
// Buscador (config web.search.provider): "auto" = la cadena SearXNG (si web.search.searxng) → Brave (si hay llave) →
// DuckDuckGo → Mojeek; cada falla (bloqueo, la red, 429/5xx, una llave rechazada, sin respuesta a tiempo) pasa al
// siguiente, a lo más un intento por buscador, y la salida dice quién contestó y a quién se saltó
// ("mojeek; duckduckgo blocked"). Un proveedor explícito ("duckduckgo" | "mojeek" | "brave" | "searxng") usa solo ese
// (error si no sirve). Una negación de egress (el nivel) o la interrupción del usuario detienen la cadena. La llave de
// Brave solo viaja a api.search.brave.com (egress lo exige) y nunca aparece en la salida ni en los errores.
// Fuentes especializadas (tarea B3, parámetro opcional `source`, "web" por omisión = la cadena): "wikipedia" (API de
// MediaWiki en/es, `lang` o el idioma de la consulta), "stackoverflow" (API de Stack Exchange) y "github" (búsqueda de
// repositorios e issues). Son APIs públicas sin llave que salen por egress igual que DuckDuckGo y Mojeek (mismo nivel,
// https, direcciones privadas, redirecciones revalidadas; nunca una llave: tampoco GITHUB_TOKEN). Una sola fuente, un
// intento (con el mismo tope de tiempo), sin pasar a la cadena web. Sus límites (backoff y cuota diaria de Stack
// Exchange, 10 por minuto de GitHub) se llevan en memoria por corrida: lo que no cabe falla sin mandar nada.
// `source` y `lang` solo los ven las sesiones de la nube (cloudParams): con web.inLocal el preámbulo local queda a ~34
// caracteres de su cota de 1,500 tokens y no caben; el motor local busca solo en la web, y si aun así manda uno, es un
// argumento desconocido (registry.ts, sessionSpec) y la llamada no corre. `lang` con otra fuente se ignora. Los errores
// de las fuentes son mensajes fijos (el texto del servidor no llega al modelo).
// Sin consentimiento por buscador: lo único que sale es la consulta (el nivel ya decide si hay web). Permiso: la regla
// "web_search" (sin forma por host); sin regla, el diálogo pregunta con "search: <consulta>" ("search github: …" con
// una fuente), como web_fetch, que tampoco se auto-permite. En el modo plan se permite (solo lee). Los nombres de los
// buscadores viven en la config, no en la descripción de la herramienta (el presupuesto del preámbulo local).
// La salida empieza con WEB_HEADER (contenido no confiable) y lista los resultados sin repetidos, con URLs http(s); las
// notas de una fuente (cuota baja, issues saltados) van al final, una por línea.
import { EgressDenied, type Egress } from "../net/egress"
import { searchBrave } from "../search/brave"
import { dedupe, SEARCH_SOURCES, SearchError, searchChain, type SearchEngine, type SearchResult, type SearchSource, type SourceAnswer } from "../search/common"
import { searchDuckDuckGo } from "../search/duckduckgo"
import { githubGate, searchGithub } from "../search/github"
import { searchMojeek } from "../search/mojeek"
import { searchSearxng } from "../search/searxng"
import { searchStackExchange, stackExchangeState } from "../search/stackexchange"
import { searchWikipedia, WIKI_LANGS, wikipediaLang, type WikiLang } from "../search/wikipedia"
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
const SOURCE_NAMES: Record<Exclude<SearchSource, "web">, string> = { wikipedia: "Wikipedia", stackoverflow: "Stack Exchange", github: "GitHub" }

/** La consulta en una línea (sin caracteres de control ni espacios repetidos), de 1 a 400 caracteres. */
function parseQuery(a: Record<string, unknown>): string {
  const q = str(a, "query").replace(/[\u0000-\u001f\u007f\s]+/g, " ").trim()
  if (q.length === 0 || q.length > SEARCH_QUERY_MAX) throw new ToolError(`query must have 1 to ${SEARCH_QUERY_MAX} characters`)
  return q
}

/** La fuente (por omisión "web") y el idioma de Wikipedia, si vino. */
function parseSource(a: Record<string, unknown>): { source: SearchSource; lang: WikiLang | undefined } {
  const source = str(a, "source", "web") as SearchSource
  if (!SEARCH_SOURCES.includes(source)) throw new ToolError(`source must be one of ${SEARCH_SOURCES.join(", ")}`)
  const lang = a.lang === undefined || a.lang === null ? undefined : (str(a, "lang") as WikiLang)
  if (lang !== undefined && !WIKI_LANGS.includes(lang)) throw new ToolError(`lang must be ${WIKI_LANGS.join(" or ")}`)
  return { source, lang }
}

function format(query: string, label: string, list: SearchResult[], notes: string[] = []): string {
  const lines = [WEB_HEADER, `Results for ${JSON.stringify(query)} (${label}):`]
  if (list.length === 0) lines.push("No results.")
  list.forEach((r, i) => {
    lines.push(`${i + 1}. ${r.title || r.url}`, `   ${r.url}`)
    if (r.snippet) lines.push(`   ${r.snippet}`)
  })
  for (const n of notes) lines.push(`Note: ${n}`)
  return lines.join("\n")
}

const seconds = (ms: number) => (ms >= 1000 ? `${Math.round(ms / 1000)} s` : `${ms} ms`)

export function makeWebSearchTool(o: {
  egress: Egress
  /** La llave de Brave cargada (secrets.ts), o undefined. */
  braveKey: () => string | undefined
  /** config web.search (la del usuario). */
  settings: () => SearchSettings
  /** Tope de cada intento (un buscador de la cadena o una fuente). */
  timeoutMs?: number
  /** El reloj de los límites de las fuentes (pruebas). */
  now?: () => number
}): Tool {
  const timeoutMs = o.timeoutMs ?? WEB_TIMEOUT_MS
  const defaultMax = Math.max(1, Math.min(SEARCH_MAX_RESULTS, o.settings().maxResults))
  const now = o.now ?? Date.now
  // los límites de las fuentes, de esta corrida (en memoria)
  const seState = stackExchangeState(now)
  const ghGate = githubGate(now)

  /** Un intento con su propio tope de tiempo; un tope vencido, un cuerpo enorme o la red = SearchError de `name`. */
  const attempt = async <T,>(name: string, run: (signal: AbortSignal) => Promise<T>, user: AbortSignal): Promise<T> => {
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
      return await run(ac.signal)
    } catch (e) {
      if (e instanceof EgressDenied || user.aborted) throw e
      if (timedOut) throw new SearchError(`no response within ${seconds(timeoutMs)}`, "timed out")
      if (e instanceof SearchError) throw e
      if (e instanceof TooLarge) throw new SearchError("the search response is too large", "too large")
      throw new SearchError(`${name} is unavailable (${e instanceof Error ? e.message : String(e)})`, "unavailable")
    } finally {
      clearTimeout(timer)
      user.removeEventListener("abort", onAbort)
    }
  }

  /** Un buscador de la cadena web. */
  const runEngine = (engine: SearchEngine, query: string, max: number, key: string | undefined, settings: SearchSettings, signal: AbortSignal): Promise<SearchResult[]> => {
    switch (engine) {
      case "searxng":
        return searchSearxng(o.egress, settings.searxng, query, signal)
      case "brave":
        if (!key) throw new SearchError('no Brave key: set one with chimp --set-key brave, or set "web.search.provider" to "auto"', "no key")
        return searchBrave(o.egress, key, query, max, signal)
      case "duckduckgo":
        return searchDuckDuckGo(o.egress, query, signal)
      case "mojeek":
        return searchMojeek(o.egress, query, signal)
    }
  }

  /** Una fuente especializada (sin cadena: un intento). */
  const special = (source: Exclude<SearchSource, "web">, query: string, max: number, lang: WikiLang, signal: AbortSignal): Promise<SourceAnswer> => {
    switch (source) {
      case "wikipedia":
        return searchWikipedia(o.egress, query, lang, max, signal)
      case "stackoverflow":
        return searchStackExchange(o.egress, query, max, signal, seState, now)
      case "github":
        return searchGithub(o.egress, query, max, signal, ghGate, now)
    }
  }

  const failure = (e: unknown, signal: AbortSignal) => {
    const msg =
      e instanceof EgressDenied ? e.message : signal.aborted ? "interrupted by the user" : `the search failed (${e instanceof Error ? e.message : String(e)})`
    return { ok: false, output: `Error: ${msg}` }
  }

  return {
    spec: {
      name: "web_search",
      description:
        "Search the web. Returns titles, URLs and snippets; open a result with web_fetch to read it.\n" +
        "source: web (default) for anything; wikipedia for facts and definitions; stackoverflow for programming errors and how-tos; github for repositories, issues and PRs.",
      parameters: {
        type: "object",
        properties: {
          query: { type: "string", description: `Search terms (1-${SEARCH_QUERY_MAX} characters).` },
          max_results: { type: "integer", description: `Number of results, 1-${SEARCH_MAX_RESULTS} (default ${defaultMax}).` },
          source: { type: "string", enum: [...SEARCH_SOURCES], description: "Where to search (default web)." },
          lang: { type: "string", enum: [...WIKI_LANGS], description: "Wikipedia language (default: guessed from the query); other sources ignore it." },
        },
        required: ["query"],
      },
    },
    // la versión corta no repite "no confiable": la regla del prompt y WEB_HEADER ya lo dicen
    short: {
      description: "Search the web: titles, URLs, snippets.",
      params: { query: "Search terms.", max_results: "Max results (1-20).", source: "web|wikipedia|stackoverflow|github.", lang: "Wikipedia only: en|es." },
    },
    // no caben en el preámbulo local (web.inLocal): solo la nube los ve
    cloudParams: ["source", "lang"],
    kind: "exec",
    icon: "⌕",
    summary: (a) => {
      const s = str(a, "source", "web")
      return s === "web" ? str(a, "query") : `${s}: ${str(a, "query")}`
    },
    paths: () => [],
    async preview(a, ctx: ToolContext) {
      const { source } = parseSource(a)
      return { kind: "command", command: `search${source === "web" ? "" : ` ${source}`}: ${parseQuery(a)}`, cwd: ctx.cwd }
    },
    async run(a, ctx) {
      const query = parseQuery(a)
      const { source, lang } = parseSource(a)
      const max = Math.max(1, Math.min(SEARCH_MAX_RESULTS, int(a, "max_results", defaultMax)))
      if (source !== "web") {
        const wikiLang = lang ?? wikipediaLang(query)
        try {
          const r = await attempt(SOURCE_NAMES[source], (signal) => special(source, query, max, wikiLang, signal), ctx.signal)
          return { ok: true, output: format(query, source === "wikipedia" ? `wikipedia ${wikiLang}` : source, dedupe(r.results, max), r.notes) }
        } catch (e) {
          if (e instanceof SearchError && !ctx.signal.aborted) return { ok: false, output: `Error: ${e.message}` }
          return failure(e, ctx.signal)
        }
      }
      const settings = o.settings()
      const key = o.braveKey()
      const chain = searchChain(settings, key !== undefined && key !== "")
      const failed: { engine: SearchEngine; error: SearchError }[] = []
      try {
        for (const e of chain) {
          try {
            const results = await attempt(ENGINE_NAMES[e], (signal) => runEngine(e, query, max, key, settings, signal), ctx.signal)
            // quién contestó y, si hubo, a quién se saltó y por qué ("mojeek; duckduckgo blocked")
            const label = failed.length === 0 ? e : `${e}; ${failed.map((f) => `${f.engine} ${f.error.short}`).join(", ")}`
            return { ok: true, output: format(query, label, dedupe(results, max)) }
          } catch (err) {
            if (!(err instanceof SearchError) || ctx.signal.aborted) throw err
            failed.push({ engine: e, error: err })
          }
        }
        const blocked = failed.some((f) => f.error.short === "blocked" || f.error.short === "rate limited")
        const hint = blocked && !chain.includes("brave") && !chain.includes("searxng") ? `; ${SEARCH_HINT}` : ""
        const msg = failed.length === 1 ? failed[0]!.error.message : `all search engines failed: ${failed.map((f) => `${f.engine}: ${f.error.message}`).join(" · ")}`
        return { ok: false, output: `Error: ${msg}${hint}` }
      } catch (e) {
        return failure(e, ctx.signal)
      }
    },
  }
}
