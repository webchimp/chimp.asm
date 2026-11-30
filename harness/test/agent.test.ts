import { afterEach, describe, expect, test } from "bun:test"
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { SKIPPED_NOTE, splitForTokenize } from "../src/agent/agent"
import type { AgentEvent } from "../src/agent/events"
import { CONTINUE_TASK, SUMMARY_ACK, SUMMARY_REQUEST } from "../src/agent/prompt"
import { renderConversation, type Msg } from "../src/agent/template"
import type { ChimpConfig } from "../src/config"
import { EngineError, type EngineClient } from "../src/engine/client"
import { PermissionPolicy, type Decision } from "../src/permissions"
import { readFile } from "../src/tools/fs"
import type { Args, Tool } from "../src/tools/types"
import { checkKv, escOnFeed, escOnTokenize, makeAgent, reply, type AgentRig } from "./agent-helpers"
import { startFake, tempDir } from "./helpers"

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
    expect(r.agent.messages[3]).toMatchObject({ role: "tool", status: "ok" })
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
    expect(r.agent.messages.find((m) => m.role === "tool")).toMatchObject({ status: "denied" })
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
      // decide() es la decisión completa (asíncrona) que usa el agente
      override async decide(tool: Tool, args: Args): Promise<Decision> {
        if (tool.spec.name === "bash") return { kind: "allow", reason: "test", env: { CHIMP_T: "from-policy" } }
        return super.decide(tool, args)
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
    // la llamada que no corrió por el Esc se marca "omitida", no como error
    expect(ends[1]).toMatchObject({ skipped: true, denied: false })
    expect(r.agent.messages.filter((m) => m.role === "tool").map((m) => (m as { status?: string }).status)).toEqual(["denied", "skipped"])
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
    const r = await rig({
      responses: [reply({ think: "a", text: "First." }), "Summary here.", reply({ think: "g", text: "Got it." })],
      ctx: 6000,
      tools: [readFile],
      system: "S",
    })
    expect(r.engine.pos).toBeLessThan(1500)
    // hay algo que compactar (con solo el sistema no se compacta: ver "a fresh session…")
    await r.agent.send("f".repeat(1500))
    const big = "y".repeat(Math.floor(6000 * 0.95) - r.engine.pos - 264 + 50)
    expect(await r.agent.send(big)).toBe("done")
    const t = types(r)
    expect(t.indexOf("compacted")).toBeGreaterThanOrEqual(0)
    expect(t.indexOf("compacted")).toBeLessThan(t.lastIndexOf("user"))
    expect(await r.dump()).toBe(r.template())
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

  test("restore() re-feeds a saved conversation in the next-question form (no reasoning in history)", async () => {
    const r = await rig({ responses: [reply({ think: "n", text: "Next." })] })
    const saved: Msg[] = [
      { role: "system", content: "old system" },
      { role: "user", content: "q" },
      { role: "assistant", content: "a", reasoning: "LONG-REASONING" },
    ]
    await r.agent.restore(saved)
    expect(r.agent.messages[0]).toEqual({ role: "system", content: "You are chimp." })
    // restore() siempre va antes de una pregunta nueva: el razonamiento del último ciclo ya no se lee
    expect(await r.dump()).toBe(r.templateForNext())
    expect(await r.dump()).not.toContain("LONG-REASONING")
    expect(r.agent.thinkTokens).toEqual([0, 0, 0])
    expectFeedBoundaries(r)
    await checkKv(r.agent)
    // (A3) la siguiente pregunta deja la caché igual a la plantilla
    expect(await r.agent.send("next")).toBe("done")
    expect(await r.dump()).toBe(r.template())
    expect(await r.dump()).not.toContain("LONG-REASONING")
    await checkKv(r.agent)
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

/** Opciones internas del agente (para cambiar la configuración a media prueba). */
const opts = (r: AgentRig) => (r.agent as unknown as { o: { config: ChimpConfig; emit: (e: AgentEvent) => void } }).o
/** Llama a `fn` con cada evento, en el momento en que el agente lo emite (antes de seguir). */
function onEvent(r: AgentRig, fn: (e: AgentEvent) => void) {
  const o = opts(r)
  const orig = o.emit
  o.emit = (e) => {
    orig(e)
    fn(e)
  }
}
const notices = (r: AgentRig) => r.events.filter((e) => e.type === "notice").map((e) => (e as { text: string }).text)
const roles = (r: AgentRig) => r.agent.messages.map((m) => m.role)

describe("Fix round 1: Esc, rollback, room to answer, kept conversation", () => {
  // ---------- I-1: Esc mientras el turno se prepara ----------

  test("(A1) Esc while the turn is preparing: no GEN runs and the cache is unchanged", async () => {
    const r = await rig({ responses: [reply({ think: "y".repeat(300), text: "Full answer." })], tokDelayMs: 2 })
    const before = await r.dump()
    let fired = false
    onEvent(r, (e) => {
      if (!fired && e.type === "status" && e.status === "reading") {
        fired = true
        r.agent.interrupt()
      }
    })
    expect(await r.agent.send("hi")).toBe("interrupted")
    expect(r.genLines()).toEqual([])
    expect(r.events.some((e) => e.type === "assistant-start")).toBe(false)
    expect(await r.dump()).toBe(before)
    expect(roles(r)).toEqual(["system"])
    expect(r.agent.cacheValid).toBe(true)
    await checkKv(r.agent)
  })

  test("Esc during the TOKENIZE of the message: no GEN, nothing appended", async () => {
    const r = await rig({ responses: [reply({ think: "y", text: "never" }), reply({ think: "k", text: "ok" })] })
    escOnTokenize(r, (t) => t.includes("question-xyz"))
    expect(await r.agent.send("question-xyz")).toBe("interrupted")
    expect(r.genLines()).toEqual([])
    expect(roles(r)).toEqual(["system"])
    expect(await r.dump()).toBe(r.template())
    expect(await r.agent.send("again")).toBe("done")
    expect(await r.dump()).toBe(r.template())
  })

  test("Esc during the reasoning strip: interrupted, the conversation is kept and the cache rebuilt next time", async () => {
    const r = await rig({ responses: [reply({ think: "aaa", text: "Hello." }), reply({ think: "b", text: "Again." })] })
    await r.agent.send("q1")
    escOnFeed(r, (t) => t === "<|im_start|>assistant\nHello.<|im_end|>\n")
    expect(await r.agent.send("q2")).toBe("interrupted")
    expect(r.genLines().length).toBe(1)
    expect(roles(r)).toEqual(["system", "user", "assistant"])
    expect(r.agent.cacheValid).toBe(false)
    expect(r.events.filter((e) => e.type === "cache")).toEqual([{ type: "cache", valid: false }])
    expect(notices(r).some((t) => t.includes("will be read again before the next message"))).toBe(true)
    await checkKv(r.agent)
    expect(await r.agent.send("q3")).toBe("done")
    expect(r.agent.cacheValid).toBe(true)
    expect(r.events.filter((e) => e.type === "cache")).toEqual([
      { type: "cache", valid: false },
      { type: "cache", valid: true },
    ])
    expect(roles(r)).toEqual(["system", "user", "assistant", "user", "assistant"])
    expect(await r.dump()).toBe(r.template())
    expect(await r.dump()).not.toContain("aaa")
    await checkKv(r.agent)
  })

  // ---------- I-2 / M-2: espacio para responder ----------

  test("(A5) a tool loop whose next answer would overflow: rolled back, compacted, answered again", async () => {
    const r = await rig({
      responses: [
        reply({ think: "r", calls: [{ name: "read_file", arguments: { path: "big.txt" } }] }),
        reply({ think: "t".repeat(2500), text: "Done." }),
        "Summary.",
        reply({ think: "g", text: "Going on." }),
      ],
      ctx: 6000,
      tools: [readFile],
      system: "S",
      config: { toolOutputMaxChars: 100000 },
    })
    writeFileSync(join(r.dir, "big.txt"), ("w".repeat(70) + "\n").repeat(200))
    expect(await r.agent.send("read big")).toBe("done")
    expect(r.events.some((e) => e.type === "assistant-discard")).toBe(true)
    expect(notices(r).some((t) => t.includes("compacting the conversation and answering again"))).toBe(true)
    expect(r.events.find((e) => e.type === "compacted")).toMatchObject({ summary: "Summary." })
    expect(roles(r)).toEqual(["system", "user", "assistant"])
    expect(r.agent.messages[1]!.content).toEndWith(CONTINUE_TASK)
    expect(r.agent.messages[2]).toMatchObject({ content: "Going on." })
    expect(await r.dump()).toBe(r.template())
    await checkKv(r.agent)
  })

  test("a tool loop compacts before the next GEN when the free room is below the generation reserve", async () => {
    let r!: AgentRig
    r = await rig({
      responses: [
        reply({ think: "r", calls: [{ name: "read_file", arguments: { path: "big.txt" } }] }),
        "Summary of the reading.",
        reply({ think: "g", text: "Done." }),
      ],
      ctx: 10000,
      tools: [readFile],
      system: "S",
      // reserva chica mientras entran los resultados; luego la normal (2500 = 25 % de 10000)
      config: { toolOutputMaxChars: 100000, maxTokensPerTurn: 300 },
    })
    // ~7800 tokens del motor falso: caben enteros con la reserva chica y dejan menos de 2500 libres
    writeFileSync(join(r.dir, "big.txt"), ("w".repeat(70) + "\n").repeat(100))
    let freeAfterResults = 0
    onEvent(r, (e) => {
      if (e.type === "context" && freeAfterResults === 0 && r.agent.messages.at(-1)?.role === "tool") {
        freeAfterResults = e.ctx - e.pos
        opts(r).config.maxTokensPerTurn = 8192
      }
    })
    expect(await r.agent.send("read big")).toBe("done")
    expect(freeAfterResults).toBeGreaterThan(0)
    expect(freeAfterResults).toBeLessThan(2500)
    const t = types(r)
    expect(t.indexOf("compacted")).toBeGreaterThan(t.indexOf("tool-end"))
    expect(t.indexOf("compacted")).toBeLessThan(t.lastIndexOf("assistant-start"))
    expect(t).not.toContain("assistant-discard")
    expect(roles(r)).toEqual(["system", "user", "assistant"])
    expect(r.agent.messages[1]!.content).toContain("Summary of the reading.")
    expect(r.agent.messages[1]!.content).toEndWith(CONTINUE_TASK)
    expect(await r.dump()).toBe(r.template())
    await checkKv(r.agent)
  })

  test("a first answer that overflows with history before it: the question is kept, the rest compacted", async () => {
    const r = await rig({
      responses: [reply({ think: "a", text: "First." }), reply({ think: "x".repeat(5000) }), "Summary.", reply({ think: "k", text: "ok" })],
      ctx: 4000,
      tools: [readFile],
      system: "S",
    })
    await r.agent.send("one")
    expect(await r.agent.send("two")).toBe("done")
    expect(r.events.some((e) => e.type === "assistant-discard")).toBe(true)
    expect(roles(r)).toEqual(["system", "user", "assistant", "user", "assistant"])
    expect(r.agent.messages[2]).toMatchObject({ content: SUMMARY_ACK })
    expect(r.agent.messages[3]).toMatchObject({ content: "two" })
    expect(await r.dump()).toBe(r.template())
    await checkKv(r.agent)
  })

  test("(A6) an answer that fills the context with nothing to compact: kept, closed, clear error", async () => {
    const r = await rig({
      responses: [reply({ think: "x".repeat(5000), text: "never" }), reply({ think: "k", text: "ok" })],
      ctx: 4000,
      tools: [readFile],
      system: "S",
    })
    expect(await r.agent.send("hi")).toBe("error")
    expect(roles(r)).toEqual(["system", "user", "assistant"])
    expect(r.events.find((e) => e.type === "assistant-end")).toMatchObject({ reason: "ctx" })
    expect(notices(r).some((t) => t.startsWith("The context filled up during the answer (it was cut after"))).toBe(true)
    expect(r.engine.pos).toBeLessThanOrEqual(4000)
    expect(await r.dump()).toEndWith("<|im_end|>\n")
    await checkKv(r.agent)
    // la siguiente pregunta quita el razonamiento cortado y sigue
    expect(await r.agent.send("again")).toBe("done")
    expect(await r.dump()).toBe(r.template())
    await checkKv(r.agent)
  })

  // ---------- I-3: la conversación nunca se pierde ----------

  test("Esc during a compaction from the transcript keeps the conversation and rebuilds it next time", async () => {
    const r = await rig({ responses: [reply({ think: "a", text: "A1." }), reply({ think: "b", text: "B1." }), reply({ think: "c", text: "After." })] })
    await r.agent.send("q1")
    await r.agent.send("q2")
    const kept = structuredClone(r.agent.messages)
    escOnFeed(r, (t) => t.includes("<conversation>"))
    await r.agent.compact(undefined, { fromTranscript: true })
    expect(notices(r)).toContain("Compaction interrupted.")
    expect(r.agent.messages).toEqual(kept)
    expect(r.agent.cacheValid).toBe(false)
    expect(r.events.some((e) => e.type === "cache" && !e.valid)).toBe(true)
    expect(r.events.some((e) => e.type === "compacted")).toBe(false)
    expect(r.agent.busy).toBe(false)
    expect(await r.agent.send("q3")).toBe("done")
    expect(r.agent.cacheValid).toBe(true)
    expect(roles(r)).toEqual(["system", "user", "assistant", "user", "assistant", "user", "assistant"])
    expect(await r.dump()).toBe(r.template())
    await checkKv(r.agent)
  })

  test("Esc during an in-place /compact leaves the conversation and the cache as they were", async () => {
    const r = await rig({ responses: [reply({ think: "a", text: "A1." }), "never used"] })
    await r.agent.send("q1")
    const before = await r.dump()
    escOnFeed(r, (t) => t.includes(SUMMARY_REQUEST.slice(0, 30)))
    await r.agent.compact()
    expect(notices(r)).toContain("Compaction interrupted.")
    expect(r.agent.cacheValid).toBe(true)
    expect(await r.dump()).toBe(before)
    expect(roles(r)).toEqual(["system", "user", "assistant"])
    expect(r.genLines().length).toBe(1)
  })

  test("Esc during restore() keeps the restored messages; the next message reads them", async () => {
    const r = await rig({ responses: [reply({ think: "k", text: "ok" })] })
    escOnFeed(r, (t) => t.includes("restored-a"))
    await r.agent.restore([
      { role: "system", content: "old" },
      { role: "user", content: "restored-q" },
      { role: "assistant", content: "restored-a", reasoning: "r" },
    ])
    expect(roles(r)).toEqual(["system", "user", "assistant"])
    expect(r.agent.messages[2]).toMatchObject({ content: "restored-a" })
    expect(r.agent.cacheValid).toBe(false)
    await checkKv(r.agent)
    expect(await r.agent.send("next")).toBe("done")
    expect(await r.dump()).toBe(r.template())
    expect(await r.dump()).toContain("restored-a")
    await checkKv(r.agent)
  })

  // ---------- I-5: un GEN fallido se deshace ----------

  test("(A2) a UI callback that throws mid-GEN: the assistant turn is rolled back", async () => {
    const r = await rig({ responses: [reply({ think: "abc", text: "Hello." }), reply({ think: "d", text: "Two." })] })
    let thrown = false
    onEvent(r, (e) => {
      if (!thrown && e.type === "assistant-delta") {
        thrown = true
        throw new Error("UI render failed")
      }
    })
    expect(await r.agent.send("hi")).toBe("error")
    expect(notices(r)).toContain("UI render failed")
    expect(r.events.some((e) => e.type === "assistant-discard")).toBe(true)
    expect(roles(r)).toEqual(["system", "user"])
    expect(await r.dump()).toBe(r.template())
    await checkKv(r.agent)
    expect(await r.agent.send("again")).toBe("done")
    expect(await r.dump()).toBe(r.template())
    await checkKv(r.agent)
  })

  test("a GEN answered with ERR: the generation prompt is rolled back", async () => {
    const r = await rig({ responses: [reply({ think: "k", text: "ok" })] })
    const orig = r.engine.gen.bind(r.engine)
    let once = true
    r.engine.gen = (p, cb) => {
      if (once) {
        once = false
        return Promise.reject(new EngineError("ARG", []))
      }
      return orig(p, cb)
    }
    expect(await r.agent.send("hi")).toBe("error")
    expect(roles(r)).toEqual(["system", "user"])
    expect(await r.dump()).toBe(r.template())
    expect(await r.agent.send("again")).toBe("done")
    expect(await r.dump()).toBe(r.template())
  })

  // ---------- menores ----------

  test("(A4, M-1) /no_think tool loop: the empty think block of the call turn is dropped right away", async () => {
    const r = await rig({ responses: [reply({ calls: [{ name: "read_file", arguments: { path: "README.md" } }] }), "It says hello."] })
    r.agent.think = false
    expect(await r.agent.send("read")).toBe("done")
    expect(await r.dump()).toBe(r.template())
    expect(await r.dump()).toContain("<|im_start|>assistant\n<tool_call>")
    await checkKv(r.agent)
  })

  test("(A11, M-3) a fresh session with a message just over 95% that fits: accepted without compacting", async () => {
    const r = await rig({ responses: ["Nothing to compact here.", reply({ think: "k", text: "ok" })], ctx: 6000, tools: [readFile], system: "S" })
    const big = "y".repeat(Math.floor(6000 * 0.95) - r.engine.pos - 200)
    expect(await r.agent.send(big)).toBe("done")
    expect(r.events.some((e) => e.type === "compacted")).toBe(false)
    expect(r.genLines().length).toBe(1)
    expect(roles(r)).toEqual(["system", "user", "assistant"])
  })

  test("(M-3) /compact with only the system prompt does nothing", async () => {
    const r = await rig({ responses: ["never"] })
    await r.agent.compact()
    expect(notices(r)).toContain("Nothing to compact yet.")
    expect(r.genLines()).toEqual([])
    expect(r.events.some((e) => e.type === "compacted")).toBe(false)
    expect(await r.dump()).toBe(r.template())
  })

  test("(M-4) tool-end durationMs excludes the permission wait (reported as waitMs)", async () => {
    const r = await rig({
      responses: [reply({ calls: [{ name: "write_file", arguments: { path: "w.txt", content: "x\n" } }] }), "Written."],
      answer: async () => {
        await Bun.sleep(300)
        return "once" as const
      },
    })
    await r.agent.send("write")
    const tend = r.events.find((e) => e.type === "tool-end") as { ok: boolean; durationMs: number; waitMs?: number }
    expect(tend.ok).toBe(true)
    expect(tend.durationMs).toBeLessThan(250)
    expect(tend.waitMs!).toBeGreaterThanOrEqual(250)
  })

  test("(M-5) Esc after a complete <tool_call>: the call is answered as skipped, cache == template", async () => {
    let r!: AgentRig
    r = await rig({
      responses: [reply({ think: "r", calls: [{ name: "write_file", arguments: { path: "never.txt", content: "x" } }] }), reply({ think: "k", text: "ok" })],
      tokDelayMs: 3,
    })
    let fired = false
    onEvent(r, (e) => {
      if (!fired && e.type === "assistant-delta" && e.raw.includes("</tool_call>")) {
        fired = true
        r.agent.interrupt()
      }
    })
    expect(await r.agent.send("go")).toBe("interrupted")
    expect(r.asks).toEqual([])
    expect(existsSync(join(r.dir, "never.txt"))).toBe(false)
    expect(r.events.find((e) => e.type === "tool-end")).toMatchObject({ ok: false, denied: false, skipped: true, output: SKIPPED_NOTE })
    expect(roles(r)).toEqual(["system", "user", "assistant", "tool"])
    expect(r.agent.messages[3]).toMatchObject({ content: SKIPPED_NOTE, status: "skipped" })
    expect(await r.dump()).toBe(r.template())
    await checkKv(r.agent)
    expect(await r.agent.send("next")).toBe("done")
    expect(await r.dump()).toBe(r.template())
  })

  test("(M-6) send() after setEngine() without restore(): loads the special ids and re-reads the conversation", async () => {
    const r = await rig({ responses: [reply({ think: "a", text: "First." })] })
    await r.agent.send("one")
    const log = join(tempDir(), "fresh.log")
    writeFileSync(log, "")
    const fresh = await startFake({ responses: [reply({ think: "b", text: "Back." })], ctx: 32768, log })
    extra.push(fresh)
    r.agent.setEngine(fresh)
    expect(await r.agent.send("two")).toBe("done")
    expect(readFileSync(log, "utf8").split("\n").filter((l) => l.startsWith("GEN "))).toEqual(["GEN 8192 0.6 0.95 0 2 151645 151643"])
    expect(await fresh.dump()).toBe(r.template())
    await checkKv(r.agent)
  })

  test("(M-7) init() and clear() hold busy while they run", async () => {
    const r = await rig({ responses: [] })
    const p = r.agent.clear()
    expect(r.agent.busy).toBe(true)
    await expect(r.agent.send("x")).rejects.toThrow("busy")
    await p
    expect(r.agent.busy).toBe(false)
    const q = r.agent.init()
    expect(r.agent.busy).toBe(true)
    await q
    expect(r.agent.busy).toBe(false)
    expect(await r.dump()).toBe(r.template())
  })

  test("(M-8) Esc cancels a pending permission prompt through its AbortSignal", async () => {
    const r = await rig({
      responses: [reply({ calls: [{ name: "write_file", arguments: { path: "p.txt", content: "x" } }] }), "never used"],
      answer: () => new Promise(() => {}), // la UI nunca contesta
    })
    const p = r.agent.send("write")
    for (let i = 0; i < 400 && r.asks.length === 0; i++) await Bun.sleep(5)
    expect(r.signals[0]!.aborted).toBe(false)
    r.agent.interrupt()
    expect(await p).toBe("interrupted")
    expect(r.signals[0]!.aborted).toBe(true)
    expect(existsSync(join(r.dir, "p.txt"))).toBe(false)
    expect(r.events.find((e) => e.type === "tool-end")).toMatchObject({ ok: false, denied: true })
    expect(await r.dump()).toBe(r.template())
    expect(r.genLines().length).toBe(1)
  })

  test("tool messages carry a status; the template ignores it", () => {
    const base: Msg[] = [
      { role: "system", content: "S" },
      { role: "user", content: "q" },
      { role: "assistant", content: "", reasoning: "", toolCalls: [{ name: "read_file", arguments: { path: "a" } }, { name: "bash", arguments: { command: "x" } }] },
      { role: "tool", content: "r1" },
      { role: "tool", content: "r2" },
    ]
    const withStatus: Msg[] = base.map((m, i) => (i === 3 ? { ...m, status: "ok" } : i === 4 ? { ...m, status: "denied" } : m)) as Msg[]
    for (const think of [true, false])
      expect(renderConversation(withStatus, [], { addGenerationPrompt: true, think })).toBe(renderConversation(base, [], { addGenerationPrompt: true, think }))
  })

  // ---------- puertos de las demás pruebas de la revisión ----------

  test("(A7) Esc during the tool-results FEED: short results fed, kvStart consistent, next turn ok", async () => {
    const r = await rig({ responses: [reply({ think: "r", calls: [{ name: "read_file", arguments: { path: "README.md" } }] }), reply({ think: "k", text: "ok" })] })
    escOnFeed(r, (t) => t.includes("<tool_response>\n     1\t# demo"))
    expect(await r.agent.send("read")).toBe("interrupted")
    expect(await r.dump()).toBe(r.template())
    expect(await r.dump()).toContain("interrupted by the user before this result was read")
    await checkKv(r.agent)
    expect(await r.agent.send("again")).toBe("done")
    expect(await r.dump()).toBe(r.template())
    await checkKv(r.agent)
  })

  test("(A8) Esc during the user-message FEED: nothing appended, cache unchanged", async () => {
    const r = await rig({ responses: [reply({ think: "k", text: "ok" })] })
    const before = await r.dump()
    escOnFeed(r, (t) => t.startsWith("<|im_start|>user\nzzz"))
    expect(await r.agent.send("z".repeat(3000))).toBe("interrupted")
    expect(await r.dump()).toBe(before)
    expect(roles(r)).toEqual(["system"])
    expect(await r.agent.send("short")).toBe("done")
    expect(await r.dump()).toBe(r.template())
    await checkKv(r.agent)
  })

  test("(A9) invalid JSON forever is bounded by maxToolSteps", async () => {
    const bad = "<think>\nx\n</think>\n\n<tool_call>\n{bad json\n</tool_call>"
    const r = await rig({ responses: [bad, bad, bad, bad, bad], config: { maxToolSteps: 3 } })
    expect(await r.agent.send("go")).toBe("limit")
    expect(r.genLines().length).toBe(3)
    expect(await r.dump()).toBe(r.template())
    await checkKv(r.agent)
  })

  test("(A10) multi-turn with tools and strips: every kvStart points at <|im_start|>", async () => {
    const r = await rig({
      responses: [
        reply({ think: "a", calls: [{ name: "read_file", arguments: { path: "README.md" } }, { name: "read_file", arguments: { path: "README.md" } }] }),
        reply({ think: "b", text: "Two reads." }),
        reply({ think: "c", calls: [{ name: "read_file", arguments: { path: "README.md" } }] }),
        reply({ think: "d", text: "Again." }),
        reply({ think: "e", text: "Bye." }),
      ],
    })
    for (const q of ["one", "two", "three"]) {
      expect(await r.agent.send(q)).toBe("done")
      await checkKv(r.agent)
      expect(await r.dump()).toBe(r.template())
    }
  })
})
