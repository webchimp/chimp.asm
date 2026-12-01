// router/health.ts — puntuación de salud (spec SP5 §8.7): desempata dentro de la cadena, nunca salta el orden por privacidad.
import type { Telemetry } from "./state"
import type { Candidate } from "./select"

export function health(t: Telemetry | undefined, now: number): number {
  if (!t || t.ok + t.fail === 0) return 0.5
  const rate = (t.ok + 1) / (t.ok + t.fail + 2) // Laplace
  const slow = t.ttftMs > 20_000 ? Math.min(0.3, (t.ttftMs - 20_000) / 200_000) : 0
  const ageDays = Math.max(0, (now - t.lastAt) / 86_400_000)
  const w = Math.exp(-ageDays / 7) // a la semana pesa ~37 %
  return 0.5 + (rate - slow - 0.5) * w
}

export function reorderByHealth(c: Candidate[], score: (ref: string) => number): Candidate[] {
  const good = c.filter((x) => x.local || score(x.ref) >= 0.3)
  const bad = c.filter((x) => !x.local && score(x.ref) < 0.3)
  return [...good, ...bad]
}
