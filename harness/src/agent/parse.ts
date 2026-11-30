// Partir la salida cruda del modelo en razonamiento, respuesta y llamadas a herramientas.
// Sirve tanto en vivo (texto a medias) como al final del turno.
import { lstripNl, stripNl } from "./template"

export type ParsedCall =
  | { ok: true; name: string; arguments: Record<string, unknown>; raw: string }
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

function tryJson(s: string): unknown {
  try {
    return JSON.parse(s)
  } catch {
    return JSON.parse(repairJson(s))
  }
}

export function parseCall(body: string): ParsedCall {
  const raw = body.trim()
  let v: unknown
  try {
    v = tryJson(raw)
  } catch (e) {
    return { ok: false, raw, error: `invalid JSON in <tool_call>: ${(e as Error).message}` }
  }
  if (typeof v !== "object" || v === null || Array.isArray(v)) {
    return { ok: false, raw, error: 'a tool call must be a JSON object {"name": ..., "arguments": {...}}' }
  }
  const o = v as Record<string, unknown>
  if (typeof o.name !== "string" || !o.name) return { ok: false, raw, error: 'missing "name" in tool call' }
  let args: unknown = o.arguments ?? {}
  if (typeof args === "string") {
    try {
      args = tryJson(args)
    } catch (e) {
      return { ok: false, raw, error: `"arguments" is not valid JSON: ${(e as Error).message}` }
    }
  }
  if (typeof args !== "object" || args === null || Array.isArray(args)) {
    return { ok: false, raw, error: '"arguments" must be a JSON object' }
  }
  return { ok: true, name: o.name, arguments: args as Record<string, unknown>, raw }
}

const OPEN = "<tool_call>"
const CLOSE = "</tool_call>"

export function parseAssistant(raw: string): ParsedAssistant {
  let reasoning = ""
  let thinkingOpen = false
  let rest = raw
  const tEnd = raw.indexOf("</think>")
  if (tEnd >= 0) {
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
    const b = rest.indexOf(CLOSE, a + OPEN.length)
    if (b < 0) {
      callOpen = true
      calls.push({ ok: false, raw: rest.slice(a + OPEN.length).trim(), error: "unterminated <tool_call> (missing </tool_call>)" })
      break
    }
    calls.push(parseCall(rest.slice(a + OPEN.length, b)))
    i = b + CLOSE.length
  }
  const content = texts
    .map((t) => t.trim())
    .filter((t) => t !== "")
    .join("\n")
  return { reasoning, thinkingOpen, content, calls, callOpen }
}
