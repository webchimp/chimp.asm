// Entrada multilínea con historial, paleta de comandos "/" y autocompletado de rutas "@".
// Los manejadores de useKeyboard corren antes que la textarea enfocada y preventDefault() le quita la tecla:
// así ↑/↓/Tab/Enter/Esc sirven a la lista y al historial sin llegar al editor. Sin lista abierta, Tab alterna build / plan
// y Shift+Tab recorre los modos de permiso.
import { stripAnsiSequences, type TextareaRenderable } from "@opentui/core"
import { useKeyboard } from "@opentui/react"
import { memo, useEffect, useLayoutEffect, useRef, useState } from "react"
import type { PaletteItem } from "../../app/command-registry"
import { matchCommands, parseCommand } from "../../app/commands"
import type { PermissionMode } from "../../control/permission-modes"
import type { ImageRef } from "../../core/conversation"
import { mentionQuery, replaceMention } from "../../app/mentions"
import { useUi } from "../context"
import type { InputHistory } from "../history-store"
import { cellWidth, visualRows } from "../text"

export interface FileMatches {
  /** Las mejores rutas para la consulta (FileIndex.rank). */
  paths: string[]
  /** El índice está truncado (demasiados archivos): la lista puede no tener lo que se busca. */
  partial: boolean
}

/** Una imagen pegada: el número de su etiqueta [Image #n] en la entrada y la imagen guardada (attachImage). */
export interface PastedImage {
  n: number
  ref: ImageRef
}

export interface InputActions {
  /** `images`: las imágenes pegadas (attachImage) que van con el mensaje, en el orden en que aparecen sus etiquetas
   * [Image #n] en el texto (la parte de cada una lleva alt "Image #n"). */
  submit(text: string, images?: PastedImage[]): void
  /** Guarda una imagen pegada (una ruta) o del portapapeles (sus bytes) (spec SP6 §3.1); sin ella, no se pegan imágenes. */
  attachImage?(src: { path: string } | { bytes: Uint8Array }): Promise<{ ref: ImageRef } | { error: string }>
  /** Una línea de aviso ("warn") en la transcripción. */
  notice?(text: string): void
  searchFiles(query: string): Promise<FileMatches>
  /** Historial que sobrevive entre sesiones (HistoryFile); sin él, solo el de esta sesión. */
  history?: InputHistory
  /** Tab sin una lista abierta: alterna build / plan (spec §14.2). Sin ella, Tab no hace nada fuera de una lista. */
  toggleMode?(): void
  /** Shift+Tab sin una lista abierta: el modo de permiso ask → edits → auto. Sin ella, Shift+Tab no hace nada fuera de una lista. */
  cyclePermissions?(): void
  /** La paleta "/" (Task 38: los de chimp, las skills con su argument-hint y los comandos propios); sin ella, los de chimp. */
  palette?(prefix: string): PaletteItem[]
  /** ¿Es un comando, una skill o un comando propio? (el aviso "unknown command"); sin ella, solo los de chimp. */
  knownCommand?(name: string): boolean
}

export interface Suggestion {
  label: string
  detail: string
  value: string
  /** Comandos: el nombre y la pista de argumentos por separado (se pintan distinto) y la etiqueta ("skill", "command"). */
  name?: string
  args?: string
  tag?: string
}

/** Sugerencias para el texto: comandos si es "/algo" sin espacios (de `palette` si se da); rutas (`ranked`, ya ordenadas
 * para la consulta "@") si termina en una mención; nada en otro caso. */
export function suggestionsFor(text: string, ranked: string[], palette?: (prefix: string) => PaletteItem[]): { kind: "command" | "mention" | null; items: Suggestion[] } {
  const cmd = /^\/(\S*)$/.exec(text)
  if (cmd) {
    const list: PaletteItem[] = palette ? palette(cmd[1]!) : matchCommands(cmd[1]!)
    return {
      kind: "command",
      items: list.map((c) => ({
        label: "/" + c.name + (c.args ? " " + c.args : ""),
        detail: c.help,
        value: "/" + c.name,
        ...(palette ? { name: "/" + c.name, ...(c.args ? { args: c.args } : {}), ...(c.tag ? { tag: c.tag } : {}) } : {}),
      })),
    }
  }
  if (mentionQuery(text) !== null) return { kind: "mention", items: ranked.map((p) => ({ label: "@" + p, detail: "", value: p })) }
  return { kind: null, items: [] }
}

/** Los caracteres de control que OpenTUI quita al pegar (pastedControlCharacters en @opentui/core). */
const PASTED_CONTROL = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g
const MAX_ROWS = 8
const MAX_LIST = 10
/** Celdas máximas de la columna de comandos de la paleta "/". */
const LABEL_MAX = 32

/** `label` a `w` celdas: rellena con espacios o, si no cabe, la corta con "…". */
function fitLabel(label: string, w: number): string {
  const lw = cellWidth(label)
  if (lw <= w) return label + " ".repeat(w - lw)
  let out = ""
  let used = 0
  for (const ch of label) {
    const cw = cellWidth(ch)
    if (used + cw > w - 1) break
    out += ch
    used += cw
  }
  return out + "…" + " ".repeat(Math.max(0, w - 1 - used))
}

/** La etiqueta de una fila de la paleta: las skills con "✦" (el ícono de la herramienta skill), los comandos propios con "⌘". */
function tagParts(tag: string): { kind: "skill" | "command"; icon: string; label: string; text: string } {
  const kind = tag.startsWith("skill") ? "skill" : "command"
  const icon = kind === "skill" ? "✦" : "⌘"
  return { kind, icon, label: tag, text: `${icon} ${tag}` }
}

/** Fila visual (de toda la entrada, no solo de lo visible) donde está el cursor, y cuántas hay. */
function cursorRows(ta: TextareaRenderable): { row: number; rows: number } {
  return { row: ta.scrollY + ta.visualCursor.visualRow, rows: Math.max(1, ta.virtualLineCount) }
}

/** En memo: no se redibuja con cada token (sus props no cambian mientras el modelo escribe). */
export const InputBar = memo(function InputBar({
  actions,
  busy,
  disabled,
  restore = null,
  plan = false,
  permissions = "ask",
}: {
  actions: InputActions
  busy: boolean
  disabled: boolean
  /** Texto devuelto por el agente (pregunta sin contestar): vuelve a la entrada, antes de lo que se esté escribiendo. */
  restore?: { seq: number; text: string } | null
  /** Modo plan: el borde de la entrada va en ámbar (`warn`), como la insignia de la cabecera. */
  plan?: boolean
  /** Modo de permiso: con auto el borde va en rojo (`err`) y con edits en el acento, como su insignia (plan manda). */
  permissions?: PermissionMode
}) {
  const { theme: t, input: shared, width } = useUi()
  const ref = useRef<TextareaRenderable>(null)
  const [text, setText] = useState("")
  /** Filas visuales según el propio editor (partición por palabras); se suma a la estimación por celdas. */
  const [editorRows, setEditorRows] = useState(1)
  const [sel, setSel] = useState(0)
  const [dismissed, setDismissed] = useState(false)
  const [files, setFiles] = useState<(FileMatches & { query: string }) | null>(null)
  const history = useRef<string[] | null>(null)
  if (history.current === null) history.current = actions.history?.entries() ?? []
  const histIdx = useRef<number | null>(null)
  /** Lo que se estaba escribiendo al entrar al historial; vuelve al bajar más allá de la entrada más nueva. */
  const draft = useRef("")
  const query = mentionQuery(text)
  const palette = actions.palette ? (p: string) => actions.palette!(p) : undefined
  const sugg = dismissed ? { kind: null, items: [] as Suggestion[] } : suggestionsFor(text, query !== null ? (files?.paths ?? []) : [], palette)
  const all = sugg.items
  const cur0 = Math.min(sel, Math.max(0, all.length - 1))
  // una ventana de MAX_LIST que sigue al elegido (con muchas skills, ↓ baja más allá de las primeras diez)
  const start = Math.max(0, cur0 - MAX_LIST + 1)
  const items = all.slice(start, start + MAX_LIST)
  const open = items.length > 0 && !disabled
  const cur = cur0 - start
  const cmd = text.startsWith("/") ? parseCommand(text) : null
  const known = cmd ? (actions.knownCommand ? actions.knownCommand(cmd.name) : cmd.known) : true
  const unknown = cmd && !known && !open ? cmd.name : null

  // App lee esto antes de decidir si un Esc interrumpe (su manejador puede correr antes que el nuestro)
  useLayoutEffect(() => {
    shared.listOpen = open
  }, [open, shared])
  useEffect(
    () => () => {
      shared.listOpen = false
    },
    [shared],
  )

  // el clic derecho sin selección (App) pega aquí el texto del portapapeles, en el cursor
  useEffect(() => {
    shared.paste = (text: string) => {
      const ta = ref.current
      if (!ta || disabled) return
      // igual que el pegado normal de la textarea de OpenTUI (handlePaste): sin secuencias ANSI ni caracteres de control
      // (salvo tab, salto de línea y retorno); su regex no se exporta, esta es la misma
      ta.insertText(stripAnsiSequences(text).replace(PASTED_CONTROL, ""))
    }
    return () => {
      shared.paste = undefined
    }
  }, [shared, disabled])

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

  // Una pregunta devuelta (Esc antes de la respuesta, mensaje demasiado largo…) se aplica una sola vez por `seq`.
  const restored = useRef(0)
  useEffect(() => {
    if (!restore || restore.seq === restored.current) return
    const ta = ref.current
    if (!ta) return
    restored.current = restore.seq
    const cur = ta.plainText
    setValue(cur.trim() ? `${restore.text}\n${cur}` : restore.text)
    histIdx.current = null
  }, [restore])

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
        setSel((cur0 + all.length - 1) % all.length)
        k.preventDefault()
      } else if (k.name === "down") {
        setSel((cur0 + 1) % all.length)
        k.preventDefault()
      } else if (k.name === "tab") {
        complete()
        k.preventDefault()
      } else if (k.name === "return" && !k.shift && !k.meta && !k.ctrl && sugg.kind === "mention") {
        complete()
        k.preventDefault()
      } else if (k.name === "escape") {
        // solo cierra la lista: App ve listOpen / defaultPrevented y no interrumpe al agente
        setDismissed(true)
        k.preventDefault()
      }
      return
    }
    // Tab sin lista abierta: build ↔ plan; Shift+Tab: el modo de permiso (la tecla no llega al editor)
    if (k.name === "tab" && !k.ctrl && !k.meta) {
      if (k.shift) actions.cyclePermissions?.()
      else actions.toggleMode?.()
      k.preventDefault()
      return
    }
    if (k.ctrl || k.meta || k.shift || (k.name !== "up" && k.name !== "down")) return
    // ↑/↓ mueven el cursor dentro de un texto de varias filas (partidas o con saltos); el historial solo cambia
    // desde la primera / última fila VISUAL
    const { row, rows } = cursorRows(ta)
    const hist = history.current!
    if (k.name === "up" && row === 0 && hist.length) {
      if (histIdx.current === null) draft.current = ta.plainText
      const i = histIdx.current === null ? hist.length - 1 : Math.max(0, histIdx.current - 1)
      histIdx.current = i
      setValue(hist[i]!)
      k.preventDefault()
    } else if (k.name === "down" && histIdx.current !== null && row >= rows - 1) {
      const i = histIdx.current + 1
      histIdx.current = i >= hist.length ? null : i
      setValue(histIdx.current === null ? draft.current : hist[i]!)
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
    const hist = history.current!
    if (hist.at(-1) !== value) hist.push(value)
    actions.history?.add(value)
    histIdx.current = null
    draft.current = ""
    setValue("")
    setSel(0)
    setDismissed(false)
  }

  // filas del editor: por celdas de la terminal (CJK = 2), no por .length; de 1 a 8
  const cols = Math.max(10, width - 8)
  const rows = Math.min(MAX_ROWS, Math.max(1, visualRows(text, cols), text ? editorRows : 1))
  // la columna de comandos no pasa de LABEL_MAX celdas: uno con argumentos largos (/privacy) se corta con "…" (las rutas
  // de "@" no se cortan)
  const labelWidth = Math.min(sugg.kind === "command" ? LABEL_MAX : Infinity, Math.max(0, ...items.map((s) => cellWidth(s.label))))
  // la columna de etiquetas ("✦ skill", "⌘ command") solo si alguna fila la lleva: la paleta de siempre no cambia
  const tagWidth = Math.max(0, ...items.map((s) => (s.tag ? cellWidth(tagParts(s.tag).text) : 0)))
  // plan manda (en plan nada se escribe); luego el modo de permiso: auto y bypass en rojo, edits en el acento aunque esté ocupado
  const accent = plan ? t.warn : permissions === "auto" || permissions === "bypass" ? t.err : permissions === "edits" ? t.accent : busy ? t.hl : t.accent
  const more = all.length > items.length ? ` · ${cur0 + 1}/${all.length}` : ""
  return (
    <box flexDirection="column" flexShrink={0}>
      {open ? (
        <box flexDirection="column" border borderStyle="rounded" borderColor={t.border} backgroundColor={t.panel} paddingLeft={1} paddingRight={1} flexShrink={0}>
          {items.map((s, i) => {
            const on = i === cur
            const bg = on ? t.selBg : t.panel
            // el nombre en su color y la pista de argumentos tenue, en la misma columna (cortada con "…" si no cabe; los
            // nombres son ASCII: caracteres = celdas)
            const label = fitLabel(s.label, labelWidth)
            const cut = s.name !== undefined ? Math.min(s.name.length, label.length) : label.length
            const tag = s.tag ? tagParts(s.tag) : null
            return (
              <box key={s.value} flexDirection="row" gap={2} backgroundColor={bg}>
                <text fg={on ? t.accent : t.fg} wrapMode="none" flexShrink={0}>
                  <span fg={on ? t.accent : t.fg} bg={bg}>
                    {(on ? "❯ " : "  ") + label.slice(0, cut)}
                  </span>
                  <span fg={on ? t.muted : t.faint} bg={bg}>
                    {label.slice(cut)}
                  </span>
                </text>
                {tagWidth > 0 ? (
                  <text fg={t.muted} wrapMode="none" flexShrink={0}>
                    <span fg={tag ? (tag.kind === "skill" ? t.hl : t.ok) : t.faint} bg={bg}>
                      {tag ? tag.icon + " " : ""}
                    </span>
                    <span fg={on ? t.fg : t.muted} bg={bg}>
                      {(tag ? tag.label : "").padEnd(Math.max(0, tagWidth - (tag ? cellWidth(tag.icon + " ") : 0)))}
                    </span>
                  </text>
                ) : null}
                {s.detail ? (
                  <text fg={on ? t.fg : t.muted} wrapMode="none" truncate flexShrink={1}>
                    {s.detail}
                  </text>
                ) : null}
              </box>
            )
          })}
          <text fg={t.faint} wrapMode="none" truncate>
            {sugg.kind === "command"
              ? `↑↓ choose · tab complete · enter run · esc close${more}`
              : `↑↓ choose · tab/enter insert · esc close${files?.partial ? " · (partial list)" : ""}${more}`}
          </text>
        </box>
      ) : null}
      {unknown !== null ? (
        <text fg={t.warn} wrapMode="none" truncate paddingLeft={2}>
          {`unknown command /${unknown} · start with a space to send it as a message`}
        </text>
      ) : null}
      <box border borderStyle="rounded" borderColor={disabled ? t.border : accent} paddingLeft={1} paddingRight={1} height={rows + 2} flexDirection="row">
        <text fg={t.ok} flexShrink={0}>
          {"› "}
        </text>
        <textarea
          ref={ref}
          flexGrow={1}
          focused={!disabled}
          placeholder={busy ? "Type to queue a message · Esc interrupts" : "Ask chimp anything · / for commands · @ to attach a file"}
          placeholderColor={t.faint}
          textColor={t.fg}
          backgroundColor={t.bg}
          focusedBackgroundColor={t.bg}
          focusedTextColor={t.fg}
          cursorColor={t.fg}
          wrapMode="word"
          keyBindings={[
            { name: "return", action: "submit" },
            { name: "return", shift: true, action: "newline" },
            { name: "return", meta: true, action: "newline" },
            { name: "j", ctrl: true, action: "newline" },
          ]}
          onContentChange={() => {
            const ta = ref.current
            setText(ta?.plainText ?? "")
            setEditorRows(ta ? Math.max(1, ta.virtualLineCount) : 1)
            setDismissed(false)
            setSel(0)
          }}
          onSubmit={onSubmit}
        />
      </box>
    </box>
  )
})
