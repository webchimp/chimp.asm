// Traducción del servidor de la API (`chimp serve-api`, spec SP9 §3): el sentido inverso de providers/openai-translate.ts.
// - Entrada: una petición de chat/completions de OpenAI (la de opencode u otra herramienta) → la conversación neutral de
//   chimp (Msg[]), el sistema, las herramientas y los parámetros que el ruteo necesita. Los ids de llamada que no cumplen
//   CALL_ID_RE se cambian por uno determinista (safeCallId) igual en la llamada y en su resultado. Las imágenes solo como
//   `data:` (PNG, JPEG o WebP): van al almacén de imágenes (images.ts) y quedan como partes del mensaje; una URL http no se
//   descarga (el servidor nunca sale a la red por su cuenta).
// - Salida: los StreamEvent del proveedor → chunks de OpenAI. `delta.content`, `delta.reasoning_content`, `tool_calls` por
//   pedazos (el primero de cada llamada lleva index, id, type y name; los demás solo argumentos), `finish_reason` siempre
//   (`tool_calls` solo si de verdad salió alguna llamada: opencode se cuelga con tool_calls vacío) y `usage` al final.
import { randomBytes } from "node:crypto"
import type { ToolSpec } from "../agent/template"
import { CALL_ID_RE, type ContentPart, type ImageRef, type Msg, type ToolCallRecord, type Usage } from "../core/conversation"
import { safeCallId } from "../providers/openai-compat"
import type { GenFinish, StreamEvent } from "../providers/types"

/** Una petición inválida (400): el mensaje va al cliente tal cual. */
export class BadRequest extends Error {
  constructor(
    message: string,
    readonly param?: string,
  ) {
    super(message)
  }
}

/** Lo que el servidor le pide a un backend, ya traducido. `model` sin el prefijo "chimp/". */
export interface ChatRequest {
  model: string
  /** Los mensaje system/developer del principio, unidos. */
  system: string
  /** La conversación sin el sistema (un system a media conversación queda como nota de sistema de chimp). */
  messages: Msg[]
  tools: ToolSpec[]
  /** max_completion_tokens o max_tokens; undefined = el del backend. */
  maxTokens?: number
  /** reasoning_effort: "none"/"minimal" apagan el razonamiento; undefined = config.think. */
  think?: boolean
  stream: boolean
  /** stream_options.include_usage: el uso va en un chunk aparte con choices vacío (si no, junto al finish_reason). */
  includeUsage: boolean
}

/** Tope de mensajes de una petición (una conversación real de opencode no se acerca). */
export const MAX_MESSAGES = 10_000
const DATA_URL = /^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/=\s]*)$/

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v)
/** El id con el que se publica el modelo ("chimp/auto") → el interno ("auto"); los dos se aceptan. */
export const modelId = (m: string) => (m.startsWith("chimp/") ? m.slice("chimp/".length) : m)

/** El id de llamada que guarda la conversación (el mismo para la llamada y su resultado). */
const callIdOf = (id: string) => (CALL_ID_RE.test(id) ? id : safeCallId(id, 0))

/** El texto de un contenido de OpenAI (cadena, null o partes de texto). */
function textOf(c: unknown, where: string): string {
  if (c === null || c === undefined) return ""
  if (typeof c === "string") return c
  if (!Array.isArray(c)) throw new BadRequest(`${where}: content must be a string or an array of parts`)
  return c
    .map((p) => {
      if (isObj(p) && p.type === "text" && typeof p.text === "string") return p.text
      throw new BadRequest(`${where}: only text parts are allowed here`)
    })
    .join("\n")
}

/** El contenido de un mensaje del usuario: el texto y las imágenes `data:` (guardadas con `saveImage`). */
function userContent(c: unknown, where: string, saveImage: (bytes: Uint8Array) => ImageRef): { content: string; parts?: ContentPart[] } {
  if (!Array.isArray(c)) return { content: textOf(c, where) }
  const texts: string[] = []
  const images: ContentPart[] = []
  for (const p of c) {
    if (isObj(p) && p.type === "text" && typeof p.text === "string") texts.push(p.text)
    else if (isObj(p) && p.type === "image_url") {
      const url = isObj(p.image_url) ? p.image_url.url : p.image_url
      const m = typeof url === "string" ? DATA_URL.exec(url) : null
      if (!m) throw new BadRequest(`${where}: images must be data: URLs (PNG, JPEG or WebP, base64)`)
      let ref: ImageRef
      try {
        ref = saveImage(new Uint8Array(Buffer.from(m[2]!.replace(/\s+/g, ""), "base64")))
      } catch (e) {
        throw new BadRequest(`${where}: ${e instanceof Error ? e.message : String(e)}`)
      }
      images.push({ type: "image", ref })
    } else throw new BadRequest(`${where}: unsupported content part (text and image_url only)`)
  }
  return { content: texts.join("\n"), ...(images.length ? { parts: images } : {}) }
}

/** Los argumentos de una llamada: el objeto si son JSON de un objeto, si no la cadena tal cual. */
function argsOf(a: unknown): Record<string, unknown> | string {
  if (isObj(a)) return a
  if (typeof a !== "string") return ""
  try {
    const v: unknown = JSON.parse(a)
    return isObj(v) ? v : a
  } catch {
    return a
  }
}

function toolCallsOf(v: unknown, where: string): ToolCallRecord[] {
  if (v === undefined || v === null) return []
  if (!Array.isArray(v)) throw new BadRequest(`${where}: tool_calls must be an array`)
  return v.map((c, i) => {
    const fn = isObj(c) && isObj(c.function) ? c.function : null
    if (!isObj(c) || typeof c.id !== "string" || c.id === "" || !fn || typeof fn.name !== "string") throw new BadRequest(`${where}: tool_calls[${i}] needs id and function.name`)
    return { id: callIdOf(c.id), name: fn.name, arguments: argsOf(fn.arguments) }
  })
}

function toolsOf(v: unknown, choice: unknown): ToolSpec[] {
  if (v === undefined || v === null) return []
  if (!Array.isArray(v)) throw new BadRequest("tools must be an array", "tools")
  // tool_choice "none": el modelo no debe llamar ninguna (no se le mandan)
  if (choice === "none") return []
  return v.map((t, i) => {
    const fn = isObj(t) && t.type === "function" && isObj(t.function) ? t.function : null
    if (!fn || typeof fn.name !== "string" || fn.name === "") throw new BadRequest(`tools[${i}] must be {type: "function", function: {name, …}}`, "tools")
    const parameters = isObj(fn.parameters) ? fn.parameters : { type: "object", properties: {} }
    return { name: fn.name, description: typeof fn.description === "string" ? fn.description : "", parameters: parameters as unknown as ToolSpec["parameters"] }
  })
}

function positiveInt(v: unknown, name: string): number | undefined {
  if (v === undefined || v === null) return undefined
  if (typeof v !== "number" || !Number.isSafeInteger(v) || v <= 0) throw new BadRequest(`${name} must be a positive integer`, name)
  return v
}

/** Una petición de chat/completions → ChatRequest. Lanza BadRequest con un mensaje para el cliente. */
export function parseChatRequest(body: unknown, o: { saveImage: (bytes: Uint8Array) => ImageRef }): ChatRequest {
  if (!isObj(body)) throw new BadRequest("the body must be a JSON object")
  if (typeof body.model !== "string" || body.model === "") throw new BadRequest("model is required", "model")
  if (!Array.isArray(body.messages) || body.messages.length === 0) throw new BadRequest("messages must be a non-empty array", "messages")
  if (body.messages.length > MAX_MESSAGES) throw new BadRequest(`at most ${MAX_MESSAGES} messages`, "messages")
  const system: string[] = []
  const messages: Msg[] = []
  body.messages.forEach((m, i) => {
    const where = `messages[${i}]`
    if (!isObj(m) || typeof m.role !== "string") throw new BadRequest(`${where} needs a role`, "messages")
    switch (m.role) {
      case "system":
      case "developer": {
        const text = textOf(m.content, where)
        // los del principio son el sistema; uno a media conversación, una nota de sistema (la traducción la manda como "[note]")
        if (messages.length === 0) system.push(text)
        else messages.push({ role: "system", content: text })
        break
      }
      case "user":
        messages.push({ role: "user", ...userContent(m.content, where, o.saveImage) })
        break
      case "assistant": {
        const calls = toolCallsOf(m.tool_calls, where)
        const reasoning = typeof m.reasoning_content === "string" ? m.reasoning_content : typeof m.reasoning === "string" ? m.reasoning : undefined
        messages.push({ role: "assistant", content: textOf(m.content, where), ...(reasoning ? { reasoning } : {}), ...(calls.length ? { toolCalls: calls } : {}) })
        break
      }
      case "tool": {
        if (typeof m.tool_call_id !== "string" || m.tool_call_id === "") throw new BadRequest(`${where}: tool_call_id is required`, "messages")
        messages.push({ role: "tool", toolCallId: callIdOf(m.tool_call_id), content: textOf(m.content, where) })
        break
      }
      default:
        throw new BadRequest(`${where}: unsupported role "${m.role}"`, "messages")
    }
  })
  const effort = body.reasoning_effort
  const maxTokens = positiveInt(body.max_completion_tokens, "max_completion_tokens") ?? positiveInt(body.max_tokens, "max_tokens")
  return {
    model: modelId(body.model),
    system: system.join("\n\n"),
    messages,
    tools: toolsOf(body.tools, body.tool_choice),
    ...(maxTokens !== undefined ? { maxTokens } : {}),
    ...(typeof effort === "string" ? { think: effort !== "none" && effort !== "minimal" } : {}),
    stream: body.stream === true,
    includeUsage: isObj(body.stream_options) && body.stream_options.include_usage === true,
  }
}

/** El uso en la forma de OpenAI. */
export function openaiUsage(u: Usage) {
  return {
    prompt_tokens: u.prompt,
    completion_tokens: u.completion,
    total_tokens: u.prompt + u.completion,
    ...(u.cached !== undefined ? { prompt_tokens_details: { cached_tokens: u.cached } } : {}),
  }
}

interface OutCall {
  /** El index de salida (orden en que salió la llamada); -1 mientras no sale (sin nombre todavía). */
  index: number
  id?: string
  name: string
  args: string
}

/**
 * Arma la respuesta de OpenAI con los eventos de un backend: `push` devuelve los chunks de cada evento (para el stream) y
 * guarda todo para la respuesta completa (`message`). Una llamada sale cuando ya tiene nombre (con lo que lleve de
 * argumentos); una que nunca lo tuvo no sale.
 */
export class ResponseBuilder {
  private content = ""
  private reasoning = ""
  private calls = new Map<number, OutCall>()
  private out: OutCall[] = []
  private roleSent = false
  readonly id: string
  readonly created: number

  constructor(private model: string, o: { id?: string; created?: number } = {}) {
    this.id = o.id ?? `chatcmpl-${randomBytes(12).toString("hex")}`
    this.created = o.created ?? Math.floor(Date.now() / 1000)
  }

  /** ¿Ya salió algún chunk con algo de la respuesta? */
  get started(): boolean {
    return this.roleSent
  }

  /** Antes del primer chunk: olvida lo guardado sin salir (una llamada sin nombre de un intento que falló). */
  reset(): void {
    if (this.roleSent) return
    this.content = ""
    this.reasoning = ""
    this.calls.clear()
    this.out = []
  }

  private chunk(delta: Record<string, unknown>, finish: string | null = null, extra: Record<string, unknown> = {}) {
    if (!this.roleSent) {
      this.roleSent = true
      delta = { role: "assistant", ...delta }
    }
    return { id: this.id, object: "chat.completion.chunk", created: this.created, model: this.model, choices: [{ index: 0, delta, finish_reason: finish }], ...extra }
  }

  push(e: StreamEvent): object[] {
    if (e.type === "content") {
      if (!e.text) return []
      this.content += e.text
      return [this.chunk({ content: e.text })]
    }
    if (e.type === "reasoning") {
      if (!e.text) return []
      this.reasoning += e.text
      return [this.chunk({ reasoning_content: e.text })]
    }
    if (e.type !== "call-delta") return []
    let c = this.calls.get(e.index)
    if (!c) {
      c = { index: -1, name: "", args: "" }
      this.calls.set(e.index, c)
    }
    if (e.id && c.id === undefined && c.index < 0) c.id = e.id
    if (e.name && !c.name) c.name = e.name
    if (c.index < 0) {
      if (e.args) c.args += e.args
      if (!c.name) return []
      c.index = this.out.length
      // el id del proveedor si sirve; si no, uno determinista; sin id, uno nuevo
      c.id = c.id !== undefined ? safeCallId(c.id, c.index) : `call_${randomBytes(8).toString("hex")}`
      this.out.push(c)
      return [this.chunk({ tool_calls: [{ index: c.index, id: c.id, type: "function", function: { name: c.name, arguments: c.args } }] })]
    }
    if (!e.args) return []
    c.args += e.args
    return [this.chunk({ tool_calls: [{ index: c.index, function: { arguments: e.args } }] })]
  }

  /** finish_reason: `length` si se cortó; `tool_calls` solo si salió alguna llamada; si no, `stop`. */
  finishReason(f: GenFinish): "stop" | "length" | "tool_calls" {
    if (f === "length" || f === "ctx") return "length"
    return this.out.length ? "tool_calls" : "stop"
  }

  /** Los chunks del final: el finish_reason (con el uso, o el uso aparte si se pidió include_usage). */
  end(f: GenFinish, usage: Usage, includeUsage: boolean): object[] {
    const u = openaiUsage(usage)
    if (includeUsage) return [this.chunk({}, this.finishReason(f)), { id: this.id, object: "chat.completion.chunk", created: this.created, model: this.model, choices: [], usage: u }]
    return [this.chunk({}, this.finishReason(f), { usage: u })]
  }

  /** La respuesta completa (stream: false). */
  message(f: GenFinish, usage: Usage) {
    const calls = this.out.map((c) => ({ id: c.id!, type: "function" as const, function: { name: c.name, arguments: c.args } }))
    return {
      id: this.id,
      object: "chat.completion",
      created: this.created,
      model: this.model,
      choices: [
        {
          index: 0,
          message: { role: "assistant", content: calls.length && this.content === "" ? null : this.content, ...(this.reasoning ? { reasoning_content: this.reasoning } : {}), ...(calls.length ? { tool_calls: calls } : {}) },
          finish_reason: this.finishReason(f),
        },
      ],
      usage: openaiUsage(usage),
    }
  }

  /** Caracteres de salida (para estimar el uso si el proveedor no lo dio). */
  get outputChars(): number {
    return this.content.length + this.reasoning.length + this.out.reduce((n, c) => n + c.name.length + c.args.length, 0)
  }
}
