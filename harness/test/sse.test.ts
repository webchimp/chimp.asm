import { describe, expect, test } from "bun:test"
import { ProviderError } from "../src/providers/types"
import { closeJson, parseArgs, sseData, StreamAssembler, toRunCalls } from "../src/providers/sse"
import { chunk, DONE, usageChunk } from "./fixtures/fake-openai"

const enc = new TextEncoder()
const body = (parts: (string | Uint8Array)[]) =>
  new ReadableStream<Uint8Array>({
    start(c) {
      for (const p of parts) c.enqueue(typeof p === "string" ? enc.encode(p) : p)
      c.close()
    },
  })
const collect = async (parts: (string | Uint8Array)[]) => {
  const out: string[] = []
  for await (const d of sseData(body(parts))) out.push(d)
  return out
}
const asm = () => new StreamAssembler({ extrasFields: ["reasoning_details", "reasoning_content"], onError: (b) => new ProviderError({ kind: "transient" }, JSON.stringify(b)) })
const feed = (a: StreamAssembler, chunks: object[]) => chunks.flatMap((c) => a.push(c))

describe("SSE framing", () => {
  test("comments, CRLF, multi-line data, [DONE] and a split UTF-8 sequence", async () => {
    const e = enc.encode('data: {"t":"ñ"}\n\n')
    const cut = e.indexOf(0xc3) + 1
    expect(await collect([": OPENROUTER PROCESSING\n\n", 'data: {"a":1}\r\n\r\n', "data: line1\ndata: line2\n\n", e.slice(0, cut), e.slice(cut), DONE, 'data: {"after":1}\n\n'])).toEqual([
      '{"a":1}',
      "line1\nline2",
      '{"t":"ñ"}',
    ])
  })
  test("a last event without a blank line still counts", async () => {
    expect(await collect(['data: {"x":1}'])).toEqual(['{"x":1}'])
  })
  test("lone CR, CRLF split across chunks, data without a space, event/id/retry lines", async () => {
    expect(await collect(["data:a\r\r", "data: b\r", "\ndata: c\r\n\r", "\n", "event: x\nid: 7\nretry: 5\ndata: d\n\n", "event: only\n\n", "data\n\n"])).toEqual(["a", "b\nc", "d"])
  })
  test("empty data events are not dispatched", async () => {
    expect(await collect(["data:\n\n", "data\n\n", "data: \n\n", "data: x\n\n", "data:"])).toEqual(["x"])
  })
  test("a single event above the limit is refused with a ProviderError instead of growing without bound", async () => {
    const big = "x".repeat(1024 * 1024)
    const parts = ["data: "]
    for (let i = 0; i < 10; i++) parts.push(big)
    const run = async () => {
      for await (const _ of sseData(body(parts))) void _
    }
    await expect(run()).rejects.toBeInstanceOf(ProviderError)
    const one = "data: " + "y".repeat(9 * 1024 * 1024) + "\n\n"
    await expect(collect([one])).rejects.toBeInstanceOf(ProviderError)
  })
  test("onComment fires per keep-alive comment line (not for data or blank lines) and an early [DONE] cancels the source", async () => {
    let n = 0
    let cancelled = false
    const src = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(enc.encode(": OPENROUTER PROCESSING\n\n"))
        c.enqueue(enc.encode(": keepalive\n\n\n\n"))
        c.enqueue(enc.encode(": in the event\ndata: a\n\n"))
        c.enqueue(enc.encode(DONE))
      },
      cancel() {
        cancelled = true
      },
    })
    const out: string[] = []
    for await (const d of sseData(src, { onComment: () => n++ })) out.push(d)
    expect(out).toEqual(["a"])
    // los tres comentarios; ni "a", ni [DONE], ni las líneas vacías (SP7)
    expect(n).toBe(3)
    expect(cancelled).toBe(true)
  })
  test("state.done says whether [DONE] arrived (in the middle, as the unterminated last event, or never)", async () => {
    const run = async (parts: string[]) => {
      const st = { done: false }
      const out: string[] = []
      for await (const d of sseData(body(parts), { state: st })) out.push(d)
      return [out, st.done]
    }
    expect(await run(["data: a\n\n", DONE])).toEqual([["a"], true])
    expect(await run(["data: a\n\n", "data: [DONE]"])).toEqual([["a"], true])
    expect(await run(["data: a\n\n", "data: b"])).toEqual([["a", "b"], false])
    expect(await run([])).toEqual([[], false])
  })
})

describe("stream assembly", () => {
  test("content, usage and the visible flag", () => {
    const a = asm()
    expect(a.visible).toBe(false)
    const ev = feed(a, [chunk({ role: "assistant", content: "" }), chunk({ content: "Hel" }), chunk({ content: "lo" }, "stop"), usageChunk(10, 2)])
    expect(ev.filter((e) => e.type === "visible").length).toBe(1)
    expect(a.result()).toMatchObject({ content: "Hello", finish: "stop", usage: { prompt: 10, completion: 2 } })
  })

  test("reasoning from reasoning_content, reasoning, reasoning_details and <think> in content", () => {
    let a = asm()
    feed(a, [chunk({ reasoning_content: "rc" }), chunk({ content: "x" })])
    expect(a.result()).toMatchObject({ reasoning: "rc", content: "x", messageExtras: { reasoning_content: "rc" } })
    a = asm()
    feed(a, [chunk({ reasoning: "r1", reasoning_details: [{ type: "reasoning.text", text: "r1" }] }), chunk({ reasoning_details: [{ type: "reasoning.text", text: "r2" }] })])
    expect(a.result().reasoning).toBe("r1r2")
    expect(a.result().messageExtras.reasoning_details).toEqual([
      { type: "reasoning.text", text: "r1" },
      { type: "reasoning.text", text: "r2" },
    ])
    a = asm()
    feed(a, [chunk({ content: "<thi" }), chunk({ content: "nk>plan</th" }), chunk({ content: "ink>\n\nanswer" })])
    expect(a.result()).toMatchObject({ reasoning: "plan", content: "answer" })
  })

  test("tool calls by index, by id and without either; args split mid UTF-8 and as an object; unknown fields kept", () => {
    const a = asm()
    feed(a, [
      chunk({ tool_calls: [{ index: 0, id: "call_a", type: "function", function: { name: "read_file", arguments: '{"path":' } }] }),
      chunk({ tool_calls: [{ index: 0, function: { arguments: '"ñ.txt"}' } }] }),
      chunk({ tool_calls: [{ id: "g1", function: { name: "glob", arguments: { pattern: "*.ts" } }, extra_content: { google: { thought_signature: "sig" } } }] }),
      chunk({ tool_calls: [{ function: { name: "list_dir", arguments: "{}" } }] }),
      chunk({}, "stop"),
    ])
    const r = a.result()
    expect(r.calls.map((c) => [c.id, c.name, c.args])).toEqual([
      ["call_a", "read_file", '{"path":"ñ.txt"}'],
      ["g1", "glob", '{"pattern":"*.ts"}'],
      [undefined, "list_dir", "{}"],
    ])
    expect(r.calls[1]!.extra).toEqual({ extra_content: { google: { thought_signature: "sig" } } })
    expect(r.finish).toBe("stop")
    const run = toRunCalls(r.calls)
    expect(run.map((c) => c.ok)).toEqual([true, true, true])
  })

  test("an SSE error event, even as the first and only one, throws", () => {
    expect(() => asm().push({ error: { code: 429, message: "rate limited" } })).toThrow(ProviderError)
    expect(() => asm().push(chunk({}, "error"))).toThrow(ProviderError)
  })

  test("same index with a different id starts a new call; the same id keeps appending", () => {
    const a = asm()
    feed(a, [
      chunk({ tool_calls: [{ index: 0, id: "a", function: { name: "f", arguments: "{" } }] }),
      chunk({ tool_calls: [{ index: 0, id: "b", function: { name: "g", arguments: "{}" } }] }),
      chunk({ tool_calls: [{ index: 0, function: { arguments: " " } }] }),
    ])
    const r = a.result()
    expect(r.calls.map((c) => [c.id, c.name, c.args])).toEqual([
      ["a", "f", "{"],
      ["b", "g", "{} "],
    ])
    expect(new Set(r.calls.map((c) => c.index)).size).toBe(2)
  })

  test("a Gemini error wrapped in an array reaches onError; other non-object chunks are ignored", () => {
    expect(() => asm().push([{ error: { code: 400, message: "bad" } }])).toThrow(ProviderError)
    expect(asm().push([1, "x", null])).toEqual([])
    expect(asm().push("x")).toEqual([])
    expect(feed(asm(), [[chunk({ content: "hi" })] as any]).length).toBeGreaterThan(0)
  })

  test("a null error does not throw", () => {
    expect(() => asm().push({ error: null, choices: [] })).not.toThrow()
  })

  test("reasoning_content and reasoning together count once", () => {
    const a = asm()
    feed(a, [chunk({ reasoning_content: "same", reasoning: "same" })])
    expect(a.result().reasoning).toBe("same")
  })

  test("newlines after </think> are trimmed even when they arrive in later chunks", () => {
    const a = asm()
    feed(a, [chunk({ content: "<think>p</think>" }), chunk({ content: "\n" }), chunk({ content: "\n" }), chunk({ content: "\nans" }), chunk({ content: "\nwer" })])
    expect(a.result()).toMatchObject({ reasoning: "p", content: "ans\nwer" })
  })

  test("extra cannot change the prototype, normal fields survive", () => {
    const a = asm()
    const tc = JSON.parse('{"index":0,"id":"x","function":{"name":"f","arguments":"{}"},"__proto__":{"polluted":1},"keep":2}')
    feed(a, [chunk({ tool_calls: [tc] })])
    const extra = a.result().calls[0]!.extra!
    expect(Object.getPrototypeOf(extra)).toBe(Object.prototype)
    expect((extra as any).polluted).toBeUndefined()
    expect(JSON.stringify(extra)).toBe('{"keep":2}')
  })

  test("truncated JSON: trailing comma, dangling key, dangling escape, partial literals and numbers", () => {
    const ok = (raw: string, value: Record<string, unknown>) => expect(parseArgs(raw)).toEqual({ ok: true, value })
    ok('{"a":1,', { a: 1 })
    ok('{"a":', {})
    ok('{"a":1,"b"', { a: 1 })
    ok('{"a":1,"b":', { a: 1 })
    ok('{"a":"x\\', { a: "x" })
    ok('{"a":"x\\u00', { a: "x" })
    ok('{"a":"x\\\\u00', { a: "x\\u00" })
    ok('{"a":1,"b":tru', { a: 1 })
    ok('{"a":1,"b":fals', { a: 1 })
    ok('{"a":nul', {})
    ok('{"a":1,"b":1.', { a: 1 })
    ok('{"a":-', {})
    ok('{"a":[1,2,', { a: [1, 2] })
    ok('{"a":true', { a: true })
    ok('{"ke', {})
  })

  test("a double-encoded JSON object string is accepted", () => {
    expect(parseArgs('"{\\"a\\":1}"')).toEqual({ ok: true, value: { a: 1 } })
    expect(parseArgs('"hello"')).toMatchObject({ ok: false })
  })

  test("argument repair: raw newlines, missing closers; still invalid becomes an error call", () => {
    expect(parseArgs('{"a": "x\ny"')).toEqual({ ok: true, value: { a: "x\ny" } })
    expect(closeJson('{"a": [1, {"b": "c')).toBe('{"a": [1, {"b": "c"}]}')
    expect(parseArgs("")).toEqual({ ok: true, value: {} })
    expect(parseArgs("[1]")).toEqual({ ok: false, error: "the arguments are not a JSON object" })
    expect(parseArgs("{nope")).toMatchObject({ ok: false })
    expect(toRunCalls([{ index: 0, id: "c", name: "x", args: "{nope" }])[0]).toMatchObject({ ok: false, callId: "c" })
  })
})
