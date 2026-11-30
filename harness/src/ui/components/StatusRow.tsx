// Fila de estado justo encima de la entrada (como Claude Code): "⠋ generating · 12s · esc to interrupt",
// "? waiting for your permission", "⠋ compacting…", "⠋ reading · 3,200 / 8,000 tokens · 40s". Solo mientras el
// agente trabaja; en reposo no ocupa nada.
// Es su propio componente en memo: el spinner (12 fps) y el reloj solo redibujan esta fila.
import { memo } from "react"
import type { AgentStatus } from "../../agent/events"
import { fmtElapsed, useSpinner, useUi } from "../context"
import type { Prefill } from "../state"
import { NARROW } from "./Header"

const LABEL: Record<string, string> = {
  generating: "generating",
  tool: "running a tool",
  compacting: "compacting…",
  reading: "reading the context",
}

const num = (n: number) => n.toLocaleString("en-US")

/** La etiqueta de la fila. Con una lectura larga en curso, su avance: "reading · 3,200 / 8,000 tokens". */
export function statusLabel(status: AgentStatus, cacheValid: boolean, prefill: Prefill | null = null): string {
  const rebuilding = status === "reading" && !cacheValid
  if (prefill) {
    if (prefill.cached) return `loading the system prompt from cache${prefill.cachedTokens !== undefined ? ` · ${num(prefill.cachedTokens)} tokens` : ""}`
    const what = rebuilding ? "rebuilding the engine cache" : status === "compacting" ? "compacting" : "reading"
    return `${what} · ${num(prefill.done)} / ${num(prefill.total)} tokens`
  }
  return rebuilding ? "rebuilding the engine cache" : (LABEL[status] ?? status)
}

export const StatusRow = memo(function StatusRow({
  status,
  busySince,
  queued,
  cacheValid,
  width,
  prefill = null,
}: {
  status: AgentStatus
  busySince: number
  queued: number
  cacheValid: boolean
  width: number
  prefill?: Prefill | null
}) {
  const { theme: t } = useUi()
  const asking = status === "asking"
  const spin = useSpinner(status !== "idle" && !asking)
  if (status === "idle") return null
  const q = queued > 0 ? ` · ${queued} queued` : ""
  if (asking) {
    return (
      <text height={1} flexShrink={0} wrapMode="none" truncate>
        <span fg={t.warn}>{"? waiting for your permission"}</span>
        <span fg={t.muted}>{q}</span>
      </text>
    )
  }
  const label = statusLabel(status, cacheValid, prefill)
  const time = busySince > 0 ? ` · ${fmtElapsed(Date.now() - busySince)}` : ""
  const hint = status === "compacting" || width <= NARROW ? "" : " · esc to interrupt"
  return (
    <text height={1} flexShrink={0} wrapMode="none" truncate>
      <span fg={t.accent}>{`${spin} ${label}`}</span>
      <span fg={t.muted}>{`${time}${q}`}</span>
      <span fg={t.faint}>{hint}</span>
    </text>
  )
})
