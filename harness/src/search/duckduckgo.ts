// DuckDuckGo sin llave para web_search (tarea WS): POST a la versión HTML (html.duckduckgo.com/html/) por la salida única
// (net/egress.ts, propósito web_search: nivel, https, direcciones privadas, redirecciones revalidadas) y lectura de la
// página con un recorrido de cadenas y expresiones simples (sin dependencias). Cada resultado es un <div> con la clase
// "result"; los anuncios (result--ad) y los enlaces internos de duckduckgo.com se saltan; el título sale de a.result__a,
// la URL de su href (DuckDuckGo la envuelve como //duckduckgo.com/l/?uddg=<URL codificada>&…: se decodifica uddg) y el
// fragmento de .result__snippet. Una página de "anomalía" (captcha) sin resultados es un error claro ("blocked").
import type { Egress } from "../net/egress"
import { decodeEntities } from "../tools/html-text"
import { attr, BROWSER_HEADERS, byClass, classes, cleanText, cleanTitle, httpFailure, readBody, SearchError, type SearchResult } from "./common"

export const DDG_URL = "https://html.duckduckgo.com/html/"
export const DDG_BLOCKED = "DuckDuckGo blocked the request (captcha page)"

const ddgHost = (h: string) => h === "duckduckgo.com" || h.endsWith(".duckduckgo.com")

/** La URL de destino de un href de resultado (con el uddg decodificado), o null si es interna, un anuncio o no es http(s). */
export function ddgTarget(raw: string | null): string | null {
  if (raw === null) return null
  let u: URL
  try {
    u = new URL(decodeEntities(raw).trim(), "https://duckduckgo.com/")
  } catch {
    return null
  }
  if (ddgHost(u.hostname)) {
    const target = u.pathname.replace(/\/+$/, "") === "/l" ? u.searchParams.get("uddg") : null
    if (!target) return null
    try {
      u = new URL(target)
    } catch {
      return null
    }
    if (ddgHost(u.hostname)) return null
  }
  return u.protocol === "http:" || u.protocol === "https:" ? u.toString() : null
}

/** Los resultados de una página HTML de DuckDuckGo, en orden (sin quitar repetidos ni cortar: eso lo hace la herramienta). */
export function parseDuckDuckGo(html: string): SearchResult[] {
  const starts: { at: number; ad: boolean }[] = []
  for (const m of html.matchAll(/<div\b[^>]*>/gi)) {
    const c = classes(m[0])
    if (c.includes("result")) starts.push({ at: m.index, ad: c.includes("result--ad") || c.includes("result--ads") })
  }
  const out: SearchResult[] = []
  starts.forEach((s, i) => {
    if (s.ad) return
    const block = html.slice(s.at, starts[i + 1]?.at ?? html.length)
    const a = byClass(block, "a", "result__a")
    if (!a) return
    const url = ddgTarget(attr(a.open, "href"))
    if (url === null) return
    const snippet = byClass(block, "a|div|td|span", "result__snippet")
    out.push({ title: cleanTitle(a.inner), url, snippet: snippet ? cleanText(snippet.inner) : "" })
  })
  return out
}

/** ¿Una página sin resultados es la de anomalía (captcha) de DuckDuckGo? */
export function ddgBlocked(html: string): boolean {
  return /anomaly/i.test(html) || (/<form\b/i.test(html) && /captcha|challenge/i.test(html))
}

export async function searchDuckDuckGo(egress: Egress, query: string, signal: AbortSignal): Promise<SearchResult[]> {
  const res = await egress(
    {
      url: DDG_URL,
      init: { method: "POST", headers: { ...BROWSER_HEADERS, "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ q: query }).toString(), signal },
    },
    "web_search",
  )
  const html = await readBody(res)
  const results = parseDuckDuckGo(html)
  if (results.length > 0) return results
  if (ddgBlocked(html)) throw new SearchError(DDG_BLOCKED, "blocked")
  if (!res.ok) throw httpFailure("DuckDuckGo", res.status)
  return []
}
