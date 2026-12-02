// GitHub sin token para web_search con source "github" (tarea B3): GET a https://api.github.com/search/repositories y
// /search/issues por la salida única (net/egress.ts, propósito web_search como DuckDuckGo y Mojeek: nivel, https,
// direcciones privadas, redirecciones revalidadas, ninguna llave). Nunca se lee GITHUB_TOKEN ni otra llave del entorno:
// sin token, la búsqueda de GitHub permite 10 peticiones por minuto por IP. Se respeta aquí con una ventana deslizante
// (RateGate) y con lo que diga GitHub (x-ratelimit-remaining 0 hasta x-ratelimit-reset, retry-after): la búsqueda que no
// cabe falla sin mandar nada y dice cuánto esperar; un 403/429 de límite es un mensaje claro con la espera. Una
// petición que egress negó no cuenta. El límite vive en memoria: es por proceso de chimp. Los errores son mensajes fijos
// (el texto del servidor no llega al modelo).
// Qué se busca: con un calificador de issues en la consulta (is:issue, is:pr, type:…, label:, author:…) solo issues; si
// no, repositorios y luego issues (la mitad de los resultados cada uno; si una lista es corta, la otra completa). Si
// la segunda no cabe en el límite o falla, se devuelven los repositorios con una nota.
import { EgressDenied, type Egress } from "../net/egress"
import { API_HEADERS, cleanText, cleanTitle, compactCount, httpFailure, RateGate, readJson, SearchError, waitText, type SearchResult, type SourceAnswer } from "./common"

export const GITHUB_API = "https://api.github.com"
/** Peticiones de búsqueda por minuto sin token. */
export const GITHUB_PER_MINUTE = 10
export type GithubKind = "repositories" | "issues"

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v)
const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`

/** El límite de una corrida: 10 por minuto, más el bloqueo que pida GitHub. */
export const githubGate = (now: () => number = Date.now) => new RateGate(GITHUB_PER_MINUTE, 60_000, now)

/** Calificadores que solo tienen sentido en /search/issues. */
const ISSUE_QUALIFIER = /(?:^|\s)(?:is:(?:issue|pr|open|closed|merged)|type:(?:issue|pr)|label:|author:|assignee:|mentions:|involves:|state:)/i

export function githubKinds(query: string): GithubKind[] {
  return ISSUE_QUALIFIER.test(query) ? ["issues"] : ["repositories", "issues"]
}

/** owner/name de un repository_url de la API (https://api.github.com/repos/owner/name). */
const repoName = (u: unknown) => (typeof u === "string" ? (/\/repos\/([^/]+\/[^/]+)\/?$/.exec(u)?.[1] ?? "") : "")

export function parseGithubRepos(data: unknown): SearchResult[] {
  const items = isObj(data) && Array.isArray(data.items) ? data.items : []
  const out: SearchResult[] = []
  for (const r of items) {
    if (!isObj(r) || typeof r.html_url !== "string") continue
    const extras = [
      `${compactCount(typeof r.stargazers_count === "number" ? r.stargazers_count : 0)} stars`,
      ...(typeof r.language === "string" && r.language ? [r.language] : []),
      ...(r.archived === true ? ["archived"] : []),
    ].join(" · ")
    const desc = typeof r.description === "string" ? r.description.trim() : ""
    out.push({ title: cleanTitle(typeof r.full_name === "string" ? r.full_name : ""), url: r.html_url, snippet: cleanText(desc ? `${extras} — ${desc}` : extras) })
  }
  return out
}

export function parseGithubIssues(data: unknown): SearchResult[] {
  const items = isObj(data) && Array.isArray(data.items) ? data.items : []
  const out: SearchResult[] = []
  for (const r of items) {
    if (!isObj(r) || typeof r.html_url !== "string") continue
    const pr = isObj(r.pull_request) ? r.pull_request : null
    const state = pr?.merged_at ? "merged" : typeof r.state === "string" ? r.state : ""
    const repo = repoName(r.repository_url)
    const extras = [pr ? "pull request" : "issue", ...(state ? [state] : []), plural(typeof r.comments === "number" ? r.comments : 0, "comment"), ...(repo ? [repo] : [])].join(" · ")
    const body = typeof r.body === "string" ? r.body.trim() : ""
    out.push({ title: cleanTitle(typeof r.title === "string" ? r.title : ""), url: r.html_url, snippet: cleanText(body ? `${extras} — ${body}` : extras) })
  }
  return out
}

/** El error del límite local (o del bloqueo que pidió GitHub): sin mandar nada. */
const localLimit = (ms: number) => new SearchError(`GitHub search limit without a token (${GITHUB_PER_MINUTE} requests a minute) reached: try again in ${waitText(ms)}`, "rate limited")

/** Una búsqueda de un tipo, con el límite y lo que GitHub diga de él. */
async function searchKind(egress: Egress, kind: GithubKind, query: string, max: number, signal: AbortSignal, gate: RateGate, now: () => number): Promise<SearchResult[]> {
  const wait = gate.wait()
  if (wait > 0) throw localLimit(wait)
  const u = new URL(`${GITHUB_API}/search/${kind}`)
  u.searchParams.set("q", query)
  u.searchParams.set("per_page", String(max))
  let res: Response
  try {
    res = await egress({ url: u.toString(), init: { method: "GET", headers: { ...API_HEADERS, accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28" }, signal } }, "web_search")
  } catch (e) {
    // una negación de egress (nivel, dirección privada, una llave en la consulta) no salió a GitHub: no cuenta en el
    // límite; una falla de la red o un tope vencido sí pudo llegar
    if (!(e instanceof EgressDenied)) gate.take()
    throw e
  }
  gate.take()
  // lo que GitHub dice del límite: cupo en 0 = esperar hasta el reset; retry-after = esos segundos
  const reset = Number(res.headers.get("x-ratelimit-reset"))
  const retryAfter = Number(res.headers.get("retry-after"))
  const exhausted = res.headers.get("x-ratelimit-remaining") === "0"
  const serverUntil = retryAfter > 0 ? now() + retryAfter * 1000 : exhausted && reset > 0 ? reset * 1000 : 0
  if (serverUntil > 0) gate.blockUntil(serverUntil)
  if (res.ok) return kind === "repositories" ? parseGithubRepos(await readJson(res, "GitHub")) : parseGithubIssues(await readJson(res, "GitHub"))
  // el mensaje del servidor solo se lee para saber si es el límite: nunca llega a la salida (mensajes fijos)
  let message = ""
  if (res.status === 403 || res.status === 429) {
    const data = await readJson(res, "GitHub").catch(() => null)
    message = isObj(data) && typeof data.message === "string" ? data.message : ""
  } else await res.body?.cancel().catch(() => {})
  if (res.status === 403 || res.status === 429) {
    if (res.status === 429 || serverUntil > 0 || /rate limit/i.test(message)) {
      const until = serverUntil > 0 ? serverUntil : now() + 60_000
      gate.blockUntil(until)
      throw new SearchError(`GitHub rate limit reached (HTTP ${res.status}; without a token search allows ${GITHUB_PER_MINUTE} requests a minute): try again in ${waitText(until - now())}`, "rate limited")
    }
    throw new SearchError("GitHub refused the search (HTTP 403)", "refused")
  }
  if (res.status === 422) throw new SearchError("GitHub could not run this query (HTTP 422: check the search terms and qualifiers)", "bad query")
  throw httpFailure("GitHub", res.status)
}

export async function searchGithub(egress: Egress, query: string, max: number, signal: AbortSignal, gate: RateGate, now: () => number = Date.now): Promise<SourceAnswer> {
  const kinds = githubKinds(query)
  const first = await searchKind(egress, kinds[0]!, query, max, signal, gate, now)
  if (kinds.length === 1) return { results: first, notes: [] }
  let second: SearchResult[]
  try {
    second = await searchKind(egress, kinds[1]!, query, max, signal, gate, now)
  } catch (e) {
    // los repositorios ya contestaron: una negación de la política o el usuario detienen todo; otra falla es una nota
    if (e instanceof EgressDenied || signal.aborted || !(e instanceof SearchError)) throw e
    return { results: first, notes: [`GitHub issues skipped: ${e.message}`] }
  }
  // la mitad para cada uno; si una lista es corta, la otra completa
  let a = Math.min(first.length, Math.ceil(max / 2))
  const b = Math.min(second.length, max - a)
  a = Math.min(first.length, max - b)
  return { results: [...first.slice(0, a), ...second.slice(0, b)], notes: [] }
}
