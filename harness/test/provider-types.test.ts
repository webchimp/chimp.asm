import { describe, expect, test } from "bun:test"
import { levelAllows, ProviderError } from "../src/providers/types"
import { initialState, reduce } from "../src/ui/state"

const base = () => initialState({ cwd: "/p", model: "m", theme: "tokyo-night", think: true, expectedLoadMs: 0, engine: "e", modelBytes: 0 })

describe("provider types", () => {
  test("privacy levels order data policies", () => {
    expect(levelAllows("local", "local")).toBe(true)
    expect(levelAllows("local", "no-train")).toBe(false)
    expect(levelAllows("no-train", "no-train")).toBe(true)
    expect(levelAllows("no-train", "trains")).toBe(false)
    expect(levelAllows("any", "trains")).toBe(true)
  })
  test("ProviderError carries its class and status", () => {
    const e = new ProviderError({ kind: "minute", retryAfterMs: 3000 }, "slow down", 429)
    expect(e.cls).toEqual({ kind: "minute", retryAfterMs: 3000 })
    expect(e.status).toBe(429)
    expect(e.visible).toBe(false)
  })
})

describe("structured events in the UI state", () => {
  test("a structured delta sets reasoning and content without parsing raw", () => {
    let s = reduce(base(), { type: "assistant-start", id: "a1", think: true, origin: { provider: "nvidia", model: "x" } })
    s = reduce(s, { type: "assistant-delta", id: "a1", raw: "", tokens: 3, tokPerSec: 9, reasoning: "plan", content: "" })
    let it = s.items.find((i) => i.id === "a1")!
    expect(it).toMatchObject({ kind: "assistant", reasoning: "plan", content: "", thinkingOpen: true })
    s = reduce(s, { type: "assistant-delta", id: "a1", raw: "", tokens: 5, tokPerSec: 9, reasoning: "plan", content: "Hi" })
    it = s.items.find((i) => i.id === "a1")!
    expect(it).toMatchObject({ reasoning: "plan", content: "Hi", thinkingOpen: false, callOpen: false })
  })
  test("route, privacy, quota and wait are stored", () => {
    let s = reduce(base(), { type: "route", provider: "groq", model: "qwen/qwen3.8-27b", reason: "fast", class: "fast" })
    s = reduce(s, { type: "privacy", level: "any", seenBy: "groq" })
    s = reduce(s, { type: "quota", provider: "groq", text: "groq 3/30 rpm" })
    s = reduce(s, { type: "provider-wait", provider: "groq", model: "m", untilMs: 123 })
    expect(s.route).toEqual({ provider: "groq", model: "qwen/qwen3.8-27b", reason: "fast", class: "fast" })
    expect(s.privacy).toEqual({ level: "any", seenBy: "groq" })
    expect(s.quotas).toEqual({ groq: "groq 3/30 rpm" })
    expect(s.wait).toEqual({ provider: "groq", model: "m", untilMs: 123 })
    s = reduce(s, { type: "provider-wait", provider: "groq", model: "m", untilMs: 0 })
    expect(s.wait).toBeNull()
  })
  test("hook and image notes attach to their tool card", () => {
    let s = reduce(base(), { type: "tool-start", id: "t1", name: "write_file", icon: "w", summary: "a.html", args: {} })
    s = reduce(s, { type: "hook-start", toolId: "t1", name: "link-check" })
    s = reduce(s, { type: "hook-end", toolId: "t1", name: "link-check", ok: true, ms: 120 })
    const ref = { path: "/i/a.jpg", sha256: "a".repeat(64), mime: "image/jpeg" as const, width: 1440, height: 900, bytes: 184000 }
    s = reduce(s, { type: "image", toolId: "t1", ref, label: "desktop.jpg" })
    const it = s.items.find((i) => i.id === "t1")!
    expect(it).toMatchObject({ hooks: [{ name: "link-check", ok: true, ms: 120 }], images: [{ label: "desktop.jpg", ref }] })
  })
})
