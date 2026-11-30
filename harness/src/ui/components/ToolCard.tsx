// Tarjeta de herramienta: ícono, argumentos, estado animado, duración y resultado plegable
// (las ediciones se ven como diff con colores). Compacta por omisión; Ctrl+O la expande.
import { memo } from "react"
import { diffStats } from "../../tools/util"
import { fmtMs, useSpinner, useUi } from "../context"
import type { Item, ToolStatus } from "../state"
import type { Theme } from "../theme"

type ToolItem = Extract<Item, { kind: "tool" }>

const COLLAPSED_LINES = 4
const COLLAPSED_DIFF_ROWS = 12
/** Herramientas de lectura: plegadas, su salida (que ya leyó el modelo) se resume en una línea. */
const READ_TOOLS = new Set(["read_file", "list_dir", "glob", "grep"])

export function statusColor(t: Theme, s: ToolStatus): string {
  switch (s) {
    case "ok":
      return t.ok
    case "error":
      return t.err
    case "denied":
    case "asking":
      return t.warn
    case "skipped":
      return t.muted
    default:
      return t.accent
  }
}

export function preview(output: string, expanded: boolean): { text: string; hidden: number } {
  const lines = output.split("\n")
  if (expanded || lines.length <= COLLAPSED_LINES) return { text: output, hidden: 0 }
  return { text: lines.slice(0, COLLAPSED_LINES).join("\n"), hidden: lines.length - COLLAPSED_LINES }
}

/** Filas que dibuja un diff: las líneas de los hunks (sin cabeceras Index/===/---/+++, sin "@@" ni "\ No newline"). */
export function diffRows(diff: string): number {
  return diff.split("\n").filter((l) => l !== "" && !/^(Index:|={3,}|--- |\+\+\+ |@@|\\ )/.test(l)).length
}

/** Marca y texto de la derecha: spinner con el tiempo desde que de verdad empezó a correr (sin la espera del permiso). */
function statusText(item: ToolItem, spin: string): { mark: string; text: string } {
  switch (item.status) {
    case "pending":
      return { mark: spin, text: "starting" }
    case "running":
      return { mark: spin, text: item.runningAt !== undefined ? fmtMs(Date.now() - item.runningAt) : "running" }
    case "asking":
      return { mark: "?", text: "needs permission" }
    case "denied":
      return { mark: "⊘", text: "denied" }
    case "skipped":
      return { mark: "↷", text: "skipped" }
    case "ok":
      return { mark: "✓", text: fmtMs(item.durationMs) }
    case "error":
      return { mark: "✗", text: fmtMs(item.durationMs) }
  }
}

export const ToolCard = memo(function ToolCard({ item, expanded }: { item: ToolItem; expanded: boolean }) {
  const { theme: t, syntax } = useUi()
  const active = item.status === "pending" || item.status === "running"
  const spin = useSpinner(active)
  const color = statusColor(t, item.status)
  const st = statusText(item, spin)
  const d = item.display
  const diff = d?.kind === "diff" && item.status === "ok" ? d : null
  const stats = diff ? diffStats(diff.diff) : null
  const rows = diff ? diffRows(diff.diff) : 0
  // cuerpo de texto: errores y bash siempre (plegados a 4 líneas); lecturas correctas en una línea; denegadas y
  // omitidas solo expandidas
  const out = item.output.replace(/\n+$/, "")
  const quiet = item.status === "denied" || item.status === "skipped"
  const showText = !diff && out !== "" && item.status !== "asking" && !active && (expanded || !quiet)
  const folded = showText && !expanded && item.status === "ok" && READ_TOOLS.has(item.name) && out.includes("\n")
  const body = showText && !folded ? preview(out, expanded) : null
  return (
    <box
      marginTop={1}
      border
      borderStyle="rounded"
      borderColor={item.status === "ok" || quiet ? t.border : color}
      title={` ${item.icon} ${item.name} `}
      titleColor={color}
      paddingLeft={1}
      paddingRight={1}
      flexDirection="column"
      flexShrink={0}
    >
      <box flexDirection="row" justifyContent="space-between" gap={2}>
        <text fg={quiet ? t.muted : t.fg} wrapMode="none" truncate flexShrink={1}>
          {item.summary || " "}
        </text>
        <text fg={color} flexShrink={0} wrapMode="none">{`${st.mark} ${st.text}`}</text>
      </box>
      {diff && stats ? (
        <box flexDirection="column">
          <text>
            <span fg={t.ok}>{`+${stats.added}`}</span>
            <span fg={t.muted}>{" "}</span>
            <span fg={t.err}>{`-${stats.removed}`}</span>
            <span fg={t.muted}>{`  ${diff.path}`}</span>
          </text>
          <box flexDirection="column" maxHeight={expanded ? undefined : COLLAPSED_DIFF_ROWS} overflow="hidden">
            <diff
              diff={diff.diff}
              view="unified"
              filetype={diff.filetype}
              syntaxStyle={syntax}
              showLineNumbers
              fg={t.fg}
              addedBg={t.addBg}
              removedBg={t.removeBg}
              contextBg={t.bg}
              addedSignColor={t.ok}
              removedSignColor={t.err}
              lineNumberFg={t.muted}
              lineNumberBg={t.panel}
            />
          </box>
          {!expanded && rows > COLLAPSED_DIFF_ROWS ? <text fg={t.muted}>{`… ${rows - COLLAPSED_DIFF_ROWS} more lines (ctrl+o)`}</text> : null}
          {diff.note ? <text fg={t.warn}>{diff.note}</text> : null}
        </box>
      ) : null}
      {folded ? <text fg={t.muted}>{`↳ ${out.split("\n").length} lines (ctrl+o)`}</text> : null}
      {body ? (
        <box flexDirection="column">
          <text fg={item.status === "error" ? t.err : t.muted}>{body.text}</text>
          {body.hidden > 0 ? <text fg={t.muted}>{`… ${body.hidden} more lines (ctrl+o)`}</text> : null}
        </box>
      ) : null}
      {expanded && item.waitMs !== undefined ? <text fg={t.muted}>{`waited ${fmtMs(item.waitMs)} for permission`}</text> : null}
    </box>
  )
})
