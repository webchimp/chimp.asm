// Convertir una conversación guardada en elementos de la transcripción (para /resume).
import { stripEnvNote } from "../agent/prompt"
import type { Msg } from "../agent/template"
import { ALL_TOOLS } from "../tools/registry"
import type { Item, ToolStatus } from "../ui/state"

const byName = new Map(ALL_TOOLS.map((t) => [t.spec.name, t]))

function describeCall(name: string, args: Record<string, unknown> | string): { icon: string; summary: string } {
  const tool = byName.get(name)
  const a = typeof args === "string" ? {} : args
  let summary = ""
  try {
    summary = tool ? tool.summary(a) : String(a.path ?? a.command ?? a.pattern ?? "")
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

export function itemsFromMessages(msgs: Msg[]): Item[] {
  const items: Item[] = []
  let n = 0
  let pending: { name: string; icon: string; summary: string }[] = []
  let seenUser = false
  for (const m of msgs) {
    if (m.role === "system") continue
    if (m.role === "user") {
      items.push({ kind: "user", id: `h${++n}`, text: seenUser ? m.content : stripEnvNote(m.content) })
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
      items.push({ kind: "tool", id: `h${++n}`, name: call.name, icon: call.icon, summary: call.summary, status: statusOf(m), startedAt: 0, durationMs: 0, output: m.content })
    }
  }
  return items
}
