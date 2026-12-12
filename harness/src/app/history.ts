// Convertir una conversación guardada en elementos de la transcripción (para /resume), con la de cada subagente en la
// tarjeta de su llamada task (spec SP6 §4.5).
import { existsSync } from "node:fs"
import { stripNotes } from "../agent/prompt"
import { imageLabel } from "../images"
import { isHookNote } from "../core/conversation"
import type { Msg } from "../agent/template"
import type { SubagentTranscript } from "../sessions"
import type { Egress } from "../net/egress"
import { JOB_TOOLS } from "../tools/job-tools"
import { ALL_TOOLS } from "../tools/registry"
import { makeScreenshotTool } from "../tools/screenshot"
import { makeSessionTools } from "../tools/session-tools"
import { task } from "../tools/task"
import type { Tool } from "../tools/types"
import { makeViewImageTool } from "../tools/view-image"
import { makeWebFetchTool } from "../tools/web-fetch"
import { makeWebSearchTool, SEARCH_DEFAULTS } from "../tools/web-search"
import type { Item, SubagentView, ToolStatus } from "../ui/state"

/** Una salida que nunca se usa: las herramientas de abajo solo dan su ícono y su resumen, nunca corren. */
const noEgress: Egress = () => Promise.reject(new Error("not available"))

let tools: Map<string, Tool> | null = null
/** Ícono y resumen de cada herramienta que pudo quedar en una sesión (las de fábrica, armadas una vez sin dependencias). */
function byName(): Map<string, Tool> {
  tools ??= new Map(
    [
      ...ALL_TOOLS,
      ...JOB_TOOLS,
      task,
      makeViewImageTool({ imagesDir: "" }),
      makeWebFetchTool({ egress: noEgress }),
      makeWebSearchTool({ egress: noEgress, braveKey: () => undefined, settings: () => SEARCH_DEFAULTS }),
      makeScreenshotTool({ browser: async () => null, level: () => "local", imagesDir: "" }),
      ...makeSessionTools({ sessions: () => null }),
    ].map((t) => [t.spec.name, t]),
  )
  return tools
}

function describeCall(name: string, args: Record<string, unknown> | string): { icon: string; summary: string } {
  const tool = byName().get(name)
  const a = typeof args === "string" ? {} : args
  let summary = ""
  try {
    summary = tool ? tool.summary(a) : String(a.path ?? a.command ?? a.pattern ?? a.url ?? "")
  } catch {
    // argumentos mal formados: sin resumen
  }
  return { icon: tool?.icon ?? "·", summary }
}

const STATUSES = new Set(["ok", "error", "denied", "skipped"])

/**
 * Estado de una herramienta: el campo estructurado `status` del mensaje (sesiones nuevas) y, solo para sesiones viejas
 * sin él, el texto que recibió el modelo. Las dos frases de interrupción ("interrupted by the user before this call ran",
 * "...; this call did not run", "...before this result was read") cuentan como "skipped".
 */
function statusOf(m: Msg & { role: "tool" }): ToolStatus {
  const s = (m as { status?: unknown }).status
  if (typeof s === "string" && STATUSES.has(s)) return s as ToolStatus
  const content = m.content
  if (!content.startsWith("Error:")) return "ok"
  if (/^Error: interrupted by the user/.test(content)) return "skipped"
  if (/^Error: (the user denied|permission denied)/.test(content)) return "denied"
  return "error"
}

const SKILL_CALL = /^Use the skill ([a-z0-9][a-z0-9:-]{0,63})\.\nBase directory for this skill: /
const SKILLS_BACK = /^Skills that were active before the compaction\b/

/** Lo que chimp mandó en nombre del usuario se muestra plegado (Task 38): `/nombre` de una skill (su cuerpo entero no
 * sirve en la transcripción) y las skills que se volvieron a adjuntar tras una compactación en la nube. */
function shownUser(text: string): string {
  const call = SKILL_CALL.exec(text)
  if (call) return `/${call[1]}`
  if (SKILLS_BACK.test(text)) {
    const names = [...text.matchAll(/^## ([a-z0-9][a-z0-9:-]{0,63})\nBase directory for this skill: /gm)].map((m) => m[1])
    return `(skills re-attached after the compaction: ${names.join(", ")})`
  }
  return text
}

/** La transcripción guardada de la llamada task con ese id del proveedor, o null (SessionStore.loadSubagent). */
export type SubagentLoader = (callId: string) => SubagentTranscript | null

/**
 * El `sub` de una tarjeta task retomada: terminado, sin "lo que hace ahora", con la transcripción del hijo convertida como
 * la del padre. Solo si la transcripción es de ESA llamada (mismo tipo y descripción: un proveedor que repite ids entre
 * turnos no pone la de otra tarea); si no hay, o el cargador lanza, la tarjeta queda como una herramienta normal.
 */
function subOf(subs: SubagentLoader | undefined, callId: string | undefined, args: Record<string, unknown> | string): SubagentView | null {
  // un archivo de sesión editado a mano puede traer cualquier cosa en los argumentos
  if (!subs || !callId || !args || typeof args !== "object") return null
  let t: SubagentTranscript | null
  try {
    t = subs(callId)
  } catch {
    return null
  }
  if (!t || t.type !== args.type || typeof args.description !== "string" || t.description !== args.description.trim()) return null
  return { type: t.type, ...(t.model !== undefined ? { model: t.model } : {}), toolUses: t.toolUses, items: itemsFromMessages(t.messages), done: true }
}

export function itemsFromMessages(msgs: Msg[], subs?: SubagentLoader): Item[] {
  const items: Item[] = []
  let n = 0
  let pending: { name: string; icon: string; summary: string; id?: string; args?: Record<string, unknown> | string }[] = []
  let seenUser = false
  for (const m of msgs) {
    if (m.role === "system") continue
    if (m.role === "user" && isHookNote(m)) {
      // la nota de un hook Stop (no la escribió el usuario): el mismo aviso que se vio en vivo
      const h = /^\[hook ([^\]\n]{1,300})\] ([\s\S]*)$/.exec(m.content)
      const why = (h?.[2] ?? m.content).replace(/\s+/g, " ")
      items.push({ kind: "notice", id: `h${++n}`, level: "info", text: `Hook ${h?.[1] ?? "Stop"} asked to continue: ${why.length > 200 ? `${why.slice(0, 200)}…` : why}` })
    } else if (m.role === "user") {
      const images = (m.parts ?? []).filter((p) => p.type === "image").length
      items.push({ kind: "user", id: `h${++n}`, text: shownUser(stripNotes(m.content, !seenUser)), ...(images ? { images } : {}) })
      seenUser = true
    } else if (m.role === "assistant") {
      items.push({
        kind: "assistant",
        id: `h${++n}`,
        think: !!m.reasoning,
        raw: "",
        reasoning: m.reasoning ?? "",
        thinkingOpen: false,
        content: m.content,
        callOpen: false,
        streaming: false,
        interrupted: false,
        tokens: 0,
        ms: 0,
      })
      pending = (m.toolCalls ?? []).map((c) => {
        if (c.invalidRaw !== undefined) return { name: "invalid", icon: "·", summary: "" }
        return { name: c.name, ...describeCall(c.name, c.arguments), ...(c.id ? { id: c.id } : {}), args: c.arguments }
      })
    } else {
      const call: (typeof pending)[number] = pending.shift() ?? { name: m.name ?? "tool", icon: "·", summary: "" }
      const sub = call.name === "task" && call.args !== undefined ? subOf(subs, call.id ?? m.toolCallId, call.args) : null
      // las imágenes del resultado (Task 47): su línea ▣, marcada si el archivo ya no está (el archivo de sesión puede
      // venir editado a mano: solo partes bien formadas)
      const images = (Array.isArray(m.parts) ? m.parts : []).flatMap((p) =>
        p?.type === "image" && typeof p.ref?.path === "string" && Number.isFinite(p.ref.width) && Number.isFinite(p.ref.height) && Number.isFinite(p.ref.bytes)
          ? [{ label: imageLabel(m.content, p), ref: p.ref, ...(existsSync(p.ref.path) ? {} : { missing: true }) }]
          : [],
      )
      items.push({
        kind: "tool",
        id: `h${++n}`,
        name: call.name,
        icon: call.icon,
        summary: call.summary,
        status: statusOf(m),
        startedAt: 0,
        durationMs: 0,
        output: m.content,
        ...(images.length ? { images } : {}),
        ...(sub ? { sub } : {}),
      })
    }
  }
  return items
}
