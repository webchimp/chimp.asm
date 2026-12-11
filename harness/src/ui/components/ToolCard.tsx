// Tarjeta de herramienta: ícono, argumentos, estado animado, duración y resultado plegable
// (las ediciones se ven como diff con colores). Compacta por omisión; Ctrl+O la expande.
// Las lecturas (read_file, list_dir, glob, grep) que van bien son UNA línea sin caja: "✓ ⌕ grep  patrón · 12 lines · 41ms".
// Las imágenes que agregó la herramienta (Task 47) van como una línea "▣ desktop.jpg 1440×900 · 184 KB" cada una: el
// nombre enlaza al archivo con OSC 8 si la terminal lo admite (OpenTUI lo detecta); si no, la ruta va después en gris.
// La tarjeta de una llamada task (spec SP6 §4.5) muestra el avance del subagente ("⑂ explore · … · 3 steps · read_file
// a.ts") y, con Ctrl+O, la transcripción del hijo sangrada debajo (renderItems, la misma que dibuja la transcripción).
import { pathToFileURL } from "node:url"
import { memo, useEffect, useRef, useState, type ReactNode } from "react"
import { diffStats } from "../../tools/util"
import { fmtMs, useFrame, useSpinner, useUi } from "../context"
import type { Item, ToolStatus } from "../state"
import { cutLine } from "../text"
import { mix, type Theme } from "../theme"
import { AssistantMessage, assistantVisible, Compacted, Notice, UserMessage } from "./Messages"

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

/** La marca de la jaula de bash junto al estado (SP8 §5): discreta si corrió en la jaula; un aviso si corrió fuera de
 * ella estando activa (`sandbox: false`). Sin jaula, nada. */
export function sandboxTag(item: ToolItem): { text: string; warn: boolean } | null {
  if (item.sandbox === "jailed") return { text: " ⛉", warn: false }
  if (item.sandbox === "outside") return { text: " · ⚠ outside the sandbox", warn: true }
  return null
}

/** Una lectura que va (o fue) bien se dibuja en una línea; con Ctrl+O, como tarjeta. Con hooks, siempre tarjeta (sus
 * líneas van debajo del resumen). */
export function isOneLine(item: ToolItem, expanded: boolean): boolean {
  return !expanded && !item.hooks?.length && !item.images?.length && READ_TOOLS.has(item.name) && (item.status === "ok" || item.status === "pending" || item.status === "running")
}

type ImageLine = NonNullable<ToolItem["images"]>[number]

/** "640 B", "184 KB", "2.4 MB". */
export function fmtBytes(n: number): string {
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${Math.round(n / 1024)} KB`
  return `${(n / 1048576).toFixed(1)} MB`
}

/** Bytes de URL que acepta OpenTUI en un enlace (MAX_LINK_URL_BYTES de @opentui/core). */
const MAX_LINK_BYTES = 512
/** Sin caracteres de control (una etiqueta o ruta de una sesión editada a mano no mete secuencias a la terminal). */
const plain = (s: unknown) => String(s).replace(/[\u0000-\u001f\u007f-\u009f]/g, "")

/** La URL file:// de la imagen, o null si no cabe en un enlace. */
export function fileLink(path: string): string | null {
  try {
    const url = pathToFileURL(path).href
    return Buffer.byteLength(url) <= MAX_LINK_BYTES ? url : null
  } catch {
    return null
  }
}

/** Una línea por imagen: "▣ desktop.jpg 1440×900 · 184 KB"; con enlaces, el nombre abre el archivo; sin ellos, la ruta
 * en gris. Una imagen cuyo archivo ya no está dice "missing". */
function ImageRow({ img, cols, links }: { img: ImageLine; cols: number; links: boolean }) {
  const { theme: t } = useUi()
  const path = plain(img.ref.path)
  const url = links && !img.missing ? fileLink(path) : null
  const meta = ` ${img.ref.width}×${img.ref.height} · ${fmtBytes(img.ref.bytes)}${img.missing ? " · missing" : ""}`
  const label = cutLine(plain(img.label), Math.max(8, cols - 2 - meta.length))
  // sin espacio, OpenTUI recorta por en medio (el principio de la carpeta y el nombre del archivo quedan)
  return (
    <text wrapMode="none" truncate>
      <span fg={img.missing ? t.muted : t.accent}>{"▣ "}</span>
      {url ? (
        <a href={url} fg={t.fg}>
          <u>{label}</u>
        </a>
      ) : (
        <span fg={img.missing ? t.muted : t.fg}>{label}</span>
      )}
      <span fg={img.missing ? t.warn : t.muted}>{meta}</span>
      {url ? null : <span fg={t.muted}>{`  ${path}`}</span>}
    </text>
  )
}

type HookLine = NonNullable<ToolItem["hooks"]>[number]

/**
 * La salida sin lo que agregaron los hooks al final (hooks/guard.ts: "\n\n" + los textos unidos con "\n\n"): ese texto
 * se muestra plegado bajo la línea de cada hook, no dos veces.
 */
export function withoutHookText(out: string, hooks: readonly HookLine[] | undefined): string {
  const texts = (hooks ?? []).map((h) => h.text).filter((t): t is string => !!t)
  if (texts.length === 0) return out
  const tail = "\n\n" + texts.join("\n\n")
  if (out.endsWith(tail)) return out.slice(0, -tail.length)
  return out === tail.slice(2) ? "" : out
}

/** Una línea por hook bajo el resumen: "hook <nombre> ✓ 120ms" (✗ si falló; spinner mientras corre). Con texto para el
 * modelo, plegado: "· N lines (ctrl+o)"; expandido, el texto debajo. */
function HookRow({ hook, expanded, cols }: { hook: HookLine; expanded: boolean; cols: number }) {
  const { theme: t } = useUi()
  const running = hook.ok === undefined
  const spin = useSpinner(running)
  const mark = running ? spin : hook.ok ? "✓" : "✗"
  const color = running ? t.accent : hook.ok ? t.ok : t.err
  // la etiqueta "[hook <nombre>]" que ve el modelo ya está en la línea: debajo va solo el cuerpo
  const head = `[hook ${hook.name}]\n`
  const body = hook.text?.startsWith(head) ? hook.text.slice(head.length) : hook.text
  const lines = body ? body.split("\n").length : 0
  const tail = running ? "" : ` ${fmtMs(hook.ms ?? 0)}${lines && !expanded ? ` · ${lines} line${lines === 1 ? "" : "s"} (ctrl+o)` : ""}`
  const name = cutLine(hook.name, Math.max(8, cols - 7 - mark.length - tail.length))
  return (
    <box flexDirection="column">
      <text wrapMode="none" truncate>
        <span fg={t.muted}>{"hook "}</span>
        <span fg={t.fg}>{name}</span>
        <span fg={color}>{` ${mark}`}</span>
        <span fg={t.muted}>{tail}</span>
      </text>
      {expanded && body ? (
        <box paddingLeft={2}>
          <text fg={t.muted} wrapMode="word">
            {body}
          </text>
        </box>
      ) : null}
    </box>
  )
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
  const { theme: t, width } = useUi()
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

/**
 * La línea de resumen de una llamada task con subagente. Mientras corre: "⑂ explore · <descripción> · <proveedor ·
 * modelo> · 3 tool uses · <herramienta en curso>"; terminada (o con el hijo ya terminado aunque el tool-end del padre no llegue): el resumen de siempre con el modelo y las llamadas (el modelo
 * queda a la vista: es quien recibió los datos del hijo; la insignia de la cabecera es solo la del padre). En dos partes:
 * `head` (el resumen, lo que se recorta si no cabe) y `meta` (" · modelo · llamadas · herramienta", que se ve siempre).
 */
export function subLine(item: ToolItem, active: boolean): { head: string; meta: string } {
  const sub = item.sub
  if (!sub) return { head: item.summary, meta: "" }
  const uses = `${sub.toolUses} tool use${sub.toolUses === 1 ? "" : "s"}`
  const parts = [...(sub.model ? [sub.model] : []), uses, ...(!sub.done && active && sub.current ? [sub.current] : [])]
  return { head: active && !sub.done ? `⑂ ${item.summary}` : item.summary, meta: ` · ${parts.join(" · ")}` }
}

/** Columnas mínimas del resumen de una tarjeta de subagente (el resto de la fila es para el modelo y los pasos). */
const SUB_HEAD_MIN = 16

/**
 * Los items de una transcripción (la de la sesión o la de un subagente dentro de su tarjeta). `prev`: el item visible
 * anterior a `items` (para pegar lecturas seguidas en líneas seguidas).
 */
export function renderItems(items: Item[], expanded: boolean, prev?: Item): ReactNode[] {
  let last = prev
  return items.map((it) => {
    const before = last
    // una respuesta que solo trae la llamada no se dibuja: no separa dos líneas de herramienta
    if (it.kind !== "assistant" || assistantVisible(it)) last = it
    switch (it.kind) {
      case "user":
        return <UserMessage key={it.id} item={it} />
      case "assistant":
        return <AssistantMessage key={it.id} item={it} expanded={expanded} />
      case "tool": {
        // lecturas seguidas en líneas seguidas (sin fila en blanco entre ellas)
        const tight = before?.kind === "tool" && isOneLine(before, expanded) && isOneLine(it, expanded)
        return <ToolCard key={it.id} item={it} expanded={expanded} tight={tight} />
      }
      case "notice":
        return <Notice key={it.id} item={it} />
      case "compacted":
        return <Compacted key={it.id} item={it} expanded={expanded} />
    }
  })
}

function Card({ item, expanded, marginTop }: { item: ToolItem; expanded: boolean; marginTop: number }) {
  const { theme: t, syntax, width, links } = useUi()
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
  const out = withoutHookText(item.output.replace(/\n+$/, ""), item.hooks)
  const quiet = item.status === "denied" || item.status === "skipped"
  const showText = !diff && out !== "" && item.status !== "asking" && !active && (expanded || !quiet)
  const body = showText ? preview(out, expanded, cardCols(width)) : null
  const sub = item.sub ? subLine(item, active) : null
  const tag = sandboxTag(item)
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
        {sub ? (
          // subagente: el resumen se recorta; el modelo, los pasos y la herramienta en curso se ven siempre
          <box flexDirection="row" flexShrink={1}>
            <text fg={quiet ? t.muted : t.fg} wrapMode="none" truncate flexShrink={1}>
              {sub.head || " "}
            </text>
            <text fg={t.muted} wrapMode="none" flexShrink={0}>
              {cutLine(sub.meta, Math.max(8, cardCols(width) - st.mark.length - st.text.length - 3 - SUB_HEAD_MIN))}
            </text>
          </box>
        ) : (
          <text fg={quiet ? t.muted : t.fg} wrapMode="none" truncate flexShrink={1}>
            {item.summary || " "}
          </text>
        )}
        <text flexShrink={0} wrapMode="none">
          <span fg={color}>{`${st.mark} ${st.text}`}</span>
          {tag ? <span fg={tag.warn ? t.warn : t.muted}>{tag.text}</span> : null}
        </text>
      </box>
      {item.images?.length ? (
        <box flexDirection="column">
          {item.images.map((img, i) => (
            <ImageRow key={`${i}-${img.ref.sha256}`} img={img} cols={cardCols(width)} links={links === true} />
          ))}
        </box>
      ) : null}
      {item.hooks?.length ? (
        <box flexDirection="column">
          {item.hooks.map((h, i) => (
            <HookRow key={`${i}-${h.name}`} hook={h} expanded={expanded} cols={cardCols(width)} />
          ))}
        </box>
      ) : null}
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
      {expanded && item.sub?.items.length ? (
        // la transcripción del hijo, sangrada (sus ids son de su propia lista)
        <box flexDirection="column" paddingLeft={2} flexShrink={0}>
          {renderItems(item.sub.items, expanded)}
        </box>
      ) : null}
      {body ? (
        <box flexDirection="column">
          {/* plegado: una fila por línea (ya cortadas al ancho) y nunca más de 4 */}
          <box flexDirection="column" maxHeight={expanded ? undefined : COLLAPSED_LINES} overflow="hidden">
            <text fg={item.status === "error" ? t.errText : t.muted} wrapMode={expanded ? "word" : "none"}>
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
