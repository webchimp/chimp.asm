import { describe, expect, test } from "bun:test"
import { canonicalJson, fingerprint, LOOP_NOTE, LoopDetector } from "../src/control/loop-detect"
import type { GuardCall } from "../src/core/tool-runner"
import type { CallResult } from "../src/providers/types"
import type { Tool } from "../src/tools/types"
import { makeAgent, reply } from "./agent-helpers"

const same = { name: "read_file", arguments: { path: "README.md" } }

describe("repeated calls", () => {
  test("canonical JSON sorts keys at every level", () => {
    expect(canonicalJson({ b: 1, a: { d: [2, { y: 1, x: 2 }], c: 3 } })).toBe('{"a":{"c":3,"d":[2,{"x":2,"y":1}]},"b":1}')
    expect(fingerprint("grep", { b: 1, a: 2 })).toBe(fingerprint("grep", { a: 2, b: 1 }))
  })

  test("the third identical call in a row does not run; the model gets a note", async () => {
    const r = await makeAgent({ responses: [reply({ calls: [same] }), reply({ calls: [same] }), reply({ calls: [same] }), reply({ text: "I give up." })] })
    expect(await r.agent.send("find it")).toBe("done")
    const tools = r.agent.messages.filter((m) => m.role === "tool")
    expect(tools.map((m) => m.status)).toEqual(["ok", "ok", "skipped"])
    expect(tools[2]!.content).toStartWith("You already called read_file with these exact arguments 2 times; the result was:")
    await r.engine.quit()
  })

  test("a different result does not count (the file changed between reads)", async () => {
    const read = { name: "read_file", arguments: { path: "README.md" } }
    const r = await makeAgent({
      responses: [
        reply({ calls: [read] }),
        reply({ calls: [{ name: "edit_file", arguments: { path: "README.md", old_string: "hello", new_string: "bye" } }] }),
        reply({ calls: [read] }),
        reply({ calls: [read] }),
        reply({ text: "Ok." }),
      ],
    })
    expect(await r.agent.send("go")).toBe("done")
    expect(r.agent.messages.filter((m) => m.role === "tool").map((m) => m.status)).toEqual(["ok", "ok", "ok", "ok"])
    await r.engine.quit()
  })

  test("at the fifth the user is asked; stop ends the turn", async () => {
    const r = await makeAgent({
      responses: [reply({ calls: [same] }), reply({ calls: [same] }), reply({ calls: [same] }), reply({ calls: [same] }), reply({ calls: [same] }), reply({ text: "x" })],
      answer: (req) => (req.rule === "repeated-call" ? "deny" : "once"),
    })
    expect(await r.agent.send("loop")).toBe("interrupted")
    expect(r.asks.filter((a) => a.rule === "repeated-call").length).toBe(1)
    await r.engine.quit()
  })
})

// Más allá del brief: continuar, "esta sesión", Esc en el diálogo, cuenta por turno y resultados que alternan.
describe("repeated calls: the dialog and the count", () => {
  test("continue at the fifth runs it and the count starts again (the third after it is skipped again)", async () => {
    const r = await makeAgent({
      responses: [...Array.from({ length: 8 }, () => reply({ calls: [same] })), reply({ text: "Done." })],
    })
    expect(await r.agent.send("loop")).toBe("done")
    const st = r.agent.messages.filter((m) => m.role === "tool").map((m) => m.status)
    // 1, 2 corren; 3, 4 omitidas; 5 pregunta → sigue y corre; 6 corre; 7 (tercera con el mismo resultado) omitida; 8 omitida
    expect(st).toEqual(["ok", "ok", "skipped", "skipped", "ok", "ok", "skipped", "skipped"])
    const asked = r.asks.filter((a) => a.rule === "repeated-call")
    expect(asked.length).toBe(1)
    expect(asked[0]!.summary).toBe("repeated 5 times")
    expect(asked[0]!.note).toContain("same arguments 5 times in a row")
    // la tarjeta pasa a "pide permiso" mientras el diálogo está abierto
    const card = r.events.find((e) => e.type === "tool-status" && e.status === "asking")
    expect(card).toBeDefined()
    await r.engine.quit()
  })

  test('"always this session" continues and does not ask again in this session', async () => {
    const r = await makeAgent({
      responses: [...Array.from({ length: 10 }, () => reply({ calls: [same] })), reply({ text: "Done." })],
      answer: (req) => (req.rule === "repeated-call" ? "session" : "once"),
    })
    expect(await r.agent.send("loop")).toBe("done")
    expect(r.asks.filter((a) => a.rule === "repeated-call").length).toBe(1)
    const st = r.agent.messages.filter((m) => m.role === "tool").map((m) => m.status)
    // las omisiones con nota al modelo siguen (no son una pregunta)
    expect(st).toEqual(["ok", "ok", "skipped", "skipped", "ok", "ok", "skipped", "skipped", "ok", "ok"])
    await r.engine.quit()
  })

  test("Esc in the dialog interrupts the turn once (the call does not run)", async () => {
    let r!: Awaited<ReturnType<typeof makeAgent>>
    r = await makeAgent({
      responses: [...Array.from({ length: 5 }, () => reply({ calls: [same] })), reply({ text: "x" })],
      answer: (req, signal) => {
        if (req.rule !== "repeated-call") return "once"
        setTimeout(() => r.agent.interrupt(), 5)
        return new Promise((resolve) => signal.addEventListener("abort", () => resolve("deny"), { once: true }))
      },
    })
    expect(await r.agent.send("loop")).toBe("interrupted")
    const tools = r.agent.messages.filter((m) => m.role === "tool")
    expect(tools.map((m) => m.status)).toEqual(["ok", "ok", "skipped", "skipped", "skipped"])
    await r.engine.quit()
  })

  test("the count is per turn: a new question starts again", async () => {
    const r = await makeAgent({
      responses: [reply({ calls: [same] }), reply({ calls: [same] }), reply({ text: "a" }), reply({ calls: [same] }), reply({ calls: [same] }), reply({ text: "b" })],
    })
    expect(await r.agent.send("one")).toBe("done")
    expect(await r.agent.send("two")).toBe("done")
    expect(r.agent.messages.filter((m) => m.role === "tool").map((m) => m.status)).toEqual(["ok", "ok", "ok", "ok"])
    await r.engine.quit()
  })
})

// La guardia sola (sin agente): resultados alternados, omitidas que no cuentan como resultado, resumen recortado.
describe("LoopDetector", () => {
  const tool = { icon: "r" } as unknown as Tool
  let n = 0
  const call = (name = "bash", args: Record<string, unknown> = { command: "make test" }): GuardCall => ({ id: `t${++n}`, tool, name, args, index: 0 })
  /** Corre una llamada por la guardia: check y, si corrió, afterBatch con `content`. */
  async function step(g: LoopDetector, content: string, c = call()) {
    const v = await g.check(c)
    const res: CallResult = v ? { content: v.kind === "skip" ? v.output : "", status: "skipped", ran: false } : { content, status: "ok", ran: true }
    await g.afterBatch([c], [res])
    return v
  }
  const detector = (asks: number[] = []) =>
    new LoopDetector({
      warnAt: 3,
      askAt: 5,
      ask: async (_c, k) => {
        asks.push(k)
        return "continue"
      },
      stop: () => {},
    })

  test("a different result in between starts the count again (A, B, A, A runs; the next A does not)", async () => {
    const g = detector()
    expect(await step(g, "A")).toBeUndefined()
    expect(await step(g, "B")).toBeUndefined()
    expect(await step(g, "A")).toBeUndefined()
    expect(await step(g, "A")).toBeUndefined()
    const v = await step(g, "A")
    expect(v).toEqual({ kind: "skip", output: LOOP_NOTE("bash", 2, "A") })
  })

  test("a result that changes every time (polling) is never skipped nor asked about", async () => {
    const asks: number[] = []
    const g = detector(asks)
    for (const s of ["1", "2", "3", "4", "5", "6", "7"]) expect(await step(g, s)).toBeUndefined()
    expect(asks).toEqual([])
  })

  test("another call in between breaks the streak", async () => {
    const g = detector()
    await step(g, "A")
    await step(g, "A")
    expect(await step(g, "x", call("read_file", { path: "a" }))).toBeUndefined()
    expect(await step(g, "A")).toBeUndefined()
  })

  test("the note cuts a long result at 300 characters without splitting a surrogate pair", async () => {
    const g = detector()
    const long = "a".repeat(299) + "😀" + "b".repeat(50)
    await step(g, long)
    await step(g, long)
    const v = await step(g, long)
    expect(v?.kind).toBe("skip")
    const out = (v as { output: string }).output
    expect(out).toContain("a".repeat(299) + " …")
    expect(out).not.toContain("\ud83d ")
  })

  test("turnStart forgets the previous turn", async () => {
    const asks: number[] = []
    const g = detector(asks)
    await step(g, "A")
    await step(g, "A")
    g.turnStart()
    expect(await step(g, "A")).toBeUndefined()
    expect(asks).toEqual([])
  })
})
