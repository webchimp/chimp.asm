// Mensajes de la transcripción: usuario, asistente (con pensamiento plegable) y avisos.
// Cada uno va en memo: un item terminado conserva su objeto en el estado y no se vuelve a dibujar.
// Sin el atributo DIM en ningún lado: el texto tenue usa theme.faint (contraste ≥ 3:1 en los cuatro temas).
import { TextAttributes } from "@opentui/core"
import { memo } from "react"
import { fmtK, fmtMs, useSpinner, useUi } from "../context"
import type { Item } from "../state"
import { tailRows } from "../text"

type Of<K extends Item["kind"]> = Extract<Item, { kind: K }>

const ATTACHED = "\n\nAttached files:\n"
/** Cursor fijo al final del texto en streaming (no parpadea: no redibuja nada por su cuenta). */
export const STREAM_CURSOR = "▍"
/** Filas visuales del razonamiento en vivo. */
export const LIVE_THINK_ROWS = 3

export const UserMessage = memo(function UserMessage({ item }: { item: Of<"user"> }) {
  const { theme: t } = useUi()
  const cut = item.text.indexOf(ATTACHED)
  const shown = cut >= 0 ? item.text.slice(0, cut) : item.text
  const files = cut >= 0 ? item.text.slice(cut).split("\n").filter((l) => l.startsWith("File: ")).length : 0
  return (
    <box marginTop={1} flexDirection="column" border={["left"]} borderStyle="heavy" borderColor={t.accent} paddingLeft={1} backgroundColor={t.userBg}>
      <text fg={t.fg} selectable>
        {shown}
      </text>
      {files > 0 ? <text fg={t.hl}>{`⎘ ${files} file${files === 1 ? "" : "s"} attached`}</text> : null}
      {item.images ? <text fg={t.hl}>{`▣ ${item.images} image${item.images === 1 ? "" : "s"}`}</text> : null}
    </box>
  )
})

/** "thought for 3.1s · 214 tokens" (o las líneas, si no se sabe cuánto pensó: sesiones restauradas). */
function thoughtLabel(item: Of<"assistant">): string {
  const time = item.thinkMs !== undefined && item.thinkMs >= 100 ? ` for ${fmtMs(item.thinkMs)}` : ""
  if (item.thinkTokens !== undefined) return `thought${time} · ${fmtK(item.thinkTokens)} tokens`
  const lines = item.reasoning.split("\n").length
  return `thought${time} · ${lines} line${lines === 1 ? "" : "s"}`
}

function Thinking({ item, expanded }: { item: Of<"assistant">; expanded: boolean }) {
  const { theme: t, width } = useUi()
  const live = item.thinkingOpen && item.streaming
  const spin = useSpinner(live)
  if (live) {
    // la cola del razonamiento en 3 filas visuales como máximo (una línea larga sin saltos no empuja la pantalla)
    const cols = Math.max(10, width - 5)
    const tail = expanded ? item.reasoning : tailRows(item.reasoning, cols, LIVE_THINK_ROWS)
    return (
      <box flexDirection="column">
        <text>
          <span fg={t.hl}>{`${spin} thinking…`}</span>
          <span fg={t.faint}>{item.tokens > 0 ? `  ${fmtK(item.tokens)} tokens` : ""}</span>
        </text>
        {tail ? (
          <box border={["left"]} borderColor={t.border} paddingLeft={1} maxHeight={expanded ? undefined : LIVE_THINK_ROWS} overflow="hidden">
            <text fg={t.faint} attributes={TextAttributes.ITALIC} wrapMode={expanded ? "word" : "none"}>
              {tail}
            </text>
          </box>
        ) : null}
      </box>
    )
  }
  if (!item.reasoning.trim()) return null
  return (
    <box flexDirection="column">
      <text fg={t.faint}>{`${expanded ? "▾" : "▸"} ${thoughtLabel(item)}${expanded ? "" : "  (ctrl+o)"}`}</text>
      {expanded ? (
        <box border={["left"]} borderColor={t.border} paddingLeft={1}>
          <text fg={t.muted} attributes={TextAttributes.ITALIC}>
            {item.reasoning}
          </text>
        </box>
      ) : null}
    </box>
  )
}

function CallPending() {
  const { theme: t } = useUi()
  const spin = useSpinner(true)
  return <text fg={t.muted} paddingLeft={2}>{`${spin} preparing a tool call…`}</text>
}

/** Lo que dibuja una respuesta; nada (null) si no tiene texto, razonamiento ni estado que mostrar (solo una llamada). */
export function assistantVisible(item: Of<"assistant">): boolean {
  if (item.streaming || item.interrupted || item.endReason === "limit" || item.endReason === "ctx") return true
  return item.content.trim() !== "" || (item.think && item.reasoning.trim() !== "")
}

export const AssistantMessage = memo(function AssistantMessage({ item, expanded }: { item: Of<"assistant">; expanded: boolean }) {
  const { theme: t, syntax } = useUi()
  if (!assistantVisible(item)) return null
  const live = item.streaming && !item.thinkingOpen && !item.callOpen
  const content = live ? item.content.replace(/\s+$/, "") + STREAM_CURSOR : item.content
  const showContent = item.content.trim() !== "" || live
  return (
    <box flexDirection="column" marginTop={1}>
      {item.think ? <Thinking item={item} expanded={expanded} /> : null}
      {showContent ? (
        // "◆" en el acento antes de la primera línea; el texto queda alineado a 2 columnas, como las marcas de arriba
        <box flexDirection="row">
          <text fg={t.accent} flexShrink={0} wrapMode="none">
            {"◆ "}
          </text>
          <box flexDirection="column" flexGrow={1} flexShrink={1}>
            <markdown content={content} syntaxStyle={syntax} fg={t.fg} streaming={item.streaming} conceal />
          </box>
        </box>
      ) : null}
      {item.streaming && item.callOpen ? <CallPending /> : null}
      {item.interrupted ? (
        <text fg={t.warn} paddingLeft={2}>
          ⏸ interrupted
        </text>
      ) : null}
      {item.endReason === "limit" ? (
        <text fg={t.warn} paddingLeft={2}>
          ⋯ token limit reached; the reply is cut
        </text>
      ) : null}
      {item.endReason === "ctx" ? (
        <text fg={t.warn} paddingLeft={2}>
          ⋯ context full; the reply is cut
        </text>
      ) : null}
      {!item.streaming && item.tokens > 0 && expanded ? (
        <text fg={t.faint} paddingLeft={2}>{`${fmtK(item.tokens)} tokens · ${fmtMs(item.ms)}${item.ms > 0 ? ` · ${((1000 * item.tokens) / item.ms).toFixed(1)} tok/s` : ""}`}</text>
      ) : null}
    </box>
  )
})

export const Notice = memo(function Notice({ item }: { item: Of<"notice"> }) {
  const { theme: t } = useUi()
  const color = item.level === "error" ? t.err : item.level === "warn" ? t.warn : t.muted
  const icon = item.level === "error" ? "✗" : item.level === "warn" ? "!" : "·"
  // el ícono y el borde en el color puro; el texto de un error en errText (≥ 4.5:1)
  const body = item.level === "info" ? t.fg : item.level === "error" ? t.errText : color
  return (
    <box marginTop={1} border={["left"]} borderColor={color} paddingLeft={1}>
      <text>
        <span fg={color}>{`${icon} `}</span>
        <span fg={body}>{item.text}</span>
      </text>
    </box>
  )
})

export const Compacted = memo(function Compacted({ item, expanded }: { item: Of<"compacted">; expanded: boolean }) {
  const { theme: t } = useUi()
  return (
    <box marginTop={1} flexDirection="column" border={["left"]} borderColor={t.hl} paddingLeft={1}>
      <text fg={t.hl}>{`⟲ conversation compacted: ${fmtK(item.before)} → ${fmtK(item.after)} tokens${expanded ? "" : "  (ctrl+o shows the summary)"}`}</text>
      {expanded ? <text fg={t.muted}>{item.summary}</text> : null}
    </box>
  )
})
