// La transcripción con scroll (pegada abajo mientras llega texto; PgUp/PgDn la mueven).
// Solo dibuja una ventana de items (un /resume de una sesión enorme sigue siendo rápido; ver useTranscriptWindow);
// arriba, una fila "N earlier messages (PgUp)" y App agranda la ventana con PgUp cuando ya se está hasta arriba.
import type { ScrollBoxRenderable } from "@opentui/core"
import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react"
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
        {" — a coding agent: local on your CPU or free cloud models"}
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

/** La ventana de items que se dibuja: desde `start`; `loadEarlier()` (PgUp con el scroll arriba) la agranda. */
export interface TranscriptWindow {
  start: number
  /** Agrega `windowItems` items de arriba si el scroll está arriba y quedan; la vista sigue en el mismo item. */
  loadEarlier(): boolean
}

/**
 * La ventana de la transcripción. Pegada al final, sigue a los últimos `limit` items; mientras se lee más arriba,
 * `start` se queda quieto (los items nuevos se agregan abajo sin mover lo que se está leyendo). Al cargar items de
 * arriba la vista se ancla: después del layout, el scroll baja lo que creció el contenido. Un /clear o un /resume
 * (la lista se vacía o se reemplaza) vuelve a la ventana inicial.
 */
export function useTranscriptWindow(items: Item[], scrollRef: RefObject<ScrollBoxRenderable | null>, windowItems = WINDOW_ITEMS): TranscriptWindow {
  const w = useRef({ start: -1, limit: windowItems, len: 0, first: undefined as string | undefined, last: undefined as string | undefined })
  const anchor = useRef<{ height: number; top: number } | null>(null)
  const [, bump] = useState(0)
  const st = w.current
  const len = items.length
  // reemplazada si se achicó o si cambió el primero o el que era el último (agregar o actualizar no los cambia)
  const replaced = len < st.len || (st.len > 0 && (items[0]?.id !== st.first || items[st.len - 1]?.id !== st.last))
  if (replaced) st.limit = windowItems
  const sb = scrollRef.current
  const following = !sb || atBottom(sb)
  if (st.start < 0 || replaced || following) st.start = Math.max(0, len - st.limit)
  else st.start = Math.min(st.start, len)
  st.len = len
  st.first = items[0]?.id
  st.last = items[len - 1]?.id

  // después del commit que agregó items arriba: en el siguiente layout, el scroll baja lo que creció el contenido
  useLayoutEffect(() => {
    const a = anchor.current
    const box = scrollRef.current
    if (!a || !box) return
    anchor.current = null
    box.afterLayout(() => {
      box.scrollTop = a.top + Math.max(0, box.scrollHeight - a.height)
    })
  })

  return {
    start: st.start,
    loadEarlier: () => {
      const box = scrollRef.current
      if (!box || box.scrollTop > 0 || st.start <= 0) return false
      anchor.current = { height: box.scrollHeight, top: box.scrollTop }
      st.start = Math.max(0, st.start - windowItems)
      st.limit = Math.max(st.limit, st.len - st.start)
      bump((x) => x + 1)
      return true
    },
  }
}

export function Transcript({ s, scrollRef, start }: { s: UiState; scrollRef: RefObject<ScrollBoxRenderable | null>; start: number }) {
  const { theme: t } = useUi()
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
