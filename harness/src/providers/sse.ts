// Lectura del stream de chat/completions (spec SP5 §5.3). sseData separa los eventos; StreamAssembler junta deltas en
// contenido, razonamiento (un solo canal: reasoning_content, reasoning, reasoning_details o <think> en content), llamadas
// (por index, por id o por posición) y uso. Los campos que el proveedor pide de regreso van a messageExtras / call.extra.
import { repairJson } from "../agent/parse"
import type { Usage } from "../core/conversation"
import { ProviderError, type RunCall, type StreamEvent } from "./types"

/** Tope de un solo evento SSE (y del búfer pendiente): un servidor que no cierra el evento no puede hacer crecer la memoria. */
export const MAX_SSE_EVENT = 8 * 1024 * 1024

export async function* sseData(body: ReadableStream<Uint8Array>, onActivity: () => void = () => {}): AsyncGenerator<string> {
  const dec = new TextDecoder()
  const reader = body.getReader()
  let buf = ""
  let from = 0
  let finished = false
  const tooBig = () => new ProviderError({ kind: "transient" }, `the stream sent a single event larger than ${MAX_SSE_EVENT} characters`)
  /** CRLF, CR y LF son saltos de línea; un "\r" al final del trozo espera al siguiente por si viene "\n". */
  const norm = (s: string, last: boolean): string => {
    let t = s
    let tail = ""
    if (!last && t.endsWith("\r")) {
      tail = "\r"
      t = t.slice(0, -1)
    }
    return t.replace(/\r\n?/g, "\n") + tail
  }
  const block = (b: string): string | null => {
    const data: string[] = []
    for (const l of b.split("\n")) {
      if (l === "" || l.startsWith(":")) continue
      if (l === "data") data.push("")
      else if (l.startsWith("data:")) data.push(l.slice(5).replace(/^ /, ""))
    }
    return data.length ? data.join("\n") : null
  }
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      onActivity()
      buf = norm(buf + dec.decode(value, { stream: true }), false)
      let i = buf.indexOf("\n\n", from)
      while (i >= 0) {
        if (i > MAX_SSE_EVENT) throw tooBig()
        const d = block(buf.slice(0, i))
        buf = buf.slice(i + 2)
        if (d !== null) {
          if (d === "[DONE]") return
          yield d
        }
        i = buf.indexOf("\n\n")
      }
      if (buf.length > MAX_SSE_EVENT) throw tooBig()
      // un "\r" retenido al final puede volverse "\n" y cerrar un par que empieza dos caracteres antes
      from = Math.max(0, buf.length - 2)
    }
    finished = true
    const rest = norm(buf + dec.decode(), true)
    if (rest.length > MAX_SSE_EVENT) throw tooBig()
    const d = block(rest)
    if (d !== null && d !== "[DONE]") yield d
  } finally {
    // salida temprana ([DONE], error, el consumidor dejó de leer): se cancela para soltar la conexión
    if (!finished) await reader.cancel().catch(() => {})
    reader.releaseLock()
  }
}

export interface AssembledCall {
  index: number
  id?: string
  name: string
  args: string
  extra?: Record<string, unknown>
}

export interface Assembled {
  content: string
  reasoning: string
  calls: AssembledCall[]
  finish: string | null
  usage?: Usage
  messageExtras: Record<string, unknown>
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v)
const CALL_KEYS = new Set(["index", "id", "type", "function"])
const OPEN = "<think>"
const CLOSE = "</think>"

export class StreamAssembler {
  private content = ""
  private reasoning = ""
  private calls: AssembledCall[] = []
  private finish: string | null = null
  private usage: Usage | undefined
  private extras: Record<string, unknown> = {}
  private seenVisible = false
  /** Estado de <think> dentro de content: aún no se sabe, dentro, fuera; `hold` guarda un posible pedazo de etiqueta. */
  private think: "unknown" | "in" | "out" = "unknown"
  private hold = ""

  constructor(private o: { extrasFields: string[]; onError: (body: unknown) => ProviderError }) {}

  get visible(): boolean {
    return this.seenVisible
  }

  private markVisible(ev: StreamEvent[]) {
    if (this.seenVisible) return
    this.seenVisible = true
    ev.push({ type: "visible" })
  }

  private addReasoning(t: string, ev: StreamEvent[]) {
    if (!t) return
    this.reasoning += t
    ev.push({ type: "reasoning", text: t })
  }
  private addContent(t: string, ev: StreamEvent[]) {
    if (!t) return
    this.content += t
    ev.push({ type: "content", text: t })
    if (t.trim() !== "") this.markVisible(ev)
  }

  /** content con <think>…</think> posible al principio. */
  private splitThink(text: string, ev: StreamEvent[]) {
    let s = this.hold + text
    this.hold = ""
    if (this.think === "unknown") {
      const t = s.trimStart()
      if (t.length < OPEN.length && OPEN.startsWith(t)) {
        this.hold = s
        return
      }
      if (t.startsWith(OPEN)) {
        this.think = "in"
        s = t.slice(OPEN.length)
      } else this.think = "out"
    }
    if (this.think === "in") {
      const i = s.indexOf(CLOSE)
      if (i < 0) {
        // guarda un posible "</thi" al final
        let k = 0
        for (let n = Math.min(CLOSE.length - 1, s.length); n > 0; n--)
          if (CLOSE.startsWith(s.slice(-n))) {
            k = n
            break
          }
        this.addReasoning(s.slice(0, s.length - k), ev)
        this.hold = s.slice(s.length - k)
        return
      }
      this.addReasoning(s.slice(0, i), ev)
      this.think = "out"
      s = s.slice(i + CLOSE.length).replace(/^\n+/, "")
    }
    this.addContent(s, ev)
  }

  private addCall(tc: Record<string, unknown>, ev: StreamEvent[]) {
    const fn = isObj(tc.function) ? tc.function : {}
    const name = typeof fn.name === "string" ? fn.name : ""
    const id = typeof tc.id === "string" && tc.id ? tc.id : undefined
    let call: AssembledCall | undefined
    if (typeof tc.index === "number") call = this.calls.find((c) => c.index === tc.index)
    else if (id) call = this.calls.find((c) => c.id === id)
    else if (!name) call = this.calls.at(-1)
    if (!call) {
      call = { index: typeof tc.index === "number" ? tc.index : this.calls.length, name: "", args: "" }
      this.calls.push(call)
    }
    if (id) call.id = id
    if (name && !call.name) call.name = name
    let args: string | undefined
    if (typeof fn.arguments === "string") args = fn.arguments
    else if (isObj(fn.arguments)) {
      call.args = ""
      args = JSON.stringify(fn.arguments)
    }
    if (args) call.args += args
    for (const k of Object.keys(tc)) if (!CALL_KEYS.has(k)) (call.extra ??= {})[k] = tc[k]
    ev.push({ type: "call-delta", index: call.index, ...(id ? { id } : {}), ...(name ? { name } : {}), ...(args ? { args } : {}) })
    this.markVisible(ev)
  }

  push(chunk: unknown): StreamEvent[] {
    const ev: StreamEvent[] = []
    if (!isObj(chunk)) return ev
    if (chunk.error !== undefined) throw this.o.onError(chunk)
    if (isObj(chunk.usage)) {
      const u = chunk.usage
      const cached = isObj(u.prompt_tokens_details) && typeof u.prompt_tokens_details.cached_tokens === "number" ? u.prompt_tokens_details.cached_tokens : undefined
      if (typeof u.prompt_tokens === "number" && typeof u.completion_tokens === "number")
        this.usage = { prompt: u.prompt_tokens, completion: u.completion_tokens, ...(cached !== undefined ? { cached } : {}) }
    }
    const choice = Array.isArray(chunk.choices) ? chunk.choices[0] : undefined
    if (!isObj(choice)) return ev
    if (choice.finish_reason === "error") throw this.o.onError(chunk)
    if (typeof choice.finish_reason === "string") this.finish = choice.finish_reason
    const d = isObj(choice.delta) ? choice.delta : isObj(choice.message) ? choice.message : {}
    if (typeof d.reasoning_content === "string") this.addReasoning(d.reasoning_content, ev)
    if (typeof d.reasoning === "string") this.addReasoning(d.reasoning, ev)
    else if (Array.isArray(d.reasoning_details))
      for (const r of d.reasoning_details) if (isObj(r)) this.addReasoning(typeof r.text === "string" ? r.text : typeof r.summary === "string" ? r.summary : "", ev)
    for (const f of this.o.extrasFields) {
      const v = d[f]
      if (typeof v === "string") this.extras[f] = ((this.extras[f] as string | undefined) ?? "") + v
      else if (Array.isArray(v)) this.extras[f] = [...((this.extras[f] as unknown[] | undefined) ?? []), ...v]
    }
    if (typeof d.content === "string" && d.content) this.splitThink(d.content, ev)
    if (Array.isArray(d.tool_calls)) for (const tc of d.tool_calls) if (isObj(tc)) this.addCall(tc, ev)
    return ev
  }

  result(): Assembled {
    if (this.hold) {
      const h = this.hold
      this.hold = ""
      if (this.think === "in") this.reasoning += h
      else this.content += h
    }
    return { content: this.content, reasoning: this.reasoning, calls: this.calls, finish: this.finish, ...(this.usage ? { usage: this.usage } : {}), messageExtras: this.extras }
  }
}

/** Cierra comillas, corchetes y llaves que quedaron abiertos (respetando cadenas y escapes). */
export function closeJson(s: string): string {
  const stack: string[] = []
  let inStr = false
  let esc = false
  for (const ch of s) {
    if (inStr) {
      if (esc) esc = false
      else if (ch === "\\") esc = true
      else if (ch === '"') inStr = false
    } else if (ch === '"') inStr = true
    else if (ch === "{") stack.push("}")
    else if (ch === "[") stack.push("]")
    else if ((ch === "}" || ch === "]") && stack.at(-1) === ch) stack.pop()
  }
  return s + (inStr ? '"' : "") + stack.reverse().join("")
}

export function parseArgs(raw: string): { ok: true; value: Record<string, unknown> } | { ok: false; error: string } {
  const s = raw.trim() === "" ? "{}" : raw
  for (const cand of [s, repairJson(s), closeJson(repairJson(s))]) {
    let v: unknown
    try {
      v = JSON.parse(cand)
    } catch {
      continue
    }
    return isObj(v) ? { ok: true, value: v } : { ok: false, error: "the arguments are not a JSON object" }
  }
  return { ok: false, error: "the arguments are not valid JSON" }
}

/** Llamadas listas para el ToolRunner; las que no se pueden leer se contestan con un error de herramienta. */
export function toRunCalls(calls: AssembledCall[]): RunCall[] {
  return calls.map((c): RunCall => {
    const p = parseArgs(c.args)
    const callId = c.id
    if (!c.name) return { ok: false, raw: c.args, error: "the tool call has no name", ...(callId ? { callId } : {}) }
    return p.ok ? { ok: true, name: c.name, arguments: p.value, raw: c.args, ...(callId ? { callId } : {}) } : { ok: false, raw: c.args, error: p.error, ...(callId ? { callId } : {}) }
  })
}
