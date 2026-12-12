// Los eventos de opencode 2.5.1 que usa chimp (SP9 A1; formas reales del spike, .superpowers/research/opencode-spike) y su
// mapeo a eventos de agente de chimp para la tarjeta del subagente (spec SP9 §2.4).
//
// El SSE de /api/event es GLOBAL del servidor: OpencodeMapper filtra por la sesión de la tarea y sus hijas (las que llegan en
// `session.created` con `parentID` de una ya conocida). Por cada evento devuelve los eventos de chimp, a lo más un permiso
// que hay que contestar y, al final, cómo terminó. Lo que usa (en el orden de un turno):
// - `session.step.started {model}` → `route` (solo cuando cambia el modelo).
// - `session.reasoning.*` / `session.text.*` → una respuesta de chimp por `assistantMessageID`: `assistant-start` con lo
//   primero visible, `assistant-delta` con el texto acumulado (como la nube: raw vacío, reasoning/content), y
//   `assistant-end` en `session.step.ended` (o `step.failed`, o al terminar la ejecución si quedó abierta).
// - `session.tool.input.started {id, name}` da el nombre (que `session.tool.called` NO trae); `tool.called {id, input}` →
//   `tool-start`; `tool.success {content}` / `tool.failed {error}` → `tool-end` (denegada si error.type es
//   permission.rejected).
// - `permission.asked` → un OpencodePermission (resumen y vista previa: el diff de `edit`, el comando de `shell`) y
//   `tool-status asking` de su llamada; `permission.replied` (no reject) → `tool-status running`.
// - Fin: `session.execution.succeeded|failed|interrupted` de la sesión de la tarea (nunca session.idle, que 2.5.1 no emite);
//   cierra las respuestas abiertas y da `tool-end` (interrumpida) a las herramientas que no terminaron.
// Un evento sin la forma esperada se ignora (nunca lanza).
import type { AgentEvent, PermissionReply, PermissionRequest } from "../agent/events"
import type { EndReason } from "../engine/protocol"
import type { Preview } from "../tools/types"

/** Un evento del SSE de opencode: `{id, created, type, location?, durable?, data}`. */
export interface OpencodeEvent {
  id?: string
  created?: number
  type: string
  location?: { directory?: string }
  data?: unknown
}

/** `permission.asked` (lo que va al diálogo de chimp). */
export interface OpencodePermissionAsked {
  id: string
  sessionID: string
  /** `edit`, `shell`, `external_directory`, `webfetch`… (la de shell se llama `shell` en 2.5.1, no `bash`). */
  action: string
  /** Los archivos, los subcomandos de shell o las carpetas. */
  resources: string[]
  save?: string[]
  metadata?: { files?: { file: string; patch: string; status?: string; additions?: number; deletions?: number }[] }
  source?: { type?: string; messageID?: string; id?: string }
}

/** Un permiso pedido por opencode, listo para el diálogo de chimp y para contestarlo (replyPermission). */
export interface OpencodePermission {
  requestID: string
  sessionID: string
  action: string
  resources: string[]
  /** La llamada de la herramienta que lo pidió (el id del tool-start), si vino. */
  callID?: string
  /** Una línea: "edit hello.txt", "shell: npm test", "access outside the project: /var/tmp/*". */
  summary: string
  preview: Preview
}

/** Cómo terminó la ejecución de la sesión de la tarea. `why`: el motivo de opencode (user, shutdown, superseded, inactivity). */
export type OpencodeEnd = { reason: "done" } | { reason: "error"; error: string } | { reason: "interrupted"; why?: string }

export interface MappedEvent {
  events: AgentEvent[]
  permission?: OpencodePermission
  end?: OpencodeEnd
}

/** El proveedor del gateway de opencode (los modelos `opencode/*`). */
export const OPENCODE_PROVIDER = "opencode"

const ICONS: Record<string, string> = {
  write: "✎",
  edit: "✎",
  patch: "✎",
  multiedit: "✎",
  read: "◇",
  shell: "❯",
  bash: "❯",
  list: "▤",
  glob: "✱",
  grep: "⌕",
  websearch: "⌕",
  webfetch: "⇣",
  task: "⑂",
  external_directory: "▤",
}
/** El ícono de una herramienta de opencode (o de la acción de un permiso). */
export const opencodeIcon = (name: string): string => (Object.hasOwn(ICONS, name) ? ICONS[name]! : "⚙")

/** Tope de la salida de una herramienta que llega a la tarjeta. */
const MAX_OUTPUT = 4000
const MAX_SUMMARY = 120

const cut = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s)
const rec = (x: unknown): Record<string, unknown> => (x !== null && typeof x === "object" && !Array.isArray(x) ? (x as Record<string, unknown>) : {})
const str = (x: unknown): string | undefined => (typeof x === "string" ? x : undefined)
const strs = (x: unknown): string[] => (Array.isArray(x) ? x.filter((v): v is string => typeof v === "string") : [])

/** El resumen de una llamada: el comando, la ruta, el patrón o la URL; si no, la primera cadena de la entrada. */
function toolSummary(input: Record<string, unknown>): string {
  for (const k of ["command", "path", "filePath", "file_path", "pattern", "url", "query", "description"]) {
    const v = str(input[k])
    if (v) return cut(v.replace(/\s+/g, " ").trim(), MAX_SUMMARY)
  }
  const first = Object.values(input).find((v): v is string => typeof v === "string")
  return first ? cut(first.replace(/\s+/g, " ").trim(), MAX_SUMMARY) : ""
}

/** El texto de un `content: [{type:"text", text}]` de opencode. */
function contentText(c: unknown): string {
  return (Array.isArray(c) ? c : [])
    .map((p) => rec(p))
    .filter((p) => p.type === "text" && typeof p.text === "string")
    .map((p) => p.text as string)
    .join("\n")
}

/** La vista previa y el resumen de un permiso. `command`: el comando completo de la llamada de shell, si se conoce. */
function describePermission(a: OpencodePermissionAsked, directory: string, command: string | undefined): { summary: string; preview: Preview } {
  const res = a.resources
  if (a.action === "edit") {
    const files = (a.metadata?.files ?? []).filter((f) => typeof f?.file === "string")
    const names = files.length ? files.map((f) => f.file) : res
    const summary = cut(`edit ${names.join(", ")}`, MAX_SUMMARY)
    if (files.length) return { summary, preview: { kind: "diff", path: files[0]!.file, diff: files.map((f) => (typeof f.patch === "string" ? f.patch : "")).join("\n") } }
    return { summary, preview: { kind: "path", path: res.join(", ") } }
  }
  if (a.action === "shell" || a.action === "bash") {
    const cmd = command ?? res.join("; ")
    return { summary: cut(`shell: ${cmd.replace(/\s+/g, " ").trim()}`, MAX_SUMMARY), preview: { kind: "command", command: cmd, cwd: directory } }
  }
  if (a.action === "external_directory") return { summary: cut(`access outside the project: ${res.join(", ")}`, MAX_SUMMARY), preview: { kind: "path", path: res.join(", ") } }
  if (a.action === "webfetch") return { summary: cut(`fetch ${res.join(", ")}`, MAX_SUMMARY), preview: { kind: "path", path: res.join(", ") } }
  // un archivo sensible (las reglas read de chimp): su contenido iría a Zen
  if (a.action === "read") return { summary: cut(`read the sensitive file ${res.join(", ")}`, MAX_SUMMARY), preview: { kind: "path", path: res.join(", ") } }
  return { summary: cut(`${a.action}: ${res.join(", ")}`, MAX_SUMMARY), preview: { kind: "path", path: res.join(", ") } }
}

/** Lee un `permission.asked` (null si no tiene la forma). */
function asPermission(d: Record<string, unknown>): OpencodePermissionAsked | null {
  const id = str(d.id)
  const sessionID = str(d.sessionID)
  const action = str(d.action)
  if (!id || !sessionID || !action) return null
  const meta = rec(d.metadata)
  const src = rec(d.source)
  const files = Array.isArray(meta.files) ? (meta.files as unknown[]).map((f) => rec(f)).filter((f) => typeof f.file === "string") : undefined
  return {
    id,
    sessionID,
    action,
    resources: strs(d.resources),
    save: strs(d.save),
    ...(files ? { metadata: { files: files.map((f) => ({ file: f.file as string, patch: str(f.patch) ?? "" })) } } : {}),
    ...(Object.keys(src).length ? { source: { ...(str(src.type) ? { type: str(src.type) } : {}), ...(str(src.messageID) ? { messageID: str(src.messageID) } : {}), ...(str(src.id) ? { id: str(src.id) } : {}) } } : {}),
  }
}

interface OpenAnswer {
  id: string
  reasoning: string
  content: string
  /** Pedazos recibidos (la cuenta de tokens aproximada mientras llega). */
  pieces: number
  t0: number
}

/**
 * El mapeo de los eventos de UNA tarea (una sesión de opencode y sus hijas) a eventos de chimp. Con estado: nombres de
 * herramientas, respuestas abiertas, modelo, cuántas herramientas corrieron.
 */
export class OpencodeMapper {
  /** Llamadas a herramientas (tool.called) de la sesión y sus hijas. */
  toolUses = 0
  /** "opencode · <modelo>" del último paso (como `label` del ruteo), o null si todavía no hubo paso. */
  model: string | null = null
  private readonly sessions = new Set<string>()
  private readonly names = new Map<string, string>()
  private readonly calls = new Map<string, { t0: number; command?: string; ended?: boolean }>()
  private readonly perms = new Map<string, string>()
  private readonly answers = new Map<string, OpenAnswer>()
  private origin: { provider: string; model: string } | null = null
  private readonly now: () => number

  constructor(private readonly o: { sessionID: string; directory: string; now?: () => number }) {
    this.sessions.add(o.sessionID)
    this.now = o.now ?? Date.now
  }

  map(e: OpencodeEvent): MappedEvent {
    const out: MappedEvent = { events: [] }
    if (e === null || typeof e !== "object" || typeof e.type !== "string") return out
    const d = rec(e.data)
    const at = typeof e.created === "number" ? e.created : this.now()
    const sid = str(d.sessionID)
    if (e.type === "session.created") {
      const parent = str(d.parentID)
      if (sid && parent && this.sessions.has(parent)) this.sessions.add(sid)
      return out
    }
    if (!sid || !this.sessions.has(sid)) return out
    const ev = out.events
    switch (e.type) {
      case "session.step.started": {
        const m = rec(d.model)
        const provider = str(m.providerID) ?? OPENCODE_PROVIDER
        const model = str(m.id)
        if (model && (this.origin?.provider !== provider || this.origin.model !== model)) {
          this.origin = { provider, model }
          this.model = `${provider} · ${model}`
          ev.push({ type: "route", provider, model, reason: "opencode worker", class: "heavy" })
        }
        break
      }
      case "session.reasoning.delta":
      case "session.text.delta": {
        const mid = str(d.assistantMessageID)
        const delta = str(d.delta)
        if (!mid || delta === undefined) break
        const a = this.open(mid, at, ev)
        if (e.type === "session.text.delta") a.content += delta
        else a.reasoning += delta
        a.pieces++
        const secs = (at - a.t0) / 1000
        ev.push({ type: "assistant-delta", id: a.id, raw: "", tokens: a.pieces, tokPerSec: secs > 0 ? a.pieces / secs : 0, reasoning: a.reasoning, content: a.content })
        break
      }
      case "session.step.ended": {
        const mid = str(d.assistantMessageID)
        const tokens = rec(d.tokens).output
        const finish = str(d.finish)
        if (mid) this.close(mid, at, finish === "length" ? "limit" : "stop", typeof tokens === "number" ? tokens : undefined, ev)
        break
      }
      case "session.step.failed": {
        const mid = str(d.assistantMessageID)
        if (mid) this.close(mid, at, "stop", undefined, ev)
        const msg = str(rec(d.error).message) ?? "the model step failed"
        ev.push({ type: "notice", level: "warn", text: `opencode: ${msg}` })
        break
      }
      case "session.retry.scheduled":
        ev.push({ type: "notice", level: "info", text: "opencode: retrying the model request" })
        break
      case "session.tool.input.started": {
        const id = str(d.id)
        const name = str(d.name)
        if (id && name) this.names.set(id, name)
        break
      }
      case "session.tool.called": {
        const id = str(d.id)
        if (!id || this.calls.has(id)) break
        const input = rec(d.input)
        const name = this.names.get(id) ?? str(d.name) ?? "tool"
        this.calls.set(id, { t0: at, ...(typeof input.command === "string" ? { command: input.command } : {}) })
        this.toolUses++
        ev.push({ type: "tool-start", id, name, icon: opencodeIcon(name), summary: toolSummary(input), args: input })
        break
      }
      case "session.tool.success":
      case "session.tool.failed": {
        const id = str(d.id)
        if (!id) break
        const c = this.calls.get(id)
        if (c) c.ended = true
        const ms = c ? Math.max(0, at - c.t0) : 0
        if (e.type === "session.tool.success") {
          ev.push({ type: "tool-end", id, ok: true, denied: false, output: cut(contentText(d.content), MAX_OUTPUT), durationMs: ms })
        } else {
          const err = rec(d.error)
          const denied = err.type === "permission.rejected"
          ev.push({ type: "tool-end", id, ok: false, denied, output: cut(str(err.message) ?? "the tool failed", MAX_OUTPUT), durationMs: denied ? 0 : ms })
        }
        break
      }
      case "permission.asked": {
        const a = asPermission(d)
        if (!a) break
        const callID = a.source?.id
        const { summary, preview } = describePermission(a, this.o.directory, callID ? this.calls.get(callID)?.command : undefined)
        out.permission = { requestID: a.id, sessionID: a.sessionID, action: a.action, resources: a.resources, ...(callID ? { callID } : {}), summary, preview }
        if (callID) {
          this.perms.set(a.id, callID)
          if (this.calls.has(callID)) ev.push({ type: "tool-status", id: callID, status: "asking" })
        }
        break
      }
      case "permission.replied": {
        const call = this.perms.get(str(d.requestID) ?? "")
        if (call && str(d.reply) !== "reject") ev.push({ type: "tool-status", id: call, status: "running" })
        break
      }
      case "session.execution.succeeded":
      case "session.execution.failed":
      case "session.execution.interrupted": {
        // solo la sesión de la tarea termina la tarea (una hija termina dentro de ella)
        if (sid !== this.o.sessionID) break
        const interrupted = e.type === "session.execution.interrupted"
        for (const mid of [...this.answers.keys()]) this.close(mid, at, interrupted ? "int" : "stop", undefined, ev)
        // las herramientas que siguen abiertas (de la sesión o de sus hijas) terminan aquí: su tarjeta no se queda activa
        for (const [id, c] of this.calls) {
          if (c.ended) continue
          c.ended = true
          ev.push({ type: "tool-end", id, ok: false, denied: false, output: interrupted ? "interrupted" : "the opencode execution ended before the tool finished", durationMs: Math.max(0, at - c.t0) })
        }
        if (e.type === "session.execution.succeeded") out.end = { reason: "done" }
        else if (interrupted) out.end = str(d.reason) ? { reason: "interrupted", why: str(d.reason)! } : { reason: "interrupted" }
        else out.end = { reason: "error", error: str(rec(d.error).message) ?? "opencode failed" }
        break
      }
    }
    return out
  }

  /** La respuesta abierta de `mid` (la abre con assistant-start si es la primera vez). */
  private open(mid: string, at: number, ev: AgentEvent[]): OpenAnswer {
    let a = this.answers.get(mid)
    if (!a) {
      a = { id: `oc-${mid}`, reasoning: "", content: "", pieces: 0, t0: at }
      this.answers.set(mid, a)
      ev.push({ type: "assistant-start", id: a.id, think: false, ...(this.origin ? { origin: { ...this.origin } } : {}) })
    }
    return a
  }

  private close(mid: string, at: number, reason: EndReason, tokens: number | undefined, ev: AgentEvent[]): void {
    const a = this.answers.get(mid)
    if (!a) return
    this.answers.delete(mid)
    ev.push({
      type: "assistant-end",
      id: a.id,
      parsed: { reasoning: a.reasoning, thinkingOpen: false, content: a.content, calls: [], callOpen: false },
      reason,
      tokens: tokens ?? a.pieces,
      ms: Math.max(0, at - a.t0),
      ...(this.origin ? { origin: { ...this.origin } } : {}),
    })
  }
}

/**
 * La petición de permiso de chimp para un permiso de opencode (A2 le antepone `⑂ opencode · `). Solo "esta vez" o "no"
 * (`once`): "siempre en esta sesión" de chimp no se traduce a las reglas de opencode. El id es `<callID>:<acción>` si vino
 * la llamada (tool-start) — una misma llamada puede pedir dos permisos (external_directory y shell) y no se deben juntar
 * en uno —, o el id del permiso de opencode si no.
 */
export function toPermissionRequest(p: OpencodePermission): PermissionRequest {
  return { id: p.callID ? `${p.callID}:${p.action}` : p.requestID, tool: "opencode", icon: opencodeIcon(p.action), summary: p.summary, preview: p.preview, rule: `opencode:${p.action}`, once: true }
}

/**
 * La respuesta de opencode para la de chimp: once y session → once (nunca `always`: guardaría una regla en el trabajador que
 * chimp no ve ni puede quitar), lo demás (deny, cancelled) → reject.
 */
export function opencodeDecision(a: PermissionReply): "once" | "reject" {
  return a === "once" || a === "session" ? "once" : "reject"
}
