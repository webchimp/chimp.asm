// Diálogo modal de permisos (anclado abajo, en lugar de la entrada): vista previa (diff o comando) y tres
// opciones. Si la pregunta se cancela (Esc del agente), el controlador pone la petición en null y App lo quita.
// Las teclas de respuesta no cuentan los primeros ARM_MS: lo que se venía escribiendo cuando apareció (una "y" o
// un Enter de la entrada) no contesta por accidente. Mientras tanto las opciones se ven tenues.
import type { ScrollBoxRenderable } from "@opentui/core"
import { useKeyboard, useTerminalDimensions } from "@opentui/react"
import { useEffect, useImperativeHandle, useRef, useState, type Ref } from "react"
import type { PermissionRequest } from "../../agent/events"
import type { PermissionAnswer } from "../../permissions"
import { diffStats } from "../../tools/util"
import type { Preview } from "../../tools/types"
import { useUi } from "../context"
import { diffRows } from "./ToolCard"

export const CHOICES: { key: string; answer: PermissionAnswer; label: (rule: string) => string }[] = [
  { key: "y", answer: "once", label: () => "Allow once" },
  {
    key: "a",
    answer: "session",
    label: (rule) =>
      rule.startsWith("bash:")
        ? `Always allow "${rule.slice(5)}" this session`
        : rule.startsWith("bash=")
          ? "Always allow this exact command this session"
          : `Always allow ${rule} this session`,
  },
  { key: "n", answer: "deny", label: () => "Deny (esc)" },
]

/** Milisegundos desde que aparece el diálogo durante los que y/a/n/Enter no contestan. */
export const ARM_MS = 400

/** Filas que ocupa la vista previa (el diálogo crece hasta 16, o lo que quepa en la terminal, y luego hace scroll). */
export function previewRows(p: Preview): number {
  if (p.kind === "diff") return 1 + diffRows(p.diff) + (p.note ? 1 : 0)
  if (p.kind === "command") return 1 + p.command.split("\n").length
  if (p.kind === "error") return 2
  return 1
}

/** Filas fijas alrededor de la vista previa: encabezado, pie, fila de estado, entrada oculta, bordes, aviso de
 * scroll, opciones y separadores. */
const CHROME_ROWS = 14

/** Lo que App le pide al diálogo: PgUp/PgDn mueven la vista previa (App reparte esas teclas mientras hay permiso). */
export interface PermissionDialogApi {
  page(dir: 1 | -1): void
}

export function PermissionDialog({
  req,
  onAnswer,
  apiRef,
  armMs = ARM_MS,
}: {
  req: PermissionRequest
  onAnswer: (a: PermissionAnswer) => void
  apiRef?: Ref<PermissionDialogApi>
  armMs?: number
}) {
  const { theme: t, syntax } = useUi()
  const { height: termHeight } = useTerminalDimensions()
  const [sel, setSel] = useState(0)
  const [top, setTop] = useState(0)
  const mountedAt = useRef(Date.now())
  const [armed, setArmed] = useState(armMs <= 0)
  const sb = useRef<ScrollBoxRenderable>(null)
  useEffect(() => {
    if (armed) return
    const id = setTimeout(() => setArmed(true), Math.max(0, armMs - (Date.now() - mountedAt.current)))
    return () => clearTimeout(id)
  }, [armed, armMs])

  const p = req.preview
  const rows = previewRows(p)
  const height = Math.max(1, Math.min(16, termHeight - CHROME_ROWS, rows))
  // lo que de verdad mide el contenido (una línea larga del diff se parte) o, antes del primer layout, la estimación
  const total = Math.max(rows, sb.current?.scrollHeight ?? 0)
  const maxTop = Math.max(0, total - height)
  const below = Math.max(0, maxTop - top)

  const scrollTo = (v: number) => {
    const next = Math.min(maxTop, Math.max(0, v))
    setTop(next)
    sb.current?.scrollTo(next)
  }
  useImperativeHandle(apiRef, () => ({ page: (dir) => scrollTo(top + dir * Math.max(1, height - 1)) }), [top, height, maxTop])

  useKeyboard((k) => {
    if (k.ctrl || k.meta) return
    if (k.name === "escape") return onAnswer("deny")
    // ↑/↓ mueven la vista previa si no cabe; si cabe, eligen opción (como ←/→/Tab)
    if ((k.name === "up" || k.name === "down") && maxTop > 0) return scrollTo(top + (k.name === "up" ? -1 : 1))
    if (k.name === "left" || k.name === "up" || (k.name === "tab" && k.shift)) return setSel((x) => (x + CHOICES.length - 1) % CHOICES.length)
    if (k.name === "right" || k.name === "down" || k.name === "tab") return setSel((x) => (x + 1) % CHOICES.length)
    const byKey = CHOICES.find((c) => c.key === k.name)
    if (!byKey && k.name !== "return") return
    // teclas que venían de antes (en cola o escritas al aparecer el diálogo): no contestan
    if (Date.now() - mountedAt.current < armMs) return
    onAnswer(byKey ? byKey.answer : CHOICES[sel]!.answer)
  })

  const note = req.note ?? (p.kind === "diff" ? p.note : undefined)
  const stats = p.kind === "diff" ? diffStats(p.diff) : null
  return (
    <box
      border
      borderStyle="rounded"
      borderColor={t.warn}
      title={` ${req.icon} Allow ${req.tool}? `}
      titleColor={t.warn}
      flexDirection="column"
      paddingLeft={1}
      paddingRight={1}
      backgroundColor={t.panel}
      flexShrink={0}
    >
      <scrollbox ref={sb} height={height} flexShrink={0} scrollbarOptions={{ trackOptions: { foregroundColor: t.border, backgroundColor: t.panel } }}>
        {p.kind === "diff" ? (
          <box flexDirection="column">
            <text>
              <span fg={t.fg}>{p.path}</span>
              <span fg={t.ok}>{`  +${stats!.added}`}</span>
              <span fg={t.err}>{` -${stats!.removed}`}</span>
            </text>
            <diff
              diff={p.diff}
              view="unified"
              filetype={p.filetype}
              syntaxStyle={syntax}
              showLineNumbers
              fg={t.fg}
              addedBg={t.addBg}
              removedBg={t.removeBg}
              contextBg={t.panel}
              addedSignColor={t.ok}
              removedSignColor={t.err}
              lineNumberFg={t.muted}
              lineNumberBg={t.panel}
            />
            {note ? <text fg={t.warn}>{note}</text> : null}
          </box>
        ) : p.kind === "command" ? (
          <box flexDirection="column">
            <code content={"$ " + p.command} filetype="bash" syntaxStyle={syntax} fg={t.fg} />
            <text fg={t.muted}>{`in ${p.cwd}`}</text>
          </box>
        ) : p.kind === "path" ? (
          <text fg={t.fg}>{`${req.summary}  (outside the working directory: ${p.path})`}</text>
        ) : (
          <text fg={t.err}>{`${req.summary}\n${p.message}`}</text>
        )}
      </scrollbox>
      {below > 0 || top > 0 ? (
        <text fg={t.faint} wrapMode="none" truncate>
          {below > 0 ? `↓ ${below} more line${below === 1 ? "" : "s"} · PgDn` : "↑ PgUp to the top"}
        </text>
      ) : null}
      <box flexDirection="column" marginTop={1}>
        {CHOICES.map((c, i) => {
          const on = i === sel
          // hasta que se arma, todo tenue (el diálogo se ve, pero todavía no escucha)
          const fgKey = !armed ? t.faint : on ? t.warn : t.muted
          const fgLabel = !armed ? t.faint : on ? t.fg : t.muted
          return (
            <box key={c.key} flexDirection="row" backgroundColor={on && armed ? t.selBg : t.panel}>
              <text wrapMode="none" truncate flexGrow={1}>
                <span fg={fgKey}>{on ? "❯ " : "  "}</span>
                <span fg={fgKey}>{`[${c.key}] `}</span>
                <span fg={fgLabel}>{c.label(req.rule)}</span>
              </text>
            </box>
          )
        })}
      </box>
    </box>
  )
}
