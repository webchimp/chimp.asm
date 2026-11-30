// Convertir una conversación guardada en elementos de la transcripción (para /resume).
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

/** Estado de una herramienta a partir del texto que recibió el modelo (los mensajes de error los fija el agente). */
function statusOf(content: string): ToolStatus {
  if (!content.startsWith("Error:")) return "ok"
  if (/^Error: interrupted by the user/.test(content)) return "skipped"
  if (/^Error: (the user denied|permission denied)/.test(content)) return "denied"
  return "error"
}

export function itemsFromMessages(msgs: Msg[]): Item[] {
  const items: Item[] = []
  let n = 0
  let pending: { name: string; icon: string; summary: string }[] = []
  for (const m of msgs) {
    if (m.role === "system") continue
    if (m.role === "user") {
      items.push({ kind: "user", id: `h${++n}`, text: m.content })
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
      items.push({ kind: "tool", id: `h${++n}`, name: call.name, icon: call.icon, summary: call.summary, status: statusOf(m.content), startedAt: 0, durationMs: 0, output: m.content })
    }
  }
  return items
}
