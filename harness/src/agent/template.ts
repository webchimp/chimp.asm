// La plantilla de chat de Qwen3 (tokenizer.chat_template del GGUF) en TypeScript.
// Cada función produce exactamente el texto que produce la plantilla Jinja para esa parte.
import { pyJson } from "./pyjson"

export interface JsonSchemaProp {
  type: "string" | "integer" | "number" | "boolean" | "array" | "object"
  description?: string
  items?: { type: string }
  enum?: string[]
}

export interface ToolSpec {
  name: string
  description: string
  parameters: {
    type: "object"
    properties: Record<string, JsonSchemaProp>
    required?: string[]
  }
}

export interface ToolCallRecord {
  name: string
  arguments: Record<string, unknown> | string
  /** El texto exacto de "arguments" tal como lo emitió el modelo (ParsedCall.rawArguments). Si está,
   * se re-renderiza tal cual (así el historial coincide byte por byte con lo generado); si no, pyJson. */
  rawArguments?: string
  /** Una llamada que no se pudo leer: se vuelve a escribir tal cual la escribió el modelo. */
  invalidRaw?: string
}

/** Resultado de una llamada: "skipped" = no corrió por Esc; "denied" = el usuario o la política la negó. */
export type ToolResultStatus = "ok" | "error" | "denied" | "skipped"

export type Msg =
  | { role: "system"; content: string }
  | { role: "user"; content: string }
  | { role: "assistant"; content: string; reasoning?: string; toolCalls?: ToolCallRecord[] }
  /** `status`: cómo terminó la llamada (para el historial de sesiones); la plantilla lo ignora. */
  | { role: "tool"; content: string; name?: string; status?: ToolResultStatus }

const TOOLS_HEAD =
  "# Tools\n\nYou may call one or more functions to assist with the user query.\n\nYou are provided with function signatures within <tools></tools> XML tags:\n<tools>"
const TOOLS_TAIL =
  '\n</tools>\n\nFor each function call, return a json object with function name and arguments within <tool_call></tool_call> XML tags:\n<tool_call>\n{"name": <function-name>, "arguments": <args-json-object>}\n</tool_call><|im_end|>\n'

export const stripNl = (s: string) => s.replace(/^\n+|\n+$/g, "")
export const lstripNl = (s: string) => s.replace(/^\n+/, "")
const rstripNl = (s: string) => s.replace(/\n+$/, "")

export function renderSystem(system: string | null, tools: ToolSpec[]): string {
  if (tools.length === 0) return system === null ? "" : `<|im_start|>system\n${system}<|im_end|>\n`
  let s = "<|im_start|>system\n"
  if (system !== null) s += system + "\n\n"
  s += TOOLS_HEAD
  for (const t of tools) s += "\n" + pyJson({ type: "function", function: t })
  return s + TOOLS_TAIL
}

export const renderUser = (content: string) => `<|im_start|>user\n${content}<|im_end|>\n`

export function renderToolCalls(calls: ToolCallRecord[], content: string): string {
  let s = ""
  calls.forEach((c, i) => {
    if ((i === 0 && content) || i > 0) s += "\n"
    if (c.invalidRaw !== undefined) {
      s += `<tool_call>\n${c.invalidRaw}\n</tool_call>`
      return
    }
    const args = c.rawArguments ?? (typeof c.arguments === "string" ? c.arguments : pyJson(c.arguments))
    s += `<tool_call>\n{"name": "${c.name}", "arguments": ${args}}\n</tool_call>`
  })
  return s
}

/** content y reasoning como los calcula la plantilla (reasoning_content, o el texto partido en </think>). */
export function splitThink(m: { content: string; reasoning?: string }): { content: string; reasoning: string } {
  if (m.reasoning !== undefined) return { content: m.content, reasoning: m.reasoning }
  if (!m.content.includes("</think>")) return { content: m.content, reasoning: "" }
  const parts = m.content.split("</think>")
  return {
    content: lstripNl(parts.at(-1)!),
    reasoning: lstripNl(rstripNl(parts[0]!).split("<think>").at(-1)!),
  }
}

/** Un mensaje de asistente completo. `withThink`: la forma de los turnos posteriores a la última
 * pregunta del usuario (con su bloque <think>); si no, la forma "histórica" sin razonamiento. */
export function renderAssistant(
  m: { content: string; reasoning?: string; toolCalls?: ToolCallRecord[] },
  withThink: boolean,
): string {
  const { content, reasoning } = splitThink(m)
  let s = withThink
    ? `<|im_start|>assistant\n<think>\n${stripNl(reasoning)}\n</think>\n\n${lstripNl(content)}`
    : `<|im_start|>assistant\n${content}`
  if (m.toolCalls?.length) s += renderToolCalls(m.toolCalls, content)
  return s + "<|im_end|>\n"
}

export const toolResponse = (content: string) => `\n<tool_response>\n${content}\n</tool_response>`
export const renderToolGroup = (contents: string[]) =>
  "<|im_start|>user" + contents.map(toolResponse).join("") + "<|im_end|>\n"

export const generationPrompt = (think: boolean) =>
  think ? "<|im_start|>assistant\n" : "<|im_start|>assistant\n<think>\n\n</think>\n\n"

const isToolWrapped = (c: string) => c.startsWith("<tool_response>") && c.endsWith("</tool_response>")

/** Índice de la última pregunta real del usuario (ns.last_query_index de la plantilla). */
export function lastQueryIndex(msgs: Msg[]): number {
  for (let i = msgs.length - 1; i >= 0; i--) {
    const m = msgs[i]!
    if (m.role === "user" && !isToolWrapped(m.content)) return i
  }
  return msgs.length - 1
}

/** `index === PREAMBLE` (-1): el bloque de system y/o herramientas (cubre el mensaje system de msgs[0],
 * si hay). Cualquier otro valor es el índice en `msgs` del primer mensaje del pedazo (único por pedazo). */
export const PREAMBLE = -1

export interface Chunk {
  index: number
  text: string
}

/** El texto de la plantilla partido por mensaje (un grupo de mensajes "tool" va en el pedazo del
 * primero). Concatenar los pedazos da exactamente la plantilla sin `add_generation_prompt`.
 * Para el kvStart de la Tarea 6: el pedazo PREAMBLE es el prefijo fijo; luego un pedazo por mensaje. */
export function renderChunks(msgs: Msg[], tools: ToolSpec[]): Chunk[] {
  const out: Chunk[] = []
  const first = msgs[0]
  const sys = renderSystem(first?.role === "system" ? first.content : null, tools)
  const lq = lastQueryIndex(msgs)
  let i = 0
  if (sys) out.push({ index: PREAMBLE, text: sys })
  if (first?.role === "system") i = 1
  for (; i < msgs.length; i++) {
    const m = msgs[i]!
    if (m.role === "user" || m.role === "system") {
      out.push({ index: i, text: `<|im_start|>${m.role}\n${m.content}<|im_end|>\n` })
    } else if (m.role === "assistant") {
      let withThink = false
      if (i > lq) {
        withThink = i === msgs.length - 1 || splitThink(m).reasoning.trim() !== ""
      }
      out.push({ index: i, text: renderAssistant(m, withThink) })
    } else {
      const contents: string[] = []
      const start = i
      while (i < msgs.length && msgs[i]!.role === "tool") contents.push(msgs[i++]!.content)
      i--
      out.push({ index: start, text: renderToolGroup(contents) })
    }
  }
  return out
}

export function renderConversation(
  msgs: Msg[],
  tools: ToolSpec[],
  opts: { addGenerationPrompt: boolean; think: boolean },
): string {
  const body = renderChunks(msgs, tools)
    .map((c) => c.text)
    .join("")
  return opts.addGenerationPrompt ? body + generationPrompt(opts.think) : body
}
