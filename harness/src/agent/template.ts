// La plantilla de chat de Qwen3 (tokenizer.chat_template del GGUF) en TypeScript.
// Cada función produce exactamente el texto que produce la plantilla Jinja para esa parte.
//
// Dos formas del mismo texto:
// - Llana (por omisión): la de la plantilla Jinja, byte por byte. Para mostrar, sesiones y pruebas.
// - Para el motor (`wire = true`, va con MFEED/MTOKENIZE): igual, pero cada token especial de la estructura
//   (<|im_start|>, <|im_end|>, <think>, <tool_call>, <tool_response>… y sus cierres) lleva antes el
//   marcador MARK (un byte 0x00). El contenido (texto del usuario, archivos, salidas de herramientas, texto
//   libre del modelo) va sin marcar: si trae el texto de un especial, el motor lo lee como texto común, así
//   que no puede inyectar estructura. Un 0x00 dentro del contenido sería un marcador falso: el contenido no
//   debe traerlos (el agente los cambia por U+FFFD al crear cada mensaje; aquí se repite por si acaso).
//   Siempre vale plainText(forma para el motor) === forma llana, si el contenido no trae 0x00.
import { pyJson } from "./pyjson"

/** El marcador de MFEED/MTOKENIZE: un especial solo es su id justo después de este byte. */
export const MARK = "\0"

/** La forma llana de un texto para el motor (sin marcadores). */
export const plainText = (s: string) => s.replaceAll(MARK, "")

/** Cambia cada 0x00 del contenido por U+FFFD: así ningún contenido trae un marcador falso. */
export const REPLACEMENT_CHAR = String.fromCharCode(0xfffd)
export const noNul = (s: string) => (s.includes(MARK) ? s.replaceAll(MARK, REPLACEMENT_CHAR) : s)

/** Los textos de los 26 especiales de Qwen3 (ids 151643–151668). El agente pregunta al motor cuáles son
 * especiales de verdad (con MTOKENIZE de "\0" + texto), así funciona igual con el modelo sintético. */
export const SPECIAL_TEXTS: readonly string[] = [
  "<|endoftext|>",
  "<|im_start|>",
  "<|im_end|>",
  "<|object_ref_start|>",
  "<|object_ref_end|>",
  "<|box_start|>",
  "<|box_end|>",
  "<|quad_start|>",
  "<|quad_end|>",
  "<|vision_start|>",
  "<|vision_end|>",
  "<|vision_pad|>",
  "<|image_pad|>",
  "<|video_pad|>",
  "<tool_call>",
  "</tool_call>",
  "<|fim_prefix|>",
  "<|fim_middle|>",
  "<|fim_suffix|>",
  "<|fim_pad|>",
  "<|repo_name|>",
  "<|file_sep|>",
  "<tool_response>",
  "</tool_response>",
  "<think>",
  "</think>",
]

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
  /** Forma para el motor de rawArguments / invalidRaw cuando el modelo generó ids especiales dentro (con
   * MARK antes de cada uno). Solo vale si plainText(marcado) es igual a la forma llana; si no, se ignora. */
  rawArgumentsMarked?: string
  invalidRawMarked?: string
}

/** Resultado de una llamada: "skipped" = no corrió por Esc; "denied" = el usuario o la política la negó. */
export type ToolResultStatus = "ok" | "error" | "denied" | "skipped"

/** Forma para el motor de partes de un mensaje de asistente cuyo texto trae ids especiales que generó el
 * modelo (MARK antes de cada uno). Solo vale si plainText(marcado) es igual a la forma llana. */
export interface MarkedParts {
  content?: string
  reasoning?: string
}

export type Msg =
  | { role: "system"; content: string }
  | { role: "user"; content: string }
  | { role: "assistant"; content: string; reasoning?: string; toolCalls?: ToolCallRecord[]; marked?: MarkedParts }
  /** `status`: cómo terminó la llamada (para el historial de sesiones); la plantilla lo ignora. */
  | { role: "tool"; content: string; name?: string; status?: ToolResultStatus }

const mk = (wire: boolean) => (wire ? MARK : "")

/** El contenido en la forma pedida: llana tal cual; para el motor, la forma marcada si es válida, o el texto
 * sin 0x00. */
function body(plain: string, wire: boolean, marked?: string): string {
  if (!wire) return plain
  if (marked !== undefined && plainText(marked) === plain) return marked
  return noNul(plain)
}

// <tools> no es un token especial: esta parte no lleva marcadores
const TOOLS_HEAD =
  "# Tools\n\nYou may call one or more functions to assist with the user query.\n\nYou are provided with function signatures within <tools></tools> XML tags:\n<tools>"

function toolsTail(wire: boolean) {
  const m = mk(wire)
  return `\n</tools>\n\nFor each function call, return a json object with function name and arguments within ${m}<tool_call>${m}</tool_call> XML tags:\n${m}<tool_call>\n{"name": <function-name>, "arguments": <args-json-object>}\n${m}</tool_call>${m}<|im_end|>\n`
}

export const stripNl = (s: string) => s.replace(/^\n+|\n+$/g, "")
export const lstripNl = (s: string) => s.replace(/^\n+/, "")
const rstripNl = (s: string) => s.replace(/\n+$/, "")

export function renderSystem(system: string | null, tools: ToolSpec[], wire = false): string {
  const m = mk(wire)
  if (tools.length === 0) return system === null ? "" : `${m}<|im_start|>system\n${body(system, wire)}${m}<|im_end|>\n`
  let s = `${m}<|im_start|>system\n`
  if (system !== null) s += body(system, wire) + "\n\n"
  s += TOOLS_HEAD
  for (const t of tools) s += "\n" + body(pyJson({ type: "function", function: t }), wire)
  return s + toolsTail(wire)
}

export const renderUser = (content: string, wire = false) => `${mk(wire)}<|im_start|>user\n${body(content, wire)}${mk(wire)}<|im_end|>\n`

export function renderToolCalls(calls: ToolCallRecord[], content: string, wire = false): string {
  const m = mk(wire)
  let s = ""
  calls.forEach((c, i) => {
    if ((i === 0 && content) || i > 0) s += "\n"
    if (c.invalidRaw !== undefined) {
      s += `${m}<tool_call>\n${body(c.invalidRaw, wire, c.invalidRawMarked)}\n${m}</tool_call>`
      return
    }
    const args =
      c.rawArguments !== undefined ? body(c.rawArguments, wire, c.rawArgumentsMarked) : body(typeof c.arguments === "string" ? c.arguments : pyJson(c.arguments), wire)
    s += `${m}<tool_call>\n{"name": "${body(c.name, wire)}", "arguments": ${args}}\n${m}</tool_call>`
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
  m: { content: string; reasoning?: string; toolCalls?: ToolCallRecord[]; marked?: MarkedParts },
  withThink: boolean,
  wire = false,
): string {
  const t = mk(wire)
  const split = splitThink(m)
  // las partes marcadas solo existen con `reasoning` explícito (mensajes que armó el agente)
  const own = m.reasoning !== undefined
  const content = body(split.content, wire, own ? m.marked?.content : undefined)
  const reasoning = body(split.reasoning, wire, own ? m.marked?.reasoning : undefined)
  let s = withThink
    ? `${t}<|im_start|>assistant\n${t}<think>\n${stripNl(reasoning)}\n${t}</think>\n\n${lstripNl(content)}`
    : `${t}<|im_start|>assistant\n${content}`
  if (m.toolCalls?.length) s += renderToolCalls(m.toolCalls, split.content, wire)
  return s + `${t}<|im_end|>\n`
}

export const toolResponse = (content: string, wire = false) =>
  `\n${mk(wire)}<tool_response>\n${body(content, wire)}\n${mk(wire)}</tool_response>`
export const renderToolGroup = (contents: string[], wire = false) =>
  `${mk(wire)}<|im_start|>user` + contents.map((c) => toolResponse(c, wire)).join("") + `${mk(wire)}<|im_end|>\n`

export const generationPrompt = (think: boolean, wire = false) => {
  const m = mk(wire)
  return think ? `${m}<|im_start|>assistant\n` : `${m}<|im_start|>assistant\n${m}<think>\n\n${m}</think>\n\n`
}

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
 * Para el kvStart de la Tarea 6: el pedazo PREAMBLE es el prefijo fijo; luego un pedazo por mensaje.
 * `wire`: la forma para el motor (especiales de la estructura marcados). */
export function renderChunks(msgs: Msg[], tools: ToolSpec[], wire = false): Chunk[] {
  const out: Chunk[] = []
  const first = msgs[0]
  const sys = renderSystem(first?.role === "system" ? first.content : null, tools, wire)
  const lq = lastQueryIndex(msgs)
  const m0 = mk(wire)
  let i = 0
  if (sys) out.push({ index: PREAMBLE, text: sys })
  if (first?.role === "system") i = 1
  for (; i < msgs.length; i++) {
    const m = msgs[i]!
    if (m.role === "user" || m.role === "system") {
      out.push({ index: i, text: `${m0}<|im_start|>${m.role}\n${body(m.content, wire)}${m0}<|im_end|>\n` })
    } else if (m.role === "assistant") {
      let withThink = false
      if (i > lq) {
        withThink = i === msgs.length - 1 || splitThink(m).reasoning.trim() !== ""
      }
      out.push({ index: i, text: renderAssistant(m, withThink, wire) })
    } else {
      const contents: string[] = []
      const start = i
      while (i < msgs.length && msgs[i]!.role === "tool") contents.push(msgs[i++]!.content)
      i--
      out.push({ index: start, text: renderToolGroup(contents, wire) })
    }
  }
  return out
}

export function renderConversation(
  msgs: Msg[],
  tools: ToolSpec[],
  opts: { addGenerationPrompt: boolean; think: boolean; wire?: boolean },
): string {
  const wire = opts.wire ?? false
  const text = renderChunks(msgs, tools, wire)
    .map((c) => c.text)
    .join("")
  return opts.addGenerationPrompt ? text + generationPrompt(opts.think, wire) : text
}
