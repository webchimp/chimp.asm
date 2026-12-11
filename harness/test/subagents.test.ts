// SP6 parte C, Task 5: la fábrica de subagentes del controlador (src/app/subagents.ts). La herramienta task corre un Agent
// hijo en la nube (su propio ruteo sobre el estado compartido, guardias nuevas, permisos con ⑂, eventos envueltos en
// `subagent`), contra el servidor falso compatible con OpenAI.
import { afterEach, describe, expect, test } from "bun:test"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import type { AgentEvent, PermissionRequest } from "../src/agent/events"
import { Controller } from "../src/app/controller"
import { SUBAGENT_NOTE } from "../src/app/subagents"
import { Catalog } from "../src/catalog/models-dev"
import { defaultConfig, type ChimpConfig } from "../src/config"
import { createEgress } from "../src/net/egress"
import type { PermissionAnswer } from "../src/permissions"
import { ConsentStore, PrivacyState } from "../src/privacy"
import { ProviderSet } from "../src/providers/registry"
import type { PrivacyLevel } from "../src/providers/types"
import { Secrets } from "../src/secrets"
import { SessionStore } from "../src/sessions"
import { task } from "../src/tools/task"
import { ToolError, type SubagentRun, type ToolContext } from "../src/tools/types"
import { initialState, UiStore, type UiAction } from "../src/ui/state"
import { chunk, DONE, startFakeOpenAI, type FakeServer, type FakeStep } from "./fixtures/fake-openai"
import { reply } from "./agent-helpers"
import { fakeCommand, tempDir } from "./helpers"

const answer = (text: string): FakeStep => ({ kind: "sse", events: [chunk({ content: text }, "stop"), DONE] })
const call = (id: string, name: string, args: object): FakeStep => ({
  kind: "sse",
  events: [chunk({ tool_calls: [{ index: 0, id, function: { name, arguments: JSON.stringify(args) } }] }), chunk({}, "tool_calls"), DONE],
})
const READ_TOOLS = ["read_file", "list_dir", "glob", "grep", "web_search", "web_fetch", "view_image"]

let servers: FakeServer[] = []
let controllers: Controller[] = []
afterEach(async () => {
  for (const c of controllers) await c.exit()
  for (const s of servers) s.stop()
  controllers = []
  servers = []
})

/** ¿La petición es de un hijo? (su prompt de sistema lleva la nota del subagente). */
const isChild = (body: any): boolean => typeof body?.messages?.[0]?.content === "string" && body.messages[0].content.includes(SUBAGENT_NOTE)

/**
 * Un controlador con una llave de OpenRouter contra el servidor falso (nivel `any`: el motor no se carga). `parent` y
 * `child`: los guiones de las peticiones del padre y de los hijos (por la nota del subagente en el prompt de sistema).
 */
function make(o: { parent: FakeStep[]; child: FakeStep[]; level?: PrivacyLevel; config?: Partial<ChimpConfig>; engine?: string[]; engineLog?: string; files?: Record<string, string> }) {
  const parent = [...o.parent]
  const child = [...o.child]
  const server = startFakeOpenAI((_n, body) => (isChild(body) ? child.shift() : parent.shift()) ?? { kind: "json", status: 500, body: "no more steps" })
  servers.push(server)
  const root = tempDir()
  const home = tempDir()
  mkdirSync(join(home, ".config", "chimp"), { recursive: true })
  writeFileSync(join(root, "README.md"), "hello from the readme\n")
  for (const [p, text] of Object.entries(o.files ?? {})) {
    mkdirSync(dirname(join(root, p)), { recursive: true })
    writeFileSync(join(root, p), text)
  }
  const config = { ...defaultConfig({ HOME: home }), ...o.config }
  const store = new UiStore(initialState({ cwd: root, model: "qwen3-30b-a3b-q4km", theme: "tokyo-night", think: true, expectedLoadMs: 4000, now: 0 }))
  const actions: UiAction[] = []
  const dispatch = store.dispatch
  store.dispatch = (a) => {
    actions.push(a)
    dispatch(a)
  }
  const { secrets } = Secrets.load({ env: { OPENROUTER_API_KEY: "sk-or-v1-" + "a7".repeat(32) }, path: join(home, "none.json"), providers: config.providers })
  const consent = new ConsentStore(join(home, ".config", "chimp", "consent.json"))
  consent.set("openrouter", true)
  const privacy = new PrivacyState({ level: o.level ?? "any", source: "test" })
  const egress = createEgress({ level: () => privacy.level, consent: async (p) => consent.get(p) === true, secretValues: () => secrets.values(), webInLocal: false })
  const catalog = new Catalog({ bundledPath: join(home, "none.json"), cachePath: join(home, "cache.json"), level: () => privacy.level })
  const providers = new ProviderSet({ secrets, egress, level: () => privacy.level, catalog, config, baseUrls: { openrouter: server.url } })
  const c = new Controller({
    config,
    cwd: root,
    engineCommand: fakeCommand({ responses: o.engine ?? [], ctx: 32768, ...(o.engineLog ? { log: o.engineLog } : {}) }),
    store,
    sessions: new SessionStore(join(tempDir(), "sessions")),
    statePath: join(tempDir(), "state.json"),
    dataDir: tempDir("chimp-data-"),
    protectedDirs: [join(home, ".config", "chimp")],
    secrets,
    privacy,
    consent,
    egress,
    catalog,
    providers,
    onExit: () => {},
  })
  controllers.push(c)
  const posts = () => server.requests.filter((q) => q.method === "POST")
  /** Espera a que el turno termine; contesta cada diálogo de permiso ("una vez", o lo que diga `answer`) y los guarda. */
  const settle = async (asked: string[] = [], answer: (p: PermissionRequest) => PermissionAnswer = () => "once") => {
    const until = Date.now() + 15_000
    await Bun.sleep(20)
    while (Date.now() < until) {
      const p = store.getState().permission
      if (p) {
        asked.push(p.summary)
        c.answerPermission(answer(p))
      }
      if (!c.busy && !p) break
      await Bun.sleep(10)
    }
  }
  /** Los eventos del hijo que llegaron al store (envueltos). */
  const wrapped = () => actions.filter((a): a is Extract<AgentEvent, { type: "subagent" }> => a.type === "subagent")
  return { c, store, server, root, privacy, posts, settle, actions, wrapped }
}

const taskCall = (type: "explore" | "general", prompt: string) => call("call_task", "task", { description: "look at the readme", prompt, type })
/** El id de la tarjeta de la llamada task del padre (su tool-start). */
const taskCardId = (actions: UiAction[]) => (actions.find((a) => a.type === "tool-start" && a.name === "task") as { id: string } | undefined)?.id
const toolResult = (c: Controller) => c.agent!.messages.filter((m) => m.role === "tool").map((m) => m.content).join("\n")
/** El runner de subagentes del controlador (el que recibe el Agent principal). */
const runnerOf = (c: Controller) => (c as unknown as { subagentRun: SubagentRun | null }).subagentRun

describe("subagents: the controller's factory", () => {
  test("explore: the child reads with its own tools and its final answer comes back to the parent with the summary line", async () => {
    const r = make({
      parent: [taskCall("explore", "Read README.md and say what it says."), answer("done")],
      child: [call("call_r", "read_file", { path: "README.md" }), answer("found it")],
    })
    await r.c.start()
    r.c.submit("what is in the readme?")
    await r.settle()
    expect(r.c.agent!.messages.at(-1)).toMatchObject({ role: "assistant", content: "done" })
    const out = toolResult(r.c)
    expect(out).toContain("found it")
    expect(out).toMatch(/\(subagent: 1 tool use, openrouter · [^,]+, \d+\.\d s\)/)
    // el hijo leyó el archivo: su resultado llegó al modelo del hijo en su segunda petición
    const childPosts = r.posts().filter((q) => isChild(q.body))
    expect(childPosts.length).toBe(2)
    expect(JSON.stringify(childPosts[1]!.body.messages)).toContain("hello from the readme")
    // la pregunta del hijo es el prompt de la tarea (con la nota de entorno delante), nunca la del padre
    const childUser = JSON.stringify(childPosts[0]!.body.messages.filter((m: { role: string }) => m.role === "user"))
    expect(childUser).toContain("Read README.md and say what it says.")
    expect(childUser).not.toContain("what is in the readme?")
  })

  test("every child event reaches the store wrapped with the task card id; the parent's items never show the child's calls", async () => {
    const r = make({
      parent: [taskCall("explore", "Read README.md."), answer("done")],
      child: [call("call_r", "read_file", { path: "README.md" }), answer("found it")],
    })
    await r.c.start()
    r.c.submit("go")
    await r.settle()
    const id = taskCardId(r.actions)
    expect(id).toBeString()
    const sub = r.wrapped()
    expect(sub.length).toBeGreaterThan(0)
    expect(sub.every((e) => e.toolId === id)).toBe(true)
    const inner: string[] = sub.map((e) => e.event.type)
    for (const t of ["route", "tool-start", "tool-end", "assistant-end", "turn-end"]) expect(inner).toContain(t)
    expect(sub.some((e) => e.event.type === "tool-start" && e.event.name === "read_file")).toBe(true)
    // nada del hijo llegó crudo: un solo turn-end (el del padre) y ningún read_file del padre
    expect(r.actions.filter((a) => a.type === "turn-end").length).toBe(1)
    expect(r.actions.some((a) => a.type === "tool-start" && a.name === "read_file")).toBe(false)
    const items = r.store.getState().items
    expect(items.some((i) => i.kind === "tool" && (i as { name: string }).name === "read_file")).toBe(false)
    expect(items.filter((i) => i.kind === "tool").map((i) => (i as { name: string }).name)).toEqual(["task"])
    expect(items.some((i) => i.kind === "assistant" && JSON.stringify(i).includes("found it"))).toBe(false)
  })

  test("the explore child gets only read tools (never task, writes or bash); the parent gets task", async () => {
    const r = make({
      parent: [taskCall("explore", "Read README.md."), answer("done")],
      child: [answer("found it")],
    })
    await r.c.start()
    r.c.submit("go")
    await r.settle()
    const names = (q: { body: any }) => ((q.body.tools ?? []) as { function: { name: string } }[]).map((t) => t.function.name)
    const parentReq = r.posts().find((q) => !isChild(q.body))!
    expect(names(parentReq)).toContain("task")
    const childReq = r.posts().find((q) => isChild(q.body))!
    const childTools = names(childReq)
    expect(childTools.length).toBeGreaterThan(0)
    for (const n of childTools) expect(READ_TOOLS).toContain(n)
    for (const n of ["task", "write_file", "edit_file", "bash", "job_output", "job_kill"]) expect(childTools).not.toContain(n)
    expect(childTools).toContain("read_file")
  })

  test("a general child has the parent's tools without task (no recursion)", async () => {
    const r = make({
      parent: [taskCall("general", "Say hi."), answer("done")],
      child: [answer("hi")],
    })
    await r.c.start()
    r.c.submit("go")
    await r.settle()
    const childReq = r.posts().find((q) => isChild(q.body))!
    const childTools = ((childReq.body.tools ?? []) as { function: { name: string } }[]).map((t) => t.function.name)
    expect(childTools).toContain("write_file")
    expect(childTools).toContain("bash")
    expect(childTools).not.toContain("task")
    expect(toolResult(r.c)).toContain("hi")
  })

  test("privacy level local: the runner refuses with a tool error before any request", async () => {
    const r = make({ parent: [], child: [] })
    await r.c.start()
    const run = runnerOf(r.c)
    expect(run).toBeFunction()
    r.privacy.set("local", "test")
    const p = run!({ description: "x", prompt: "y", type: "explore" }, { toolId: "t1", signal: new AbortController().signal })
    await expect(p).rejects.toBeInstanceOf(ToolError)
    await expect(p).rejects.toThrow(/need a cloud model/)
    expect(r.posts().length).toBe(0)
  })

  test("plan mode refuses a general subagent (explore is fine)", async () => {
    const r = make({ parent: [], child: [answer("looked")] })
    await r.c.start()
    await r.c.command("plan", "")
    const run = runnerOf(r.c)!
    const signal = new AbortController().signal
    await expect(run({ description: "x", prompt: "write", type: "general" }, { toolId: "t1", signal })).rejects.toThrow(/plan mode/)
    expect(r.posts().length).toBe(0)
    const res = await run({ description: "x", prompt: "look", type: "explore" }, { toolId: "t2", signal })
    expect(res).toMatchObject({ text: "looked", reason: "done", toolUses: 0 })
  })

  test("subagents.enabled false: no task tool and no runner", async () => {
    const config = defaultConfig({ HOME: tempDir() })
    const r = make({ parent: [answer("ok")], child: [], config: { subagents: { ...config.subagents, enabled: false } } })
    await r.c.start()
    expect(runnerOf(r.c)).toBeNull()
    r.c.submit("go")
    await r.settle()
    const tools = ((r.posts()[0]!.body.tools ?? []) as { function: { name: string } }[]).map((t) => t.function.name)
    expect(tools).not.toContain("task")
    expect(tools).toContain("read_file")
  })

  test("a general child writes a file (its permission dialog says ⑂ and the description) and /undo reverts it", async () => {
    const r = make({
      parent: [taskCall("general", "Write notes.txt."), answer("done")],
      child: [call("call_w", "write_file", { path: "notes.txt", content: "child wrote this\n" }), answer("wrote it")],
    })
    await r.c.start()
    r.c.submit("write the notes")
    const asked: string[] = []
    await r.settle(asked)
    const file = join(r.root, "notes.txt")
    expect(readFileSync(file, "utf8")).toBe("child wrote this\n")
    expect(asked.some((s) => s.startsWith("⑂ look at the readme · "))).toBe(true)
    expect(r.c.agent!.checkpoints.length).toBe(1)
    await r.c.command("undo", "")
    await r.settle()
    expect(existsSync(file)).toBe(false)
  })

  test("a permission dialog for a task call shows ⑂, the type, the description and the first lines of the prompt", async () => {
    const prompt = ["l1", "l2", "l3", "l4", "l5", "l6", "l7"].join("\n")
    const p = await task.preview!({ description: "find it", prompt, type: "explore" }, { cwd: "/w" } as ToolContext)
    expect(p).toEqual({ kind: "command", command: "⑂ explore · find it\nl1\nl2\nl3\nl4\nl5\nl6\n…", cwd: "/w" })
  })

  test("Esc while the child works: the result says interrupted and the parent's turn ends", async () => {
    const r = make({
      parent: [taskCall("explore", "Read everything."), answer("never")],
      child: [{ kind: "hang" }],
    })
    await r.c.start()
    r.c.submit("go")
    const until = Date.now() + 10_000
    while (!r.posts().some((q) => isChild(q.body)) && Date.now() < until) await Bun.sleep(10)
    expect(r.posts().some((q) => isChild(q.body))).toBe(true)
    r.c.interrupt()
    await r.settle()
    expect(r.c.busy).toBe(false)
    const ends = r.actions.filter((a) => a.type === "turn-end") as { reason: string }[]
    expect(ends.map((e) => e.reason)).toEqual(["interrupted"])
    const end = r.actions.find((a) => a.type === "tool-end") as { output: string } | undefined
    expect(end?.output).toContain("interrupted")
    // el hijo terminó interrumpido (su turn-end, envuelto)
    expect(r.wrapped().some((e) => e.event.type === "turn-end" && e.event.reason === "interrupted")).toBe(true)
    // el padre no pidió otra respuesta después de la llamada
    expect(r.posts().filter((q) => !isChild(q.body)).length).toBe(1)
  })
})

/** hooks.builtin.verify con un verificador propio para .txt que deja una línea en `mark` cada vez que corre. */
const verifyTxt = (mark: string): Partial<ChimpConfig> => {
  const base = defaultConfig({ HOME: tempDir() })
  return { hooks: { ...base.hooks, builtin: { ...base.hooks.builtin, verify: [{ ext: [".txt"], command: `echo ran >> '${mark}'` }] } } }
}

describe("subagents: review fixes", () => {
  test("a task call from a turn on the local engine (a command with model: local) is a tool error and never starts a cloud child", async () => {
    const r = make({
      parent: [],
      child: [answer("never")],
      engine: [reply({ calls: [{ name: "task", arguments: { description: "look", prompt: "Read README.md.", type: "explore" } }] }), reply({ text: "done locally" })],
      files: { ".claude/commands/loc.md": "---\nmodel: local\n---\nLook around.\n" },
    })
    await r.c.start()
    r.c.submit("/loc")
    await r.settle()
    expect(r.c.agent!.messages.at(-1)).toMatchObject({ role: "assistant", content: "done locally" })
    expect(toolResult(r.c)).toContain("subagents need a cloud model; this turn runs on the local engine")
    // ninguna petición a la nube (ni del hijo ni del padre) y ningún evento de un hijo
    expect(r.posts().length).toBe(0)
    expect(r.wrapped()).toEqual([])
  })

  test("verify: the parent answers n (off this session) → a general child that edits neither asks nor runs it", async () => {
    const mark = join(tempDir(), "verify.log")
    const r = make({
      parent: [call("call_w", "write_file", { path: "a.txt", content: "a\n" }), taskCall("general", "Write b.txt."), answer("done")],
      child: [call("call_cw", "write_file", { path: "b.txt", content: "b\n" }), answer("wrote b")],
      config: verifyTxt(mark),
    })
    await r.c.start()
    r.c.submit("write both")
    const tools: string[] = []
    await r.settle([], (p) => (tools.push(p.tool), p.tool === "verify" ? "deny" : "once"))
    expect(readFileSync(join(r.root, "b.txt"), "utf8")).toBe("b\n")
    expect(tools.filter((t) => t === "verify")).toHaveLength(1)
    expect(existsSync(mark)).toBe(false)
  })

  test("verify: the parent answers a (this session) → a general child that edits runs it without asking", async () => {
    const mark = join(tempDir(), "verify.log")
    const r = make({
      parent: [call("call_w", "write_file", { path: "a.txt", content: "a\n" }), taskCall("general", "Write b.txt."), answer("done")],
      child: [call("call_cw", "write_file", { path: "b.txt", content: "b\n" }), answer("wrote b")],
      config: verifyTxt(mark),
    })
    await r.c.start()
    r.c.submit("write both")
    const tools: string[] = []
    await r.settle([], (p) => (tools.push(p.tool), p.tool === "verify" ? "session" : "once"))
    expect(readFileSync(join(r.root, "b.txt"), "utf8")).toBe("b\n")
    expect(tools.filter((t) => t === "verify")).toHaveLength(1)
    // una corrida del padre (a.txt) y una del hijo (b.txt)
    expect(readFileSync(mark, "utf8")).toBe("ran\nran\n")
  })

  test("the plan-mode refusal follows the parent agent's turn mode, not the UI mode", async () => {
    const r = make({ parent: [], child: [answer("hi")] })
    await r.c.start()
    const run = runnerOf(r.c)!
    const signal = new AbortController().signal
    // el agente en plan con la interfaz en build: se niega
    r.c.agent!.mode = "plan"
    await expect(run({ description: "x", prompt: "write", type: "general" }, { toolId: "t1", signal })).rejects.toThrow(/plan mode/)
    // la interfaz en plan con el agente en build: corre
    await r.c.command("plan", "")
    r.c.agent!.mode = "build"
    const res = await run({ description: "x", prompt: "write", type: "general" }, { toolId: "t2", signal })
    expect(res).toMatchObject({ text: "hi", reason: "done" })
  })

  test("the child thinks as the parent agent does now (/no_think), not as config.think", async () => {
    const r = make({ parent: [taskCall("explore", "Look."), answer("done")], child: [answer("looked")] })
    await r.c.start()
    expect(r.c.agent!.think).toBe(true)
    await r.c.command("no_think", "")
    r.c.submit("go")
    await r.settle()
    const starts = r.wrapped().filter((e) => e.event.type === "assistant-start")
    expect(starts.length).toBeGreaterThan(0)
    for (const s of starts) expect((s.event as { think: boolean }).think).toBe(false)
  })

  test("a general child runs the user's PostToolUse hooks on its writes; an explore child runs none", async () => {
    const marks = tempDir()
    const wrote = join(marks, "write.log")
    const read = join(marks, "read.log")
    const base = defaultConfig({ HOME: tempDir() })
    const r = make({
      parent: [taskCall("general", "Write notes.txt."), call("call_task2", "task", { description: "read it", prompt: "Read README.md.", type: "explore" }), answer("done")],
      child: [
        call("call_cw", "write_file", { path: "notes.txt", content: "n\n" }),
        answer("wrote it"),
        call("call_cr", "read_file", { path: "README.md" }),
        answer("read it"),
      ],
      config: {
        hooks: {
          ...base.hooks,
          PostToolUse: [
            { matcher: "Write", hooks: [{ type: "command", command: `echo ran >> '${wrote}'` }] },
            { matcher: "Read", hooks: [{ type: "command", command: `echo ran >> '${read}'` }] },
          ],
        },
      },
    })
    await r.c.start()
    r.c.submit("go")
    await r.settle()
    expect(readFileSync(join(r.root, "notes.txt"), "utf8")).toBe("n\n")
    expect(readFileSync(wrote, "utf8")).toBe("ran\n")
    // el hijo explore leyó (su resultado llegó) pero sin hooks
    expect(toolResult(r.c)).toContain("read it")
    expect(existsSync(read)).toBe(false)
  })

  test("a child whose cloud requests all fail ends with error and never touches the local engine, even when the parent has it loaded", async () => {
    const log = join(tempDir(), "engine.log")
    const base = defaultConfig({ HOME: tempDir() })
    const r = make({ parent: [], child: [], engineLog: log, config: { engine: { start: "eager" }, routing: { ...base.routing, maxAttempts: 1 } } })
    await r.c.start()
    expect(r.store.getState().engine.loaded).toBe(true)
    const res = await runnerOf(r.c)!({ description: "x", prompt: "look", type: "explore" }, { toolId: "t1", signal: new AbortController().signal })
    expect(res.reason).toBe("error")
    expect(r.posts().some((q) => isChild(q.body))).toBe(true)
    const gens = existsSync(log) ? readFileSync(log, "utf8").split("\n").filter((l) => l.startsWith("GEN ")) : []
    expect(gens).toEqual([])
    expect(r.wrapped().some((e) => e.event.type === "route" && e.event.provider === "local")).toBe(false)
  })

  test("the session usage (/usage) counts the child's requests", async () => {
    const r = make({
      parent: [taskCall("explore", "Read README.md."), answer("done")],
      child: [call("call_r", "read_file", { path: "README.md" }), answer("found it")],
    })
    await r.c.start()
    r.c.submit("go")
    await r.settle()
    const usage = (r.c as unknown as { sessionUsage: Map<string, { requests: number }> }).sessionUsage
    const total = [...usage.values()].reduce((n, u) => n + u.requests, 0)
    expect(r.posts().filter((q) => isChild(q.body)).length).toBe(2)
    expect(total).toBe(r.posts().length)
    expect(total).toBe(4)
  })
})
