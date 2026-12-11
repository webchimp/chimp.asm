// Sub-llamada de visión (spec SP5 §13.4): si el modelo activo no ve, cada imagen nueva de un resultado se describe con la
// cadena "vision" del nivel (respeta privacidad y consentimiento como cualquier otra petición) y el texto se agrega al
// resultado con el modelo que lo escribió. Sin modelo de visión permitido, solo el reporte de texto y una nota.
//
// Invariantes:
// - En el nivel local nunca hay petición (ni se llama a `run`): solo la nota.
// - Nunca se cambia un resultado en su lugar (Task 22): describeImages regresa objetos nuevos para los que cambian; los
//   demás son los mismos.
// - Un fallo de la sub-llamada (cuota, red, Esc) no pierde el resultado: queda con la nota "no visual review: <motivo>" y
//   las imágenes que siguen ya no se piden en ese paso.
// - La sub-llamada es como un pedido auxiliar (Router.runAux, clase vision): sin modelo pegado, sin el pin de /model, sin
//   avisos de fallback y un solo aviso corto con el modelo que contestó; razonamiento al mínimo (como aux) y 1,024 tokens.
import type { ContentPart, ImageRef, Msg } from "./conversation"
import { errMsg, Interrupted, isInterrupt } from "./errors"
import { IMAGE_TOKENS } from "../providers/estimate"
import type { CallResult, PrivacyLevel } from "../providers/types"
import { label, type Router } from "../router/router"

export const VISION_PROMPT = (focus: string) =>
  `You are reviewing a rendered web page for a coding agent. Report concrete visual defects: broken or missing images, overlapping or clipped text, low contrast, layout broken at this width, empty areas, generic template look. Focus: ${focus || "overall"}. Be specific about positions. At most 200 words.`

/** El prompt para las imágenes que adjunta el usuario (no son páginas web: capturas, diseños, errores). */
export const USER_IMAGE_PROMPT =
  "The user attached this image to a message for a coding agent that cannot see images. Describe everything relevant to the task: all visible text verbatim (code, errors, logs, UI labels), the layout and UI elements, diagrams and their relations; colors only when they matter. Be precise and complete. At most 400 words."

/** El prompt de sistema de la sub-llamada (algunos proveedores rechazan uno vacío). */
export const VISION_SYSTEM = "You review screenshots and images for a coding agent."

/** max_tokens de la sub-llamada (como el resumen de una compactación). */
export const VISION_MAX_TOKENS = 1024

/** Lo que hace la sub-llamada: el texto y quién lo escribió ("<proveedor> · <modelo>"); null si el nivel no permite ningún
 * modelo con visión (sin petición). Lanza si había alguno pero ninguno contestó. */
export type VisionRun = (prompt: string, images: ImageRef[]) => Promise<{ text: string; by: string } | null>

const imagesIn = (parts: readonly ContentPart[] | undefined): ImageRef[] =>
  (parts ?? []).filter((p): p is Extract<ContentPart, { type: "image" }> => p.type === "image").map((p) => p.ref)

export const noVisualReview = (why: string) => `no visual review: ${why}`
const notAllowed = (level: PrivacyLevel) => noVisualReview(`no vision model is allowed at the ${level} level`)

/**
 * Agrega a cada resultado con imágenes la revisión de la sub-llamada (`[vision <proveedor> · <modelo>] …`) o la nota de
 * por qué no la hay. Regresa la lista con objetos nuevos para los resultados que cambiaron (en el mismo orden).
 */
export async function describeImages(o: {
  results: CallResult[]
  run: VisionRun
  level: PrivacyLevel
  focusOf: (r: CallResult) => string
  /** El prompt de la sub-llamada (por omisión, la revisión de página web: VISION_PROMPT con el foco). */
  prompt?: (r: CallResult) => string
}): Promise<CallResult[]> {
  const out: CallResult[] = []
  /** Un fallo de la sub-llamada en este paso: las demás imágenes ya no se piden. */
  let stopped: string | null = null
  for (const r of o.results) {
    const imgs = imagesIn(r.parts)
    if (imgs.length === 0) {
      out.push(r)
      continue
    }
    let note: string
    if (o.level === "local") note = notAllowed("local")
    else if (stopped !== null) note = noVisualReview(stopped)
    else {
      try {
        const got = await o.run(o.prompt ? o.prompt(r) : VISION_PROMPT(o.focusOf(r)), imgs)
        note = got ? `[vision ${got.by}] ${got.text.trim()}` : notAllowed(o.level)
      } catch (e) {
        stopped = isInterrupt(e) ? "interrupted by the user" : errMsg(e)
        note = noVisualReview(stopped)
      }
    }
    out.push({ ...r, content: `${r.content}${r.content ? "\n\n" : ""}${note}` })
  }
  return out
}

/**
 * La sub-llamada con el ruteo: la cadena `vision` del nivel (Router.runAux con la clase vision), con un mensaje `user` con
 * el prompt fijo y las imágenes en `parts` (la traducción las manda en línea: la clase vision siempre va con visión).
 * null sin ningún modelo con visión que el nivel permita (Router.hasAllowed); Interrupted con Esc.
 */
export function routerVision(router: Router, signal: () => AbortSignal): VisionRun {
  return async (prompt, images) => {
    if (!router.hasAllowed("vision")) return null
    const msg: Msg = { role: "user", content: prompt, parts: images.map((ref): ContentPart => ({ type: "image", ref })) }
    const conv = { messages: [{ role: "system", content: "" } as Msg, msg] }
    const need = Math.ceil(prompt.length / 3) + images.length * IMAGE_TOKENS + VISION_MAX_TOKENS
    const r = await router.runAux(
      (c, f) => ({ conv, model: c.model, tools: [], maxTokens: VISION_MAX_TOKENS, think: false, class: "vision", system: VISION_SYSTEM, ...(f.flatten ? { flatten: true } : {}) }),
      need,
      signal(),
      { cls: "vision" },
    )
    if (r.kind !== "ok") throw new Error("no vision model is available right now")
    if (r.result.finish === "interrupted") throw new Interrupted()
    const text = r.result.msg.content.trim()
    if (!text) throw new Error(`${label(r.cand)} wrote no review${r.result.finish === "length" ? ` (it used its ${VISION_MAX_TOKENS} output tokens reasoning)` : ""}`)
    return { text, by: label(r.cand) }
  }
}
