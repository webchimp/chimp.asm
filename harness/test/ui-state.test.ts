import { createTestRenderer } from "@opentui/core/testing"
import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import type { AgentEvent, PermissionRequest } from "../src/agent/events"
import { parseAssistant } from "../src/agent/parse"
import { REPO_ROOT, THEME_NAMES } from "../src/config"
import { fmtK, fmtMs } from "../src/ui/context"
import { availableGrammars, EXTRA_GRAMMARS, GRAMMAR_DIR, GRAMMARS, grammarUrls } from "../src/ui/parsers"
import { initialState, prefillEtaMs, reduce, UiStore, type UiAction } from "../src/ui/state"
import { syntaxStyleFor, syntaxStyles, THEMES } from "../src/ui/theme"

const fresh = () => initialState({ cwd: "/p", model: "m", theme: "tokyo-night", think: true, expectedLoadMs: 0, now: 0 })

describe("reducer", () => {
  test("streaming assistant splits thinking and content", () => {
    let s = fresh()
    s = reduce(s, { type: "assistant-start", id: "a1", think: true })
    s = reduce(s, { type: "assistant-delta", id: "a1", raw: "<think>\nhmm", tokens: 3, tokPerSec: 10 })
    expect(s.items[0]).toMatchObject({ thinkingOpen: true, reasoning: "hmm", content: "", streaming: true })
    s = reduce(s, { type: "assistant-delta", id: "a1", raw: "<think>\nhmm\n</think>\n\nHi **there**", tokens: 9, tokPerSec: 12 })
    expect(s.items[0]).toMatchObject({ thinkingOpen: false, content: "Hi **there**" })
    expect(s.tokPerSec).toBe(12)
    const raw = "<think>\nhmm\n</think>\n\nHi **there**"
    s = reduce(s, { type: "assistant-end", id: "a1", parsed: parseAssistant(raw, true), reason: "int", tokens: 10, ms: 500 })
    expect(s.items[0]).toMatchObject({ streaming: false, interrupted: true, tokens: 10, endReason: "int" })
    expect(s.tokPerSec).toBe(20)
  })

  test("in thinking mode, text before </think> is reasoning even without an opening tag", () => {
    let s = fresh()
    s = reduce(s, { type: "assistant-start", id: "a1", think: true })
    s = reduce(s, { type: "assistant-delta", id: "a1", raw: "let me see", tokens: 3, tokPerSec: 10 })
    expect(s.items[0]).toMatchObject({ thinkingOpen: true, reasoning: "let me see", content: "" })
    s = reduce(s, { type: "assistant-delta", id: "a1", raw: "let me see</think>\n\nok", tokens: 5, tokPerSec: 10 })
    expect(s.items[0]).toMatchObject({ thinkingOpen: false, reasoning: "let me see", content: "ok" })
  })

  test("without thinking, a stray </think> is content and a call in progress is flagged", () => {
    let s = fresh()
    s = reduce(s, { type: "assistant-start", id: "a1", think: false })
    s = reduce(s, { type: "assistant-delta", id: "a1", raw: "a </think> b\n<tool_call>\n{\"name\"", tokens: 9, tokPerSec: 10 })
    expect(s.items[0]).toMatchObject({ thinkingOpen: false, reasoning: "", content: "a </think> b", callOpen: true })
  })

  test("tool lifecycle", () => {
    let s = fresh()
    s = reduce(s, { type: "tool-start", id: "t1", name: "bash", icon: "❯", summary: "ls", args: { command: "ls" } })
    expect(s.items[0]).toMatchObject({ kind: "tool", status: "pending" })
    s = reduce(s, { type: "tool-status", id: "t1", status: "asking" })
    expect(s.items[0]).toMatchObject({ status: "asking" })
    s = reduce(s, { type: "tool-end", id: "t1", ok: false, denied: true, output: "Error: denied", durationMs: 3 })
    expect(s.items[0]).toMatchObject({ status: "denied", output: "Error: denied", durationMs: 3 })
  })

  test("tool-end: ok, error, skipped (by Esc) and permission wait time", () => {
    let s = fresh()
    for (const id of ["t1", "t2", "t3"]) s = reduce(s, { type: "tool-start", id, name: "read_file", icon: "·", summary: "a", args: {} })
    s = reduce(s, { type: "tool-end", id: "t1", ok: true, denied: false, output: "x", display: { kind: "path", path: "a" }, durationMs: 5 })
    s = reduce(s, { type: "tool-end", id: "t2", ok: false, denied: false, output: "Error: x", durationMs: 1 })
    // Eventos que el agente puede agregar después (llamada saltada con Esc, espera del permiso aparte).
    const skipped = { type: "tool-end", id: "t3", ok: false, denied: false, skipped: true, output: "Error: skipped", durationMs: 0, waitMs: 1200 }
    s = reduce(s, skipped as unknown as UiAction)
    expect(s.items.map((i) => (i.kind === "tool" ? i.status : ""))).toEqual(["ok", "error", "skipped"])
    expect(s.items[0]).toMatchObject({ display: { kind: "path", path: "a" } })
    expect(s.items[2]).toMatchObject({ waitMs: 1200 })
    // un tool-status tardío no regresa una tarjeta ya terminada
    const done = s
    s = reduce(s, { type: "tool-status", id: "t1", status: "running" })
    expect(s).toBe(done)
    expect(s.items[0]).toMatchObject({ status: "ok" })
  })

  test("runningAt marks when the tool really started (the permission wait does not count)", () => {
    let s = fresh()
    s = reduce(s, { type: "tool-start", id: "t1", name: "bash", icon: "❯", summary: "ls", args: {} })
    expect(s.items[0]).not.toHaveProperty("runningAt")
    s = reduce(s, { type: "tool-status", id: "t1", status: "asking" })
    expect(s.items[0]).not.toHaveProperty("runningAt")
    const before = Date.now()
    s = reduce(s, { type: "tool-status", id: "t1", status: "running" })
    const it = s.items[0]!
    expect(it.kind === "tool" && it.status === "running" && it.runningAt! >= before).toBe(true)
  })

  test("assistant-discard removes the reply; cache validity; assistant-end reason ctx", () => {
    let s = fresh()
    s = reduce(s, { type: "user", id: "u1", text: "hi" })
    s = reduce(s, { type: "assistant-start", id: "a1", think: false })
    s = reduce(s, { type: "assistant-delta", id: "a1", raw: "partial", tokens: 1, tokPerSec: 5 })
    s = reduce(s, { type: "assistant-discard", id: "a1" })
    expect(s.items.map((i) => i.id)).toEqual(["u1"])
    expect(reduce(s, { type: "assistant-discard", id: "nope" })).toBe(s)
    expect(s.cacheValid).toBe(true)
    s = reduce(s, { type: "cache", valid: false })
    expect(s.cacheValid).toBe(false)
    s = reduce(s, { type: "cache", valid: true })
    expect(s.cacheValid).toBe(true)
    s = reduce(s, { type: "assistant-start", id: "a2", think: false })
    s = reduce(s, { type: "assistant-end", id: "a2", parsed: parseAssistant("cut", false), reason: "ctx", tokens: 3, ms: 10 })
    expect(s.items.at(-1)).toMatchObject({ endReason: "ctx", streaming: false, interrupted: false })
  })

  test("thinking time and tokens are recorded when </think> arrives", () => {
    let s = fresh()
    s = reduce(s, { type: "assistant-start", id: "a1", think: true })
    s = reduce(s, { type: "assistant-delta", id: "a1", raw: "<think>\nhm", tokens: 4, tokPerSec: 5 })
    expect(s.items[0]).not.toHaveProperty("thinkTokens")
    s = reduce(s, { type: "assistant-delta", id: "a1", raw: "<think>\nhm\n</think>", tokens: 7, tokPerSec: 5 })
    expect(s.items[0]).toMatchObject({ thinkTokens: 7 })
    s = reduce(s, { type: "assistant-delta", id: "a1", raw: "<think>\nhm\n</think>\n\nok", tokens: 9, tokPerSec: 5 })
    expect(s.items[0]).toMatchObject({ thinkTokens: 7 })
  })

  test("turn-end closes whatever is still open; busySince follows the status", () => {
    let s = fresh()
    s = reduce(s, { type: "status", status: "generating" })
    expect(s.busySince).toBeGreaterThan(0)
    const since = s.busySince
    s = reduce(s, { type: "status", status: "tool" })
    expect(s.busySince).toBe(since)
    s = reduce(s, { type: "assistant-start", id: "a1", think: true })
    s = reduce(s, { type: "assistant-delta", id: "a1", raw: "<think>\nhm", tokens: 2, tokPerSec: 5 })
    s = reduce(s, { type: "tool-start", id: "t1", name: "bash", icon: "❯", summary: "ls", args: {} })
    s = reduce(s, { type: "tool-start", id: "t2", name: "bash", icon: "❯", summary: "ls", args: {} })
    s = reduce(s, { type: "tool-end", id: "t2", ok: true, denied: false, output: "", durationMs: 1 })
    s = reduce(s, { type: "turn-end", reason: "error" })
    expect(s.items[0]).toMatchObject({ streaming: false, thinkingOpen: false, callOpen: false })
    expect(s.items.slice(1).map((i) => (i.kind === "tool" ? i.status : ""))).toEqual(["skipped", "ok"])
    s = reduce(s, { type: "status", status: "idle" })
    expect(s.busySince).toBe(0)
  })

  test("unknown events and unknown ids leave the state untouched", () => {
    const s = fresh()
    expect(reduce(s, { type: "engine-rebuild", text: "x" } as unknown as UiAction)).toBe(s)
    expect(reduce(s, { type: "tool-status", id: "nope", status: "running" }).items).toEqual([])
    expect(reduce(s, { type: "turn-end", reason: "done" })).toBe(s)
  })

  test("context, status, user, notices, compaction and the permission request with its note", () => {
    let s = fresh()
    const evs: AgentEvent[] = [
      { type: "status", status: "generating" },
      { type: "context", pos: 100, ctx: 32768 },
      { type: "user", id: "u1", text: "hi" },
      { type: "notice", level: "error", text: "boom" },
      { type: "compacted", before: 30000, after: 2000, summary: "sum" },
    ]
    for (const e of evs) s = reduce(s, e)
    expect(s).toMatchObject({ status: "generating", pos: 100, ctx: 32768 })
    expect(s.items.map((i) => i.kind)).toEqual(["user", "notice", "compacted"])
    expect(new Set(s.items.map((i) => i.id)).size).toBe(3)
    const req: PermissionRequest = {
      id: "t1",
      tool: "edit_file",
      icon: "✎",
      summary: "a.txt",
      preview: { kind: "diff", path: "a.txt", diff: "-a\n+b\n", note: "(line endings CRLF→LF)" },
      note: "(line endings CRLF→LF)",
      rule: "edit_file",
    }
    s = reduce(s, { type: "permission", request: req })
    expect(s.permission?.note).toBe("(line endings CRLF→LF)")
    s = reduce(s, { type: "permission", request: null })
    expect(s.permission).toBeNull()
  })

  test("loading, ready, failed and UI toggles", () => {
    let s = fresh()
    for (let i = 0; i < 8; i++) s = reduce(s, { type: "loading-line", line: `l${i}` })
    expect(s.loading.lines).toEqual(["l2", "l3", "l4", "l5", "l6", "l7"])
    s = reduce(s, { type: "ready", ctx: 32768 })
    expect(s).toMatchObject({ phase: "ready", ctx: 32768 })
    s = reduce(s, { type: "toggle-expanded" })
    s = reduce(s, { type: "set-theme", theme: "dracula" })
    s = reduce(s, { type: "info", level: "warn", text: "x" })
    expect(s).toMatchObject({ expanded: true, theme: "dracula" })
    expect(s.items.at(-1)).toMatchObject({ kind: "notice", level: "warn", text: "x" })
    s = reduce(s, { type: "exit-armed", on: true })
    s = reduce(s, { type: "queue", queued: ["next"] })
    expect(s).toMatchObject({ exitArmed: true, queued: ["next"] })
    s = reduce(s, { type: "clear-items" })
    expect(s.items).toEqual([])
    s = reduce(s, { type: "set-items", items: [{ kind: "user", id: "h1", text: "old" }] })
    expect(s.items).toHaveLength(1)
    expect(reduce(s, { type: "failed", error: "boom" }).loading.error).toBe("boom")
  })

  test("startup phases: loaded, then the system prompt progress on the splash; later reads go to the status row", () => {
    let s = fresh()
    expect(s.loading).toMatchObject({ prefill: null })
    expect(s.loading.loadedMs).toBeUndefined()
    s = reduce(s, { type: "loaded", ms: 204 })
    expect(s).toMatchObject({ phase: "loading", loading: { loadedMs: 204 } })
    s = reduce(s, { type: "prefill-progress", done: 0, total: 1361 })
    const first = s.loading.prefill!
    expect(first).toMatchObject({ done: 0, total: 1361 })
    expect(first.at).toBe(first.startedAt)
    s = reduce(s, { type: "prefill-progress", done: 640, total: 1361 })
    expect(s.loading.prefill).toMatchObject({ done: 640, total: 1361, startedAt: first.startedAt })
    s = reduce(s, { type: "prefill-progress", done: 1361, total: 1361 })
    expect(s.loading.prefill).toMatchObject({ done: 1361 }) // el splash muestra 100 % hasta "ready"
    expect(s.prefill).toBeNull()
    s = reduce(s, { type: "ready", ctx: 32768 })
    expect(s.phase).toBe("ready")
    // después del arranque: la fila de estado; termina al llegar al total, con status idle o con turn-end
    s = reduce(s, { type: "status", status: "reading" })
    s = reduce(s, { type: "prefill-progress", done: 0, total: 8000 })
    s = reduce(s, { type: "prefill-progress", done: 3200, total: 8000 })
    expect(s.prefill).toMatchObject({ done: 3200, total: 8000 })
    expect(reduce(s, { type: "prefill-progress", done: 8000, total: 8000 }).prefill).toBeNull()
    expect(reduce(s, { type: "status", status: "idle" }).prefill).toBeNull()
    expect(reduce(s, { type: "turn-end", reason: "interrupted" }).prefill).toBeNull()
    expect(reduce(s, { type: "status", status: "tool" }).prefill).toMatchObject({ done: 3200 })
    // otra lectura (otro total) reinicia el reloj
    const again = reduce(s, { type: "prefill-progress", done: 10, total: 500 })
    expect(again.prefill).toMatchObject({ done: 10, total: 500 })
    expect(again.prefill!.startedAt).toBe(again.prefill!.at)
  })

  test("prefillEtaMs: speed measured up to the last event, minus the time since it", () => {
    const p = { done: 600, total: 1800, startedAt: 0, at: 60_000 }
    expect(prefillEtaMs(p, 60_000)).toBe(120_000)
    expect(prefillEtaMs(p, 70_000)).toBe(110_000)
    expect(prefillEtaMs(p, 999_000)).toBe(0)
    expect(prefillEtaMs({ ...p, done: 0 }, 60_000)).toBeUndefined()
    expect(prefillEtaMs({ ...p, at: 0 }, 0)).toBeUndefined()
  })

  test("the store notifies subscribers", () => {
    const st = new UiStore(fresh())
    let n = 0
    const off = st.subscribe(() => n++)
    st.dispatch({ type: "set-think", think: false })
    off()
    st.dispatch({ type: "set-think", think: true })
    expect(n).toBe(1)
    expect(st.getState().think).toBe(true)
  })
})

describe("themes", () => {
  test("the four site terminal themes, same colors as site.css", () => {
    expect(Object.keys(THEMES)).toEqual([...THEME_NAMES])
    const css = readFileSync(join(REPO_ROOT, "site", "assets", "site.css"), "utf8")
    for (const t of Object.values(THEMES)) {
      for (const [k, v] of [["t-bg", t.bg], ["t-bar", t.panel], ["t-fg", t.fg], ["t-com", t.muted], ["t-ok", t.ok], ["t-cmd", t.accent], ["t-acc", t.warn], ["t-hl", t.hl]] as const) {
        expect(css).toContain(`--${k}: ${v}`)
      }
    }
  })
  test("syntax styles cover code and Markdown scopes", () => {
    const s = syntaxStyles(THEMES["tokyo-night"])
    for (const k of ["default", "keyword", "string", "comment", "function", "markup.heading", "markup.raw", "markup.link"]) expect(s[k]).toBeDefined()
  })
  test("one native SyntaxStyle per theme and renderer", async () => {
    await using t = await createTestRenderer({ width: 20, height: 5 })
    const a = syntaxStyleFor(t.renderer, THEMES.dracula)
    expect(syntaxStyleFor(t.renderer, THEMES.dracula)).toBe(a)
    expect(syntaxStyleFor(t.renderer, THEMES["gruvbox-dark"])).not.toBe(a)
    expect(a.getStyle("keyword")?.bold).toBe(true)
    expect(a.getStyleId("string")).not.toBeNull()
  })
})

describe("formatters and grammars", () => {
  test("fmtK and fmtMs", () => {
    expect([fmtK(999), fmtK(27000), fmtK(32768)]).toEqual(["999", "27.0k", "32.8k"])
    expect([fmtMs(42), fmtMs(1500), fmtMs(61000), fmtMs(119700)]).toEqual(["42ms", "1.5s", "1m1s", "2m0s"])
  })
  test("fmtK and fmtMs at the edges", () => {
    expect([fmtK(0), fmtK(999.6), fmtK(999_949), fmtK(999_999), fmtK(1_250_000)]).toEqual(["0", "1.0k", "999.9k", "1.0M", "1.3M"])
    expect([fmtK(NaN), fmtK(-5), fmtK(Infinity)]).toEqual(["0", "0", "0"])
    expect([fmtMs(999.4), fmtMs(999.6), fmtMs(59_949), fmtMs(59_999), fmtMs(60_000)]).toEqual(["999ms", "1.0s", "59.9s", "1m0s", "1m0s"])
    expect([fmtMs(3_599_400), fmtMs(3_599_600), fmtMs(3_720_000), fmtMs(90_000_000)]).toEqual(["59m59s", "1h0m", "1h2m", "25h0m"])
    expect([fmtMs(NaN), fmtMs(-3), fmtMs(Infinity)]).toEqual(["0ms", "0ms", "0ms"])
  })
  test("extra grammars: python, bash, json, rust and c, from local files (no network at run time)", () => {
    expect(EXTRA_GRAMMARS.map((g) => g.filetype)).toEqual(["python", "bash", "json", "rust", "c"])
    for (const g of EXTRA_GRAMMARS) {
      expect(g.wasm).toStartWith(GRAMMAR_DIR + "/")
      for (const q of g.queries.highlights) expect(q).toStartWith(GRAMMAR_DIR + "/")
    }
    // los archivos vienen en el repositorio (bun run fetch-grammars)
    expect(availableGrammars().map((g) => g.filetype)).toEqual(["python", "bash", "json", "rust", "c"])
    // sin los archivos no se registra nada (y nada se baja)
    expect(availableGrammars("/nonexistent-grammar-dir")).toEqual([])
    for (const g of GRAMMARS) expect(grammarUrls(g).wasm).toBe(`https://github.com/tree-sitter/${g.repo}/releases/download/${g.version}/${g.repo}.wasm`)
  })
  test("user-returned removes the question's bubble and hands its text back to the input", () => {
    let s = initialState({ cwd: "/p", model: "m", theme: "tokyo-night", think: true, expectedLoadMs: 0 })
    s = reduce(s, { type: "user", id: "u1", text: "first" })
    s = reduce(s, { type: "user", id: "u2", text: "second" })
    s = reduce(s, { type: "user-returned", id: "u2", text: "second" })
    expect(s.items.map((i) => i.id)).toEqual(["u1"])
    expect(s.inputRestore).toEqual({ seq: 1, text: "second" })
    // sin id (nunca se mostró): no quita nada, pero el texto vuelve; cada devolución tiene otro seq
    s = reduce(s, { type: "user-returned", text: "third" })
    expect(s.items.map((i) => i.id)).toEqual(["u1"])
    expect(s.inputRestore).toEqual({ seq: 2, text: "third" })
  })
})
