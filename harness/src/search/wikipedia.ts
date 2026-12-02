// Wikipedia sin llave para web_search con source "wikipedia" (tarea B3): GET a la API de MediaWiki del idioma
// (https://<en|es>.wikipedia.org/w/api.php?action=query&list=search…) por la salida única (net/egress.ts, propósito
// web_search como DuckDuckGo y Mojeek: nivel, https, direcciones privadas, redirecciones revalidadas, ninguna llave) con
// el agente de chimp (la política de Wikimedia pide uno que diga quién es). El idioma sale del parámetro lang o, si no
// viene, de la consulta (acentos, ¿¡ñ o palabras comunes del español = es; si no, en). Los resultados salen de
// query.search[].{title,snippet}; la URL es la de la página (/wiki/Título_con_guiones_bajos). Errores: el objeto
// error de la API (su info), 429 = límite; 5xx o la red = no disponible.
import type { Egress } from "../net/egress"
import { API_HEADERS, cleanText, cleanTitle, httpFailure, readJson, SearchError, type SearchResult, type SourceAnswer } from "./common"

export type WikiLang = "en" | "es"
export const WIKI_LANGS: readonly WikiLang[] = ["en", "es"]

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v)

/** Palabras que casi solo son del español (valen 2) y las que también aparecen en nombres de otros idiomas (valen 1). */
const ES_STRONG = new Set(["del", "los", "las", "por", "para", "una", "que", "como", "cual", "donde", "cuando", "quien", "porque", "entre", "sobre", "desde", "hasta"])
const ES_WEAK = new Set(["de", "la", "el", "en", "y", "es", "se", "un", "con", "al", "lo", "su"])

/** El idioma de la consulta: es con acentos, ¿, ¡ o ñ, o con 2+ puntos de palabras del español; en en otro caso. */
export function wikipediaLang(query: string): WikiLang {
  if (/[áéíóúüñ¿¡]/i.test(query)) return "es"
  let score = 0
  for (const w of query.toLowerCase().split(/[^a-z]+/)) score += ES_STRONG.has(w) ? 2 : ES_WEAK.has(w) ? 1 : 0
  return score >= 2 ? "es" : "en"
}

/** La búsqueda de texto completo de la API (solo el fragmento: lo demás no hace falta). */
export function wikipediaUrl(lang: WikiLang, query: string, max: number): string {
  const u = new URL(`https://${lang}.wikipedia.org/w/api.php`)
  for (const [k, v] of Object.entries({ action: "query", list: "search", srsearch: query, srlimit: String(max), srprop: "snippet", format: "json", formatversion: "2", utf8: "1" })) u.searchParams.set(k, v)
  return u.toString()
}

/** La URL de una página: espacios = guiones bajos; "/" y ":" quedan tal cual (como en los enlaces de Wikipedia). */
export function wikiPage(lang: WikiLang, title: string): string {
  return `https://${lang}.wikipedia.org/wiki/${encodeURIComponent(title.replace(/ /g, "_")).replace(/%2F/gi, "/").replace(/%3A/gi, ":")}`
}

/** Los resultados de una respuesta de list=search (lo que no tiene título se salta). */
export function parseWikipedia(data: unknown, lang: WikiLang): SearchResult[] {
  const q = isObj(data) ? data.query : undefined
  const list = isObj(q) && Array.isArray(q.search) ? q.search : []
  const out: SearchResult[] = []
  for (const r of list) {
    if (!isObj(r) || typeof r.title !== "string" || r.title === "") continue
    // los fragmentos traen espacios de ancho cero (de las plantillas de referencias): fuera
    const snippet = typeof r.snippet === "string" ? r.snippet.replace(/[\u200b-\u200d\ufeff]/g, "") : ""
    out.push({ title: cleanTitle(r.title), url: wikiPage(lang, r.title), snippet: cleanText(snippet) })
  }
  return out
}

export async function searchWikipedia(egress: Egress, query: string, lang: WikiLang, max: number, signal: AbortSignal): Promise<SourceAnswer> {
  const res = await egress({ url: wikipediaUrl(lang, query, max), init: { method: "GET", headers: { ...API_HEADERS }, signal } }, "web_search")
  if (!res.ok) {
    await res.body?.cancel().catch(() => {})
    throw httpFailure("Wikipedia", res.status)
  }
  const data = await readJson(res, "Wikipedia")
  if (isObj(data) && isObj(data.error)) {
    const info = typeof data.error.info === "string" ? data.error.info : typeof data.error.code === "string" ? data.error.code : "unknown error"
    throw new SearchError(`Wikipedia: ${cleanText(info, 200)}`, "error")
  }
  return { results: parseWikipedia(data, lang), notes: [] }
}
