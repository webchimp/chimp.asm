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
import type { Msg } from "../core/conversation"

export const INITIAL_RATIO = { code: 3.2, text: 3.8 }
export const FALLBACK_RATIO = 3.0
export const MARGIN = 1.12
export const IMAGE_TOKENS = 1600

const images = (m: Msg) => ("parts" in m && m.parts ? m.parts.filter((p) => p.type === "image").length : 0)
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
}

export class Estimator {
  private anchors = new Map<string, Anchor>()
  private ratios = new Map<string, number>()

  /** Tras una respuesta: `promptTokens` es el tamaño de la petición que llevaba `msgs` (system y herramientas incluidos). */
  anchor(ref: string, promptTokens: number, msgs: Msg[], system: string, toolsChars: number): void {
    if (!(promptTokens > 0)) return
    const total = msgs.reduce((n, m) => n + chars(m), 0) + system.length + toolsChars
    const imgs = msgs.reduce((n, m) => n + images(m), 0)
    const text = Math.max(1, promptTokens - imgs * IMAGE_TOKENS)
    const observed = total / text
    const old = this.ratios.get(ref)
    if (observed > 0) this.ratios.set(ref, old === undefined ? observed : old * 0.7 + observed * 0.3)
    this.anchors.set(ref, { tokens: promptTokens, count: msgs.length, fixed: system.length + toolsChars, last: msgs.at(-1) })
  }

  ratio(ref: string): number | undefined {
    return this.ratios.get(ref)
  }

  estimate(ref: string, msgs: Msg[], system: string, toolsChars: number): number {
    const a = this.anchors.get(ref)
    const r = this.ratios.get(ref)
    if (a && a.count <= msgs.length && (a.count === 0 || msgs[a.count - 1] === a.last)) {
      const added = msgs.slice(a.count)
      const addChars = added.reduce((n, m) => n + chars(m), 0) + (system.length + toolsChars - a.fixed)
      const addImgs = added.reduce((n, m) => n + images(m), 0)
      return Math.ceil(Math.max(0, a.tokens + addChars / (r ?? FALLBACK_RATIO) + addImgs * IMAGE_TOKENS) * MARGIN)
    }
    // sin ancla (otro modelo, o la conversación se acortó): todo con el ratio del destino o los iniciales
    const body = r !== undefined ? (msgs.reduce((n, m) => n + chars(m), 0) + system.length + toolsChars) / r : msgs.reduce((n, m) => n + initialTokens(m), 0) + (system.length + toolsChars) / INITIAL_RATIO.code
    return Math.ceil((body + msgs.reduce((n, m) => n + images(m), 0) * IMAGE_TOKENS) * MARGIN)
  }
}

/** Ventana efectiva de un modelo (§9): mín(contexto, límite por petición, tope aprendido, compactAt / 0.8) × 0.9. */
export function effectiveWindow(o: { context: number; perRequest?: number; cap?: number; compactAt: number }): number {
  return Math.floor(Math.min(o.context, o.perRequest ?? Infinity, o.cap ?? Infinity, o.compactAt / 0.8) * 0.9)
}
