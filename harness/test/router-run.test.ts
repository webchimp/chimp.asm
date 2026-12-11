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
import type { Chains } from "../src/config-sections"
import { Interrupted } from "../src/core/errors"
import { CLOUD_OUTPUT_DEFAULT, CloudSession } from "../src/providers/cloud"
import { localView } from "../src/providers/local"
import { OpenAICompatProvider } from "../src/providers/openai-compat"
import { groqProfile } from "../src/providers/profiles/groq"
import { nvidiaProfile } from "../src/providers/profiles/nvidia"
import { ProviderSet } from "../src/providers/registry"
import { ProviderError, type ErrorClass, type GenRequest, type GenResult, type ModelProvider, type PrivacyLevel, type StreamEvent } from "../src/providers/types"
import { Limiter } from "../src/router/limiter"
import { abortableSleep, backoffMs, Router, STALL_COOLDOWN_MS } from "../src/router/router"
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

function rig(nv: FakeStep[], gq: FakeStep[], o: { mid?: boolean; localReady?: boolean; consent?: (p: string) => Promise<boolean>; chain?: string[] } = {}) {
  const a = startFakeOpenAI(nv)
  const b = startFakeOpenAI(gq)
  servers.push(a, b)
  const dir = tempDir()
  const config = defaultConfig({ HOME: dir })
  const { secrets } = Secrets.load({ env: { NVIDIA_API_KEY: "n".repeat(20), GROQ_API_KEY: "g".repeat(20) }, path: join(dir, "x.json"), providers: {} })
  const egress = createEgress({ level: () => "any", consent: o.consent ?? (async () => true), secretValues: () => [], webInLocal: false })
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
    chains: () => ({ heavy: { any: o.chain ?? ["nvidia:a", "groq:b", "local"] }, fast: {}, aux: {}, vision: {} }),
    consent: () => (o.consent ? undefined : true),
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
    // 500: un 502/503/504 de pasarela no se reintenta (SP7, abajo)
    r = rig([{ kind: "json", status: 500, body: "x" }, { kind: "json", status: 500, body: "x" }, { kind: "json", status: 500, body: "x" }], [ok("B")])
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
    // el último fallo sin avisar viaja con el resultado: la sesión local da un solo aviso con él
    expect(await r.run()).toEqual({ kind: "local", why: "groq · b: the key was rejected; set it again with chimp --set-key groq; skipped for this session" })
    r = rig([{ kind: "json", status: 401, body: "x" }], [{ kind: "json", status: 401, body: "x" }])
    const x = await r.run()
    expect(x.kind).toBe("none")
    expect((x as { why: string }).why).toContain("/model local")
  })

  test("I4: a consent refusal (Esc or no) leaves out every model of that provider for the task: one dialog, no local engine, a short notice", async () => {
    const asked: string[] = []
    const refuse = async (p: string) => (asked.push(p), false)
    // tres modelos de nvidia y el motor local cargado: antes, un diálogo por modelo y luego el motor local
    let r = rig([ok("A")], [ok("B")], { consent: refuse, chain: ["nvidia:a", "nvidia:a2", "nvidia:a3", "local"], localReady: true })
    let x = await r.run()
    expect(asked).toEqual(["nvidia"])
    expect(x).toMatchObject({ kind: "none", refused: true })
    expect((x as { why: string }).why).toBe("No consent for nvidia: nothing was sent to it. /privacy consent nvidia on gives it; /model local uses the local engine.")
    expect(r.a.requests.length).toBe(0)
    // no es un fallo del modelo: ni disabled ni telemetría
    expect(r.state.get("nvidia:a").kind).toBe("unknown")
    expect(r.state.telemetry("nvidia:a")).toBeUndefined()
    // otro paso de la misma tarea: sin otro diálogo
    x = await r.run()
    expect(asked).toEqual(["nvidia"])
    expect(x.kind).toBe("none")
    // una tarea nueva vuelve a preguntar (un Esc no se guarda)
    r.router.startTask("heavy")
    await r.run()
    expect(asked).toEqual(["nvidia", "nvidia"])
    // otro proveedor con consentimiento sigue: groq contesta, con un solo aviso del salto
    asked.length = 0
    r = rig([ok("A")], [ok("B")], { consent: async (p) => (asked.push(p), p === "groq"), chain: ["nvidia:a", "nvidia:a2", "groq:b", "local"], localReady: true })
    x = await r.run()
    expect(x).toMatchObject({ kind: "ok", cand: { ref: "groq:b" } })
    expect(asked).toEqual(["nvidia", "groq"])
    expect(r.events.filter((e) => e.type === "notice").map((e) => (e as { text: string }).text)).toEqual(["nvidia · a no consent → trying groq · b."])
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
 * Una configuración típica: solo una llave de OpenRouter, nivel any, las cadenas por omisión. El agente con el
 * ruteo automático (AgentOptions.router/cloud/level) y el motor falso cargado como respaldo. `heavy` reemplaza la cadena
 * heavy del nivel any.
 */
async function onlyOpenRouter(steps: FakeStep[], local: string[] = [], o: { noKey?: boolean; heavy?: string[] } = {}) {
  const or = startFakeOpenAI(steps)
  servers.push(or)
  const dir = tempDir()
  writeFileSync(join(dir, "a.txt"), "hello\n")
  const config = defaultConfig({ HOME: dir })
  if (o.heavy) config.routing.chains = { ...config.routing.chains, heavy: { any: o.heavy } }
  const { secrets } = Secrets.load({ env: o.noKey ? {} : { OPENROUTER_API_KEY: "sk-or-v1-" + "a7".repeat(32) }, path: join(dir, "none.json"), providers: config.providers })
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

/** El primer :free de OpenRouter de las cadenas fast y heavy por omisión (desde el 10 dic). */
const EMBER = "meta/muse-ember-1.1:free"
const NEMOTRON = "nvidia/nemotron-3-ultra-550b-a55b:free"
const LIGHTNING = "nvidia/nemotron-3.5-lightning:free"
/** Una cadena heavy con dos :free de OpenRouter sin Ember, para probar el paso de un modelo gratis al siguiente. */
const HEAVY2 = [`openrouter:${NEMOTRON}`, `openrouter:${LIGHTNING}`, "local"]
const callRead = (id: string): FakeStep => ({ kind: "sse", events: [chunk({ tool_calls: [{ index: 0, id, function: { name: "read_file", arguments: '{"path":"a.txt"}' } }] }), chunk({}, "tool_calls"), DONE] })

describe("automatic routing with only an OpenRouter key (default chains, level any)", () => {
  test("fast and heavy skip the providers without a key and land on OpenRouter; a 429 at the start of a task falls to the next free model", async () => {
    const r = await onlyOpenRouter([ok("Hola."), { kind: "json", status: 429, body: { error: { message: "Rate limit exceeded: free-models-per-min" } }, headers: { "retry-after": "30" } }, ok("Hola otra vez.")], [], { heavy: HEAVY2 })
    expect(await r.agent.send("hi")).toBe("done")
    expect(r.or.requests[0]!.body.model).toBe(EMBER)
    expect(r.or.requests[0]!.body.messages[0].content).toBe(`CLOUD ${EMBER}`)
    expect(r.events.find((e) => e.type === "route")).toMatchObject({ provider: "openrouter", model: EMBER, class: "fast" })
    expect(r.agent.messages.at(-1)).toMatchObject({ content: "Hola.", origin: { provider: "openrouter", model: EMBER } })
    // otra tarea larga (heavy): nemotron en cooldown por el 429 al inicio, sin esperar; sigue lightning
    expect(await r.agent.send("explain this codebase to me in detail, file by file, ".repeat(8))).toBe("done")
    expect(r.or.requests.slice(1).map((q) => q.body.model)).toEqual([NEMOTRON, LIGHTNING])
    expect(r.notices().some((t) => t.includes(`openrouter · ${NEMOTRON} busy (rate limited) → trying openrouter · ${LIGHTNING}`))).toBe(true)
    expect(r.agent.messages.at(-1)).toMatchObject({ content: "Hola otra vez.", origin: { model: LIGHTNING } })
    await r.engine.quit()
  })

  test("a cut after visible text in the session: the shown answer is discarded and the next free model answers from scratch", async () => {
    const r = await onlyOpenRouter([{ kind: "sse", events: [chunk({ content: "Half an ans" }), chunk({ content: "wer" })], cutAfter: 1, delayMs: 20 }, ok("A whole answer.")], [], { heavy: HEAVY2 })
    expect(await r.agent.send("hi")).toBe("done")
    const starts = r.events.filter((e): e is Extract<AgentEvent, { type: "assistant-start" }> => e.type === "assistant-start")
    // fast: Ember se corta; sin llave de Groq ni Gemini sigue @heavy (HEAVY2)
    expect(starts.map((e) => e.origin?.model)).toEqual([EMBER, NEMOTRON])
    expect(r.events.some((e) => e.type === "assistant-discard" && e.id === starts[0]!.id)).toBe(true)
    expect(r.notices().some((t) => t === `openrouter · ${EMBER} stopped; openrouter · ${NEMOTRON} continues.`)).toBe(true)
    expect(r.agent.messages.map((m) => m.role)).toEqual(["system", "user", "assistant"])
    expect(r.agent.messages.at(-1)).toMatchObject({ content: "A whole answer.", origin: { model: NEMOTRON } })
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
    const denied: FakeStep = { kind: "json", status: 401, body: "bad key" }
    const r = await onlyOpenRouter([ok("Cloud two."), denied, denied], [reply({ think: "t", text: "Local one." }), reply({ think: "u", text: "Local three." })])
    r.router.pin = "local"
    expect(await r.agent.send("first question")).toBe("done")
    expect(r.agent.session).toBe(r.agent.local)
    r.router.pin = null
    expect(await r.agent.send("second")).toBe("done")
    expect(r.agent.messages.at(-1)).toMatchObject({ content: "Cloud two." })
    const before = r.feeds.length
    expect(await r.agent.send("third")).toBe("done")
    // los :free de OpenRouter de las cadenas por omisión (Ember en fast, Nemotron por @heavy) dan 401: sigue el motor local
    expect(r.or.requests.map((q) => q.body.model)).toEqual([EMBER, EMBER, NEMOTRON])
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

  test("no empty bubble during waits: a 429 countdown mid-task opens the answer only when the retry streams; a retry without visible text opens one bubble", async () => {
    let r = await onlyOpenRouter([callRead("call_1"), { kind: "json", status: 429, body: { error: { message: "slow down" } }, headers: { "retry-after": "2" } }, ok("It says hello.")])
    expect(await r.agent.send("what is in a.txt?")).toBe("done")
    const starts = r.events.flatMap((e, i) => (e.type === "assistant-start" ? [i] : []))
    const ends = r.events.flatMap((e, i) => (e.type === "assistant-end" ? [i] : []))
    const wait = r.events.findIndex((e) => e.type === "provider-wait" && e.untilMs > 0)
    expect(starts.length).toBe(2)
    expect(r.events.some((e) => e.type === "assistant-discard")).toBe(false)
    // la cuenta regresiva corre entre la primera respuesta (cerrada) y la segunda burbuja
    expect(ends[0]!).toBeLessThan(wait)
    expect(wait).toBeLessThan(starts[1]!)
    // la espera es una cuenta regresiva de la fila de estado (provider-wait), no un aviso en la transcripción (Task 32)
    expect(r.events[wait]).toMatchObject({ type: "provider-wait", provider: "openrouter", model: EMBER })
    expect(r.notices().some((n) => /waiting|Pacing/.test(n))).toBe(false)
    await r.engine.quit()
    r = await onlyOpenRouter([{ kind: "json", status: 500, body: "x" }, ok("A.")])
    expect(await r.agent.send("hi")).toBe("done")
    expect(r.events.filter((e) => e.type === "assistant-start").length).toBe(1)
    expect(r.events.some((e) => e.type === "assistant-discard")).toBe(false)
    expect(r.or.requests.length).toBe(2)
    await r.engine.quit()
  })

  test("no cloud key at all (level any): every message goes straight to the local engine, without routing or a notice per message", async () => {
    const r = await onlyOpenRouter([], [reply({ think: "t", text: "Local one." }), reply({ think: "u", text: "Local two." })], { noKey: true })
    expect(r.router.hasCloud()).toBe(false)
    expect(await r.agent.send("hi")).toBe("done")
    expect(await r.agent.send("again")).toBe("done")
    expect(r.agent.session).toBe(r.agent.local)
    expect(r.agent.messages.at(-1)).toMatchObject({ content: "Local two." })
    expect(r.or.requests.length).toBe(0)
    expect(r.notices()).toEqual([])
    expect(r.events.some((e) => e.type === "route")).toBe(false)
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
    // solo las peticiones de chat: al arrancar también van GET /models y /key (Task 32)
    const chats = () => or.requests.filter((r) => r.path.endsWith("/chat/completions"))
    await c.start()
    c.submit("hola")
    await answers(1)
    expect(chats()[0]!.body.model).toBe(EMBER)
    expect(store.getState().route).toMatchObject({ provider: "openrouter", model: EMBER, class: "fast" })
    expect(store.getState().privacy).toMatchObject({ level: "any", seenBy: "openrouter" })
    expect(existsSync(join(data, "router.json"))).toBe(true)
    expect(JSON.parse(readFileSync(join(data, "router.json"), "utf8")).telemetry[`openrouter:${EMBER}`].ok).toBe(1)
    // /model sin argumento abre el selector (Task 32) con el activo
    await c.command("model", "")
    expect(store.getState().picker?.active).toBe(`auto (last: openrouter:${EMBER})`)
    c.pickModel(null)
    await c.command("model", `openrouter:${LIGHTNING}`)
    expect(c.router!.pin).toBe(`openrouter:${LIGHTNING}`)
    c.submit("otra")
    await answers(2)
    expect(chats()[1]!.body.model).toBe(LIGHTNING)
    expect(sessions.load(sessions.list(root)[0]!.id).pin).toBe(`openrouter:${LIGHTNING}`)
    await c.command("model", "auto")
    expect(c.router!.pin).toBeNull()
    expect(notices().at(-1)).toContain("Automatic routing")
    c.submit("y otra")
    await answers(3)
    expect(chats()[2]!.body.model).toBe(EMBER)
    // lo negado por privacidad o consentimiento en esta sesión se vuelve a evaluar con un consentimiento o un nivel nuevo;
    // una llave rechazada no (se arregla con otra llave, que se lee al arrancar)
    const st = c["routerState"]!
    st.set(`openrouter:${LIGHTNING}`, { kind: "disabled", reason: "privacy" })
    st.set(`openrouter:${NEMOTRON}`, { kind: "disabled", reason: "auth" })
    await c.command("privacy", "consent openrouter on")
    expect(st.get(`openrouter:${LIGHTNING}`).kind).toBe("unknown")
    expect(st.get(`openrouter:${NEMOTRON}`)).toEqual({ kind: "disabled", reason: "auth" })
    st.set(`openrouter:${LIGHTNING}`, { kind: "disabled", reason: "consent" })
    await c.command("privacy", "no-train")
    expect(st.get(`openrouter:${LIGHTNING}`).kind).toBe("unknown")
    await c.exit()
  })

  test("no cloud key at the any level: one notice at startup, then the local engine answers without a notice per message", async () => {
    const or = startFakeOpenAI([])
    servers.push(or)
    const root = tempDir()
    const home = tempDir()
    mkdirSync(join(home, ".config", "chimp"), { recursive: true })
    const config = defaultConfig({ HOME: home })
    const store = new UiStore(initialState({ cwd: root, model: "m", theme: "tokyo-night", think: true, expectedLoadMs: 0 }))
    const { secrets } = Secrets.load({ env: {}, path: join(home, "none.json"), providers: config.providers })
    const consent = new ConsentStore(join(home, ".config", "chimp", "consent.json"))
    const privacy = new PrivacyState({ level: "any", source: "test" })
    const egress = createEgress({ level: () => privacy.level, consent: async () => true, secretValues: () => [], webInLocal: false })
    const catalog = new Catalog({ bundledPath: join(home, "none.json"), cachePath: join(home, "cache.json"), level: () => privacy.level })
    const providers = new ProviderSet({ secrets, egress, level: () => privacy.level, catalog, config, baseUrls: { openrouter: or.url } })
    const c = new Controller({
      config,
      cwd: root,
      engineCommand: fakeCommand({ responses: [reply({ think: "t", text: "Local one." }), reply({ think: "u", text: "Local two." })], ctx: 32768 }),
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
    const answers = async (n: number) => {
      const until = Date.now() + 10_000
      while ((c.busy || (c.agent?.messages.filter((m) => m.role === "assistant").length ?? 0) < n) && Date.now() < until) await Bun.sleep(10)
    }
    await c.start()
    const startup = notices().filter((t) => t.startsWith("No cloud provider with a key"))
    expect(startup).toEqual(["No cloud provider with a key can be used at the any level: the local engine answers (chimp --set-key <provider> adds a key)."])
    const before = notices().length
    c.submit("hola")
    await answers(1)
    c.submit("otra")
    await answers(2)
    expect(c.agent!.messages.at(-1)).toMatchObject({ content: "Local two." })
    expect(c.agent!.session).toBe(c.agent!.local)
    expect(notices().length).toBe(before)
    expect(or.requests.length).toBe(0)
    await c.exit()
  })
})

// ---------- proveedores en memoria (sin red): las esperas, los avisos y los reintentos del ruteo ----------

type Step = (req: GenRequest, onEvent: (e: StreamEvent) => void, signal: AbortSignal) => Promise<GenResult>
const said =
  (text: string): Step =>
  async (req, onEvent) => {
    onEvent({ type: "content", text })
    return { msg: { role: "assistant", content: text, reasoning: "", origin: { provider: "x", model: req.model } }, finish: "stop", ttftMs: 1, ms: 2 }
  }
const fails =
  (cls: ErrorClass, visible = false): Step =>
  async (_req, onEvent) => {
    if (visible) onEvent({ type: "content", text: "partial" })
    throw new ProviderError(cls, "x: failed", 500, visible)
  }
const T: ErrorClass = { kind: "transient" }

interface MemOpts {
  chains?: Partial<Chains>
  level?: PrivacyLevel
  realClock?: boolean
  random?: number
  localReady?: boolean
  rpm?: number
  /** Contexto por par (por omisión 32768; la ventana efectiva es el 90 %). */
  windows?: Record<string, number>
}

function memRig(scripts: Record<string, Step[]>, o: MemOpts = {}) {
  let now = Date.UTC(2026, 11, 1, 12)
  const clock = o.realClock ? () => Date.now() : () => now
  const slept: number[] = []
  const events: AgentEvent[] = []
  const calls: string[] = []
  const reqs: GenRequest[] = []
  const refreshed: string[] = []
  const provs: Record<string, ModelProvider> = {}
  for (const id of ["p", "q", "r"])
    provs[id] = {
      id,
      models: () => [],
      dataPolicy: () => "no-train",
      prepare: async () => {},
      measure: async (t) => t.map((x) => x.length),
      window: (m) => ({ context: o.windows?.[`${id}:${m}`] ?? 32768, maxOutput: 8192 }),
      refreshModels: async () => {
        refreshed.push(id)
        return []
      },
      generate: async (req, onEvent, signal) => {
        const ref = `${id}:${req.model}`
        calls.push(ref)
        reqs.push(req)
        const s = scripts[ref]?.shift()
        if (!s) throw new ProviderError({ kind: "transient" }, `${ref}: no script`)
        return s(req, onEvent, signal)
      },
    }
  const state = new RouterState({ path: null, now: clock })
  const limiter = new Limiter(clock)
  const level = o.level ?? "any"
  const router = new Router({
    set: { get: (p: string) => provs[p] ?? null } as never,
    state,
    limiter,
    level: () => level,
    chains: () => ({ heavy: { [level]: ["p:a", "q:b", "r:c"] }, fast: { [level]: ["p:a"] }, aux: {}, vision: {}, ...o.chains }),
    consent: () => true,
    localReady: () => o.localReady ?? false,
    now: clock,
    sleep: o.realClock
      ? abortableSleep
      : async (ms) => {
          slept.push(ms)
          now += ms
        },
    random: () => o.random ?? 0.5,
    maxAttempts: 6,
    maxWaitMs: 60000,
    emit: (e) => events.push(e),
    ...(o.rpm ? { rpm: () => o.rpm } : {}),
  })
  router.startTask("heavy")
  const build = (c: { model: string }, f: { flatten: boolean }): GenRequest => ({ conv: { messages: [] }, model: c.model, tools: [], maxTokens: 100, think: false, class: "heavy", system: f.flatten ? "FLAT" : "S" })
  const run = (need = 100, signal = new AbortController().signal) => router.run(build, need, () => {}, signal)
  const notices = () => events.filter((e): e is Extract<AgentEvent, { type: "notice" }> => e.type === "notice").map((e) => e.text)
  return { router, state, limiter, slept, events, calls, reqs, refreshed, run, notices, advance: (ms: number) => (now += ms) }
}

describe("routing: waits, notices and retries (review probes of Task 29)", () => {
  test("maxWaitMs budgets only waits: a 61 s generation that fails without visible text is retried, then the next model answers", async () => {
    const r = memRig({
      "p:a": [
        async () => {
          r.advance(61_000)
          // la conexión (un reloj vencido es stalled y no se reintenta: SP7, abajo)
          throw new ProviderError(T, "p a: the connection failed", undefined, false)
        },
      ],
      "q:b": [said("B")],
    })
    const x = await r.run()
    expect(x).toMatchObject({ kind: "ok", cand: { ref: "q:b" } })
    expect(r.calls).toEqual(["p:a", "p:a", "p:a", "q:b"])
    expect(r.slept).toEqual([backoffMs(0, () => 0.5), backoffMs(1, () => 0.5)])
    expect(r.notices()).toEqual(["p · a not responding → trying q · b."])
  })

  test("a visible cut after 95 s of streaming: the next model really answers and the notice names it", async () => {
    const r = memRig({
      "p:a": [
        async (_q, onEvent) => {
          onEvent({ type: "content", text: "long partial" })
          r.advance(95_000)
          throw new ProviderError(T, "p a: no response within the time limit", undefined, true)
        },
      ],
      "q:b": [said("B")],
    })
    expect(await r.run()).toMatchObject({ kind: "ok", cand: { ref: "q:b" } })
    expect(r.calls).toEqual(["p:a", "q:b"])
    expect(r.notices()).toEqual(["p · a stopped; q · b continues."])
  })

  test("the cut notice names the model that continues after the limiter decision, not the first in the list", async () => {
    const r = memRig({ "p:a": [fails(T, true)], "q:b": [said("B")], "r:c": [said("C")] })
    r.limiter.adjust("q:b", { "x-ratelimit-remaining-requests": "0", "x-ratelimit-reset-requests": "50s" })
    expect(await r.run()).toMatchObject({ cand: { ref: "r:c" } })
    expect(r.notices()).toEqual(["p · a stopped; r · c continues."])
  })

  test("a cut, then a 429 at the start of the task on the next one: one notice per switch, each naming who continues", async () => {
    const r = memRig({ "p:a": [fails(T, true)], "q:b": [fails({ kind: "minute", retryAfterMs: 5000 })], "r:c": [said("C")] })
    expect(await r.run()).toMatchObject({ cand: { ref: "r:c" } })
    expect(r.notices()).toEqual(["p · a stopped; q · b continues.", "q · b busy (rate limited) → trying r · c."])
    expect(r.slept).toEqual([])
  })

  test("401: a single notice for the switch (key rejected, skipped for this session, and who is tried next)", async () => {
    const r = memRig({ "p:a": [fails({ kind: "auth" })], "q:b": [said("B")] })
    expect(await r.run()).toMatchObject({ cand: { ref: "q:b" } })
    expect(r.notices()).toEqual(["p · a: the key was rejected; set it again with chimp --set-key p; skipped for this session → trying q · b."])
    expect(r.state.telemetry("p:a")?.fail).toBe(1)
  })

  test("retries are counted per error kind: a transient failure does not use up the one flattened retry for a history 400", async () => {
    const r = memRig({ "p:a": [fails(T), fails({ kind: "history" }), said("A")], "q:b": [said("B")] })
    expect(await r.run()).toMatchObject({ cand: { ref: "p:a" } })
    expect(r.calls).toEqual(["p:a", "p:a", "p:a"])
    expect(r.reqs.map((q) => q.system)).toEqual(["S", "S", "FLAT"])
    // y el reintento aplanado sigue siendo uno solo
    const s = memRig({ "p:a": [fails({ kind: "history" }), fails({ kind: "history" })], "q:b": [said("B")] })
    expect(await s.run()).toMatchObject({ cand: { ref: "q:b" } })
    expect(s.calls).toEqual(["p:a", "p:a", "q:b"])
  })

  test("a retry is made with the same model (waiting on the limiter if needed); if that wait is too long, the switch is announced", async () => {
    // el proveedor dice que no quedan peticiones por 10 s: el reintento espera al limitador con el mismo modelo
    let r = memRig({
      "p:a": [
        async () => {
          r.limiter.adjust("p:a", { "x-ratelimit-remaining-requests": "0", "x-ratelimit-reset-requests": "10s" })
          throw new ProviderError(T, "p a: 503", 503)
        },
        said("A"),
      ],
      "q:b": [said("B")],
    })
    expect(await r.run()).toMatchObject({ cand: { ref: "p:a" } })
    expect(r.calls).toEqual(["p:a", "p:a"])
    // la espera del limitador va en la fila de estado (provider-wait de 10 s), sin aviso en la transcripción (Task 32)
    expect(r.notices()).toEqual([])
    expect(r.events.filter((e) => e.type === "provider-wait" && e.untilMs > 0).length).toBe(1)
    // 1 RPM: 60 s es demasiado; el cambio se avisa con quien sigue
    r = memRig({ "p:a": [fails(T), said("A")], "q:b": [said("B")] }, { rpm: 1 })
    expect(await r.run()).toMatchObject({ cand: { ref: "q:b" } })
    expect(r.calls).toEqual(["p:a", "q:b"])
    expect(r.notices()).toEqual(["p · a busy for 60 s → trying q · b."])
  })

  test("every candidate failing transiently forever is bounded by maxAttempts", async () => {
    const r = memRig({ "p:a": Array(10).fill(fails(T)), "q:b": Array(10).fill(fails(T)), "r:c": Array(10).fill(fails(T)) })
    expect((await r.run()).kind).toBe("none")
    expect(r.calls.length).toBe(6)
  })

  test("mid-task with every candidate in a 30 s cooldown: none, without waiting", async () => {
    const r = memRig({ "p:a": [said("A")] })
    await r.run()
    for (const ref of ["p:a", "q:b", "r:c"]) r.state.applyError(ref, ref[0]!, { kind: "minute", retryAfterMs: 30000 })
    const x = await r.run()
    expect(x.kind).toBe("none")
    expect(r.slept).toEqual([])
  })

  test("a visible cut on a pinned model: no other model, the pinned error", async () => {
    const r = memRig({ "p:a": [fails(T, true)], "q:b": [said("B")] })
    r.router.pin = "p:a"
    const x = await r.run()
    expect(x.kind).toBe("none")
    expect(r.calls).toEqual(["p:a"])
    expect(r.notices()).toEqual(["p · a stopped; nothing else continues."])
  })

  test("falling to the loaded local engine carries the unannounced failure for its single notice", async () => {
    const r = memRig({ "p:a": [fails(T, true)] }, { chains: { heavy: { any: ["p:a", "local"] } }, localReady: true })
    expect(await r.run()).toEqual({ kind: "local", why: "p · a stopped mid-answer" })
    expect(r.notices()).toEqual([])
  })

  test("wait notices: the client limiter paces requests; a provider 429 is busy", async () => {
    // desde la Task 32 las dos esperas son cuentas regresivas de la fila de estado (provider-wait): ningún aviso
    const r = memRig({ "p:a": [said("A1"), fails({ kind: "minute", retryAfterMs: 5000 }), said("A3"), said("A4")] })
    const waits = () => r.events.flatMap((e) => (e.type === "provider-wait" ? [e.untilMs > 0 ? "start" : "end"] : []))
    await r.run()
    expect(await r.run()).toMatchObject({ cand: { ref: "p:a" } })
    expect(waits()).toEqual(["start", "end"])
    r.limiter.adjust("p:a", { "x-ratelimit-remaining-requests": "0", "x-ratelimit-reset-requests": "5s" })
    expect(await r.run()).toMatchObject({ cand: { ref: "p:a" } })
    expect(waits()).toEqual(["start", "end", "start", "end"])
    expect(r.notices()).toEqual([])
    expect(r.slept).toEqual([5125, 5000])
  })

  test("Esc during a mid-task countdown or a transient backoff (real sleep) interrupts at once", async () => {
    let r = memRig({ "p:a": [said("A"), fails({ kind: "minute", retryAfterMs: 15000 }), said("A3")] }, { realClock: true })
    await r.run()
    let ac = new AbortController()
    setTimeout(() => ac.abort(), 50)
    let t0 = Date.now()
    await expect(r.run(100, ac.signal)).rejects.toBeInstanceOf(Interrupted)
    expect(Date.now() - t0).toBeLessThan(1000)
    r = memRig({ "p:a": [fails(T), said("A")] }, { realClock: true, random: 1 })
    ac = new AbortController()
    setTimeout(() => ac.abort(), 30)
    t0 = Date.now()
    await expect(r.run(100, ac.signal)).rejects.toBeInstanceOf(Interrupted)
    expect(Date.now() - t0).toBeLessThan(500)
  })
})

describe("routing: compacting versus quota, and 404 (spec §8.2, §8.6)", () => {
  const big = { "p:a": 100_000, "q:b": 8_000 }
  test("the model that would fit is out of daily quota: none with the quota reason, not a compaction", async () => {
    const r = memRig({}, { chains: { heavy: { any: ["p:a", "q:b"] } }, windows: big })
    r.state.applyError("p:a", "p", { kind: "daily", resetAt: Date.UTC(2026, 11, 2) })
    const x = await r.run(20_000)
    expect(x.kind).toBe("none")
    expect((x as { why: string }).why).toContain("p:a: daily quota used up")
  })

  test("a 429 at the start of the task on the model that would fit: none, not a compaction", async () => {
    const r = memRig({ "p:a": [fails({ kind: "minute", retryAfterMs: 30000 })] }, { chains: { heavy: { any: ["p:a", "q:b"] } }, windows: big })
    const x = await r.run(20_000)
    expect(x.kind).toBe("none")
    expect((x as { why: string }).why).toContain("p:a: busy (rate limited)")
  })

  test("the context is the reason (the exhausted model would not fit either): compact", async () => {
    const r = memRig({}, { chains: { heavy: { any: ["p:a", "q:b"] } }, windows: { "p:a": 15_000, "q:b": 8_000 } })
    r.state.applyError("q:b", "q", { kind: "daily" })
    expect(await r.run(20_000)).toEqual({ kind: "compact" })
  })

  test("a fast task whose context no longer fits the fast window escalates to heavy before compacting (no-train: fast has no @heavy)", async () => {
    const r = memRig({ "p:a": [said("A")] }, { level: "no-train", chains: { fast: { "no-train": ["q:b"] }, heavy: { "no-train": ["p:a"] } }, windows: big })
    r.router.startTask("fast")
    expect(await r.run(20_000)).toMatchObject({ kind: "ok", cand: { ref: "p:a" } })
    expect(r.router.cls).toBe("heavy")
    expect(r.notices()).toContain("Escalating to a heavy model (the conversation no longer fits a fast model).")
  })

  test("404: the provider's model list is refreshed once per session per provider, and the model is skipped", async () => {
    const r = memRig({ "p:a": [fails({ kind: "catalog" })], "p:b": [fails({ kind: "catalog" })], "q:c": [fails({ kind: "catalog" })], "r:d": [said("D"), said("D2")] }, { chains: { heavy: { any: ["p:a", "p:b", "q:c", "r:d"] } } })
    expect(await r.run()).toMatchObject({ cand: { ref: "r:d" } })
    expect(r.refreshed).toEqual(["p", "q"])
    for (const ref of ["p:a", "p:b", "q:c"]) expect(r.state.get(ref)).toEqual({ kind: "disabled", reason: "catalog" })
    expect(r.notices()[0]).toBe("p · a: the provider does not know this model; check the name (/model shows the configured providers); skipped for this session → trying p · b.")
    r.router.startTask("heavy")
    expect(await r.run()).toMatchObject({ cand: { ref: "r:d" } })
    expect(r.refreshed).toEqual(["p", "q"])
  })

  test("RouterState.clearDisabled: privacy and consent of one provider or all; auth and catalog stay", () => {
    const s = new RouterState({ path: null, now: () => 0 })
    s.set("p:a", { kind: "disabled", reason: "privacy" })
    s.set("q:b", { kind: "disabled", reason: "consent" })
    s.set("q:c", { kind: "disabled", reason: "auth" })
    s.set("q:d", { kind: "disabled", reason: "catalog" })
    s.clearDisabled(["privacy", "consent"], "q")
    expect(s.get("p:a")).toEqual({ kind: "disabled", reason: "privacy" })
    expect(s.get("q:b").kind).toBe("unknown")
    s.clearDisabled(["privacy", "consent"])
    expect(s.get("p:a").kind).toBe("unknown")
    expect(s.get("q:c")).toEqual({ kind: "disabled", reason: "auth" })
    expect(s.get("q:d")).toEqual({ kind: "disabled", reason: "catalog" })
  })
})

// SP7: un stream que solo manda keep-alive vence con el reloj y un 5xx de pasarela cae al siguiente modelo sin reintentar el
// mismo (antes: hasta 3 esperas de ~300 s por el 504 de la pasarela antes de cambiar)
describe("stalled models fall back to the next one at once (SP7)", () => {
  function stallRig(nv: FakeStep[], gq: FakeStep[]) {
    const a = startFakeOpenAI(nv)
    const b = startFakeOpenAI(gq)
    servers.push(a, b)
    const egress = createEgress({ level: () => "any", consent: async () => true, secretValues: () => [], webInLocal: false })
    const timeouts = { firstEventMs: 300, idleMs: 300, firstEventMaxMs: 600, keepAliveRecentMs: 150 }
    const provs: Record<string, ModelProvider> = {
      nvidia: new OpenAICompatProvider({ profile: { ...nvidiaProfile, baseUrl: a.url }, key: "n".repeat(20), egress, level: () => "any", timeouts }),
      groq: new OpenAICompatProvider({ profile: { ...groqProfile, baseUrl: b.url }, key: "g".repeat(20), egress, level: () => "any", timeouts }),
    }
    const slept: number[] = []
    const events: AgentEvent[] = []
    const state = new RouterState({ path: null, now: () => Date.now() })
    const router = new Router({
      set: { get: (p: string) => provs[p] ?? null } as never,
      state,
      limiter: new Limiter(() => Date.now()),
      level: () => "any",
      chains: () => ({ heavy: { any: ["nvidia:a", "groq:b"] }, fast: {}, aux: {}, vision: {} }),
      consent: () => true,
      localReady: () => false,
      now: () => Date.now(),
      sleep: async (ms) => {
        slept.push(ms)
      },
      random: () => 0.5,
      maxAttempts: 6,
      maxWaitMs: 60000,
      emit: (e) => events.push(e),
    })
    router.startTask("heavy")
    const build = (c: { model: string }): GenRequest => ({ conv: { messages: [{ role: "system", content: "" }, { role: "user", content: "q" }] }, model: c.model, tools: [], maxTokens: 1000, think: false, class: "heavy", system: "S" })
    const run = () => router.run(build, 100, () => {}, new AbortController().signal)
    const notices = () => events.flatMap((e) => (e.type === "notice" ? [e.text] : []))
    const posts = () => a.requests.filter((q) => q.method === "POST").length
    const postsB = () => b.requests.filter((q) => q.method === "POST").length
    return { router, run, state, slept, notices, posts, postsB }
  }

  test("a stream that only sends keep-alive comments times out and the next model answers", async () => {
    const r = stallRig([{ kind: "sse", events: [": OPENROUTER PROCESSING\n\n"], keepAliveMs: 50 }], [ok("B")])
    const t0 = Date.now()
    expect(await r.run()).toMatchObject({ kind: "ok", cand: { ref: "groq:b" } })
    expect(Date.now() - t0).toBeLessThan(2000)
    expect(r.posts()).toBe(1)
    expect(r.slept).toEqual([])
    expect(r.state.telemetry("nvidia:a")?.fail).toBe(1)
    expect(r.notices()).toEqual(["nvidia · a not responding → trying groq · b."])
    expect(r.state.get("nvidia:a").kind).toBe("cooldown")
  }, 10_000)

  test("a gateway 504/524 (and 502/503) falls back to the next model without retrying the same one", async () => {
    for (const status of [504, 524, 502, 503]) {
      const r = stallRig([{ kind: "json", status, body: { error: { message: "Gateway Timeout" } } }, ok("A")], [ok("B")])
      expect(await r.run()).toMatchObject({ kind: "ok", cand: { ref: "groq:b" } })
      expect(r.posts()).toBe(1)
      expect(r.slept).toEqual([])
      expect(r.state.telemetry("nvidia:a")?.fail).toBe(1)
    }
  })

  test("a stalled model cools down: the next task starts at the next model and skips it", async () => {
    const r = stallRig([{ kind: "json", status: 504, body: "x" }, ok("A")], [ok("B"), ok("B2")])
    expect(await r.run()).toMatchObject({ kind: "ok", cand: { ref: "groq:b" } })
    const st = r.state.get("nvidia:a")
    expect(st.kind).toBe("cooldown")
    const left = (st as { until: number }).until - Date.now()
    expect(left).toBeGreaterThan(STALL_COOLDOWN_MS - 5000)
    expect(left).toBeLessThanOrEqual(STALL_COOLDOWN_MS)
    r.router.startTask("heavy")
    expect(await r.run()).toMatchObject({ kind: "ok", cand: { ref: "groq:b" } })
    expect([r.posts(), r.postsB()]).toEqual([1, 2])
    // el motivo del fallback sigue siendo "not responding", no una cuota
    expect(r.notices()).toEqual(["nvidia · a not responding → trying groq · b."])
  })

  test("a gateway 502/503 does not cool the model down", async () => {
    const r = stallRig([{ kind: "json", status: 502, body: "x" }], [ok("B")])
    expect(await r.run()).toMatchObject({ kind: "ok", cand: { ref: "groq:b" } })
    expect(r.state.get("nvidia:a").kind).not.toBe("cooldown")
  })

  test("pinned: a stalled model gets no retry and no cooldown", async () => {
    for (const step of [{ kind: "json", status: 504, body: "x" }, { kind: "sse", events: [": OPENROUTER PROCESSING\n\n"], keepAliveMs: 50 }] as FakeStep[]) {
      const r = stallRig([step, ok("A")], [ok("B")])
      r.router.pin = "nvidia:a"
      expect(await r.run()).toMatchObject({ kind: "none" })
      expect(r.posts()).toBe(1)
      expect(r.slept).toEqual([])
      expect(r.state.get("nvidia:a").kind).not.toBe("cooldown")
    }
  }, 10_000)

  test("pinned: a gateway 502/503 (or a stream error without a code) is retried once, after a short wait", async () => {
    const upstream: FakeStep = { kind: "sse", events: [chunk({}, "error", { error: { message: "upstream" } })] }
    for (const fail of [{ kind: "json", status: 502, body: "x" }, { kind: "json", status: 503, body: "x" }, upstream] as FakeStep[]) {
      let r = stallRig([fail, ok("A")], [ok("B")])
      r.router.pin = "nvidia:a"
      expect(await r.run()).toMatchObject({ kind: "ok", cand: { ref: "nvidia:a" } })
      expect(r.posts()).toBe(2)
      expect(r.slept).toEqual([backoffMs(0, () => 0.5)])
      // solo uno: el segundo fallo termina
      r = stallRig([fail, fail, ok("A")], [ok("B")])
      r.router.pin = "nvidia:a"
      expect(await r.run()).toMatchObject({ kind: "none" })
      expect(r.posts()).toBe(2)
      expect(r.state.get("nvidia:a").kind).not.toBe("cooldown")
    }
  })

  test("a plain 500 still gets the two retries with the same model", async () => {
    const r = stallRig([{ kind: "json", status: 500, body: "x" }, { kind: "json", status: 500, body: "x" }, ok("A")], [ok("B")])
    expect(await r.run()).toMatchObject({ kind: "ok", cand: { ref: "nvidia:a" } })
    expect(r.slept).toEqual([backoffMs(0, () => 0.5), backoffMs(1, () => 0.5)])
  })
})
