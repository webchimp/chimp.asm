// La transcripción con scroll (pegada abajo mientras llega texto; PgUp/PgDn la mueven).
import type { ScrollBoxRenderable } from "@opentui/core"
import type { Ref } from "react"
import { useUi } from "../context"
import type { UiState } from "../state"
import { AssistantMessage, Compacted, Notice, UserMessage } from "./Messages"
import { ToolCard } from "./ToolCard"

function Welcome() {
  const { theme: t } = useUi()
  return (
    <box flexDirection="column" marginTop={1} border borderStyle="rounded" borderColor={t.border} paddingLeft={1} paddingRight={1} flexShrink={0}>
      <text fg={t.fg}>
        <span fg={t.accent}>
          <strong>◆ chimp</strong>
        </span>
        {" — a coding agent running fully on your CPU"}
      </text>
      <text fg={t.muted}>Ask about this folder, request changes or run commands.</text>
      <text>
        <span fg={t.hl}>/</span>
        <span fg={t.muted}>{" commands · "}</span>
        <span fg={t.hl}>@</span>
        <span fg={t.muted}>{" attach a file · "}</span>
        <span fg={t.hl}>esc</span>
        <span fg={t.muted}>{" interrupt · "}</span>
        <span fg={t.hl}>ctrl+o</span>
        <span fg={t.muted}>{" expand"}</span>
      </text>
    </box>
  )
}

export function Transcript({ s, scrollRef }: { s: UiState; scrollRef: Ref<ScrollBoxRenderable> }) {
  const { theme: t } = useUi()
  return (
    <scrollbox
      ref={scrollRef}
      flexGrow={1}
      flexShrink={1}
      stickyScroll
      stickyStart="bottom"
      paddingLeft={1}
      paddingRight={1}
      backgroundColor={t.bg}
      scrollbarOptions={{ trackOptions: { foregroundColor: t.border, backgroundColor: t.bg } }}
    >
      {s.items.length === 0 ? <Welcome /> : null}
      {s.items.map((it) => {
        switch (it.kind) {
          case "user":
            return <UserMessage key={it.id} item={it} />
          case "assistant":
            return <AssistantMessage key={it.id} item={it} expanded={s.expanded} />
          case "tool":
            return <ToolCard key={it.id} item={it} expanded={s.expanded} />
          case "notice":
            return <Notice key={it.id} item={it} />
          case "compacted":
            return <Compacted key={it.id} item={it} expanded={s.expanded} />
        }
      })}
      <box height={1} />
    </scrollbox>
  )
}
