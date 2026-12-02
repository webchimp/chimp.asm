// Backlog B5: un Esc a media respuesta deja en la caché el turno tal como salió del GEN, y la plantilla lo escribe a su
// manera (contenido sin espacios en los bordes, una llamada sin cerrar cerrada, sin el bloque <think> vacío cuando hay
// llamadas…). La sesión local re-lee solo la cola que difiere, así la caché es la plantilla mientras esa respuesta sigue
// después de la última pregunta, y la siguiente pregunta no re-lee la conversación.
//
// El Esc es determinista: el GEN del motor falso para tras `n` tokens (un token por byte) y termina como END int.
import { afterEach, describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import type { AgentEvent } from "../src/agent/events"
import { generationPrompt, renderUser } from "../src/agent/template"
import type { ChimpConfig } from "../src/config"
import { EngineError, type GenResult, type GenToken } from "../src/engine/client"
import { fakeTokenize, fakeTokenizeMarked } from "../src/engine/fake-tokenizer"
import type { GenParams } from "../src/engine/protocol"
import { SKIPPED_NOTE } from "../src/core/tool-runner"
import { checkKv, makeAgent, mtokenizeAll, reply, type AgentRig } from "./agent-helpers"

let rigs: AgentRig[] = []
async function rig(o: Parameters<typeof makeAgent>[0]) {
  const r = await makeAgent(o)
  rigs.push(r)
  return r
}
afterEach(async () => {
  for (const r of rigs) await r.engine.quit()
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

/**
 * Corre la pregunta con el Esc y la siguiente, y mide lo que se re-alimenta por la respuesta cortada: `atEsc`, lo
 * alimentado después del GEN (sin el cierre ni las notas de las llamadas omitidas); `atNext`, lo alimentado por la
 * siguiente pregunta antes de la pregunta misma. `nextFeeds` son esas cargas.
 */
async function escThenNext(r: AgentRig, n: number) {
  let mark = -1
  onEvent(r, (e) => {
    if (e.type === "assistant-end" && mark < 0) mark = r.wireFeeds.length
  })
  escAfter(r, n)
  expect(await r.agent.send("q-one first question")).toBe("interrupted")
  const atEscFeeds = r.wireFeeds.slice(mark).filter((f) => !isToolGroup(f))
  const afterEsc = { dump: await r.dump(), template: r.template(), ids: await r.dumpIds(), wire: await mtokenizeAll(r.engine, r.wireTemplate()) }
  await checkKv(r.agent)
  const m2 = r.wireFeeds.length
  const next = async () => {
    expect(await r.agent.send("next")).toBe("done")
    const q = r.wireFeeds.indexOf(renderUser("next", true), m2)
    expect(q).toBeGreaterThanOrEqual(m2)
    return r.wireFeeds.slice(m2, q)
  }
  return { atEsc: tok(atEscFeeds), atEscFeeds, afterEsc, next }
}

describe("B5: Esc mid-answer leaves the cache equal to the template, re-reading only the tail", () => {
  test("(a) trailing whitespace: only the closing is fed again; the next question reads no history", async () => {
    const raw = reply({ think: "plan", text: `Hello${" ".repeat(40)}world.` })
    const r = await rig({ responses: [raw, reply({ think: "k", text: "ok" })] })
    const m = await escThenNext(r, tokensUpTo(raw, "Hello   "))
    expect(r.agent.messages.at(-1)).toMatchObject({ role: "assistant", content: "Hello", reasoning: "plan" })
    expect(m.afterEsc.dump).toBe(m.afterEsc.template)
    expect(m.afterEsc.ids).toEqual(m.afterEsc.wire)
    expect(m.atEscFeeds).toEqual(["\0<|im_end|>\n"])
    expect(m.atEsc).toBe(2)
    const nextFeeds = await m.next()
    // la siguiente pregunta solo quita el razonamiento del turno cortado (como en cualquier turno)
    expect(nextFeeds).toEqual(["\0<|im_start|>assistant\nHello\0<|im_end|>\n"])
    await expectCacheIsTemplate(r)
  })

  test("(b) a partial <tool_call>: it is closed in the cache like the template closes it", async () => {
    const raw = reply({ think: "r", calls: [{ name: "read_file", arguments: { path: "README.md", offset: 1 } }] })
    const r = await rig({ responses: [raw, reply({ think: "k", text: "ok" })] })
    const m = await escThenNext(r, tokensUpTo(raw, '"arguments": {"path"'))
    expect(r.agent.messages.map((x) => x.role)).toEqual(["system", "user", "assistant", "tool"])
    expect(r.agent.messages[3]).toMatchObject({ content: SKIPPED_NOTE, status: "skipped" })
    expect(m.afterEsc.dump).toBe(m.afterEsc.template)
    expect(m.afterEsc.ids).toEqual(m.afterEsc.wire)
    // desde el último corte seguro (antes de " {"): la cola del JSON, el cierre de la llamada y el del turno
    expect(m.atEscFeeds).toEqual([' {"path"\n\0</tool_call>\0<|im_end|>\n'])
    expect(m.atEsc).toBe(12)
    const nextFeeds = await m.next()
    expect(nextFeeds.join("")).not.toContain("q-one")
    await expectCacheIsTemplate(r)
  })

  test("(c) /no_think with calls: the empty <think></think> leaves the cache now, so the next question re-reads nothing", async () => {
    const raw = reply({ calls: [{ name: "read_file", arguments: { path: "README.md" } }] })
    const r = await rig({ responses: [raw, "ok"] })
    r.agent.think = false
    const m = await escThenNext(r, tokensUpTo(raw, '"arguments"'))
    expect(m.afterEsc.dump).toBe(m.afterEsc.template)
    expect(m.afterEsc.ids).toEqual(m.afterEsc.wire)
    expect(m.afterEsc.dump).not.toContain("<think>")
    // desde el final de "<|im_start|>assistant\n" (lo único que el turno comparte con la plantilla)
    expect(m.atEscFeeds).toEqual(['\0<tool_call>\n{"name": "read_file", "arguments"\n\0</tool_call>\0<|im_end|>\n'])
    expect(m.atEsc).toBe(39)
    expect(await m.next()).toEqual([])
    await expectCacheIsTemplate(r)
  })

  test("(d) Esc while reasoning: the open <think> is closed in the cache", async () => {
    const raw = reply({ think: "first step then second", text: "never" })
    const r = await rig({ responses: [raw, reply({ think: "k", text: "ok" })] })
    const m = await escThenNext(r, tokensUpTo(raw, "first step th"))
    expect(r.agent.messages.at(-1)).toMatchObject({ role: "assistant", content: "", reasoning: "first step th" })
    expect(m.afterEsc.dump).toBe(m.afterEsc.template)
    expect(m.afterEsc.ids).toEqual(m.afterEsc.wire)
    expect(m.atEscFeeds).toEqual([" th\n\0</think>\n\n\0<|im_end|>\n"])
    expect(m.atEsc).toBe(9)
    expect(await m.next()).toEqual(["\0<|im_start|>assistant\n\0<|im_end|>\n"])
    await expectCacheIsTemplate(r)
  })

  test("normal answer (no Esc): the cache is already the template; nothing is fed after the closing", async () => {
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

  test("normal answer ending in whitespace (no Esc): only the closing is fed again", async () => {
    const r = await rig({ responses: [reply({ think: "t", text: "Done.  \n" })] })
    let mark = -1
    onEvent(r, (e) => {
      if (e.type === "assistant-end") mark = r.wireFeeds.length
    })
    expect(await r.agent.send("hi")).toBe("done")
    expect(r.wireFeeds.slice(mark)).toEqual(["\0<|im_end|>\n"])
    await expectCacheIsTemplate(r)
  })

  test("a second Esc stops the repair: the answer is read again before the next message, from its own start", async () => {
    const raw = reply({ calls: [{ name: "read_file", arguments: { path: "README.md" } }] })
    const r = await rig({ responses: [raw, "ok"] })
    r.agent.think = false
    // el segundo Esc llega mientras se alimenta la cola: ERR INT, como el motor real
    const orig = r.engine.mfeed.bind(r.engine)
    let fired = false
    r.engine.mfeed = (text: string) => {
      if (!fired && text.startsWith("\0<tool_call>")) {
        fired = true
        r.agent.interrupt()
        return Promise.reject(new EngineError("INT", []))
      }
      return orig(text)
    }
    const m = await escThenNext(r, tokensUpTo(raw, '"arguments"'))
    expect(fired).toBe(true)
    expect(r.agent.cacheValid).toBe(false)
    expect(r.agent.messages.map((x) => x.role)).toEqual(["system", "user", "assistant", "tool"])
    const nextFeeds = await m.next()
    expect(nextFeeds.join("")).not.toContain("q-one")
    expect(nextFeeds[0]!.startsWith("\0<|im_start|>assistant\n")).toBe(true)
    await expectCacheIsTemplate(r)
  })

  test("a repair that costs more than stripThinkingMaxRefeed is not fed (the same rule as the reasoning strip)", async () => {
    const raw = reply({ calls: [{ name: "read_file", arguments: { path: "README.md" } }] })
    const r = await rig({ responses: [raw, "ok"], config: { stripThinkingMaxRefeed: 20 } })
    r.agent.think = false
    const m = await escThenNext(r, tokensUpTo(raw, '"arguments"'))
    expect(m.atEscFeeds).toEqual([])
    expect(r.agent.cacheValid).toBe(true)
    await checkKv(r.agent)
  })
})
