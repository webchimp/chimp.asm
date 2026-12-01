// Estimación de tokens en la nube sin tokenizador (spec SP5 §9): tras cada respuesta, usage.prompt_tokens es el tamaño exacto
// de la petición para ese modelo (el ancla); lo agregado después se estima con caracteres / ratio, y el ratio se calibra por
// modelo con un promedio móvil. Margen del 12 %; imágenes, 1,600 tokens cada una. El local nunca usa esto (MTOKENIZE).
//
// Invariantes:
// - Nada se guarda en los mensajes (la sesión local sincroniza su caché por identidad de objeto, Task 22): el ancla vive
//   aquí, por modelo, con la cantidad de mensajes y el último mensaje anclado (por identidad). Si la conversación ya no
//   empieza con esos mensajes (compactación, /undo, /clear, /resume), el ancla no vale y se reestima todo.
// - El sistema y las herramientas que se mandan pueden cambiar entre peticiones (clase fast con las cortas): la diferencia
//   contra lo anclado se suma (o resta) con el ratio del modelo.
// - Imágenes (Task 47): IMAGE_TOKENS solo por las que van en línea (las de los dos últimos pasos con imágenes, con un
//   modelo que ve: la misma elección que la traducción, inlineImageIndices); las demás cuentan como su marcador de texto.
//   Como un paso nuevo saca de la línea al más viejo, el ancla guarda cuántas iban en línea y cuántos caracteres de
//   marcadores había, y se suma solo la diferencia.
import type { Msg } from "../core/conversation"
import { imageMarker, imagesOf } from "../images"
import { inlineImageIndices } from "./openai-translate"

export const INITIAL_RATIO = { code: 3.2, text: 3.8 }
export const FALLBACK_RATIO = 3.0
export const MARGIN = 1.12
export const IMAGE_TOKENS = 1600

/** Imágenes en línea y caracteres de los marcadores (las que no van en línea) de una petición. */
function imageLoad(msgs: Msg[], sees: boolean): { inline: number; markerTotal: number } {
  const inl = sees ? inlineImageIndices(msgs) : new Set<number>()
  let inline = 0
  let markerTotal = 0
  msgs.forEach((m, i) => {
    const refs = "parts" in m ? imagesOf(m) : []
    if (inl.has(i)) inline += refs.length
    // el marcador más su salto de línea (si el contenido ya lo nombra, se cuenta igual: es una cota)
    else for (const r of refs) markerTotal += imageMarker(r).length + 1
  })
  return { inline, markerTotal }
}
const chars = (m: Msg) =>
  m.content.length +
  (m.role === "assistant" ? (m.toolCalls ?? []).reduce((n, c) => n + c.name.length + (c.invalidRaw ?? (typeof c.arguments === "string" ? c.arguments : JSON.stringify(c.arguments))).length, 0) : 0)
/** Herramientas y JSON se cuentan como código; lo demás como texto. */
const initialTokens = (m: Msg) => chars(m) / (m.role === "tool" || (m.role === "assistant" && m.toolCalls?.length) ? INITIAL_RATIO.code : INITIAL_RATIO.text)

interface Anchor {
  tokens: number
  count: number
  /** Caracteres de sistema + herramientas de la petición anclada. */
  fixed: number
  /** El último mensaje anclado (por identidad): la conversación sigue siendo la misma si está en su lugar. */
  last: Msg | undefined
  /** Imágenes que iban en línea y caracteres de marcadores de imagen de la petición anclada. */
  inline: number
  markers: number
}

export class Estimator {
  private anchors = new Map<string, Anchor>()
  private ratios = new Map<string, number>()

  /** `sees`: si el modelo "<proveedor>:<modelo>" ve imágenes (por omisión sí: sin saberlo, la cota más alta). */
  constructor(private sees: (ref: string) => boolean = () => true) {}

  /** Tras una respuesta: `promptTokens` es el tamaño de la petición que llevaba `msgs` (system y herramientas incluidos). */
  anchor(ref: string, promptTokens: number, msgs: Msg[], system: string, toolsChars: number): void {
    if (!(promptTokens > 0)) return
    const img = imageLoad(msgs, this.sees(ref))
    const total = msgs.reduce((n, m) => n + chars(m), 0) + img.markerTotal + system.length + toolsChars
    const text = Math.max(1, promptTokens - img.inline * IMAGE_TOKENS)
    const observed = total / text
    const old = this.ratios.get(ref)
    if (observed > 0) this.ratios.set(ref, old === undefined ? observed : old * 0.7 + observed * 0.3)
    this.anchors.set(ref, { tokens: promptTokens, count: msgs.length, fixed: system.length + toolsChars, last: msgs.at(-1), inline: img.inline, markers: img.markerTotal })
  }

  ratio(ref: string): number | undefined {
    return this.ratios.get(ref)
  }

  estimate(ref: string, msgs: Msg[], system: string, toolsChars: number): number {
    const a = this.anchors.get(ref)
    const r = this.ratios.get(ref)
    const img = imageLoad(msgs, this.sees(ref))
    if (a && a.count <= msgs.length && (a.count === 0 || msgs[a.count - 1] === a.last)) {
      const added = msgs.slice(a.count)
      const addChars = added.reduce((n, m) => n + chars(m), 0) + (img.markerTotal - a.markers) + (system.length + toolsChars - a.fixed)
      return Math.ceil(Math.max(0, a.tokens + addChars / (r ?? FALLBACK_RATIO) + (img.inline - a.inline) * IMAGE_TOKENS) * MARGIN)
    }
    // sin ancla (otro modelo, o la conversación se acortó): todo con el ratio del destino o los iniciales
    const body =
      r !== undefined
        ? (msgs.reduce((n, m) => n + chars(m), 0) + img.markerTotal + system.length + toolsChars) / r
        : msgs.reduce((n, m) => n + initialTokens(m), 0) + img.markerTotal / INITIAL_RATIO.text + (system.length + toolsChars) / INITIAL_RATIO.code
    return Math.ceil((body + img.inline * IMAGE_TOKENS) * MARGIN)
  }
}

/** Ventana efectiva de un modelo (§9): mín(contexto, límite por petición, tope aprendido, compactAt / 0.8) × 0.9. */
export function effectiveWindow(o: { context: number; perRequest?: number; cap?: number; compactAt: number }): number {
  return Math.floor(Math.min(o.context, o.perRequest ?? Infinity, o.cap ?? Infinity, o.compactAt / 0.8) * 0.9)
}
