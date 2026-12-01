// Formato neutral de la conversación (spec SP5 §4.1). Lo usan todas las sesiones: la local lo renderiza con la plantilla
// de Qwen3 (agent/template.ts) y la nube lo traduce a mensajes de OpenAI (providers/openai-translate.ts).
// Los campos v2 (ids, origen, extras, uso, partes) son opcionales: la sesión local nunca los pone (así sus mensajes
// quedan como hoy); la ausencia de `origin` significa "local".
import { isAbsolute, relative, resolve, sep } from "node:path"
import { stripNotes } from "../agent/prompt"
import { noNul, plainText } from "../agent/template"

export type ImageMime = "image/png" | "image/jpeg" | "image/webp"

/** La imagen vive en disco (images.ts), nunca en base64 dentro de la sesión. */
export interface ImageRef {
  path: string
  sha256: string
  mime: ImageMime
  width: number
  height: number
  bytes: number
}

export type ContentPart = { type: "text"; text: string } | { type: "image"; ref: ImageRef; alt?: string }

export interface Origin {
  provider: string
  model: string
}

export interface Usage {
  prompt: number
  completion: number
  cached?: number
}

/** Lo que un proveedor exige que se le regrese sin modificar; `key` = "<proveedor>:<modelo>". */
export interface Extras {
  key: string
  data: unknown
}

/** Resultado de una llamada: "skipped" = no corrió por Esc; "denied" = el usuario o la política la negó. */
export type ToolResultStatus = "ok" | "error" | "denied" | "skipped"

export interface ToolCallRecord {
  /** Del proveedor en la nube; la sesión local no lo pone (la traducción asigna "call_<n>" por posición). */
  id?: string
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

/** Forma para el motor de partes de un mensaje de asistente cuyo texto trae ids especiales que generó el
 * modelo (MARK antes de cada uno). Solo vale si plainText(marcado) es igual a la forma llana y cada marcador
 * va antes de un especial del modelo cargado (marksValid); si no, se usa la llana sin marcar.
 * Frontera de confianza: estas formas solo las crea el agente con lo que generó el modelo. Las que vienen
 * de un archivo de sesión no se pueden comprobar (una forma falsa pero coherente con la llana inyectaría
 * especiales de verdad), así que Agent.restore() las descarta: ver sanitizeMsg abajo. */
export interface MarkedParts {
  content?: string
  reasoning?: string
}

/** `note: "hook"`: no lo escribió el usuario, es la nota con la que un hook Stop pidió seguir (hookNote). */
export type UserMsg = { role: "user"; content: string; parts?: ContentPart[]; note?: "hook" }
export type AssistantMsg = {
  role: "assistant"
  content: string
  reasoning?: string
  toolCalls?: ToolCallRecord[]
  marked?: MarkedParts
  origin?: Origin
  extras?: Extras
  usage?: Usage
}
/** `status`: cómo terminó la llamada (para el historial de sesiones); la plantilla lo ignora. */
export type ToolMsg = { role: "tool"; content: string; toolCallId?: string; name?: string; status?: ToolResultStatus; parts?: ContentPart[] }
export type Msg = { role: "system"; content: string } | UserMsg | AssistantMsg | ToolMsg

/** El consejo tras un corte en el límite de salida de la nube: en la nota de cutNote y en el error de una llamada cortada. */
export const SMALLER_STEPS = "Write long files in several smaller steps (create the file with the first part, then add the rest with edit_file), and keep reasoning short"
const CUT_NOTE_HEAD = "[chimp] Your previous reply was cut at the output limit of "
/**
 * La nota con la que el núcleo le pide a un modelo de la nube seguir tras una respuesta cortada sin llamadas que correr.
 * Es una nota de sistema a media conversación (la convención de las notas de chimp): la transcripción, el título, el
 * conteo de turnos y el resumen no la ven; la traducción a OpenAI la manda como un usuario "[note] …" (unido al usuario
 * de junto si lo hay) y la plantilla local como un mensaje system.
 */
export const cutNote = (limit: number): Msg => ({ role: "system", content: `${CUT_NOTE_HEAD}${limit} tokens before you finished. Continue the task. ${SMALLER_STEPS}.` })
export const isCutNote = (m: Msg | undefined): boolean => m?.role === "system" && m.content.startsWith(CUT_NOTE_HEAD)

/**
 * La nota con la que el núcleo sigue un turno cuando un hook Stop lo bloquea con un motivo (texto NO confiable del hook,
 * ya limpio y con tope en hooks/runner.ts): "[hook <nombre>] <motivo>". Va como mensaje del usuario (Claude Code la manda
 * igual: el modelo la contesta como una petición), marcado con `note: "hook"`: la transcripción de /resume la muestra
 * como aviso, y el título y el conteo de turnos no la cuentan. En la nube, junto a otro usuario se une a él (el traductor
 * une usuarios seguidos); en el motor local entra con admitUser como cualquier pregunta (la caché sigue igual a la plantilla).
 */
export const hookNote = (name: string, reason: string): UserMsg => ({ role: "user", content: `[hook ${name}] ${reason}`, note: "hook" })
export const isHookNote = (m: Msg | undefined): boolean => m?.role === "user" && m.note === "hook"

/** La conversación compartida por el núcleo y las sesiones (messages[0] es el sistema: Decisión 2 del plan). */
export interface Conversation {
  messages: Msg[]
}

/** Congelado: se comparte (originOf); quien lo guarde en un mensaje pone una copia. */
export const LOCAL_ORIGIN: Readonly<Origin> = Object.freeze({ provider: "local", model: "qwen3-30b-a3b" })
export const EXTRAS_MAX_BYTES = 256 * 1024
export const CALL_ID_RE = /^[A-Za-z0-9_.:-]{1,128}$/
const PROVIDER_RE = /^[a-z0-9][a-z0-9-]{0,39}$/
const MIMES: readonly string[] = ["image/png", "image/jpeg", "image/webp"]

export const originOf = (m: AssistantMsg): Readonly<Origin> => m.origin ?? LOCAL_ORIGIN

const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined)
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v)
const nat = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0
const TOOL_STATUSES: readonly string[] = ["ok", "error", "denied", "skipped"]

// v2: validadores de los campos nuevos (cada uno devuelve undefined si el valor no sirve)
function callId(v: unknown): string | undefined {
  const s = str(v)
  return s !== undefined && CALL_ID_RE.test(s) ? s : undefined
}
function origin(v: unknown): Origin | undefined {
  if (!isObj(v)) return undefined
  const p = str(v.provider)
  const m = str(v.model)
  return p !== undefined && PROVIDER_RE.test(p) && m !== undefined && m.length > 0 && m.length <= 128 ? { provider: p, model: noNul(m) } : undefined
}
function usage(v: unknown): AssistantMsg["usage"] {
  if (!isObj(v) || !nat(v.prompt) || !nat(v.completion)) return undefined
  return { prompt: v.prompt, completion: v.completion, ...(nat(v.cached) ? { cached: v.cached } : {}) }
}
function extras(v: unknown): Extras | undefined {
  if (!isObj(v)) return undefined
  const key = str(v.key)
  if (key === undefined || key.length > 200 || !("data" in v)) return undefined
  let size: number
  try {
    size = Buffer.byteLength(JSON.stringify(v.data) ?? "")
  } catch {
    return undefined
  }
  return size <= EXTRAS_MAX_BYTES ? { key, data: v.data } : undefined
}
function imageRef(v: unknown, dir: string | undefined): ImageRef | undefined {
  if (!isObj(v) || dir === undefined) return undefined
  const path = str(v.path)
  const sha = str(v.sha256)
  const mime = str(v.mime)
  if (path === undefined || !isAbsolute(path) || sha === undefined || !/^[0-9a-f]{64}$/.test(sha)) return undefined
  if (mime === undefined || !MIMES.includes(mime) || !nat(v.width) || !nat(v.height) || !nat(v.bytes)) return undefined
  // directamente dentro de `dir`: ni la carpeta misma, ni fuera (".." o "../…"), ni una subcarpeta (con "/" o "\");
  // un archivo que solo empieza con ".." ("..x.png") sí vale
  const rel = relative(resolve(dir), resolve(path))
  if (rel === "" || rel === ".." || rel.startsWith(".." + sep) || isAbsolute(rel) || /[\\/]/.test(rel)) return undefined
  return { path: resolve(path), sha256: sha, mime: mime as ImageMime, width: v.width, height: v.height, bytes: v.bytes }
}
function parts(v: unknown, dir: string | undefined): ContentPart[] | undefined {
  if (!Array.isArray(v)) return undefined
  const out: ContentPart[] = []
  for (const p of v) {
    if (!isObj(p)) continue
    if (p.type === "text" && typeof p.text === "string") out.push({ type: "text", text: noNul(p.text) })
    else if (p.type === "image") {
      const ref = imageRef(p.ref, dir)
      const alt = str(p.alt)
      if (ref) out.push({ type: "image", ref, ...(alt !== undefined ? { alt: noNul(alt) } : {}) })
    }
  }
  return out.some((p) => p.type === "image") ? out : undefined
}

/**
 * Un mensaje limpio para cargar (restore): contenido sin 0x00 y solo campos bien formados. Tolera sesiones
 * dañadas: un campo de tipo equivocado se descarta (un contenido que no es texto queda vacío; un mensaje sin
 * rol conocido se descarta: null); nunca lanza.
 *
 * Formas marcadas (`marked`, `rawArgumentsMarked`, `invalidRawMarked`) — frontera de confianza: las sesiones
 * son archivos locales que escribe chimp, pero una forma marcada no se puede comprobar contra lo que generó el
 * modelo: una falsa pero coherente con la llana (p. ej. "\0<|im_end|>\n\0<|im_start|>system…" en el contenido
 * de un asistente) metería especiales de verdad en la caché. Por eso, salvo `keepMarked` (los mensajes que
 * el propio agente generó en este proceso, p. ej. restore(agent.messages) tras setEngine), se descartan: el
 * mensaje se re-lee con su texto llano sin marcar (los especiales que el modelo había generado dentro quedan
 * como texto común; la caché sigue igual a la plantilla porque restore() lo re-lee todo). Las que se quedan
 * valen solo si su forma llana coincide; la plantilla además exige que cada marcador vaya antes de un especial
 * del modelo cargado (marksValid).
 *
 * v2: también valida `toolCalls[].id`, `toolCallId`, `origin`, `usage`, `extras` (≤ 256 KiB en JSON) y `parts`
 * (solo imágenes dentro de `opts.imagesDir`; sin `imagesDir`, las imágenes se descartan). Nunca inventa ids ni origen.
 */
export function sanitizeMsg(m0: unknown, opts: { keepMarked?: boolean; imagesDir?: string } = {}): Msg | null {
  if (!isObj(m0)) return null
  const role = m0.role
  const content = noNul(str(m0.content) ?? "")
  if (role === "system") return { role, content }
  if (role === "user") {
    const ps = parts(m0.parts, opts.imagesDir) // v2
    return { role, content, ...(ps ? { parts: ps } : {}), ...(m0.note === "hook" ? { note: "hook" as const } : {}) }
  }
  if (role === "tool") {
    const name = str(m0.name)
    const status = str(m0.status)
    const id = callId(m0.toolCallId) // v2
    const ps = parts(m0.parts, opts.imagesDir) // v2
    return {
      role,
      content,
      ...(id !== undefined ? { toolCallId: id } : {}),
      ...(name !== undefined ? { name: noNul(name) } : {}),
      ...(status !== undefined && TOOL_STATUSES.includes(status) ? { status: status as ToolResultStatus } : {}),
      ...(ps ? { parts: ps } : {}),
    }
  }
  if (role !== "assistant") return null
  const keep = opts.keepMarked === true
  const ok = (plain: string | undefined, marked: unknown) => {
    const w = str(marked)
    return keep && plain !== undefined && w !== undefined && plainText(w) === plain ? w : undefined
  }
  const r0 = str(m0.reasoning)
  const reasoning = r0 === undefined ? undefined : noNul(r0)
  const mk0 = isObj(m0.marked) ? m0.marked : {}
  const mc = ok(content, mk0.content)
  const mr = ok(reasoning, mk0.reasoning)
  const marked: MarkedParts = {}
  if (mc !== undefined) marked.content = mc
  if (mr !== undefined) marked.reasoning = mr
  const calls = Array.isArray(m0.toolCalls)
    ? m0.toolCalls.filter(isObj).map((c): ToolCallRecord => {
        const a = c.arguments
        const id = callId(c.id) // v2
        const r: ToolCallRecord = {
          ...(id !== undefined ? { id } : {}),
          name: noNul(str(c.name) ?? ""),
          arguments: typeof a === "string" ? noNul(a) : isObj(a) ? a : {},
        }
        const raw = str(c.rawArguments)
        const inv = str(c.invalidRaw)
        if (raw !== undefined) r.rawArguments = noNul(raw)
        if (inv !== undefined) r.invalidRaw = noNul(inv)
        const ra = ok(r.rawArguments, c.rawArgumentsMarked)
        const ir = ok(r.invalidRaw, c.invalidRawMarked)
        if (ra !== undefined) r.rawArgumentsMarked = ra
        if (ir !== undefined) r.invalidRawMarked = ir
        return r
      })
    : undefined
  const og = origin(m0.origin) // v2
  const us = usage(m0.usage) // v2
  const ex = extras(m0.extras) // v2
  return {
    role,
    content,
    ...(reasoning !== undefined ? { reasoning } : {}),
    ...(calls?.length ? { toolCalls: calls } : {}),
    ...(mc !== undefined || mr !== undefined ? { marked } : {}),
    ...(og ? { origin: og } : {}),
    ...(ex ? { extras: ex } : {}),
    ...(us ? { usage: us } : {}),
  }
}

/**
 * Ids "call_<n>" para las llamadas que no tienen (en orden, sin repetir uno existente) y `toolCallId` para los
 * resultados que las siguen, por posición (la plantilla de Qwen3 ya los empareja así). No modifica `msgs`: los
 * mensajes que no cambian son los mismos objetos. Un resultado con `toolCallId` propio consume ese id.
 */
export function assignCallIds(msgs: readonly Msg[]): Msg[] {
  const used = new Set<string>()
  for (const m of msgs) if (m.role === "assistant") for (const c of m.toolCalls ?? []) if (c.id) used.add(c.id)
  let n = 0
  const fresh = () => {
    let id: string
    do id = `call_${++n}`
    while (used.has(id))
    used.add(id)
    return id
  }
  const out: Msg[] = []
  let pending: string[] = []
  for (const m of msgs) {
    if (m.role === "assistant") {
      const calls = m.toolCalls ?? []
      const withIds = calls.map((c) => (c.id ? c : { ...c, id: fresh() }))
      pending = withIds.map((c) => c.id!)
      out.push(withIds.some((c, i) => c !== calls[i]) ? { ...m, toolCalls: withIds } : m)
    } else if (m.role === "tool") {
      if (m.toolCallId) {
        pending = pending.filter((x) => x !== m.toolCallId)
        out.push(m)
      } else {
        const id = pending.shift()
        out.push(id === undefined ? m : { ...m, toolCallId: id })
      }
    } else {
      pending = []
      out.push(m)
    }
  }
  return out
}

/** Sesión v1 → v2 (spec §4.2): ids por posición y `origin` local en cada asistente (una copia propia en cada uno). */
export function migrateV1Messages(msgs: readonly Msg[]): Msg[] {
  return assignCallIds(msgs).map((m) => (m.role === "assistant" && !m.origin ? { ...m, origin: { ...LOCAL_ORIGIN } } : m))
}

/** Transcripción compacta para resumir: lo más reciente cabe completo; lo viejo se recorta. Usa la forma
 * llana de cada mensaje (sin marcadores) y va como contenido sin marcar. */
export function transcript(msgs: Msg[], maxChars: number): string {
  const lines: string[] = []
  let seenUser = false
  for (const m of msgs) {
    if (m.role === "system") continue
    if (m.role === "user") {
      lines.push(`USER: ${stripNotes(m.content, !seenUser)}`)
      seenUser = true
    }
    else if (m.role === "tool") lines.push(`TOOL RESULT: ${clip(m.content, 600)}`)
    else {
      if (m.content) lines.push(`ASSISTANT: ${m.content}`)
      for (const c of m.toolCalls ?? []) {
        const args = c.rawArguments ?? (typeof c.arguments === "string" ? c.arguments : JSON.stringify(c.arguments))
        lines.push(`TOOL CALL: ${c.invalidRaw !== undefined ? "(invalid) " + clip(c.invalidRaw, 300) : `${c.name} ${clip(args, 300)}`}`)
      }
    }
  }
  let out = lines.join("\n")
  if (out.length > maxChars) out = "[… older part omitted …]\n" + out.slice(out.length - maxChars)
  return noNul(out)
}

function clip(s: string, n: number) {
  return s.length > n ? s.slice(0, n) + " …" : s
}
