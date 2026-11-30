// Diálogo modal de permisos (anclado abajo, en lugar de la entrada): vista previa (diff o comando) y tres
// opciones. Si la pregunta se cancela (Esc del agente), el controlador pone la petición en null y App lo quita.
import { useKeyboard, useTerminalDimensions } from "@opentui/react"
import { useState } from "react"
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

/** Filas que ocupa la vista previa (el diálogo crece hasta 16, o lo que quepa en la terminal, y luego hace scroll). */
export function previewRows(p: Preview): number {
  if (p.kind === "diff") return 1 + diffRows(p.diff) + (p.note ? 1 : 0)
  if (p.kind === "command") return 1 + p.command.split("\n").length
  if (p.kind === "error") return 2
  return 1
}

/** Filas fijas alrededor de la vista previa: encabezado, pie, entrada oculta, bordes, opciones y separadores. */
const CHROME_ROWS = 12

export function PermissionDialog({ req, onAnswer }: { req: PermissionRequest; onAnswer: (a: PermissionAnswer) => void }) {
  const { theme: t, syntax } = useUi()
  const { height: termHeight } = useTerminalDimensions()
  const [sel, setSel] = useState(0)
  useKeyboard((k) => {
    if (k.ctrl || k.meta) return
    const byKey = CHOICES.find((c) => c.key === k.name)
    if (byKey) return onAnswer(byKey.answer)
    if (k.name === "escape") return onAnswer("deny")
    if (k.name === "left" || k.name === "up" || (k.name === "tab" && k.shift)) setSel((x) => (x + CHOICES.length - 1) % CHOICES.length)
    else if (k.name === "right" || k.name === "down" || k.name === "tab") setSel((x) => (x + 1) % CHOICES.length)
    else if (k.name === "return") onAnswer(CHOICES[sel]!.answer)
  })
  const p = req.preview
  const height = Math.max(1, Math.min(16, termHeight - CHROME_ROWS, previewRows(p)))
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
      <scrollbox height={height} flexShrink={0}>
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
      <box flexDirection="column" marginTop={1}>
        {CHOICES.map((c, i) => (
          <text key={c.key} wrapMode="none" truncate>
            <span fg={i === sel ? t.warn : t.border}>{i === sel ? "❯ " : "  "}</span>
            <span fg={i === sel ? t.warn : t.muted}>{`[${c.key}] `}</span>
            <span fg={i === sel ? t.fg : t.muted}>{c.label(req.rule)}</span>
          </text>
        ))}
      </box>
    </box>
  )
}
