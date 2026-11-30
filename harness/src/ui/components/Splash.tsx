// Arranque: logo de chimp.asm en arte de bloques (degradado con los colores del tema), barra de la
// precarga del modelo (18.6 GB) y datos del motor.
import { measureText, type ASCIIFontName } from "@opentui/core"
import { useTerminalDimensions } from "@opentui/react"
import { useFrame, useUi } from "../context"
import type { UiState } from "../state"
import type { Theme } from "../theme"

const BAR = 40
const LOGO = "chimp.asm"

/** Barra de progreso: con duración esperada (la de la última precarga) avanza hasta 99 %; sin ella,
 * un bloque que va y viene. */
export function progressBar(elapsedMs: number, expectedMs: number, frame: number): { bar: string; label: string } {
  if (expectedMs > 0) {
    const p = Math.min(0.99, Math.max(0, elapsedMs / expectedMs))
    const filled = Math.round(p * BAR)
    return { bar: "█".repeat(filled) + "░".repeat(BAR - filled), label: `${Math.round(p * 100)}%` }
  }
  const w = 8
  const span = BAR - w
  const x = Math.abs((((frame % (2 * span)) + 2 * span) % (2 * span)) - span)
  return { bar: "░".repeat(span - x) + "█".repeat(w) + "░".repeat(x), label: "" }
}

function hex(c: string): [number, number, number] {
  const n = parseInt(c.slice(1), 16)
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255]
}

/** Color entre `a` y `b` (0 ≤ k ≤ 1). */
export function mix(a: string, b: string, k: number): string {
  const [r1, g1, b1] = hex(a)
  const [r2, g2, b2] = hex(b)
  const f = (x: number, y: number) => Math.round(x + (y - x) * k)
  return "#" + [f(r1, r2), f(g1, g2), f(b1, b2)].map((v) => v.toString(16).padStart(2, "0")).join("")
}

/** Degradado acento → resaltado → ámbar a lo largo de las letras. */
function gradient(t: Theme, n: number): string[] {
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

export function Splash({ s, now }: { s: UiState; now?: number }) {
  const { theme: t } = useUi()
  const { width } = useTerminalDimensions()
  const frame = useFrame(s.phase === "loading", 15)
  const elapsed = Math.max(0, (now ?? Date.now()) - s.loading.startedAt)
  const pb = progressBar(elapsed, s.loading.expectedMs, frame)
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
            {(pb.bar.match(/█+|░+/g) ?? []).map((run, i) => (
              <span key={i} fg={run[0] === "█" ? t.accent : t.border}>
                {run}
              </span>
            ))}
            <span fg={t.fg}>{pb.label ? ` ${pb.label}` : ""}</span>
          </text>
          <text fg={t.muted}>{`loading ${s.model} into memory · ${secs} s${exp}`}</text>
          <text fg={t.border}>{s.loading.lines.at(-1) ?? " "}</text>
        </box>
      )}
    </box>
  )
}
