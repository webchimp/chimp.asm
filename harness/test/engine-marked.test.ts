import { afterEach, describe, expect, test } from "bun:test"
import { EngineError, type EngineClient } from "../src/engine/client"
import { fakeTokenize, fakeTokenizeMarked } from "../src/engine/fake-tokenizer"
import { encodeDumpIds, encodeMFeed, encodeMTokenize } from "../src/engine/protocol"
import { startFake } from "./helpers"

const dec = new TextDecoder()
const GREEDY = { max: 0, temp: 0, topP: 1, seed: 1, stop: [] as number[] }
let open: EngineClient[] = []
async function start(o: Parameters<typeof startFake>[0] = {}) {
  const c = await startFake(o)
  open.push(c)
  return c
}
afterEach(async () => {
  for (const c of open) await c.quit()
  open = []
})

describe("MFEED / MTOKENIZE encoders", () => {
  test("the length counts the 0x00 markers (bytes, not characters)", () => {
    expect([...encodeMFeed("\0<think>é")]).toEqual([...new TextEncoder().encode("MFEED 10\n"), 0, ...new TextEncoder().encode("<think>é")])
    expect(dec.decode(encodeMTokenize("\0<|im_end|>"))).toBe("MTOKENIZE 11\n\0<|im_end|>")
    expect(dec.decode(encodeDumpIds())).toBe("DUMPIDS\n")
  })
})

describe("fake tokenizer, marked mode", () => {
  test("a special only after a 0x00 (consumed); unmarked special text and a lone 0x00 are ordinary bytes", () => {
    expect(fakeTokenizeMarked("\0<think>")).toEqual([151667])
    expect(fakeTokenizeMarked("<think>")).toEqual([...new TextEncoder().encode("<think>")])
    expect(fakeTokenizeMarked("a\0b")).toEqual([97, 0, 98])
    expect(fakeTokenizeMarked("\0\0<|im_end|>")).toEqual([0, 151645])
    // con todos los especiales marcados y sin otros en el contenido: los mismos ids que FEED sin marcas
    const plain = "<|im_start|>user\nhi<|im_end|>\n"
    expect(fakeTokenizeMarked("\0<|im_start|>user\nhi\0<|im_end|>\n")).toEqual(fakeTokenize(plain))
  })
})

describe("EngineClient with MFEED / MTOKENIZE (fake engine)", () => {
  test("MTOKENIZE and MFEED follow the marker rule; FEED/TOKENIZE are unchanged", async () => {
    const c = await start({ ctx: 512 })
    expect(await c.mtokenize("\0<think>")).toEqual([151667])
    expect(await c.mtokenize("<think>")).toHaveLength(7)
    expect(await c.tokenize("<think>")).toEqual([151667])
    const fed = await c.mfeed("\0<|im_start|>user\n<|im_end|>\0<|im_end|>\n")
    expect(fed).toEqual({ tokens: 1 + 5 + 10 + 1 + 1, pos: 18 })
    expect(await c.dumpIds()).toEqual([151644, ...new TextEncoder().encode("user\n<|im_end|>"), 151645, 10])
    expect(await c.dump()).toBe("<|im_start|>user\n<|im_end|><|im_end|>\n")
  })

  test("MFEED that does not fit answers ERR CTX like FEED", async () => {
    const c = await start({ ctx: 4 })
    const e = await c.mfeed("\0<think>abcdef").catch((x) => x)
    expect(e).toBeInstanceOf(EngineError)
    expect((e as EngineError).code).toBe("CTX")
    expect(c.pos).toBe(0)
  })

  test("GEN returns one piece per id (joined: the text); a marked script yields text tokens for unmarked specials", async () => {
    const c = await start({ responses: [{ text: "\0<think>a <tool_call> é\0</think>", marked: true }] })
    c.specialText.set(151667, "<think>")
    c.specialText.set(151668, "</think>")
    await c.mfeed("\0<|im_start|>assistant\n")
    const r = await c.gen(GREEDY)
    expect(r.pieces).toHaveLength(r.ids.length)
    expect(r.pieces.join("")).toBe(r.text)
    expect(r.ids[0]).toBe(151667)
    expect(r.ids.filter((id) => id === 151657)).toEqual([]) // el "<tool_call>" del guion era texto
    expect(r.text).toBe("<think>a <tool_call> é</think><|im_end|>")
  })

  test("Esc during an MFEED answers ERR INT and leaves the cache untouched", async () => {
    const c = await start({ ctx: 4096, feedDelayMs: 5 })
    await c.mfeed("\0<|im_start|>x\n")
    const p = c.mfeed("y".repeat(400) + "\n")
    await Bun.sleep(30)
    expect(c.interrupt()).toBe(true)
    const e = await p.catch((x) => x)
    expect(e).toBeInstanceOf(EngineError)
    expect((e as EngineError).code).toBe("INT")
    expect(c.pos).toBe(3)
    expect(await c.dumpIds()).toEqual([151644, 120, 10])
  })
})
