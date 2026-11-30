import { describe, expect, test } from "bun:test"
import {
  EventParser,
  encodeFeed,
  encodeGen,
  encodeTokenize,
  encodeTrunc,
  fmtFloat,
} from "../src/engine/protocol"

const enc = new TextEncoder()
const dec = new TextDecoder()

describe("encode", () => {
  test("FEED counts bytes, not characters", () => {
    expect(dec.decode(encodeFeed("héllo\n"))).toBe("FEED 7\nhéllo\n")
  })
  test("TOKENIZE with special tokens is passed verbatim", () => {
    expect(dec.decode(encodeTokenize("<|im_end|>"))).toBe("TOKENIZE 10\n<|im_end|>")
  })
  test("GEN line", () => {
    const s = dec.decode(encodeGen({ max: 0, temp: 0.6, topP: 0.95, seed: 7, stop: [151645, 151643] }))
    expect(s).toBe("GEN 0 0.6 0.95 7 2 151645 151643\n")
    expect(dec.decode(encodeGen({ max: 5, temp: 0, topP: 1, seed: 0, stop: [] }))).toBe("GEN 5 0 1 0 0\n")
  })
  test("TRUNC", () => expect(dec.decode(encodeTrunc(42))).toBe("TRUNC 42\n"))
  test("fmtFloat has no exponent", () => {
    expect(fmtFloat(0.00001)).toBe("0")
    expect(fmtFloat(0.7)).toBe("0.7")
    expect(() => fmtFloat(-1)).toThrow()
  })
})

describe("EventParser", () => {
  test("parses every event type", () => {
    const p = new EventParser()
    const evs = p.push(
      enc.encode(
        "READY ctx=32768 vocab=151936 threads=8\nFED 12 40\nTOK 9707 5\nHelloTOK 0 0\nEND eos 2 42 130\nOK 10\nTOKS 3 1 2 3\nINFO pos=10 ctx=64\nERR CTX 100 20\nDUMP 3\nabcWHAT\n",
      ),
    )
    expect(evs.map((e) => e.type)).toEqual(["ready", "fed", "tok", "tok", "end", "ok", "toks", "info", "err", "dump", "unknown"])
    expect(evs[0]).toEqual({ type: "ready", fields: { ctx: "32768", vocab: "151936", threads: "8" } })
    expect(evs[1]).toEqual({ type: "fed", tokens: 12, pos: 40 })
    expect(dec.decode((evs[2] as { bytes: Uint8Array }).bytes)).toBe("Hello")
    expect(evs[4]).toEqual({ type: "end", reason: "eos", tokens: 2, pos: 42, ms: 130 })
    expect(evs[6]).toEqual({ type: "toks", ids: [1, 2, 3] })
    expect(evs[8]).toEqual({ type: "err", code: "CTX", args: ["100", "20"] })
    expect(evs[9]).toEqual({ type: "dump", text: "abc" })
  })

  test("TOK payload may contain newlines and arrive split across chunks", () => {
    const p = new EventParser()
    const all = enc.encode("TOK 5 4\na\nb\nEND limit 1 9 3\n")
    const evs = []
    for (const b of all) evs.push(...p.push(new Uint8Array([b])))
    expect(evs.length).toBe(2)
    expect(dec.decode((evs[0] as { bytes: Uint8Array }).bytes)).toBe("a\nb\n")
    expect(evs[1]).toMatchObject({ type: "end", reason: "limit" })
  })

  test("a TOK can carry half of a UTF-8 character", () => {
    const p = new EventParser()
    const bytes = enc.encode("ñ") // c3 b1
    const head1 = enc.encode("TOK 1 1\n")
    const head2 = enc.encode("TOK 2 1\n")
    const chunk = new Uint8Array([...head1, bytes[0], ...head2, bytes[1]])
    const evs = p.push(chunk) as { bytes: Uint8Array }[]
    const td = new TextDecoder()
    const text = td.decode(evs[0].bytes, { stream: true }) + td.decode(evs[1].bytes, { stream: true })
    expect(text).toBe("ñ")
  })
})
