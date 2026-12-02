// Wikipedia sin llave para web_search con source "wikipedia" (tarea B3): GET a la API de MediaWiki del idioma
// (https://<en|es>.wikipedia.org/w/api.php?action=query&list=search…) por la salida única (net/egress.ts, propósito
// web_search como DuckDuckGo y Mojeek: nivel, https, direcciones privadas, redirecciones revalidadas, ninguna llave) con
// el agente de chimp (la política de Wikimedia pide uno que diga quién es). El idioma sale del parámetro lang o, si no
// viene, de la consulta (¿¡ñ o palabras comunes del español = es; un acento solo cuenta junto a una de ellas; si no,
// en). Los resultados salen de query.search[].{title,snippet}; la URL es la de la página (/wiki/Título_con_guiones_bajos).
// Errores: el objeto error de la API (mensaje fijo, con su código si tiene forma de identificador: su texto no llega al
// modelo), 429 = límite; 5xx o la red = no disponible.
import type { Egress } from "../net/egress"
import { API_HEADERS, cleanText, cleanTitle, httpFailure, readJson, SearchError, type SearchResult, type SourceAnswer } from "./common"

export type WikiLang = "en" | "es"
export const WIKI_LANGS: readonly WikiLang[] = ["en", "es"]

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v)

/** Palabras que casi solo son del español (valen 2) y las que también aparecen en nombres de otros idiomas (valen 1). */
const ES_STRONG = new Set([
  ...["del", "los", "las", "por", "para", "una", "que", "como", "cual", "donde", "cuando", "quien", "porque", "entre", "sobre", "desde", "hasta"],
  ...["qué", "cómo", "cuál", "dónde", "cuándo", "quién", "está", "también", "más"],
])
const ES_WEAK = new Set(["de", "la", "el", "en", "y", "es", "se", "un", "con", "al", "lo", "su"])

/**
 * El idioma de la consulta: es con ¿, ¡ o ñ, con 2+ puntos de palabras del español, o con un acento y al menos una
 * palabra del español; en en otro caso (un acento solo no basta: Pokémon, Beyoncé, Müller).
 */
export function wikipediaLang(query: string): WikiLang {
  if (/[ñ¿¡]/i.test(query)) return "es"
  let score = 0
  for (const w of query.toLowerCase().split(/[^\p{L}]+/u)) score += ES_STRONG.has(w) ? 2 : ES_WEAK.has(w) ? 1 : 0
  return score >= 2 || (score >= 1 && /[áéíóúü]/i.test(query)) ? "es" : "en"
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
    const code = typeof data.error.code === "string" && /^[a-z0-9_-]{1,60}$/i.test(data.error.code) ? data.error.code : "error"
    throw new SearchError(`Wikipedia rejected the search (${code})`, "error")
  }
  return { results: parseWikipedia(data, lang), notes: [] }
}
