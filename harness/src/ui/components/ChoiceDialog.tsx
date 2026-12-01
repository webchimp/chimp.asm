// Diálogo de opciones (nivel de privacidad, consentimiento por proveedor, aflojar el nivel): el mismo marco que el de
// permisos (anclado abajo, en lugar de la entrada), con las líneas del cuerpo y una opción por tecla.
// - Las teclas no cuentan los primeros `armMs` (como en PermissionDialog): lo que se venía escribiendo cuando apareció
//   no contesta por accidente; mientras tanto las opciones se ven tenues. Esc contesta null (cancelar) de inmediato.
// - La opción resaltada (`highlight`) va en el acento y en negrita y empieza con el cursor: Enter la elige. Sin opción
//   resaltada no hay cursor hasta que se mueve con ↑/↓: un Enter que venía de la entrada nunca elige nada.
// - El cuerpo se parte por palabras al ancho interior. Las filas "término  descripción" (dos espacios o más) llevan el
//   término en negrita, con el color de su nivel si es uno de privacidad; las URL van subrayadas; una ruta, en el color
//   de realce.
import { useKeyboard } from "@opentui/react"
import { useEffect, useRef, useState } from "react"
import { useUi } from "../context"
import type { ChoiceRequest } from "../state"
import { cellWidth, showControls } from "../text"
import { privacyColor, type Theme } from "../theme"
import { ARM_MS, dialogCols } from "./PermissionDialog"

/** Un tramo del cuerpo con su estilo. */
export interface Run {
  text: string
  fg: string
  bold?: boolean
  underline?: boolean
}

/** Los tramos de una línea del cuerpo según su forma (ver el comentario de arriba). */
export function lineRuns(line: string, t: Theme): { runs: Run[]; indent: number } {
  const l = showControls(line)
  if (/^https?:\/\/\S+$/.test(l)) return { runs: [{ text: l, fg: t.accent, underline: true }], indent: 0 }
  if (/^[/~]\S*$/.test(l)) return { runs: [{ text: l, fg: t.hl }], indent: 0 }
  const m = /^(\S+)( {2,})(\S.*)$/.exec(l)
  if (m) {
    const term = m[1]!
    return {
      runs: [
        { text: term, fg: privacyColor(t, term) ?? t.accent, bold: true },
        { text: m[2]!, fg: t.fg },
        { text: m[3]!, fg: t.fg },
      ],
      indent: cellWidth(term) + m[2]!.length,
    }
  }
  return { runs: [{ text: l, fg: t.fg }], indent: 0 }
}

/**
 * Parte los tramos en filas de `cols` celdas por palabras (una palabra más ancha que la fila se corta por carácter).
 * Las filas de continuación empiezan con `indent` espacios (bajo la descripción de una fila "término  descripción").
 */
export function wrapRuns(runs: Run[], cols: number, indent = 0): Run[][] {
  const ind = indent < cols / 2 ? indent : 0
  const rows: Run[][] = []
  let row: Run[] = []
  let w = 0
  const put = (r: Run, text: string) => {
    const last = row.at(-1)
    if (last && last.fg === r.fg && !!last.bold === !!r.bold && !!last.underline === !!r.underline) last.text += text
    else row.push({ ...r, text })
  }
  const newRow = () => {
    // sin espacios colgando al final de la fila
    const last = row.at(-1)
    if (last) last.text = last.text.replace(/ +$/, "")
    rows.push(row)
    row = ind ? [{ text: " ".repeat(ind), fg: runs[0]?.fg ?? "" }] : []
    w = ind
  }
  for (const r of runs) {
    for (const word of r.text.split(/(?<= )|(?= )/)) {
      const ww = cellWidth(word)
      if (word === " " && w === ind && rows.length > 0) continue
      if (w + ww <= cols) {
        put(r, word)
        w += ww
        continue
      }
      if (word.trim() === "") {
        newRow()
        continue
      }
      if (w > ind && ww <= cols - ind) {
        newRow()
        put(r, word)
        w += ww
        continue
      }
      // más ancha que la fila: por carácter
      for (const ch of word) {
        const cw = cellWidth(ch)
        if (w + cw > cols && w > ind) newRow()
        put(r, ch)
        w += cw
      }
    }
  }
  rows.push(row)
  return rows
}

/** El reloj del armado (las pruebas pasan uno falso para medir la demora sin depender del tiempo real). */
export interface ArmClock {
  now(): number
  setTimeout(f: () => void, ms: number): unknown
  clearTimeout(id: unknown): void
}
const REAL_CLOCK: ArmClock = {
  now: () => Date.now(),
  setTimeout: (f, ms) => setTimeout(f, ms),
  clearTimeout: (id) => clearTimeout(id as ReturnType<typeof setTimeout>),
}

/** Filas que ocupa el diálogo a `termWidth` columnas (bordes, cuerpo partido, opciones y pie): el arranque lo usa para
 * decidir si el logo grande cabe encima. */
export function choiceDialogRows(req: ChoiceRequest, termWidth: number, t: Theme): number {
  const cols = dialogCols(termWidth)
  const body = req.lines.reduce((n, l) => {
    const { runs, indent } = lineRuns(l, t)
    return n + wrapRuns(runs, cols, indent).length
  }, 0)
  return 2 + body + (body ? 1 : 0) + req.options.length + 1
}

export function ChoiceDialog({
  req,
  onAnswer,
  armMs = ARM_MS,
  clock = REAL_CLOCK,
}: {
  req: ChoiceRequest
  onAnswer: (key: string | null) => void
  armMs?: number
  clock?: ArmClock
}) {
  const { theme: t, width } = useUi()
  const first = req.options.findIndex((o) => o.highlight)
  const [sel, setSel] = useState(first)
  const mountedAt = useRef(clock.now())
  const [armed, setArmed] = useState(armMs <= 0)
  // armado = escucha (como en PermissionDialog: el temporizador puede llegar 1 ms antes de lo que mide el reloj)
  const armedRef = useRef(armMs <= 0)
  useEffect(() => {
    if (armed) return
    const id = clock.setTimeout(
      () => {
        armedRef.current = true
        setArmed(true)
      },
      Math.max(0, armMs - (clock.now() - mountedAt.current)),
    )
    return () => clock.clearTimeout(id)
  }, [armed, armMs, clock])
  const n = req.options.length

  useKeyboard((k) => {
    if (k.ctrl || k.meta) return
    if (k.name === "escape") return onAnswer(null)
    if (k.name === "up" || k.name === "left" || (k.name === "tab" && k.shift)) return setSel((x) => (x <= 0 ? n - 1 : x - 1))
    if (k.name === "down" || k.name === "right" || k.name === "tab") return setSel((x) => (x + 1) % n)
    const byKey = req.options.find((o) => o.key === k.name || o.alias?.includes(k.name))
    if (!byKey && !(k.name === "return" && sel >= 0)) return
    // teclas que venían de antes (en cola o escritas al aparecer el diálogo): no contestan
    if (!armedRef.current && clock.now() - mountedAt.current < armMs) return
    onAnswer(byKey ? byKey.key : req.options[sel]!.key)
  })

  const cols = dialogCols(width)
  const rows = req.lines.flatMap((l) => {
    const { runs, indent } = lineRuns(l, t)
    return wrapRuns(runs, cols, indent)
  })
  const keys = req.options.map((o) => o.key).join(" / ")
  return (
    <box
      border
      borderStyle="rounded"
      borderColor={t.accent}
      title={` ◆ ${showControls(req.title)} `}
      titleColor={t.accent}
      flexDirection="column"
      paddingLeft={1}
      paddingRight={1}
      backgroundColor={t.panel}
      flexShrink={0}
    >
      {rows.map((r, i) => (
        <box key={i} height={1} flexShrink={0}>
          <text wrapMode="none">
            {r.map((s, j) => (
              <span key={j} fg={s.fg} bg={t.panel}>
                {s.bold && s.underline ? (
                  <strong>
                    <u>{s.text}</u>
                  </strong>
                ) : s.bold ? (
                  <strong>{s.text}</strong>
                ) : s.underline ? (
                  <u>{s.text}</u>
                ) : (
                  s.text
                )}
              </span>
            ))}
          </text>
        </box>
      ))}
      <box flexDirection="column" marginTop={rows.length ? 1 : 0}>
        {req.options.map((o, i) => {
          const on = i === sel
          // hasta que se arma, todo tenue (el diálogo se ve, pero todavía no escucha)
          const fgKey = !armed ? t.faint : on ? t.accent : t.muted
          const fgLabel = !armed ? t.faint : o.highlight ? t.accent : on ? t.fg : t.muted
          return (
            <box key={o.key} flexDirection="row" backgroundColor={on && armed ? t.selBg : t.panel}>
              <text wrapMode="none" truncate flexGrow={1}>
                <span fg={fgKey}>{on ? "❯ " : "  "}</span>
                <span fg={fgKey}>{`[${o.key}] `}</span>
                <span fg={fgLabel}>{o.highlight && armed ? <strong>{showControls(o.label)}</strong> : showControls(o.label)}</span>
              </text>
            </box>
          )
        })}
      </box>
      <text fg={t.faint} wrapMode="none" truncate>
        {`${keys} answer · ↑↓ enter choose · esc cancel`}
      </text>
    </box>
  )
}
