// Mensajes de la transcripción: usuario, asistente (con pensamiento plegable) y avisos.
// Cada uno va en memo: un item terminado conserva su objeto en el estado y no se vuelve a dibujar.
import { TextAttributes } from "@opentui/core"
import { memo } from "react"
import { fmtK, fmtMs, useFrame, useSpinner, useUi } from "../context"
import type { Item } from "../state"

type Of<K extends Item["kind"]> = Extract<Item, { kind: K }>

const ATTACHED = "\n\nAttached files:\n"
const DIM_ITALIC = TextAttributes.ITALIC | TextAttributes.DIM

export const UserMessage = memo(function UserMessage({ item }: { item: Of<"user"> }) {
  const { theme: t } = useUi()
  const cut = item.text.indexOf(ATTACHED)
  const shown = cut >= 0 ? item.text.slice(0, cut) : item.text
  const files = cut >= 0 ? item.text.slice(cut).split("\n").filter((l) => l.startsWith("File: ")).length : 0
  return (
    <box marginTop={1} flexDirection="column" border={["left"]} borderStyle="heavy" borderColor={t.accent} paddingLeft={1} backgroundColor={t.panel}>
      <text fg={t.fg} selectable>
        {shown}
      </text>
      {files > 0 ? <text fg={t.muted}>{`⎘ ${files} file${files === 1 ? "" : "s"} attached`}</text> : null}
    </box>
  )
})

function lastLines(s: string, n: number): string {
  const lines = s.split("\n").filter((l) => l.trim() !== "")
  return lines.slice(-n).join("\n")
}

/** "thought for 3.1s · 214 tokens" (o las líneas, si no se sabe cuánto pensó: sesiones restauradas). */
function thoughtLabel(item: Of<"assistant">): string {
  const time = item.thinkMs !== undefined && item.thinkMs >= 100 ? ` for ${fmtMs(item.thinkMs)}` : ""
  if (item.thinkTokens !== undefined) return `thought${time} · ${fmtK(item.thinkTokens)} tokens`
  const lines = item.reasoning.split("\n").length
  return `thought${time} · ${lines} line${lines === 1 ? "" : "s"}`
}

function Thinking({ item, expanded }: { item: Of<"assistant">; expanded: boolean }) {
  const { theme: t } = useUi()
  const spin = useSpinner(item.thinkingOpen && item.streaming)
  if (item.thinkingOpen && item.streaming) {
    return (
      <box flexDirection="column">
        <text>
          <span fg={t.hl}>{`${spin} thinking…`}</span>
          <span fg={t.muted}>{item.tokens > 0 ? `  ${fmtK(item.tokens)} tokens` : ""}</span>
        </text>
        {item.reasoning ? (
          <box border={["left"]} borderColor={t.border} paddingLeft={1}>
            <text fg={t.muted} attributes={DIM_ITALIC}>
              {expanded ? item.reasoning : lastLines(item.reasoning, 3)}
            </text>
          </box>
        ) : null}
      </box>
    )
  }
  if (!item.reasoning.trim()) return null
  return (
    <box flexDirection="column">
      <text fg={t.muted} attributes={expanded ? 0 : TextAttributes.DIM}>{`${expanded ? "▾" : "▸"} ${thoughtLabel(item)}${expanded ? "" : "  (ctrl+o)"}`}</text>
      {expanded ? (
        <box border={["left"]} borderColor={t.border} paddingLeft={1}>
          <text fg={t.muted} attributes={DIM_ITALIC}>
            {item.reasoning}
          </text>
        </box>
      ) : null}
    </box>
  )
}

/** El cursor de streaming: un componente aparte para que su parpadeo no redibuje el Markdown. */
function StreamCursor() {
  const { theme: t } = useUi()
  const on = useFrame(true, 2) % 2 === 0
  return <text fg={t.accent}>{on ? "▍" : " "}</text>
}

function CallPending() {
  const { theme: t } = useUi()
  const spin = useSpinner(true)
  return <text fg={t.muted}>{`${spin} preparing a tool call…`}</text>
}

export const AssistantMessage = memo(function AssistantMessage({ item, expanded }: { item: Of<"assistant">; expanded: boolean }) {
  const { theme: t, syntax } = useUi()
  const live = item.streaming && !item.thinkingOpen
  return (
    <box flexDirection="column" marginTop={1}>
      {item.think ? <Thinking item={item} expanded={expanded} /> : null}
      {item.content ? <markdown content={item.content} syntaxStyle={syntax} fg={t.fg} streaming={item.streaming} conceal /> : null}
      {live && !item.callOpen ? <StreamCursor /> : null}
      {item.streaming && item.callOpen ? <CallPending /> : null}
      {item.interrupted ? <text fg={t.warn}>⏸ interrupted</text> : null}
      {item.endReason === "limit" ? <text fg={t.warn}>⋯ token limit reached; the reply is cut</text> : null}
      {item.endReason === "ctx" ? <text fg={t.warn}>⋯ context full; the reply is cut</text> : null}
      {!item.streaming && item.tokens > 0 && expanded ? (
        <text fg={t.muted} attributes={TextAttributes.DIM}>{`${fmtK(item.tokens)} tokens · ${fmtMs(item.ms)}${item.ms > 0 ? ` · ${((1000 * item.tokens) / item.ms).toFixed(1)} tok/s` : ""}`}</text>
      ) : null}
    </box>
  )
})

export const Notice = memo(function Notice({ item }: { item: Of<"notice"> }) {
  const { theme: t } = useUi()
  const color = item.level === "error" ? t.err : item.level === "warn" ? t.warn : t.muted
  const icon = item.level === "error" ? "✗" : item.level === "warn" ? "!" : "·"
  return (
    <box marginTop={1} border={["left"]} borderColor={color} paddingLeft={1}>
      <text fg={item.level === "info" ? t.fg : color}>{`${icon} ${item.text}`}</text>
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
