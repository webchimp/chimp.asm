// La transcripción con scroll (pegada abajo mientras llega texto; PgUp/PgDn la mueven).
// Solo dibuja los últimos `limit` items (un /resume de una sesión enorme sigue siendo rápido); arriba, una fila
// "N earlier messages (PgUp)" y App agranda la ventana con PgUp cuando ya se está hasta arriba.
import type { ScrollBoxRenderable } from "@opentui/core"
import { useEffect, type RefObject } from "react"
import { useUi } from "../context"
import type { Item, UiState } from "../state"
import { AssistantMessage, assistantVisible, Compacted, Notice, UserMessage } from "./Messages"
import { isOneLine, ToolCard } from "./ToolCard"

/** Items que se dibujan de entrada; cada PgUp desde arriba agrega otros tantos. */
export const WINDOW_ITEMS = 300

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

/** ¿El scroll está al final? (con un margen de media fila por redondeos) */
export function atBottom(sb: ScrollBoxRenderable): boolean {
  return sb.scrollTop + sb.viewport.height >= sb.scrollHeight - 0.5
}

export function Transcript({ s, scrollRef, limit = WINDOW_ITEMS }: { s: UiState; scrollRef: RefObject<ScrollBoxRenderable | null>; limit?: number }) {
  const { theme: t } = useUi()
  const start = Math.max(0, s.items.length - limit)
  const shown = start > 0 ? s.items.slice(start) : s.items

  // el "pulgar" de la barra solo se ve cuando no se está al final (al final, mientras llega texto, sería ruido)
  useEffect(() => {
    const sb = scrollRef.current
    if (!sb) return
    const paint = () => {
      sb.verticalScrollBar.trackOptions = { foregroundColor: atBottom(sb) ? t.bg : t.border, backgroundColor: t.bg }
    }
    paint()
    sb.verticalScrollBar.onChange = paint
    return () => {
      sb.verticalScrollBar.onChange = undefined
    }
  }, [scrollRef, t])

  let prev: Item | undefined = start > 0 ? s.items[start - 1] : undefined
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
      scrollbarOptions={{ trackOptions: { foregroundColor: t.bg, backgroundColor: t.bg } }}
    >
      {s.items.length === 0 ? <Welcome /> : null}
      {start > 0 ? (
        <text fg={t.faint} marginTop={1} wrapMode="none" truncate>
          {`↑ ${start} earlier message${start === 1 ? "" : "s"} (PgUp)`}
        </text>
      ) : null}
      {shown.map((it) => {
        const before = prev
        // una respuesta que solo trae la llamada no se dibuja: no separa dos líneas de herramienta
        if (it.kind !== "assistant" || assistantVisible(it)) prev = it
        switch (it.kind) {
          case "user":
            return <UserMessage key={it.id} item={it} />
          case "assistant":
            return <AssistantMessage key={it.id} item={it} expanded={s.expanded} />
          case "tool": {
            // lecturas seguidas en líneas seguidas (sin fila en blanco entre ellas)
            const tight = before?.kind === "tool" && isOneLine(before, s.expanded) && isOneLine(it, s.expanded)
            return <ToolCard key={it.id} item={it} expanded={s.expanded} tight={tight} />
          }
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
