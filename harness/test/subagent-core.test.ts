// SP6 parte C, Task 3: el Agent como hijo (subagente). Conserva las reglas de turno del padre, tiene su propio tope de
// pasos, devuelve su respuesta final con lastAnswer() y, con la guardia unida, sus escrituras van al punto de control
// ABIERTO del padre (un /undo del padre las revierte junto con las suyas).
import { describe, expect, test } from "bun:test"
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { ALL_TOOLS } from "../src/tools/registry"
import type { Tool } from "../src/tools/types"
import { makeAgent, reply, type AgentRig } from "./agent-helpers"

const notices = (r: AgentRig) => r.events.filter((e) => e.type === "notice").map((e) => (e as { text: string }).text)
const read = (n: number) => Array.from({ length: n }, () => reply({ calls: [{ name: "read_file", arguments: { path: "README.md" } }] }))

describe("Agent as a child (subagent)", () => {
  test("child: true keeps the turn rules set before send (the parent's); a normal agent clears them", async () => {
    const child = await makeAgent({ responses: [reply({ text: "ok" })], agentOptions: () => ({ child: true }) })
    child.policy.addTurnRules(["bash:git add"])
    expect(await child.agent.send("go")).toBe("done")
    expect(child.policy.activeTurnRules).toEqual(["bash:git add"])
    await child.engine.quit()

    const normal = await makeAgent({ responses: [reply({ text: "ok" })] })
    normal.policy.addTurnRules(["bash:git add"])
    expect(await normal.agent.send("go")).toBe("done")
    expect(normal.policy.activeTurnRules).toEqual([])
    await normal.engine.quit()
  })

  test("maxSteps caps the tool steps of the turn and the notice says that number", async () => {
    const r = await makeAgent({ responses: [...read(3), reply({ text: "never" })], agentOptions: () => ({ maxSteps: 2 }) })
    expect(await r.agent.send("go")).toBe("limit")
    expect(r.genLines().length).toBe(2)
    expect(notices(r)).toContain("Stopped after 2 tool steps.")
    expect(r.agent.lastAnswer()).toMatchObject({ steps: 2, toolUses: 2, reason: "limit" })
    await r.engine.quit()
  })

  test("lastAnswer: the text of the last assistant answer, the tool steps of the last turn and how it ended", async () => {
    const r = await makeAgent({
      responses: [reply({ text: "Looking.", calls: [{ name: "read_file", arguments: { path: "README.md" } }] }), reply({ text: "The file says hello." })],
    })
    expect(r.agent.lastAnswer()).toEqual({ text: "", steps: 0, toolUses: 0, reason: null })
    expect(await r.agent.send("what does it say?")).toBe("done")
    expect(r.agent.lastAnswer()).toEqual({ text: "The file says hello.", steps: 1, toolUses: 1, reason: "done" })
    await r.engine.quit()
  })

  test("lastAnswer: toolUses counts the calls (3 in one response = 3 tool uses, 1 step)", async () => {
    const call = { name: "read_file", arguments: { path: "README.md" } }
    const r = await makeAgent({ responses: [reply({ calls: [call, call, call] }), reply({ text: "done." })] })
    expect(await r.agent.send("go")).toBe("done")
    expect(r.agent.lastAnswer()).toMatchObject({ steps: 1, toolUses: 3 })
    await r.engine.quit()
  })

  test("lastAnswer only looks at the last turn: a second turn that ends without text gives an empty text", async () => {
    const r = await makeAgent({
      responses: [reply({ text: "First answer." }), ...read(1)],
      agentOptions: () => ({ maxSteps: 1 }),
    })
    expect(await r.agent.send("one")).toBe("done")
    expect(r.agent.lastAnswer().text).toBe("First answer.")
    expect(await r.agent.send("two")).toBe("limit")
    expect(r.agent.lastAnswer()).toEqual({ text: "", steps: 1, toolUses: 1, reason: "limit" })
    await r.engine.quit()
  })

  test("a child given the parent's snapshots joins its open checkpoint even without joinSnapshots", async () => {
    let child: AgentRig | null = null
    const spawn: Tool = {
      spec: { name: "spawn", description: "Test: runs the child.", parameters: { type: "object", properties: {} } },
      kind: "read",
      icon: "s",
      summary: () => "",
      paths: () => [],
      run: async () => ({ ok: true, output: await child!.agent.send("write b") }),
    }
    const parent = await makeAgent({
      responses: [
        reply({ calls: [{ name: "write_file", arguments: { path: "a.txt", content: "a\n" } }] }),
        reply({ calls: [{ name: "spawn", arguments: {} }] }),
        reply({ text: "Done." }),
      ],
      tools: [...ALL_TOOLS, spawn],
      snapshots: true,
    })
    child = await makeAgent({
      responses: [reply({ calls: [{ name: "write_file", arguments: { path: "b.txt", content: "b\n" } }] }), reply({ text: "Wrote b." })],
      policy: () => parent.policy,
      agentOptions: () => ({ cwd: parent.dir, snapshots: parent.snapshots!, child: true }),
    })
    expect(await parent.agent.send("make files")).toBe("done")
    // el hijo no abrió un punto propio (que habría reemplazado el abierto del padre): todo quedó en el del padre
    expect(child.agent.checkpoints).toEqual([])
    expect(parent.agent.checkpoints.length).toBe(1)
    expect(parent.agent.checkpoints[0]!.files.length).toBe(2)
    const rep = (await parent.agent.undo(async () => true))!
    expect(rep).toMatchObject({ created: 2, skipped: [], rewound: true })
    expect(existsSync(join(parent.dir, "a.txt"))).toBe(false)
    expect(existsSync(join(parent.dir, "b.txt"))).toBe(false)
    await parent.engine.quit()
    await child.engine.quit()
  })

  test("a child with the joined snapshot guard writes into the parent's open checkpoint: the parent's /undo reverts both", async () => {
    let child: AgentRig | null = null
    const spawn: Tool = {
      spec: { name: "spawn", description: "Test: runs the child.", parameters: { type: "object", properties: {} } },
      kind: "read",
      icon: "s",
      summary: () => "",
      paths: () => [],
      run: async () => {
        const reason = await child!.agent.send("write b")
        return { ok: true, output: `${reason}: ${child!.agent.lastAnswer().text}` }
      },
    }
    const parent = await makeAgent({
      responses: [
        reply({ calls: [{ name: "write_file", arguments: { path: "a.txt", content: "a\n" } }] }),
        reply({ calls: [{ name: "spawn", arguments: {} }] }),
        reply({ text: "Done." }),
      ],
      tools: [...ALL_TOOLS, spawn],
      snapshots: true,
    })
    child = await makeAgent({
      responses: [reply({ calls: [{ name: "edit_file", arguments: { path: "README.md", old_string: "hello", new_string: "bye" } }, { name: "write_file", arguments: { path: "b.txt", content: "b\n" } }] }), reply({ text: "Wrote b." })],
      policy: () => parent.policy,
      agentOptions: () => ({ cwd: parent.dir, snapshots: parent.snapshots!, joinSnapshots: true, child: true }),
    })
    expect(await parent.agent.send("make files")).toBe("done")
    expect(readFileSync(join(parent.dir, "b.txt"), "utf8")).toBe("b\n")
    expect(readFileSync(join(parent.dir, "README.md"), "utf8")).toBe("# demo\nbye\n")
    // el hijo no abre, cierra ni guarda puntos de control: todo quedó en el del turno del padre
    expect(child.agent.checkpoints).toEqual([])
    expect(parent.agent.checkpoints.length).toBe(1)
    expect(parent.agent.checkpoints[0]!.files.length).toBe(3)
    const rep = (await parent.agent.undo(async () => true))!
    expect(rep).toMatchObject({ created: 2, edited: 1, skipped: [], rewound: true })
    expect(existsSync(join(parent.dir, "a.txt"))).toBe(false)
    expect(existsSync(join(parent.dir, "b.txt"))).toBe(false)
    expect(readFileSync(join(parent.dir, "README.md"), "utf8")).toBe("# demo\nhello\n")
    await parent.engine.quit()
    await child.engine.quit()
  })

  test("the joined guard backs up nothing when the parent has no open checkpoint (and never asks)", async () => {
    const parent = await makeAgent({ responses: [], snapshots: true })
    const child = await makeAgent({
      responses: [reply({ calls: [{ name: "write_file", arguments: { path: "c.txt", content: "c\n" } }] }), reply({ text: "ok" })],
      policy: () => parent.policy,
      agentOptions: () => ({ cwd: parent.dir, snapshots: parent.snapshots!, joinSnapshots: true }),
    })
    expect(parent.snapshots!.recorder.active).toBe(false)
    expect(await child.agent.send("write c")).toBe("done")
    expect(readFileSync(join(parent.dir, "c.txt"), "utf8")).toBe("c\n")
    expect(parent.snapshots!.recorder.active).toBe(false)
    expect(child.agent.checkpoints).toEqual([])
    expect(child.asks.filter((a) => a.rule === "no-backup")).toEqual([])
    await parent.engine.quit()
    await child.engine.quit()
  })
})
