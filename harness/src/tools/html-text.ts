// HTML → texto para web_fetch (spec SP5 §12): conversor propio sin dependencias; solo lo necesario para leer documentación.
// Quita script/style/noscript/template/svg/head y los comentarios; títulos como "#", enlaces como [texto](URL absoluta),
// imágenes como ![alt](URL absoluta) (para encontrar o verificar URLs de imágenes reales), listas con "- ", párrafos y <br>
// como saltos de línea, entidades decodificadas y espacios colapsados. Las URL se resuelven con `base` (la URL FINAL de la
// respuesta, después de las redirecciones).
import { REPLACEMENT_CHAR } from "../agent/template"

const ENT: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  ndash: "–",
  mdash: "—",
  hellip: "…",
  lsquo: "‘",
  rsquo: "’",
  ldquo: "“",
  rdquo: "”",
  laquo: "«",
  raquo: "»",
  middot: "·",
  bull: "•",
  copy: "©",
  reg: "®",
  trade: "™",
}

/** Decodifica las entidades HTML (con nombre de la tabla ENT, decimales y hexadecimales). También la usa search/. */
export const decodeEntities = (s: string) =>
  s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+\d*);/gi, (m, e: string) => {
    if (e[0] === "#") {
      const n = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10)
      // fuera de Unicode, sustitutos sueltos y NUL: el carácter de reemplazo
      if (!Number.isFinite(n) || n <= 0 || n > 0x10ffff || (n >= 0xd800 && n <= 0xdfff)) return REPLACEMENT_CHAR
      return String.fromCodePoint(n)
    }
    return ENT[e.toLowerCase()] ?? m
  })
const decode = decodeEntities

/** Valor de un atributo de una etiqueta (con comillas dobles, simples o sin comillas), sin decodificar. */
function attr(tag: string, name: string): string | null {
  const m = new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'>]+))`, "i").exec(tag)
  return m ? (m[1] ?? m[2] ?? m[3] ?? "") : null
}

/**
 * La URL absoluta de un href/src (con `base`), o null si no es http(s) ni mailto (javascript:, data:…) o no se puede leer.
 * El "&" va como "&amp;": el texto completo se decodifica al final y así la URL no se decodifica dos veces.
 */
function absolute(raw: string, base: string): string | null {
  try {
    const u = new URL(decode(raw).trim(), base)
    if (u.protocol !== "http:" && u.protocol !== "https:" && u.protocol !== "mailto:") return null
    return u.toString().replaceAll("&", "&amp;")
  } catch {
    return null
  }
}

/** Texto en una línea (sin etiquetas ni saltos), para enlaces, imágenes y títulos. */
const inline = (s: string) => s.replace(/<[^>]+>/g, "").replace(/\s+/g, " ").trim()

export function htmlToText(html: string, base: string): { title: string; text: string } {
  const title = inline(decode(/<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1] ?? ""))
  let s = html
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<(script|style|noscript|template|svg|head)\b[\s\S]*?<\/\1\s*>/gi, "")
    // los topes de largo evitan que una etiqueta sin cerrar haga recorrer el resto del documento por cada aparición
    .replace(/<img\b[^>]*>/gi, (tag) => {
      const src = attr(tag, "src")
      const abs = src === null ? null : absolute(src, base)
      if (abs === null) return ""
      const alt = inline(attr(tag, "alt") ?? "")
      return ` ![${alt}](${abs}) `
    })
    .replace(/<a\b([^>]*)>([\s\S]{0,4000}?)<\/a\s*>/gi, (_m, attrs: string, t: string) => {
      const text = inline(t)
      const href = attr(attrs, "href")
      const abs = href === null ? null : absolute(href, base)
      if (!text) return ""
      return abs === null ? text : `[${text}](${abs})`
    })
    .replace(/<h([1-6])\b[^>]*>([\s\S]{0,4000}?)<\/h\1\s*>/gi, (_m, n: string, t: string) => `\n\n${"#".repeat(Number(n))} ${inline(t)}\n\n`)
    .replace(/<li\b[^>]*>/gi, "\n- ")
    .replace(/<\/(p|div|section|article|header|footer|nav|main|aside|ul|ol|dl|table|tr|pre|blockquote|figure)\s*>/gi, "\n\n")
    .replace(/<\/(td|th|dt|dd)\s*>/gi, " ")
    .replace(/<(br|hr)\b[^>]*>/gi, "\n")
    .replace(/<[^>]+>/g, "")
  s = decode(s)
  s = s
    .split("\n")
    .map((l) => l.replace(/[ \t\xa0\r\f\v]+/g, " ").trim())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim()
  return { title, text: s }
}
