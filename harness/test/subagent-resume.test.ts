// SP6 parte C, Task 7: la transcripción de cada subagente se guarda junto a la sesión
// (`<sesiones>/<id>.subagents/<callId>.json`) y /resume la vuelve a poner en la tarjeta task; un `general` corre solo los
// hooks PostToolUse del usuario (no los Stop).
import { afterEach, describe, expect, test } from "bun:test"
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import type { Msg } from "../src/agent/template"
import { itemsFromMessages } from "../src/app/history"
import { SUBAGENT_NOTE } from "../src/app/subagents"
import { Catalog } from "../src/catalog/models-dev"
import { defaultConfig, type ChimpConfig } from "../src/config"
import { Controller } from "../src/app/controller"
import { createEgress } from "../src/net/egress"
import { ConsentStore, PrivacyState } from "../src/privacy"
import { ProviderSet } from "../src/providers/registry"
import { Secrets } from "../src/secrets"
import { SessionStore, subagentFileName, type SubagentTranscript } from "../src/sessions"
import { initialState, UiStore, type Item } from "../src/ui/state"
import { chunk, DONE, startFakeOpenAI, type FakeServer, type FakeStep } from "./fixtures/fake-openai"
import { fakeCommand, tempDir } from "./helpers"

const answer = (text: string): FakeStep => ({ kind: "sse", events: [chunk({ content: text }, "stop"), DONE] })
const call = (id: string, name: string, args: object): FakeStep => ({
  kind: "sse",
  events: [chunk({ tool_calls: [{ index: 0, id, function: { name, arguments: JSON.stringify(args) } }] }), chunk({}, "tool_calls"), DONE],
})
const isChild = (body: any): boolean => typeof body?.messages?.[0]?.content === "string" && body.messages[0].content.includes(SUBAGENT_NOTE)

let servers: FakeServer[] = []
let controllers: Controller[] = []
afterEach(async () => {
  for (const c of controllers) await c.exit()
  for (const s of servers) s.stop()
  controllers = []
  servers = []
})

/** Un controlador contra el servidor falso (como en subagents.test.ts), con la carpeta de sesiones a la vista. */
function make(o: { parent: FakeStep[]; child: FakeStep[]; config?: Partial<ChimpConfig>; sessionsDir?: string; root?: string; home?: string; resume?: string }) {
  const parent = [...o.parent]
  const child = [...o.child]
  const server = startFakeOpenAI((_n, body) => (isChild(body) ? child.shift() : parent.shift()) ?? { kind: "json", status: 500, body: "no more steps" })
  servers.push(server)
  const root = o.root ?? tempDir()
  const home = o.home ?? tempDir()
  mkdirSync(join(home, ".config", "chimp"), { recursive: true })
  writeFileSync(join(root, "README.md"), "hello from the readme\n")
  const config = { ...defaultConfig({ HOME: home }), ...o.config }
  const store = new UiStore(initialState({ cwd: root, model: "qwen3-30b-a3b-q4km", theme: "tokyo-night", think: true, expectedLoadMs: 4000, now: 0 }))
  const { secrets } = Secrets.load({ env: { OPENROUTER_API_KEY: "sk-or-v1-" + "a7".repeat(32) }, path: join(home, "none.json"), providers: config.providers })
  const consent = new ConsentStore(join(home, ".config", "chimp", "consent.json"))
  consent.set("openrouter", true)
  const privacy = new PrivacyState({ level: "any", source: "test" })
  const egress = createEgress({ level: () => privacy.level, consent: async (p) => consent.get(p) === true, secretValues: () => secrets.values(), webInLocal: false })
  const catalog = new Catalog({ bundledPath: join(home, "none.json"), cachePath: join(home, "cache.json"), level: () => privacy.level })
  const providers = new ProviderSet({ secrets, egress, level: () => privacy.level, catalog, config, baseUrls: { openrouter: server.url } })
  const sessionsDir = o.sessionsDir ?? join(tempDir(), "sessions")
  const c = new Controller({
    config,
    cwd: root,
    engineCommand: fakeCommand({ responses: [], ctx: 32768 }),
    store,
    sessions: new SessionStore(sessionsDir),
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
    ...(o.resume ? { resume: o.resume } : {}),
  })
  controllers.push(c)
  const settle = async () => {
    const until = Date.now() + 15_000
    await Bun.sleep(20)
    while (Date.now() < until) {
      const p = store.getState().permission
      if (p) c.answerPermission("once")
      if (!c.busy && !p) break
      await Bun.sleep(10)
    }
  }
  const sessionId = () => (c as unknown as { sessionId: string }).sessionId
  const taskCard = () => store.getState().items.find((i): i is Extract<Item, { kind: "tool" }> => i.kind === "tool" && i.name === "task")
  const notices = () => store.getState().items.filter((i): i is Extract<Item, { kind: "notice" }> => i.kind === "notice")
  return { c, store, root, home, sessionsDir, settle, sessionId, taskCard, notices }
}

const exploreTurn = () => ({
  parent: [call("call_task", "task", { description: "look at the readme", prompt: "Read README.md.", type: "explore" }), answer("done")],
  child: [call("call_r", "read_file", { path: "README.md" }), answer("found it")],
})

describe("subagent transcripts: the session store", () => {
  const t: SubagentTranscript = {
    type: "explore",
    description: "look",
    model: "openrouter · m",
    toolUses: 1,
    messages: [
      { role: "user", content: "Read README.md." },
      { role: "assistant", content: "", toolCalls: [{ id: "c1", name: "read_file", arguments: { path: "README.md" } }] },
      { role: "tool", content: "hello", toolCallId: "c1", name: "read_file", status: "ok" },
      { role: "assistant", content: "found it" },
    ],
  }

  test("save → load round trip, in <id>.subagents/<callId>.json, private", () => {
    const dir = join(tempDir(), "sessions")
    const s = new SessionStore(dir)
    s.saveSubagent("sess-1", "call_abc", t)
    const path = join(dir, "sess-1.subagents", "call_abc.json")
    expect(existsSync(path)).toBe(true)
    if (process.platform !== "win32") {
      expect(statSync(path).mode & 0o777).toBe(0o600)
      expect(statSync(join(dir, "sess-1.subagents")).mode & 0o777).toBe(0o700)
    }
    expect(s.loadSubagent("sess-1", "call_abc")).toEqual(t)
    // sin temporales sueltos; list() no lo confunde con una sesión
    expect(readdirSync(join(dir, "sess-1.subagents"))).toEqual(["call_abc.json"])
    expect(s.list()).toEqual([])
    expect(s.warnings).toEqual([])
  })

  test("a call id that is not a safe file name is hashed (no ':' or device names in the file name)", () => {
    expect(subagentFileName("call_abc")).toBe("call_abc.json")
    for (const id of ["toolu:01", "a.b", "CON", "nul", "com1"]) {
      const f = subagentFileName(id)
      expect(f).toMatch(/^~[0-9a-f]{64}\.json$/)
    }
    expect(subagentFileName("a.b")).not.toBe(subagentFileName("a_b"))
    const dir = join(tempDir(), "sessions")
    const s = new SessionStore(dir)
    s.saveSubagent("sess-1", "toolu:01", t)
    expect(s.loadSubagent("sess-1", "toolu:01")).toEqual(t)
  })

  test("missing, corrupt, wrong shape or another call's file → null, never throws", () => {
    const dir = join(tempDir(), "sessions")
    const s = new SessionStore(dir)
    expect(s.loadSubagent("sess-1", "call_x")).toBeNull()
    mkdirSync(join(dir, "sess-1.subagents"), { recursive: true })
    writeFileSync(join(dir, "sess-1.subagents", "call_x.json"), "{ not json")
    expect(s.loadSubagent("sess-1", "call_x")).toBeNull()
    writeFileSync(join(dir, "sess-1.subagents", "call_y.json"), JSON.stringify({ version: 1, callId: "call_y", type: "weird", description: "d", toolUses: 0, messages: [] }))
    expect(s.loadSubagent("sess-1", "call_y")).toBeNull()
    // el archivo de otra llamada (el id de adentro no coincide)
    s.saveSubagent("sess-1", "call_z", t)
    writeFileSync(join(dir, "sess-1.subagents", "call_w.json"), readFileSync(join(dir, "sess-1.subagents", "call_z.json")))
    expect(s.loadSubagent("sess-1", "call_w")).toBeNull()
    // un id de sesión inseguro
    expect(s.loadSubagent("../x", "call_z")).toBeNull()
    expect(() => s.saveSubagent("../x", "call_z", t)).toThrow()
  })

  test("messages are sanitized on load: bad ones dropped, images only from the images folder", () => {
    const dir = join(tempDir(), "sessions")
    const images = tempDir()
    const s = new SessionStore(dir)
    const ref = (path: string) => ({ path, mime: "image/png", width: 1, height: 1, bytes: 10, sha256: "a".repeat(64) })
    const bad = {
      ...t,
      messages: [
        42,
        { role: "user", content: "hi" },
        { role: "tool", content: "x", parts: [{ type: "image", ref: ref(join(images, "ok.png")) }, { type: "image", ref: ref("/etc/passwd") }] },
      ],
    } as unknown as SubagentTranscript
    s.saveSubagent("sess-1", "call_i", bad)
    const back = s.loadSubagent("sess-1", "call_i", images)!
    expect(back.messages.length).toBe(2)
    const parts = (back.messages[1] as { parts?: { ref: { path: string } }[] }).parts ?? []
    expect(parts.every((p) => !p.ref.path.includes("passwd"))).toBe(true)
  })
})

describe("subagent transcripts: itemsFromMessages", () => {
  const parent: Msg[] = [
    { role: "user", content: "go" },
    { role: "assistant", content: "", toolCalls: [{ id: "call_task", name: "task", arguments: { description: "look", prompt: "p", type: "explore" } }] },
    { role: "tool", content: "found it\n\n(subagent: 1 tool use, m, 1.0 s)", toolCallId: "call_task", name: "task", status: "ok" },
    { role: "assistant", content: "done" },
  ]
  const child: SubagentTranscript = {
    type: "explore",
    description: "look",
    model: "openrouter · m",
    toolUses: 1,
    messages: [
      { role: "user", content: "p" },
      { role: "assistant", content: "", toolCalls: [{ id: "c1", name: "read_file", arguments: { path: "README.md" } }] },
      { role: "tool", content: "hello", toolCallId: "c1", name: "read_file", status: "ok" },
      { role: "assistant", content: "found it" },
    ],
  }

  test("the task card gets sub (done, toolUses, model, the child's items) from the transcript of its call id", () => {
    const asked: string[] = []
    const items = itemsFromMessages(parent, (id) => (asked.push(id), id === "call_task" ? child : null))
    expect(asked).toEqual(["call_task"])
    const card = items.find((i) => i.kind === "tool") as Extract<Item, { kind: "tool" }>
    expect(card.sub).toMatchObject({ type: "explore", model: "openrouter · m", toolUses: 1, done: true })
    expect(card.sub!.current).toBeUndefined()
    expect(card.sub!.items.map((i) => i.kind)).toEqual(["user", "assistant", "tool", "assistant"])
    expect(card.sub!.items[2]).toMatchObject({ kind: "tool", name: "read_file", status: "ok" })
  })

  test("no transcript, a loader that throws, or one for another task (description/type differ) → a normal card", () => {
    const plain = (items: Item[]) => (items.find((i) => i.kind === "tool") as Extract<Item, { kind: "tool" }>).sub
    expect(plain(itemsFromMessages(parent))).toBeUndefined()
    expect(plain(itemsFromMessages(parent, () => null))).toBeUndefined()
    expect(
      plain(
        itemsFromMessages(parent, () => {
          throw new Error("boom")
        }),
      ),
    ).toBeUndefined()
    expect(plain(itemsFromMessages(parent, () => ({ ...child, description: "other" })))).toBeUndefined()
    expect(plain(itemsFromMessages(parent, () => ({ ...child, type: "general" })))).toBeUndefined()
  })

  test("only task cards ask for a transcript", () => {
    const asked: string[] = []
    itemsFromMessages(child.messages, (id) => (asked.push(id), null))
    expect(asked).toEqual([])
  })
})

describe("subagent transcripts: the controller", () => {
  test("a turn with a child saves its transcript; /resume rebuilds the task card with the child's transcript", async () => {
    const r = make(exploreTurn())
    await r.c.start()
    r.c.submit("what is in the readme?")
    await r.settle()
    const id = r.sessionId()
    const file = join(r.sessionsDir, `${id}.subagents`, "call_task.json")
    expect(existsSync(file)).toBe(true)
    const saved = JSON.parse(readFileSync(file, "utf8"))
    expect(saved).toMatchObject({ callId: "call_task", type: "explore", description: "look at the readme", toolUses: 1 })
    expect(saved.model).toMatch(/^openrouter · /)
    // sin el prompt de sistema del hijo; con su lectura y su respuesta
    expect(saved.messages.some((m: Msg) => m.role === "system")).toBe(false)
    expect(JSON.stringify(saved.messages)).toContain("hello from the readme")
    expect(saved.messages.at(-1)).toMatchObject({ role: "assistant", content: "found it" })

    // otro chimp en la misma carpeta retoma la sesión
    const r2 = make({ parent: [], child: [], sessionsDir: r.sessionsDir, root: r.root, home: r.home, resume: id })
    await r2.c.start()
    await r2.settle()
    const card = r2.taskCard()
    expect(card?.sub).toMatchObject({ type: "explore", toolUses: 1, done: true })
    expect(card!.sub!.model).toMatch(/^openrouter · /)
    expect(card!.sub!.items.some((i) => i.kind === "tool" && i.name === "read_file")).toBe(true)
    expect(card!.sub!.items.at(-1)).toMatchObject({ kind: "assistant", content: "found it" })
  })

  test("a corrupt transcript → /resume shows a normal task card, with no error", async () => {
    const r = make(exploreTurn())
    await r.c.start()
    r.c.submit("go")
    await r.settle()
    const id = r.sessionId()
    writeFileSync(join(r.sessionsDir, `${id}.subagents`, "call_task.json"), "{ broken")
    const r2 = make({ parent: [], child: [], sessionsDir: r.sessionsDir, root: r.root, home: r.home })
    await r2.c.start()
    await r2.c.command("resume", id)
    await r2.settle()
    const card = r2.taskCard()
    expect(card).toBeDefined()
    expect(card!.sub).toBeUndefined()
    expect(card!.output).toContain("found it")
    expect(r2.notices().filter((n) => n.level === "error")).toEqual([])
  })

  test("/undo keeps the task cards' transcripts", async () => {
    // el segundo turno escribe un archivo: tiene punto de control
    const r = make({ ...exploreTurn(), parent: [...exploreTurn().parent, call("call_w", "write_file", { path: "out.txt", content: "o\n" }), answer("second")] })
    await r.c.start()
    r.c.submit("go")
    await r.settle()
    r.c.submit("again")
    await r.settle()
    expect(r.c.agent!.checkpoints.length).toBeGreaterThan(0)
    const undo = r.c.command("undo", "")
    await r.settle()
    await undo
    // el segundo turno se quitó y la transcripción se rehízo desde los mensajes (ids h…), no la tarjeta en vivo
    expect(r.c.agent!.messages.filter((m) => m.role === "user").length).toBe(1)
    expect(r.taskCard()?.id).toMatch(/^h\d+$/)
    expect(r.taskCard()?.sub).toMatchObject({ type: "explore", toolUses: 1, done: true })
  })

  test("a transcript that cannot be written is a warning; the turn goes on", async () => {
    const r = make(exploreTurn())
    await r.c.start()
    // el nombre de la carpeta de transcripciones ocupado por un archivo
    mkdirSync(r.sessionsDir, { recursive: true })
    writeFileSync(join(r.sessionsDir, `${r.sessionId()}.subagents`), "not a folder")
    r.c.submit("go")
    await r.settle()
    expect(r.c.agent!.messages.at(-1)).toMatchObject({ role: "assistant", content: "done" })
    expect(r.notices().some((n) => n.level === "warn" && /subagent transcript/i.test(n.text))).toBe(true)
  })
})

describe("subagents: user hooks", () => {
  test("a general child does not run the user's Stop hooks; the parent's turn still does, once", async () => {
    const marks = tempDir()
    const stop = join(marks, "stop.log")
    const post = join(marks, "post.log")
    const base = defaultConfig({ HOME: tempDir() })
    const r = make({
      parent: [call("call_task", "task", { description: "write notes", prompt: "Write notes.txt.", type: "general" }), answer("done")],
      child: [call("call_cw", "write_file", { path: "notes.txt", content: "n\n" }), answer("wrote it")],
      config: {
        hooks: {
          ...base.hooks,
          PostToolUse: [{ matcher: "Write", hooks: [{ type: "command", command: `echo ran >> '${post}'` }] }],
          Stop: [{ hooks: [{ type: "command", command: `echo ran >> '${stop}'` }] }],
        },
      },
    })
    await r.c.start()
    r.c.submit("go")
    await r.settle()
    expect(readFileSync(join(r.root, "notes.txt"), "utf8")).toBe("n\n")
    // el PostToolUse del hijo sí corrió
    expect(readFileSync(post, "utf8")).toBe("ran\n")
    // Stop: solo el del padre
    expect(readFileSync(stop, "utf8")).toBe("ran\n")
  })
})
