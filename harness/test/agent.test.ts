import { afterEach, describe, expect, test } from "bun:test"
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { splitForTokenize } from "../src/agent/agent"
import { SUMMARY_ACK } from "../src/agent/prompt"
import type { Msg } from "../src/agent/template"
import type { EngineClient } from "../src/engine/client"
import { PermissionPolicy, type Decision } from "../src/permissions"
import { readFile } from "../src/tools/fs"
import type { Args, Tool } from "../src/tools/types"
import { makeAgent, reply, type AgentRig } from "./agent-helpers"
import { startFake } from "./helpers"

let rigs: AgentRig[] = []
let extra: EngineClient[] = []
async function rig(o: Parameters<typeof makeAgent>[0]) {
  const r = await makeAgent(o)
  rigs.push(r)
  return r
}
afterEach(async () => {
  for (const r of rigs) await r.engine.quit()
  for (const e of extra) await e.quit()
  rigs = []
  extra = []
})
const types = (r: AgentRig) => r.events.map((e) => e.type)

/** Toda carga de FEED empieza con un token especial completo y termina en salto de línea: ningún texto
 * especial (<|im_start|>, <tool_response>…) queda partido entre dos FEED. */
function expectFeedBoundaries(r: AgentRig) {
  expect(r.feeds.length).toBeGreaterThan(0)
  for (const f of r.feeds) {
    expect(f.startsWith("<|im_start|>") || f.startsWith("<|im_end|>")).toBe(true)
    expect(f.endsWith("\n")).toBe(true)
  }
}

describe("Agent loop with the fake engine", () => {
  test("a plain answer: the cache equals the Qwen3 template", async () => {
    const r = await rig({ responses: [reply({ think: "greet", text: "Hello!" })] })
    expect(await r.agent.send("hi")).toBe("done")
    const end = r.events.find((e) => e.type === "assistant-end")!
    expect(end).toMatchObject({ parsed: { reasoning: "greet", content: "Hello!", calls: [] }, reason: "eos" })
    expect(await r.dump()).toBe(r.template())
    expect(await r.dump()).toEndWith("<|im_start|>user\nhi<|im_end|>\n<|im_start|>assistant\n<think>\ngreet\n</think>\n\nHello!<|im_end|>\n")
    expect(r.genLines()).toEqual(["GEN 8192 0.6 0.95 0 2 151645 151643"])
    expect(types(r)).toContain("turn-end")
    expectFeedBoundaries(r)
  })

  test("tool loop: read_file runs without asking and its result is fed back", async () => {
    const r = await rig({
      responses: [reply({ think: "read it", calls: [{ name: "read_file", arguments: { path: "README.md" } }] }), reply({ think: "done", text: "It says hello." })],
    })
    expect(await r.agent.send("what is in README?")).toBe("done")
    expect(r.asks).toEqual([])
    const tend = r.events.find((e) => e.type === "tool-end")!
    expect(tend).toMatchObject({ ok: true, output: "     1\t# demo\n     2\thello" })
    const d = await r.dump()
    expect(d).toContain("<|im_start|>user\n<tool_response>\n     1\t# demo\n     2\thello\n</tool_response><|im_end|>\n")
    expect(d).toBe(r.template())
    expect(r.agent.messages.map((m) => m.role)).toEqual(["system", "user", "assistant", "tool", "assistant"])
    expectFeedBoundaries(r)
  })

  test("the model's own argument spelling is kept (rawArguments): the cache still equals the template", async () => {
    const call = '<think>\nr\n</think>\n\n<tool_call>\n{"name": "read_file", "arguments": {"path":"README.md",  "limit": 1}}\n</tool_call>'
    const r = await rig({ responses: [call, reply({ think: "t", text: "One line." }), reply({ think: "u", text: "Ok." })] })
    await r.agent.send("first line?")
    expect(await r.dump()).toContain('"arguments": {"path":"README.md",  "limit": 1}}')
    expect(await r.dump()).toBe(r.template())
    await r.agent.send("thanks")
    expect(await r.dump()).toBe(r.template())
  })

  test("the next question strips the previous reasoning with TRUNC + FEED", async () => {
    const r = await rig({
      responses: [
        reply({ think: "read it", calls: [{ name: "read_file", arguments: { path: "README.md" } }] }),
        reply({ think: "done", text: "It says hello." }),
        reply({ think: "short", text: "Hello." }),
      ],
    })
    await r.agent.send("what is in README?")
    await r.agent.send("one word?")
    const d = await r.dump()
    expect(d).not.toContain("read it")
    expect(d).not.toContain("<think>\ndone")
    expect(d).toBe(r.template())
    expect(r.engine.pos).toBe((await r.engine.tokenize(d)).length)
    expectFeedBoundaries(r)
  })

  test("reasoning is kept when re-reading would cost too much", async () => {
    const r = await rig({
      responses: [reply({ think: "plan", text: "A." }), reply({ think: "x", text: "B." })],
      config: { stripThinkingMaxRefeed: 0 },
    })
    await r.agent.send("q1")
    await r.agent.send("q2")
    expect(await r.dump()).toContain("<think>\nplan\n</think>")
  })

  test("/no_think: empty think block in the prompt and 0.7/0.8 sampling", async () => {
    const r = await rig({ responses: ["Sure."] })
    r.agent.think = false
    await r.agent.send("hi")
    expect(await r.dump()).toEndWith("<|im_start|>assistant\n<think>\n\n</think>\n\nSure.<|im_end|>\n")
    expect(r.genLines()).toEqual(["GEN 8192 0.7 0.8 0 2 151645 151643"])
  })

  test("/no_think: the empty think block is dropped from history on the next question", async () => {
    const r = await rig({ responses: ["Sure.", "Again."] })
    r.agent.think = false
    await r.agent.send("hi")
    await r.agent.send("more")
    expect(await r.dump()).toBe(r.template())
    expect(await r.dump()).toContain("<|im_start|>assistant\nSure.<|im_end|>\n")
  })

  test("several calls run in order and their results go in one user turn", async () => {
    const r = await rig({
      responses: [
        reply({ calls: [{ name: "list_dir", arguments: {} }, { name: "read_file", arguments: { path: "README.md", limit: 1 } }] }),
        "Two files.",
      ],
    })
    await r.agent.send("look around")
    const ends = r.events.filter((e) => e.type === "tool-end")
    expect(ends.length).toBe(2)
    expect(await r.dump()).toContain("<tool_response>\nREADME.md\n</tool_response>\n<tool_response>\n     1\t# demo\n(showing lines 1-1 of 2)\n</tool_response><|im_end|>")
  })

  test("invalid JSON goes back to the model as a tool error and the loop goes on", async () => {
    const r = await rig({ responses: ['<tool_call>\n{"name": "read_file", "arguments": {path: x}}\n</tool_call>', reply({ think: "f", text: "Sorry, fixed." })] })
    expect(await r.agent.send("read")).toBe("done")
    const tend = r.events.find((e) => e.type === "tool-end")!
    expect(tend).toMatchObject({ ok: false })
    expect((tend as { output: string }).output).toContain("invalid JSON in <tool_call>")
    expect(await r.dump()).toContain("<tool_response>\nError: invalid JSON")
    expect(await r.dump()).toBe(r.template())
  })

  test("invalid arguments are reported without asking the user", async () => {
    const r = await rig({ responses: [reply({ calls: [{ name: "write_file", arguments: { path: "out.txt" } }] }), "Oops."] })
    await r.agent.send("write")
    expect(r.asks).toEqual([])
    expect(r.events.find((e) => e.type === "tool-end")).toMatchObject({ ok: false, denied: false })
    expect((r.events.find((e) => e.type === "tool-end") as { output: string }).output).toContain('missing required argument "content"')
  })

  test("write_file asks with a diff preview; deny keeps the file untouched", async () => {
    const r = await rig({
      responses: [reply({ calls: [{ name: "write_file", arguments: { path: "out.txt", content: "x\n" } }] }), "Ok, I won't."],
      answer: () => "deny",
    })
    await r.agent.send("write it")
    expect(r.asks.length).toBe(1)
    expect(r.asks[0]).toMatchObject({ tool: "write_file", rule: "write_file", preview: { kind: "diff", path: "out.txt" } })
    expect(existsSync(join(r.dir, "out.txt"))).toBe(false)
    expect(r.events.find((e) => e.type === "tool-end")).toMatchObject({ ok: false, denied: true })
  })

  test("the permission request carries the preview note (line endings)", async () => {
    const r = await rig({
      responses: [reply({ calls: [{ name: "write_file", arguments: { path: "crlf.txt", content: "a\nb\n" } }] }), "Done."],
    })
    writeFileSync(join(r.dir, "crlf.txt"), "a\r\nb\r\n")
    await r.agent.send("rewrite")
    expect(r.asks[0]).toMatchObject({ note: "(line endings CRLF→LF)", preview: { kind: "diff", note: "(line endings CRLF→LF)" } })
    expect(readFileSync(join(r.dir, "crlf.txt"), "utf8")).toBe("a\nb\n")
  })

  test("the approved diff is binding: a file changed during the question is not overwritten", async () => {
    const r = await rig({
      responses: [reply({ calls: [{ name: "write_file", arguments: { path: "README.md", content: "new\n" } }] }), "I will read it again."],
      answer: () => {
        writeFileSync(join(r.dir, "README.md"), "changed meanwhile\n")
        return "once"
      },
    })
    expect(await r.agent.send("overwrite README")).toBe("done")
    expect(readFileSync(join(r.dir, "README.md"), "utf8")).toBe("changed meanwhile\n")
    const tend = r.events.find((e) => e.type === "tool-end") as { ok: boolean; output: string }
    expect(tend.ok).toBe(false)
    expect(tend.output).toContain("changed since it was approved")
    expect(await r.dump()).toContain("changed since it was approved")
  })

  test("allow for the session is remembered", async () => {
    const call = reply({ calls: [{ name: "bash", arguments: { command: "echo one > f.txt" } }] })
    const r = await rig({ responses: [call, "ok", call, "ok again"], answer: () => "session" })
    await r.agent.send("a")
    await r.agent.send("b")
    expect(r.asks.length).toBe(1)
    // un comando con redirección no se limita con un prefijo: la regla es el comando exacto
    expect(r.asks[0]!.rule).toBe("bash=echo one > f.txt")
    expect(readFileSync(join(r.dir, "f.txt"), "utf8")).toBe("one\n")
  })

  test("the env of an allow decision reaches the bash tool", async () => {
    class EnvPolicy extends PermissionPolicy {
      override check(tool: Tool, args: Args): Decision {
        if (tool.spec.name === "bash") return { kind: "allow", reason: "test", env: { CHIMP_T: "from-policy" } }
        return super.check(tool, args)
      }
    }
    const r = await rig({
      responses: [reply({ calls: [{ name: "bash", arguments: { command: 'echo "v=$CHIMP_T"' } }] }), "ok"],
      policy: (c, dir) => new EnvPolicy(c.permissions, dir),
    })
    await r.agent.send("env")
    expect(r.asks).toEqual([])
    expect(r.events.find((e) => e.type === "tool-end")).toMatchObject({ ok: true, output: "v=from-policy" })
  })

  test("Esc during generation: END int, the message is closed in the cache", async () => {
    const r = await rig({ responses: [reply({ think: "x".repeat(400), text: "never" })], tokDelayMs: 3 })
    const p = r.agent.send("go")
    for (let i = 0; i < 200 && !r.events.some((e) => e.type === "assistant-delta"); i++) await Bun.sleep(5)
    r.agent.interrupt()
    expect(await p).toBe("interrupted")
    const d = await r.dump()
    expect(d).toEndWith("<|im_end|>\n")
    expect(d).not.toContain("never")
    expect(r.agent.busy).toBe(false)
    expect(r.engine.pos).toBe((await r.engine.tokenize(d)).length)
  })

  test("an interrupted reasoning is stripped on the next question", async () => {
    const r = await rig({ responses: [reply({ think: "x".repeat(400), text: "never" }), reply({ think: "ok", text: "Fine." })], tokDelayMs: 3 })
    const p = r.agent.send("go")
    for (let i = 0; i < 200 && !r.events.some((e) => e.type === "assistant-delta"); i++) await Bun.sleep(5)
    r.agent.interrupt()
    expect(await p).toBe("interrupted")
    expect(await r.agent.send("again")).toBe("done")
    expect(await r.dump()).not.toContain("xxxx")
    expect(await r.dump()).toBe(r.template())
  })

  test("Esc while a permission is asked: the call is denied, the rest are skipped, the cache stays consistent", async () => {
    let r!: AgentRig
    r = await rig({
      responses: [
        reply({ calls: [{ name: "write_file", arguments: { path: "a.txt", content: "a" } }, { name: "read_file", arguments: { path: "README.md" } }] }),
        "never used",
      ],
      answer: () => {
        r.agent.interrupt()
        return "deny"
      },
    })
    expect(await r.agent.send("go")).toBe("interrupted")
    const ends = r.events.filter((e) => e.type === "tool-end") as { ok: boolean; output: string; denied: boolean }[]
    expect(ends.map((e) => e.ok)).toEqual([false, false])
    expect(ends[0]!.denied).toBe(true)
    expect(ends[1]!.output).toContain("interrupted")
    expect(existsSync(join(r.dir, "a.txt"))).toBe(false)
    expect(await r.dump()).toBe(r.template())
    expect(r.genLines().length).toBe(1)
  })

  test("/compact: summary, RESET, system + summary", async () => {
    const r = await rig({ responses: [reply({ think: "t", text: "Answer one." }), "The user asked one thing; I answered."] })
    await r.agent.send("first")
    await r.agent.compact()
    const c = r.events.find((e) => e.type === "compacted")!
    expect(c).toMatchObject({ summary: "The user asked one thing; I answered." })
    expect(r.agent.messages.map((m) => m.role)).toEqual(["system", "user", "assistant"])
    expect(r.agent.messages[2]).toMatchObject({ content: SUMMARY_ACK })
    expect(await r.dump()).toBe(r.templateForNext())
    expect(await r.dump()).toContain("Summary of the earlier conversation:\n\nThe user asked one thing; I answered.")
    expectFeedBoundaries(r)
  })

  test("a failed /compact (empty summary) leaves the conversation and the cache as they were", async () => {
    const r = await rig({ responses: [reply({ think: "t", text: "Answer one." }), "   "] })
    await r.agent.send("first")
    const before = await r.dump()
    await expect(r.agent.compact()).rejects.toThrow("empty summary")
    expect(await r.dump()).toBe(before)
    expect(r.agent.messages.map((m) => m.role)).toEqual(["system", "user", "assistant"])
    expect(r.agent.busy).toBe(false)
  })

  test("compact() while busy is refused", async () => {
    const r = await rig({ responses: [reply({ think: "x".repeat(200), text: "y" })], tokDelayMs: 3 })
    const p = r.agent.send("go")
    await expect(r.agent.compact()).rejects.toThrow("busy")
    await p
  })

  test("auto-compaction before a message that would pass 95%", async () => {
    const r = await rig({ responses: ["Summary here.", "Got it."], ctx: 6000, tools: [readFile], system: "S" })
    const before = r.engine.pos
    expect(before).toBeLessThan(1500)
    const big = "y".repeat(6000 * 0.95 - before - 200)
    await r.agent.send(big)
    const t = types(r)
    expect(t.indexOf("compacted")).toBeGreaterThanOrEqual(0)
    expect(t.indexOf("compacted")).toBeLessThan(t.indexOf("user"))
  })

  test("a huge tool output is cut to fit the context", async () => {
    const r = await rig({
      responses: [reply({ think: "r", calls: [{ name: "read_file", arguments: { path: "big.txt" } }] }), reply({ think: "s", text: "Read." })],
      ctx: 8000,
      tools: [readFile],
      system: "S",
      config: { toolOutputMaxChars: 100000 },
    })
    writeFileSync(join(r.dir, "big.txt"), "z".repeat(60) + "\n".repeat(1) + ("w".repeat(70) + "\n").repeat(300))
    expect(await r.agent.send("read big")).toBe("done")
    expect(await r.dump()).toContain("[output cut to fit the context]")
    expect(await r.dump()).toBe(r.template())
    expect(r.engine.pos).toBeLessThan(8000)
  })

  test("tool results that cannot fit even cut are carried into a compaction", async () => {
    const r = await rig({
      responses: [
        reply({ think: "r", calls: [{ name: "read_file", arguments: { path: "big.txt" } }] }),
        "Summary of the work.",
        reply({ think: "c", text: "Continuing." }),
      ],
      ctx: 3000,
      tools: [readFile],
      system: "S",
      config: { toolOutputMaxChars: 100000 },
    })
    writeFileSync(join(r.dir, "big.txt"), ("w".repeat(70) + "\n").repeat(300))
    // la pregunta cabe (sin compactar antes), pero tras la llamada ya no quedan 400 caracteres por resultado
    const userLen = Math.floor(3000 * 0.95) - 264 - r.engine.pos - 20
    expect(userLen).toBeGreaterThan(500)
    expect(await r.agent.send("x".repeat(userLen))).toBe("done")
    const t = types(r)
    expect(t.indexOf("compacted")).toBeGreaterThan(t.indexOf("tool-end"))
    expect(r.agent.messages.map((m) => m.role)).toEqual(["system", "user", "assistant"])
    expect(r.agent.messages[1]!.content).toContain("Results of the tool calls you made just before the compaction")
    expect(await r.dump()).toBe(r.template())
    expect(r.engine.pos).toBeLessThan(3000)
  })

  test("a long message is counted in pieces (a TOKS answer must fit in one protocol line)", async () => {
    const r = await rig({ responses: [reply({ think: "k", text: "Long." })], ctx: 65536 })
    const text = ("word ".repeat(15) + "\n").repeat(400) // ~30 KB: un solo TOKENIZE daría una línea TOKS > 64 KiB
    expect(await r.agent.send(text)).toBe("done")
    expect(r.engine.alive).toBe(true)
    expect(await r.dump()).toBe(r.template())
  })

  test("splitForTokenize: bounded pieces that join back, cut after newlines and outside <…>", () => {
    const text = "a".repeat(4995) + "<|im_end|>" + "b".repeat(5000) + "\n" + "😀".repeat(3000)
    const parts = splitForTokenize(text, 3000)
    expect(parts.join("")).toBe(text)
    for (const p of parts) {
      expect(new TextEncoder().encode(p).length).toBeLessThanOrEqual(3000)
      expect(p.includes("<|im_") && !p.includes("<|im_end|>")).toBe(false)
      const last = p.charCodeAt(p.length - 1)
      expect(last >= 0xd800 && last <= 0xdbff).toBe(false)
    }
    const lines = splitForTokenize(("x".repeat(100) + "\n").repeat(100), 3000)
    for (const p of lines.slice(0, -1)) expect(p.endsWith("\n")).toBe(true)
  })

  test("an engine crash ends the turn with an error notice", async () => {
    const r = await rig({ responses: ["abcdef"], crashOnGen: 1 })
    expect(await r.agent.send("x")).toBe("error")
    expect(r.events.find((e) => e.type === "notice")).toMatchObject({ level: "error" })
    expect((r.events.find((e) => e.type === "notice") as { text: string }).text).toContain("The engine stopped")
  })

  test("after a crash: setEngine + restore() bring the conversation back into a new engine", async () => {
    const r = await rig({ responses: [reply({ think: "a", text: "First." }), "abcdef"], crashOnGen: 2 })
    await r.agent.send("one")
    expect(await r.agent.send("two")).toBe("error")
    const fresh = await startFake({ responses: [reply({ think: "b", text: "Back." })], ctx: 32768 })
    extra.push(fresh)
    r.agent.setEngine(fresh)
    await r.agent.restore(r.agent.messages)
    expect(await fresh.dump()).toBe(r.template())
    expect(await r.agent.send("three")).toBe("done")
    expect(await fresh.dump()).toBe(r.template())
  })

  test("restore() re-feeds a saved conversation as the template", async () => {
    const r = await rig({ responses: [] })
    const saved: Msg[] = [
      { role: "system", content: "old system" },
      { role: "user", content: "q" },
      { role: "assistant", content: "a", reasoning: "r" },
    ]
    await r.agent.restore(saved)
    expect(r.agent.messages[0]).toEqual({ role: "system", content: "You are chimp." })
    expect(await r.dump()).toBe(r.template())
    expectFeedBoundaries(r)
  })

  test("restore() of a long conversation summarizes it instead of re-reading it", async () => {
    const r = await rig({ responses: ["Short summary."], config: { maxRefeedTokens: 50 } })
    await r.agent.restore([
      { role: "system", content: "old" },
      { role: "user", content: "q".repeat(100) },
      { role: "assistant", content: "a", reasoning: "" },
    ])
    expect(r.events.find((e) => e.type === "compacted")).toMatchObject({ summary: "Short summary." })
    expect(r.agent.messages.map((m) => m.role)).toEqual(["system", "user", "assistant"])
    expect(await r.dump()).toBe(r.templateForNext())
    expect(r.agent.busy).toBe(false)
  })

  test("clear() leaves only the system prompt", async () => {
    const r = await rig({ responses: ["x"] })
    await r.agent.send("hi")
    await r.agent.clear()
    expect(r.agent.messages.length).toBe(1)
    expect(await r.dump()).toBe(r.template())
  })
})
