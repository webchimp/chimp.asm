// Diálogo modal de permisos (anclado abajo, en lugar de la entrada): vista previa (diff o comando) y tres
// opciones. Si la pregunta se cancela (Esc del agente), el controlador pone la petición en null y App lo quita.
// Las teclas de respuesta no cuentan los primeros ARM_MS: lo que se venía escribiendo cuando apareció (una "y" o
// un Enter de la entrada) no contesta por accidente. Mientras tanto las opciones se ven tenues.
//
// La vista previa muestra TODO lo que se aprueba: se arma aquí, fila por fila, partida por carácter al ancho interior
// del diálogo (text.ts), y se dibuja con wrapMode "none". Así el total de filas, el alto y el aviso "↓ N more lines"
// son exactos desde el primer cuadro, sin esperar a un layout ni leer el scrollHeight de nadie. Las líneas largas
// del diff se parten (con el hueco del número de línea), no se cortan. Los caracteres de control se ven ("␛", "␍").
import { useKeyboard } from "@opentui/react"
import { useEffect, useImperativeHandle, useRef, useState, type Ref } from "react"
import type { DialogAnswer, PermissionRequest } from "../../agent/events"
import type { PermissionAnswer } from "../../permissions"
import { diffStats } from "../../tools/util"
import type { Preview } from "../../tools/types"
import { useUi } from "../context"
import { cellWidth, showControls, wrapSegments, type Seg } from "../text"
import { THEMES, type Theme } from "../theme"

export const CHOICES: { key: string; answer: PermissionAnswer; label: (rule: string, escSkips?: boolean) => string }[] = [
  { key: "y", answer: "once", label: () => "Allow once" },
  {
    key: "a",
    answer: "session",
    // session_send: la confianza en UNA ventana (en memoria, atada a la identidad de su panel: sessionTrustRule)
    label: (rule) =>
      rule.startsWith("session_send:")
        ? `Allow sends to "${rule.slice(13).split("@")[0]}" for this run`
        : rule.startsWith("bash:")
        ? `Always allow "${rule.slice(5)}" this session`
        : rule.startsWith("bash=")
          ? "Always allow this exact command this session"
          : `Always allow ${rule} this session`,
  },
  // con escSkips (verificador, formateador) Esc solo salta esta vez: no es el "no"
  { key: "n", answer: "deny", label: (_rule, escSkips) => (escSkips ? "Deny (esc skips only this time)" : "Deny (esc)") },
]

/** Las opciones de una petición: con `once` (un bash con `sandbox: false`, que pregunta siempre) sin "siempre en esta
 * sesión", que no la cubriría; solo "esta vez" y "no". */
export function choicesFor(req: { once?: boolean }): typeof CHOICES {
  return req.once ? CHOICES.filter((c) => c.answer !== "session") : CHOICES
}

/** Milisegundos desde que aparece el diálogo durante los que y/a/n/Enter no contestan. */
export const ARM_MS = 400

/** El reloj del armado de los diálogos (las pruebas pasan uno falso para medir la demora sin depender del tiempo real). */
export interface ArmClock {
  now(): number
  setTimeout(f: () => void, ms: number): unknown
  clearTimeout(id: unknown): void
}

/** El reloj real del armado (PermissionDialog, ChoiceDialog y ModelPicker): monótono, para que un reloj del sistema que
 * se atrasa de golpe (WSL, NTP) no deje un diálogo sin armar ni lo arme antes de tiempo. */
export const REAL_CLOCK: ArmClock = {
  now: () => performance.now(),
  setTimeout: (f, ms) => setTimeout(f, ms),
  clearTimeout: (id) => clearTimeout(id as ReturnType<typeof setTimeout>),
}

/** Una fila de la vista previa: tramos de color y el fondo de toda la fila (líneas agregadas/quitadas del diff). */
export interface PreviewRow {
  segs: Seg[]
  bg?: string
}

/** Columnas interiores del diálogo: relleno de App 1+1, borde 1+1 y relleno 1+1. */
export function dialogCols(termWidth: number): number {
  return Math.max(10, termWidth - 6)
}

/** Las líneas del diff en sus hunks, con el número (viejo para "-", nuevo para "+" y el contexto). */
function diffLines(diff: string): { sign: "+" | "-" | " "; num: number; text: string }[] {
  const out: { sign: "+" | "-" | " "; num: number; text: string }[] = []
  let inHunk = false
  let oldN = 0
  let newN = 0
  for (const l of diff.split("\n")) {
    const h = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(l)
    if (h) {
      inHunk = true
      oldN = Number(h[1])
      newN = Number(h[2])
      continue
    }
    if (!inHunk || l === "" || l.startsWith("\\")) continue
    const sign = l[0]
    // el "\r" final de una línea CRLF no se dibuja (la nota del diff ya avisa del cambio de finales)
    const text = l.slice(1).replace(/\r$/, "")
    if (sign === "-") out.push({ sign, num: oldN++, text })
    else if (sign === "+") out.push({ sign, num: newN++, text })
    else if (sign === " ") {
      out.push({ sign, num: newN++, text })
      oldN++
    }
  }
  return out
}

/**
 * Todas las filas de la vista previa a `cols` columnas (Infinity: sin partir). Lo que se ve es exactamente esto:
 * el alto del diálogo y el aviso de lo oculto salen de `.length`.
 */
export function previewLines(req: { summary: string; preview: Preview; note?: string }, cols: number, t: Theme): PreviewRow[] {
  const p = req.preview
  const rows: PreviewRow[] = []
  const add = (segs: Seg[], bg?: string, cont: Seg[] = []) => {
    for (const r of wrapSegments(segs, cols, cont)) rows.push(bg ? { segs: r, bg } : { segs: r })
  }
  const lines = (s: string) => s.split("\n").map(showControls)
  if (p.kind === "diff") {
    const stats = diffStats(p.diff)
    add([
      { text: showControls(p.path), fg: t.fg },
      { text: `  +${stats.added}`, fg: t.ok },
      { text: ` -${stats.removed}`, fg: t.errText },
    ])
    const ls = diffLines(p.diff)
    const nw = Math.max(1, ...ls.map((l) => String(l.num).length))
    for (const l of ls) {
      const bg = l.sign === "+" ? t.addBg : l.sign === "-" ? t.removeBg : undefined
      const signFg = l.sign === "+" ? t.ok : l.sign === "-" ? t.err : t.muted
      add(
        [
          { text: String(l.num).padStart(nw) + " ", fg: t.muted },
          { text: l.sign + " ", fg: signFg },
          { text: showControls(l.text), fg: t.fg },
        ],
        bg,
        [{ text: " ".repeat(nw + 3), fg: t.muted }],
      )
    }
    const note = req.note ?? p.note
    if (note) add([{ text: note, fg: t.warn }])
  } else if (p.kind === "command") {
    if (p.send) {
      // session_send: el texto va en UNA línea lógica (cada salto de línea y tabulación se ve como ⏎ y ⇥, el resto de los
      // controles ya neutralizados) con el relleno de continuación "  ", y las marcas (Enter y teclas) se dibujan fuera
      // de ese texto, en otro color y siempre en su propia fila desde la columna 0: el texto no puede imitarlas
      if (p.command) add([{ text: "$ ", fg: t.muted }, { text: showControls(p.command.replace(/[\r\n]/g, "⏎").replace(/\t/g, "⇥")), fg: t.fg }], undefined, [{ text: "  ", fg: t.muted }])
      // UNA fila de marcas, en el orden real en que TermServer.send escribe: texto, luego las teclas y al final el Enter
      // de `enter`; "without Enter" solo si ni `enter` ni las teclas llevan Enter
      const marks = [...p.send.keys, ...(p.send.enter ? ["Enter"] : [])].map(showControls)
      if (marks.length) add([{ text: `» ${p.command ? "then" : "keys"}: ${marks.join(" · ")}`, fg: t.warn }])
      else if (p.command) add([{ text: "» without Enter", fg: t.warn }])
    } else lines(p.command).forEach((l, i) => add(i === 0 ? [{ text: "$ ", fg: t.muted }, { text: l, fg: t.fg }] : [{ text: l, fg: t.fg }]))
    add([{ text: `in ${showControls(p.cwd)}`, fg: t.muted }])
    // session_send: las últimas líneas reales del panel (ahí cae lo que se escribe: una línea a medio escribir, un REPL)
    if (p.screen) {
      add([{ text: "its last lines now:", fg: t.muted }])
      for (const l of lines(p.screen)) add([{ text: "│ ", fg: t.faint }, { text: l, fg: t.muted }], undefined, [{ text: "│ ", fg: t.faint }])
    }
    // la nota de quien pregunta (un `!` de una skill o comando, el detector de repeticiones, la nube y un archivo
    // sensible, lo que hace "n" en un verificador): se ve entera, como todo lo que se aprueba
    if (req.note) for (const l of lines(req.note)) add([{ text: l, fg: t.warn }])
  } else if (p.kind === "path") {
    // con nota, la pregunta es de una guardia (p. ej. un archivo sensible que iría a la nube, /undo): la ruta y la nota;
    // sin ella, la política preguntó por una ruta fuera de la carpeta de trabajo
    if (req.note) {
      add([{ text: showControls(req.summary), fg: t.fg }, { text: showControls(`  ${p.path}`), fg: t.muted }])
      for (const l of lines(req.note)) add([{ text: l, fg: t.warn }])
    } else add([{ text: showControls(`${req.summary}  (outside the working directory: ${p.path})`), fg: t.fg }])
  } else {
    for (const l of lines(`${req.summary}\n${p.message}`)) add([{ text: l, fg: t.errText }])
  }
  return rows
}

/** Filas que ocupa la vista previa a `cols` columnas (sin `cols`, sin partir). */
export function previewRows(p: Preview, cols = Infinity, summary = ""): number {
  return previewLines({ summary, preview: p }, cols, THEMES["tokyo-night"]).length
}

/** Filas fijas alrededor de la vista previa: encabezado, pie, fila de estado, bordes, aviso de scroll, opciones y
 * separadores, y unas filas de la transcripción. */
const CHROME_ROWS = 14
/** Alto máximo de la vista previa (luego, scroll con ↑/↓ y PgUp/PgDn). */
const MAX_PREVIEW = 16

/** Lo que App le pide al diálogo: PgUp/PgDn mueven la vista previa (App reparte esas teclas mientras hay permiso). */
export interface PermissionDialogApi {
  page(dir: 1 | -1): void
}

export function PermissionDialog({
  req,
  onAnswer,
  apiRef,
  armMs = ARM_MS,
  clock = REAL_CLOCK,
}: {
  req: PermissionRequest
  /** "esc": Esc (el controlador decide si es un "no" o, con escSkips, solo saltar esta vez). */
  onAnswer: (a: DialogAnswer) => void
  apiRef?: Ref<PermissionDialogApi>
  armMs?: number
  /** El reloj del armado (las pruebas pasan uno falso: la demora no depende de lo cargada que esté la máquina). */
  clock?: ArmClock
}) {
  const { theme: t, width, height: termHeight } = useUi()
  const [sel, setSel] = useState(0)
  const [top, setTop] = useState(0)
  const mountedAt = useRef(clock.now())
  const [armed, setArmed] = useState(armMs <= 0)
  // armado = escucha: el temporizador puede llegar 1 ms antes de lo que mide el reloj; una tecla justo después de
  // verse las opciones armadas cuenta igual (antes se ignoraba a veces: la prueba "keys typed as it appears" fallaba)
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

  const choices = choicesFor(req)
  const cols = dialogCols(width)
  const rows = previewLines(req, cols, t)
  const height = Math.max(1, Math.min(MAX_PREVIEW, termHeight - CHROME_ROWS, rows.length))
  const maxTop = Math.max(0, rows.length - height)
  // al achicar la terminal la posición se ajusta al nuevo máximo
  const at = Math.min(top, maxTop)
  const below = maxTop - at

  const scrollTo = (v: number) => setTop(Math.min(maxTop, Math.max(0, v)))
  useImperativeHandle(apiRef, () => ({ page: (dir) => scrollTo(at + dir * Math.max(1, height - 1)) }), [at, height, maxTop])

  useKeyboard((k) => {
    if (k.ctrl || k.meta) return
    if (k.name === "escape") return onAnswer("esc")
    // ↑/↓ mueven la vista previa si no cabe; si cabe, eligen opción (como ←/→/Tab)
    if ((k.name === "up" || k.name === "down") && maxTop > 0) return scrollTo(at + (k.name === "up" ? -1 : 1))
    if (k.name === "left" || k.name === "up" || (k.name === "tab" && k.shift)) return setSel((x) => (x + choices.length - 1) % choices.length)
    if (k.name === "right" || k.name === "down" || k.name === "tab") return setSel((x) => (x + 1) % choices.length)
    const byKey = choices.find((c) => c.key === k.name)
    if (!byKey && k.name !== "return") return
    // teclas que venían de antes (en cola o escritas al aparecer el diálogo): no contestan
    if (!armedRef.current && clock.now() - mountedAt.current < armMs) return
    onAnswer(byKey ? byKey.answer : choices[Math.min(sel, choices.length - 1)]!.answer)
  })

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
      <box flexDirection="column" height={height} flexShrink={0}>
        {rows.slice(at, at + height).map((r, i) => (
          <box key={at + i} height={1} flexShrink={0} backgroundColor={r.bg ?? t.panel}>
            <text wrapMode="none">
              {r.segs.map((s, j) => (
                <span key={j} fg={s.fg} bg={r.bg ?? t.panel}>
                  {s.text}
                </span>
              ))}
              {/* el fondo de la fila llega hasta el borde */}
              {r.bg ? <span bg={r.bg}>{" ".repeat(Math.max(0, cols - r.segs.reduce((n, s) => n + cellWidth(s.text), 0)))}</span> : null}
            </text>
          </box>
        ))}
      </box>
      {below > 0 || at > 0 ? (
        <text fg={t.faint} wrapMode="none" truncate>
          {below > 0 ? `↓ ${below} more line${below === 1 ? "" : "s"} · PgDn` : "↑ PgUp to the top"}
        </text>
      ) : null}
      <box flexDirection="column" marginTop={1}>
        {choices.map((c, i) => {
          const on = i === sel
          // hasta que se arma, todo tenue (el diálogo se ve, pero todavía no escucha)
          const fgKey = !armed ? t.faint : on ? t.warn : t.muted
          const fgLabel = !armed ? t.faint : on ? t.fg : t.muted
          return (
            <box key={c.key} flexDirection="row" backgroundColor={on && armed ? t.selBg : t.panel}>
              <text wrapMode="none" truncate flexGrow={1}>
                <span fg={fgKey}>{on ? "❯ " : "  "}</span>
                <span fg={fgKey}>{`[${c.key}] `}</span>
                <span fg={fgLabel}>{c.label(req.rule, req.escSkips)}</span>
              </text>
            </box>
          )
        })}
      </box>
    </box>
  )
}
