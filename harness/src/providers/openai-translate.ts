// Traducción de la conversación neutral a mensajes de chat/completions (spec SP5 §4.4). Reglas:
// - el sistema va primero con el texto de la sesión (messages[0] se ignora: Decisión 2);
// - ids faltantes por posición (assignCallIds), y remapeados si el perfil exige un formato (la conversación guarda los suyos);
// - el razonamiento propio (local o de otro modelo) nunca se manda; los `extras` solo al mismo "<proveedor>:<modelo>";
// - con `fillerSignature` (perfil de Gemini) las llamadas ajenas del turno en curso llevan esa firma de relleno en lugar
//   de aplanar; las de turnos anteriores van como siempre;
// - una llamada inválida va como texto del asistente junto con su resultado (no hay id que emparejar);
// - la nota <environment> y la memoria del proyecto viajan dentro del primer mensaje de usuario (no se quitan);
// - el historial siempre sale válido: llamadas sin resultado reciben uno sintético, resultados huérfanos y notas de sistema pasan a texto de usuario,
//   asistentes vacíos se omiten, ids únicos por ocurrencia y usuarios consecutivos se fusionan;
// - imágenes (Task 47, spec §13.4): con `vision` (el modelo ve), las de los dos últimos pasos con imágenes (los resultados
//   de una misma respuesta del asistente son un paso) van en línea como data URL en un mensaje `user` justo después de los
//   `tool` de su paso ("Screenshots from call <id>"; los `tool` de chat/completions solo admiten texto); el resto, y todas
//   sin `vision`, como marcador de texto con la ruta (el modelo puede volver a verlas con view_image). Una imagen que ya
//   no se puede leer (borrada o alterada) va como "[image missing: <ruta>]". La elección (inlineImageIndices) la usa también el
//   Estimator, para contar IMAGE_TOKENS solo por las imágenes que van en línea. Un mensaje del usuario con imágenes
//   (@imagen.png, la sub-llamada de visión: Task 50) es un paso por sí mismo y, en línea, lleva su texto y sus imágenes.
import { assignCallIds, type AssistantMsg, type ImageRef, type Msg } from "../core/conversation"
import { lastQueryIndex, type ToolSpec } from "../agent/template"
import { dataUrl, imagesOf, withImageMarkers } from "../images"

export type OpenAIPart = { type: "text"; text: string } | { type: "image_url"; image_url: { url: string } }
export interface OpenAIToolCall {
  id: string
  type: "function"
  function: { name: string; arguments: string }
  [k: string]: unknown
}
export interface OpenAIMessage {
  role: "system" | "user" | "assistant" | "tool"
  content: string | OpenAIPart[] | null
  tool_calls?: OpenAIToolCall[]
  tool_call_id?: string
  [k: string]: unknown
}
export interface TranslateOptions {
  key: string
  /** Aplana el turno actual (flattenCurrentTurn) antes de traducir. */
  flatten?: boolean
  idFormat?: (n: number) => string
  /** El modelo ve imágenes (ModelInfo.vision): las de los dos últimos pasos con imágenes van en línea. */
  vision?: boolean
  /** Firma de relleno del perfil (ProviderProfile.fillerSignature, solo Gemini): las llamadas del turno en curso de un
   * mensaje sin extras de este modelo la llevan en extra_content.google.thought_signature en lugar de aplanar. */
  fillerSignature?: string
}

/** Cuántos pasos con imágenes (los más recientes) llevan sus imágenes en línea. */
export const INLINE_IMAGE_STEPS = 2

/**
 * Los índices de los mensajes `tool` cuyas imágenes van en línea para un modelo que ve: los de los INLINE_IMAGE_STEPS
 * últimos pasos con imágenes. Un paso son los `tool` seguidos después de un mismo mensaje (el asistente que los pidió).
 */
export function inlineImageIndices(msgs: readonly Msg[]): Set<number> {
  const steps = new Map<number, number[]>()
  let step = -1
  msgs.forEach((m, i) => {
    // un mensaje del usuario con imágenes (@imagen.png, la sub-llamada de visión: Task 50) es un paso por sí mismo
    if (m.role === "user" && imagesOf(m).length > 0) {
      step = i
      steps.set(i, [i])
      return
    }
    if (m.role !== "tool") {
      step = i
      return
    }
    if (imagesOf(m).length === 0) return
    const l = steps.get(step)
    if (l) l.push(i)
    else steps.set(step, [i])
  })
  // un Map recorre sus claves en orden de inserción, que aquí es el de los pasos
  return new Set([...steps.keys()].slice(-INLINE_IMAGE_STEPS).flatMap((k) => steps.get(k)!))
}

/**
 * Forma de `extras.data` (la llena el proveedor al recibir la respuesta):
 *   { message?: campos extra del mensaje de asistente; calls?: { [callId]: campos extra de esa llamada } }
 * Solo se reproducen si `extras.key` == "<proveedor>:<modelo>" de la petición.
 */
export const EXTRAS_SHAPE = "extras.data = { message?: Record<string, unknown>; calls?: Record<callId, Record<string, unknown>> }"

// Copia solo claves propias (seguro ante "__proto__" / "constructor" que vengan de una sesión en disco).
const own = (o: unknown): Record<string, unknown> => {
  const r: Record<string, unknown> = {}
  if (o && typeof o === "object" && !Array.isArray(o))
    for (const k of Object.keys(o)) if (k !== "__proto__") Object.defineProperty(r, k, { value: (o as Record<string, unknown>)[k], enumerable: true, writable: true, configurable: true })
  return r
}

export function messageExtrasFor(m: AssistantMsg, key: string): { message: Record<string, unknown>; calls: Record<string, Record<string, unknown>> } | null {
  if (!m.extras || m.extras.key !== key) return null
  const d = m.extras.data as { message?: unknown; calls?: unknown } | null
  const calls: Record<string, Record<string, unknown>> = {}
  for (const [id, v] of Object.entries(own(d?.calls))) Object.defineProperty(calls, id, { value: own(v), enumerable: true, writable: true, configurable: true })
  return { message: own(d?.message), calls }
}

const argsText = (a: Record<string, unknown> | string) => (typeof a === "string" ? a : JSON.stringify(a))
/** El contenido con el marcador de cada imagen que todavía no nombra (images.ts withImageMarkers). */
const withMarkers = (m: Msg) => ("parts" in m ? withImageMarkers(m.content, m.parts) : m.content)

export const INTERRUPTED = "[no result: the tool call was interrupted]"

type UserContent = string | OpenAIPart[] | null
const asParts = (c: UserContent): OpenAIPart[] => (Array.isArray(c) ? c : [{ type: "text", text: c ?? "" }])
function mergeUsers(list: OpenAIMessage[]): OpenAIMessage[] {
  const r: OpenAIMessage[] = []
  for (const m of list) {
    const p = r[r.length - 1]
    if (p && p.role === "user" && m.role === "user") {
      p.content = typeof p.content === "string" && typeof m.content === "string" ? `${p.content}\n\n${m.content}` : [...asParts(p.content), ...asParts(m.content)]
    } else r.push(m)
  }
  return r
}

interface OpenBlock {
  msg: OpenAIMessage
  calls: { id: string; sent: string; done: boolean }[]
  invalid: Set<string>
}

export function toOpenAIMessages(msgs0: Msg[], system: string, o: TranslateOptions): { messages: OpenAIMessage[]; ids: Map<string, string> } {
  const msgs = assignCallIds(o.flatten ? flattenCurrentTurn(msgs0) : msgs0)
  const ids = new Map<string, string>()
  const used = new Set<string>()
  let n = 0
  // un id enviado por cada ocurrencia de llamada (el mismo id de la conversación puede repetirse en turnos distintos)
  const mapId = (id: string) => {
    let v = o.idFormat ? o.idFormat(++n) : id
    if (used.has(v)) {
      let k = 2
      while (used.has(`${v}_${k}`)) k++
      v = `${v}_${k}`
    }
    used.add(v)
    if (!ids.has(id)) ids.set(id, v)
    return v
  }
  const out: OpenAIMessage[] = [{ role: "system", content: system }]
  let block: OpenBlock | null = null
  const deferred: string[] = [] // resultados degradados dentro de un bloque: salen cuando el bloque se cierra
  // imágenes en línea del paso abierto: salen en un mensaje `user` después de todos sus `tool`
  const inline = o.vision ? inlineImageIndices(msgs) : new Set<number>()
  let shots: { ids: string[]; refs: ImageRef[] } | null = null
  const addShots = (id: string | undefined, refs: ImageRef[]) => {
    shots ??= { ids: [], refs: [] }
    if (id !== undefined && !shots.ids.includes(id)) shots.ids.push(id)
    shots.refs.push(...refs)
  }
  /** Cada imagen como data URL; la que ya no se puede leer, como "[image missing: <ruta>]". */
  const imageContent = (refs: ImageRef[]): OpenAIPart[] =>
    refs.map((r): OpenAIPart => {
      try {
        return { type: "image_url", image_url: { url: dataUrl(r) } }
      } catch {
        return { type: "text", text: `[image missing: ${r.path}]` }
      }
    })
  const flushShots = () => {
    if (!shots) return
    const content: OpenAIPart[] = [{ type: "text", text: shots.ids.length ? `Screenshots from call ${shots.ids.join(", ")}` : "Screenshots" }, ...imageContent(shots.refs)]
    shots = null
    out.push({ role: "user", content })
  }
  const close = () => {
    if (!block) return
    for (const c of block.calls) if (!c.done) out.push({ role: "tool", tool_call_id: c.sent, content: INTERRUPTED })
    block = null
    flushShots()
    for (const t of deferred) out.push({ role: "user", content: t })
    deferred.length = 0
  }
  const degraded = (text: string) => (block ? deferred.push(text) : out.push({ role: "user", content: text }))
  // firma de relleno (§4.4): solo para las llamadas después de la última pregunta (el turno en curso); con el turno
  // aplanado ya no hay llamadas ahí
  const fillerFrom = o.fillerSignature ? lastQueryIndex(msgs) : msgs.length
  const filler = o.fillerSignature ? { extra_content: { google: { thought_signature: o.fillerSignature } } } : {}
  msgs.forEach((m, i) => {
    if (m.role === "system") {
      if (i === 0) return
      close()
      out.push({ role: "user", content: `[note] ${m.content}` })
    } else if (m.role === "user") {
      close()
      // sus imágenes en línea (un modelo que ve, entre los dos últimos pasos con imágenes) o como marcador
      out.push({ role: "user", content: inline.has(i) ? [{ type: "text", text: m.content }, ...imageContent(imagesOf(m))] : withMarkers(m) })
    } else if (m.role === "assistant") {
      close()
      const ex = messageExtrasFor(m, o.key)
      const calls: OpenAIToolCall[] = []
      const open: OpenBlock = { msg: { role: "assistant", content: "" }, calls: [], invalid: new Set() }
      const texts: string[] = m.content ? [m.content] : []
      // los extras van primero: nunca pisan role/content/tool_calls/id/function
      const msg: OpenAIMessage = { ...(ex?.message ?? {}), role: "assistant", content: "" }
      open.msg = msg
      for (const c of m.toolCalls ?? []) {
        if (c.invalidRaw !== undefined) {
          open.invalid.add(c.id!)
          texts.push(`[invalid tool call] ${c.invalidRaw}`)
          continue
        }
        // los extras de este modelo (su firma real); un mensaje sin ellos (de otro modelo) en el turno en curso, la firma
        // de relleno si el perfil la tiene. Las llamadas en paralelo del mismo modelo sin entrada en extras siguen sin
        // nada (Gemini solo firma la primera de cada paso)
        const extra = ex && Object.hasOwn(ex.calls, c.id!) ? ex.calls[c.id!]! : !ex && i > fillerFrom ? filler : {}
        const sent = mapId(c.id!)
        open.calls.push({ id: c.id!, sent, done: false })
        calls.push({ ...extra, id: sent, type: "function", function: { name: c.name, arguments: argsText(c.arguments) } })
      }
      msg.content = texts.join("\n")
      if (calls.length) {
        msg.tool_calls = calls
        if (msg.content === "") msg.content = null
      } else delete msg.tool_calls
      if (!calls.length && msg.content === "") return // solo razonamiento: no hay nada que mandar
      out.push(msg)
      block = open
    } else {
      const id = m.toolCallId
      const b = block as OpenBlock | null
      // en línea: el `tool` lleva solo su texto y las imágenes salen tras el paso; si no, el marcador de cada una
      const inl = inline.has(i)
      const text = inl ? m.content : withMarkers(m)
      if (id !== undefined && b) {
        if (b.invalid.has(id)) {
          b.msg.content = `${(b.msg.content as string | null) ?? ""}\n→ ${text}`
          if (inl) addShots(id, imagesOf(m))
          return
        }
        const c = b.calls.find((x) => x.id === id && !x.done)
        if (c) {
          c.done = true
          out.push({ role: "tool", tool_call_id: c.sent, content: text })
          if (inl) addShots(c.sent, imagesOf(m))
          return
        }
      }
      degraded(`[tool result] ${text}`)
      if (inl) {
        addShots(id, imagesOf(m))
        // sin bloque abierto el texto ya salió: las imágenes van justo después (los `user` seguidos se unen)
        if (!block) flushShots()
      }
    }
  })
  close()
  return { messages: mergeUsers(out), ids }
}

export const toOpenAITools = (specs: ToolSpec[]) => specs.map((f) => ({ type: "function" as const, function: f }))

/**
 * Aplanado (§4.4): lo que sigue a la última pregunta del usuario (asistentes con llamadas y resultados) se vuelve un solo
 * mensaje de usuario con su transcripción. Es el camino universal ante un 400 de historial ajeno.
 */
export function flattenCurrentTurn(msgs0: Msg[]): Msg[] {
  const msgs = assignCallIds(msgs0)
  const q = lastQueryIndex(msgs)
  if (q < 0 || q >= msgs.length - 1) return msgs
  // cada entrada es un bloque (texto suelto, o llamada + sus resultados); sin indexOf: dos llamadas iguales no chocan
  const blocks: string[][] = []
  const byId = new Map<string, string[]>()
  const extra: Msg[] = [] // usuarios (y notas de sistema) posteriores a la última pregunta: no se pierden
  for (const m of msgs.slice(q + 1)) {
    if (m.role === "assistant") {
      if (m.content) blocks.push([`[assistant] ${m.content}`])
      for (const c of m.toolCalls ?? []) {
        const block = [c.invalidRaw !== undefined ? `[invalid tool call] ${c.invalidRaw}` : `[tool call ${c.name} ${argsText(c.arguments)}]`]
        blocks.push(block)
        if (c.id) byId.set(c.id, block)
      }
    } else if (m.role === "tool") {
      // las imágenes del turno aplanado quedan como marcador (el texto plano no lleva data URLs)
      const block = m.toolCallId !== undefined ? byId.get(m.toolCallId) : undefined
      if (block) block.push(`→ ${withMarkers(m)}`)
      else blocks.push([`→ ${withMarkers(m)}`])
    } else if (m.role === "user") extra.push(m)
    else extra.push({ role: "user", content: `[note] ${m.content}` })
  }
  const text = blocks.map((b) => b.join("\n")).join("\n")
  return [...msgs.slice(0, q + 1), { role: "user", content: `Tool calls made so far in this turn and their results:\n${text}` }, ...extra]
}
