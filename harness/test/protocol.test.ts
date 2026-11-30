import { describe, expect, test } from "bun:test"
import {
  EventParser,
  MAX_LINE_BYTES,
  MAX_PATH_BYTES,
  encodeFeed,
  encodeGen,
  encodeLoad,
  encodeSave,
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
  test("fmtFloat has no exponent and never rounds a positive value to 0", () => {
    expect(fmtFloat(0.00001)).toBe("0.00001")
    expect(fmtFloat(0.000001)).toBe("0.000001")
    expect(fmtFloat(0.7)).toBe("0.7")
    expect(fmtFloat(0)).toBe("0")
    expect(fmtFloat(1)).toBe("1")
    expect(fmtFloat(1e-7 * 10)).toBe("0.000001")
    expect(fmtFloat(123456789.5)).toBe("123456789.5")
    expect(() => fmtFloat(1e-7)).toThrow()
    expect(() => fmtFloat(-1)).toThrow()
    expect(() => fmtFloat(Number.NaN)).toThrow()
    expect(() => fmtFloat(Number.POSITIVE_INFINITY)).toThrow()
    expect(() => fmtFloat(1e21)).toThrow()
  })
  test("encodeFeed accepts a Uint8Array and counts its bytes", () => {
    const out = encodeFeed(new Uint8Array([0xff, 0x0a, 0x41]))
    expect([...out]).toEqual([...enc.encode("FEED 3\n"), 0xff, 0x0a, 0x41])
  })
  test("encoders reject invalid numbers", () => {
    const ok = { max: 1, temp: 0.5, topP: 0.9, seed: 1, stop: [1] }
    expect(() => encodeGen({ ...ok, max: -1 })).toThrow()
    expect(() => encodeGen({ ...ok, max: 1.5 })).toThrow()
    expect(() => encodeGen({ ...ok, max: Number.NaN })).toThrow()
    expect(() => encodeGen({ ...ok, seed: -3 })).toThrow()
    expect(() => encodeGen({ ...ok, seed: 2 ** 60 })).toThrow()
    expect(() => encodeGen({ ...ok, stop: [1, -2] })).toThrow()
    expect(() => encodeGen({ ...ok, stop: [1.5] })).toThrow()
    expect(() => encodeGen({ ...ok, temp: -0.1 })).toThrow()
    expect(() => encodeGen({ ...ok, temp: Number.NaN })).toThrow()
    expect(() => encodeGen({ ...ok, topP: 0 })).toThrow()
    expect(() => encodeGen({ ...ok, topP: 1.01 })).toThrow()
    expect(() => encodeGen({ ...ok, temp: 1e-9 })).toThrow()
    expect(() => encodeTrunc(-1)).toThrow()
    expect(() => encodeTrunc(1.5)).toThrow()
    expect(() => encodeTrunc(Number.NaN)).toThrow()
    expect(dec.decode(encodeGen({ ...ok, temp: 0.00001 }))).toBe("GEN 1 0.00001 0.9 1 1 1\n")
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

  const feed = (s: string | Uint8Array) => new EventParser().push(typeof s === "string" ? enc.encode(s) : s)
  const isErr = (e: unknown) => (e as { type: string }).type === "protocolError"

  test("TOK payload keeps invalid UTF-8 and 0x0A bytes exactly", () => {
    const body = [0xff, 0x0a, 0xfe, 0x0a]
    const evs = feed(new Uint8Array([...enc.encode("TOK 7 4\n"), ...body, ...enc.encode("OK 1\n")]))
    expect(evs.map((e) => e.type)).toEqual(["tok", "ok"])
    expect([...(evs[0] as { bytes: Uint8Array }).bytes]).toEqual(body)
  })

  test("DUMP split across chunks", () => {
    const p = new EventParser()
    const evs = [...p.push(enc.encode("DUMP 6\nab")), ...p.push(enc.encode("c\nd")), ...p.push(enc.encode("e\nOK 2\n"))]
    // "DUMP 6" payload = "abc\nde" then "\n" ends an empty line, then OK
    expect(evs).toEqual([{ type: "dump", text: "abc\nde" }, { type: "ok", pos: 2 }])
  })

  test("CRLF line endings: trailing \\r is stripped, also on payload headers", () => {
    const evs = feed("FED 1 2\r\nOK 3\r\nTOK 4 2\r\nhiEND eos 1 2 3\r\nERR INT\r\n")
    expect(evs).toEqual([
      { type: "fed", tokens: 1, pos: 2 },
      { type: "ok", pos: 3 },
      { type: "tok", id: 4, bytes: enc.encode("hi") },
      { type: "end", reason: "eos", tokens: 1, pos: 2, ms: 3 },
      { type: "err", code: "INT", args: [] },
    ])
  })

  test("ERR INT with no args; ERR with no code is a protocol error", () => {
    expect(feed("ERR INT\n")).toEqual([{ type: "err", code: "INT", args: [] }])
    expect(feed("ERR\n").map((e) => e.type)).toEqual(["protocolError"])
  })

  test("END with invalid reason or fields is a protocol error", () => {
    for (const l of ["END bogus 1 2 3", "END", "END eos 1 2", "END eos x 2 3", "END eos 1 -2 3", "END eos 1 2 3 4", "END eos 1 2 NaN"]) {
      const evs = feed(`${l}\nOK 1\n`)
      expect(evs.length).toBe(2)
      expect(isErr(evs[0])).toBe(true)
      expect(evs[1]).toEqual({ type: "ok", pos: 1 })
    }
  })

  test("invalid TOK/DUMP lengths do not desync: only the header is dropped", () => {
    const huge = String(64 * 1024 * 1024 + 1)
    for (const l of ["TOK 1 -2", "TOK x y", "TOK 1 1.5", "TOK 1 1e3", "TOK 1", "TOK 1 2 3", `TOK 1 ${huge}`, "TOK 1 99999999999999999999", "DUMP -1", "DUMP x", "DUMP", `DUMP ${huge}`]) {
      const evs = feed(`${l}\nOK 5\n`)
      expect(evs.length).toBe(2)
      expect(isErr(evs[0])).toBe(true)
      expect(evs[1]).toEqual({ type: "ok", pos: 5 })
    }
  })

  test("malformed numeric fields become protocol errors, never NaN", () => {
    const bad = ["FED x 2", "FED 1", "FED 1 2 3", "FED -1 2", "OK", "OK x", "OK 1 2", "TOKS", "TOKS x", "TOKS 2 1", "TOKS 1 1 2", "TOKS 2 1 x", "TOKS 1 -4",
      "READY ctx=abc", "READY junk", "INFO pos=-1", "INFO =3"]
    for (const l of bad) {
      const evs = feed(`${l}\n`)
      expect(evs.length).toBe(1)
      expect(isErr(evs[0])).toBe(true)
    }
    expect(feed("TOKS 0\n")).toEqual([{ type: "toks", ids: [] }])
    expect(feed("INFO model=qwen pos=3\n")).toEqual([{ type: "info", fields: { model: "qwen", pos: "3" } }])
  })

  test("unknown lines are still reported as unknown", () => {
    expect(feed("WHAT is this\n")).toEqual([{ type: "unknown", line: "WHAT is this" }])
  })

  test("a header line without newline over the cap is a protocol error and resyncs at the next newline", () => {
    const p = new EventParser()
    const evs = [
      ...p.push(new Uint8Array(MAX_LINE_BYTES + 10).fill(65)),
      ...p.push(new Uint8Array(5000).fill(66)), // still discarding, no second error
      ...p.push(enc.encode("tail\nOK 9\n")),
    ]
    expect(evs.map((e) => e.type)).toEqual(["protocolError", "ok"])
    expect(evs[1]).toEqual({ type: "ok", pos: 9 })
  })

  test("an over-long line that arrives with its newline in one chunk is also dropped", () => {
    const body = new Uint8Array(MAX_LINE_BYTES + 1).fill(65)
    const evs = feed(new Uint8Array([...body, 10, ...enc.encode("OK 2\n")]))
    expect(evs.map((e) => e.type)).toEqual(["protocolError", "ok"])
  })

  test("large payload in many chunks and many small lines stay correct", () => {
    const p = new EventParser()
    const n = 300_000
    const payload = new Uint8Array(n).map((_, i) => i % 251)
    const all = new Uint8Array([...enc.encode(`TOK 3 ${n}\n`), ...payload, ...enc.encode("OK 1\n")])
    const evs = []
    for (let i = 0; i < all.length; i += 997) evs.push(...p.push(all.subarray(i, i + 997)))
    expect(evs.length).toBe(2)
    expect((evs[0] as { bytes: Uint8Array }).bytes).toEqual(payload)
    const many = new EventParser().push(enc.encode("OK 1\n".repeat(20000)))
    expect(many.length).toBe(20000)
  })
})

describe("SAVE / LOAD", () => {
  test("encoders count bytes and check the path", () => {
    expect(dec.decode(encodeSave(12, "/tmp/a b.kvc"))).toBe("SAVE 12 12\n/tmp/a b.kvc")
    expect(dec.decode(encodeLoad("/c/ñ.kvc"))).toBe("LOAD 9\n/c/ñ.kvc")
    expect(dec.decode(encodeLoad("x".repeat(MAX_PATH_BYTES))).startsWith(`LOAD ${MAX_PATH_BYTES}\n`)).toBe(true)
    expect(() => encodeLoad("")).toThrow()
    expect(() => encodeLoad("a\0b")).toThrow()
    expect(() => encodeSave(1, "x".repeat(MAX_PATH_BYTES + 1))).toThrow()
  })
  const feed = (s: string) => new EventParser().push(enc.encode(s))
  test("SAVED / LOADED events keep the u64 hash as text", () => {
    expect(feed("SAVED 1361 131223552 18446744073709551615\nLOADED 1361 42\n")).toEqual([
      { type: "saved", count: 1361, bytes: 131223552, hash: "18446744073709551615" },
      { type: "loaded", count: 1361, hash: "42" },
    ])
  })
  test("malformed SAVED / LOADED are protocol errors", () => {
    const evs = feed("SAVED 1 2\nSAVED 1 2 18446744073709551616\nLOADED x 3\nLOADED 1 2 3\nSAVED 1 2 -3\n")
    expect(evs.map((e) => e.type)).toEqual(["protocolError", "protocolError", "protocolError", "protocolError", "protocolError"])
  })
  test("INFO: batch and kvfmt are integers, model is text", () => {
    expect(feed("INFO pos=3 batch=256 kvfmt=1 model=18446744073709551615\n")).toEqual([
      { type: "info", fields: { pos: "3", batch: "256", kvfmt: "1", model: "18446744073709551615" } },
    ])
    expect(feed("INFO batch=x\n")[0]!.type).toBe("protocolError")
    expect(feed("INFO kvfmt=-1\n")[0]!.type).toBe("protocolError")
  })
})
