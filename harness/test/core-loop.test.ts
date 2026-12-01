import { describe, expect, test } from "bun:test"
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import * as facade from "../src/agent/agent"
import type { AgentEvent } from "../src/agent/events"
import { defaultConfig } from "../src/config"
import { migrateV1Messages, type Msg } from "../src/core/conversation"
import { Agent } from "../src/core/loop"
import { LocalSession } from "../src/providers/local"
import type { AgentHost, CallResult, ProviderSession, StepOutcome } from "../src/providers/types"
import { PermissionPolicy } from "../src/permissions"
import { ToolRegistry } from "../src/tools/registry"
import { makeAgent, reply } from "./agent-helpers"
import { startFake, tempDir } from "./helpers"

/** Una sesión sin motor: dos pasos guionados (una llamada y luego una respuesta). */
class ScriptedSession implements ProviderSession {
  readonly id = "scripted"
  log: string[] = []
  results: CallResult[] = []
  private step = 0
  constructor(private h: AgentHost) {}
  async init() {
    this.h.conv.messages = [{ role: "system", content: "s" }]
  }
  async prepare() {
    return false
  }
  async clear() {
    await this.init()
  }
  async restore(body: Msg[]) {
    this.h.conv.messages = [{ role: "system", content: "s" }, ...body]
  }
  async admitUser(text: string) {
    this.log.push("admit")
    return this.h.withEnvIfFirst(text)
  }
  async appendUser(m: Msg) {
    this.h.conv.messages.push(m)
  }
  async generateStep(): Promise<StepOutcome> {
    this.log.push("gen")
    const id = this.h.id("a")
    this.h.emit({ type: "assistant-start", id, think: false, origin: { provider: "scripted", model: "m" } })
    if (this.step++ === 0) {
      this.h.conv.messages.push({ role: "assistant", content: "", toolCalls: [{ id: "c1", name: "read_file", arguments: { path: "a.txt" } }] })
      return { kind: "answer", calls: [{ ok: true, name: "read_file", arguments: { path: "a.txt" }, raw: "", callId: "c1" }], interrupted: false, atLimit: false }
    }
    this.h.conv.messages.push({ role: "assistant", content: "done" })
    return { kind: "answer", calls: [], interrupted: false, atLimit: false }
  }
  async appendResults(r: CallResult[]) {
    this.results = r
    for (const x of r) this.h.conv.messages.push({ role: "tool", content: x.content, toolCallId: x.callId!, status: x.status })
  }
  async appendToolNotes(m: Msg[]) {
    this.h.conv.messages.push(...m)
  }
  async dropLast() {
    this.h.conv.messages.pop()
  }
  async truncateTo(i: number) {
    this.h.conv.messages.length = i
  }
  async appendRestored(m: Msg[]) {
    this.h.conv.messages.push(...m)
  }
  async compact() {}
  interrupt() {}
  settle() {}
  afterAnswer() {
    this.log.push("after")
  }
}

describe("the neutral loop", () => {
  test("the facade exports the same objects as the new modules", () => {
    expect(facade.Agent).toBe(Agent)
    for (const k of ["splitForFeed", "feedCutOk", "splitForTokenize", "FEED_PIECE_BYTES", "LOST_BY_ESC", "SAMPLING", "Interrupted", "ContextFull"])
      expect((facade as Record<string, unknown>)[k]).toBeDefined()
  })

  test("a turn with a scripted session: tool runs through the runner, results go back with their ids", async () => {
    const dir = tempDir()
    writeFileSync(join(dir, "a.txt"), "hello\n")
    const engine = await startFake({ responses: [] })
    const config = defaultConfig({ HOME: dir })
    const events: AgentEvent[] = []
    const agent = new Agent({
      engine,
      tools: new ToolRegistry(),
      policy: new PermissionPolicy(config.permissions, dir),
      config,
      cwd: dir,
      system: "s",
      envNote: "<environment>\nx\n</environment>\n\n",
      ask: async () => "once",
      emit: (e) => events.push(e),
    })
    let scripted!: ScriptedSession
    agent.useSession((h) => (scripted = new ScriptedSession(h)))
    await agent.session.init()
    expect(await agent.send("read it")).toBe("done")
    expect(scripted.log).toEqual(["admit", "gen", "gen", "after"])
    expect(scripted.results).toMatchObject([{ status: "ok", callId: "c1", name: "read_file" }])
    expect(agent.messages.map((m) => m.role)).toEqual(["system", "user", "assistant", "tool", "assistant"])
    expect(agent.messages[1]!.content.startsWith("<environment>")).toBe(true)
    expect(events.filter((e) => e.type === "user")).toEqual([{ type: "user", id: "u1", text: "read it" }])
    expect(events.at(-1)).toEqual({ type: "status", status: "idle" })
    await engine.quit()
  })

  test("the local session is the default and a migrated v1 session reads back as the template", async () => {
    // con think activo (el valor por omisión) el modelo siempre escribe su bloque <think>: sin él la caché no sería la plantilla
    const r = await makeAgent({ responses: [reply({ think: "Easy.", text: "Fine." })] })
    expect(r.agent.session).toBeInstanceOf(LocalSession)
    const v1: Msg[] = [
      { role: "system", content: "old" },
      { role: "user", content: "q" },
      { role: "assistant", content: "", reasoning: "", toolCalls: [{ name: "read_file", arguments: { path: "README.md" } }] },
      { role: "tool", content: "# demo", status: "ok" },
      { role: "assistant", content: "It is a demo.", reasoning: "" },
    ]
    await r.agent.restore(migrateV1Messages(v1))
    expect(await r.dump()).toBe(r.templateForNext())
    expect(await r.agent.send("and?")).toBe("done")
    expect(await r.dump()).toBe(r.template())
    await r.engine.quit()
  })
})
