// Convertir una conversación guardada en elementos de la transcripción (para /resume).
import { existsSync } from "node:fs"
import { stripNotes } from "../agent/prompt"
import { imageLabel } from "../images"
import { isHookNote } from "../core/conversation"
import type { Msg } from "../agent/template"
import { JOB_TOOLS } from "../tools/job-tools"
import { ALL_TOOLS } from "../tools/registry"
import type { Item, ToolStatus } from "../ui/state"

const byName = new Map([...ALL_TOOLS, ...JOB_TOOLS].map((t) => [t.spec.name, t]))

function describeCall(name: string, args: Record<string, unknown> | string): { icon: string; summary: string } {
  const tool = byName.get(name)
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

export function itemsFromMessages(msgs: Msg[]): Item[] {
  const items: Item[] = []
  let n = 0
  let pending: { name: string; icon: string; summary: string }[] = []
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
        return { name: c.name, ...describeCall(c.name, c.arguments) }
      })
    } else {
      const call = pending.shift() ?? { name: m.name ?? "tool", icon: "·", summary: "" }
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
      })
    }
  }
  return items
}
