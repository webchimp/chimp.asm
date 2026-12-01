// Fila de estado justo encima de la entrada (como Claude Code): "⠋ generating · 12s · esc to interrupt",
// "? waiting for your permission", "⠋ compacting…", "⠋ reading · 3,200 / 8,000 tokens · 40s". Solo mientras el
// agente trabaja; en reposo no ocupa nada. Mientras el motor local se carga después del arranque (motor perezoso, spec
// §8.8), la precarga: "⠋ loading the local engine ██████░░░░ 42% · ~7.8 / 18.6 GB · 12s / ~29s", con la barra del
// splash (mismo degradado), también con el agente en reposo (/model local).
// Es su propio componente en memo: el spinner (12 fps) y el reloj solo redibujan esta fila.
import { memo } from "react"
import type { AgentStatus } from "../../agent/events"
import { fmtElapsed, useFrame, useSpinner, useUi } from "../context"
import type { Prefill } from "../state"
import type { Theme } from "../theme"
import { NARROW, WIDE } from "./Header"
import { gradient, progressBar } from "./Splash"

const LABEL: Record<string, string> = {
  generating: "generating",
  tool: "running a tool",
  compacting: "compacting…",
  reading: "reading the context",
}

const num = (n: number) => n.toLocaleString("en-US")

/** La etiqueta de la fila. Con una lectura larga en curso, su avance: "reading · 3,200 / 8,000 tokens". */
export function statusLabel(status: AgentStatus, cacheValid: boolean, prefill: Prefill | null = null): string {
  const rebuilding = status === "reading" && !cacheValid
  if (prefill) {
    if (prefill.cached) return `loading the system prompt from cache${prefill.cachedTokens !== undefined ? ` · ${num(prefill.cachedTokens)} tokens` : ""}`
    const what = rebuilding ? "rebuilding the engine cache" : status === "compacting" ? "compacting" : "reading"
    return `${what} · ${num(prefill.done)} / ${num(prefill.total)} tokens`
  }
  return rebuilding ? "rebuilding the engine cache" : (LABEL[status] ?? status)
}

/** La carga del motor local después del arranque: desde cuándo, cuánto se espera que tarde y el tamaño del modelo. */
export interface EngineLoad {
  startedAt: number
  /** La duración de la última precarga (0: no se sabe; la barra va y viene). */
  expectedMs: number
  /** Tamaño del modelo en bytes (0: no se sabe). */
  modelBytes: number
}

/**
 * Las partes de la fila de la carga perezosa en `width` columnas: la barra de `cells` celdas (la del splash muestreada),
 * su leyenda ("42% · ~7.8 / 18.6 GB") y el tiempo ("12s / ~29s"). Angosto: barra corta y solo el porcentaje.
 */
export function engineLoadRow(e: EngineLoad, now: number, frame: number, width: number): { cells: number; bar: string; label: string; time: string } {
  const elapsed = Math.max(0, now - e.startedAt)
  const pb = progressBar(elapsed, e.expectedMs, frame, e.modelBytes)
  const narrow = width <= NARROW
  const cells = narrow ? 10 : width >= WIDE ? 24 : 16
  const src = [...pb.bar]
  const bar = Array.from({ length: cells }, (_, i) => src[Math.min(src.length - 1, Math.floor(((i + 0.5) * src.length) / cells))]).join("")
  const label = narrow ? (pb.label.split(" · ")[0] ?? "") : pb.label
  const time = narrow ? "" : `${fmtElapsed(elapsed)}${e.expectedMs > 0 ? ` / ~${fmtElapsed(e.expectedMs)}` : ""}`
  return { cells, bar, label, time }
}

/** La barra con el degradado del logo en las celdas llenas y el color de los bordes en las vacías. */
function GradientBar({ t, bar }: { t: Theme; bar: string }) {
  const cells = [...bar]
  const colors = gradient(t, cells.length)
  const runs: { fg: string; text: string }[] = []
  cells.forEach((ch, i) => {
    const fg = ch === "█" ? colors[i]! : t.border
    const last = runs.at(-1)
    if (last && last.fg === fg) last.text += ch
    else runs.push({ fg, text: ch })
  })
  return (
    <>
      {runs.map((r, i) => (
        <span key={i} fg={r.fg}>
          {r.text}
        </span>
      ))}
    </>
  )
}

/** La fila mientras el motor local se carga (con o sin el agente ocupado). */
function EngineLoadingRow({ load, queued, width }: { load: EngineLoad; queued: number; width: number }) {
  const { theme: t } = useUi()
  const spin = useSpinner(true)
  const frame = useFrame(true, 15)
  const r = engineLoadRow(load, Date.now(), frame, width)
  const q = queued > 0 ? ` · ${queued} queued` : ""
  return (
    <text height={1} flexShrink={0} wrapMode="none" truncate>
      <span fg={t.accent}>{`${spin} loading the local engine `}</span>
      <GradientBar t={t} bar={r.bar} />
      <span fg={t.fg}>{r.label ? ` ${r.label}` : ""}</span>
      <span fg={t.muted}>{`${r.time ? ` · ${r.time}` : ""}${q}`}</span>
    </text>
  )
}

export const StatusRow = memo(function StatusRow({
  status,
  busySince,
  queued,
  cacheValid,
  width,
  prefill = null,
  engineLoad = null,
}: {
  status: AgentStatus
  busySince: number
  queued: number
  cacheValid: boolean
  width: number
  prefill?: Prefill | null
  /** El motor local se está cargando (motor perezoso): la fila muestra su precarga. */
  engineLoad?: EngineLoad | null
}) {
  const { theme: t } = useUi()
  const asking = status === "asking"
  const spin = useSpinner(status !== "idle" && !asking && !engineLoad)
  // un diálogo de permiso abierto manda: la precarga sigue y vuelve a verse al contestarlo
  if (engineLoad && !asking) return <EngineLoadingRow load={engineLoad} queued={queued} width={width} />
  if (status === "idle") return null
  const q = queued > 0 ? ` · ${queued} queued` : ""
  if (asking) {
    return (
      <text height={1} flexShrink={0} wrapMode="none" truncate>
        <span fg={t.warn}>{"? waiting for your permission"}</span>
        <span fg={t.muted}>{q}</span>
      </text>
    )
  }
  const label = statusLabel(status, cacheValid, prefill)
  const time = busySince > 0 ? ` · ${fmtElapsed(Date.now() - busySince)}` : ""
  const hint = status === "compacting" || width <= NARROW ? "" : " · esc to interrupt"
  return (
    <text height={1} flexShrink={0} wrapMode="none" truncate>
      <span fg={t.accent}>{`${spin} ${label}`}</span>
      <span fg={t.muted}>{`${time}${q}`}</span>
      <span fg={t.faint}>{hint}</span>
    </text>
  )
})
