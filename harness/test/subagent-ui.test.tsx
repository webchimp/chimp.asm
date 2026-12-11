// SP6 parte C, Task 6: la tarjeta del subagente. Los eventos envueltos `{ type: "subagent", toolId, event }` arman
// `sub` en la tarjeta de la llamada task (tipo, modelo del hijo, pasos, herramienta en curso y la transcripción del hijo
// en su propia lista); los items del padre nunca cambian. La tarjeta muestra el avance en vivo y, con Ctrl+O, la
// transcripción del hijo sangrada debajo.
import { afterEach, describe, expect, test } from "bun:test"
import { testRender } from "@opentui/react/test-utils"
import { join } from "node:path"
import { act } from "react"
import type { AgentEvent } from "../src/agent/events"
import { parseAssistant } from "../src/agent/parse"
import { Catalog } from "../src/catalog/models-dev"
import { defaultConfig } from "../src/config"
import { createEgress } from "../src/net/egress"
import { ProviderSet } from "../src/providers/registry"
import { Secrets } from "../src/secrets"
import { subLine } from "../src/ui/components/ToolCard"
import { App, type AppActions } from "../src/ui/App"
import { initialState, reduce, UiStore, type Item, type UiAction, type UiState } from "../src/ui/state"
import { chunk, DONE, startFakeOpenAI, type FakeServer, type FakeStep } from "./fixtures/fake-openai"
import { tempDir } from "./helpers"
import { fakeClipboard, startUi, type UiRig } from "./ui-helpers"

type T = Awaited<ReturnType<typeof testRender>>
let open: T[] = []
let servers: FakeServer[] = []
let rigs: UiRig[] = []
afterEach(async () => {
  for (const t of open) await t.dispose()
  for (const r of rigs) await r.close()
  for (const s of servers) s.stop()
  open = []
  rigs = []
  servers = []
})

const base = (): UiState => reduce(initialState({ cwd: "/p", model: "m", theme: "tokyo-night", think: false, expectedLoadMs: 0, now: 0 }), { type: "ready", ctx: 32768 })
const run = (s: UiState, as: UiAction[]) => as.reduce(reduce, s)
const wrap = (event: AgentEvent, toolId = "t1"): UiAction => ({ type: "subagent", toolId, event })
const toolOf = (s: UiState, id: string) => s.items.find((it): it is Extract<Item, { kind: "tool" }> => it.kind === "tool" && it.id === id)

/** El turno del padre hasta la llamada task (id t1), con una respuesta a1 y una lectura r1 antes. */
const parentTurn: UiAction[] = [
  { type: "user", id: "u1", text: "what is in the readme?" },
  { type: "assistant-start", id: "a1", think: false },
  { type: "assistant-end", id: "a1", parsed: parseAssistant("Let me delegate.", false), reason: "stop", tokens: 3, ms: 10 },
  { type: "tool-start", id: "t1", name: "task", icon: "⑂", summary: "explore · look at the readme", args: { type: "explore", description: "look at the readme", prompt: "read it" } },
  { type: "tool-status", id: "t1", status: "running" },
  { type: "route", provider: "groq", model: "parent-model", reason: "auto", class: "heavy" },
  { type: "privacy", level: "any", seenBy: "groq" },
  { type: "context", pos: 100, ctx: 32768 },
]

/** El hijo: sus ids repiten los del padre (a1, t1) a propósito. */
const childStart: AgentEvent[] = [
  { type: "status", status: "generating" },
  { type: "route", provider: "openrouter", model: "child-model", reason: "auto", class: "heavy" },
  { type: "privacy", level: "any", seenBy: "openrouter" },
  { type: "context", pos: 9000, ctx: 131072 },
  { type: "assistant-start", id: "a1", think: false },
  { type: "assistant-delta", id: "a1", raw: "Reading the file", tokens: 3, tokPerSec: 99 },
  { type: "assistant-end", id: "a1", parsed: parseAssistant("Reading the file", false), reason: "stop", tokens: 3, ms: 10 },
  { type: "tool-start", id: "t1", name: "read_file", icon: "⌕", summary: "README.md", args: { path: "README.md" } },
  { type: "tool-status", id: "t1", status: "running" },
]
const childEnd: AgentEvent[] = [
  { type: "tool-end", id: "t1", ok: true, denied: false, output: "hello from the readme", durationMs: 5 },
  { type: "notice", level: "info", text: "child notice" },
  { type: "compacted", before: 10, after: 5, summary: "x" },
  { type: "assistant-start", id: "a2", think: false },
  { type: "assistant-end", id: "a2", parsed: parseAssistant("The readme says hello.", false), reason: "stop", tokens: 5, ms: 10 },
  { type: "status", status: "idle" },
  { type: "turn-end", reason: "done" },
]

describe("subagent card: the reducer", () => {
  test("wrapped child events build `sub` on the task card; the parent's items, header, context and status never change", () => {
    const parent = run(base(), parentTurn)
    const s1 = run(parent, childStart.map((e) => wrap(e)))
    // el padre: mismos items (salvo la tarjeta task), misma cabecera, mismo contexto, mismo estado
    expect(s1.items.filter((it) => it.id !== "t1")).toEqual(parent.items.filter((it) => it.id !== "t1"))
    expect(s1.items.length).toBe(parent.items.length)
    expect(s1.route).toEqual(parent.route)
    expect(s1.privacy).toEqual(parent.privacy)
    expect(s1.pos).toBe(100)
    expect(s1.ctx).toBe(32768)
    expect(s1.status).toBe(parent.status)
    expect(s1.tokPerSec).toBe(parent.tokPerSec)
    const card = toolOf(s1, "t1")!
    expect(card.name).toBe("task")
    expect(card.status).toBe("running")
    expect(card.sub).toMatchObject({ type: "explore", model: "openrouter · child-model", toolUses: 1, current: "read_file README.md", done: false })
    // la transcripción del hijo, en su propia lista (con sus ids repetidos)
    expect(card.sub!.items.map((it) => `${it.kind}:${it.id}`)).toEqual(["assistant:a1", "tool:t1"])
    expect(card.sub!.items[1]).toMatchObject({ kind: "tool", name: "read_file", status: "running" })

    const s2 = run(s1, childEnd.map((e) => wrap(e)))
    expect(s2.items.filter((it) => it.id !== "t1")).toEqual(parent.items.filter((it) => it.id !== "t1"))
    expect(s2.route).toEqual(parent.route)
    expect(s2.status).toBe(parent.status)
    const sub = toolOf(s2, "t1")!.sub!
    expect(sub.current).toBeUndefined()
    expect(sub.done).toBe(true)
    expect(sub.toolUses).toBe(1)
    // el turn-end del hijo no toca la tarjeta del padre (sigue corriendo hasta su tool-end)
    expect(toolOf(s2, "t1")!.status).toBe("running")
    expect(sub.items.map((it) => it.kind)).toEqual(["assistant", "tool", "notice", "assistant"])
    expect(sub.items[1]).toMatchObject({ kind: "tool", status: "ok", output: "hello from the readme" })
    expect(sub.items[3]).toMatchObject({ kind: "assistant", content: "The readme says hello.", streaming: false })

    // el tool-end del padre cierra la tarjeta y conserva `sub`
    const s3 = reduce(s2, { type: "tool-end", id: "t1", ok: true, denied: false, output: "The readme says hello.", durationMs: 900 })
    expect(toolOf(s3, "t1")).toMatchObject({ status: "ok", sub: { done: true, toolUses: 1 } })
  })

  test("the type comes from the summary; the sub is created by the first wrapped event; hooks and images go to the child's cards", () => {
    const s0 = run(base(), [{ type: "tool-start", id: "t9", name: "task", icon: "⑂", summary: "general · fix the bug", args: {} }])
    const s1 = reduce(s0, wrap({ type: "status", status: "generating" }, "t9"))
    expect(toolOf(s1, "t9")!.sub).toEqual({ type: "general", toolUses: 0, items: [], done: false })
    const s2 = run(s1, [
      wrap({ type: "tool-start", id: "c1", name: "edit_file", icon: "✎", summary: "a.ts", args: {} }, "t9"),
      wrap({ type: "hook-start", toolId: "c1", name: "fmt" }, "t9"),
      wrap({ type: "hook-end", toolId: "c1", name: "fmt", ok: true, ms: 3 }, "t9"),
      wrap({ type: "tool-start", id: "c2", name: "bash", icon: "$", summary: "bun test", args: {} }, "t9"),
    ])
    const sub = toolOf(s2, "t9")!.sub!
    expect(sub.toolUses).toBe(2)
    expect(sub.current).toBe("bash bun test")
    expect(sub.items[0]).toMatchObject({ id: "c1", hooks: [{ name: "fmt", ok: true, ms: 3 }] })
    expect(toolOf(s2, "t9")!.hooks).toBeUndefined()
    // un turn-end del hijo deja sus tarjetas activas como omitidas (nada gira) y marca done
    const s3 = reduce(s2, wrap({ type: "turn-end", reason: "interrupted" }, "t9"))
    const done = toolOf(s3, "t9")!.sub!
    expect(done.done).toBe(true)
    expect(done.items[1]).toMatchObject({ id: "c2", status: "skipped" })
    expect(toolOf(s3, "t9")!.status).toBe("pending")
  })

  test("an event for an unknown card (or a card that is not a tool) changes nothing; ignored events do not rebuild the card", () => {
    const s0 = run(base(), parentTurn)
    expect(reduce(s0, wrap({ type: "notice", level: "info", text: "x" }, "nope"))).toBe(s0)
    expect(reduce(s0, wrap({ type: "notice", level: "info", text: "x" }, "u1"))).toBe(s0)
    const s1 = reduce(s0, wrap({ type: "status", status: "generating" }))
    expect(reduce(s1, wrap({ type: "context", pos: 1, ctx: 2 }))).toBe(s1)
    expect(reduce(s1, wrap({ type: "quota", provider: "groq", text: "1 left" }))).toBe(s1)
  })

  test("a child provider-wait sets current to \"waiting · <provider>\"; the next tool-start or assistant-start clears it; untilMs 0 too", () => {
    const s0 = run(base(), parentTurn)
    const wait: AgentEvent = { type: "provider-wait", provider: "groq", model: "m", untilMs: 5000 }
    const s1 = reduce(s0, wrap(wait))
    expect(toolOf(s1, "t1")!.sub!.current).toBe("waiting · groq")
    // la espera no cuenta como llamada ni toca la transcripción
    expect(toolOf(s1, "t1")!.sub!.toolUses).toBe(0)
    const s2 = reduce(s1, wrap({ type: "tool-start", id: "c1", name: "read_file", icon: "⌕", summary: "a.ts", args: {} }))
    expect(toolOf(s2, "t1")!.sub!.current).toBe("read_file a.ts")
    const s3 = reduce(s1, wrap({ type: "assistant-start", id: "a9", think: false }))
    expect(toolOf(s3, "t1")!.sub!.current).toBeUndefined()
    const s4 = reduce(s1, wrap({ ...wait, untilMs: 0 }))
    expect(toolOf(s4, "t1")!.sub!.current).toBeUndefined()
    // un quota del hijo se ignora
    expect(reduce(s1, wrap({ type: "quota", provider: "groq", text: "1 left" }))).toBe(s1)
  })
})

describe("subLine", () => {
  const card = (sub: Partial<NonNullable<Extract<Item, { kind: "tool" }>["sub"]>>) =>
    ({ kind: "tool", id: "t1", name: "task", icon: "⑂", summary: "explore · x", status: "running", sub: { type: "explore", toolUses: 1, items: [], done: false, ...sub } }) as unknown as Extract<Item, { kind: "tool" }>

  test("singular and plural; a finished child shows the finished line even while the parent's card still runs", () => {
    expect(subLine(card({ current: "read_file a" }), true)).toEqual({ head: "⑂ explore · x", meta: " · 1 tool use · read_file a" })
    expect(subLine(card({ toolUses: 3 }), true).meta).toBe(" · 3 tool uses")
    expect(subLine(card({ done: true, toolUses: 2, current: "stale" }), true)).toEqual({ head: "explore · x", meta: " · 2 tool uses" })
  })
})

function fakeActions(): AppActions {
  return {
    submit: () => {},
    interrupt: () => {},
    answerPermission: () => {},
    answerChoice: () => {},
    pickModel: () => {},
    exit: async () => {},
    searchFiles: async () => ({ paths: [], partial: false }),
  }
}

async function mount(width = 120, height = 40) {
  const store = new UiStore(initialState({ cwd: "/home/u/proj", model: "m", theme: "tokyo-night", think: false, expectedLoadMs: 0, now: 0 }))
  store.dispatch({ type: "ready", ctx: 32768 })
  const t = await testRender(<App clipboard={fakeClipboard()} store={store} actions={fakeActions()} animate={false} permissionArmMs={0} />, { width, height, exitOnCtrlC: false })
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
  return { store, send, frame }
}

describe("subagent card: rendering", () => {
  test("running: ⑂ type · description · child model · tool uses · current tool; the child's text is not shown collapsed", async () => {
    const m = await mount()
    await m.send(...parentTurn, ...childStart.map((e) => wrap(e)))
    const f = await m.frame()
    expect(f).toContain("⑂ explore · look at the readme · openrouter · child-model · 1 tool use · read_file README.md")
    expect(f).not.toContain("Reading the file")
    // el header sigue con el modelo del padre
    expect(f).toContain("parent-model")
  })

  test("narrow: the summary is cut, the child's model and tool uses stay visible", async () => {
    const m = await mount(80)
    await m.send(...parentTurn, ...childStart.map((e) => wrap(e)))
    const f = await m.frame()
    const line = f.split("\n").find((l) => l.includes("child-model"))
    expect(line).toBeDefined()
    expect(line).toContain("⑂ ")
    expect(line).toContain("· openrouter · child-model · 1 tool use")
    expect(line).not.toContain("look at the readme ·")
  })

  test("done: the usual summary plus the model and the tool uses; the parent's output under it", async () => {
    const m = await mount()
    await m.send(
      ...parentTurn,
      ...childStart.map((e) => wrap(e)),
      wrap({ type: "tool-start", id: "t2", name: "grep", icon: "⌕", summary: "hello", args: {} }),
      ...childEnd.map((e) => wrap(e)),
      { type: "tool-end", id: "t1", ok: true, denied: false, output: "Final report from the child.", durationMs: 900 },
    )
    const f = await m.frame()
    expect(f).toContain("explore · look at the readme · openrouter · child-model · 2 tool uses")
    expect(f).not.toContain("⑂ explore")
    expect(f).toContain("Final report from the child.")
    expect(f).not.toContain("The readme says hello.")
  })

  test("Ctrl+O (expanded) draws the child's transcript indented under the card", async () => {
    const m = await mount()
    await m.send(...parentTurn, ...childStart.map((e) => wrap(e)), ...childEnd.map((e) => wrap(e)), { type: "tool-end", id: "t1", ok: true, denied: false, output: "Final report.", durationMs: 900 })
    await m.send({ type: "toggle-expanded" })
    const f = await m.frame()
    const lines = f.split("\n")
    const col = (s: string) => {
      const l = lines.find((x) => x.includes(s))
      expect(l).toBeDefined()
      return l!.indexOf(s)
    }
    const summary = col("explore · look at the readme")
    expect(col("Reading the file")).toBeGreaterThan(summary)
    expect(col("The readme says hello.")).toBeGreaterThan(summary)
    expect(col("child notice")).toBeGreaterThan(summary)
    // la tarjeta de la herramienta del hijo, también dentro
    expect(col("read_file")).toBeGreaterThan(summary)
    // el texto del padre (mismo id a1) sigue en su lugar, sin sangría extra
    expect(col("Let me delegate.")).toBeLessThan(col("Reading the file"))
  })
})

describe("subagent card: end to end", () => {
  test("the parent calls task against the fake cloud server: the card shows the child's provider · model and its tool uses", async () => {
    const isChild = (body: any): boolean => typeof body?.messages?.[0]?.content === "string" && body.messages[0].content.includes("# Subagent")
    const answer = (text: string): FakeStep => ({ kind: "sse", events: [chunk({ content: text }, "stop"), DONE] })
    const call = (id: string, name: string, args: object): FakeStep => ({
      kind: "sse",
      events: [chunk({ tool_calls: [{ index: 0, id, function: { name, arguments: JSON.stringify(args) } }] }), chunk({}, "tool_calls"), DONE],
    })
    const parent = [call("call_task", "task", { description: "look at the readme", prompt: "Read README.md.", type: "explore" }), answer("all done")]
    // tres lecturas en UNA respuesta: la tarjeta y la línea del resultado cuentan 3 llamadas (aunque sea una sola ronda)
    const three: FakeStep = {
      kind: "sse",
      events: [
        chunk({ tool_calls: [0, 1, 2].map((i) => ({ index: i, id: `call_r${i}`, function: { name: "read_file", arguments: JSON.stringify({ path: "README.md" }) } })) }),
        chunk({}, "tool_calls"),
        DONE,
      ],
    }
    const child = [three, answer("the readme says demo")]
    const server = startFakeOpenAI((_n, body) => (isChild(body) ? child.shift() : parent.shift()) ?? { kind: "json", status: 500, body: "no more steps" })
    servers.push(server)
    const home = tempDir()
    const config = { ...defaultConfig({ HOME: home }), privacy: { default: "any", projects: {} } } as ReturnType<typeof defaultConfig>
    const { secrets } = Secrets.load({ env: { OPENROUTER_API_KEY: "sk-or-v1-" + "b5".repeat(32) }, path: join(home, "none.json"), providers: config.providers })
    const egress = createEgress({ level: () => "any", consent: async () => true, secretValues: () => secrets.values(), webInLocal: false })
    const catalog = new Catalog({ bundledPath: join(home, "none.json"), cachePath: join(home, "cache.json"), level: () => "any" })
    const providers = new ProviderSet({ secrets, egress, level: () => "any", catalog, config, baseUrls: { openrouter: server.url } })
    const u = await startUi({
      responses: [],
      config,
      providers,
      width: 140,
      height: 40,
      beforeStart: ({ consent }) => consent.set("openrouter", true),
    })
    rigs.push(u)
    await u.ready()
    u.controller.submit("what is in the readme?")
    const f = await u.until((s) => /explore · look at the readme · openrouter · \S+ · 3 tool uses/.test(s) && s.includes("all done"), "the finished subagent card")
    expect(f).toContain("the readme says demo")
    const card = u.store.getState().items.find((it) => it.kind === "tool" && it.name === "task") as Extract<Item, { kind: "tool" }>
    expect(card.sub).toMatchObject({ type: "explore", toolUses: 3, done: true })
    expect(card.output).toContain("(subagent: 3 tool uses,")
    expect(card.sub!.model).toMatch(/^openrouter · /)
    expect(card.sub!.items.some((it) => it.kind === "tool" && it.name === "read_file")).toBe(true)
    // la lectura del hijo no es una tarjeta del padre
    expect(u.store.getState().items.some((it) => it.kind === "tool" && it.name === "read_file")).toBe(false)
  }, 30_000)
})
