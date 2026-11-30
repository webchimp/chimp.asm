// Partir la salida cruda del modelo en razonamiento, respuesta y llamadas a herramientas.
// Sirve tanto en vivo (texto a medias) como al final del turno.
import { lstripNl, stripNl } from "./template"

export type ParsedCall =
  | {
      ok: true
      name: string
      arguments: Record<string, unknown>
      /** El texto exacto del valor de "arguments" como lo escribió el modelo (solo si era un objeto JSON;
       * si el modelo escribió saltos crudos en cadenas, viene ya reparado). Pasarlo a ToolCallRecord. */
      rawArguments?: string
      raw: string
    }
  | { ok: false; raw: string; error: string }

export interface ParsedAssistant {
  reasoning: string
  /** Hay un <think> sin cerrar (el modelo sigue pensando). */
  thinkingOpen: boolean
  content: string
  calls: ParsedCall[]
  /** Hay un <tool_call> sin cerrar al final. */
  callOpen: boolean
}

/** Escapa saltos de línea y tabuladores crudos dentro de cadenas JSON (error común del modelo). */
export function repairJson(s: string): string {
  let out = ""
  let inStr = false
  let esc = false
  for (const ch of s) {
    if (inStr) {
      if (esc) esc = false
      else if (ch === "\\") esc = true
      else if (ch === '"') inStr = false
      else if (ch === "\n") {
        out += "\\n"
        continue
      } else if (ch === "\r") {
        out += "\\r"
        continue
      } else if (ch === "\t") {
        out += "\\t"
        continue
      }
    } else if (ch === '"') inStr = true
    out += ch
  }
  return out
}

/** Parsea y devuelve también el texto que realmente se parseó (el original o el reparado). */
function tryJson(s: string): { value: unknown; text: string } {
  try {
    return { value: JSON.parse(s), text: s }
  } catch {
    const text = repairJson(s)
    return { value: JSON.parse(text), text }
  }
}

function skipWs(s: string, i: number): number {
  while (i < s.length && " \t\r\n".includes(s[i]!)) i++
  return i
}

/** Fin (exclusivo) del valor JSON que empieza en `i`. Solo se llama sobre texto que ya parseó. */
function skipValue(s: string, i: number): number {
  const c = s[i]
  if (c === '"') {
    for (i++; i < s.length; i++) {
      if (s[i] === "\\") i++
      else if (s[i] === '"') return i + 1
    }
    return s.length
  }
  if (c === "{" || c === "[") {
    let depth = 0
    for (; i < s.length; i++) {
      const ch = s[i]
      if (ch === '"') i = skipValue(s, i) - 1
      else if (ch === "{" || ch === "[") depth++
      else if (ch === "}" || ch === "]") {
        if (--depth === 0) return i + 1
      }
    }
    return s.length
  }
  while (i < s.length && !",}] \t\r\n".includes(s[i]!)) i++
  return i
}

/** El texto exacto del valor de la clave `key` de un objeto JSON de primer nivel (la última si se repite). */
export function topLevelValueText(s: string, key: string): string | undefined {
  let i = skipWs(s, 0)
  if (s[i] !== "{") return undefined
  let found: string | undefined
  i = skipWs(s, i + 1)
  while (i < s.length && s[i] !== "}") {
    const kEnd = skipValue(s, i)
    const k = JSON.parse(s.slice(i, kEnd)) as string
    i = skipWs(s, kEnd)
    i = skipWs(s, i + 1) // ':'
    const vEnd = skipValue(s, i)
    if (k === key) found = s.slice(i, vEnd)
    i = skipWs(s, vEnd)
    if (s[i] === ",") i = skipWs(s, i + 1)
  }
  return found
}

export function parseCall(body: string): ParsedCall {
  const raw = body.trim()
  let v: unknown
  let text = raw
  try {
    ;({ value: v, text } = tryJson(raw))
  } catch (e) {
    return { ok: false, raw, error: `invalid JSON in <tool_call>: ${(e as Error).message}` }
  }
  if (typeof v !== "object" || v === null || Array.isArray(v)) {
    return { ok: false, raw, error: 'a tool call must be a JSON object {"name": ..., "arguments": {...}}' }
  }
  const o = v as Record<string, unknown>
  if (typeof o.name !== "string" || !o.name) return { ok: false, raw, error: 'missing "name" in tool call' }
  let args: unknown = o.arguments ?? {}
  let rawArguments: string | undefined
  if (typeof args === "object" && args !== null && !Array.isArray(args)) rawArguments = topLevelValueText(text, "arguments")
  if (typeof args === "string") {
    try {
      args = tryJson(args).value
    } catch (e) {
      return { ok: false, raw, error: `"arguments" is not valid JSON: ${(e as Error).message}` }
    }
  }
  if (typeof args !== "object" || args === null || Array.isArray(args)) {
    return { ok: false, raw, error: '"arguments" must be a JSON object' }
  }
  return { ok: true, name: o.name, arguments: args as Record<string, unknown>, rawArguments, raw }
}

const OPEN = "<tool_call>"
const CLOSE = "</tool_call>"

/** `think`: el turno se generó en modo razonamiento (la plantilla de generación abre el <think>, así que
 * el texto inicial hasta `</think>` es razonamiento aunque no haya un `<think>` en la salida). Sin modo
 * razonamiento, un `</think>` suelto en la prosa es contenido, salvo que el turno empiece con `<think>`. */
export function parseAssistant(raw: string, think: boolean): ParsedAssistant {
  let reasoning = ""
  let thinkingOpen = false
  let rest = raw
  const tEnd = raw.indexOf("</think>")
  if (tEnd >= 0 && (think || raw.trimStart().startsWith("<think>"))) {
    const before = raw.slice(0, tEnd)
    const tStart = before.indexOf("<think>")
    reasoning = stripNl(tStart >= 0 ? before.slice(tStart + "<think>".length) : before)
    rest = raw.slice(tEnd + "</think>".length)
  } else if (raw.trimStart().startsWith("<think>")) {
    thinkingOpen = true
    reasoning = lstripNl(raw.trimStart().slice("<think>".length))
    rest = ""
  }
  rest = rest.replace(/<\|im_end\|>|<\|endoftext\|>/g, "")
  const calls: ParsedCall[] = []
  const texts: string[] = []
  let callOpen = false
  let i = 0
  for (;;) {
    const a = rest.indexOf(OPEN, i)
    if (a < 0) {
      texts.push(rest.slice(i))
      break
    }
    texts.push(rest.slice(i, a))
    let b = rest.indexOf(CLOSE, a + OPEN.length)
    if (b < 0) {
      callOpen = true
      calls.push({ ok: false, raw: rest.slice(a + OPEN.length).trim(), error: "unterminated <tool_call> (missing </tool_call>)" })
      break
    }
    // Un "</tool_call>" dentro de una cadena JSON no cierra la llamada: probar con el siguiente cierre
    // hasta que el cuerpo parsee; si ninguno sirve, vale el primer error (y se cierra en el primero).
    const firstClose = b
    let call: ParsedCall | undefined
    let firstErr: ParsedCall | undefined
    while (b >= 0) {
      const r = parseCall(rest.slice(a + OPEN.length, b))
      if (r.ok) {
        call = r
        break
      }
      firstErr ??= r
      b = rest.indexOf(CLOSE, b + CLOSE.length)
    }
    if (call) i = b + CLOSE.length
    else {
      call = firstErr!
      i = firstClose + CLOSE.length
    }
    calls.push(call)
  }
  const content = texts
    .map((t) => t.trim())
    .filter((t) => t !== "")
    .join("\n")
  return { reasoning, thinkingOpen, content, calls, callOpen }
}
