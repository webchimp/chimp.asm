// Traducción de la conversación neutral a mensajes de chat/completions (spec SP5 §4.4). Reglas:
// - el sistema va primero con el texto de la sesión (messages[0] se ignora: Decisión 2);
// - ids faltantes por posición (assignCallIds), y remapeados si el perfil exige un formato (la conversación guarda los suyos);
// - el razonamiento propio (local o de otro modelo) nunca se manda; los `extras` solo al mismo "<proveedor>:<modelo>";
// - una llamada inválida va como texto del asistente junto con su resultado (no hay id que emparejar);
// - la nota <environment> y la memoria del proyecto viajan dentro del primer mensaje de usuario (no se quitan);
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

export function toOpenAIMessages(msgs0: Msg[], system: string, o: TranslateOptions): { messages: OpenAIMessage[]; ids: Map<string, string> } {
  const msgs = assignCallIds(o.flatten ? flattenCurrentTurn(msgs0) : msgs0)
  const ids = new Map<string, string>()
  let n = 0
  const mapId = (id: string) => {
    let v = ids.get(id)
    if (v === undefined) {
      v = o.idFormat ? o.idFormat(++n) : id
      ids.set(id, v)
    }
    return v
  }
  // ids de llamadas inválidas → mensaje de asistente que las lleva (sus resultados se vuelven texto)
  const invalid = new Map<string, OpenAIMessage>()
  const out: OpenAIMessage[] = [{ role: "system", content: system }]
  for (const m of msgs) {
    if (m.role === "system") continue
    if (m.role === "user") {
      out.push({ role: "user", content: m.content + imageMarkers(m) })
    } else if (m.role === "assistant") {
      const ex = messageExtrasFor(m, o.key)
      const calls: OpenAIToolCall[] = []
      const texts: string[] = m.content ? [m.content] : []
      // los extras van primero: nunca pisan role/content/tool_calls/id/function
      const msg: OpenAIMessage = { ...(ex?.message ?? {}), role: "assistant", content: "" }
      for (const c of m.toolCalls ?? []) {
        if (c.invalidRaw !== undefined) {
          invalid.set(c.id!, msg)
          texts.push(`[invalid tool call] ${c.invalidRaw}`)
          continue
        }
        const extra = ex && Object.hasOwn(ex.calls, c.id!) ? ex.calls[c.id!]! : {}
        calls.push({ ...extra, id: mapId(c.id!), type: "function", function: { name: c.name, arguments: argsText(c.arguments) } })
      }
      msg.content = texts.join("\n")
      if (calls.length) {
        msg.tool_calls = calls
        if (msg.content === "") msg.content = null
      } else delete msg.tool_calls
      out.push(msg)
    } else {
      const a = m.toolCallId !== undefined ? invalid.get(m.toolCallId) : undefined
      if (a) {
        a.content = `${(a.content as string | null) ?? ""}\n→ ${m.content}`
      } else if (m.toolCallId === undefined) {
        out.push({ role: "user", content: `[tool result] ${m.content}` })
      } else {
        out.push({ role: "tool", tool_call_id: mapId(m.toolCallId), content: m.content + imageMarkers(m) })
      }
    }
  }
  return { messages: out, ids }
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
    }
  }
  const text = blocks.map((b) => b.join("\n")).join("\n")
  return [...msgs.slice(0, q + 1), { role: "user", content: `Tool calls made so far in this turn and their results:\n${text}` }]
}
