import { afterEach, describe, expect, test } from "bun:test"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import type { AgentEvent } from "../src/agent/events"
import { stripEnvNote } from "../src/agent/prompt"
import { Controller } from "../src/app/controller"
import { Catalog, MODELS_DEV_URL } from "../src/catalog/models-dev"
import { defaultConfig } from "../src/config"
import { Agent } from "../src/core/loop"
import { createEgress } from "../src/net/egress"
import { ConsentStore, PrivacyState } from "../src/privacy"
import type { Msg } from "../src/core/conversation"
import { CloudSession } from "../src/providers/cloud"
import { Estimator } from "../src/providers/estimate"
import { OpenAICompatProvider } from "../src/providers/openai-compat"
import { openrouterProfile } from "../src/providers/profiles/openrouter"
import { parseModelRef, ProviderSet } from "../src/providers/registry"
import { PermissionPolicy } from "../src/permissions"
import { Limiter } from "../src/router/limiter"
import { Router } from "../src/router/router"
import { RouterState } from "../src/router/state"
import { Secrets } from "../src/secrets"
import { SessionStore } from "../src/sessions"
import { ToolRegistry } from "../src/tools/registry"
import { initialState, UiStore } from "../src/ui/state"
import { reply } from "./agent-helpers"
import { chunk, DONE, startFakeOpenAI, usageChunk, type FakeServer } from "./fixtures/fake-openai"
import { pinnedRouter } from "./fixtures/pinned-router"
import { fakeCommand, startFake, tempDir } from "./helpers"

let server: FakeServer | null = null
afterEach(() => server?.stop())

async function rig(steps: Parameters<typeof startFakeOpenAI>[0]) {
  server = startFakeOpenAI(steps)
  const dir = tempDir()
  writeFileSync(join(dir, "a.txt"), "hello\n")
  const config = defaultConfig({ HOME: dir })
  // 32k: el preámbulo local con las descripciones completas de las herramientas no cabe en los 4,096 por omisión
  const engine = await startFake({ responses: [], ctx: 32768 })
  const events: AgentEvent[] = []
  const egress = createEgress({ level: () => "any", consent: async () => true, secretValues: () => [], webInLocal: false })
  const provider = new OpenAICompatProvider({ profile: openrouterProfile, key: "k".repeat(20), egress, level: () => "any", baseUrl: server.url })
  const agent = new Agent({ engine, tools: new ToolRegistry(), policy: new PermissionPolicy(config.permissions, dir), config, cwd: dir, system: "LOCAL", envNote: "<environment>\nx\n</environment>\n\n", ask: async () => "once", emit: (e) => events.push(e) })
  await agent.init()
  const router = pinnedRouter(provider, "openrouter:m:free", (e) => events.push(e))
  agent.useSession((h) => new CloudSession(h, { router, system: () => "CLOUD SYS", maxTokens: 8192, outputLimit: () => ({ chars: 40000, lines: 2000 }) }))
  return { agent, events, engine, dir }
}

describe("cloud session", () => {
  test("a turn with a tool call: ids, origin, structured events, results with toolCallId", async () => {
    const r = await rig([
      { kind: "sse", events: [chunk({ tool_calls: [{ index: 0, id: "call_q", function: { name: "read_file", arguments: '{"path":"a.txt"}' } }] }), chunk({}, "tool_calls"), usageChunk(100, 10), DONE] },
      { kind: "sse", events: [chunk({ reasoning: "done reading" }), chunk({ content: "It says hello." }, "stop"), usageChunk(130, 8), DONE] },
    ])
    expect(await r.agent.send("what is in a.txt?")).toBe("done")
    expect(r.agent.messages.map((m) => m.role)).toEqual(["system", "user", "assistant", "tool", "assistant"])
    expect(r.agent.messages[3]).toMatchObject({ role: "tool", toolCallId: "call_q", name: "read_file", status: "ok" })
    expect(r.agent.messages[4]).toMatchObject({ content: "It says hello.", origin: { provider: "openrouter", model: "m:free" }, usage: { prompt: 130, completion: 8 } })
    const second = server!.requests[1]!.body
    expect(second.messages[0]).toEqual({ role: "system", content: "CLOUD SYS" })
    expect(second.messages.at(-1)).toMatchObject({ role: "tool", tool_call_id: "call_q" })
    expect(r.events.find((e) => e.type === "assistant-start")).toMatchObject({ origin: { provider: "openrouter", model: "m:free" } })
    expect(r.events.some((e) => e.type === "assistant-delta" && e.content === "It says hello.")).toBe(true)
    await r.engine.quit()
  })

  test("Esc before anything visible returns the question to the input", async () => {
    const r = await rig([{ kind: "hang" }])
    const p = r.agent.send("slow?")
    await Bun.sleep(100)
    r.agent.interrupt()
    expect(await p).toBe("interrupted")
    expect(r.agent.messages.map((m) => m.role)).toEqual(["system"])
    expect(r.events.some((e) => e.type === "user-returned")).toBe(true)
    await r.engine.quit()
  })

  test("an HTTP error without fallback ends the turn with a notice and no key in it", async () => {
    const r = await rig([{ kind: "json", status: 401, body: { error: { message: "invalid key" } } }])
    expect(await r.agent.send("hi")).toBe("error")
    const n = r.events.filter((e) => e.type === "notice").map((e) => (e as { text: string }).text).join("\n")
    expect(n).toContain("openrouter")
    expect(n).not.toContain("k".repeat(20))
    await r.engine.quit()
  })

  test("/compact in the cloud summarizes with the same model and keeps the system message object", async () => {
    const r = await rig([
      { kind: "sse", events: [chunk({ content: "One." }, "stop"), DONE] },
      { kind: "sse", events: [chunk({ content: "The user said hi." }, "stop"), DONE] },
    ])
    const sys = r.agent.messages[0]
    await r.agent.send("hi")
    await r.agent.compact()
    expect(r.agent.messages[0]).toBe(sys)
    expect(r.agent.messages[1]!.content).toContain("The user said hi.")
    expect(server!.requests[1]!.body.messages.at(-1).content).toContain("Summarize our conversation")
    expect(server!.requests[1]!.body.tools).toBeUndefined()
    await r.engine.quit()
  })

  test("/compact does not accept a summary cut off by the output limit", async () => {
    const r = await rig([
      { kind: "sse", events: [chunk({ content: "One." }, "stop"), DONE] },
      { kind: "sse", events: [chunk({ content: "The user said" }, "length"), DONE] },
    ])
    await r.agent.send("hi")
    const before = r.agent.messages.length
    await expect(r.agent.compact()).rejects.toThrow("summary was cut off")
    expect(r.agent.messages.length).toBe(before)
    await r.engine.quit()
  })

  test("model references", () => {
    expect(parseModelRef("openrouter:nvidia/nemotron-3-ultra-550b-a55b:free")).toEqual({ provider: "openrouter", model: "nvidia/nemotron-3-ultra-550b-a55b:free" })
    expect(parseModelRef("local")).toBeNull()
    expect(parseModelRef("nocolon")).toBeNull()
  })
})

describe("cloud session: calls that cannot run", () => {
  test("a call with broken JSON gets an error result with its id (cloud wording) and the history stays valid", async () => {
    const r = await rig([
      { kind: "sse", events: [chunk({ tool_calls: [{ index: 0, id: "call_bad", function: { name: "read_file", arguments: "path = a.txt" } }] }), chunk({}, "tool_calls"), DONE] },
      { kind: "sse", events: [chunk({ content: "Sorry." }, "stop"), DONE] },
    ])
    expect(await r.agent.send("read a.txt")).toBe("done")
    expect(r.agent.messages.map((m) => m.role)).toEqual(["system", "user", "assistant", "tool", "assistant"])
    const res = r.agent.messages[3]!
    expect(res).toMatchObject({ role: "tool", toolCallId: "call_bad", status: "error" })
    expect(res.content).toContain("Call the tool again with valid JSON arguments.")
    expect(res.content).not.toContain("<tool_call>")
    // la llamada inválida va como texto con su resultado: ningún tool_call queda sin respuesta
    const second = server!.requests[1]!.body
    expect(JSON.stringify(second.messages)).toContain("[invalid tool call]")
    expect(second.messages.some((m: { tool_calls?: unknown }) => m.tool_calls !== undefined)).toBe(false)
    await r.engine.quit()
  })

  test("finish length: a complete call runs; a call cut off by the limit is answered with a cut-off error", async () => {
    const r = await rig([
      {
        kind: "sse",
        events: [
          chunk({ tool_calls: [{ index: 0, id: "call_ok", function: { name: "read_file", arguments: '{"path":"a.txt"}' } }] }),
          chunk({ tool_calls: [{ index: 1, id: "call_cut", function: { name: "write_file", arguments: '{"path":"b.txt","content":"abc' } }] }),
          chunk({}, "length"),
          DONE,
        ],
      },
      { kind: "sse", events: [chunk({ content: "Done." }, "stop"), DONE] },
    ])
    expect(await r.agent.send("go")).toBe("done")
    const tools = r.agent.messages.filter((m) => m.role === "tool")
    expect(tools[0]).toMatchObject({ toolCallId: "call_ok", status: "ok" })
    expect(tools[0]!.content).toContain("hello")
    expect(tools[1]).toMatchObject({ toolCallId: "call_cut", status: "error" })
    expect(tools[1]!.content).toContain("output limit of 8192 tokens")
    expect(r.events.some((e) => e.type === "assistant-end" && e.reason === "limit")).toBe(true)
    await r.engine.quit()
  })

  test("calls without an id get one from chimp, so their results keep the pairing", async () => {
    const r = await rig([
      { kind: "sse", events: [chunk({ tool_calls: [{ index: 0, function: { name: "read_file", arguments: '{"path":"a.txt"}' } }] }), chunk({}, "tool_calls"), DONE] },
      { kind: "sse", events: [chunk({ content: "Ok." }, "stop"), DONE] },
    ])
    expect(await r.agent.send("read")).toBe("done")
    const a = r.agent.messages[2]!
    const id = a.role === "assistant" ? a.toolCalls?.[0]?.id : undefined
    expect(id).toMatch(/^chimp_call_\d+$/)
    expect(r.agent.messages[3]).toMatchObject({ role: "tool", toolCallId: id })
    await r.engine.quit()
  })

  test("a 400 about the history is retried once with the current turn flattened", async () => {
    const r = await rig([
      { kind: "sse", events: [chunk({ tool_calls: [{ index: 0, id: "call_q", function: { name: "read_file", arguments: '{"path":"a.txt"}' } }] }), chunk({}, "tool_calls"), DONE] },
      { kind: "json", status: 400, body: { error: { message: "Invalid messages.2: missing thought_signature" } } },
      { kind: "sse", events: [chunk({ content: "Hello." }, "stop"), DONE] },
    ])
    expect(await r.agent.send("read")).toBe("done")
    expect(server!.requests.length).toBe(3)
    const flat = server!.requests[2]!.body.messages as { role: string; content: string }[]
    expect(flat.map((m) => m.role)).toEqual(["system", "user"])
    expect(flat[1]!.content).toContain("Tool calls made so far in this turn")
    expect(r.agent.messages.at(-1)).toMatchObject({ role: "assistant", content: "Hello." })
    await r.engine.quit()
  })

  test("an answer interrupted with text keeps the partial answer", async () => {
    const r = await rig([{ kind: "sse", events: [chunk({ content: "Partial" })], hangAfter: true }])
    const p = r.agent.send("long?")
    const until = Date.now() + 5000
    while (!r.events.some((e) => e.type === "assistant-delta") && Date.now() < until) await Bun.sleep(10)
    r.agent.interrupt()
    expect(await p).toBe("interrupted")
    expect(r.agent.messages.map((m) => m.role)).toEqual(["system", "user", "assistant"])
    expect(r.agent.messages[2]).toMatchObject({ content: "Partial", origin: { provider: "openrouter", model: "m:free" } })
    await r.engine.quit()
  })
})

describe("providers: debug log and catalog egress", () => {
  test("an OpenRouter error goes to the debug log with provider_name and raw, never the key", async () => {
    server = startFakeOpenAI([{ kind: "json", status: 502, body: { error: { message: "Provider returned error", code: 502, metadata: { provider_name: "Chutes", raw: "upstream exploded" } } } }])
    const key = "sk-or-v1-" + "a1".repeat(32)
    const lines: string[] = []
    const egress = createEgress({ level: () => "any", consent: async () => true, secretValues: () => [key], webInLocal: false })
    const p = new OpenAICompatProvider({ profile: openrouterProfile, key, egress, level: () => "any", baseUrl: server.url, log: (l) => lines.push(l) })
    const conv = { messages: [{ role: "system" as const, content: "" }, { role: "user" as const, content: "hi" }] }
    await expect(p.generate({ conv, model: "m:free", tools: [], maxTokens: 10, think: false, class: "heavy", system: "s" }, () => {}, new AbortController().signal)).rejects.toThrow()
    expect(lines.length).toBe(1)
    expect(lines[0]).toContain('provider_name="Chutes"')
    expect(lines[0]).toContain('raw="upstream exploded"')
    expect(lines.join("\n")).not.toContain(key)
  })

  test("refreshing the models.dev catalog never asks for consent (public metadata)", async () => {
    const dir = tempDir()
    let asked = 0
    const urls: string[] = []
    const body = JSON.stringify({ openrouter: { models: { "x/y:free": { tool_call: true, limit: { context: 1000, output: 100 } } } } })
    const egress = createEgress({
      level: () => "any",
      consent: async () => {
        asked++
        return false
      },
      secretValues: () => [],
      webInLocal: false,
      fetchImpl: (async (u: string) => {
        urls.push(String(u))
        return new Response(body, { status: 200 })
      }) as unknown as typeof fetch,
    })
    const cat = new Catalog({ bundledPath: join(dir, "none.json"), cachePath: join(dir, "cache", "models-dev.json"), egress, level: () => "any" })
    expect(await cat.refresh()).toBe("network")
    expect(urls).toEqual([MODELS_DEV_URL])
    expect(asked).toBe(0)
    expect(cat.info("openrouter", "x/y:free")).toMatchObject({ context: 1000, tools: true })
  })
})

describe("/model", () => {
  test("pins a cloud model (cloud system prompt, memory in the first message, pin saved) and /model local goes back", async () => {
    server = startFakeOpenAI([{ kind: "sse", events: [chunk({ content: "Hola desde la nube." }, "stop"), DONE] }])
    const root = tempDir()
    const home = tempDir()
    mkdirSync(join(home, ".config", "chimp"), { recursive: true })
    writeFileSync(join(root, "AGENTS.md"), "Answer in Mexican Spanish.")
    const config = defaultConfig({ HOME: home })
    const store = new UiStore(initialState({ cwd: root, model: "m", theme: "tokyo-night", think: true, expectedLoadMs: 0 }))
    const key = "sk-or-v1-" + "b2".repeat(32)
    const { secrets } = Secrets.load({ env: { OPENROUTER_API_KEY: key }, path: join(home, "none.json"), providers: config.providers })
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
      engineCommand: fakeCommand({ responses: [reply({ text: "Local otra vez." })], ctx: 32768 }),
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
    await c.command("model", "nope:x")
    expect(notices().at(-1)).toContain('Unknown or unavailable model "nope:x"')
    await c.command("model", "openrouter:m:free")
    expect(notices().at(-1)).toContain("Using openrouter · m:free (pinned)")
    expect(notices().at(-1)).not.toContain("No consent")
    expect(store.getState().route).toMatchObject({ provider: "openrouter", model: "m:free" })
    // /model sin argumento abre el selector (Task 32): el activo, la llave de dónde viene (nunca la llave)
    await c.command("model", "")
    const picker = store.getState().picker!
    expect(picker.active).toBe("openrouter:m:free (pinned)")
    expect(picker.current).toBe("openrouter:m:free")
    expect(picker.notes?.openrouter).toContain("key: env OPENROUTER_API_KEY")
    expect(JSON.stringify(picker)).not.toContain(key)
    c.pickModel(null)
    expect(store.getState().picker).toBeNull()
    await c.command("memory", "")
    expect(notices().at(-1)).toContain("sent to: openrouter (m:free)")
    c.submit("hola")
    await settle(1)
    const body = chatRequests()[0]!.body
    expect(body.messages[0].content).toContain("the current model is m:free via openrouter")
    expect(body.messages[0].content).not.toContain("Working directory:")
    expect(body.messages[0].content).not.toContain("Mexican Spanish")
    expect(body.messages[1].content).toContain("<project-memory>")
    expect(body.messages[1].content).toContain("Answer in Mexican Spanish.")
    expect(stripEnvNote(body.messages[1].content)).toBe("hola")
    expect(JSON.stringify(body)).not.toContain(key)
    expect(c.agent!.messages.at(-1)).toMatchObject({ content: "Hola desde la nube.", origin: { provider: "openrouter" } })
    const saved = sessions.load(sessions.list(root)[0]!.id)
    expect(saved.pin).toBe("openrouter:m:free")
    expect(saved.privacy).toBe("any")
    await c.command("model", "local")
    expect(c.agent!.session).toBe(c.agent!.local)
    expect(notices().join("\n")).toContain("Using the local engine")
    c.submit("otra")
    await settle(2)
    expect(c.agent!.messages.at(-1)).toMatchObject({ content: "Local otra vez." })
    expect(chatRequests().length).toBe(1)
    await c.exit()
  })

  test("a local privacy level refuses to pin a cloud model", async () => {
    const root = tempDir()
    const home = tempDir()
    const config = defaultConfig({ HOME: home })
    const store = new UiStore(initialState({ cwd: root, model: "m", theme: "tokyo-night", think: true, expectedLoadMs: 0 }))
    const { secrets } = Secrets.load({ env: { OPENROUTER_API_KEY: "sk-or-v1-" + "c3".repeat(32) }, path: join(home, "none.json"), providers: config.providers })
    const privacy = new PrivacyState({ level: "local", source: "test" })
    const egress = createEgress({ level: () => privacy.level, consent: async () => true, secretValues: () => secrets.values(), webInLocal: false })
    const catalog = new Catalog({ bundledPath: join(home, "none.json"), cachePath: join(home, "cache.json"), level: () => privacy.level })
    const c = new Controller({
      config,
      cwd: root,
      engineCommand: fakeCommand({ responses: [], ctx: 32768 }),
      store,
      sessions: new SessionStore(join(tempDir(), "sessions")),
      statePath: join(tempDir(), "state.json"),
      dataDir: tempDir("chimp-data-"),
      protectedDirs: [join(home, ".config", "chimp")],
      secrets,
      privacy,
      egress,
      catalog,
      onExit: () => {},
    })
    await c.start()
    await c.command("model", "openrouter:m:free")
    const last = store.getState().items.filter((i) => i.kind === "notice").at(-1) as { text: string }
    expect(last.text).toContain("privacy level of this project is local")
    expect(c.agent!.session).toBe(c.agent!.local)
    await c.exit()
  })
})

describe("/model consent (choice dialog)", () => {
  async function make(consentSet: boolean) {
    server = startFakeOpenAI([{ kind: "sse", events: [chunk({ content: "Hola." }, "stop"), DONE] }])
    const root = tempDir()
    const home = tempDir()
    mkdirSync(join(home, ".config", "chimp"), { recursive: true })
    const config = defaultConfig({ HOME: home })
    const store = new UiStore(initialState({ cwd: root, model: "m", theme: "tokyo-night", think: true, expectedLoadMs: 0 }))
    const { secrets } = Secrets.load({ env: { OPENROUTER_API_KEY: "sk-or-v1-" + "e5".repeat(32) }, path: join(home, "none.json"), providers: config.providers })
    const consentPath = join(home, ".config", "chimp", "consent.json")
    const consent = new ConsentStore(consentPath)
    if (consentSet) consent.set("openrouter", true)
    const privacy = new PrivacyState({ level: "any", source: "test" })
    const egress = createEgress({ level: () => privacy.level, consent: async (p) => consent.get(p) === true, secretValues: () => secrets.values(), webInLocal: false })
    const catalog = new Catalog({ bundledPath: join(home, "none.json"), cachePath: join(home, "cache.json"), level: () => privacy.level })
    const providers = new ProviderSet({ secrets, egress, level: () => privacy.level, catalog, config, baseUrls: { openrouter: server.url } })
    const c = new Controller({
      config,
      cwd: root,
      engineCommand: fakeCommand({ responses: [], ctx: 32768 }),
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
    const notices = () => store.getState().items.filter((i) => i.kind === "notice").map((i) => (i as { text: string }).text)
    await c.start()
    const dialog = async () => {
      const until = Date.now() + 5000
      while (!store.getState().choice && Date.now() < until) await Bun.sleep(5)
      return store.getState().choice
    }
    return { c, store, notices, consent, consentPath, dialog }
  }

  test("an answer of yes saves the consent and the next message reaches the server", async () => {
    const r = await make(false)
    const done = r.c.command("model", "openrouter:m:free")
    const req = await r.dialog()
    expect(req!.title).toBe("Send conversations and files to openrouter? (all projects)")
    expect(req!.lines).toContain("https://openrouter.ai/docs/features/privacy-and-logging")
    expect(req!.options.map((o) => o.key)).toEqual(["y", "n"])
    expect(req!.options[0]!.alias).toEqual(["s"])
    expect(r.store.getState().permission).toBeNull()
    r.c.answerChoice(req!.id, "y")
    await done
    expect(JSON.parse(readFileSync(r.consentPath, "utf8")).openrouter.consent).toBe(true)
    expect(r.notices().at(-1)).toContain("Using openrouter · m:free (pinned)")
    expect(r.notices().at(-1)).not.toContain("No consent")
    r.c.submit("hola")
    const until = Date.now() + 10_000
    while (chatRequests().length < 1 && Date.now() < until) await Bun.sleep(10)
    expect(chatRequests().length).toBe(1)
    await r.c.exit()
  })

  test("Esc stores nothing and does not pin; no is saved (excluded); a recorded consent skips the dialog", async () => {
    const r = await make(false)
    // Task 31: con el motor perezoso la sesión de arranque es la de la nube (ruteo automático); "no fija" = ni pin ni cambio
    const before = r.c.agent!.session
    let done = r.c.command("model", "openrouter:m:free")
    r.c.answerChoice((await r.dialog())!.id, null)
    await done
    expect(existsSync(r.consentPath)).toBe(false)
    expect(r.notices().at(-1)).toContain("not pinned")
    expect(r.c.agent!.session).toBe(before)
    expect(r.c.router!.pin).toBeNull()
    done = r.c.command("model", "openrouter:m:free")
    r.c.answerChoice((await r.dialog())!.id, "n")
    await done
    expect(r.consent.get("openrouter")).toBe(false)
    expect(r.notices().at(-1)).toContain("/privacy consent openrouter on")
    expect(r.c.agent!.session).toBe(before)
    expect(r.c.router!.pin).toBeNull()
    await r.c.exit()
    const k = await make(true)
    await k.c.command("model", "openrouter:m:free")
    expect(k.store.getState().choice).toBeNull()
    expect(k.notices().at(-1)).toContain("(pinned)")
    await k.c.exit()
  })

  test("an unknown argument that looks like a key is not echoed", async () => {
    const r = await make(true)
    const key = "sk-or-v1-" + "f6".repeat(32)
    await r.c.command("model", key)
    expect(r.notices().at(-1)).toContain("<argument hidden>")
    expect(r.notices().at(-1)).not.toContain(key)
    await r.c.command("model", "nope:" + "a".repeat(80))
    expect(r.notices().at(-1)).toContain("<argument hidden>")
    await r.c.command("model", "nope:x")
    expect(r.notices().at(-1)).toContain('"nope:x"')
    await r.c.exit()
  })
})

/** Task 30 (revisiones anteriores): una sesión de la nube sin outputLimit fijo (el de la ventana libre), con la lista de
 * modelos del servidor falso cargada (`models`: ventana grande) y un Router fijado o automático. */
async function ctxRig(steps: Parameters<typeof startFakeOpenAI>[0], o: { models?: unknown; router?: (set: ProviderSet, events: AgentEvent[]) => Router } = {}) {
  server = startFakeOpenAI(steps, o.models ? { models: o.models } : {})
  const dir = tempDir()
  const config = defaultConfig({ HOME: dir })
  const engine = await startFake({ responses: [], ctx: 32768 })
  const events: AgentEvent[] = []
  const { secrets } = Secrets.load({ env: { OPENROUTER_API_KEY: "sk-or-v1-" + "e5".repeat(32) }, path: join(dir, "none.json"), providers: config.providers })
  const egress = createEgress({ level: () => "any", consent: async () => true, secretValues: () => secrets.values(), webInLocal: false })
  const catalog = new Catalog({ bundledPath: join(dir, "b"), cachePath: join(dir, "c"), level: () => "any" })
  const set = new ProviderSet({ secrets, egress, level: () => "any", catalog, config, baseUrls: { openrouter: server.url } })
  if (o.models) await set.get("openrouter")!.refreshModels()
  const router = o.router ? o.router(set, events) : pinnedRouter(set.get("openrouter")!, "openrouter:m:free", (e) => events.push(e))
  const agent = new Agent({ engine, tools: new ToolRegistry(), policy: new PermissionPolicy(config.permissions, dir), config, cwd: dir, system: "LOCAL", ask: async () => "once", emit: (e) => events.push(e) })
  await agent.init()
  const cloud = agent.useSession((h) => new CloudSession(h, { router, system: () => "CLOUD SYS", maxTokens: 1024 })) as CloudSession
  const notices = () => events.filter((e): e is Extract<AgentEvent, { type: "notice" }> => e.type === "notice").map((e) => e.text)
  return { agent, cloud, router, events, engine, dir, notices }
}
const bigModels = (...ids: string[]) => ({ data: ids.map((id) => ({ id, context_length: 200_000, supported_parameters: ["tools"] })) })
const chatRequests = () => server!.requests.filter((q) => q.method === "POST")

describe("cloud context: carry-overs of earlier reviews (Task 30)", () => {
  test("a cloud tool result is not cut at the local 12,000 characters (the free-window limit applies); the local session keeps 12,000", async () => {
    const r = await ctxRig(
      [
        { kind: "sse", events: [chunk({ tool_calls: [{ index: 0, id: "call_big", function: { name: "read_file", arguments: '{"path":"big.txt"}' } }] }), chunk({}, "tool_calls"), usageChunk(1200, 10), DONE] },
        { kind: "sse", events: [chunk({ content: "Read it." }, "stop"), DONE] },
      ],
      { models: bigModels("m:free") },
    )
    writeFileSync(join(r.dir, "big.txt"), Array.from({ length: 300 }, (_, i) => `line ${i} `.padEnd(100, "x")).join("\n") + "\n")
    expect(r.agent.runner.toolCtx().maxOutputChars).toBe(40000)
    expect(await r.agent.send("read big.txt")).toBe("done")
    const res = r.agent.messages.find((m) => m.role === "tool")!
    expect(res.content.length).toBeGreaterThan(12000)
    expect(res.content).toContain("line 299 ")
    expect(res.content).not.toContain("characters omitted")
    expect(chatRequests()[1]!.body.messages.at(-1).content).toBe(res.content)
    r.agent.setSession(r.agent.local)
    expect(r.agent.runner.toolCtx().maxOutputChars).toBe(12000)
    await r.engine.quit()
  })

  test("a summary eaten by reasoning or empty is a clear error and the conversation stays as it was", async () => {
    const r = await ctxRig([
      { kind: "sse", events: [chunk({ content: "One." }, "stop"), DONE] },
      { kind: "sse", events: [chunk({ reasoning: "Let me think about how to summarize this..." }), chunk({}, "length"), DONE] },
      { kind: "sse", events: [chunk({ reasoning: "Hmm." }), chunk({ content: "  " }, "stop"), DONE] },
    ])
    await r.agent.send("hi")
    const before = [...r.agent.messages]
    await expect(r.agent.compact()).rejects.toThrow("spent its whole output limit of 1024 tokens reasoning and wrote no summary; the conversation was not compacted")
    await expect(r.agent.compact()).rejects.toThrow("returned an empty summary (it only wrote reasoning)")
    expect(r.agent.messages).toEqual(before)
    expect(r.agent.messages.every((m, i) => m === before[i])).toBe(true)
    // los pedidos aux: sin herramientas y con el razonamiento más bajo del perfil
    for (const q of chatRequests().slice(1)) expect(q.body).toMatchObject({ max_tokens: 1024, reasoning: { effort: "minimal" } })
    await r.engine.quit()
  })

  test("the anchor lives in the Estimator, never in the messages: a rewritten conversation (compaction, /undo) is estimated again", () => {
    const e = new Estimator()
    const m: Msg[] = [{ role: "system", content: "" }, ...Array.from({ length: 30 }, (_, i) => ({ role: "user" as const, content: `message ${i} `.padEnd(1000, "w") }))]
    const copy = JSON.stringify(m)
    e.anchor("p:m", 10_000, m, "S", 100)
    expect(JSON.stringify(m)).toBe(copy)
    // los mismos objetos y uno más: el ancla vale
    expect(e.estimate("p:m", [...m, { role: "user", content: "next" }], "S", 100)).toBeGreaterThan(10_000)
    // otra conversación del mismo largo o más (objetos nuevos): todo se reestima con el ratio del modelo
    const other: Msg[] = [{ role: "system", content: "" }, ...Array.from({ length: 31 }, () => ({ role: "user" as const, content: "short" }))]
    expect(e.estimate("p:m", other, "S", 100)).toBeLessThan(1000)
  })

  test("runAux: aux chain without the pin; nothing available there falls back to the task's model; no route events, one short notice, sticky and class untouched", async () => {
    const r = await ctxRig(
      [
        { kind: "sse", events: [chunk({ content: "Long answer." }, "stop"), DONE] },
        { kind: "json", status: 404, body: { error: { message: "No endpoints found for aux:free" } } },
        { kind: "sse", events: [chunk({ content: "Summary by the task model." }, "stop"), DONE] },
      ],
      {
        models: bigModels("m:free", "aux:free"),
        router: (set, events) =>
          new Router({
            set,
            state: new RouterState({ path: null, now: Date.now }),
            limiter: new Limiter(Date.now),
            level: () => "any",
            chains: () => ({ heavy: { any: ["openrouter:m:free"] }, fast: { any: ["openrouter:m:free"] }, aux: { any: ["openrouter:aux:free"] }, vision: {} }),
            consent: () => true,
            localReady: () => false,
            now: Date.now,
            sleep: async () => {},
            random: () => 0,
            maxAttempts: 6,
            maxWaitMs: 60000,
            emit: (e) => events.push(e),
          }),
      },
    )
    r.router.startTask("heavy")
    expect(await r.agent.send("explain everything")).toBe("done")
    expect(r.router.sticky?.ref).toBe("openrouter:m:free")
    const routes = r.events.filter((e) => e.type === "route").length
    const notices = r.notices().length
    await r.agent.compact()
    expect(chatRequests().map((q) => q.body.model)).toEqual(["m:free", "aux:free", "m:free"])
    expect(r.agent.messages[1]!.content).toContain("Summary by the task model.")
    expect(r.events.filter((e) => e.type === "route").length).toBe(routes)
    expect(r.notices().slice(notices)).toEqual(["Summarized with openrouter · m:free."])
    expect(r.router.sticky?.ref).toBe("openrouter:m:free")
    expect(r.router.cls).toBe("heavy")
    expect(r.router.pin).toBeNull()
    await r.engine.quit()
  })
})
