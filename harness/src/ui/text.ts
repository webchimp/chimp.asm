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
