// Pie: atajos de teclado a la izquierda; a la derecha la confirmación de salida, un aviso breve (lo copiado), la carga
// del motor local (motor perezoso), el aviso de la caché por reconstruir o "ready". Lo que hace el agente va en la
// fila de estado sobre la entrada (StatusRow), no aquí.
import { useUi } from "../context"
import type { UiState } from "../state"
import { NARROW } from "./Header"

const HINTS = "esc interrupt · ctrl+c ×2 quit · pgup/pgdn scroll · ctrl+o expand · shift+tab permissions · /help"
const HINTS_SHORT = "esc stop · ^c×2 quit · ^o expand · shift+tab perms · /help"
const HINTS_TINY = "esc stop · ^o expand · /help"

export function Footer({ s }: { s: UiState }) {
  const { theme: t, width } = useUi()
  const busy = s.status !== "idle"
  let right: { text: string; fg: string } | null = null
  if (s.exitArmed) right = { text: "press Ctrl+C again to quit", fg: t.warn }
  // "copied 12 chars" o el fallo, unos 2 s
  else if (s.flash) right = { text: s.flash.text, fg: t.accent }
  // el motor local cargándose con el agente en reposo (/model local, motor perezoso): no está "ready" (los mensajes esperan)
  else if (s.engine.loading) right = { text: width > NARROW ? "◌ loading the local engine…" : "◌ loading engine", fg: t.accent }
  else if (!busy && !s.cacheValid) right = { text: width > NARROW ? "⟲ engine cache rebuilt on the next message" : "⟲ cache rebuilt next", fg: t.warn }
  else if (!busy) right = { text: "ready", fg: t.faint }
  return (
    <box flexDirection="row" height={1} flexShrink={0} paddingLeft={1} paddingRight={1} gap={2} backgroundColor={t.bg}>
      <text fg={t.faint} flexGrow={1} flexShrink={1} wrapMode="none" truncate>
        {width >= 110 ? HINTS : width > NARROW ? HINTS_SHORT : HINTS_TINY}
      </text>
      {right ? (
        <text fg={right.fg} flexShrink={0} wrapMode="none">
          {right.text}
        </text>
      ) : null}
    </box>
  )
}
