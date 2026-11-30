// Encabezado: directorio, modelo, medidor de contexto (color según ocupación), tok/s en vivo y modo.
import { useTerminalDimensions } from "@opentui/react"
import { homedir } from "node:os"
import { basename } from "node:path"
import { fmtK, useUi } from "../context"
import type { UiState } from "../state"

export function shortPath(p: string, home = process.env.HOME ?? homedir()): string {
  return home && (p === home || p.startsWith(home + "/")) ? "~" + p.slice(home.length) : p
}

/** Barra de contexto de `cells` celdas: "ok" bajo 60 %, "warn" bajo 85 %, "err" desde 85 %. */
export function contextBar(pos: number, ctx: number, cells = 10): { bar: string; pct: number; level: "ok" | "warn" | "err" } {
  const raw = ctx > 0 && Number.isFinite(pos) ? pos / ctx : 0
  const pct = Math.min(1, Math.max(0, raw))
  const filled = Math.round(pct * cells)
  return { bar: "▰".repeat(filled) + "▱".repeat(cells - filled), pct, level: pct >= 0.85 ? "err" : pct >= 0.6 ? "warn" : "ok" }
}

/** Ancho desde el que caben las cifras del contexto ("27.0k/32.8k") y la etiqueta "ctx". */
const WIDE = 100

export function Header({ s }: { s: UiState }) {
  const { theme: t } = useUi()
  const { width } = useTerminalDimensions()
  const wide = width >= WIDE
  const cb = contextBar(s.pos, s.ctx)
  const color = cb.level === "err" ? t.err : cb.level === "warn" ? t.warn : t.ok
  const busy = s.status === "generating"
  return (
    <box flexDirection="row" height={1} flexShrink={0} backgroundColor={t.panel} paddingLeft={1} paddingRight={1} gap={2}>
      <text flexShrink={0} wrapMode="none">
        <span fg={t.accent}>
          <strong>◆ chimp</strong>
        </span>
      </text>
      {/* el directorio cede espacio primero (en angosto, solo su nombre); el modelo se queda entero */}
      <text fg={t.muted} flexShrink={1} wrapMode="none" truncate>
        {wide ? shortPath(s.cwd) : basename(s.cwd) || s.cwd}
      </text>
      <text fg={t.hl} flexShrink={0} flexGrow={1} wrapMode="none">
        {s.model}
      </text>
      <text flexShrink={0} wrapMode="none">
        {wide ? <span fg={t.muted}>{"ctx "}</span> : null}
        <span fg={color}>{cb.bar}</span>
        <span fg={cb.level === "ok" ? t.muted : color}>{` ${Math.round(cb.pct * 100)}%`}</span>
        <span fg={t.muted}>{wide ? ` ${fmtK(s.pos)}/${fmtK(s.ctx)} · ` : " · "}</span>
        <span fg={busy ? t.warn : t.muted}>{`${s.tokPerSec > 0 ? s.tokPerSec.toFixed(1) : "–"} tok/s`}</span>
        <span fg={t.muted}>{" · "}</span>
        <span fg={s.think ? t.hl : t.muted}>{s.think ? "● think" : "○ no_think"}</span>
      </text>
    </box>
  )
}
