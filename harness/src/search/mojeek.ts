// Mojeek sin llave para web_search (tarea WS2): índice propio e independiente. GET a https://www.mojeek.com/search?q=…
// por la salida única (net/egress.ts, propósito web_search: nivel, https, direcciones privadas, redirecciones
// revalidadas) con los encabezados de navegador de DuckDuckGo, y lectura de la página con cadenas y expresiones simples
// (sin dependencias). Cada resultado es un <li> de primer nivel de ul.results-standard; el título sale del enlace de su
// <h2> (a.title o su primer <a>; si no hay <h2>, el primer a.title), la URL de su href (directa, sin envoltura) y el fragmento de p.s. Los enlaces internos de
// mojeek.com y lo que no es http(s) se saltan. Si la página no trae esa lista (otro diseño), se prueba con cada <li>
// que tenga un a.title. Una página de bloqueo (consultas automáticas, captcha) o un 403 sin resultados es un error claro.
import type { Egress } from "../net/egress"
import { decodeEntities } from "../tools/html-text"
import { attr, BROWSER_HEADERS, byClass, classes, cleanText, cleanTitle, firstTag, httpFailure, readBody, SearchError, type SearchResult } from "./common"

export const MOJEEK_URL = "https://www.mojeek.com/search"
export const MOJEEK_BLOCKED = "Mojeek blocked the request (automated-query or captcha page)"

const mojeekHost = (h: string) => h === "mojeek.com" || h.endsWith(".mojeek.com")

/** La URL de un href de resultado, o null si es interna de Mojeek o no es http(s). */
export function mojeekTarget(raw: string | null): string | null {
  if (raw === null) return null
  let u: URL
  try {
    u = new URL(decodeEntities(raw).trim(), "https://www.mojeek.com/")
  } catch {
    return null
  }
  if (mojeekHost(u.hostname)) return null
  return u.protocol === "http:" || u.protocol === "https:" ? u.toString() : null
}

/** El contenido de cada <ul class="… results-standard …"> (hasta su </ul>, contando las listas anidadas). */
function resultLists(html: string): string[] {
  const out: string[] = []
  for (const m of html.matchAll(/<ul\b[^>]*>/gi)) {
    if (!classes(m[0]).includes("results-standard")) continue
    const from = m.index + m[0].length
    let depth = 1
    let end = html.length
    const re = /<(\/?)ul\b[^>]*>/gi
    re.lastIndex = from
    for (let t = re.exec(html); t !== null; t = re.exec(html)) {
      depth += t[1] === "/" ? -1 : 1
      if (depth === 0) {
        end = t.index
        break
      }
    }
    out.push(html.slice(from, end))
  }
  return out
}

/** Los <li> de primer nivel de una lista (los de una lista anidada, como los enlaces de un sitio, quedan dentro del suyo). */
function topLevelItems(inner: string): string[] {
  const starts: number[] = []
  let depth = 0
  for (const m of inner.matchAll(/<(\/?)(ul|ol|li)\b[^>]*>/gi)) {
    const close = m[1] === "/"
    if (m[2]!.toLowerCase() === "li") {
      if (!close && depth === 0) starts.push(m.index)
      continue
    }
    depth = Math.max(0, depth + (close ? -1 : 1))
  }
  return starts.map((s, i) => inner.slice(s, starts[i + 1] ?? inner.length))
}

/** Cada <li> de la página (para un diseño sin ul.results-standard): de un <li> al siguiente. */
function looseItems(html: string): string[] {
  const starts = [...html.matchAll(/<li\b[^>]*>/gi)].map((m) => m.index)
  return starts.map((s, i) => html.slice(s, starts[i + 1] ?? html.length))
}

function parseItem(li: string): SearchResult | null {
  // primero el enlace del <h2> del resultado (a.title o su primer <a>): un a.title suelto podría ser de una lista anidada
  const h2 = firstTag(li, "h2")
  const a = (h2 ? (byClass(h2.inner, "a", "title") ?? firstTag(h2.inner, "a")) : null) ?? byClass(li, "a", "title")
  if (!a) return null
  const url = mojeekTarget(attr(a.open, "href"))
  if (url === null) return null
  const snippet = byClass(li, "p", "s")
  return { title: cleanTitle(a.inner), url, snippet: snippet ? cleanText(snippet.inner) : "" }
}

/** Los resultados de una página HTML de Mojeek, en orden (sin quitar repetidos ni cortar: eso lo hace la herramienta). */
export function parseMojeek(html: string): SearchResult[] {
  const lists = resultLists(html)
  const items = lists.length > 0 ? lists.flatMap(topLevelItems) : looseItems(html).filter((li) => byClass(li, "a", "title") !== null)
  return items.map(parseItem).filter((r): r is SearchResult => r !== null)
}

/** ¿Una página sin resultados es la de bloqueo de Mojeek (consultas automáticas, captcha, acceso negado)? */
export function mojeekBlocked(html: string): boolean {
  return /automated (?:search )?quer|unusual traffic|captcha|are you (?:a )?(?:human|robot)|access denied|been blocked/i.test(html)
}

export async function searchMojeek(egress: Egress, query: string, signal: AbortSignal): Promise<SearchResult[]> {
  const url = new URL(MOJEEK_URL)
  url.searchParams.set("q", query)
  const res = await egress({ url: url.toString(), init: { method: "GET", headers: { ...BROWSER_HEADERS }, signal } }, "web_search")
  const html = await readBody(res)
  const results = parseMojeek(html)
  if (results.length > 0) return results
  if (res.status === 403 || mojeekBlocked(html)) throw new SearchError(MOJEEK_BLOCKED, "blocked")
  if (!res.ok) throw httpFailure("Mojeek", res.status)
  return []
}
