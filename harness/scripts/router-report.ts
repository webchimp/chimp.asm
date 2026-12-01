// Tabla de telemetría por modelo (spec SP5 §8.7) para proponer cambios a las cadenas. Sin red; solo lee router.json.
// Uso: bun scripts/router-report.ts [router.json]  (por omisión routerStatePath()).
// Reusa el lector de RouterState: archivo regular, tamaño acotado, cada campo validado. router.json no guarda llaves.
import { health } from "../src/router/health"
import { RouterState, routerStatePath, type Telemetry } from "../src/router/state"

export interface ReportRow {
  ref: string
  requests: number
  successPct: number | null
  ttftMs: number | null
  tokPerSec: number | null
  health: number
}

export function reportRows(state: RouterState, now: number): ReportRow[] {
  const rows = state.all().map(([ref, t]: [string, Telemetry]): ReportRow => {
    const requests = t.ok + t.fail
    return {
      ref,
      requests,
      successPct: requests ? (100 * t.ok) / requests : null,
      ttftMs: t.ok > 0 ? t.ttftMs : null,
      tokPerSec: t.ok > 0 ? t.tokPerSec : null,
      health: health(t, now),
    }
  })
  const prov = (r: ReportRow) => (r.ref.includes(":") ? r.ref.slice(0, r.ref.indexOf(":")) : r.ref)
  return rows.sort((a, b) => prov(a).localeCompare(prov(b)) || b.health - a.health || a.ref.localeCompare(b.ref))
}

export function formatReport(rows: ReportRow[]): string {
  if (!rows.length) return "No router telemetry yet."
  const ttft = (n: number | null) => (n === null ? "-" : n < 1000 ? `${Math.round(n)} ms` : `${(n / 1000).toFixed(1)} s`)
  const cells = rows.map((r) => [
    r.ref,
    String(r.requests),
    r.successPct === null ? "-" : `${r.successPct.toFixed(0)}%`,
    ttft(r.ttftMs),
    r.tokPerSec === null ? "-" : r.tokPerSec.toFixed(r.tokPerSec < 10 ? 1 : 0),
    r.health.toFixed(2),
  ])
  const head = ["model", "requests", "success", "TTFT", "tok/s", "health"]
  const w = head.map((h, i) => Math.max(h.length, ...cells.map((c) => c[i]!.length)))
  const line = (c: string[]) => c.map((x, i) => (i === 0 ? x.padEnd(w[i]!) : x.padStart(w[i]!))).join("  ").trimEnd()
  return [line(head), ...cells.map(line)].join("\n")
}

if (import.meta.main) {
  const path = process.argv[2] ?? routerStatePath()
  const now = Date.now()
  console.log(formatReport(reportRows(new RouterState({ path, now: () => now }), now)))
}
