import { afterEach, describe, expect, test } from "bun:test"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import type { AgentEvent } from "../src/agent/events"
import { renderConversation } from "../src/agent/template"
import { Controller } from "../src/app/controller"
import { Catalog } from "../src/catalog/models-dev"
import { defaultConfig } from "../src/config"
import { Agent } from "../src/core/loop"
import { createEgress } from "../src/net/egress"
import { PermissionPolicy } from "../src/permissions"
import { ConsentStore, PrivacyState } from "../src/privacy"
import { CLOUD_OUTPUT_DEFAULT, CloudSession } from "../src/providers/cloud"
import { localView } from "../src/providers/local"
import { groqProfile } from "../src/providers/profiles/groq"
import { nvidiaProfile } from "../src/providers/profiles/nvidia"
import { ProviderSet } from "../src/providers/registry"
import type { GenRequest } from "../src/providers/types"
import { Limiter } from "../src/router/limiter"
import { backoffMs, Router } from "../src/router/router"
import { RouterState } from "../src/router/state"
import { Secrets } from "../src/secrets"
import { SessionStore } from "../src/sessions"
import { ToolRegistry } from "../src/tools/registry"
import { initialState, UiStore } from "../src/ui/state"
import { checkKv, recordFeeds, reply } from "./agent-helpers"
import { chunk, DONE, startFakeOpenAI, type FakeServer, type FakeStep } from "./fixtures/fake-openai"
import { fakeCommand, startFake, tempDir } from "./helpers"
import { join } from "node:path"

const servers: FakeServer[] = []
afterEach(() => {
  for (const s of servers.splice(0)) s.stop()
})
const ok = (text: string): FakeStep => ({ kind: "sse", events: [chunk({ content: text }, "stop"), DONE] })

function rig(nv: FakeStep[], gq: FakeStep[], o: { mid?: boolean; localReady?: boolean } = {}) {
  const a = startFakeOpenAI(nv)
  const b = startFakeOpenAI(gq)
  servers.push(a, b)
  const dir = tempDir()
  const config = defaultConfig({ HOME: dir })
  const { secrets } = Secrets.load({ env: { NVIDIA_API_KEY: "n".repeat(20), GROQ_API_KEY: "g".repeat(20) }, path: join(dir, "x.json"), providers: {} })
  const egress = createEgress({ level: () => "any", consent: async () => true, secretValues: () => [], webInLocal: false })
  const catalog = new Catalog({ bundledPath: join(dir, "b"), cachePath: join(dir, "c"), level: () => "any" })
  const set = new ProviderSet({ secrets, egress, level: () => "any", catalog, config, profiles: { nvidia: { ...nvidiaProfile, baseUrl: a.url }, groq: { ...groqProfile, baseUrl: b.url } } })
  let now = Date.UTC(2026, 10, 30, 12)
  const slept: number[] = []
  const events: AgentEvent[] = []
  const state = new RouterState({ path: null, now: () => now })
  const router = new Router({
    set,
    state,
    limiter: new Limiter(() => now),
    level: () => "any",
    chains: () => ({ heavy: { any: ["nvidia:a", "groq:b", "local"] }, fast: {}, aux: {}, vision: {} }),
    consent: () => true,
    localReady: () => o.localReady ?? false,
    now: () => now,
    sleep: async (ms) => {
      slept.push(ms)
      now += ms
    },
    random: () => 0.5,
    maxAttempts: 6,
    maxWaitMs: 60000,
    emit: (e) => events.push(e),
  })
  router.startTask("heavy")
  const build = (c: { model: string }, f: { flatten: boolean }): GenRequest => ({ conv: { messages: [{ role: "system", content: "" }, { role: "user", content: f.flatten ? "FLAT" : "q" }] }, model: c.model, tools: [], maxTokens: 1000, think: false, class: "heavy", system: "S" })
  const run = () => router.run(build, 100, () => {}, new AbortController().signal)
  return { router, run, state, slept, events, a, b, advance: (ms: number) => (now += ms) }
}

describe("routing with fallback (spec §8.5, §8.6)", () => {
  test("first candidate answers and becomes sticky for the task", async () => {
    const r = rig([ok("A1"), ok("A2")], [])
    const x = await r.run()
    expect(x).toMatchObject({ kind: "ok", cand: { ref: "nvidia:a" } })
    expect(r.router.sticky?.ref).toBe("nvidia:a")
    expect(r.events.find((e) => e.type === "route")).toMatchObject({ provider: "nvidia", model: "a" })
  })

  test("429 per minute at the start of a task: cooldown and the next one, no waiting", async () => {
    const r = rig([{ kind: "json", status: 429, body: { error: { message: "slow" } }, headers: { "retry-after": "5" } }], [ok("B")])
    expect(await r.run()).toMatchObject({ kind: "ok", cand: { ref: "groq:b" } })
    expect(r.slept).toEqual([])
    expect(r.state.get("nvidia:a").kind).toBe("cooldown")
  })

  test("429 ≤ 20 s in the middle of a task: wait with a countdown and retry the same model once", async () => {
    const r = rig([ok("A1"), { kind: "json", status: 429, body: "x", headers: { "retry-after": "5" } }, ok("A3")], [])
    await r.run()
    const x = await r.run()
    expect(x).toMatchObject({ kind: "ok", cand: { ref: "nvidia:a" } })
    expect(r.slept[0]).toBeGreaterThanOrEqual(5000)
    expect(r.events.some((e) => e.type === "provider-wait" && e.untilMs > 0)).toBe(true)
  })

  test("daily quota: exhausted, next; 401: disabled for the session; 404: disabled (catalog)", async () => {
    let r = rig([{ kind: "json", status: 429, body: { error: { message: "free-models-per-day" } } }], [ok("B")])
    await r.run()
    expect(r.state.get("nvidia:a").kind).toBe("exhausted")
    r = rig([{ kind: "json", status: 401, body: "bad" }], [ok("B")])
    await r.run()
    expect(r.state.get("nvidia:a")).toEqual({ kind: "disabled", reason: "auth" })
    r = rig([{ kind: "json", status: 404, body: "gone" }], [ok("B")])
    await r.run()
    expect(r.state.get("nvidia:a")).toEqual({ kind: "disabled", reason: "catalog" })
  })

  test("413: excluded for this request and its window capped; transient: two retries with backoff then fallback", async () => {
    let r = rig([{ kind: "json", status: 413, body: { error: { message: "Request too large" } } }], [ok("B")])
    expect(await r.run()).toMatchObject({ cand: { ref: "groq:b" } })
    expect(r.state.windowCap("nvidia:a")).toBeDefined()
    r = rig([{ kind: "json", status: 503, body: "x" }, { kind: "json", status: 503, body: "x" }, { kind: "json", status: 503, body: "x" }], [ok("B")])
    expect(await r.run()).toMatchObject({ cand: { ref: "groq:b" } })
    expect(r.slept).toEqual([backoffMs(0, () => 0.5), backoffMs(1, () => 0.5)])
  })

  test("tool_use_failed: one identical retry; history error: one retry flattened", async () => {
    let r = rig([{ kind: "json", status: 400, body: { error: { message: "Failed to call a function", code: "tool_use_failed" } } }, ok("A")], [])
    expect(await r.run()).toMatchObject({ cand: { ref: "nvidia:a" } })
    r = rig([{ kind: "json", status: 400, body: { error: { message: "Function call is missing a thought_signature" } } }, ok("A")], [])
    await r.run()
    expect(r.a.requests[1]!.body.messages.at(-1).content).toBe("FLAT")
  })

  test("a cut after visible text: the answer is discarded by the session and the next model answers; nothing else repeats", async () => {
    // delayMs: sin la pausa, Bun corta la conexión antes de mandar el primer trozo y no hay nada visible que cortar
    const r = rig([{ kind: "sse", events: [chunk({ content: "partial" }), chunk({ content: "x" })], cutAfter: 1, delayMs: 20 }], [ok("B")])
    expect(await r.run()).toMatchObject({ cand: { ref: "groq:b" } })
    expect(r.a.requests.length).toBe(1)
    expect(r.events.some((e) => e.type === "notice" && /nvidia · a stopped; groq · b continues/.test(e.text))).toBe(true)
  })

  test("nothing available: local if loaded, else none with a reason; maxAttempts caps the tries", async () => {
    let r = rig([{ kind: "json", status: 401, body: "x" }], [{ kind: "json", status: 401, body: "x" }], { localReady: true })
    expect(await r.run()).toEqual({ kind: "local" })
    r = rig([{ kind: "json", status: 401, body: "x" }], [{ kind: "json", status: 401, body: "x" }])
    const x = await r.run()
    expect(x.kind).toBe("none")
    expect((x as { why: string }).why).toContain("/model local")
  })

  test("the pinned model is the only candidate", async () => {
    const r = rig([], [ok("B")])
    r.router.pin = "groq:b"
    expect(await r.run()).toMatchObject({ cand: { ref: "groq:b" } })
  })

  test("backoff: full jitter, base 1 s, cap 20 s", () => {
    expect(backoffMs(0, () => 1)).toBe(1000)
    expect(backoffMs(10, () => 1)).toBe(20000)
    expect(backoffMs(3, () => 0)).toBe(0)
  })
})

/**
 * La configuración real de Rodrigo: solo una llave de OpenRouter, nivel any, las cadenas por omisión. El agente con el
 * ruteo automático (AgentOptions.router/cloud/level) y el motor falso cargado como respaldo.
 */
async function onlyOpenRouter(steps: FakeStep[], local: string[] = []) {
  const or = startFakeOpenAI(steps)
  servers.push(or)
  const dir = tempDir()
  writeFileSync(join(dir, "a.txt"), "hello\n")
  const config = defaultConfig({ HOME: dir })
  const { secrets } = Secrets.load({ env: { OPENROUTER_API_KEY: "sk-or-v1-" + "a7".repeat(32) }, path: join(dir, "none.json"), providers: config.providers })
  const egress = createEgress({ level: () => "any", consent: async () => true, secretValues: () => secrets.values(), webInLocal: false })
  const catalog = new Catalog({ bundledPath: join(dir, "b"), cachePath: join(dir, "c"), level: () => "any" })
  const set = new ProviderSet({ secrets, egress, level: () => "any", catalog, config, baseUrls: { openrouter: or.url } })
  const engine = await startFake({ responses: local, ctx: 32768 })
  const feeds: string[] = []
  recordFeeds(engine, feeds)
  let now = Date.UTC(2026, 11, 1, 12)
  const events: AgentEvent[] = []
  const router = new Router({
    set,
    state: new RouterState({ path: null, now: () => now }),
    limiter: new Limiter(() => now),
    level: () => "any",
    chains: () => config.routing.chains,
    consent: () => undefined,
    localReady: () => engine.alive,
    now: () => now,
    sleep: async (ms) => {
      now += ms
    },
    random: () => 0.5,
    maxAttempts: 6,
    maxWaitMs: 60000,
    emit: (e) => events.push(e),
    rpm: (p) => (p === "openrouter" ? 20 : undefined),
  })
  const tools = new ToolRegistry()
  const agent = new Agent({
    engine,
    tools,
    policy: new PermissionPolicy(config.permissions, dir),
    config,
    cwd: dir,
    system: "LOCAL",
    ask: async () => "once",
    emit: (e) => events.push(e),
    router,
    level: () => "any",
    cloud: (h) => new CloudSession(h, { router, system: (c) => `CLOUD ${c.model}`, maxTokens: 1024, outputLimit: () => CLOUD_OUTPUT_DEFAULT }),
  })
  await agent.init()
  const template = () => renderConversation(localView(agent.messages), tools.specs(), { addGenerationPrompt: false, think: agent.think })
  const notices = () => events.filter((e): e is Extract<AgentEvent, { type: "notice" }> => e.type === "notice").map((e) => e.text)
  return { or, agent, engine, feeds, events, router, template, notices }
}

const NEMOTRON = "nvidia/nemotron-3-ultra-550b-a55b:free"
const PARTICLE = "particle-ai/particle-1:free"
const callRead = (id: string): FakeStep => ({ kind: "sse", events: [chunk({ tool_calls: [{ index: 0, id, function: { name: "read_file", arguments: '{"path":"a.txt"}' } }] }), chunk({}, "tool_calls"), DONE] })

describe("automatic routing with only an OpenRouter key (default chains, level any)", () => {
  test("fast and heavy skip the providers without a key and land on OpenRouter; a 429 at the start of a task falls to the next free model", async () => {
    const r = await onlyOpenRouter([ok("Hola."), { kind: "json", status: 429, body: { error: { message: "Rate limit exceeded: free-models-per-min" } }, headers: { "retry-after": "30" } }, ok("Hola otra vez.")])
    expect(await r.agent.send("hi")).toBe("done")
    expect(r.or.requests[0]!.body.model).toBe(NEMOTRON)
    expect(r.or.requests[0]!.body.messages[0].content).toBe(`CLOUD ${NEMOTRON}`)
    expect(r.events.find((e) => e.type === "route")).toMatchObject({ provider: "openrouter", model: NEMOTRON, class: "fast" })
    expect(r.agent.messages.at(-1)).toMatchObject({ content: "Hola.", origin: { provider: "openrouter", model: NEMOTRON } })
    // otra tarea larga (heavy): nemotron en cooldown por el 429 al inicio, sin esperar; sigue particle
    expect(await r.agent.send("explain this codebase to me in detail, file by file, ".repeat(8))).toBe("done")
    expect(r.or.requests.slice(1).map((q) => q.body.model)).toEqual([NEMOTRON, PARTICLE])
    expect(r.notices().some((t) => t.includes(`openrouter · ${NEMOTRON} busy (rate limited) → trying openrouter · ${PARTICLE}`))).toBe(true)
    expect(r.agent.messages.at(-1)).toMatchObject({ content: "Hola otra vez.", origin: { model: PARTICLE } })
    await r.engine.quit()
  })

  test("a cut after visible text in the session: the shown answer is discarded and the next free model answers from scratch", async () => {
    const r = await onlyOpenRouter([{ kind: "sse", events: [chunk({ content: "Half an ans" }), chunk({ content: "wer" })], cutAfter: 1, delayMs: 20 }, ok("A whole answer.")])
    expect(await r.agent.send("hi")).toBe("done")
    const starts = r.events.filter((e): e is Extract<AgentEvent, { type: "assistant-start" }> => e.type === "assistant-start")
    expect(starts.map((e) => e.origin?.model)).toEqual([NEMOTRON, PARTICLE])
    expect(r.events.some((e) => e.type === "assistant-discard" && e.id === starts[0]!.id)).toBe(true)
    expect(r.notices().some((t) => t === `openrouter · ${NEMOTRON} stopped; openrouter · ${PARTICLE} continues.`)).toBe(true)
    expect(r.agent.messages.map((m) => m.role)).toEqual(["system", "user", "assistant"])
    expect(r.agent.messages.at(-1)).toMatchObject({ content: "A whole answer.", origin: { model: PARTICLE } })
    expect(r.or.requests.length).toBe(2)
    await r.engine.quit()
  })

  test("a fast task with three tool steps escalates to heavy", async () => {
    const r = await onlyOpenRouter([callRead("call_1"), callRead("call_2"), callRead("call_3"), ok("It says hello.")])
    expect(await r.agent.send("what is in a.txt?")).toBe("done")
    expect(r.notices()).toContain("Escalating to a heavy model (3 tool steps).")
    const routes = r.events.filter((e): e is Extract<AgentEvent, { type: "route" }> => e.type === "route")
    expect(routes[0]!.class).toBe("fast")
    expect(routes.at(-1)!.class).toBe("heavy")
    expect(r.or.requests.length).toBe(4)
    await r.engine.quit()
  })

  test("no cloud model answers and the local engine is loaded: the step goes to the local engine, which reads only the new messages", async () => {
    const r = await onlyOpenRouter([ok("Cloud two."), { kind: "json", status: 401, body: "bad key" }, { kind: "json", status: 401, body: "bad key" }], [reply({ think: "t", text: "Local one." }), reply({ think: "u", text: "Local three." })])
    r.router.pin = "local"
    expect(await r.agent.send("first question")).toBe("done")
    expect(r.agent.session).toBe(r.agent.local)
    r.router.pin = null
    expect(await r.agent.send("second")).toBe("done")
    expect(r.agent.messages.at(-1)).toMatchObject({ content: "Cloud two." })
    const before = r.feeds.length
    expect(await r.agent.send("third")).toBe("done")
    expect(r.or.requests.map((q) => q.body.model)).toEqual([NEMOTRON, NEMOTRON, PARTICLE])
    expect(r.events.some((e) => e.type === "route" && e.provider === "local" && /fallback/.test(e.reason))).toBe(true)
    expect(r.agent.messages.map((m) => m.role)).toEqual(["system", "user", "assistant", "user", "assistant", "user", "assistant"])
    expect(r.agent.messages.at(-1)).toMatchObject({ content: "Local three." })
    // solo lo nuevo: la pregunta y la respuesta de la nube y la pregunta de este turno, nunca el primer turno otra vez
    const fed = r.feeds.slice(before).join("")
    expect(fed).toContain("second")
    expect(fed).toContain("Cloud two.")
    expect(fed).toContain("third")
    expect(fed).not.toContain("first question")
    expect(await r.engine.dump()).toBe(r.template())
    await checkKv(r.agent)
    await r.engine.quit()
  })
})

describe("controller wiring", () => {
  test("without a pin the controller routes automatically; /model <ref> pins, /model auto unpins; router.json is saved after each turn", async () => {
    const or = startFakeOpenAI([ok("Auto."), ok("Pinned."), ok("Auto again.")])
    servers.push(or)
    const root = tempDir()
    const home = tempDir()
    const data = tempDir("chimp-data-")
    mkdirSync(join(home, ".config", "chimp"), { recursive: true })
    const config = defaultConfig({ HOME: home })
    const store = new UiStore(initialState({ cwd: root, model: "m", theme: "tokyo-night", think: true, expectedLoadMs: 0 }))
    const { secrets } = Secrets.load({ env: { OPENROUTER_API_KEY: "sk-or-v1-" + "b8".repeat(32) }, path: join(home, "none.json"), providers: config.providers })
    const consent = new ConsentStore(join(home, ".config", "chimp", "consent.json"))
    consent.set("openrouter", true)
    const privacy = new PrivacyState({ level: "any", source: "test" })
    const egress = createEgress({ level: () => privacy.level, consent: async (p) => consent.get(p) === true, secretValues: () => secrets.values(), webInLocal: false })
    const catalog = new Catalog({ bundledPath: join(home, "none.json"), cachePath: join(home, "cache.json"), level: () => privacy.level })
    const providers = new ProviderSet({ secrets, egress, level: () => privacy.level, catalog, config, baseUrls: { openrouter: or.url } })
    const sessions = new SessionStore(join(tempDir(), "sessions"))
    const c = new Controller({
      config,
      cwd: root,
      engineCommand: fakeCommand({ responses: [], ctx: 32768 }),
      store,
      sessions,
      statePath: join(tempDir(), "state.json"),
      dataDir: data,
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
    const answers = async (n: number) => {
      const until = Date.now() + 10_000
      while ((c.busy || (c.agent?.messages.filter((m) => m.role === "assistant").length ?? 0) < n) && Date.now() < until) await Bun.sleep(10)
    }
    await c.start()
    c.submit("hola")
    await answers(1)
    expect(or.requests[0]!.body.model).toBe(NEMOTRON)
    expect(store.getState().route).toMatchObject({ provider: "openrouter", model: NEMOTRON, class: "fast" })
    expect(store.getState().privacy).toMatchObject({ level: "any", seenBy: "openrouter" })
    expect(existsSync(join(data, "router.json"))).toBe(true)
    expect(JSON.parse(readFileSync(join(data, "router.json"), "utf8")).telemetry[`openrouter:${NEMOTRON}`].ok).toBe(1)
    await c.command("model", "")
    expect(notices().at(-1)).toContain(`Active: auto (last: openrouter:${NEMOTRON})`)
    await c.command("model", `openrouter:${PARTICLE}`)
    expect(c.router!.pin).toBe(`openrouter:${PARTICLE}`)
    c.submit("otra")
    await answers(2)
    expect(or.requests[1]!.body.model).toBe(PARTICLE)
    expect(sessions.load(sessions.list(root)[0]!.id).pin).toBe(`openrouter:${PARTICLE}`)
    await c.command("model", "auto")
    expect(c.router!.pin).toBeNull()
    expect(notices().at(-1)).toContain("Automatic routing")
    c.submit("y otra")
    await answers(3)
    expect(or.requests[2]!.body.model).toBe(NEMOTRON)
    await c.exit()
  })
})
