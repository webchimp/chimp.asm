// Backlog B5: un Esc a media respuesta deja en la caché el turno tal como salió del GEN, y la plantilla lo escribe a su
// manera (contenido sin espacios en los bordes, una llamada sin cerrar cerrada, sin el bloque <think> vacío cuando hay
// llamadas…). La sesión local re-lee solo la cola que difiere: tras un Esc una cola chica entra en el momento y una más
// grande queda pendiente (la caché conserva el mensaje hasta el corte) y entra al inicio de la siguiente pregunta, que
// nunca re-lee la conversación.
//
// El Esc es determinista: el GEN del motor falso para tras `n` tokens (un token por byte) y termina como END int.
import { afterEach, describe, expect, test } from "bun:test"
import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import type { AgentEvent } from "../src/agent/events"
import { generationPrompt, renderConversation, renderUser } from "../src/agent/template"
import type { ChimpConfig } from "../src/config"
import { EngineError, type GenResult, type GenToken } from "../src/engine/client"
import { fakeTokenize, fakeTokenizeMarked } from "../src/engine/fake-tokenizer"
import type { GenParams } from "../src/engine/protocol"
import { createEgress } from "../src/net/egress"
import { SKIPPED_NOTE } from "../src/core/tool-runner"
import { CloudSession } from "../src/providers/cloud"
import { ESC_TAIL_MAX_TOKENS, localView } from "../src/providers/local"
import { OpenAICompatProvider } from "../src/providers/openai-compat"
import { openrouterProfile } from "../src/providers/profiles/openrouter"
import { checkKv, makeAgent, mtokenizeAll, reply, type AgentRig } from "./agent-helpers"
import { chunk, DONE, startFakeOpenAI } from "./fixtures/fake-openai"
import { pinnedRouter } from "./fixtures/pinned-router"
import { startFake, tempDir } from "./helpers"

let rigs: AgentRig[] = []
const extra: { quit(): Promise<void> }[] = []
async function rig(o: Parameters<typeof makeAgent>[0]) {
  const r = await makeAgent(o)
  rigs.push(r)
  return r
}
afterEach(async () => {
  for (const r of rigs) await r.engine.quit().catch(() => {})
  for (const e of extra.splice(0)) await e.quit().catch(() => {})
  rigs = []
})

/** Opciones internas del agente (el emisor de eventos). */
const opts = (r: AgentRig) => (r.agent as unknown as { o: { config: ChimpConfig; emit: (e: AgentEvent) => void } }).o
/** Llama a `fn` con cada evento, en el momento en que el agente lo emite. */
function onEvent(r: AgentRig, fn: (e: AgentEvent) => void) {
  const o = opts(r)
  const orig = o.emit
  o.emit = (e) => {
    orig(e)
    fn(e)
  }
}

/** Esc determinista: el siguiente GEN para tras `n` tokens, el usuario pulsa Esc y el GEN termina como END int. */
function escAfter(r: AgentRig, n: number) {
  const orig = r.engine.gen.bind(r.engine)
  let fired = false
  r.engine.gen = async (p: GenParams, cb?: (t: GenToken) => void): Promise<GenResult> => {
    if (fired) return orig(p, cb)
    fired = true
    const g = await orig({ ...p, max: n }, cb)
    r.agent.interrupt()
    return { ...g, reason: "int" }
  }
}

/** Al alimentar una carga que empieza con `prefix` (una vez), corre `fn` (que puede responder en lugar del motor). */
function onFeed(r: AgentRig, prefix: string, fn: (orig: (t: string) => Promise<unknown>, text: string) => Promise<unknown>) {
  const orig = r.engine.mfeed.bind(r.engine)
  let fired = false
  r.engine.mfeed = ((text: string) => {
    if (!fired && text.startsWith(prefix)) {
      fired = true
      return fn(orig, text)
    }
    return orig(text)
  }) as typeof r.engine.mfeed
  return () => fired
}

/** Tokens del motor falso hasta el final de `upTo` (incluido) en la respuesta guionizada `raw`. */
const tokensUpTo = (raw: string, upTo: string) => fakeTokenize(raw.slice(0, raw.indexOf(upTo) + upTo.length)).length

/** La caché es la plantilla de la conversación: el mismo texto y los mismos ids (MTOKENIZE de la forma para el motor). */
async function expectCacheIsTemplate(r: AgentRig) {
  expect(await r.dump()).toBe(r.template())
  expect(await r.dumpIds()).toEqual(await mtokenizeAll(r.engine, r.wireTemplate()))
  await checkKv(r.agent)
}

const isToolGroup = (f: string) => f.startsWith("\0<|im_start|>user\n\0<tool_response>")
const tok = (fs: string[]) => fs.reduce((n, f) => n + fakeTokenizeMarked(f).length, 0)
const posOf = (r: AgentRig) => r.engine.pos

/**
 * Corre la pregunta con el Esc y mide lo que se re-alimenta por la respuesta cortada: `atEsc`, lo alimentado después del
 * GEN (sin el cierre ni las notas de las llamadas omitidas). `next()` corre la siguiente pregunta y devuelve lo que se
 * alimentó antes de la pregunta misma (la cola pendiente, lo que siga y el razonamiento que se quita).
 */
async function escThenNext(r: AgentRig, n: number, send = "q-one first question") {
  let mark = -1
  onEvent(r, (e) => {
    if (e.type === "assistant-end" && mark < 0) mark = r.wireFeeds.length
  })
  escAfter(r, n)
  expect(await r.agent.send(send)).toBe("interrupted")
  const atEscFeeds = r.wireFeeds.slice(mark).filter((f) => !isToolGroup(f))
  await checkKv(r.agent)
  const m2 = r.wireFeeds.length
  const next = async () => {
    expect(await r.agent.send("next")).toBe("done")
    const q = r.wireFeeds.indexOf(renderUser("next", true), m2)
    expect(q).toBeGreaterThanOrEqual(m2)
    const feeds = r.wireFeeds.slice(m2, q)
    expect(feeds.join("")).not.toContain("q-one")
    return feeds
  }
  return { atEsc: tok(atEscFeeds), atEscFeeds, next }
}

describe("B5: Esc mid-answer, a small tail enters at once", () => {
  test("(a) trailing whitespace: only the closing is fed again; the next question only strips the reasoning", async () => {
    const raw = reply({ think: "plan", text: `Hello${" ".repeat(40)}world.` })
    const r = await rig({ responses: [raw, reply({ think: "k", text: "ok" })] })
    const m = await escThenNext(r, tokensUpTo(raw, "Hello   "))
    expect(r.agent.messages.at(-1)).toMatchObject({ role: "assistant", content: "Hello", reasoning: "plan" })
    await expectCacheIsTemplate(r)
    expect(m.atEscFeeds).toEqual(["\0<|im_end|>\n"])
    expect(m.atEsc).toBe(2)
    expect(await m.next()).toEqual(["\0<|im_start|>assistant\nHello\0<|im_end|>\n"])
    await expectCacheIsTemplate(r)
  })

  test("(b) a partial <tool_call>: it is closed in the cache like the template closes it", async () => {
    const raw = reply({ think: "r", calls: [{ name: "read_file", arguments: { path: "README.md", offset: 1 } }] })
    const r = await rig({ responses: [raw, reply({ think: "k", text: "ok" })] })
    const m = await escThenNext(r, tokensUpTo(raw, '"arguments": {"path"'))
    expect(r.agent.messages.map((x) => x.role)).toEqual(["system", "user", "assistant", "tool"])
    expect(r.agent.messages[3]).toMatchObject({ content: SKIPPED_NOTE, status: "skipped" })
    await expectCacheIsTemplate(r)
    // desde el último corte seguro (antes de " {"): la cola del JSON, el cierre de la llamada y el del turno
    expect(m.atEscFeeds).toEqual([' {"path"\n\0</tool_call>\0<|im_end|>\n'])
    expect(m.atEsc).toBe(12)
    await m.next()
    await expectCacheIsTemplate(r)
  })

  test("(d) Esc while reasoning: the open <think> is closed in the cache", async () => {
    const raw = reply({ think: "first step then second", text: "never" })
    const r = await rig({ responses: [raw, reply({ think: "k", text: "ok" })] })
    const m = await escThenNext(r, tokensUpTo(raw, "first step th"))
    expect(r.agent.messages.at(-1)).toMatchObject({ role: "assistant", content: "", reasoning: "first step th" })
    await expectCacheIsTemplate(r)
    expect(m.atEscFeeds).toEqual([" th\n\0</think>\n\n\0<|im_end|>\n"])
    expect(m.atEsc).toBe(9)
    expect(await m.next()).toEqual(["\0<|im_start|>assistant\n\0<|im_end|>\n"])
    await expectCacheIsTemplate(r)
  })

  test("a second Esc while a small tail enters does not stop it: the answer is kept and the cache is the template", async () => {
    const raw = reply({ think: "r", calls: [{ name: "read_file", arguments: { path: "README.md", offset: 1 } }] })
    const r = await rig({ responses: [raw, reply({ think: "k", text: "ok" })] })
    // el segundo Esc llega mientras se alimenta la cola: ERR INT, como el motor real; la cola se reintenta
    const fired = onFeed(r, ' {"path"', (_orig, _text) => {
      r.agent.interrupt()
      return Promise.reject(new EngineError("INT", []))
    })
    const m = await escThenNext(r, tokensUpTo(raw, '"arguments": {"path"'))
    expect(fired()).toBe(true)
    expect(r.agent.cacheValid).toBe(true)
    expect(r.agent.messages.map((x) => x.role)).toEqual(["system", "user", "assistant", "tool"])
    await expectCacheIsTemplate(r)
    await m.next()
    await expectCacheIsTemplate(r)
  })

  test("P1: a think-mode answer that never opened <think>: the empty block the template adds counts as reasoning to strip", async () => {
    const raw = `Hello${" ".repeat(30)}world.`
    const r = await rig({ responses: [raw, reply({ think: "k", text: "ok" })] })
    const m = await escThenNext(r, tokensUpTo(raw, "Hello  "))
    await expectCacheIsTemplate(r)
    expect(m.atEscFeeds).toEqual(["\0<think>\n\n\0</think>\n\nHello\0<|im_end|>\n"])
    expect(r.agent.thinkTokens[2]).toBe(fakeTokenizeMarked(generationPrompt(false, true).slice(generationPrompt(true, true).length)).length)
    expect(await m.next()).toEqual(["\0<|im_start|>assistant\nHello\0<|im_end|>\n"])
    await expectCacheIsTemplate(r)
  })
})

describe("B5: UTF-8 next to the cut", () => {
  test("an emoji cut in half (U+FFFD from the decoder) never counts as equal: the tail starts before it", async () => {
    const raw = reply({ think: "p", text: "Hola 😀 más" })
    const r = await rig({ responses: [raw, reply({ think: "k", text: "ok" })] })
    // dos de los cuatro bytes del emoji
    const m = await escThenNext(r, tokensUpTo(raw, "Hola ") + 2)
    expect(r.agent.messages.at(-1)).toMatchObject({ content: "Hola �" })
    await expectCacheIsTemplate(r)
    expect(m.atEscFeeds).toEqual([" �\0<|im_end|>\n"])
    await m.next()
    await expectCacheIsTemplate(r)
  })

  test("a cut right before a non-ASCII character is allowed (Spanish)", async () => {
    const raw = reply({ think: "pienso\n¿qué hago?", text: "never" })
    const r = await rig({ responses: [raw, reply({ think: "k", text: "ok" })] })
    const m = await escThenNext(r, tokensUpTo(raw, "pienso\n¿qu"))
    await expectCacheIsTemplate(r)
    expect(m.atEscFeeds).toEqual(["¿qu\n\0</think>\n\n\0<|im_end|>\n"])
    expect(m.atEsc).toBeLessThanOrEqual(ESC_TAIL_MAX_TOKENS)
  })

  test("a cut right before a non-ASCII character is allowed (CJK)", async () => {
    const raw = reply({ think: "第一步\n然后第二", text: "never" })
    const r = await rig({ responses: [raw, reply({ think: "k", text: "ok" })] })
    const m = await escThenNext(r, tokensUpTo(raw, "第一步\n然后"))
    await expectCacheIsTemplate(r)
    expect(m.atEscFeeds).toEqual(["然后\n\0</think>\n\n\0<|im_end|>\n"])
  })
})

describe("B5: a larger tail stays pending (the answer is never dropped from the cache)", () => {
  test("(c) /no_think with calls after Esc: chimp is free at once; the next question feeds only the call, in the template form", async () => {
    const raw = reply({ calls: [{ name: "read_file", arguments: { path: "README.md" } }] })
    const r = await rig({ responses: [raw, "ok"] })
    r.agent.think = false
    const m = await escThenNext(r, tokensUpTo(raw, '"arguments"'))
    expect(m.atEscFeeds).toEqual([])
    expect(r.agent.cacheValid).toBe(false)
    // la caché conserva el mensaje hasta lo que comparte con la plantilla ("<|im_start|>assistant\n")
    expect(await r.dump()).toEndWith("<|im_start|>user\nq-one first question<|im_end|>\n<|im_start|>assistant\n")
    // sin el aviso de "contexto incompleto": solo falta una cola
    expect(r.events.filter((e) => e.type === "notice" && /incomplete|read again/.test(e.text))).toEqual([])
    const e0 = r.events.length
    const feeds = await m.next()
    expect(feeds[0]).toBe('\0<tool_call>\n{"name": "read_file", "arguments"\n\0</tool_call>\0<|im_end|>\n')
    expect(feeds.slice(1).every(isToolGroup)).toBe(true)
    // la UI dice "reading" y ve el avance de la lectura (la cola y las notas, una sola lectura)
    const later = r.events.slice(e0)
    expect(later.some((e) => e.type === "status" && e.status === "reading")).toBe(true)
    const prog = later.filter((e) => e.type === "prefill-progress") as Extract<AgentEvent, { type: "prefill-progress" }>[]
    expect(prog.length).toBeGreaterThan(0)
    expect(new Set(prog.map((e) => e.total)).size).toBe(1)
    expect(prog.at(-1)!.done).toBe(prog.at(-1)!.total)
    await expectCacheIsTemplate(r)
  })

  test("Esc while the tail of a turn without Esc is fed: the answer stays up to the cut and the next question feeds the rest", async () => {
    const raw = reply({ calls: [{ name: "read_file", arguments: { path: "README.md" } }] })
    const r = await rig({ responses: [raw, "ok"] })
    r.agent.think = false
    let at = -1
    const fired = onFeed(r, "\0<tool_call>", () => {
      at = posOf(r)
      r.agent.interrupt()
      return Promise.reject(new EngineError("INT", []))
    })
    expect(await r.agent.send("q-one go")).toBe("interrupted")
    expect(fired()).toBe(true)
    expect(r.agent.messages.map((x) => x.role)).toEqual(["system", "user", "assistant", "tool"])
    expect(posOf(r)).toBe(at)
    await checkKv(r.agent)
    const m2 = r.wireFeeds.length
    expect(await r.agent.send("next")).toBe("done")
    const fed = r.wireFeeds.slice(m2, r.wireFeeds.indexOf(renderUser("next", true), m2))
    expect(fed[0]!.startsWith("\0<tool_call>")).toBe(true)
    expect(fed.join("")).not.toContain("q-one")
    await expectCacheIsTemplate(r)
  })

  test("an engine crash while the tail is fed: the answer stays in the conversation; a new engine reads it all", async () => {
    const raw = reply({ calls: [{ name: "read_file", arguments: { path: "README.md" } }] })
    const r = await rig({ responses: [raw, "ok"] })
    r.agent.think = false
    onFeed(r, "\0<tool_call>", async (orig, text) => {
      const proc = (r.engine as unknown as { proc: { kill(): void; exited: Promise<number> } }).proc
      proc.kill()
      await proc.exited
      return orig(text)
    })
    expect(await r.agent.send("q-one go")).toBe("error")
    expect(r.agent.messages.map((x) => x.role)).toEqual(["system", "user", "assistant", "tool"])
    const log = join(tempDir(), "fresh.log")
    writeFileSync(log, "")
    const fresh = await startFake({ responses: ["ok"], ctx: 32768, log })
    extra.push(fresh)
    r.agent.setEngine(fresh)
    expect(await r.agent.send("next")).toBe("done")
    expect(await fresh.dump()).toBe(r.template())
  })

  test("/undo of the turn with a pending tail: the cache goes back to the turn before", async () => {
    const raw = reply({ calls: [{ name: "read_file", arguments: { path: "README.md" } }] })
    const r = await rig({ responses: ["First.", raw, "ok"] })
    r.agent.think = false
    expect(await r.agent.send("one")).toBe("done")
    const q2 = r.agent.messages.length
    await escThenNext(r, tokensUpTo(raw, '"arguments"'), "q-two")
    expect(r.agent.cacheValid).toBe(false)
    await r.agent.session.truncateTo(q2)
    expect(r.agent.messages.length).toBe(q2)
    expect(await r.agent.send("next")).toBe("done")
    await expectCacheIsTemplate(r)
  })

  test("/undo of a later turn keeps the pending tail and feeds it next", async () => {
    const raw = reply({ calls: [{ name: "read_file", arguments: { path: "README.md" } }] })
    const r = await rig({ responses: [raw, "ok"] })
    r.agent.think = false
    await escThenNext(r, tokensUpTo(raw, '"arguments"'))
    // quita las notas de las llamadas omitidas (después del mensaje con la cola pendiente)
    await r.agent.session.truncateTo(3)
    expect(r.agent.messages.map((x) => x.role)).toEqual(["system", "user", "assistant"])
    const m2 = r.wireFeeds.length
    expect(await r.agent.send("next")).toBe("done")
    expect(r.wireFeeds[m2]!.startsWith("\0<tool_call>")).toBe(true)
    await expectCacheIsTemplate(r)
  })

  test("/no_think call too costly to re-read without <think>: the call is closed keeping the empty block, which stays as reasoning to strip", async () => {
    const raw = reply({ calls: [{ name: "read_file", arguments: { path: "README.md" } }] })
    const r = await rig({ responses: [raw, "ok"], config: { stripThinkingMaxRefeed: 20 } })
    r.agent.think = false
    const m = await escThenNext(r, tokensUpTo(raw, '"arguments"'))
    // la forma sin bloque costaría 39 tokens (> 20): con el bloque, solo desde antes de ' "arguments"'
    expect(m.atEscFeeds).toEqual([' "arguments"\n\0</tool_call>\0<|im_end|>\n'])
    expect(r.agent.cacheValid).toBe(true)
    expect(r.agent.thinkTokens[2]).toBe(fakeTokenizeMarked(generationPrompt(false, true).slice(generationPrompt(true, true).length)).length)
    // la caché es la plantilla salvo el bloque <think> vacío de ese turno (como un razonamiento caro de quitar)
    const block = "<|im_start|>assistant\n<think>\n\n</think>\n\n<tool_call>"
    const noBlock = "<|im_start|>assistant\n<tool_call>"
    expect((await r.dump()).replace(block, noBlock)).toBe(r.template())
    // quitar el bloque re-leería el turno entero (> 20): la siguiente pregunta no re-lee nada
    expect(await m.next()).toEqual([])
    expect((await r.dump()).replace(block, noBlock)).toBe(r.template())
    await checkKv(r.agent)
  })

  test("/no_think call cut by the limit (no Esc), too costly without <think>: closed keeping the block", async () => {
    const raw = reply({ calls: [{ name: "read_file", arguments: { path: "README.md" } }] })
    const r = await rig({ responses: [raw, "ok"], config: { stripThinkingMaxRefeed: 20, maxTokensPerTurn: tokensUpTo(raw, '"arguments"') } })
    r.agent.think = false
    let mark = -1
    onEvent(r, (e) => {
      if (e.type === "assistant-end" && mark < 0) mark = r.wireFeeds.length
    })
    expect(await r.agent.send("go")).toBe("done")
    expect(r.events.find((e) => e.type === "assistant-end")).toMatchObject({ reason: "limit" })
    expect(r.wireFeeds[mark]).toBe(' "arguments"\n\0</tool_call>\0<|im_end|>\n')
    const block = "<|im_start|>assistant\n<think>\n\n</think>\n\n<tool_call>"
    expect((await r.dump()).replace(block, "<|im_start|>assistant\n<tool_call>")).toBe(r.template())
    await checkKv(r.agent)
  })
})

describe("B5: a pending tail and other operations", () => {
  /** Un turno /no_think con una llamada cortada por Esc: la cola (39 tokens) queda pendiente. */
  async function pendingRig(responses: string[]) {
    const raw = reply({ calls: [{ name: "read_file", arguments: { path: "README.md" } }] })
    const r = await rig({ responses: [raw, ...responses] })
    r.agent.think = false
    await escThenNext(r, tokensUpTo(raw, '"arguments"'))
    expect(r.agent.cacheValid).toBe(false)
    // sin "cache inválida" para la interfaz: no dice "rebuilding the engine cache", solo "reading" al leer la cola
    expect(r.events.filter((e) => e.type === "cache")).toEqual([])
    return r
  }

  test("/clear with a pending tail: a new conversation, the cache is its template", async () => {
    const r = await pendingRig(["fresh"])
    await r.agent.clear()
    expect(r.agent.messages.length).toBe(1)
    await expectCacheIsTemplate(r)
    expect(await r.agent.send("again")).toBe("done")
    await expectCacheIsTemplate(r)
  })

  test("/compact with a pending tail: the tail is read first, then the summary replaces the conversation", async () => {
    const r = await pendingRig(["Summary of it.", "ok"])
    const m2 = r.wireFeeds.length
    await r.agent.compact()
    expect(r.wireFeeds[m2]).toBe('\0<tool_call>\n{"name": "read_file", "arguments"\n\0</tool_call>\0<|im_end|>\n')
    expect(r.events.find((e) => e.type === "compacted")).toMatchObject({ summary: "Summary of it." })
    expect(await r.agent.send("next")).toBe("done")
    await expectCacheIsTemplate(r)
  })

  test("back from the cloud with a pending tail: the local engine feeds the rest and only the new messages", async () => {
    const r = await pendingRig(["Local again."])
    const local = r.agent.session
    const server = startFakeOpenAI([{ kind: "sse", events: [chunk({ content: "Cloud answer." }, "stop"), DONE] }])
    try {
      const egress = createEgress({ level: () => "any", consent: async () => true, secretValues: () => [], webInLocal: false })
      const provider = new OpenAICompatProvider({ profile: openrouterProfile, key: "k".repeat(20), egress, level: () => "any", baseUrl: server.url })
      r.agent.useSession((h) => new CloudSession(h, { router: pinnedRouter(provider, "openrouter:m:free"), system: () => "C", maxTokens: 8192, outputLimit: () => ({ chars: 40000, lines: 2000 }) }))
      expect(await r.agent.send("cloud question")).toBe("done")
      r.agent.setSession(local)
      const m2 = r.wireFeeds.length
      expect(await r.agent.send("third")).toBe("done")
      const fed = r.wireFeeds.slice(m2)
      expect(fed[0]).toBe('\0<tool_call>\n{"name": "read_file", "arguments"\n\0</tool_call>\0<|im_end|>\n')
      expect(fed.join("")).not.toContain("q-one")
      expect(fed.join("")).toContain("Cloud answer.")
      expect(await r.dump()).toBe(renderConversation(localView(r.agent.messages), r.tools.specs(), { addGenerationPrompt: false, think: r.agent.think }))
      await checkKv(r.agent)
    } finally {
      server.stop()
    }
  })
})

describe("B5: without Esc", () => {
  test("normal answer: the cache is already the template; nothing is fed after the closing", async () => {
    const r = await rig({ responses: [reply({ think: "greet", text: "Hello!" })] })
    let mark = -1
    onEvent(r, (e) => {
      if (e.type === "assistant-end") mark = r.wireFeeds.length
    })
    const truncs = () => readFileSync(r.log, "utf8").split("\n").filter((l) => l.startsWith("TRUNC")).length
    const before = truncs()
    expect(await r.agent.send("hi")).toBe("done")
    expect(r.wireFeeds.slice(mark)).toEqual([])
    // solo el TRUNC que cambia el EOS generado por el cierre de la plantilla
    expect(truncs() - before).toBe(1)
    expect(r.wireFeeds.slice(-2)).toEqual([generationPrompt(true, true), "\0<|im_end|>\n"])
    await expectCacheIsTemplate(r)
  })

  test("normal answer ending in whitespace: only the closing is fed again", async () => {
    const r = await rig({ responses: [reply({ think: "t", text: "Done.  \n" })] })
    let mark = -1
    onEvent(r, (e) => {
      if (e.type === "assistant-end") mark = r.wireFeeds.length
    })
    expect(await r.agent.send("hi")).toBe("done")
    expect(r.wireFeeds.slice(mark)).toEqual(["\0<|im_end|>\n"])
    await expectCacheIsTemplate(r)
  })

  test("an answer cut by maxTokensPerTurn (reason limit) is matched like a cut by Esc", async () => {
    const raw = reply({ think: "t", text: `Hello${" ".repeat(20)}world.` })
    const r = await rig({ responses: [raw], config: { maxTokensPerTurn: tokensUpTo(raw, "Hello  ") } })
    let mark = -1
    onEvent(r, (e) => {
      if (e.type === "assistant-end") mark = r.wireFeeds.length
    })
    expect(await r.agent.send("hi")).toBe("done")
    expect(r.events.find((e) => e.type === "assistant-end")).toMatchObject({ reason: "limit" })
    expect(r.wireFeeds.slice(mark)).toEqual(["\0<|im_end|>\n"])
    await expectCacheIsTemplate(r)
  })
})
