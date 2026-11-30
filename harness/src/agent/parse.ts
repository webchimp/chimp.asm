// Partir la salida cruda del modelo en razonamiento, respuesta y llamadas a herramientas.
//
// Dos entradas:
// - parseAssistantTokens(ids, piezas, …): la del agente al final de cada GEN. La estructura (<think>,
//   </think>, <tool_call>, </tool_call>) se delimita por los IDS especiales que generó el modelo, no por el
//   texto: un "<tool_call>" que el modelo escribió como texto común sigue siendo texto. Devuelve además la
//   forma para el motor (`marked`) de las partes que traen ids especiales, para re-renderizar el turno con los
//   mismos ids.
// - parseAssistant(texto, …): solo texto (la UI en vivo, sesiones viejas, pruebas): todo texto de un especial
//   de la estructura cuenta como estructura.
// Las dos trabajan sobre la forma marcada (MARK antes de cada especial; ver template.ts).
import { MARK, lstripNl, noNul, plainText, stripNl, type MarkedParts } from "./template"

export type ParsedCall =
  | {
      ok: true
      name: string
      arguments: Record<string, unknown>
      /** El texto exacto del valor de "arguments" como lo escribió el modelo (solo si era un objeto JSON;
       * si el modelo escribió saltos crudos en cadenas, viene ya reparado). Pasarlo a ToolCallRecord. */
      rawArguments?: string
      /** rawArguments en la forma para el motor, si el modelo generó ids especiales dentro. */
      rawArgumentsMarked?: string
      raw: string
    }
  | { ok: false; raw: string; error: string; rawMarked?: string }

export interface ParsedAssistant {
  reasoning: string
  /** Hay un <think> sin cerrar (el modelo sigue pensando). */
  thinkingOpen: boolean
  content: string
  calls: ParsedCall[]
  /** Hay un <tool_call> sin cerrar al final. */
  callOpen: boolean
  /** Forma para el motor del contenido / razonamiento, solo si traen ids especiales generados. */
  marked?: MarkedParts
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

/** Dónde está (inicio, fin exclusivo) el valor de la clave `key` de un objeto JSON de primer nivel (la última
 * si se repite). */
function topLevelValueRange(s: string, key: string): [number, number] | undefined {
  let i = skipWs(s, 0)
  if (s[i] !== "{") return undefined
  let found: [number, number] | undefined
  i = skipWs(s, i + 1)
  while (i < s.length && s[i] !== "}") {
    const kEnd = skipValue(s, i)
    const k = JSON.parse(s.slice(i, kEnd)) as string
    i = skipWs(s, kEnd)
    i = skipWs(s, i + 1) // ':'
    const vEnd = skipValue(s, i)
    if (k === key) found = [i, vEnd]
    i = skipWs(s, vEnd)
    if (s[i] === ",") i = skipWs(s, i + 1)
  }
  return found
}

/** El texto exacto del valor de la clave `key` de un objeto JSON de primer nivel (la última si se repite). */
export function topLevelValueText(s: string, key: string): string | undefined {
  const r = topLevelValueRange(s, key)
  return r ? s.slice(r[0], r[1]) : undefined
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

/** La porción de la forma marcada `w` que corresponde a [a, b) de su forma llana (un marcador va con el
 * carácter que le sigue). */
function markedSlice(w: string, a: number, b: number): string {
  const at: number[] = [] // at[k]: índice en w del k-ésimo carácter llano (o de su marcador)
  for (let i = 0; i < w.length; i++) {
    if (w[i] === MARK && i + 1 < w.length) {
      at.push(i)
      i++
    } else if (w[i] !== MARK) at.push(i)
  }
  const start = a < at.length ? at[a]! : w.length
  const end = b < at.length ? at[b]! : w.length
  return w.slice(start, end)
}

const countMarks = (s: string) => s.split(MARK).length - 1

/** Una llamada en forma marcada: se parsea su forma llana; si traía especiales generados, se guarda también
 * la forma marcada de rawArguments (o del cuerpo, si no parseó). Si el modelo generó ids especiales FUERA
 * del valor de "arguments" (en el nombre de la herramienta, en una clave…), la llamada se guarda como
 * inválida con su cuerpo marcado: la plantilla escribe el nombre y el marco como texto común, así que solo así
 * la caché (que tiene esos ids) y la plantilla coinciden. Ninguna herramienta tiene un especial en el nombre. */
function parseCallMarked(bodyW: string): ParsedCall {
  const c = parseCall(plainText(bodyW))
  if (!bodyW.includes(MARK)) return c
  const rawW = bodyW.trim()
  if (plainText(rawW) !== c.raw) return c
  if (!c.ok) return { ...c, rawMarked: rawW }
  if (c.rawArguments === undefined) return c
  // Si el JSON se reparó (saltos crudos en cadenas), se repara igual la forma marcada: repairJson solo cambia
  // \n, \r y \t dentro de cadenas y su estado depende solo de '"' y '\\', que no aparecen en un marcador ni
  // en el texto de un especial; así plainText(repairJson(w)) === repairJson(plainText(w)).
  let parsedAsIs = true
  try {
    JSON.parse(c.raw)
  } catch {
    parsedAsIs = false
  }
  const text = parsedAsIs ? c.raw : repairJson(c.raw)
  const textW = parsedAsIs ? rawW : repairJson(rawW)
  const range = topLevelValueRange(text, "arguments")
  if (!range || text.slice(range[0], range[1]) !== c.rawArguments) return c
  const m = markedSlice(textW, range[0], range[1])
  if (countMarks(m) < countMarks(textW))
    return {
      ok: false,
      raw: c.raw,
      rawMarked: rawW,
      error: 'the tool call has special tokens outside "arguments" (for example in the tool name)',
    }
  return m.includes(MARK) && plainText(m) === c.rawArguments ? { ...c, rawArgumentsMarked: m } : c
}

const T_OPEN = MARK + "<think>"
const T_CLOSE = MARK + "</think>"
const C_OPEN = MARK + "<tool_call>"
const C_CLOSE = MARK + "</tool_call>"

/**
 * El núcleo, sobre la forma marcada: solo "\0<think>", "\0</think>", "\0<tool_call>", "\0</tool_call>" son
 * estructura y "\0<|im_end|>" / "\0<|endoftext|>" se quitan. `think`: el turno se generó en modo
 * razonamiento (la plantilla de generación abre el <think>, así que el texto inicial hasta </think> es
 * razonamiento aunque no haya un <think> en la salida). Sin modo razonamiento, un </think> suelto en la
 * prosa es contenido, salvo que el turno empiece con <think>.
 */
function parseMarkedText(w0: string, think: boolean): ParsedAssistant {
  const w = w0.replaceAll(MARK + "<|im_end|>", "").replaceAll(MARK + "<|endoftext|>", "")
  let reasoningW = ""
  let thinkingOpen = false
  let rest = w
  const tEnd = w.indexOf(T_CLOSE)
  const opens = w.trimStart().startsWith(T_OPEN)
  if (tEnd >= 0 && (think || opens)) {
    const before = w.slice(0, tEnd)
    const tStart = before.indexOf(T_OPEN)
    reasoningW = stripNl(tStart >= 0 ? before.slice(tStart + T_OPEN.length) : before)
    rest = w.slice(tEnd + T_CLOSE.length)
  } else if (opens) {
    thinkingOpen = true
    reasoningW = lstripNl(w.trimStart().slice(T_OPEN.length))
    rest = ""
  }
  const calls: ParsedCall[] = []
  const texts: string[] = []
  let callOpen = false
  let i = 0
  for (;;) {
    const a = rest.indexOf(C_OPEN, i)
    if (a < 0) {
      texts.push(rest.slice(i))
      break
    }
    texts.push(rest.slice(i, a))
    let b = rest.indexOf(C_CLOSE, a + C_OPEN.length)
    if (b < 0) {
      callOpen = true
      const bodyW = rest.slice(a + C_OPEN.length).trim()
      calls.push({
        ok: false,
        raw: plainText(bodyW),
        error: "unterminated <tool_call> (missing </tool_call>)",
        ...(bodyW.includes(MARK) ? { rawMarked: bodyW } : {}),
      })
      break
    }
    // Un "</tool_call>" dentro de una cadena JSON no cierra la llamada: probar con el siguiente cierre
    // hasta que el cuerpo parsee; si ninguno sirve, vale el primer error (y se cierra en el primero).
    const firstClose = b
    let call: ParsedCall | undefined
    let firstErr: ParsedCall | undefined
    while (b >= 0) {
      const r = parseCallMarked(rest.slice(a + C_OPEN.length, b))
      if (r.ok) {
        call = r
        break
      }
      firstErr ??= r
      b = rest.indexOf(C_CLOSE, b + C_CLOSE.length)
    }
    if (call) i = b + C_CLOSE.length
    else {
      call = firstErr!
      i = firstClose + C_CLOSE.length
    }
    calls.push(call)
  }
  const contentW = texts
    .map((t) => t.trim())
    .filter((t) => t !== "")
    .join("\n")
  const marked: MarkedParts = {}
  if (contentW.includes(MARK)) marked.content = contentW
  if (reasoningW.includes(MARK)) marked.reasoning = reasoningW
  return {
    reasoning: plainText(reasoningW),
    thinkingOpen,
    content: plainText(contentW),
    calls,
    callOpen,
    ...(marked.content !== undefined || marked.reasoning !== undefined ? { marked } : {}),
  }
}

const STRUCTURE = ["<think>", "</think>", "<tool_call>", "</tool_call>", "<|im_end|>", "<|endoftext|>"]

/** Solo texto (UI en vivo, sesiones, pruebas): todo texto de un especial de la estructura es estructura.
 * Un 0x00 del texto se cambia por U+FFFD. No devuelve formas marcadas. */
export function parseAssistant(raw: string, think: boolean): ParsedAssistant {
  let w = noNul(raw)
  for (const s of STRUCTURE) w = w.replaceAll(s, MARK + s)
  const p = parseMarkedText(w, think)
  return {
    reasoning: p.reasoning,
    thinkingOpen: p.thinkingOpen,
    content: p.content,
    calls: p.calls.map((c) => {
      if (c.ok) {
        const { rawArgumentsMarked: _m, ...rest } = c
        return rest
      }
      const { rawMarked: _m, ...rest } = c
      return rest
    }),
    callOpen: p.callOpen,
  }
}

/**
 * Por ids (lo que usa el agente): `ids` y `pieces` como los da EngineClient.gen (mismo largo). Un id de
 * `specialIds` es un especial (su pieza va marcada); todo lo demás es texto común (con 0x00 → U+FFFD), aunque
 * su texto se parezca a un especial.
 */
export function parseAssistantTokens(ids: readonly number[], pieces: readonly string[], think: boolean, specialIds: ReadonlySet<number>): ParsedAssistant {
  let w = ""
  ids.forEach((id, i) => {
    const p = pieces[i] ?? ""
    w += specialIds.has(id) && p !== "" ? MARK + noNul(p) : noNul(p)
  })
  return parseMarkedText(w, think)
}
