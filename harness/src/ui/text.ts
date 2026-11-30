// Medir y recortar texto por celdas de la terminal (CJK y emoji ocupan 2), no por .length.

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" })

/** Ancho en celdas de `s` (sin saltos de línea). */
export function cellWidth(s: string): number {
  return Bun.stringWidth(s)
}

/** Tabuladores a espacios (paradas cada 4) y fuera los "\r": así el ancho medido es el que se dibuja. */
export function expandTabs(line: string): string {
  const clean = line.replace(/\r/g, "")
  if (!clean.includes("\t")) return clean
  let out = ""
  for (const ch of clean) out += ch === "\t" ? " ".repeat(4 - (cellWidth(out) % 4)) : ch
  return out
}

/** Corta una línea a `cols` celdas; si no cabe, termina en "…". */
export function cutLine(line: string, cols: number): string {
  const l = expandTabs(line)
  if (cols <= 0) return ""
  if (cellWidth(l) <= cols) return l
  let out = ""
  let w = 0
  for (const { segment } of graphemes.segment(l)) {
    const cw = cellWidth(segment)
    if (w + cw > cols - 1) break
    out += segment
    w += cw
  }
  return out + "…"
}

/** Parte una línea en filas de `cols` celdas (corte por carácter, como el renderer con wrapMode "char"). */
export function hardWrap(line: string, cols: number): string[] {
  const l = expandTabs(line)
  if (cols <= 0 || cellWidth(l) <= cols) return [l]
  const rows: string[] = []
  let cur = ""
  let w = 0
  for (const { segment } of graphemes.segment(l)) {
    const cw = cellWidth(segment)
    if (w + cw > cols) {
      rows.push(cur)
      cur = ""
      w = 0
    }
    cur += segment
    w += cw
  }
  rows.push(cur)
  return rows
}

/**
 * Filas de una línea con corte por palabras (como la textarea con wrapMode "word"): una palabra que no cabe en lo
 * que queda de la fila baja a la siguiente; una más larga que la fila se parte por carácter.
 */
export function wordWrapRows(line: string, cols: number): number {
  const l = expandTabs(line)
  if (cols <= 0 || cellWidth(l) <= cols) return 1
  let rows = 1
  let w = 0
  for (const tok of l.split(/(\s+)/)) {
    if (!tok) continue
    let tw = cellWidth(tok)
    if (/^\s/.test(tok)) {
      // los espacios cuelgan al final de la fila
      w = Math.min(cols, w + tw)
      continue
    }
    if (w + tw <= cols) {
      w += tw
      continue
    }
    if (w > 0) {
      rows++
      w = 0
    }
    while (tw > cols) {
      rows++
      tw -= cols
    }
    w = tw
  }
  return rows
}

/** Filas visuales que ocupa `text` a `cols` columnas (cada línea lógica al menos una; corte por palabras). */
export function visualRows(text: string, cols: number): number {
  return text.split("\n").reduce((n, l) => n + wordWrapRows(l, cols), 0)
}

/** Un tramo de texto con su color (las filas del diálogo de permiso se arman con estos). */
export interface Seg {
  text: string
  fg: string
}

/**
 * Parte una fila de tramos de color en filas de `cols` celdas (corte por carácter, exacto: lo que se mide es lo que
 * se dibuja con wrapMode "none"). Las filas de continuación empiezan con `cont` (p. ej. el hueco del número de línea
 * de un diff). Sin `cols` finito no parte nada.
 */
export function wrapSegments(segs: Seg[], cols: number, cont: Seg[] = []): Seg[][] {
  const contW = cont.reduce((n, s) => n + cellWidth(s.text), 0)
  const rows: Seg[][] = []
  let row: Seg[] = []
  let w = 0
  // lo que ya ocupa la fila antes de su primer carácter propio (el hueco de continuación)
  let base = 0
  const put = (text: string, fg: string) => {
    const last = row.at(-1)
    if (last && last.fg === fg) last.text += text
    else row.push({ text, fg })
  }
  for (const s of segs) {
    for (const { segment } of graphemes.segment(expandTabs(s.text))) {
      const cw = cellWidth(segment)
      if (w + cw > cols && w > base) {
        rows.push(row)
        row = cont.map((c) => ({ ...c }))
        w = base = contW
      }
      put(segment, s.fg)
      w += cw
    }
  }
  rows.push(row)
  return rows
}

/** Bidi y otros invisibles que reordenan u ocultan texto en algunas terminales. */
const INVISIBLE = new RegExp(
  "[" +
    [
      [0x00ad, 0x00ad], [0x034f, 0x034f], [0x061c, 0x061c], [0x115f, 0x1160], [0x180e, 0x180e],
      [0x200b, 0x200f], [0x2028, 0x202e], [0x2060, 0x206f], [0x2800, 0x2800], [0x3164, 0x3164],
      [0xfe00, 0xfe0f], [0xfeff, 0xfeff], [0xffa0, 0xffa0], [0xe0000, 0xe007f],
    ]
      .map(([a, b]) => `${String.fromCodePoint(a!)}-${String.fromCodePoint(b!)}`)
      .join("") +
    "]",
  "gu",
)

/**
 * Los caracteres de control a la vista: C0 (menos el tabulador y el salto de línea), DEL y C1 pasan a sus símbolos
 * de U+2400 ("␛", "␍", "␡") o a "�"; los invisibles de dirección/ancho cero, a "�". Un Esc o un "\r" dentro de un
 * comando no puede borrar ni tapar lo que se está aprobando.
 */
export function showControls(s: string): string {
  return s
    .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, (c) => {
      const n = c.charCodeAt(0)
      return n < 0x20 ? String.fromCharCode(0x2400 + n) : n === 0x7f ? "␡" : "�"
    })
    .replace(INVISIBLE, "�")
}

/** Las últimas `rows` filas visuales de `text` (sin líneas en blanco): la cola de un texto que crece, con alto fijo. */
export function tailRows(text: string, cols: number, rows: number): string {
  const lines = text.split("\n").filter((l) => l.trim() !== "")
  const out: string[] = []
  for (let i = lines.length - 1; i >= 0 && out.length < rows; i--) {
    const wrapped = hardWrap(lines[i]!, cols)
    for (let j = wrapped.length - 1; j >= 0 && out.length < rows; j--) out.unshift(wrapped[j]!)
  }
  return out.join("\n")
}
