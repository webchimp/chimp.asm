import { createTestRenderer } from "@opentui/core/testing"
import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import type { AgentEvent, PermissionRequest } from "../src/agent/events"
import { parseAssistant } from "../src/agent/parse"
import { REPO_ROOT, THEME_NAMES } from "../src/config"
import { fmtK, fmtMs } from "../src/ui/context"
import { EXTRA_GRAMMARS } from "../src/ui/parsers"
import { initialState, reduce, UiStore, type UiAction } from "../src/ui/state"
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
    s = reduce(s, { type: "tool-status", id: "t1", status: "skipped" } as unknown as UiAction)
    expect(s.items[0]).toMatchObject({ status: "skipped" })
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
  test("extra grammars: python, bash, json, rust and c", () => {
    expect(EXTRA_GRAMMARS.map((g) => g.filetype)).toEqual(["python", "bash", "json", "rust", "c"])
    for (const g of EXTRA_GRAMMARS) expect(g.wasm).toStartWith("https://github.com/tree-sitter/")
  })
})
