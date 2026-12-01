import { afterEach, describe, expect, test } from "bun:test"
import { join } from "node:path"
import type { AgentEvent } from "../src/agent/events"
import { Catalog } from "../src/catalog/models-dev"
import { defaultConfig } from "../src/config"
import type { Msg } from "../src/core/conversation"
import { Agent } from "../src/core/loop"
import { createEgress } from "../src/net/egress"
import { PermissionPolicy } from "../src/permissions"
import { CloudSession } from "../src/providers/cloud"
import { effectiveWindow, Estimator, IMAGE_TOKENS, MARGIN } from "../src/providers/estimate"
import { OpenAICompatProvider } from "../src/providers/openai-compat"
import { openrouterProfile } from "../src/providers/profiles/openrouter"
import { ProviderSet } from "../src/providers/registry"
import { FAST_MAX_OUTPUT_TOKENS } from "../src/router/classify"
import { Limiter } from "../src/router/limiter"
import { Router } from "../src/router/router"
import { RouterState } from "../src/router/state"
import { Secrets } from "../src/secrets"
import { ALL_TOOLS, ToolRegistry } from "../src/tools/registry"
import type { Tool } from "../src/tools/types"
import { chunk, DONE, startFakeOpenAI, usageChunk, type FakeServer, type FakeStep } from "./fixtures/fake-openai"
import { pinnedRouter } from "./fixtures/pinned-router"
import { startFake, tempDir } from "./helpers"

const msgs = (n: number): Msg[] => [{ role: "system", content: "" }, ...Array.from({ length: n }, (_, i) => ({ role: "user" as const, content: "palabra ".repeat(50) + i }))]

describe("cloud context estimation (spec §9)", () => {
  test("anchored on usage: what was added after the anchor is estimated with the calibrated ratio", () => {
    const e = new Estimator()
    const m = msgs(3)
    e.anchor("p:m", 900, m, "SYS", 400)
    expect(e.estimate("p:m", m, "SYS", 400)).toBe(Math.ceil(900 * MARGIN))
    const more = [...m, { role: "tool" as const, content: "x".repeat(3200) }]
    const est = e.estimate("p:m", more, "SYS", 400)
    const ratio = e.ratio("p:m")!
    expect(est).toBe(Math.ceil((900 + 3200 / ratio) * MARGIN))
  })

  test("ratio recalibrates with each anchor; another model has no anchor and uses the initial ratios", () => {
    const e = new Estimator()
    e.anchor("p:m", 1000, msgs(5), "", 0)
    const r1 = e.ratio("p:m")!
    e.anchor("p:m", 2000, msgs(5), "", 0)
    expect(e.ratio("p:m")).not.toBe(r1)
    const fresh = e.estimate("q:x", [{ role: "system", content: "" }, { role: "tool", content: "y".repeat(320) }, { role: "user", content: "z".repeat(380) }], "", 0)
    expect(fresh).toBe(Math.ceil((320 / 3.2 + 380 / 3.8) * MARGIN))
  })

  test("images count 1,600 tokens until the provider says otherwise", () => {
    const e = new Estimator()
    const ref = { path: "/i/a.jpg", sha256: "a".repeat(64), mime: "image/jpeg" as const, width: 1, height: 1, bytes: 1 }
    const m: Msg[] = [{ role: "system", content: "" }, { role: "tool", content: "", parts: [{ type: "image", ref }] }]
    expect(e.estimate("q:x", m, "", 0)).toBe(Math.ceil(IMAGE_TOKENS * MARGIN))
  })

  test("effective window", () => {
    expect(effectiveWindow({ context: 1_000_000, compactAt: 96_000 })).toBe(Math.floor((96_000 / 0.8) * 0.9))
    expect(effectiveWindow({ context: 131_072, perRequest: 8000, compactAt: 96_000 })).toBe(7200)
    expect(effectiveWindow({ context: 32_768, compactAt: 96_000, cap: 20_000 })).toBe(18_000)
  })
})

let server: FakeServer | null = null
afterEach(() => {
  server?.stop()
  server = null
})
const ok = (text: string, prompt = 0): FakeStep => ({ kind: "sse", events: [chunk({ content: text }, "stop"), ...(prompt ? [usageChunk(prompt, 5)] : []), DONE] })
/** Una herramienta falsa (solo su nombre y su definición cuentan: nunca se llama). */
const fakeTool = (name: string): Tool => ({
  spec: { name, description: `The ${name} tool, with a long description for the full variant.`, parameters: { type: "object", properties: {}, required: [] } },
  short: { description: `${name}.` },
  kind: "read",
  icon: "?",
  summary: () => "",
  paths: () => [],
  run: async () => ({ ok: true, output: "" }),
})

describe("cloud context in the session (spec §9)", () => {
  test("near the compaction point the next send first asks the aux chain for a summary, then answers", async () => {
    server = startFakeOpenAI([ok("The user asked about palabras; nothing else is pending."), ok("Here is the answer.", 900)])
    const dir = tempDir()
    const config = defaultConfig({ HOME: dir })
    config.routing.cloudCompactAtTokens = 4096
    const engine = await startFake({ responses: [], ctx: 32768 })
    const events: AgentEvent[] = []
    const egress = createEgress({ level: () => "any", consent: async () => true, secretValues: () => [], webInLocal: false })
    const provider = new OpenAICompatProvider({ profile: openrouterProfile, key: "k".repeat(20), egress, level: () => "any", baseUrl: server.url })
    const agent = new Agent({ engine, tools: new ToolRegistry(), policy: new PermissionPolicy(config.permissions, dir), config, cwd: dir, system: "LOCAL", ask: async () => "once", emit: (e) => events.push(e) })
    await agent.init()
    const router = pinnedRouter(provider, "openrouter:m:free", (e) => events.push(e))
    const cloud = agent.useSession((h) => new CloudSession(h, { router, system: () => "CLOUD SYS", maxTokens: 512 })) as CloudSession
    // ~4,000 tokens estimados: ventana efectiva min(32,768, 4,096 / 0.8) × 0.9 = 4,608; el 80 % son 3,686
    await agent.restore([
      { role: "user", content: "palabra ".repeat(1200) },
      { role: "assistant", content: "Noted." },
    ])
    const est = cloud.estimate()
    expect(est).toBeGreaterThan(3700)
    expect(est).toBeLessThan(4300)
    expect(await agent.send("and now?")).toBe("done")
    const [summary, answer] = server.requests
    expect(server.requests.length).toBe(2)
    // el resumen: cadena aux (el pin no cuenta), sin herramientas, el razonamiento más bajo del perfil
    expect(summary!.body.tools).toBeUndefined()
    expect(summary!.body.messages.at(-1).content.startsWith("Summarize our conversation")).toBe(true)
    expect(summary!.body.model).toBe("nvidia/nemotron-3.5-lightning:free")
    expect(summary!.body.max_tokens).toBe(1024)
    expect(summary!.body.reasoning).toEqual({ effort: "minimal" })
    // la respuesta: el modelo fijado, con la conversación ya compactada
    expect(answer!.body.model).toBe("m:free")
    expect(answer!.body.tools.length).toBeGreaterThan(0)
    expect(JSON.stringify(answer!.body.messages)).not.toContain("palabra palabra")
    expect(agent.messages.map((m) => m.role)).toEqual(["system", "user", "assistant", "user", "assistant"])
    expect(agent.messages[1]!.content).toContain("The user asked about palabras")
    expect(agent.messages.at(-1)).toMatchObject({ content: "Here is the answer." })
    // runAux: ni eventos route ni avisos de fallback; un aviso corto con el modelo del resumen; el pin sigue
    expect(events.some((e) => e.type === "route" && e.model === "nvidia/nemotron-3.5-lightning:free")).toBe(false)
    expect(events.filter((e) => e.type === "notice").map((e) => (e as { text: string }).text)).toContain("Summarized with openrouter · nvidia/nemotron-3.5-lightning:free.")
    expect(events.some((e) => e.type === "compacted")).toBe(true)
    expect(router.pin).toBe("openrouter:m:free")
    // el ancla de la respuesta: lo de ahora pesa los 900 del usage (más el margen), no la estimación por caracteres
    expect(cloud.est.ratio("openrouter:m:free")).toBeDefined()
    await engine.quit()
  })

  test("the fast class sends the short tools without screenshot, view_image or skill, and the fast max_tokens", async () => {
    server = startFakeOpenAI([ok("Short answer.")])
    const dir = tempDir()
    const config = defaultConfig({ HOME: dir })
    const { secrets } = Secrets.load({ env: { OPENROUTER_API_KEY: "sk-or-v1-" + "c9".repeat(32) }, path: join(dir, "none.json"), providers: config.providers })
    const egress = createEgress({ level: () => "any", consent: async () => true, secretValues: () => secrets.values(), webInLocal: false })
    const catalog = new Catalog({ bundledPath: join(dir, "b"), cachePath: join(dir, "c"), level: () => "any" })
    const set = new ProviderSet({ secrets, egress, level: () => "any", catalog, config, baseUrls: { openrouter: server.url } })
    const engine = await startFake({ responses: [], ctx: 32768 })
    const events: AgentEvent[] = []
    const router = new Router({
      set,
      state: new RouterState({ path: null, now: Date.now }),
      limiter: new Limiter(Date.now),
      level: () => "any",
      chains: () => ({ heavy: { any: ["openrouter:big"] }, fast: { any: ["openrouter:small"] }, aux: {}, vision: {} }),
      consent: () => true,
      localReady: () => false,
      now: Date.now,
      sleep: async () => {},
      random: () => 0,
      maxAttempts: 6,
      maxWaitMs: 60000,
      emit: (e) => events.push(e),
    })
    const tools = new ToolRegistry([...ALL_TOOLS, fakeTool("screenshot"), fakeTool("view_image"), fakeTool("skill")])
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
      cloud: (h) => new CloudSession(h, { router, system: () => "CLOUD SYS", maxTokens: 8192 }),
    })
    await agent.init()
    expect(await agent.send("what does ENOENT mean?")).toBe("done")
    expect(router.cls).toBe("fast")
    const body = server.requests[0]!.body
    expect(body.model).toBe("small")
    expect(body.max_tokens).toBe(FAST_MAX_OUTPUT_TOKENS)
    const sent = body.tools.map((t: { function: { name: string; description: string } }) => t.function)
    expect(sent.map((f: { name: string }) => f.name)).toEqual(ALL_TOOLS.map((t) => t.spec.name))
    const short = tools.specs("short")
    for (const f of sent) expect(f.description).toBe(short.find((s) => s.name === f.name)!.description)
    await engine.quit()
  })
})
