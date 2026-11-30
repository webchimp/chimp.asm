// La TUI sin motor: el estado se arma con eventos del agente despachados a mano.
import { afterEach, describe, expect, test } from "bun:test"
import { TextAttributes } from "@opentui/core"
import { testRender } from "@opentui/react/test-utils"
import { act } from "react"
import type { PermissionRequest } from "../src/agent/events"
import { parseAssistant } from "../src/agent/parse"
import type { PermissionAnswer } from "../src/permissions"
import { unifiedDiff } from "../src/tools/util"
import { App, type AppActions } from "../src/ui/App"
import { Ticker } from "../src/ui/context"
import { contextBar, shortPath } from "../src/ui/components/Header"
import { suggestionsFor } from "../src/ui/components/InputBar"
import { CHOICES, previewRows } from "../src/ui/components/PermissionDialog"
import { progressBar } from "../src/ui/components/Splash"
import { preview, statusColor } from "../src/ui/components/ToolCard"
import { initialState, UiStore, type UiAction } from "../src/ui/state"
import { contrast, mix, THEMES } from "../src/ui/theme"
import type { ThemeName } from "../src/config"
import { HistoryFile, type InputHistory } from "../src/ui/history-store"
import { cutLine, hardWrap, tailRows, visualRows } from "../src/ui/text"
import { fmtElapsed } from "../src/ui/context"
import { ARM_MS } from "../src/ui/components/PermissionDialog"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

/** Directorio temporal propio (test/helpers.ts lo edita otra tarea en paralelo). */
const tempDir = () => mkdtempSync(join(tmpdir(), "chimp-ui-"))

type T = Awaited<ReturnType<typeof testRender>>
let open: T[] = []
afterEach(async () => {
  for (const t of open) await t.dispose()
  open = []
})

const FILES = ["README.md", "src/main.tsx", "src/ui/App.tsx", "my dir/a b.txt"]

function fakeActions(o: { partial?: boolean; history?: InputHistory } = {}) {
  const log = { submitted: [] as string[], answers: [] as PermissionAnswer[], interrupts: 0, exits: 0, queries: [] as string[] }
  const actions: AppActions = {
    submit: (t) => void log.submitted.push(t),
    interrupt: () => void log.interrupts++,
    answerPermission: (a) => void log.answers.push(a),
    exit: async () => void log.exits++,
    searchFiles: async (q) => {
      log.queries.push(q)
      return { paths: FILES.filter((f) => f.toLowerCase().includes(q.toLowerCase())), partial: o.partial ?? false }
    },
    ...(o.history ? { history: o.history } : {}),
  }
  return { actions, log }
}

interface MountOpts {
  partial?: boolean
  /** false: monta en el splash ("loading") como la app real; App registra su teclado antes que InputBar. */
  readyFirst?: boolean
  /** Armado del diálogo de permiso (0 por omisión en las pruebas; ARM_MS para probarlo). */
  armMs?: number
  animate?: boolean
  history?: InputHistory
  windowItems?: number
  theme?: ThemeName
}

async function mount(width = 100, height = 36, o: MountOpts = {}) {
  const store = new UiStore(initialState({ cwd: "/home/u/proj", model: "qwen3-30b-a3b-q4km", theme: o.theme ?? "tokyo-night", think: true, expectedLoadMs: 0, now: 0 }))
  if (o.readyFirst !== false) store.dispatch({ type: "ready", ctx: 32768 })
  const { actions, log } = fakeActions(o)
  const t = await testRender(
    <App store={store} actions={actions} animate={o.animate ?? false} permissionArmMs={o.armMs ?? 0} {...(o.windowItems ? { windowItems: o.windowItems } : {})} />,
    { width, height, exitOnCtrlC: false },
  )
  open.push(t)
  const send = async (...as: UiAction[]) => {
    await act(async () => {
      for (const a of as) store.dispatch(a)
      await t.renderOnce()
    })
  }
  const frame = async () => {
    await act(async () => {
      await t.renderOnce()
    })
    return t.captureCharFrame()
  }
  const keys = async (f: (m: T["mockInput"]) => void | Promise<void>) => {
    await act(async () => {
      await f(t.mockInput)
      await t.renderOnce()
    })
  }
  /** Renderiza y espera (10 ms por vuelta) hasta que se cumpla `pred` o se acaben las vueltas. */
  const until = async (pred: () => boolean | Promise<boolean>, rounds = 100) => {
    for (let i = 0; i < rounds && !(await pred()); i++) {
      await act(async () => {
        await t.renderOnce()
        await Bun.sleep(10)
      })
    }
  }
  /** Espera a que el cuadro contenga `s` (para lo que llega por promesas, como la lista de archivos). */
  const frameWith = async (s: string) => {
    let f = ""
    await until(async () => (f = await frame()).includes(s), 50)
    return f
  }
  /** Los spans del último cuadro (texto con fg/bg/atributos). */
  const spans = async () => {
    await frame()
    return t.captureSpans().lines.flatMap((l) => l.spans)
  }
  return { store, t, log, send, frame, keys, until, frameWith, spans, actions }
}

const hex = (c: { toInts(): number[] }) => "#" + c.toInts().slice(0, 3).map((v) => v.toString(16).padStart(2, "0")).join("")

/** La entrada visible: lo que hay después de "› " (sin el borde derecho). */
function inputLine(f: string): string {
  return (/› (.*)/.exec(f)?.[1] ?? "").replace(/│\s*$/, "").trim()
}

/** Una conversación con pensamiento, Markdown, una edición con diff, un comando fallido y un aviso. */
function conversation(): UiAction[] {
  const raw = "<think>\nplan the edit\n</think>\n\nDone, **one** change."
  const diff = unifiedDiff("a.txt", "old line\n", "new line\n")
  return [
    { type: "user", id: "u1", text: "fix a.txt" },
    { type: "assistant-start", id: "a1", think: true },
    { type: "assistant-delta", id: "a1", raw, tokens: 12, tokPerSec: 11.5 },
    { type: "assistant-end", id: "a1", parsed: parseAssistant(raw, true), reason: "eos", tokens: 12, ms: 1000 },
    { type: "tool-start", id: "t1", name: "edit_file", icon: "✎", summary: "a.txt", args: {} },
    { type: "tool-end", id: "t1", ok: true, denied: false, output: "Edited a.txt", display: { kind: "diff", path: "a.txt", diff }, durationMs: 42 },
    { type: "tool-start", id: "t2", name: "bash", icon: "❯", summary: "make test", args: {} },
    { type: "tool-end", id: "t2", ok: false, denied: false, output: "l1\nl2\nl3\nl4\nl5\nl6\n[exit code 2]", durationMs: 1500 },
    { type: "notice", level: "warn", text: "Context 82% full." },
  ]
}

describe("pure helpers", () => {
  test("context bar: ok below 60 %, warn below 85 %, err from 85 %", () => {
    expect(contextBar(0, 100)).toEqual({ bar: "▱".repeat(10), pct: 0, level: "ok" })
    expect(contextBar(59, 100).level).toBe("ok")
    expect(contextBar(60, 100).level).toBe("warn")
    expect(contextBar(84, 100).level).toBe("warn")
    expect(contextBar(85, 100).level).toBe("err")
    expect(contextBar(96, 100)).toMatchObject({ bar: "▰".repeat(10), level: "err" })
    expect(contextBar(5, 0)).toMatchObject({ pct: 0, level: "ok" })
    expect(contextBar(NaN, 100).bar).toBe("▱".repeat(10))
  })
  test("progress bar", () => {
    expect(progressBar(500, 1000, 0)).toEqual({ bar: "█".repeat(20) + "░".repeat(20), label: "50%" })
    expect(progressBar(5000, 1000, 0).label).toBe("99%")
    expect(progressBar(0, 0, 3).bar.length).toBe(40)
    expect(progressBar(-50, 1000, 0).label).toBe("0%")
  })
  test("shortPath", () => {
    expect(shortPath("/home/u/proj", "/home/u")).toBe("~/proj")
    expect(shortPath("/home/u", "/home/u")).toBe("~")
    expect(shortPath("/home/user2", "/home/u")).toBe("/home/user2")
    expect(shortPath("/etc", "/home/u")).toBe("/etc")
  })
  test("tool status colors and collapsed output", () => {
    const t = THEMES["tokyo-night"]
    expect([statusColor(t, "ok"), statusColor(t, "error"), statusColor(t, "denied"), statusColor(t, "skipped"), statusColor(t, "running")]).toEqual([t.ok, t.err, t.warn, t.muted, t.accent])
    expect(preview("a\nb", false)).toEqual({ text: "a\nb", hidden: 0 })
    expect(preview("1\n2\n3\n4\n5\n6", false)).toEqual({ text: "1\n2\n3\n4", hidden: 2 })
    expect(preview("1\n2\n3\n4\n5\n6", true).hidden).toBe(0)
  })
  test("permission choices and preview rows", () => {
    expect(CHOICES.map((c) => c.label("bash:npm test"))).toEqual(["Allow once", 'Always allow "npm test" this session', "Deny (esc)"])
    expect(CHOICES[1]!.label("bash=rm -rf build")).toBe("Always allow this exact command this session")
    expect(CHOICES[1]!.label("edit_file")).toBe("Always allow edit_file this session")
    expect(previewRows({ kind: "command", command: "a\nb", cwd: "/" })).toBe(3)
    // la ruta y las dos líneas del hunk (el "@@" no se dibuja)
    expect(previewRows({ kind: "diff", path: "a", diff: unifiedDiff("a", "x\n", "y\n") })).toBe(3)
    expect(previewRows({ kind: "diff", path: "a", diff: unifiedDiff("a", "x\n", "y\n"), note: "(line endings CRLF→LF)" })).toBe(4)
  })
  test("suggestions: commands, mentions and nothing", () => {
    expect(suggestionsFor("/th", []).items.map((s) => s.value)).toEqual(["/think", "/theme"])
    expect(suggestionsFor("/theme dracula", []).kind).toBeNull()
    expect(suggestionsFor("/etc/passwd", [])).toMatchObject({ kind: "command", items: [] })
    expect(suggestionsFor("look at @ma", ["src/main.tsx"]).items).toEqual([{ label: "@src/main.tsx", detail: "", value: "src/main.tsx" }])
    expect(suggestionsFor("look at @ma", []).kind).toBe("mention")
    expect(suggestionsFor("hello", ["x"])).toEqual({ kind: null, items: [] })
  })
})

describe("shared animation clock", () => {
  test("Ticker: the rate is the highest one asked for; releasing twice is harmless", () => {
    const tk = new Ticker()
    let changes = 0
    tk.subscribeRate(() => changes++)
    expect(tk.rate()).toBe(0)
    const a = tk.acquire(12)
    const b = tk.acquire(2)
    const c = tk.acquire(12)
    expect(tk.rate()).toBe(12)
    a()
    a()
    expect(tk.rate()).toBe(12)
    c()
    expect(tk.rate()).toBe(2)
    b()
    expect(tk.rate()).toBe(0)
    expect(changes).toBe(3) // 0→12, 12→2, 2→0
  })

  test("with animations on, spinners move and stop when the work ends", async () => {
    const store = new UiStore(initialState({ cwd: "/p", model: "m", theme: "tokyo-night", think: true, expectedLoadMs: 0, now: 0 }))
    store.dispatch({ type: "ready", ctx: 1000 })
    store.dispatch({ type: "tool-start", id: "t1", name: "bash", icon: "❯", summary: "sleep 1", args: {} })
    store.dispatch({ type: "tool-status", id: "t1", status: "running" })
    const t = await testRender(<App store={store} actions={fakeActions().actions} />, { width: 80, height: 20, exitOnCtrlC: false })
    open.push(t)
    const seen = new Set<string>()
    for (let i = 0; i < 40 && seen.size < 3; i++) {
      await act(async () => {
        await t.renderOnce()
        await Bun.sleep(25)
      })
      const m = /([⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]) \d+ms/.exec(t.captureCharFrame())
      if (m) seen.add(m[1]!)
    }
    expect(seen.size).toBeGreaterThanOrEqual(3)
    await act(async () => {
      store.dispatch({ type: "tool-end", id: "t1", ok: true, denied: false, output: "", durationMs: 1000 })
      await t.renderOnce()
    })
    expect(t.captureCharFrame()).toContain("✓ 1.0s")
  })
})

describe("splash", () => {
  test("while the model loads, and when the engine fails", async () => {
    const store = new UiStore(
      initialState({ cwd: "/p", model: "qwen3-30b-a3b-q4km", theme: "tokyo-night", think: true, expectedLoadMs: 40000, engine: "engine 34 KB · 8 threads · ctx 32,768", now: Date.now() }),
    )
    store.dispatch({ type: "loading-line", line: "precarga 25%" })
    const t = await testRender(<App store={store} actions={fakeActions().actions} animate={false} />, { width: 100, height: 30, exitOnCtrlC: false })
    open.push(t)
    await t.renderOnce()
    const f = t.captureCharFrame()
    expect(f).toContain("██████╗") // logo en bloques
    expect(f).toContain("engine 34 KB · 8 threads · ctx 32,768")
    expect(f).toContain("loading qwen3-30b-a3b-q4km into memory")
    expect(f).toContain("/ ~40 s")
    expect(f).toContain("precarga 25%")
    await act(async () => {
      store.dispatch({ type: "failed", error: "engine exited (code 1): no existe el modelo" })
      await t.renderOnce()
    })
    const g = t.captureCharFrame()
    expect(g).toContain("the engine did not start")
    expect(g).toContain("no existe el modelo")
  })

  test("a narrow terminal gets a smaller logo instead of a cut one", async () => {
    const store = new UiStore(initialState({ cwd: "/p", model: "m", theme: "dracula", think: true, expectedLoadMs: 0, now: Date.now() }))
    const t = await testRender(<App store={store} actions={fakeActions().actions} animate={false} />, { width: 50, height: 20, exitOnCtrlC: false })
    open.push(t)
    await t.renderOnce()
    const f = t.captureCharFrame()
    expect(f).not.toContain("██████╗")
    expect(f).toContain("loading m into memory")
  })
})

describe("TUI components", () => {
  test("header: cwd, model, context meter, tok/s and think mode", async () => {
    const m = await mount()
    await m.send({ type: "context", pos: 27000, ctx: 32768 })
    const f = await m.frame()
    expect(f).toContain("◆ chimp")
    expect(f).toContain(shortPath("/home/u/proj"))
    expect(f).toContain("qwen3-30b-a3b-q4km")
    expect(f).toContain("27.0k/32.8k ▰▰▰▰▰▰▰▰▱▱ 82% /compact")
    expect(f).toContain("● think")
    // bajo el nivel ámbar no hay "/compact"
    await m.send({ type: "context", pos: 1000, ctx: 32768 })
    expect((await m.frame()).split("\n")[0]).not.toContain("/compact")
    await m.send({ type: "set-think", think: false })
    expect(await m.frame()).toContain("○ no_think")
  })

  test("transcript: user, collapsed thinking, Markdown, tool card with diff, notice", async () => {
    const m = await mount()
    await m.send(...conversation())
    const f = await m.frame()
    expect(f).toContain("┃ fix a.txt")
    expect(f).toContain("▸ thought")
    expect(f).toContain("12 tokens")
    expect(f).toContain("(ctrl+o)")
    expect(f).not.toContain("plan the edit")
    expect(f).toContain("Done, one change.")
    expect(f).toContain("✎ edit_file")
    expect(f).toContain("✓ 42ms")
    expect(f).toContain("+1 -1")
    expect(f).toContain("- old line")
    expect(f).toContain("+ new line")
    expect(f).toContain("✗ 1.5s")
    expect(f).toContain("… 3 more lines (ctrl+o)")
    expect(f).toContain("! Context 82% full.")
    expect(f).toContain("12.0 tok/s")
    await m.keys((k) => k.pressKey("o", { ctrl: true }))
    const g = await m.frame()
    expect(g).toContain("▾ thought")
    expect(g).toContain("plan the edit")
    expect(g).toContain("[exit code 2]")
  })

  test("live thinking shows a spinner line and the last lines", async () => {
    const m = await mount()
    await m.send(
      { type: "assistant-start", id: "a1", think: true },
      { type: "assistant-delta", id: "a1", raw: "<think>\nfirst\nsecond\nthird\nfourth", tokens: 5, tokPerSec: 9 },
    )
    const f = await m.frame()
    expect(f).toContain("thinking…")
    expect(f).toContain("fourth")
    expect(f).not.toContain("first")
  })

  test("streaming reply shows the cursor; a discarded reply disappears; turn-end stops it", async () => {
    const m = await mount()
    await m.send({ type: "assistant-start", id: "a1", think: false }, { type: "assistant-delta", id: "a1", raw: "Hello wor", tokens: 3, tokPerSec: 9 })
    let f = await m.frame()
    expect(f).toContain("Hello wor")
    expect(f).toContain("▍")
    await m.send({ type: "assistant-discard", id: "a1" })
    f = await m.frame()
    expect(f).not.toContain("Hello wor")
    await m.send({ type: "assistant-start", id: "a2", think: false }, { type: "assistant-delta", id: "a2", raw: "Again", tokens: 1, tokPerSec: 9 })
    await m.send({ type: "turn-end", reason: "error" })
    f = await m.frame()
    expect(f).toContain("Again")
    expect(f).not.toContain("▍")
  })

  test("why a reply stopped: interrupted, token limit, context full", async () => {
    const m = await mount()
    for (const [id, reason] of [["a1", "int"], ["a2", "limit"], ["a3", "ctx"]] as const) {
      await m.send(
        { type: "assistant-start", id, think: false },
        { type: "assistant-end", id, parsed: parseAssistant(`text ${id}`, false), reason, tokens: 3, ms: 10 },
      )
    }
    const f = await m.frame()
    expect(f).toContain("⏸ interrupted")
    expect(f).toContain("token limit reached")
    expect(f).toContain("context full")
  })

  test("tool cards: pending, asking, running, denied and skipped look different", async () => {
    const m = await mount(100, 40)
    await m.send(
      { type: "tool-start", id: "t1", name: "bash", icon: "❯", summary: "ls", args: {} },
      { type: "tool-start", id: "t2", name: "bash", icon: "❯", summary: "rm x", args: {} },
      { type: "tool-status", id: "t2", status: "asking" },
      { type: "tool-start", id: "t3", name: "write_file", icon: "✎", summary: "b.txt", args: {} },
      { type: "tool-end", id: "t3", ok: false, denied: true, output: "Error: the user denied this tool call.", durationMs: 0, waitMs: 900 },
      { type: "tool-start", id: "t4", name: "read_file", icon: "·", summary: "c.txt", args: {} },
      { type: "tool-end", id: "t4", ok: false, denied: false, skipped: true, output: "skipped", durationMs: 0 },
      { type: "tool-start", id: "t5", name: "read_file", icon: "·", summary: "d.txt", args: {} },
      { type: "tool-end", id: "t5", ok: true, denied: false, output: "1\n2\n3\n4\n5\n6\n7\n8", durationMs: 3 },
    )
    const f = await m.frame()
    expect(f).toContain("? needs permission")
    expect(f).toContain("⊘ denied")
    expect(f).toContain("↷ skipped")
    expect(f).not.toContain("✗ skipped")
    // las lecturas correctas son una línea sin caja
    expect(f).toContain("✓ · read_file  d.txt · 8 lines · 3ms")
    expect(f.split("\n").find((l) => l.includes("d.txt"))).not.toContain("│")
    await m.send({ type: "tool-status", id: "t1", status: "running" })
    expect(await m.frame()).toMatch(/⠋ \d+ms/)
  })

  test("the cache notice shows while the engine cache must be rebuilt", async () => {
    const m = await mount()
    await m.send({ type: "cache", valid: false })
    expect(await m.frame()).toContain("cache rebuilt on the next message")
    await m.send({ type: "cache", valid: true })
    expect(await m.frame()).not.toContain("cache rebuilt on the next message")
  })

  test("permission dialog: keys answer it", async () => {
    const m = await mount()
    await m.send({
      type: "permission",
      request: { id: "t1", tool: "bash", icon: "❯", summary: "rm -rf build", preview: { kind: "command", command: "rm -rf build", cwd: "/home/u/proj" }, rule: "bash:rm" },
    })
    const f = await m.frame()
    expect(f).toContain("Allow bash?")
    expect(f).toContain("$ rm -rf build")
    expect(f).toContain('[a] Always allow "rm" this session')
    await m.keys((k) => k.pressKey("a"))
    expect(m.log.answers).toEqual(["session"])
    // el diálogo sigue montado (el controlador real lo quita): → → Enter elige "deny"
    await m.keys((k) => k.pressArrow("right"))
    await m.keys((k) => k.pressArrow("right"))
    await m.keys((k) => k.pressEnter())
    expect(m.log.answers).toEqual(["session", "deny"])
  })

  test("permission dialog: diff with its note; closing it (abort) gives the input back", async () => {
    const m = await mount()
    const req: PermissionRequest = {
      id: "t1",
      tool: "edit_file",
      icon: "✎",
      summary: "a.txt",
      preview: { kind: "diff", path: "a.txt", diff: unifiedDiff("a.txt", "old\r\n", "new\n"), note: "(line endings CRLF→LF)" },
      note: "(line endings CRLF→LF)",
      rule: "edit_file",
    }
    await m.send({ type: "permission", request: req })
    let f = await m.frame()
    expect(f).toContain("Allow edit_file?")
    expect(f).toContain("a.txt")
    expect(f).toContain("(line endings CRLF→LF)")
    expect(f).toContain("[a] Always allow edit_file this session")
    // mientras el diálogo está abierto lo escrito no llega a la entrada
    await m.keys((k) => k.typeText("q"))
    // el controlador cierra el diálogo (p. ej. Esc abortó la pregunta)
    await m.send({ type: "permission", request: null })
    f = await m.frame()
    expect(f).not.toContain("Allow edit_file?")
    await m.keys((k) => k.typeText("hi"))
    await m.keys((k) => k.pressEnter())
    expect(m.log.submitted).toEqual(["hi"])
    expect(m.log.answers).toEqual([])
  })

  test("input: Enter submits, Ctrl+J adds a line, history with ↑", async () => {
    const m = await mount()
    await m.keys((k) => k.typeText("first"))
    await m.keys((k) => k.pressEnter())
    await m.keys((k) => k.typeText("a"))
    await m.keys((k) => k.pressKey("j", { ctrl: true }))
    await m.keys((k) => k.typeText("b"))
    await m.keys((k) => k.pressEnter())
    expect(m.log.submitted).toEqual(["first", "a\nb"])
    // ↑ trae "a\nb" con el cursor al final; ↑ sube a su primera línea; ↑ trae "first"
    await m.keys((k) => k.pressArrow("up"))
    expect(await m.frame()).toContain("› a")
    await m.keys((k) => k.pressArrow("up"))
    await m.keys((k) => k.pressArrow("up"))
    expect(await m.frame()).toContain("› first")
  })

  test("command palette: / lists commands, Tab completes, Enter runs the selection", async () => {
    const m = await mount()
    await m.keys((k) => k.typeText("/"))
    let f = await m.frame()
    expect(f).toContain("/help")
    expect(f).toContain("Show the commands and keys")
    expect(f).toContain("/resume [id]")
    await m.keys((k) => k.typeText("th"))
    f = await m.frame()
    expect(f).toContain("/think")
    expect(f).toContain("/theme [name]")
    expect(f).not.toContain("Show the commands and keys")
    await m.keys((k) => k.pressArrow("down"))
    await m.keys((k) => k.pressTab())
    expect(await m.frame()).toContain("› /theme ")
    await m.keys((k) => k.typeText("dracula"))
    await m.keys((k) => k.pressEnter())
    await m.keys((k) => k.typeText("/no"))
    await m.keys((k) => k.pressEnter())
    expect(m.log.submitted).toEqual(["/theme dracula", "/no_think"])
  })

  test("unknown commands are flagged before sending", async () => {
    const m = await mount()
    await m.keys((k) => k.typeText("/frobnicate"))
    expect(await m.frame()).toContain("unknown command /frobnicate")
  })

  test("@ mentions: ranked files, partial list, Tab inserts (quoted when it has spaces)", async () => {
    const m = await mount(100, 36, { partial: true })
    await m.keys((k) => k.typeText("look at @ma"))
    let f = await m.frameWith("@src/main.tsx")
    expect(f).toContain("(partial list)")
    expect(m.log.queries).toContain("ma")
    await m.keys((k) => k.pressTab())
    expect(await m.frame()).toContain("› look at @src/main.tsx")
    await m.keys((k) => k.typeText("and "))
    // tras el espacio ya no hay mención abierta: sin lista
    expect(await m.frame()).not.toContain("(partial list)")
    await m.keys((k) => k.typeText('@"my'))
    f = await m.frameWith("@my dir/a b.txt")
    await m.keys((k) => k.pressEnter())
    expect(await m.frame()).toContain('@"my dir/a b.txt"')
    expect(m.log.submitted).toEqual([])
  })

  test("Esc interrupts only while busy and not while a list is open; Ctrl+C twice exits", async () => {
    const m = await mount()
    // Esc llega con retraso: el lector de teclas espera por si es el inicio de una secuencia
    await m.keys((k) => k.pressEscape())
    await m.until(() => false, 15)
    expect(m.log.interrupts).toBe(0)
    await m.send({ type: "status", status: "generating" })
    expect(await m.frame()).toContain("generating")
    await m.keys((k) => k.typeText("/"))
    await m.keys((k) => k.pressEscape())
    await m.until(() => false, 15)
    expect(m.log.interrupts).toBe(0)
    expect(await m.frame()).not.toContain("Show the commands and keys")
    await m.keys((k) => k.pressBackspace())
    await m.keys((k) => k.pressEscape())
    await m.until(() => m.log.interrupts === 1)
    expect(m.log.interrupts).toBe(1)
    await m.keys((k) => k.pressCtrlC())
    expect(await m.frame()).toContain("press Ctrl+C again to quit")
    await m.keys((k) => k.pressCtrlC())
    expect(m.log.exits).toBe(1)
  })

  test("PgUp / PgDn scroll the transcript; new text keeps it at the bottom", async () => {
    const m = await mount(80, 24)
    await m.send(...Array.from({ length: 30 }, (_, i): UiAction => ({ type: "notice", level: "info", text: `note number ${i}` })))
    let f = await m.frame()
    expect(f).toContain("note number 29")
    expect(f).not.toContain("note number 10 ")
    await m.keys((k) => k.pressKey("\x1b[5~"))
    f = await m.frame()
    expect(f).not.toContain("note number 29")
    expect(f).not.toContain("note number 0\n")
    for (let i = 0; i < 4; i++) await m.keys((k) => k.pressKey("\x1b[5~"))
    expect(await m.frame()).toContain("note number 0 ")
    for (let i = 0; i < 6; i++) await m.keys((k) => k.pressKey("\x1b[6~"))
    f = await m.frame()
    expect(f).toContain("note number 29")
  })

  test("colors come from the theme: meter level, diff backgrounds, error card", async () => {
    const m = await mount()
    await m.send({ type: "context", pos: 27000, ctx: 32768 }, ...conversation())
    await m.frame()
    const th = THEMES["tokyo-night"]
    const hex = (c: { toInts(): number[] }) => "#" + c.toInts().slice(0, 3).map((v) => v.toString(16).padStart(2, "0")).join("")
    const spans = m.t.captureSpans().lines.flatMap((l) => l.spans)
    const find = (pred: (text: string) => boolean) => spans.find((s) => pred(s.text))
    // 82 %: ámbar
    expect(hex(find((x) => x.includes("▰▰▰"))!.fg)).toBe(th.warn)
    // las líneas del diff llevan el fondo de agregado / quitado del tema
    expect(spans.some((s) => s.text.includes("new line") && hex(s.bg) === th.addBg)).toBe(true)
    expect(spans.some((s) => s.text.includes("old line") && hex(s.bg) === th.removeBg)).toBe(true)
    // la tarjeta que falló muestra su estado en rojo
    expect(hex(find((x) => x.includes("✗ 1.5s"))!.fg)).toBe(th.err)
    // con 90 % el medidor pasa a rojo
    await m.send({ type: "context", pos: 29500, ctx: 32768 })
    await m.frame()
    const after = m.t.captureSpans().lines.flatMap((l) => l.spans)
    expect(hex(after.find((s) => s.text.includes("▰▰▰"))!.fg)).toBe(th.err)
  })

  test("80x24: everything fits (header, transcript, input, footer)", async () => {
    const m = await mount(80, 24)
    await m.send({ type: "context", pos: 27000, ctx: 32768 }, ...conversation())
    const f = await m.frame()
    const lines = f.split("\n")
    expect(lines[0]).toContain("◆ chimp")
    expect(lines[0]).toContain("82%")
    expect(lines[0]).toContain("● think")
    expect(f).toContain("! Context 82% full.")
    expect(f).toContain("Ask chimp anything")
    expect(lines.findLast((l) => l.trim() !== "")).toContain("ready")
    // con el diálogo de permiso abierto sigue cabiendo
    await m.send({
      type: "permission",
      request: {
        id: "t9",
        tool: "edit_file",
        icon: "✎",
        summary: "big.txt",
        preview: { kind: "diff", path: "big.txt", diff: unifiedDiff("big.txt", "", Array.from({ length: 40 }, (_, i) => `line ${i}`).join("\n") + "\n") },
        rule: "edit_file",
      },
    })
    const g = await m.frame()
    expect(g.split("\n")[0]).toContain("◆ chimp")
    expect(g).toContain("Allow edit_file?")
    expect(g).toContain("[n] Deny (esc)")
  })
})

const bashReq: PermissionRequest = {
  id: "t1",
  tool: "bash",
  icon: "❯",
  summary: "rm -rf build",
  preview: { kind: "command", command: "rm -rf build", cwd: "/home/u/proj" },
  rule: "bash:rm",
}

function bigDiffReq(lines: number): PermissionRequest {
  const body = Array.from({ length: lines }, (_, i) => `line ${i}`).join("\n") + "\n"
  return { id: "t9", tool: "edit_file", icon: "✎", summary: "big.txt", rule: "edit_file", preview: { kind: "diff", path: "big.txt", diff: unifiedDiff("big.txt", "", body) } }
}

describe("text helpers", () => {
  test("cut, wrap and tail by terminal cells (CJK takes two)", () => {
    expect(cutLine("abcdef", 4)).toBe("abc…")
    expect(cutLine("short", 10)).toBe("short")
    expect(cutLine("名前名前", 5)).toBe("名前…")
    expect(cutLine("a\tb", 10)).toBe("a   b")
    expect(hardWrap("名".repeat(5), 4)).toEqual(["名名", "名名", "名"])
    expect(visualRows("名".repeat(10), 10)).toBe(2)
    expect(visualRows("a\n\nb", 10)).toBe(3)
    // corte por palabras: "my unsent draft" se queda en su fila y la palabra larga baja y se parte
    expect(visualRows("my unsent draft " + "x".repeat(110), 52)).toBe(4)
    expect(visualRows("aaa bbb ccc", 7)).toBe(2)
    expect(tailRows("one\n\ntwo\n" + "x".repeat(25), 10, 3)).toBe("x".repeat(10) + "\n" + "x".repeat(10) + "\n" + "x".repeat(5))
    expect(tailRows("a\nb", 10, 3)).toBe("a\nb")
  })
  test("fmtElapsed: whole seconds", () => {
    expect([fmtElapsed(0), fmtElapsed(12345), fmtElapsed(75000), fmtElapsed(3725000), fmtElapsed(NaN)]).toEqual(["0s", "12s", "1m15s", "1h2m", "0s"])
  })
  test("progress label with the model size", () => {
    expect(progressBar(4200, 10000, 0, 18.6e9).label).toBe("42% · ~7.8 / 18.6 GB")
    expect(progressBar(4200, 10000, 0).label).toBe("42%")
  })
})

describe("contrast", () => {
  test("every text color reads on every background of every theme", () => {
    const bad: string[] = []
    const need = (th: string, what: string, fg: string, bg: string, min: number) => {
      const r = contrast(fg, bg)
      if (r < min) bad.push(`${th}: ${what} ${fg} on ${bg} = ${r.toFixed(2)} < ${min}`)
    }
    for (const th of Object.values(THEMES)) {
      for (const [bgName, bg] of [["bg", th.bg], ["panel", th.panel]] as const) {
        need(th.name, `fg/${bgName}`, th.fg, bg, 4.5)
        need(th.name, `muted/${bgName}`, th.muted, bg, 4.5)
        for (const k of ["ok", "accent", "warn", "hl", "err"] as const) need(th.name, `${k}/${bgName}`, th[k], bg, 3)
      }
      // la burbuja del usuario: su texto (fg) y la línea de adjuntos (hl)
      need(th.name, "fg/userBg", th.fg, th.userBg, 4.5)
      need(th.name, "hl/userBg", th.hl, th.userBg, 3)
      expect(th.userBg).toBe(mix(th.bg, th.accent, 0.07))
      // el texto tenue (sin DIM): ≥ 3:1 donde se usa
      need(th.name, "faint/bg", th.faint, th.bg, 3)
      need(th.name, "faint/panel", th.faint, th.panel, 3)
      // fila elegida de la paleta y del diálogo
      for (const k of ["fg", "accent", "warn"] as const) need(th.name, `${k}/selBg`, th[k], th.selBg, 3)
      // líneas del diff
      need(th.name, "fg/addBg", th.fg, th.addBg, 4.5)
      need(th.name, "fg/removeBg", th.fg, th.removeBg, 4.5)
      expect(th.faint).toBe(mix(th.muted, th.bg, 0.25))
    }
    expect(bad).toEqual([])
  })

  test("no text is drawn in the border color or with the DIM attribute", async () => {
    for (const theme of Object.keys(THEMES) as ThemeName[]) {
      const m = await mount(120, 50, { theme })
      await m.send(
        { type: "context", pos: 27000, ctx: 32768 },
        ...conversation(),
        { type: "status", status: "generating" },
        { type: "assistant-start", id: "a9", think: true },
        { type: "assistant-delta", id: "a9", raw: "<think>\nhmm, let me see", tokens: 4, tokPerSec: 10 },
      )
      const check = async () => {
        for (const s of await m.spans()) {
          if (!/[A-Za-z0-9]/.test(s.text)) continue
          expect(`${theme} "${s.text.trim()}" ${hex(s.fg)}`).not.toBe(`${theme} "${s.text.trim()}" ${THEMES[theme].border}`)
          expect(s.attributes & TextAttributes.DIM).toBe(0)
        }
      }
      await check()
      await m.keys((k) => k.pressKey("o", { ctrl: true }))
      await check()
    }
    // el arranque: la línea de carga va en muted
    const store = new UiStore(initialState({ cwd: "/p", model: "m", theme: "tokyo-night", think: true, expectedLoadMs: 40000, modelBytes: 18.6e9, now: Date.now() }))
    store.dispatch({ type: "loading-line", line: "prefetch 3.1 GB" })
    const t = await testRender(<App store={store} actions={fakeActions().actions} animate={false} />, { width: 100, height: 30, exitOnCtrlC: false })
    open.push(t)
    await t.renderOnce()
    const sp = t.captureSpans().lines.flatMap((l) => l.spans)
    expect(hex(sp.find((s) => s.text.includes("prefetch 3.1 GB"))!.fg)).toBe(THEMES["tokyo-night"].muted)
    expect(t.captureCharFrame()).toContain("18.6 GB")
    // la barra se rellena con el degradado del logo (varios colores, empezando por el acento)
    const fill = sp.filter((s) => s.text.includes("█") && !/[╗║═╔╚╝]/.test(s.text))
    expect(new Set(fill.map((s) => hex(s.fg))).size).toBeGreaterThan(2)
  })
})

describe("fix round 1", () => {
  test("Esc with the / palette or @ list open never interrupts, even when App registered its keys first", async () => {
    // la app real arranca en el splash: App registra su teclado antes que InputBar (P1 del revisor)
    const m = await mount(100, 30, { readyFirst: false })
    await m.frame()
    await m.send({ type: "ready", ctx: 32768 }, { type: "status", status: "generating" })
    await m.keys((k) => k.typeText("/"))
    expect(await m.frame()).toContain("Show the commands and keys")
    await m.keys((k) => k.pressEscape())
    await m.until(() => false, 20)
    expect(m.log.interrupts).toBe(0)
    expect(await m.frame()).not.toContain("Show the commands and keys")
    await m.keys((k) => k.pressBackspace())
    await m.keys((k) => k.typeText("@READ"))
    await m.frameWith("@README.md")
    await m.keys((k) => k.pressEscape())
    await m.until(() => false, 20)
    expect(m.log.interrupts).toBe(0)
    // con la lista ya cerrada, Esc sí interrumpe
    await m.keys((k) => k.pressEscape())
    await m.until(() => m.log.interrupts === 1)
    expect(m.log.interrupts).toBe(1)
  })

  test("permission dialog: keys typed as it appears do not answer it; dim options until armed", async () => {
    const m = await mount(100, 36, { armMs: ARM_MS })
    await m.send({ type: "status", status: "asking" }, { type: "permission", request: bashReq })
    await m.keys((k) => k.pressKey("y"))
    await m.keys((k) => k.pressEnter())
    await m.keys((k) => k.pressKey("a"))
    expect(m.log.answers).toEqual([])
    const th = THEMES["tokyo-night"]
    const yFg = async () => hex((await m.spans()).find((s) => s.text.includes("[y]"))!.fg)
    expect(await yFg()).toBe(th.faint)
    await m.until(async () => (await yFg()) !== th.faint, 100)
    expect(await yFg()).toBe(th.warn)
    // la opción elegida lleva el fondo de selección a todo lo ancho
    const row = m.t.captureSpans().lines.find((l) => l.spans.some((s) => s.text.includes("Allow once")))!
    const selCells = row.spans.filter((s) => hex(s.bg) === th.selBg).reduce((n, s) => n + s.width, 0)
    expect(selCells).toBeGreaterThanOrEqual(90)
    await m.keys((k) => k.pressKey("y"))
    expect(m.log.answers).toEqual(["once"])
  })

  test("permission preview scrolls with PgDn/PgUp (routed by App) and ↓/↑, with a hint of what is hidden", async () => {
    const m = await mount(100, 36)
    await m.send({ type: "permission", request: bigDiffReq(40) })
    let f = await m.frame()
    expect(f).not.toContain("line 39")
    const hidden = Number(/↓ (\d+) more lines · PgDn/.exec(f)?.[1])
    expect(hidden).toBeGreaterThan(0)
    await m.keys((k) => k.pressArrow("down"))
    expect(Number(/↓ (\d+) more lines/.exec(await m.frame())?.[1])).toBe(hidden - 1)
    for (let i = 0; i < 4; i++) await m.keys((k) => k.pressKey("\x1b[6~"))
    f = await m.frame()
    expect(f).toContain("line 39")
    expect(f).not.toContain("more lines · PgDn")
    expect(f).toContain("↑ PgUp to the top")
    for (let i = 0; i < 4; i++) await m.keys((k) => k.pressKey("\x1b[5~"))
    f = await m.frame()
    expect(f).toContain("line 0")
    expect(f).toContain(`↓ ${hidden} more lines · PgDn`)
    // moverse no contesta nada
    expect(m.log.answers).toEqual([])
  })

  test("input history keeps the draft; ↑/↓ move inside wrapped text before switching entries", async () => {
    const m = await mount(60, 24)
    await m.keys((k) => k.typeText("first"))
    await m.keys((k) => k.pressEnter())
    await m.keys((k) => k.typeText("my unsent draft"))
    await m.keys((k) => k.pressArrow("up"))
    expect(inputLine(await m.frame())).toBe("first")
    await m.keys((k) => k.pressArrow("down"))
    expect(inputLine(await m.frame())).toBe("my unsent draft")
    // una línea larga ocupa varias filas: ↑ sube de fila; el historial solo desde la primera fila visual
    await m.keys((k) => k.typeText(" " + "x".repeat(110)))
    await m.keys((k) => k.pressArrow("up"))
    let f = await m.frame()
    expect(f).not.toContain("› first")
    expect(f).toContain("my unsent draft")
    for (let i = 0; i < 5 && !(await m.frame()).includes("› first"); i++) await m.keys((k) => k.pressArrow("up"))
    expect(await m.frame()).toContain("› first")
    await m.keys((k) => k.pressArrow("down"))
    f = await m.frame()
    expect(f).toContain("my unsent draft")
    expect(f).toContain("xxxxxxxxxx")
    expect(m.log.submitted).toEqual(["first"])
  })

  test("history persists across sessions through InputActions.history", async () => {
    const path = join(tempDir(), "chimp", "history")
    const m1 = await mount(80, 24, { history: new HistoryFile(path) })
    await m1.keys((k) => k.typeText("from yesterday"))
    await m1.keys((k) => k.pressEnter())
    await m1.t.dispose()
    open = open.filter((x) => x !== m1.t)
    const m2 = await mount(80, 24, { history: new HistoryFile(path) })
    await m2.keys((k) => k.pressArrow("up"))
    expect(inputLine(await m2.frame())).toBe("from yesterday")
  })

  test("collapsed tool output and live thinking have a bounded height", async () => {
    const m = await mount(100, 60)
    await m.send(
      { type: "tool-start", id: "t1", name: "bash", icon: "❯", summary: "cat dist/bundle.min.js", args: {} },
      { type: "tool-end", id: "t1", ok: true, denied: false, output: "var a=1;".repeat(800), durationMs: 5 },
      { type: "tool-start", id: "t2", name: "bash", icon: "❯", summary: "cat wide.txt", args: {} },
      { type: "tool-end", id: "t2", ok: false, denied: false, output: Array.from({ length: 10 }, () => "y".repeat(300)).join("\n"), durationMs: 5 },
    )
    let f = await m.frame()
    // una línea de 6400 caracteres: una fila cortada con "…" (el revisor midió 53)
    const one = f.split("\n").filter((l) => l.includes("var a=1"))
    expect(one.length).toBe(1)
    expect(one[0]).toContain("…")
    // 10 líneas de 300: 4 filas y el aviso
    expect(f.split("\n").filter((l) => l.includes("yyyyyyyy")).length).toBe(4)
    expect(f).toContain("… 6 more lines (ctrl+o)")
    await m.send(
      { type: "assistant-start", id: "a1", think: true },
      { type: "assistant-delta", id: "a1", raw: "<think>\n" + "I think that this is a long reasoning sentence. ".repeat(60), tokens: 600, tokPerSec: 12 },
    )
    f = await m.frame()
    const lines = f.split("\n")
    const head = lines.findIndex((l) => l.includes("thinking…"))
    const body: string[] = []
    for (let i = head + 1; i < lines.length && lines[i]!.trimStart().startsWith("│"); i++) body.push(lines[i]!)
    // la cola del razonamiento (no el principio) en 3 filas visuales como máximo (el revisor midió 30)
    expect(body.length).toBeGreaterThanOrEqual(1)
    expect(body.length).toBeLessThanOrEqual(3)
    expect(body.at(-1)).toContain("sentence.")
  })

  test("a huge transcript draws only the last items; PgUp at the top brings the earlier ones", async () => {
    const m = await mount(80, 24, { windowItems: 10 })
    await m.send(...Array.from({ length: 25 }, (_, i): UiAction => ({ type: "notice", level: "info", text: `note ${i}.` })))
    expect(await m.frame()).toContain("note 24.")
    await m.until(async () => {
      await m.keys((k) => k.pressKey("\x1b[5~"))
      return (await m.frame()).includes("↑ 15 earlier messages (PgUp)")
    }, 20)
    let f = await m.frame()
    expect(f).toContain("↑ 15 earlier messages (PgUp)")
    expect(f).toContain("note 15.")
    expect(f).not.toContain("note 14.")
    await m.until(async () => {
      await m.keys((k) => k.pressKey("\x1b[5~"))
      return (await m.frame()).includes("note 0.")
    }, 30)
    f = await m.frame()
    expect(f).toContain("note 0.")
    expect(f).not.toContain("earlier message")
  })

  test("status row above the input (not in the footer): generating, permission, compacting", async () => {
    const m = await mount(100, 30)
    const above = async () => {
      const lines = (await m.frame()).split("\n")
      const input = lines.findIndex((l) => l.includes("› "))
      return { row: (lines[input - 2] ?? "").trimEnd(), footer: lines.findLast((l) => l.trim() !== "") ?? "" }
    }
    expect((await above()).row).not.toMatch(/generating|esc to interrupt/)
    await m.send({ type: "status", status: "generating" }, { type: "queue", queued: ["x"] })
    let r = await above()
    expect(r.row).toMatch(/⠋ generating · \d+s · 1 queued · esc to interrupt/)
    expect(r.footer).not.toContain("generating")
    await m.send({ type: "queue", queued: [] }, { type: "status", status: "compacting" })
    r = await above()
    expect(r.row).toMatch(/⠋ compacting… · \d+s$/)
    await m.send({ type: "status", status: "asking" }, { type: "permission", request: bashReq })
    const f = await m.frame()
    const lines = f.split("\n")
    expect(lines[lines.findIndex((l) => l.includes("Allow bash?")) - 1]).toContain("? waiting for your permission")
    await m.send({ type: "permission", request: null }, { type: "status", status: "idle" })
    r = await above()
    expect(r.row).not.toContain("waiting")
    expect(r.footer).toContain("ready")
  })

  test("a finished card's border fades from its status color to the border color (shared clock)", async () => {
    const m = await mount(80, 20, { animate: true })
    const th = THEMES["tokyo-night"]
    await m.send({ type: "tool-start", id: "t1", name: "bash", icon: "❯", summary: "make", args: {} }, { type: "tool-status", id: "t1", status: "running" })
    await m.send({ type: "tool-end", id: "t1", ok: true, denied: false, output: "done", durationMs: 900 })
    const seen: string[] = []
    for (let i = 0; i < 60; i++) {
      await act(async () => {
        await m.t.renderOnce()
        await Bun.sleep(15)
      })
      const corner = m.t.captureSpans().lines.flatMap((l) => l.spans).find((s) => s.text.startsWith("╭"))
      const c = corner ? hex(corner.fg) : ""
      if (c && seen.at(-1) !== c) seen.push(c)
      if (seen.length > 1 && c === th.border) break
    }
    expect(seen[0]).not.toBe(th.border)
    expect(seen.at(-1)).toBe(th.border)
    // al menos un color intermedio entre el del estado y el del borde
    expect(seen.length).toBeGreaterThanOrEqual(3)
  })

  test("successful reads are one line (Ctrl+O shows the card); reads in a row stack without blank lines", async () => {
    const m = await mount(100, 30)
    await m.send(
      { type: "tool-start", id: "t1", name: "grep", icon: "⌕", summary: "toBe\\(3\\) in test/", args: {} },
      { type: "tool-end", id: "t1", ok: true, denied: false, output: "a\nb\nc\n", durationMs: 41 },
      { type: "assistant-start", id: "a2", think: false },
      { type: "assistant-end", id: "a2", parsed: parseAssistant('<tool_call>\n{"name":"read_file","arguments":{"path":"src/a.ts"}}\n</tool_call>', false), reason: "eos", tokens: 9, ms: 500 },
      { type: "tool-start", id: "t2", name: "read_file", icon: "◇", summary: "src/a.ts", args: {} },
      { type: "tool-end", id: "t2", ok: true, denied: false, output: "1\n2", durationMs: 3 },
    )
    let f = await m.frame()
    expect(f).toContain("✓ ⌕ grep  toBe\\(3\\) in test/ · 3 lines · 41ms")
    expect(f).not.toContain("─ ⌕ grep ─")
    const lines = f.split("\n")
    const i = lines.findIndex((l) => l.includes("⌕ grep"))
    expect(lines[i + 1]).toContain("✓ ◇ read_file  src/a.ts · 2 lines · 3ms")
    await m.keys((k) => k.pressKey("o", { ctrl: true }))
    f = await m.frame()
    expect(f).toContain("─ ⌕ grep ─")
    expect(f).toContain("✓ 41ms")
  })

  test("a reply that only calls a tool leaves no blank row", async () => {
    const m = await mount(80, 24)
    await m.send(
      { type: "user", id: "u", text: "hi" },
      { type: "assistant-start", id: "a", think: false },
      { type: "assistant-end", id: "a", parsed: parseAssistant('<tool_call>\n{"name":"bash","arguments":{"command":"ls"}}\n</tool_call>', false), reason: "eos", tokens: 20, ms: 900 },
      { type: "tool-start", id: "t", name: "bash", icon: "❯", summary: "ls", args: {} },
      { type: "tool-end", id: "t", ok: true, denied: false, output: "a\nb", durationMs: 4 },
    )
    const lines = (await m.frame()).split("\n")
    const u = lines.findIndex((l) => l.includes("┃ hi"))
    expect(lines[u + 1]!.trim()).toBe("")
    expect(lines[u + 2]).toContain("─ ❯ bash ─")
  })

  test("answer bullet, inline streaming cursor, prompt and user bubble colors", async () => {
    const m = await mount()
    await m.send({ type: "user", id: "u1", text: "hello there" }, { type: "assistant-start", id: "a1", think: false }, { type: "assistant-delta", id: "a1", raw: "Hello wor", tokens: 3, tokPerSec: 9 })
    const f = await m.frame()
    // el cursor va al final del texto, en la misma línea (no en una fila aparte que parpadea)
    expect(f).toContain("◆ Hello wor▍")
    const th = THEMES["tokyo-night"]
    const sp = await m.spans()
    expect(hex(sp.find((s) => s.text.trim() === "◆")!.fg)).toBe(th.accent)
    expect(hex(sp.find((s) => s.text.startsWith("›"))!.fg)).toBe(th.ok)
    expect(hex(sp.find((s) => s.text.includes("hello there"))!.bg)).toBe(th.userBg)
  })

  test("Ctrl+C exits once, however many times it is pressed", async () => {
    const m = await mount(80, 24, { readyFirst: false })
    for (let i = 0; i < 3; i++) await m.keys((k) => k.pressCtrlC())
    expect(m.log.exits).toBe(1)
    const r = await mount(80, 24)
    for (let i = 0; i < 4; i++) await r.keys((k) => k.pressCtrlC())
    expect(r.log.exits).toBe(1)
  })

  test("the input grows by display width (CJK takes two cells)", async () => {
    const m = await mount(100, 30)
    await m.keys((k) => k.typeText("名".repeat(60)))
    const f = await m.frame()
    expect([...f].filter((c) => c === "名").length).toBe(60)
  })

  test("60 columns: the shortest header and footer, think mode still visible", async () => {
    const m = await mount(60, 20)
    await m.send({ type: "context", pos: 27000, ctx: 32768 }, { type: "status", status: "generating" })
    const lines = (await m.frame()).split("\n")
    expect(lines[0]).toContain("● think")
    expect(lines[0]).toContain("82% /compact")
    expect(lines[0]).toContain("proj")
    expect(lines[0]).not.toContain("qwen3")
    expect(lines.findLast((l) => l.trim() !== "")).toContain("esc stop · ^o expand · /help")
    expect(lines.some((l) => /⠋ generating · \d+s$/.test(l.trim()))).toBe(true)
  })

  test("the scrollbar thumb shows only when the transcript is not at the bottom", async () => {
    const m = await mount(80, 24)
    await m.send(...Array.from({ length: 30 }, (_, i): UiAction => ({ type: "notice", level: "info", text: `note number ${i}` })))
    const border = THEMES["tokyo-night"].border
    const thumb = async () => (await m.spans()).filter((s) => /[█▄▀]/.test(s.text) && hex(s.fg) === border).length
    expect(await thumb()).toBe(0)
    await m.keys((k) => k.pressKey("\x1b[5~"))
    expect(await thumb()).toBeGreaterThan(0)
    for (let i = 0; i < 3; i++) await m.keys((k) => k.pressKey("\x1b[6~"))
    expect(await thumb()).toBe(0)
  })
})
