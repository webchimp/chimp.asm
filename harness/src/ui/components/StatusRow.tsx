// Fila de estado justo encima de la entrada (como Claude Code): "⠋ generating · 12s · esc to interrupt",
// "? waiting for your permission", "⠋ compacting…", "⠋ reading · 3,200 / 8,000 tokens · 40s". Solo mientras el
// agente trabaja; en reposo no ocupa nada. Mientras el motor local se carga después del arranque (motor perezoso, spec
// §8.8), la precarga: "⠋ loading the local engine ██████░░░░ 42% · ~7.8 / 18.6 GB · 12s / ~29s", con la barra del
// splash (mismo degradado), también con el agente en reposo (/model local).
// Una espera del ruteo (evento provider-wait: cuota por minuto o el limitador del cliente) es una cuenta regresiva:
// "⠋ waiting for nvidia: 12 s · moonshotai/kimi-k3.1-pro · esc to interrupt" (un reloj de 1 s mientras dura). La línea de
// cuotas ("quota left nvidia 31/40 rpm · openrouter 37/50 today") va a la derecha; en reposo, si hay, es lo único de la fila.
// Es su propio componente en memo: el spinner (12 fps) y el reloj solo redibujan esta fila.
import { memo, useEffect, useState, type ReactNode } from "react"
import type { AgentStatus } from "../../agent/events"
import { fmtElapsed, useFrame, useSpinner, useUi } from "../context"
import type { Prefill } from "../state"
import { cellWidth } from "../text"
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

/** "⚙ 1 job" / "⚙ 3 jobs"; "" sin trabajos vivos. */
export function jobsLabel(n: number): string {
  return n > 0 ? `⚙ ${n} job${n === 1 ? "" : "s"}` : ""
}

/** "⧉ 1 session" / "⧉ 2 sessions · :5173 :8080" (las sesiones de terminal vivas, SP10); "" sin ninguna. */
export function sessionsLabel(s: { count: number; ports: number[] } | undefined): string {
  if (!s || s.count <= 0) return ""
  const ports = s.ports.length ? ` · ${s.ports.map((p) => `:${p}`).join(" ")}` : ""
  return `⧉ ${s.count} session${s.count === 1 ? "" : "s"}${ports}`
}

/** Una espera del ruteo (evento provider-wait): el proveedor, el modelo y hasta cuándo (Date.now()). */
export interface ProviderWait {
  provider: string
  model: string
  untilMs: number
}

/** "waiting for nvidia: 12 s" (segundos hacia arriba: nunca "0 s" mientras falte algo). */
export function waitLabel(w: ProviderWait, now: number): string {
  return `waiting for ${w.provider}: ${Math.max(0, Math.ceil((w.untilMs - now) / 1000))} s`
}

/** La hora para la cuenta regresiva: se mueve una vez por segundo (alineado al segundo que falta) mientras haya espera. */
function useCountdownNow(w: ProviderWait | null): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!w) return
    let id: ReturnType<typeof setTimeout> | undefined
    const tick = () => {
      const n = Date.now()
      setNow(n)
      const left = w.untilMs - n
      if (left > 0) id = setTimeout(tick, Math.min(1000, left % 1000 || 1000))
    }
    tick()
    return () => clearTimeout(id)
  }, [w])
  return now
}

/** Los tramos de la línea de cuotas: lo agotado (o en 0) en el color de aviso, el proveedor tenue y la cifra normal. */
function QuotaSpans({ t, text }: { t: Theme; text: string }) {
  const parts = text.split(" · ").filter(Boolean)
  return (
    <>
      <span fg={t.faint}>{"quota left "}</span>
      {parts.map((p, i) => {
        const sp = p.indexOf(" ")
        const name = sp > 0 ? p.slice(0, sp) : p
        const rest = sp > 0 ? p.slice(sp) : ""
        const out = /exhausted|(^|\s)~?0\//.test(rest)
        return (
          <span key={i}>
            <span fg={t.faint}>{i ? " · " : ""}</span>
            <span fg={out ? t.warn : t.muted}>{name}</span>
            <span fg={out ? t.warn : t.fg}>{rest}</span>
          </span>
        )
      })}
    </>
  )
}

/**
 * Lo que cabe de la línea de cuotas en `room` celdas: los proveedores del principio que quepan enteros (con "quota left "
 * delante); "" si ni el primero cabe. Nunca un proveedor a medias.
 */
export function fitQuota(quota: string, room: number): string {
  const parts = quota.split(" · ").filter(Boolean)
  for (let n = parts.length; n > 0; n--) {
    const s = parts.slice(0, n).join(" · ")
    if (cellWidth(`quota left ${s}`) <= room) return s
  }
  return ""
}

/** La fila con la línea de cuotas a la derecha: `left` (el texto de la izquierda, para medirlo) manda; de las cuotas va lo
 * que quepa a dos celdas de él. */
function WithQuota({ t, quota, width, left, children }: { t: Theme; quota: string; width: number; left: string; children: ReactNode }) {
  // la fila va dentro de un padding de 1 a cada lado
  const shown = width > NARROW ? fitQuota(quota, width - 2 - cellWidth(left) - 2) : ""
  return (
    <box height={1} flexShrink={0} flexDirection="row">
      <text wrapMode="none" truncate flexShrink={1}>
        {children}
      </text>
      {shown ? (
        <>
          <box flexGrow={1} minWidth={2} />
          <text wrapMode="none" flexShrink={0}>
            <QuotaSpans t={t} text={shown} />
          </text>
        </>
      ) : null}
    </box>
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
  wait = null,
  quota = "",
  jobs = 0,
  sessions,
}: {
  status: AgentStatus
  busySince: number
  queued: number
  cacheValid: boolean
  width: number
  prefill?: Prefill | null
  /** El motor local se está cargando (motor perezoso): la fila muestra su precarga. */
  engineLoad?: EngineLoad | null
  /** Una espera del ruteo (cuota por minuto, limitador): la cuenta regresiva. */
  wait?: ProviderWait | null
  /** Lo que queda de las cuotas conocidas ("nvidia 31/40 rpm · openrouter 37/50 today"); "" si no se sabe nada. */
  quota?: string
  /** Los trabajos en segundo plano vivos: "⚙ 1 job" (en reposo, solo; ocupado, después del tiempo). */
  jobs?: number
  /** Las sesiones de terminal vivas y sus puertos: "⧉ 2 sessions · :5173" (junto a los trabajos). */
  sessions?: { count: number; ports: number[] }
}) {
  const { theme: t } = useUi()
  // lo que corre aparte de la conversación: trabajos en segundo plano y sesiones de terminal
  const jobsText = [jobsLabel(jobs), sessionsLabel(sessions)].filter(Boolean).join(" · ")
  const asking = status === "asking"
  const now = useCountdownNow(wait)
  const waiting = wait !== null && wait.untilMs > now
  const spin = useSpinner((status !== "idle" || waiting) && !asking && !engineLoad)
  // un diálogo de permiso abierto manda: la precarga sigue y vuelve a verse al contestarlo
  if (engineLoad && !asking) return <EngineLoadingRow load={engineLoad} queued={queued} width={width} />
  const q = queued > 0 ? ` · ${queued} queued` : ""
  if (asking) {
    return (
      <text height={1} flexShrink={0} wrapMode="none" truncate>
        <span fg={t.warn}>{"? waiting for your permission"}</span>
        <span fg={t.muted}>{q}</span>
      </text>
    )
  }
  if (waiting) {
    // la cuenta regresiva de una espera del ruteo (429 por minuto o el limitador del cliente): Esc la corta. Si las cuotas
    // no caben junto con la pista de Esc, la pista se va primero
    const head = `${spin} ${waitLabel(wait!, now)}`
    const mid = width > NARROW ? ` · ${wait!.model}${q}` : q
    const hint = width > NARROW ? " · esc to interrupt" : ""
    const keepHint = !quota || fitQuota(quota, width - 4 - cellWidth(head + mid + hint)) === fitQuota(quota, width - 4 - cellWidth(head + mid))
    return (
      <WithQuota t={t} quota={quota} width={width} left={head + mid + (keepHint ? hint : "")}>
        <span fg={t.warn}>{head}</span>
        <span fg={t.muted}>{mid}</span>
        <span fg={t.faint}>{keepHint ? hint : ""}</span>
      </WithQuota>
    )
  }
  if (status === "idle") {
    if (jobsText) {
      return (
        <WithQuota t={t} quota={quota} width={width} left={jobsText}>
          <span fg={t.accent}>{jobsText}</span>
        </WithQuota>
      )
    }
    const shown = width > NARROW ? fitQuota(quota, width - 2) : ""
    if (!shown) return null
    // en reposo, solo la línea de cuotas (a la derecha)
    return (
      <box height={1} flexShrink={0} flexDirection="row">
        <box flexGrow={1} />
        <text wrapMode="none" flexShrink={0}>
          <QuotaSpans t={t} text={shown} />
        </text>
      </box>
    )
  }
  const label = statusLabel(status, cacheValid, prefill)
  const time = busySince > 0 ? ` · ${fmtElapsed(Date.now() - busySince)}` : ""
  const hint = status === "compacting" || width <= NARROW ? "" : " · esc to interrupt"
  const j = jobsText ? ` · ${jobsText}` : ""
  return (
    <WithQuota t={t} quota={quota} width={width} left={`${spin} ${label}${time}${q}${j}${hint}`}>
      <span fg={t.accent}>{`${spin} ${label}`}</span>
      <span fg={t.muted}>{`${time}${q}${j}`}</span>
      <span fg={t.faint}>{hint}</span>
    </WithQuota>
  )
})
