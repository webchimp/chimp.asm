// Fila de estado justo encima de la entrada (como Claude Code): "⠋ generating · 12s · esc to interrupt",
// "? waiting for your permission", "⠋ compacting…". Solo mientras el agente trabaja; en reposo no ocupa nada.
// Es su propio componente en memo: el spinner (12 fps) y el reloj solo redibujan esta fila.
import { memo } from "react"
import type { AgentStatus } from "../../agent/events"
import { fmtElapsed, useSpinner, useUi } from "../context"
import { NARROW } from "./Header"

const LABEL: Record<string, string> = {
  generating: "generating",
  tool: "running a tool",
  compacting: "compacting…",
  reading: "reading the context",
}

export const StatusRow = memo(function StatusRow({
  status,
  busySince,
  queued,
  cacheValid,
  width,
}: {
  status: AgentStatus
  busySince: number
  queued: number
  cacheValid: boolean
  width: number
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
  const label = status === "reading" && !cacheValid ? "rebuilding the engine cache" : (LABEL[status] ?? status)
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
