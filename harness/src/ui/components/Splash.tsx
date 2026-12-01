// Arranque: logo de chimp.asm en arte de bloques (degradado con los colores del tema), barra de la
// precarga del modelo (18.6 GB, rellena con el mismo degradado) y datos del motor. Tras el READY la misma
// barra pasa a la lectura del prompt de sistema, con su avance real en tokens y lo que falta.
import { measureText, type ASCIIFontName } from "@opentui/core"
import { useFrame, useUi } from "../context"
import { prefillEtaMs, type Prefill, type UiState } from "../state"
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

/** "~40 s left", "~3 min left". */
export function fmtLeft(ms: number): string {
  const s = ms / 1000
  return s < 60 ? `~${Math.max(1, Math.round(s))} s left` : `~${Math.round(s / 60)} min left`
}

const num = (n: number) => n.toLocaleString("en-US")

/**
 * Segunda fase del arranque (READY ya llegó): la lectura del prompt de sistema con su avance real, p. ej.
 * barra al 47 % y "reading the system prompt · 640 / 1,361 tokens · ~1 min left". Sin evento todavía, 0 %. Si
 * viene de la caché de prefijo: "loading the system prompt from cache · 1,361 tokens".
 */
export function prefillBar(p: Prefill | null, now: number): { bar: string; label: string; caption: string } {
  const frac = p && p.total > 0 ? Math.min(1, Math.max(0, p.done / p.total)) : 0
  const filled = Math.round(frac * BAR)
  const bar = "█".repeat(filled) + "░".repeat(BAR - filled)
  if (!p) return { bar, label: "0%", caption: "reading the system prompt…" }
  // de la caché de prefijo (LOAD): un solo paso, sin velocidad ni tiempo restante
  if (p.cached) return { bar, label: `${Math.floor(frac * 100)}%`, caption: `loading the system prompt from cache${p.cachedTokens !== undefined ? ` · ${num(p.cachedTokens)} tokens` : ""}` }
  const eta = p.done >= p.total ? undefined : prefillEtaMs(p, now)
  const left = eta !== undefined ? ` · ${fmtLeft(eta)}` : ""
  return { bar, label: `${Math.floor(frac * 100)}%`, caption: `reading the system prompt · ${num(p.done)} / ${num(p.total)} tokens${left}` }
}

/** Degradado acento → resaltado → ámbar en `n` pasos (las letras del logo y las celdas de la barra). */
export function gradient(t: Theme, n: number): string[] {
  return Array.from({ length: n }, (_, i) => {
    const k = n > 1 ? i / (n - 1) : 0
    return k < 0.6 ? mix(t.accent, t.hl, k / 0.6) : mix(t.hl, t.warn, (k - 0.6) / 0.4)
  })
}

/** La letra más grande que cabe en `width` columnas (y, con `rows`, en esa altura), o null (solo texto). */
function logoFont(width: number, rows = Infinity): ASCIIFontName | null {
  for (const font of ["block", "tiny"] as const) {
    const m = measureText({ text: LOGO, font })
    if (m.width + 4 <= width && m.height <= rows) return font
  }
  return null
}

/** Filas del arranque completo sin el logo: espacio, lema, motor, espacio, barra, leyenda y pie. */
function infoRows(s: UiState): number {
  return 1 + 1 + (s.loading.engine ? 1 : 0) + 1 + 3
}

/**
 * La forma del arranque con `reserve` filas ocupadas abajo (un diálogo de opciones): con el logo de bloques más grande
 * que deja una fila de aire sobre el diálogo, o "compact" (nombre y avance en una línea, la leyenda debajo si cabe)
 * cuando ninguno cabe: nada se encima. Sin diálogo, siempre el completo.
 */
export function splashLayout(s: UiState, width: number, height: number, reserve: number): { kind: "full"; font: ASCIIFontName | null } | { kind: "compact" } {
  if (reserve <= 0 || s.phase === "failed") return { kind: "full", font: logoFont(width) }
  const font = logoFont(width, height - reserve - 1 - infoRows(s))
  return font ? { kind: "full", font } : { kind: "compact" }
}

/** La barra de 40 celdas llevada a `n` (muestreo: sirve para la llena y para la que va y viene). */
function resample(bar: string, n: number): string {
  const cells = [...bar]
  return Array.from({ length: n }, (_, i) => cells[Math.min(cells.length - 1, Math.floor(((i + 0.5) * cells.length) / n))]).join("")
}

function Logo({ t, width, font: forced }: { t: Theme; width: number; font?: ASCIIFontName | null }) {
  const font = forced === undefined ? logoFont(width) : forced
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
  const colors = gradient(t, [...bar].length)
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

/** El arranque en dos filas (con un diálogo abierto en una terminal baja): "chimp.asm  ██████░░░░ 41% · ~7.5 / 18.6 GB"
 * y la leyenda debajo si queda lugar. La barra se ajusta al ancho; sin lugar ni para 10 celdas, sin los GB. */
function CompactSplash({ t, width, rows, bar, label, caption }: { t: Theme; width: number; rows: number; bar: string; label: string; caption: string }) {
  const colors = gradient(t, LOGO.length)
  const free = (lbl: string) => width - 4 - LOGO.length - 2 - (lbl ? 1 + lbl.length : 0)
  const lbl = free(label) >= 10 ? label : (label.split(" · ")[0] ?? "")
  const n = Math.max(6, Math.min(28, free(lbl)))
  return (
    <box flexDirection="column" alignItems="center" justifyContent="center" flexGrow={1} backgroundColor={t.bg}>
      <text wrapMode="none">
        {[...LOGO].map((ch, i) => (
          <span key={i} fg={colors[i]}>
            <strong>{ch}</strong>
          </span>
        ))}
        {"  "}
        {barSpans(t, resample(bar, n))}
        <span fg={t.fg}>{lbl ? ` ${lbl}` : ""}</span>
      </text>
      {rows >= 2 ? (
        <text fg={t.muted} wrapMode="none" truncate>
          {caption}
        </text>
      ) : null}
    </box>
  )
}

export function Splash({ s, now, reserve = 0 }: { s: UiState; now?: number; reserve?: number }) {
  const { theme: t, width, height } = useUi()
  const frame = useFrame(s.phase === "loading", 15)
  const nowMs = now ?? Date.now()
  const elapsed = Math.max(0, nowMs - s.loading.startedAt)
  const loaded = s.loading.loadedMs
  const secs = (elapsed / 1000).toFixed(1)
  const exp = s.loading.expectedMs > 0 ? ` / ~${Math.round(s.loading.expectedMs / 1000)} s` : ""
  // fase 1: el modelo a memoria (barra estimada); fase 2: el prompt de sistema (avance real en tokens)
  const pp = loaded !== undefined ? prefillBar(s.loading.prefill, nowMs) : null
  const pb = pp ?? progressBar(elapsed, s.loading.expectedMs, frame, s.loading.modelBytes)
  const caption = pp ? pp.caption : `loading ${s.model} into memory · ${secs} s${exp}`
  const foot = loaded !== undefined ? `model loaded in ${(loaded / 1000).toFixed(1)} s · esc skips · ctrl+c quits` : (s.loading.lines.at(-1) ?? " ")
  // con un diálogo abierto abajo: el logo que quepa sin encimarse, o la forma compacta
  const layout = splashLayout(s, width, height, reserve)
  if (layout.kind === "compact")
    return <CompactSplash t={t} width={width} rows={height - reserve} bar={pb.bar} label={pb.label} caption={caption} />
  return (
    <box flexDirection="column" alignItems="center" justifyContent="center" flexGrow={1} backgroundColor={t.bg}>
      <Logo t={t} width={width} font={layout.font} />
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
          titleColor={t.errText}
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
          <text fg={t.muted}>{caption}</text>
          <text fg={t.muted}>{foot}</text>
        </box>
      )}
    </box>
  )
}
