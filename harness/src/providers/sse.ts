// Lectura del stream de chat/completions (spec SP5 §5.3). sseData separa los eventos; StreamAssembler junta deltas en
// contenido, razonamiento (un solo canal: reasoning_content, reasoning, reasoning_details o <think> en content), llamadas
// (por index, por id o por posición) y uso. Los campos que el proveedor pide de regreso van a messageExtras / call.extra.
import { repairJson } from "../agent/parse"
import type { Usage } from "../core/conversation"
import { ProviderError, type RunCall, type StreamEvent } from "./types"

/** Tope de un solo evento SSE (y del búfer pendiente): un servidor que no cierra el evento no puede hacer crecer la memoria. */
export const MAX_SSE_EVENT = 8 * 1024 * 1024

/**
 * Los datos de cada evento SSE, hasta `[DONE]` o el fin del stream. `state.done` queda en true si llegó `[DONE]`: así
 * quien lee distingue un stream completo de uno que el servidor (o un proxy) cerró a medias. `onComment` avisa de cada
 * línea de comentario (el keep-alive ": OPENROUTER PROCESSING"): la conexión sigue viva aunque el modelo no conteste
 * todavía; solo estira la espera del primer evento, nunca la del silencio a media respuesta (SP7).
 */
export async function* sseData(body: ReadableStream<Uint8Array>, o: { state?: { done: boolean }; onComment?: () => void } = {}): AsyncGenerator<string> {
  const { state, onComment } = o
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
      if (l.startsWith(":")) onComment?.()
      if (l === "" || l.startsWith(":")) continue
      if (l === "data") data.push("")
      else if (l.startsWith("data:")) data.push(l.slice(5).replace(/^ /, ""))
    }
    // un evento sin datos (`data:`, `data`, `data: `) no se despacha (spec SSE)
    const joined = data.join("\n")
    return joined === "" ? null : joined
  }
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      buf = norm(buf + dec.decode(value, { stream: true }), false)
      let i = buf.indexOf("\n\n", from)
      while (i >= 0) {
        if (i > MAX_SSE_EVENT) throw tooBig()
        const d = block(buf.slice(0, i))
        buf = buf.slice(i + 2)
        if (d !== null) {
          if (d === "[DONE]") {
            if (state) state.done = true
            return
          }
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
    if (d === "[DONE]") {
      if (state) state.done = true
    } else if (d !== null) yield d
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
/** Claves que no se copian a `extra`: con un objeto normal, "__proto__" cambiaría el prototipo. */
const UNSAFE_KEYS = new Set(["__proto__", "constructor", "prototype"])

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
  /** Tras </think> se quitan los saltos de línea iniciales aunque lleguen en los chunks siguientes. */
  private trimLead = false
  /** Índice con el que el proveedor mandó cada llamada (el de AssembledCall.index es único aunque el proxy repita 0). */
  private wire = new Map<AssembledCall, number>()
  private seenProgress = 0

  constructor(private o: { extrasFields: string[]; onError: (body: unknown) => ProviderError }) {}

  get visible(): boolean {
    return this.seenVisible
  }
  /** Cuántos chunks trajeron algo de la respuesta (texto, razonamiento, llamadas, uso o el fin): los relojes del stream
   * solo se reinician con eso, no con chunks vacíos (SP7). */
  get progress(): number {
    return this.seenProgress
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
      s = s.slice(i + CLOSE.length)
      this.trimLead = true
    }
    if (this.trimLead) {
      s = s.replace(/^[\r\n]+/, "")
      if (s) this.trimLead = false
    }
    this.addContent(s, ev)
  }

  private addCall(tc: Record<string, unknown>, ev: StreamEvent[]) {
    const fn = isObj(tc.function) ? tc.function : {}
    const name = typeof fn.name === "string" ? fn.name : ""
    const id = typeof tc.id === "string" && tc.id ? tc.id : undefined
    let call: AssembledCall | undefined
    if (typeof tc.index === "number") {
      // Mismo index con otro id = llamada nueva (hay proxies que mandan index 0 en todas las paralelas).
      const same = this.calls.filter((c) => this.wire.get(c) === tc.index)
      call = id ? (same.findLast((c) => c.id === id) ?? same.findLast((c) => !c.id)) : same.at(-1)
    } else if (id) call = this.calls.find((c) => c.id === id)
    else if (!name) call = this.calls.at(-1)
    if (!call) {
      const wire = typeof tc.index === "number" ? tc.index : undefined
      const taken = wire !== undefined && this.calls.some((c) => c.index === wire)
      call = { index: wire !== undefined && !taken ? wire : Math.max(-1, ...this.calls.map((c) => c.index)) + 1, name: "", args: "" }
      if (wire !== undefined) this.wire.set(call, wire)
      this.calls.push(call)
    }
    if (id) call.id = id
    // Compromiso: el nombre llega completo en el primer delta (así lo mandan los proveedores); si un proveedor lo partiera en
    // varios deltas se queda con el primer pedazo, porque concatenar duplicaría el nombre en los que lo repiten en cada delta.
    if (name && !call.name) call.name = name
    let args: string | undefined
    if (typeof fn.arguments === "string") args = fn.arguments
    else if (isObj(fn.arguments)) {
      call.args = ""
      args = JSON.stringify(fn.arguments)
    }
    if (args) call.args += args
    for (const k of Object.keys(tc)) if (!CALL_KEYS.has(k) && !UNSAFE_KEYS.has(k)) (call.extra ??= {})[k] = tc[k]
    ev.push({ type: "call-delta", index: call.index, ...(id ? { id } : {}), ...(name ? { name } : {}), ...(args ? { args } : {}) })
    this.markVisible(ev)
  }

  push(chunk: unknown): StreamEvent[] {
    const ev: StreamEvent[] = []
    // Gemini envuelve el error en un arreglo: [{"error": …}]
    if (Array.isArray(chunk)) {
      for (const el of chunk) if (isObj(el)) ev.push(...this.push(el))
      return ev
    }
    if (!isObj(chunk)) return ev
    if (chunk.error != null) throw this.o.onError(chunk)
    if (isObj(chunk.usage)) {
      const u = chunk.usage
      const cached = isObj(u.prompt_tokens_details) && typeof u.prompt_tokens_details.cached_tokens === "number" ? u.prompt_tokens_details.cached_tokens : undefined
      if (typeof u.prompt_tokens === "number" && typeof u.completion_tokens === "number") {
        this.usage = { prompt: u.prompt_tokens, completion: u.completion_tokens, ...(cached !== undefined ? { cached } : {}) }
        this.seenProgress++
      }
    }
    const choice = Array.isArray(chunk.choices) ? chunk.choices[0] : undefined
    if (!isObj(choice)) return ev
    if (choice.finish_reason === "error") throw this.o.onError(chunk)
    if (typeof choice.finish_reason === "string") {
      this.finish = choice.finish_reason
      this.seenProgress++
    }
    const d = isObj(choice.delta) ? choice.delta : isObj(choice.message) ? choice.message : {}
    // un solo canal por delta: algunos proveedores mandan reasoning_content y reasoning con el mismo texto
    if (typeof d.reasoning_content === "string") this.addReasoning(d.reasoning_content, ev)
    else if (typeof d.reasoning === "string") this.addReasoning(d.reasoning, ev)
    else if (Array.isArray(d.reasoning_details))
      for (const r of d.reasoning_details) if (isObj(r)) this.addReasoning(typeof r.text === "string" ? r.text : typeof r.summary === "string" ? r.summary : "", ev)
    for (const f of this.o.extrasFields) {
      const v = d[f]
      if (typeof v === "string") this.extras[f] = ((this.extras[f] as string | undefined) ?? "") + v
      else if (Array.isArray(v)) this.extras[f] = [...((this.extras[f] as unknown[] | undefined) ?? []), ...v]
    }
    if (typeof d.content === "string" && d.content) this.splitThink(d.content, ev)
    if (Array.isArray(d.tool_calls)) for (const tc of d.tool_calls) if (isObj(tc)) this.addCall(tc, ev)
    if (ev.length) this.seenProgress++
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
function scanJson(s: string): { stack: string[]; inStr: boolean; esc: boolean } {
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
  return { stack, inStr, esc }
}

/** Inicio de la cadena que termina en el último carácter de `t` (una comilla de cierre). */
function stringStart(t: string): number {
  for (let j = t.length - 2; j >= 0; j--) {
    if (t[j] !== '"') continue
    let b = 0
    while (j - 1 - b >= 0 && t[j - 1 - b] === "\\") b++
    if (b % 2 === 0) return j
  }
  return 0
}

/**
 * Cierra un JSON truncado: termina la cadena abierta, descarta lo que no se puede completar (coma final, clave sin valor,
 * escape a medias, literal o número parcial) y cierra los corchetes y llaves abiertos.
 */
export function closeJson(s: string): string {
  let t = s
  const st = scanJson(t)
  if (st.inStr) {
    if (st.esc) t = t.slice(0, -1)
    const m = /(\\+)u[0-9a-fA-F]{0,3}$/.exec(t)
    if (m && m[1]!.length % 2 === 1) t = t.slice(0, t.length - m[0].length + m[1]!.length - 1)
    t += '"'
  }
  for (;;) {
    t = t.trimEnd()
    const last = t.at(-1)
    if (last === ",") t = t.slice(0, -1)
    else if (last === ":") {
      t = t.slice(0, -1).trimEnd()
      if (t.endsWith('"')) t = t.slice(0, stringStart(t))
    } else if (last === '"') {
      const from = stringStart(t)
      const before = t.slice(0, from).trimEnd().at(-1)
      if (scanJson(t.slice(0, from)).stack.at(-1) === "}" && (before === "{" || before === ",")) t = t.slice(0, from)
      else break
    } else {
      const m = /[^\s,:[\]{}"]+$/.exec(t)
      if (!m) break
      // solo se descarta un literal o número cortado a medias; cualquier otra cosa se deja para que falle el parseo
      if (!/^(t(r(u)?)?|f(a(l(s)?)?)?|n(u(l)?)?|-|-?\d+\.|-?\d+(\.\d+)?[eE][+-]?)$/.test(m[0])) break
      t = t.slice(0, t.length - m[0].length)
    }
  }
  return t + scanJson(t).stack.reverse().join("")
}

export function parseArgs(raw: string): { ok: true; value: Record<string, unknown> } | { ok: false; error: string } {
  const tryParse = (text: string): { v: unknown } | undefined => {
    for (const cand of [text, repairJson(text), closeJson(repairJson(text))]) {
      try {
        return { v: JSON.parse(cand) }
      } catch {
        continue
      }
    }
    return undefined
  }
  const r = tryParse(raw.trim() === "" ? "{}" : raw)
  if (!r) return { ok: false, error: "the arguments are not valid JSON" }
  let v = r.v
  // algunos proveedores mandan los argumentos como una cadena JSON dentro de otra cadena JSON
  if (typeof v === "string") {
    const inner = tryParse(v)
    if (inner && isObj(inner.v)) v = inner.v
  }
  return isObj(v) ? { ok: true, value: v } : { ok: false, error: "the arguments are not a JSON object" }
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
