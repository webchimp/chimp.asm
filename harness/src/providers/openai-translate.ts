// Traducción de la conversación neutral a mensajes de chat/completions (spec SP5 §4.4). Reglas:
// - el sistema va primero con el texto de la sesión (messages[0] se ignora: Decisión 2);
// - ids faltantes por posición (assignCallIds), y remapeados si el perfil exige un formato (la conversación guarda los suyos);
// - el razonamiento propio (local o de otro modelo) nunca se manda; los `extras` solo al mismo "<proveedor>:<modelo>";
// - una llamada inválida va como texto del asistente junto con su resultado (no hay id que emparejar);
// - la nota <environment> y la memoria del proyecto viajan dentro del primer mensaje de usuario (no se quitan);
// - el historial siempre sale válido: llamadas sin resultado reciben uno sintético, resultados huérfanos y notas de sistema pasan a texto de usuario,
//   asistentes vacíos se omiten, ids únicos por ocurrencia y usuarios consecutivos se fusionan;
// - imágenes: Task 47 (aquí, un marcador de texto).
import { assignCallIds, type AssistantMsg, type Msg } from "../core/conversation"
import { lastQueryIndex, type ToolSpec } from "../agent/template"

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
const imageMarkers = (m: { parts?: { type: string; ref?: { path: string; width: number; height: number } }[] }) =>
  (m.parts ?? []).filter((p) => p.type === "image" && p.ref).map((p) => `\n[image ${p.ref!.path} ${p.ref!.width}x${p.ref!.height}]`).join("")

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
  const close = () => {
    if (!block) return
    for (const c of block.calls) if (!c.done) out.push({ role: "tool", tool_call_id: c.sent, content: INTERRUPTED })
    block = null
    for (const t of deferred) out.push({ role: "user", content: t })
    deferred.length = 0
  }
  const degraded = (text: string) => (block ? deferred.push(text) : out.push({ role: "user", content: text }))
  msgs.forEach((m, i) => {
    if (m.role === "system") {
      if (i === 0) return
      close()
      out.push({ role: "user", content: `[note] ${m.content}` })
    } else if (m.role === "user") {
      close()
      out.push({ role: "user", content: m.content + imageMarkers(m) })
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
        const extra = ex && Object.hasOwn(ex.calls, c.id!) ? ex.calls[c.id!]! : {}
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
      if (id !== undefined && b) {
        if (b.invalid.has(id)) {
          b.msg.content = `${(b.msg.content as string | null) ?? ""}\n→ ${m.content}`
          return
        }
        const c = b.calls.find((x) => x.id === id && !x.done)
        if (c) {
          c.done = true
          out.push({ role: "tool", tool_call_id: c.sent, content: m.content + imageMarkers(m) })
          return
        }
      }
      degraded(`[tool result] ${m.content}`)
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
      const block = m.toolCallId !== undefined ? byId.get(m.toolCallId) : undefined
      if (block) block.push(`→ ${m.content}`)
      else blocks.push([`→ ${m.content}`])
    } else if (m.role === "user") extra.push(m)
    else extra.push({ role: "user", content: `[note] ${m.content}` })
  }
  const text = blocks.map((b) => b.join("\n")).join("\n")
  return [...msgs.slice(0, q + 1), { role: "user", content: `Tool calls made so far in this turn and their results:\n${text}` }, ...extra]
}
