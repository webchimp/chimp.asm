import { describe, expect, test } from "bun:test"
import { health, reorderByHealth } from "../src/router/health"

const now = Date.UTC(2026, 11, 7)
const t = (ok: number, fail: number, ttftMs: number, ageH: number) => ({ ok, fail, ttftMs, tokPerSec: 50, prompt: 0, completion: 0, day: "2026-12-07", dayRequests: ok + fail, lastAt: now - ageH * 3600_000 })

describe("health score", () => {
  test("success rate, slow first tokens and age", () => {
    expect(health(undefined, now)).toBe(0.5)
    expect(health(t(10, 0, 1000, 0), now)).toBeGreaterThan(0.9)
    expect(health(t(2, 8, 1000, 0), now)).toBeLessThan(0.3)
    expect(health(t(10, 0, 60_000, 0), now)).toBeLessThan(health(t(10, 0, 1000, 0), now))
    // un historial viejo pesa menos: vuelve hacia 0.5
    expect(Math.abs(health(t(2, 8, 1000, 24 * 14), now) - 0.5)).toBeLessThan(Math.abs(health(t(2, 8, 1000, 0), now) - 0.5))
  })
  test("reordering keeps the chain order and only moves the unhealthy after the healthy", () => {
    const c = ["a", "b", "c", "d"].map((ref) => ({ ref, provider: "p", model: ref, local: false }))
    const s: Record<string, number> = { a: 0.1, b: 0.9, c: 0.5, d: 0.2 }
    expect(reorderByHealth(c, (r) => s[r]!).map((x) => x.ref)).toEqual(["b", "c", "a", "d"])
  })
})
