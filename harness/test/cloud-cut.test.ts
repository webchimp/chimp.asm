// Respuestas de la nube cortadas por el límite de salida (hotfix): max_tokens de la nube por modelo (mín(maxOutput,
// routing.cloudMaxTokens), recortado a la ventana libre) y el turno que sigue solo tras un corte sin llamadas que correr.
import { afterEach, describe, expect, test } from "bun:test"
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import type { AgentEvent } from "../src/agent/events"
import { itemsFromMessages } from "../src/app/history"
import { defaultConfig } from "../src/config"
import { isCutNote, SMALLER_STEPS, type Msg } from "../src/core/conversation"
import { Agent, MAX_AUTO_CONTINUES } from "../src/core/loop"
import { createEgress } from "../src/net/egress"
import { CloudSession } from "../src/providers/cloud"
import { OpenAICompatProvider } from "../src/providers/openai-compat"
import { openrouterProfile } from "../src/providers/profiles/openrouter"
import type { ModelInfo } from "../src/providers/types"
import { PermissionPolicy } from "../src/permissions"
import { FAST_MAX_OUTPUT_TOKENS } from "../src/router/classify"
import { titleOf } from "../src/sessions"
import { ToolRegistry } from "../src/tools/registry"
import { chunk, DONE, startFakeOpenAI, usageChunk, type FakeServer, type FakeStep } from "./fixtures/fake-openai"
import { pinnedRouter } from "./fixtures/pinned-router"
import { startFake, tempDir } from "./helpers"

let server: FakeServer | null = null
afterEach(() => {
  server?.stop()
  server = null
})

const MODEL = "nvidia/nemotron-3-ultra-550b-a55b:free"
const info = (context: number, maxOutput: number) => (): Partial<ModelInfo> => ({ id: MODEL, tools: true, vision: false, reasoning: true, parallelCalls: true, context, maxOutput })

async function rig(steps: FakeStep[] | ((n: number, body: any) => FakeStep), o: { info?: () => Partial<ModelInfo> } = {}) {
  server = startFakeOpenAI(steps)
  const dir = tempDir()
  const config = defaultConfig({ HOME: dir })
  const engine = await startFake({ responses: [], ctx: 32768 })
  const events: AgentEvent[] = []
  const egress = createEgress({ level: () => "any", consent: async () => true, secretValues: () => [], webInLocal: false })
  const provider = new OpenAICompatProvider({ profile: openrouterProfile, key: "k".repeat(20), egress, level: () => "any", baseUrl: server.url, ...(o.info ? { info: o.info } : {}) })
  const agent = new Agent({ engine, tools: new ToolRegistry(), policy: new PermissionPolicy(config.permissions, dir), config, cwd: dir, system: "LOCAL", envNote: "<environment>\nx\n</environment>\n\n", ask: async () => "once", emit: (e) => events.push(e) })
  await agent.init()
  const router = pinnedRouter(provider, `openrouter:${MODEL}`, (e) => events.push(e))
  const cloud = agent.useSession((h) => new CloudSession(h, { router, system: () => "CLOUD SYS", maxTokens: config.maxTokensPerTurn })) as CloudSession
  const notices = (level: string) => events.filter((e) => e.type === "notice" && e.level === level).map((e) => (e as { text: string }).text)
  return { agent, events, engine, dir, cloud, router, notices, config }
}

/** Un paso que solo razona y se corta en el límite (el proveedor guardaba la llamada para el final: no llegó). */
const cutStep = (): FakeStep => ({ kind: "sse", events: [chunk({ reasoning: "Let me write the whole site in one file..." }), chunk({}, "length"), usageChunk(900, 8192), DONE] })
const writeStep = (path: string, content: string): FakeStep => ({
  kind: "sse",
  events: [chunk({ tool_calls: [{ index: 0, id: "call_w", function: { name: "write_file", arguments: JSON.stringify({ path, content }) } }] }), chunk({}, "tool_calls"), DONE],
})
const answer = (text: string): FakeStep => ({ kind: "sse", events: [chunk({ content: text }, "stop"), DONE] })
const NOTE = "[chimp] Your previous reply was cut at the output limit of 8192 tokens before you finished. Continue the task."

describe("cloud: a reply cut by the output limit with nothing to run", () => {
  test("the turn continues with a note; the next reply writes the file and the turn ends normally", async () => {
    const r = await rig([cutStep(), writeStep("perros.html", "<h1>Perros salchicha</h1>\n"), answer("Listo.")])
    expect(await r.agent.send("haz un sitio web de perros salchica")).toBe("done")
    expect(server!.requests.length).toBe(3)
    expect(readFileSync(join(r.dir, "perros.html"), "utf8")).toBe("<h1>Perros salchicha</h1>\n")
    expect(r.agent.messages.map((m) => m.role)).toEqual(["system", "user", "assistant", "system", "assistant", "tool", "assistant"])
    expect(isCutNote(r.agent.messages[3])).toBe(true)
    expect(r.agent.messages[3]!.content).toContain(SMALLER_STEPS)
    // la segunda petición: la respuesta cortada (solo razonamiento) no va; la nota va como usuario "[note] …", unido a la pregunta
    const second = server!.requests[1]!.body.messages as { role: string; content: string }[]
    expect(second.map((m) => m.role)).toEqual(["system", "user"])
    expect(second[1]!.content).toContain("haz un sitio web de perros salchica")
    expect(second[1]!.content).toContain(`[note] ${NOTE}`)
    // la tercera: historial válido (la nota y luego el asistente con su llamada y el resultado)
    const third = server!.requests[2]!.body.messages as { role: string; tool_calls?: unknown }[]
    expect(third.map((m) => m.role)).toEqual(["system", "user", "assistant", "tool"])
    expect(r.notices("info")).toContain("Reply cut at 8192 tokens; asking the model to continue in smaller steps.")
    expect(r.notices("warn").some((t) => t.includes("stopped at the limit"))).toBe(false)
    // la nota no se ve en la transcripción de /resume ni en el título ni cuenta como turno
    const items = itemsFromMessages(r.agent.messages)
    expect(items.filter((i) => i.kind === "user").length).toBe(1)
    expect(JSON.stringify(items)).not.toContain("[chimp]")
    expect(titleOf(r.agent.messages)).not.toContain("[chimp]")
    expect(r.agent.messages.filter((m) => m.role === "user").length).toBe(1)
    await r.engine.quit()
  })

  test(`at most ${MAX_AUTO_CONTINUES} auto-continues per turn; then the turn ends with the warning`, async () => {
    const r = await rig([cutStep(), cutStep(), cutStep(), answer("never")])
    expect(await r.agent.send("haz un sitio")).toBe("done")
    expect(server!.requests.length).toBe(1 + MAX_AUTO_CONTINUES)
    expect(r.notices("info").filter((t) => t.startsWith("Reply cut at")).length).toBe(MAX_AUTO_CONTINUES)
    expect(r.notices("warn")).toContain("The answer stopped at the limit of 8192 tokens.")
    expect(r.agent.messages.map((m) => m.role)).toEqual(["system", "user", "assistant", "system", "assistant", "system", "assistant"])
    await r.engine.quit()
  })

  test("a call cut by the limit (and nothing runnable) gets the same advice in its error and the turn continues", async () => {
    const cutCall: FakeStep = {
      kind: "sse",
      events: [chunk({ tool_calls: [{ index: 0, id: "call_cut", function: { name: "write_file", arguments: '{"path":"big.html","content":"<html>' } }] }), chunk({}, "length"), DONE],
    }
    const r = await rig([cutCall, writeStep("big.html", "<html></html>\n"), answer("Hecho.")])
    expect(await r.agent.send("escribe big.html")).toBe("done")
    const res = r.agent.messages.find((m) => m.role === "tool" && m.toolCallId === "call_cut")!
    expect(res.content).toContain("output limit of 8192 tokens")
    expect(res.content).toContain(SMALLER_STEPS)
    // el error ya lo dice: sin nota de más
    expect(r.agent.messages.some(isCutNote)).toBe(false)
    expect(existsSync(join(r.dir, "big.html"))).toBe(true)
    expect(r.notices("info")).toContain("Reply cut at 8192 tokens; asking the model to continue in smaller steps.")
    await r.engine.quit()
  })

  test("only cut calls three times: the third ends the turn with the warning (every call still has its result)", async () => {
    const cutCall = (id: string): FakeStep => ({
      kind: "sse",
      events: [chunk({ tool_calls: [{ index: 0, id, function: { name: "write_file", arguments: '{"path":"x' } }] }), chunk({}, "length"), DONE],
    })
    const r = await rig([cutCall("c1"), cutCall("c2"), cutCall("c3"), answer("never")])
    expect(await r.agent.send("go")).toBe("done")
    expect(server!.requests.length).toBe(3)
    expect(r.notices("warn")).toContain("The answer stopped at the limit of 8192 tokens.")
    expect(r.agent.messages.filter((m) => m.role === "tool").map((m) => (m as { toolCallId?: string }).toolCallId)).toEqual(["c1", "c2", "c3"])
    await r.engine.quit()
  })

  test("Esc on the step after the note: the note does not stay in the conversation", async () => {
    const r = await rig([cutStep(), { kind: "hang" }])
    const p = r.agent.send("haz un sitio")
    const until = Date.now() + 5000
    while (server!.requests.length < 2 && Date.now() < until) await Bun.sleep(10)
    await Bun.sleep(30)
    r.agent.interrupt()
    expect(await p).toBe("interrupted")
    expect(r.agent.messages.some(isCutNote)).toBe(false)
    expect(r.agent.messages.map((m) => m.role)).toEqual(["system", "user", "assistant"])
    await r.engine.quit()
  })
})

describe("cloud: a fast task cut at the limit escalates to heavy", () => {
  test("automatic routing: the continuation after a cut gets the heavy output budget", async () => {
    server = startFakeOpenAI([cutStep(), answer("Listo.")])
    const dir = tempDir()
    const config = defaultConfig({ HOME: dir })
    const engine = await startFake({ responses: [], ctx: 32768 })
    const events: AgentEvent[] = []
    const egress = createEgress({ level: () => "any", consent: async () => true, secretValues: () => [], webInLocal: false })
    const provider = new OpenAICompatProvider({ profile: openrouterProfile, key: "k".repeat(20), egress, level: () => "any", baseUrl: server.url, info: info(1_000_000, 65536) })
    const ref = `openrouter:${MODEL}`
    const router = pinnedRouter(provider, ref, (e) => events.push(e))
    const agent = new Agent({ engine, tools: new ToolRegistry(), policy: new PermissionPolicy(config.permissions, dir), config, cwd: dir, system: "LOCAL", envNote: "<environment>\nx\n</environment>\n\n", ask: async () => "once", emit: (e) => events.push(e), router })
    await agent.init()
    agent.useSession((h) => new CloudSession(h, { router, system: () => "CLOUD SYS", maxTokens: config.maxTokensPerTurn }))
    // la tarea quedó clasificada fast (una pregunta corta); el candidato es el mismo modelo
    router.startTask("fast")
    expect(await agent.send("¿qué es un perro salchicha?")).toBe("done")
    expect(server.requests[0]!.body.max_tokens).toBe(FAST_MAX_OUTPUT_TOKENS)
    expect(server.requests[1]!.body.max_tokens).toBe(32768)
    expect(router.cls).toBe("heavy")
    await engine.quit()
  })
})

describe("cloud: max_tokens per model", () => {
  test("heavy sends min(maxOutput, cloudMaxTokens): 65,536 → 32,768; 16,384 → 16,384", async () => {
    let r = await rig([answer("a")], { info: info(1_000_000, 65536) })
    await r.agent.send("hola")
    expect(server!.requests[0]!.body.max_tokens).toBe(32768)
    await r.engine.quit()
    r = await rig([answer("a")], { info: info(1_000_000, 16384) })
    await r.agent.send("hola")
    expect(server!.requests[0]!.body.max_tokens).toBe(16384)
    await r.engine.quit()
  })

  test("never below maxTokensPerTurn; unknown maxOutput (0) uses cloudMaxTokens; cloudMaxTokens is configurable", async () => {
    const r = await rig([answer("a")], { info: info(1_000_000, 4096) })
    const c = { ref: `openrouter:${MODEL}`, provider: "openrouter", model: MODEL, local: false }
    expect(r.cloud.maxTokensAt(c, "heavy", 1000)).toBe(8192)
    expect(r.cloud.maxTokensAt(c, "fast", 1000)).toBe(FAST_MAX_OUTPUT_TOKENS)
    const r2 = await rig([answer("a")], { info: info(1_000_000, 0) })
    expect(r2.cloud.maxTokensAt(c, "heavy", 1000)).toBe(32768)
    r2.config.routing.cloudMaxTokens = 20000
    expect(r2.cloud.maxTokensAt(c, "heavy", 1000)).toBe(20000)
    await r.engine.quit()
    await r2.engine.quit()
  })

  test("a small window reduces max_tokens to what fits (floor 4,096) instead of skipping the model", async () => {
    // ventana efectiva min(20,000, 96,000 / 0.8) × 0.9 = 18,000
    const r = await rig([answer("a")], { info: info(20_000, 65536) })
    const c = { ref: `openrouter:${MODEL}`, provider: "openrouter", model: MODEL, local: false }
    expect(r.cloud.windowOf(c)).toBe(18000)
    expect(r.cloud.maxTokensAt(c, "heavy", 6000)).toBe(12000)
    expect(r.cloud.maxTokensAt(c, "heavy", 16000)).toBe(4096)
    await r.agent.send("hola")
    const sent = server!.requests[0]!.body.max_tokens as number
    const est = r.cloud.estimate()
    expect(sent).toBeLessThan(18000)
    expect(sent).toBeGreaterThanOrEqual(18000 - est)
    await r.engine.quit()
  })

  test("the cut error and the warning use the max_tokens actually sent", async () => {
    const r = await rig([cutStep(), cutStep(), cutStep()], { info: info(1_000_000, 65536) })
    expect(await r.agent.send("haz un sitio")).toBe("done")
    expect(r.notices("info")).toContain("Reply cut at 32768 tokens; asking the model to continue in smaller steps.")
    expect(r.notices("warn")).toContain("The answer stopped at the limit of 32768 tokens.")
    const notes = r.agent.messages.filter(isCutNote) as Msg[]
    expect(notes[0]!.content).toContain("output limit of 32768 tokens")
    await r.engine.quit()
  })
})
