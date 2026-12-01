// DuckDuckGo sin llave para web_search (tarea WS): POST a la versión HTML (html.duckduckgo.com/html/) por la salida única
// (net/egress.ts, propósito web_search: nivel, https, direcciones privadas, redirecciones revalidadas) y lectura de la
// página con un recorrido de cadenas y expresiones simples (sin dependencias). Cada resultado es un <div> con la clase
// "result"; los anuncios (result--ad) y los enlaces internos de duckduckgo.com se saltan; el título sale de a.result__a,
// la URL de su href (DuckDuckGo la envuelve como //duckduckgo.com/l/?uddg=<URL codificada>&…: se decodifica uddg) y el
// fragmento de .result__snippet. Una página de "anomalía" (captcha) sin resultados es un error claro.
import type { Egress } from "../net/egress"
import { decodeEntities } from "../tools/html-text"
import { cleanText, cleanTitle, readBody, SearchError, type SearchResult } from "./common"

export const DDG_URL = "https://html.duckduckgo.com/html/"
export const DDG_BLOCKED = "DuckDuckGo blocked the request; set a Brave key (chimp --set-key brave) for reliable search"
/** Un navegador común: la versión HTML contesta con la página de anomalía a los agentes que no se le parecen. */
const BROWSER_UA = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
/** Tope del contenido de un enlace o fragmento (evita recorrer el resto de la página por una etiqueta sin cerrar). */
const INNER_MAX = 8000

/** Valor de un atributo de una etiqueta (comillas dobles, simples o sin comillas), sin decodificar. */
function attr(tag: string, name: string): string | null {
  const m = new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'>]+))`, "i").exec(tag)
  return m ? (m[1] ?? m[2] ?? m[3] ?? "") : null
}

const classes = (tag: string): string[] => (attr(tag, "class") ?? "").split(/\s+/).filter((c) => c !== "")

/** El primer elemento `tags` (p. ej. "a" o "a|div|td") con la clase `cls` en `html`: la etiqueta de apertura y su contenido. */
function byClass(html: string, tags: string, cls: string): { open: string; inner: string } | null {
  for (const m of html.matchAll(new RegExp(`<(${tags})\\b[^>]*>`, "gi"))) {
    if (!classes(m[0]).includes(cls)) continue
    const from = m.index + m[0].length
    const rest = html.slice(from, from + INNER_MAX)
    const close = new RegExp(`</${m[1]}\\s*>`, "i").exec(rest)
    return { open: m[0], inner: close ? rest.slice(0, close.index) : rest }
  }
  return null
}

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
      init: {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          "user-agent": BROWSER_UA,
          accept: "text/html,application/xhtml+xml;q=0.9,*/*;q=0.8",
          "accept-language": "en-US,en;q=0.9,es;q=0.8",
        },
        body: new URLSearchParams({ q: query }).toString(),
        signal,
      },
    },
    "web_search",
  )
  const html = await readBody(res)
  const results = parseDuckDuckGo(html)
  if (results.length > 0) return results
  if (ddgBlocked(html)) throw new SearchError(DDG_BLOCKED)
  if (!res.ok) throw new SearchError(`DuckDuckGo answered HTTP ${res.status}`)
  return []
}
