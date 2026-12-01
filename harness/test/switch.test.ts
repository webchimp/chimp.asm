import { afterEach, describe, expect, test } from "bun:test"
import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import type { AgentEvent } from "../src/agent/events"
import { envNote, stripEnvNote } from "../src/agent/prompt"
import { renderConversation } from "../src/agent/template"
import { Controller } from "../src/app/controller"
import { Catalog } from "../src/catalog/models-dev"
import { defaultConfig, type ChimpConfig } from "../src/config"
import { migrateV1Messages, type Msg } from "../src/core/conversation"
import { Agent } from "../src/core/loop"
import { createEgress } from "../src/net/egress"
import { PermissionPolicy } from "../src/permissions"
import { ConsentStore, PrivacyState } from "../src/privacy"
import { CloudSession } from "../src/providers/cloud"
import { localView } from "../src/providers/local"
import { OpenAICompatProvider } from "../src/providers/openai-compat"
import { openrouterProfile } from "../src/providers/profiles/openrouter"
import { ProviderSet } from "../src/providers/registry"
import { Secrets } from "../src/secrets"
import { SessionStore } from "../src/sessions"
import { ToolRegistry } from "../src/tools/registry"
import { initialState, UiStore } from "../src/ui/state"
import { checkKv, makeAgent, recordFeeds, reply } from "./agent-helpers"
import { chunk, DONE, startFakeOpenAI, type FakeServer } from "./fixtures/fake-openai"
import { pinnedRouter } from "./fixtures/pinned-router"
import { fakeCommand, startFake, tempDir } from "./helpers"

let server: FakeServer | null = null
afterEach(() => server?.stop())

describe("switching providers between requests", () => {
  test("local -> cloud -> local: the local engine is fed only the new messages, without the cloud reasoning", async () => {
    const r = await makeAgent({ responses: [reply({ think: "t", text: "Local one." }), reply({ think: "t", text: "Local two." })] })
    expect(await r.agent.send("first")).toBe("done")
    const local = r.agent.session
    server = startFakeOpenAI([{ kind: "sse", events: [chunk({ reasoning: "cloud thoughts" }), chunk({ content: "Cloud answer." }, "stop"), DONE] }])
    const egress = createEgress({ level: () => "any", consent: async () => true, secretValues: () => [], webInLocal: false })
    const provider = new OpenAICompatProvider({ profile: openrouterProfile, key: "k".repeat(20), egress, level: () => "any", baseUrl: server.url })
    r.agent.useSession((h) => new CloudSession(h, { router: pinnedRouter(provider, "openrouter:m:free"), system: () => "C", maxTokens: 8192, outputLimit: () => ({ chars: 40000, lines: 2000 }) }))
    expect(await r.agent.send("second")).toBe("done")
    const cloudBody = server.requests[0]!.body
    expect(cloudBody.messages.map((m: { role: string }) => m.role)).toEqual(["system", "user", "assistant", "user"])
    expect(JSON.stringify(cloudBody)).not.toContain("<think>")
    r.agent.setSession(local)
    const feedsBefore = r.feeds.length
    expect(await r.agent.send("third")).toBe("done")
    const newFeeds = r.feeds.slice(feedsBefore).join("")
    expect(newFeeds).toContain("second")
    expect(newFeeds).toContain("Cloud answer.")
    expect(newFeeds).not.toContain("first")
    expect(newFeeds).not.toContain("cloud thoughts")
    const tools = r.tools.specs()
    expect(await r.dump()).toBe(renderConversation(localView(r.agent.messages), tools, { addGenerationPrompt: false, think: r.agent.think }))
    await r.engine.quit()
  })

  test("a cloud compaction makes the local engine rebuild from the start", async () => {
    const r = await makeAgent({ responses: [reply({ text: "L1." }), reply({ think: "t", text: "L2." })] })
    await r.agent.send("one")
    const local = r.agent.session
    server = startFakeOpenAI([{ kind: "sse", events: [chunk({ content: "Summary." }, "stop"), DONE] }])
    const egress = createEgress({ level: () => "any", consent: async () => true, secretValues: () => [], webInLocal: false })
    const provider = new OpenAICompatProvider({ profile: openrouterProfile, key: "k".repeat(20), egress, level: () => "any", baseUrl: server.url })
    r.agent.useSession((h) => new CloudSession(h, { router: pinnedRouter(provider, "openrouter:m:free"), system: () => "C", maxTokens: 8192, outputLimit: () => ({ chars: 40000, lines: 2000 }) }))
    await r.agent.compact()
    r.agent.setSession(local)
    expect(await r.agent.send("two")).toBe("done")
    expect(await r.dump()).toBe(renderConversation(localView(r.agent.messages), r.tools.specs(), { addGenerationPrompt: false, think: r.agent.think }))
    await r.engine.quit()
  })

  test("a v1 session migrated to v2 resumes with the cloud and then with the local engine", async () => {
    const r = await makeAgent({ responses: [reply({ text: "Local again." })] })
    const v1: Msg[] = [
      { role: "system", content: "s" },
      { role: "user", content: "q" },
      { role: "assistant", content: "", reasoning: "", toolCalls: [{ name: "read_file", arguments: { path: "README.md" } }] },
      { role: "tool", content: "# demo", status: "ok" },
      { role: "assistant", content: "A demo.", reasoning: "" },
    ]
    await r.agent.restore(migrateV1Messages(v1))
    const local = r.agent.session
    server = startFakeOpenAI([{ kind: "sse", events: [chunk({ content: "Cloud sees it." }, "stop"), DONE] }])
    const egress = createEgress({ level: () => "any", consent: async () => true, secretValues: () => [], webInLocal: false })
    const provider = new OpenAICompatProvider({ profile: openrouterProfile, key: "k".repeat(20), egress, level: () => "any", baseUrl: server.url })
    r.agent.useSession((h) => new CloudSession(h, { router: pinnedRouter(provider, "openrouter:m:free"), system: () => "C", maxTokens: 8192, outputLimit: () => ({ chars: 40000, lines: 2000 }) }))
    expect(await r.agent.send("cloud?")).toBe("done")
    expect(server.requests[0]!.body.messages[2].tool_calls[0].id).toBe("call_1")
    expect(server.requests[0]!.body.messages[3]).toMatchObject({ role: "tool", tool_call_id: "call_1" })
    r.agent.setSession(local)
    expect(await r.agent.send("local?")).toBe("done")
    await r.engine.quit()
  })
})

/** Un servidor falso de la nube y una sesión de la nube sobre él para el agente `agent`. */
function cloudFor(agent: Agent, steps: Parameters<typeof startFakeOpenAI>[0]) {
  server = startFakeOpenAI(steps)
  const egress = createEgress({ level: () => "any", consent: async () => true, secretValues: () => [], webInLocal: false })
  const provider = new OpenAICompatProvider({ profile: openrouterProfile, key: "k".repeat(20), egress, level: () => "any", baseUrl: server.url })
  return agent.useSession((h) => new CloudSession(h, { router: pinnedRouter(provider, "openrouter:m:free"), system: () => "C", maxTokens: 8192, outputLimit: () => ({ chars: 40000, lines: 2000 }) }))
}

const sse = (content: string, reasoning?: string) => ({ kind: "sse" as const, events: [...(reasoning ? [chunk({ reasoning })] : []), chunk({ content }, "stop"), DONE] })

describe("switching providers: the local cache stays equal to the template", () => {
  test("a local tool-loop turn followed by a cloud turn: the local turn loses its reasoning, the cloud tool calls are plain text", async () => {
    const r = await makeAgent({
      responses: [reply({ think: "plan a", calls: [{ name: "read_file", arguments: { path: "README.md" } }] }), reply({ think: "plan b", text: "Done." }), reply({ think: "z", text: "Local after." })],
    })
    expect(await r.agent.send("read it")).toBe("done")
    const local = r.agent.session
    cloudFor(r.agent, [
      { kind: "sse", events: [chunk({ reasoning: "cloud plan" }), chunk({ tool_calls: [{ index: 0, id: "call_x", function: { name: "read_file", arguments: '{"path":"README.md"}' } }] }), chunk({}, "tool_calls"), DONE] },
      sse("Cloud read it: <tool_call> is just text here.", "more cloud thoughts"),
    ])
    expect(await r.agent.send("read it in the cloud")).toBe("done")
    r.agent.setSession(local)
    const feedsBefore = r.feeds.length
    const wireBefore = r.wireFeeds.length
    expect(await r.agent.send("and now?")).toBe("done")
    const newFeeds = r.feeds.slice(feedsBefore).join("")
    expect(newFeeds).not.toContain("read it\n")
    expect(newFeeds).not.toContain("cloud plan")
    expect(newFeeds).not.toContain("more cloud thoughts")
    // el texto de la nube que parece un especial va sin marcar
    expect(r.wireFeeds.slice(wireBefore).join("")).toContain("Cloud read it: <tool_call> is just text here.")
    expect(await r.dump()).toBe(renderConversation(localView(r.agent.messages), r.tools.specs(), { addGenerationPrompt: false, think: r.agent.think }))
    await checkKv(r.agent)
    await r.engine.quit()
  })

  test("the reasoning of the previous local turn stays when re-reading it costs too much (like stripPreviousThinking)", async () => {
    const r = await makeAgent({ responses: [reply({ think: "plan", text: "A." }), reply({ think: "x", text: "B." })], config: { stripThinkingMaxRefeed: 0 } })
    expect(await r.agent.send("q1")).toBe("done")
    const local = r.agent.session
    cloudFor(r.agent, [sse("Cloud.")])
    expect(await r.agent.send("q2")).toBe("done")
    r.agent.setSession(local)
    const feedsBefore = r.feeds.length
    expect(await r.agent.send("q3")).toBe("done")
    expect(r.feeds.slice(feedsBefore).join("")).not.toContain("A.")
    expect(await r.dump()).toContain("<think>\nplan\n</think>")
    await checkKv(r.agent)
    await r.engine.quit()
  })

  test("the conversation no longer fits the local engine: it is summarized instead of read again", async () => {
    const r = await makeAgent({ responses: [reply({ text: "L1." }), "Short summary.", reply({ think: "t", text: "After." })], config: { maxRefeedTokens: 300 } })
    expect(await r.agent.send("first")).toBe("done")
    const local = r.agent.session
    cloudFor(r.agent, [sse("Cloud " + "long ".repeat(400))])
    expect(await r.agent.send("cloud")).toBe("done")
    r.agent.setSession(local)
    expect(await r.agent.send("next")).toBe("done")
    const notices = r.events.filter((e): e is Extract<AgentEvent, { type: "notice" }> => e.type === "notice").map((e) => e.text)
    expect(notices.join("\n")).toContain("too long to read again, so it is being summarized")
    expect(r.agent.messages[1]!.content).toContain("Short summary.")
    expect(r.agent.messages.at(-1)).toMatchObject({ content: "After." })
    expect(await r.dump()).toBe(renderConversation(localView(r.agent.messages), r.tools.specs(), { addGenerationPrompt: false, think: r.agent.think }))
    await checkKv(r.agent)
    await r.engine.quit()
  })

  test("the cloud undid a local turn: the local engine TRUNCs to the common prefix and reads nothing again", async () => {
    const r = await makeAgent({ responses: [reply({ text: "L1." }), reply({ think: "t", text: "L2." })] })
    expect(await r.agent.send("first")).toBe("done")
    const local = r.agent.session
    const sysEnd = r.agent.kvStart[1]!
    const cloud = cloudFor(r.agent, [])
    await cloud.truncateTo(1)
    r.agent.setSession(local)
    const feedsBefore = r.feeds.length
    expect(await r.agent.catchUp()).toBe(false)
    expect(r.agent.pos).toBe(sysEnd)
    expect(r.feeds.length).toBe(feedsBefore)
    expect(await r.agent.send("again")).toBe("done")
    expect(r.feeds.slice(feedsBefore).join("")).not.toContain("first")
    expect(await r.dump()).toBe(renderConversation(localView(r.agent.messages), r.tools.specs(), { addGenerationPrompt: false, think: r.agent.think }))
    await r.engine.quit()
  })

  test("/undo of the cloud turn while back on the local engine, then a new message", async () => {
    const r = await makeAgent({ responses: [reply({ think: "t", text: "L1." }), reply({ think: "t", text: "L2." })] })
    expect(await r.agent.send("first")).toBe("done")
    const local = r.agent.session
    cloudFor(r.agent, [sse("Cloud.")])
    expect(await r.agent.send("cloud turn")).toBe("done")
    r.agent.setSession(local)
    await local.truncateTo(3)
    expect(r.agent.messages.length).toBe(3)
    expect(await r.agent.send("again")).toBe("done")
    expect(await r.dump()).toBe(renderConversation(localView(r.agent.messages), r.tools.specs(), { addGenerationPrompt: false, think: r.agent.think }))
    await checkKv(r.agent)
    await r.engine.quit()
  })

  test("a local-only conversation never notices a switch (no cache events, nothing read again)", async () => {
    const r = await makeAgent({ responses: [reply({ think: "a", text: "One." }), reply({ think: "b", text: "Two." })], config: { stripThinkingMaxRefeed: 100000 } })
    expect(await r.agent.send("first")).toBe("done")
    const feedsBefore = r.feeds.length
    expect(await r.agent.catchUp()).toBe(false)
    expect(r.feeds.length).toBe(feedsBefore)
    expect(await r.agent.send("second")).toBe("done")
    expect(r.events.some((e) => e.type === "cache")).toBe(false)
    expect(await r.dump()).toBe(r.template())
    await r.engine.quit()
  })
})

describe("switching providers: one environment note, the local one", () => {
  const E = { cwd: "/w", date: "2026-12-01", platform: "linux", gitRepo: true }
  const LOCAL_MEMORY = "Answer briefly."
  const CLOUD_MEMORY = "Answer briefly.\nAnd here is more memory that only fits in the cloud budget."

  async function rig(responses: string[]) {
    const dir = tempDir()
    const config = defaultConfig({ HOME: dir })
    const engine = await startFake({ responses, ctx: 32768 })
    const feeds: string[] = []
    recordFeeds(engine, feeds)
    const events: AgentEvent[] = []
    const tools = new ToolRegistry()
    let agent: Agent | null = null
    // como el controlador: la memoria según la sesión activa (otro tope en la nube)
    const note = () => envNote(E, agent && agent.session !== agent.local ? CLOUD_MEMORY : LOCAL_MEMORY)
    agent = new Agent({ engine, tools, policy: new PermissionPolicy(config.permissions, dir), config, cwd: dir, system: "LOCAL", envNote: note, ask: async () => "once", emit: (e) => events.push(e) })
    await agent.init()
    const a = agent
    const template = () => renderConversation(localView(a.messages), tools.specs(), { addGenerationPrompt: false, think: a.think })
    return { agent: a, engine, feeds, events, template }
  }
  const envCount = (s: string) => s.split("<environment>\n").length - 1

  test("local -> cloud -> local keeps the first message byte for byte and reads none of it again", async () => {
    const r = await rig([reply({ text: "L1." }), reply({ think: "t", text: "L2." })])
    expect(await r.agent.send("hello")).toBe("done")
    const first = r.agent.messages[1]!
    expect(first.content).toBe(envNote(E, LOCAL_MEMORY) + "hello")
    const local = r.agent.session
    cloudFor(r.agent, [sse("From the cloud.")])
    expect(await r.agent.send("cloud question")).toBe("done")
    expect(server!.requests[0]!.body.messages[1].content).toBe(first.content)
    r.agent.setSession(local)
    const before = r.feeds.length
    expect(await r.agent.send("local question")).toBe("done")
    expect(r.agent.messages[1]).toBe(first)
    const fed = r.feeds.slice(before).join("")
    expect(fed).not.toContain("<environment>")
    expect(fed).not.toContain("hello")
    expect(r.agent.messages.filter((m) => m.role === "user" && envCount(m.content) > 0).length).toBe(1)
    const dump = await r.engine.dump()
    expect(envCount(dump)).toBe(1)
    expect(dump).toBe(r.template())
    await r.engine.quit()
  })

  test("a conversation started in the cloud gets the local note (local memory) when the local engine takes over", async () => {
    const r = await rig([reply({ think: "t", text: "L1." })])
    const local = r.agent.session
    cloudFor(r.agent, [sse("From the cloud.")])
    expect(await r.agent.send("hello")).toBe("done")
    expect(r.agent.messages[1]!.content).toBe(envNote(E, CLOUD_MEMORY) + "hello")
    r.agent.setSession(local)
    expect(await r.agent.send("local question")).toBe("done")
    expect(r.agent.messages[1]!.content).toBe(envNote(E, LOCAL_MEMORY) + "hello")
    expect(stripEnvNote(r.agent.messages[1]!.content)).toBe("hello")
    expect(r.agent.messages.filter((m) => m.role === "user" && envCount(m.content) > 0).length).toBe(1)
    const dump = await r.engine.dump()
    expect(envCount(dump)).toBe(1)
    expect(dump).not.toContain("only fits in the cloud budget")
    expect(dump).toBe(r.template())
    await r.engine.quit()
  })

  test("after a cloud compaction the summary carries the local note", async () => {
    const r = await rig([reply({ text: "L1." }), reply({ think: "t", text: "L2." })])
    expect(await r.agent.send("hello")).toBe("done")
    const local = r.agent.session
    cloudFor(r.agent, [sse("Summary.")])
    await r.agent.compact()
    expect(r.agent.messages[1]!.content.startsWith(envNote(E, CLOUD_MEMORY))).toBe(true)
    r.agent.setSession(local)
    expect(await r.agent.send("next")).toBe("done")
    expect(r.agent.messages[1]!.content.startsWith(envNote(E, LOCAL_MEMORY))).toBe(true)
    expect(r.agent.messages[1]!.content).toContain("Summary.")
    const dump = await r.engine.dump()
    expect(envCount(dump)).toBe(1)
    expect(dump).toBe(r.template())
    await r.engine.quit()
  })
})

describe("/model local", () => {
  async function controller(o: { local: string[]; cloud: Parameters<typeof startFakeOpenAI>[0]; config?: Partial<ChimpConfig> }) {
    server = startFakeOpenAI(o.cloud)
    const root = tempDir()
    const home = tempDir()
    mkdirSync(join(home, ".config", "chimp"), { recursive: true })
    writeFileSync(join(root, "AGENTS.md"), "Answer in Mexican Spanish.")
    const base = defaultConfig({ HOME: home })
    // el motor local hasta el primer /model (desde la Task 29, sin pin el ruteo es automático y el nivel aquí es any)
    const config = { ...base, routing: { ...base.routing, pin: "local" }, ...o.config }
    const store = new UiStore(initialState({ cwd: root, model: "m", theme: "tokyo-night", think: true, expectedLoadMs: 0 }))
    const { secrets } = Secrets.load({ env: { OPENROUTER_API_KEY: "sk-or-v1-" + "d4".repeat(32) }, path: join(home, "none.json"), providers: config.providers })
    const consent = new ConsentStore(join(home, ".config", "chimp", "consent.json"))
    consent.set("openrouter", true)
    const privacy = new PrivacyState({ level: "any", source: "test" })
    const egress = createEgress({ level: () => privacy.level, consent: async (p) => consent.get(p) === true, secretValues: () => secrets.values(), webInLocal: false })
    const catalog = new Catalog({ bundledPath: join(home, "none.json"), cachePath: join(home, "cache.json"), level: () => privacy.level })
    const providers = new ProviderSet({ secrets, egress, level: () => privacy.level, catalog, config, baseUrls: { openrouter: server.url } })
    const sessions = new SessionStore(join(tempDir(), "sessions"))
    const c = new Controller({
      config,
      cwd: root,
      engineCommand: fakeCommand({ responses: o.local, ctx: 32768 }),
      store,
      sessions,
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
    const notices = () => store.getState().items.filter((i) => i.kind === "notice").map((i) => (i as { text: string }).text)
    const settle = async (n: number) => {
      const until = Date.now() + 10_000
      while ((c.busy || (c.agent?.messages.filter((m) => m.role === "assistant").length ?? 0) < n) && Date.now() < until) await Bun.sleep(10)
    }
    await c.start()
    const feeds: string[] = []
    recordFeeds(c.agent!.engine, feeds)
    return { c, notices, settle, feeds, sessions, root }
  }

  test("reads only the new messages now, with one environment note in the cache", async () => {
    const t = await controller({ local: [reply({ text: "Local uno." }), reply({ text: "Local dos." })], cloud: [sse("Hola desde la nube.")] })
    t.c.submit("primera pregunta")
    await t.settle(1)
    const first = t.c.agent!.messages[1]!
    await t.c.command("model", "openrouter:m:free")
    t.c.submit("segunda pregunta")
    await t.settle(2)
    const before = t.feeds.length
    await t.c.command("model", "local")
    expect(t.c.agent!.session).toBe(t.c.agent!.local)
    expect(t.notices().join("\n")).toContain("Using the local engine")
    const caughtUp = t.feeds.slice(before).join("")
    expect(caughtUp).toContain("segunda pregunta")
    expect(caughtUp).toContain("Hola desde la nube.")
    expect(caughtUp).not.toContain("primera pregunta")
    expect(caughtUp).not.toContain("Mexican Spanish")
    expect(t.c.agent!.cacheValid).toBe(true)
    t.c.submit("tercera")
    await t.settle(3)
    expect(t.c.agent!.messages.at(-1)).toMatchObject({ content: "Local dos." })
    expect(t.c.agent!.messages[1]).toBe(first)
    const dump = await t.c.agent!.engine.dump()
    expect(dump.split("<environment>\n").length - 1).toBe(1)
    expect(dump.split("<project-memory>\n").length - 1).toBe(1)
    expect(server!.requests.filter((q) => q.method === "POST").length).toBe(1)
    await t.c.exit()
  })

  test("a conversation that no longer fits is summarized and continues in a new session", async () => {
    const t = await controller({ local: [reply({ text: "Local uno." }), "Resumen corto.", reply({ text: "Local dos." })], cloud: [sse("Nube " + "larga ".repeat(400))], config: { maxRefeedTokens: 300 } })
    t.c.submit("primera pregunta")
    await t.settle(1)
    await t.c.command("model", "openrouter:m:free")
    t.c.submit("segunda pregunta")
    await t.settle(2)
    const sessionsBefore = t.sessions.list(t.root).length
    await t.c.command("model", "local")
    expect(t.notices().join("\n")).toContain("continues as a summary in session")
    expect(t.c.agent!.messages[1]!.content).toContain("Resumen corto.")
    t.c.submit("tercera")
    await t.settle(2)
    expect(t.c.agent!.messages.at(-1)).toMatchObject({ content: "Local dos." })
    expect(t.sessions.list(t.root).length).toBe(sessionsBefore + 1)
    await t.c.exit()
  })
})
