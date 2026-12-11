// SP6 parte C, Task 4: la herramienta task (valida y delega en la capacidad inyectada ctx.subagent) y las llamadas task
// en el ToolRunner: las `explore` consecutivas corren a la vez (hasta subagents.maxParallel), una `general` corre sola y
// los resultados quedan en el orden de las llamadas.
import { describe, expect, test } from "bun:test"
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import type { AgentEvent, PermissionReply, PermissionRequest } from "../src/agent/events"
import { defaultConfig } from "../src/config"
import { DENIED_SKIP_NOTE, SKIPPED_NOTE, ToolRunner } from "../src/core/tool-runner"
import { PermissionPolicy } from "../src/permissions"
import type { RunCall } from "../src/providers/types"
import { ALL_TOOLS, ToolRegistry } from "../src/tools/registry"
import { task } from "../src/tools/task"
import type { SubagentRequest, SubagentResult, ToolContext } from "../src/tools/types"
import { makeAgent, reply } from "./agent-helpers"
import { tempDir } from "./helpers"

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

function ctxWith(sub?: ToolContext["subagent"], resultMaxChars = 12000): ToolContext {
  return {
    cwd: tempDir(),
    signal: new AbortController().signal,
    maxOutputChars: 100000,
    bashTimeoutMs: 1000,
    toolId: "t9",
    cloud: true,
    ...(sub ? { subagent: sub, subagentLimits: { resultMaxChars } } : {}),
  }
}
const result = (o: Partial<SubagentResult> = {}): SubagentResult => ({ text: "Found it in a.ts.", toolUses: 4, model: "nvidia/kimi", ms: 2500, reason: "done", ...o })
const args = (o: Record<string, unknown> = {}) => ({ description: "find the parser", prompt: "Find where the parser lives and report the file.", type: "explore", ...o })

describe("task tool", () => {
  test("spec: name, kind read, icon, summary and no paths", () => {
    expect(task.spec.name).toBe("task")
    expect(task.kind).toBe("read")
    expect(task.icon).toBe("⑂")
    expect(task.summary(args())).toBe("explore · find the parser")
    expect(task.paths(args(), "/x")).toEqual([])
    expect(task.spec.parameters.required).toEqual(["description", "prompt", "type"])
    // el hijo no ve las imágenes del padre: la descripción lo dice
    expect(task.spec.description).toContain("The subagent cannot see images from this conversation (pasted [Image #n] or screenshots)")
    expect(task.spec.description).toContain("give it a file path for view_image")
  })

  test("validates description, prompt and type before delegating", async () => {
    const seen: SubagentRequest[] = []
    const ctx = ctxWith(async (req) => (seen.push(req), result()))
    await expect(task.run(args({ description: "  " }), ctx)).rejects.toThrow(/description/)
    await expect(task.run(args({ description: "x".repeat(81) }), ctx)).rejects.toThrow(/description/)
    await expect(task.run(args({ prompt: "" }), ctx)).rejects.toThrow(/prompt/)
    await expect(task.run(args({ type: "write" }), ctx)).rejects.toThrow(/type/)
    expect(seen).toEqual([])
  })

  test("without ctx.subagent it is an error and nothing runs", async () => {
    await expect(task.run(args(), ctxWith())).rejects.toThrow("subagents are not available here (they need a cloud model)")
  })

  test("from a turn on the local engine (ctx.cloud not true) it is an error and the capability is never called", async () => {
    const seen: SubagentRequest[] = []
    const { cloud: _, ...local } = ctxWith(async (req) => (seen.push(req), result()))
    await expect(task.run(args(), local)).rejects.toThrow("subagents need a cloud model; this turn runs on the local engine")
    await expect(task.run(args(), { ...local, cloud: false })).rejects.toThrow("this turn runs on the local engine")
    expect(seen).toEqual([])
  })

  test("delegates with the call id and the signal; the output ends with the subagent line", async () => {
    let got: { req: SubagentRequest; toolId: string; signal: AbortSignal } | null = null
    const ctx = ctxWith(async (req, o) => {
      got = { req, ...o }
      return result()
    })
    const out = await task.run(args({ type: "general" }), ctx)
    expect(got!.req).toEqual({ description: "find the parser", prompt: "Find where the parser lives and report the file.", type: "general" })
    expect(got!.toolId).toBe("t9")
    expect(got!.signal).toBe(ctx.signal)
    expect(out).toEqual({ ok: true, output: "Found it in a.ts.\n\n(subagent: 4 tool uses, nvidia/kimi, 2.5 s)" })
  })

  test("cuts the answer at resultMaxChars and says so", async () => {
    const out = await task.run(args(), ctxWith(async () => result({ text: "a".repeat(1500) }), 1000))
    expect(out.output).toBe(`${"a".repeat(1000)}\n[cut at 1000 chars]\n\n(subagent: 4 tool uses, nvidia/kimi, 2.5 s)`)
  })

  test("an empty answer reads (no answer), also when it failed; one tool use is singular", async () => {
    const empty = await task.run(args(), ctxWith(async () => result({ text: "", toolUses: 1 })))
    expect(empty).toEqual({ ok: true, output: "(no answer)\n\n(subagent: 1 tool use, nvidia/kimi, 2.5 s)" })
    const blank = await task.run(args(), ctxWith(async () => result({ reason: "limit", text: "" })))
    expect(blank.output).toStartWith("The subagent stopped at its step limit; its last answer:\n(no answer)\n\n")
    const err = await task.run(args(), ctxWith(async () => result({ reason: "error", text: "", toolUses: 0 })))
    expect(err).toEqual({ ok: false, output: "The subagent failed: (no answer)\n\n(subagent: 0 tool uses, nvidia/kimi, 2.5 s)" })
  })

  test("limit, interrupted and error say so in a first line; only error is not ok", async () => {
    const limit = await task.run(args(), ctxWith(async () => result({ reason: "limit", text: "Partial." })))
    expect(limit).toEqual({ ok: true, output: "The subagent stopped at its step limit; its last answer:\nPartial.\n\n(subagent: 4 tool uses, nvidia/kimi, 2.5 s)" })
    const esc = await task.run(args(), ctxWith(async () => result({ reason: "interrupted", text: "Half." })))
    expect(esc).toEqual({ ok: true, output: "The subagent was interrupted; its last answer:\nHalf.\n\n(subagent: 4 tool uses, nvidia/kimi, 2.5 s)" })
    const err = await task.run(args(), ctxWith(async () => result({ reason: "error", text: "no cloud provider", toolUses: 0, ms: 100 })))
    expect(err).toEqual({ ok: false, output: "The subagent failed: no cloud provider\n\n(subagent: 0 tool uses, nvidia/kimi, 0.1 s)" })
  })
})

// ---------- el ToolRunner ----------

function rig(o: { answer?: (r: PermissionRequest) => PermissionReply; maxParallel: number; ms?: (req: SubagentRequest) => number; observeSignal?: boolean }) {
  const dir = tempDir()
  writeFileSync(join(dir, "a.txt"), "hello\n")
  const config = defaultConfig({ HOME: dir })
  config.subagents.maxParallel = o.maxParallel
  const events: AgentEvent[] = []
  const asks: PermissionRequest[] = []
  /** start:<description> / end:<description>, en el orden en que pasaron. */
  const log: string[] = []
  let inFlight = 0
  let maxInFlight = 0
  let seq = 0
  const abort = new AbortController()
  const host = {
    cwd: dir,
    config,
    tools: new ToolRegistry([...ALL_TOOLS, task]),
    policy: new PermissionPolicy(config.permissions, dir, { protectedDirs: [join(dir, ".config", "chimp")] }),
    ask: async (r: PermissionRequest) => {
      asks.push(r)
      return o.answer ? o.answer(r) : "once"
    },
    emit: (e: AgentEvent) => events.push(e),
    safeEmit: (e: AgentEvent) => events.push(e),
    id: (p: string) => `${p}${++seq}`,
    interrupted: false,
    // un turno en la nube (en el motor local la herramienta task se niega)
    cloud: true,
    signal: abort.signal,
    maxOutputChars: () => config.toolOutputMaxChars,
    subagent: async (req: SubagentRequest, x: { toolId: string; signal: AbortSignal }): Promise<SubagentResult> => {
      inFlight++
      maxInFlight = Math.max(maxInFlight, inFlight)
      log.push(`start:${req.description}`)
      let reason: SubagentResult["reason"] = "done"
      if (o.observeSignal) {
        // espera hasta el final o hasta que se aborta la señal que recibió (un Esc)
        await new Promise<void>((resolve) => {
          const t = setTimeout(resolve, o.ms ? o.ms(req) : 20)
          x.signal.addEventListener("abort", () => (clearTimeout(t), (reason = "interrupted"), resolve()), { once: true })
        })
      } else await sleep(o.ms ? o.ms(req) : 20)
      log.push(`end:${req.description}`)
      inFlight--
      return { text: `${req.description} answer (${x.toolId})`, toolUses: 1, model: "m", ms: 10, reason }
    },
  }
  return { dir, host, abort, events, asks, log, maxInFlight: () => maxInFlight, runner: new ToolRunner(host) }
}
const tcall = (description: string, type: "explore" | "general" = "explore", callId?: string): RunCall => ({
  ok: true,
  name: "task",
  arguments: { description, prompt: `do ${description}`, type },
  raw: "",
  ...(callId ? { callId } : {}),
})
const call = (name: string, a: Record<string, unknown>): RunCall => ({ ok: true, name, arguments: a, raw: "" })

describe("ToolRunner with task calls", () => {
  test("consecutive explore tasks run at once (never more than maxParallel), results keep the call order, a later call runs last", async () => {
    // la primera tarda más: termina después de la segunda y su resultado sigue primero
    const r = rig({ maxParallel: 2, ms: (q) => (q.description === "one" ? 60 : 20) })
    const res = await r.runner.run([tcall("one", "explore", "c1"), tcall("two", "explore", "c2"), tcall("three", "explore", "c3"), call("read_file", { path: "a.txt" })])
    expect(r.maxInFlight()).toBe(2)
    expect(res.map((x) => [x.status, x.callId ?? null, x.name])).toEqual([
      ["ok", "c1", "task"],
      ["ok", "c2", "task"],
      ["ok", "c3", "task"],
      ["ok", null, "read_file"],
    ])
    expect(res[0]!.content).toStartWith("one answer (t")
    expect(res[1]!.content).toStartWith("two answer (t")
    expect(res[2]!.content).toStartWith("three answer (t")
    expect(res[3]!.content).toContain("hello")
    // la tercera empieza cuando una de las dos primeras terminó
    expect(r.log.indexOf("start:three")).toBeGreaterThan(r.log.indexOf("end:two"))
    expect(r.log.indexOf("start:two")).toBeLessThan(r.log.indexOf("end:one"))
    // el read_file empieza después de que terminaron todas las del grupo
    const starts = r.events.filter((e) => e.type === "tool-start") as Extract<AgentEvent, { type: "tool-start" }>[]
    const readId = starts.find((e) => e.name === "read_file")!.id
    const order = r.events.map((e) => (e.type === "tool-start" ? `s:${e.id}` : e.type === "tool-end" ? `e:${e.id}` : "")).filter(Boolean)
    const taskEnds = starts.filter((e) => e.name === "task").map((e) => order.indexOf(`e:${e.id}`))
    expect(order.indexOf(`s:${readId}`)).toBeGreaterThan(Math.max(...taskEnds))
    // cada subagente recibe el id de su propia tarjeta
    const ids = starts.filter((e) => e.name === "task").map((e) => e.id)
    expect(new Set(res.slice(0, 3).map((x) => /\((t\d+)\)/.exec(x.content)![1])).size).toBe(3)
    for (const x of res.slice(0, 3)) expect(ids).toContain(/\((t\d+)\)/.exec(x.content)![1]!)
  })

  test("explore, explore, general, explore: the explores overlap; the general runs alone after them; the last explore after it", async () => {
    const r = rig({ maxParallel: 3, ms: (q) => (q.type === "general" ? 30 : 20) })
    const res = await r.runner.run([tcall("e1"), tcall("e2"), tcall("g", "general"), tcall("e3")])
    expect(res.map((x) => x.status)).toEqual(["ok", "ok", "ok", "ok"])
    expect(res.map((x) => x.content.split(" ")[0])).toEqual(["e1", "e2", "g", "e3"])
    const at = (s: string) => r.log.indexOf(s)
    // las dos primeras se solapan
    expect(at("start:e2")).toBeLessThan(at("end:e1"))
    // la general empieza cuando las dos terminaron y nada más corre mientras
    expect(at("start:g")).toBeGreaterThan(Math.max(at("end:e1"), at("end:e2")))
    expect(at("end:g")).toBe(at("start:g") + 1)
    // la última explore empieza tras la general
    expect(at("start:e3")).toBeGreaterThan(at("end:g"))
  })

  test("a denied task in a group does not skip the others of the group, only the calls after it", async () => {
    const r = rig({ maxParallel: 3, answer: (q) => (q.summary.includes("two") ? "deny" : "once") })
    // una guardia que fuerza el diálogo en las tareas (la política las deja correr: son de lectura)
    r.runner.guards.push({ name: "ask", check: async (c) => (c.name === "task" ? { kind: "ask", note: "subagent", rule: "task" } : undefined) })
    const res = await r.runner.run([tcall("one"), tcall("two"), tcall("three"), call("read_file", { path: "a.txt" })])
    expect(res.map((x) => x.status)).toEqual(["ok", "denied", "ok", "skipped"])
    expect(res[3]!.content).toBe(DENIED_SKIP_NOTE)
    expect(r.log.filter((x) => x.startsWith("start:"))).toEqual(["start:one", "start:three"])
  })

  test("a guard that throws on one explore task of two: the other still completes and the batch settles", async () => {
    const r = rig({ maxParallel: 2, ms: () => 30 })
    r.runner.guards.push({
      name: "boom",
      check: async (c) => {
        if (c.name === "task" && String(c.args.description) === "bad") throw new Error("guard exploded")
        return undefined
      },
    })
    const res = await r.runner.run([tcall("bad"), tcall("good"), call("read_file", { path: "a.txt" })])
    expect(res).toHaveLength(3)
    expect(res[1]!.status).toBe("ok")
    expect(res[1]!.content).toStartWith("good answer (t")
    expect(r.log).toContain("end:good")
    expect(res[0]).toBeDefined()
    expect(res[2]!.content).toContain("hello")
  })

  test("Esc with two explore tasks in flight and one queued: the in-flight ones end interrupted, the queued one and later calls are skipped", async () => {
    const r = rig({ maxParallel: 2, ms: () => 5000, observeSignal: true })
    const p = r.runner.run([tcall("one"), tcall("two"), tcall("three"), call("read_file", { path: "a.txt" })])
    await sleep(40)
    expect(r.log).toEqual(["start:one", "start:two"])
    r.host.interrupted = true
    r.abort.abort()
    const res = await p
    expect(res.map((x) => x.status)).toEqual(["ok", "ok", "skipped", "skipped"])
    expect(res[0]!.content).toStartWith("The subagent was interrupted; its last answer:\none answer")
    expect(res[1]!.content).toStartWith("The subagent was interrupted; its last answer:\ntwo answer")
    expect(res[2]!.content).toBe(SKIPPED_NOTE)
    expect(res[3]!.content).toBe(SKIPPED_NOTE)
    expect(r.log).not.toContain("start:three")
  })

  test("toolCtx carries the capability and the configured limits; without the capability, neither", () => {
    const r = rig({ maxParallel: 2 })
    r.host.config.subagents.resultMaxChars = 5000
    const ctx = r.runner.toolCtx("t3")
    expect(ctx.toolId).toBe("t3")
    expect(typeof ctx.subagent).toBe("function")
    expect(ctx.subagentLimits).toEqual({ resultMaxChars: 5000 })
    const { subagent: _, ...bare } = r.host
    const ctx2 = new ToolRunner(bare).toolCtx()
    expect(ctx2.subagent).toBeUndefined()
    expect(ctx2.subagentLimits).toBeUndefined()
  })
})

describe("Agent threads the subagent capability to the task tool", () => {
  // en la nube, la capacidad llega con el id de la tarjeta (subagents.test.ts: los eventos del hijo llevan ese id)
  test("a turn on the local engine: AgentOptions.subagent is never called and the call ends with the tool error", async () => {
    const seen: SubagentRequest[] = []
    const r = await makeAgent({
      responses: [reply({ calls: [{ name: "task", arguments: { description: "look around", prompt: "List the files.", type: "explore" } }] }), reply({ text: "Done." })],
      tools: [...ALL_TOOLS, task],
      agentOptions: () => ({
        subagent: async (req) => {
          seen.push(req)
          return { text: "README.md only.", toolUses: 1, model: "m", ms: 1000, reason: "done" }
        },
      }),
    })
    expect(await r.agent.send("what is here?")).toBe("done")
    expect(seen).toEqual([])
    const start = r.events.find((e) => e.type === "tool-start" && e.name === "task") as Extract<AgentEvent, { type: "tool-start" }>
    const end = r.events.find((e) => e.type === "tool-end" && e.id === start.id) as Extract<AgentEvent, { type: "tool-end" }>
    expect(end.output).toContain("subagents need a cloud model; this turn runs on the local engine")
    await r.engine.quit()
  })
})
