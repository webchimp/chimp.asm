// Entrada multilínea con historial, paleta de comandos "/" y autocompletado de rutas "@".
// Los manejadores de useKeyboard corren antes que la textarea enfocada y preventDefault() le quita la tecla:
// así ↑/↓/Tab/Enter/Esc sirven a la lista y al historial sin llegar al editor.
import type { TextareaRenderable } from "@opentui/core"
import { useKeyboard, useTerminalDimensions } from "@opentui/react"
import { memo, useEffect, useRef, useState } from "react"
import { matchCommands, parseCommand } from "../../app/commands"
import { mentionQuery, replaceMention } from "../../app/mentions"
import { useUi } from "../context"

export interface FileMatches {
  /** Las mejores rutas para la consulta (FileIndex.rank). */
  paths: string[]
  /** El índice está truncado (demasiados archivos): la lista puede no tener lo que se busca. */
  partial: boolean
}

export interface InputActions {
  submit(text: string): void
  searchFiles(query: string): Promise<FileMatches>
}

export interface Suggestion {
  label: string
  detail: string
  value: string
}

/** Sugerencias para el texto: comandos si es "/algo" sin espacios; rutas (`ranked`, ya ordenadas para la consulta "@") si
 * termina en una mención; nada en otro caso. */
export function suggestionsFor(text: string, ranked: string[]): { kind: "command" | "mention" | null; items: Suggestion[] } {
  const cmd = /^\/(\S*)$/.exec(text)
  if (cmd) return { kind: "command", items: matchCommands(cmd[1]!).map((c) => ({ label: "/" + c.name + (c.args ? " " + c.args : ""), detail: c.help, value: "/" + c.name })) }
  if (mentionQuery(text) !== null) return { kind: "mention", items: ranked.map((p) => ({ label: "@" + p, detail: "", value: p })) }
  return { kind: null, items: [] }
}

const MAX_ROWS = 8
const MAX_LIST = 10

/** En memo: no se redibuja con cada token (sus props no cambian mientras el modelo escribe). */
export const InputBar = memo(function InputBar({ actions, busy, disabled }: { actions: InputActions; busy: boolean; disabled: boolean }) {
  const { theme: t } = useUi()
  const { width } = useTerminalDimensions()
  const ref = useRef<TextareaRenderable>(null)
  const [text, setText] = useState("")
  const [sel, setSel] = useState(0)
  const [dismissed, setDismissed] = useState(false)
  const [files, setFiles] = useState<(FileMatches & { query: string }) | null>(null)
  const history = useRef<string[]>([])
  const histIdx = useRef<number | null>(null)
  const query = mentionQuery(text)
  const sugg = dismissed ? { kind: null, items: [] as Suggestion[] } : suggestionsFor(text, query !== null ? (files?.paths ?? []) : [])
  const items = sugg.items.slice(0, MAX_LIST)
  const open = items.length > 0
  const cur = Math.min(sel, Math.max(0, items.length - 1))
  const cmd = text.startsWith("/") ? parseCommand(text) : null
  const unknown = cmd && !cmd.known && !open ? cmd.name : null

  // Rutas para la consulta "@" actual; una respuesta vieja (consulta anterior) se descarta.
  useEffect(() => {
    if (query === null) {
      setFiles(null)
      return
    }
    let live = true
    actions.searchFiles(query).then(
      (r) => {
        if (live) setFiles({ ...r, query })
      },
      () => {},
    )
    return () => {
      live = false
    }
  }, [query, actions])

  const setValue = (v: string) => {
    const ta = ref.current
    if (!ta) return
    ta.setText(v)
    ta.gotoBufferEnd()
    setText(v)
  }

  const complete = () => {
    const s = items[cur]
    if (!s) return
    setValue(sugg.kind === "command" ? s.value + " " : replaceMention(text, s.value))
    setSel(0)
  }

  useKeyboard((k) => {
    if (disabled) return
    const ta = ref.current
    if (!ta) return
    if (open) {
      if (k.name === "up") {
        setSel((cur + items.length - 1) % items.length)
        k.preventDefault()
      } else if (k.name === "down") {
        setSel((cur + 1) % items.length)
        k.preventDefault()
      } else if (k.name === "tab") {
        complete()
        k.preventDefault()
      } else if (k.name === "return" && !k.shift && !k.meta && !k.ctrl && sugg.kind === "mention") {
        complete()
        k.preventDefault()
      } else if (k.name === "escape") {
        // solo cierra la lista: App ve defaultPrevented y no interrumpe al agente
        setDismissed(true)
        k.preventDefault()
      }
      return
    }
    if (k.name === "up" && ta.logicalCursor.row === 0 && history.current.length) {
      const i = histIdx.current === null ? history.current.length - 1 : Math.max(0, histIdx.current - 1)
      histIdx.current = i
      setValue(history.current[i]!)
      k.preventDefault()
    } else if (k.name === "down" && histIdx.current !== null && ta.logicalCursor.row === ta.lineCount - 1) {
      const i = histIdx.current + 1
      histIdx.current = i >= history.current.length ? null : i
      setValue(histIdx.current === null ? "" : history.current[i]!)
      k.preventDefault()
    }
  })

  const onSubmit = () => {
    const ta = ref.current
    if (!ta || disabled) return
    let value = ta.plainText
    // "/th" + Enter corre el comando elegido en la paleta
    if (open && sugg.kind === "command" && !items.some((x) => x.value === value.trim())) value = items[cur]!.value
    if (!value.trim()) return
    actions.submit(value)
    if (history.current.at(-1) !== value) history.current.push(value)
    histIdx.current = null
    setValue("")
    setSel(0)
    setDismissed(false)
  }

  // filas del editor: líneas lógicas más las que se parten por el ancho (aproximado), de 1 a 8
  const cols = Math.max(10, width - 8)
  const rows = Math.min(MAX_ROWS, Math.max(1, text.split("\n").reduce((n, l) => n + Math.max(1, Math.ceil(l.length / cols)), 0)))
  const labelWidth = Math.max(0, ...items.map((s) => s.label.length))
  const accent = busy ? t.hl : t.accent
  return (
    <box flexDirection="column" flexShrink={0}>
      {open ? (
        <box flexDirection="column" border borderStyle="rounded" borderColor={t.border} backgroundColor={t.panel} paddingLeft={1} paddingRight={1} flexShrink={0}>
          {items.map((s, i) => (
            <box key={s.value} flexDirection="row" gap={2} backgroundColor={i === cur ? t.selBg : t.panel}>
              <text fg={i === cur ? t.accent : t.fg} wrapMode="none" flexShrink={0}>
                {(i === cur ? "❯ " : "  ") + s.label.padEnd(labelWidth)}
              </text>
              {s.detail ? (
                <text fg={t.muted} wrapMode="none" truncate flexShrink={1}>
                  {s.detail}
                </text>
              ) : null}
            </box>
          ))}
          <text fg={t.muted} wrapMode="none" truncate>
            {sugg.kind === "command"
              ? "↑↓ choose · tab complete · enter run · esc close"
              : `↑↓ choose · tab/enter insert · esc close${files?.partial ? " · (partial list)" : ""}`}
          </text>
        </box>
      ) : null}
      {unknown !== null ? (
        <text fg={t.warn} wrapMode="none" truncate paddingLeft={2}>
          {`unknown command /${unknown} · start with a space to send it as a message`}
        </text>
      ) : null}
      <box border borderStyle="rounded" borderColor={disabled ? t.border : accent} paddingLeft={1} paddingRight={1} height={rows + 2} flexDirection="row">
        <text fg={accent} flexShrink={0}>
          {"› "}
        </text>
        <textarea
          ref={ref}
          flexGrow={1}
          focused={!disabled}
          placeholder={busy ? "Type to queue a message · Esc interrupts" : "Ask chimp anything · / for commands · @ to attach a file"}
          placeholderColor={t.muted}
          textColor={t.fg}
          backgroundColor={t.bg}
          focusedBackgroundColor={t.bg}
          focusedTextColor={t.fg}
          cursorColor={t.accent}
          wrapMode="word"
          keyBindings={[
            { name: "return", action: "submit" },
            { name: "return", shift: true, action: "newline" },
            { name: "return", meta: true, action: "newline" },
            { name: "j", ctrl: true, action: "newline" },
          ]}
          onContentChange={() => {
            setText(ref.current?.plainText ?? "")
            setDismissed(false)
            setSel(0)
          }}
          onSubmit={onSubmit}
        />
      </box>
    </box>
  )
})
