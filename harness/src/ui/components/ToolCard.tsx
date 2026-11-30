// Tarjeta de herramienta: ícono, argumentos, estado animado, duración y resultado plegable
// (las ediciones se ven como diff con colores). Compacta por omisión; Ctrl+O la expande.
// Las lecturas (read_file, list_dir, glob, grep) que van bien son UNA línea sin caja: "✓ ⌕ grep  patrón · 12 lines · 41ms".
import { useTerminalDimensions } from "@opentui/react"
import { memo, useEffect, useRef, useState } from "react"
import { diffStats } from "../../tools/util"
import { fmtMs, useFrame, useSpinner, useUi } from "../context"
import type { Item, ToolStatus } from "../state"
import { cutLine } from "../text"
import { mix, type Theme } from "../theme"

type ToolItem = Extract<Item, { kind: "tool" }>

const COLLAPSED_LINES = 4
const COLLAPSED_DIFF_ROWS = 12
/** Herramientas de lectura: su salida (que ya leyó el modelo) no se muestra; van en una línea. */
export const READ_TOOLS: ReadonlySet<string> = new Set(["read_file", "list_dir", "glob", "grep"])
const ACTIVE: ReadonlySet<ToolStatus> = new Set(["pending", "asking", "running"])
/** Duración del desvanecido del borde al terminar (4 cuadros). */
export const FADE_MS = 300
const FADE_FPS = 13

/** Columnas de texto dentro de una tarjeta: transcripción (relleno 1+1 y barra 1), borde 1+1 y relleno 1+1. */
export function cardCols(termWidth: number): number {
  return Math.max(10, termWidth - 7)
}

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

/**
 * El cuerpo plegado: las primeras 4 líneas, cada una cortada a `cols` celdas con "…" (una línea de 6400 caracteres
 * ocupa una fila, no 50). Expandido (o sin `cols`) va entero.
 */
export function preview(output: string, expanded: boolean, cols = 0): { text: string; hidden: number } {
  const lines = output.split("\n")
  if (expanded) return { text: output, hidden: 0 }
  const shown = lines.slice(0, COLLAPSED_LINES).map((l) => (cols > 0 ? cutLine(l, cols) : l))
  return { text: shown.join("\n"), hidden: Math.max(0, lines.length - COLLAPSED_LINES) }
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

/** Una lectura que va (o fue) bien se dibuja en una línea; con Ctrl+O, como tarjeta. */
export function isOneLine(item: ToolItem, expanded: boolean): boolean {
  return !expanded && READ_TOOLS.has(item.name) && (item.status === "ok" || item.status === "pending" || item.status === "running")
}

/**
 * Color del borde. Al terminar (bien, denegada u omitida) el borde pasa del color del estado al de los bordes en
 * ~300 ms (4 cuadros del reloj compartido, con mix()); sin animaciones, directo.
 */
function useBorderColor(item: ToolItem, t: Theme): string {
  const { animate, ticker } = useUi()
  const color = statusColor(t, item.status)
  const settles = item.status === "ok" || item.status === "denied" || item.status === "skipped"
  const [fade, setFade] = useState<{ at: number; from: string } | null>(null)
  const prev = useRef(item.status)
  useEffect(() => {
    const was = prev.current
    prev.current = item.status
    if (animate && was !== item.status && ACTIVE.has(was) && settles) setFade({ at: performance.now(), from: color })
  }, [item.status, animate, settles, color])
  useFrame(fade !== null, FADE_FPS)
  // el primer cuadro (ticker detenido, now() viejo) sale con el color del estado
  const k = fade ? Math.min(1, Math.max(0, (ticker.now() - fade.at) / FADE_MS)) : 1
  useEffect(() => {
    if (fade && k >= 1) setFade(null)
  }, [fade, k])
  if (fade && k < 1) return mix(fade.from, t.border, k)
  return settles ? t.border : color
}

function OneLine({ item, marginTop }: { item: ToolItem; marginTop: number }) {
  const { theme: t } = useUi()
  const { width } = useTerminalDimensions()
  const active = item.status === "pending" || item.status === "running"
  const spin = useSpinner(active)
  const st = statusText(item, spin)
  const out = item.output.replace(/\n+$/, "")
  const lines = out === "" ? 0 : out.split("\n").length
  const tail = active ? ` · ${st.text}` : ` · ${lines} line${lines === 1 ? "" : "s"} · ${st.text}`
  const head = `${item.icon} ${item.name}  `
  const room = Math.max(4, width - 3 - 2 - head.length - tail.length)
  return (
    <box marginTop={marginTop} flexDirection="row" flexShrink={0}>
      <text wrapMode="none" truncate>
        <span fg={statusColor(t, item.status)}>{`${active ? spin : "✓"} `}</span>
        <span fg={t.accent}>{`${item.icon} `}</span>
        <span fg={t.fg}>
          <strong>{item.name}</strong>
        </span>
        <span fg={t.fg}>{`  ${cutLine(item.summary, room)}`}</span>
        <span fg={t.muted}>{tail}</span>
      </text>
    </box>
  )
}

function Card({ item, expanded, marginTop }: { item: ToolItem; expanded: boolean; marginTop: number }) {
  const { theme: t, syntax } = useUi()
  const { width } = useTerminalDimensions()
  const active = item.status === "pending" || item.status === "running"
  const spin = useSpinner(active)
  const color = statusColor(t, item.status)
  const border = useBorderColor(item, t)
  const st = statusText(item, spin)
  const d = item.display
  const diff = d?.kind === "diff" && item.status === "ok" ? d : null
  const stats = diff ? diffStats(diff.diff) : null
  const rows = diff ? diffRows(diff.diff) : 0
  // cuerpo de texto: errores y bash siempre (plegados a 4 líneas cortadas al ancho); denegadas y omitidas solo expandidas
  const out = item.output.replace(/\n+$/, "")
  const quiet = item.status === "denied" || item.status === "skipped"
  const showText = !diff && out !== "" && item.status !== "asking" && !active && (expanded || !quiet)
  const body = showText ? preview(out, expanded, cardCols(width)) : null
  return (
    <box
      marginTop={marginTop}
      border
      borderStyle="rounded"
      borderColor={border}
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
      {body ? (
        <box flexDirection="column">
          {/* plegado: una fila por línea (ya cortadas al ancho) y nunca más de 4 */}
          <box flexDirection="column" maxHeight={expanded ? undefined : COLLAPSED_LINES} overflow="hidden">
            <text fg={item.status === "error" ? t.err : t.muted} wrapMode={expanded ? "word" : "none"}>
              {body.text}
            </text>
          </box>
          {body.hidden > 0 ? <text fg={t.muted}>{`… ${body.hidden} more lines (ctrl+o)`}</text> : null}
        </box>
      ) : null}
      {expanded && item.waitMs !== undefined ? <text fg={t.muted}>{`waited ${fmtMs(item.waitMs)} for permission`}</text> : null}
    </box>
  )
}

/** `tight`: va pegada a la línea de herramienta anterior (sin fila en blanco entre lecturas seguidas). */
export const ToolCard = memo(function ToolCard({ item, expanded, tight = false }: { item: ToolItem; expanded: boolean; tight?: boolean }) {
  const one = isOneLine(item, expanded)
  return one ? <OneLine item={item} marginTop={tight ? 0 : 1} /> : <Card item={item} expanded={expanded} marginTop={1} />
})
