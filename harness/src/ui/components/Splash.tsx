// Arranque: logo de chimp.asm en arte de bloques (degradado con los colores del tema), barra de la
// precarga del modelo (18.6 GB, rellena con el mismo degradado) y datos del motor.
import { measureText, type ASCIIFontName } from "@opentui/core"
import { useTerminalDimensions } from "@opentui/react"
import { useFrame, useUi } from "../context"
import type { UiState } from "../state"
import { mix, type Theme } from "../theme"

export { mix }

const BAR = 40
const LOGO = "chimp.asm"

function gb(bytes: number): string {
  return (bytes / 1e9).toFixed(1)
}

/** Barra de progreso: con duración esperada (la de la última precarga) avanza hasta 99 %; sin ella,
 * un bloque que va y viene. Con el tamaño del modelo, la etiqueta estima lo leído: "42% · ~7.8 / 18.6 GB". */
export function progressBar(elapsedMs: number, expectedMs: number, frame: number, modelBytes = 0): { bar: string; label: string } {
  if (expectedMs > 0) {
    const p = Math.min(0.99, Math.max(0, elapsedMs / expectedMs))
    const filled = Math.round(p * BAR)
    const size = modelBytes > 0 ? ` · ~${gb(p * modelBytes)} / ${gb(modelBytes)} GB` : ""
    return { bar: "█".repeat(filled) + "░".repeat(BAR - filled), label: `${Math.round(p * 100)}%${size}` }
  }
  const w = 8
  const span = BAR - w
  const x = Math.abs((((frame % (2 * span)) + 2 * span) % (2 * span)) - span)
  return { bar: "░".repeat(span - x) + "█".repeat(w) + "░".repeat(x), label: modelBytes > 0 ? `${gb(modelBytes)} GB` : "" }
}

/** Degradado acento → resaltado → ámbar en `n` pasos (las letras del logo y las celdas de la barra). */
export function gradient(t: Theme, n: number): string[] {
  return Array.from({ length: n }, (_, i) => {
    const k = n > 1 ? i / (n - 1) : 0
    return k < 0.6 ? mix(t.accent, t.hl, k / 0.6) : mix(t.hl, t.warn, (k - 0.6) / 0.4)
  })
}

/** La letra más grande que cabe en `width` columnas, o null (solo texto). */
function logoFont(width: number): ASCIIFontName | null {
  for (const font of ["block", "tiny"] as const) if (measureText({ text: LOGO, font }).width + 4 <= width) return font
  return null
}

function Logo({ t, width }: { t: Theme; width: number }) {
  const font = logoFont(width)
  const colors = gradient(t, LOGO.length)
  if (!font)
    return (
      <text>
        {[...LOGO].map((ch, i) => (
          <span key={i} fg={colors[i]}>
            <strong>{ch}</strong>
          </span>
        ))}
      </text>
    )
  // una letra por ascii-font para pintar el degradado; la sombra de la fuente "block" va en el color de los bordes
  return (
    <box flexDirection="row">
      {[...LOGO].map((ch, i) => (
        <ascii-font key={i} text={ch} font={font} color={[colors[i]!, t.border]} />
      ))}
    </box>
  )
}

/** La barra: cada celda llena con su color del degradado (el mismo del logo), las vacías en el color de los bordes. */
function barSpans(t: Theme, bar: string) {
  const colors = gradient(t, BAR)
  const runs: { fg: string; text: string }[] = []
  ;[...bar].forEach((ch, i) => {
    const fg = ch === "█" ? colors[i]! : t.border
    const last = runs.at(-1)
    if (last && last.fg === fg) last.text += ch
    else runs.push({ fg, text: ch })
  })
  return runs.map((r, i) => (
    <span key={i} fg={r.fg}>
      {r.text}
    </span>
  ))
}

export function Splash({ s, now }: { s: UiState; now?: number }) {
  const { theme: t } = useUi()
  const { width } = useTerminalDimensions()
  const frame = useFrame(s.phase === "loading", 15)
  const elapsed = Math.max(0, (now ?? Date.now()) - s.loading.startedAt)
  const pb = progressBar(elapsed, s.loading.expectedMs, frame, s.loading.modelBytes)
  const secs = (elapsed / 1000).toFixed(1)
  const exp = s.loading.expectedMs > 0 ? ` / ~${Math.round(s.loading.expectedMs / 1000)} s` : ""
  return (
    <box flexDirection="column" alignItems="center" justifyContent="center" flexGrow={1} backgroundColor={t.bg}>
      <Logo t={t} width={width} />
      <box height={1} />
      <text>
        <span fg={t.fg}>Qwen3-30B-A3B</span>
        <span fg={t.muted}>{" · pure NASM · fully local"}</span>
      </text>
      {s.loading.engine ? <text fg={t.muted}>{s.loading.engine}</text> : null}
      <box height={1} />
      {s.phase === "failed" ? (
        <box
          border
          borderStyle="rounded"
          borderColor={t.err}
          title=" the engine did not start "
          titleColor={t.err}
          paddingLeft={1}
          paddingRight={1}
          flexDirection="column"
          maxWidth={Math.max(20, Math.min(96, width - 4))}
        >
          <text fg={t.fg}>{s.loading.error}</text>
          {s.loading.lines.length ? <text fg={t.muted}>{s.loading.lines.join("\n")}</text> : null}
          <box height={1} />
          <text fg={t.muted}>Check enginePath / modelPath in ~/.config/chimp/config.json</text>
          <text fg={t.muted}>or pass --engine / --model. Ctrl+C quits.</text>
        </box>
      ) : (
        <box flexDirection="column" alignItems="center">
          <text wrapMode="none">
            {barSpans(t, pb.bar)}
            <span fg={t.fg}>{pb.label ? ` ${pb.label}` : ""}</span>
          </text>
          <text fg={t.muted}>{`loading ${s.model} into memory · ${secs} s${exp}`}</text>
          <text fg={t.muted}>{s.loading.lines.at(-1) ?? " "}</text>
        </box>
      )}
    </box>
  )
}
