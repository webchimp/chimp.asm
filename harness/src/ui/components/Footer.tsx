// Pie: atajos de teclado a la izquierda; a la derecha qué hace el agente (con spinner y tiempo), la cola,
// el aviso de la caché por reconstruir y la confirmación de salida.
import { useTerminalDimensions } from "@opentui/react"
import { fmtMs, useSpinner, useUi } from "../context"
import type { UiState } from "../state"

const STATUS: Record<string, string> = {
  generating: "generating",
  tool: "running a tool",
  asking: "waiting for your permission",
  compacting: "compacting the conversation",
  reading: "reading the context",
}

const HINTS = "esc interrupt · ctrl+c ×2 quit · pgup/pgdn scroll · ctrl+o expand · /help"
const HINTS_SHORT = "esc stop · ^c×2 quit · ^o expand · /help"

export function Footer({ s }: { s: UiState }) {
  const { theme: t } = useUi()
  const { width } = useTerminalDimensions()
  const busy = s.status !== "idle"
  // esperando al usuario no hay nada que girar
  const spin = useSpinner(busy && s.status !== "asking")
  const queued = s.queued.length ? ` · ${s.queued.length} queued` : ""
  let right: { text: string; fg: string }
  if (s.exitArmed) right = { text: "press Ctrl+C again to quit", fg: t.warn }
  else if (s.status === "asking") right = { text: `? ${STATUS.asking}${queued}`, fg: t.warn }
  else if (busy) {
    const since = s.busySince > 0 ? ` ${fmtMs(Date.now() - s.busySince)}` : ""
    const label = s.status === "reading" && !s.cacheValid ? "rebuilding the engine cache" : (STATUS[s.status] ?? s.status)
    right = { text: `${spin} ${label}${since}${queued}`, fg: t.accent }
  } else if (!s.cacheValid) right = { text: "⟲ engine cache rebuilt on the next message", fg: t.warn }
  else right = { text: "ready", fg: t.muted }
  return (
    <box flexDirection="row" height={1} flexShrink={0} paddingLeft={1} paddingRight={1} gap={2} backgroundColor={t.bg}>
      <text fg={t.muted} flexGrow={1} flexShrink={1} wrapMode="none" truncate>
        {width >= 110 ? HINTS : HINTS_SHORT}
      </text>
      <text fg={right.fg} flexShrink={0} wrapMode="none">
        {right.text}
      </text>
    </box>
  )
}
