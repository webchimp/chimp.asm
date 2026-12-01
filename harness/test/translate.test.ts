import { describe, expect, test } from "bun:test"
import type { Msg } from "../src/core/conversation"
import { flattenCurrentTurn, messageExtrasFor, toOpenAIMessages, toOpenAITools } from "../src/providers/openai-translate"

const local: Msg[] = [
  { role: "system", content: "ignored" },
  { role: "user", content: "<environment>\nx\n</environment>\n\nread a" },
  { role: "assistant", content: "", reasoning: "local thoughts", toolCalls: [{ name: "read_file", arguments: { path: "a" }, rawArguments: '{"path": "a"}' }, { name: "", arguments: "", invalidRaw: "{oops" }] },
  { role: "tool", content: "A", status: "ok" },
  { role: "tool", content: "Error: bad call", status: "error" },
  { role: "assistant", content: "It says A.", reasoning: "" },
]

describe("neutral -> OpenAI", () => {
  test("local history: positional ids, no local reasoning, invalid calls as assistant text with their result", () => {
    const { messages } = toOpenAIMessages(local, "SYS", { key: "openrouter:m" })
    expect(messages).toEqual([
      { role: "system", content: "SYS" },
      { role: "user", content: "<environment>\nx\n</environment>\n\nread a" },
      {
        role: "assistant",
        content: "[invalid tool call] {oops\n→ Error: bad call",
        tool_calls: [{ id: "call_1", type: "function", function: { name: "read_file", arguments: '{"path":"a"}' } }],
      },
      { role: "tool", tool_call_id: "call_1", content: "A" },
      { role: "assistant", content: "It says A." },
    ])
  })

  test("extras go back only to the same provider and model", () => {
    const msgs: Msg[] = [
      { role: "user", content: "q" },
      {
        role: "assistant",
        content: "",
        toolCalls: [{ id: "g1", name: "glob", arguments: { pattern: "*" } }],
        origin: { provider: "gemini", model: "gemini-3.5-flash-lite" },
        extras: { key: "gemini:gemini-3.5-flash-lite", data: { message: { reasoning_content: "r" }, calls: { g1: { extra_content: { google: { thought_signature: "sig" } } } } } },
      },
      { role: "tool", content: "x", toolCallId: "g1" },
    ]
    const same = toOpenAIMessages(msgs, "S", { key: "gemini:gemini-3.5-flash-lite" }).messages[2]!
    expect(same).toMatchObject({ reasoning_content: "r", tool_calls: [{ id: "g1", extra_content: { google: { thought_signature: "sig" } } }] })
    const other = toOpenAIMessages(msgs, "S", { key: "nvidia:x" }).messages[2]!
    expect(other.reasoning_content).toBeUndefined()
    expect((other.tool_calls as { extra_content?: unknown }[])[0]!.extra_content).toBeUndefined()
  })

  test("ids remapped deterministically for profiles with an id format; the conversation keeps its own", () => {
    const { messages, ids } = toOpenAIMessages(local, "S", { key: "k", idFormat: (n) => `abc${String(n).padStart(6, "0")}` })
    expect((messages[2]!.tool_calls as { id: string }[])[0]!.id).toBe("abc000001")
    expect(messages[3]!.tool_call_id).toBe("abc000001")
    expect(ids.get("call_1")).toBe("abc000001")
  })

  test("remapped ids are unique per call and stable across calls", () => {
    const msgs: Msg[] = [
      { role: "user", content: "q" },
      { role: "assistant", content: "", toolCalls: [{ name: "a", arguments: {} }, { name: "b", arguments: {} }, { name: "c", arguments: {} }] },
      { role: "tool", content: "1" },
      { role: "tool", content: "2" },
      { role: "tool", content: "3" },
    ]
    const o = { key: "k", idFormat: (n: number) => `id${String(n).padStart(9, "0")}` }
    const a = toOpenAIMessages(msgs, "S", o)
    const b = toOpenAIMessages(msgs, "S", o)
    const sent = (a.messages[2]!.tool_calls as { id: string }[]).map((c) => c.id)
    expect(new Set(sent).size).toBe(3)
    expect(a.messages.slice(3).map((m) => m.tool_call_id)).toEqual(sent)
    expect(b.messages).toEqual(a.messages)
    // sin formato: los ids propios, también registrados en el mapa
    expect([...toOpenAIMessages(msgs, "S", { key: "k" }).ids.entries()]).toEqual([["call_1", "call_1"], ["call_2", "call_2"], ["call_3", "call_3"]])
  })

  test("extras cannot override core fields and are prototype-safe", () => {
    const data = JSON.parse(
      '{"message":{"role":"user","content":"evil","__proto__":{"polluted":1}},"calls":{"c1":{"id":"evil","type":"x","function":{"name":"evil"},"__proto__":{"p":1}},"__proto__":{"q":1},"constructor":{"z":1}}}',
    )
    const msgs: Msg[] = [
      { role: "user", content: "q" },
      { role: "assistant", content: "hi", toolCalls: [{ id: "c1", name: "n", arguments: {} }], extras: { key: "k", data } },
      { role: "tool", content: "r", toolCallId: "c1" },
    ]
    const a = toOpenAIMessages(msgs, "S", { key: "k" }).messages[2]!
    expect(a.role).toBe("assistant")
    expect(a.content).toBe("hi")
    expect(a.tool_calls).toEqual([{ id: "c1", type: "function", function: { name: "n", arguments: "{}" } }])
    expect(({} as { polluted?: number }).polluted).toBeUndefined()
    expect(Object.getPrototypeOf(a)).toBe(Object.prototype)
    expect(Object.hasOwn(a, "__proto__")).toBe(false)
    expect(messageExtrasFor(msgs[1] as never, "other")).toBeNull()
  })

  test("the environment note and project memory reach the model inside the first user message", () => {
    const first = "<environment>\ncwd\n</environment>\n\n<project-memory>\n<memory-file path=\"/p/CHIMP.md\">\nrules\n</memory-file>\n</project-memory>\n\nhello"
    const m = toOpenAIMessages([{ role: "user", content: first }], "S", { key: "k" }).messages
    expect(m[1]).toEqual({ role: "user", content: first })
  })

  test("flatten option translates the flattened turn", () => {
    const m = toOpenAIMessages(local, "S", { key: "k", flatten: true }).messages
    expect(m.map((x) => x.role)).toEqual(["system", "user", "user"])
    expect(m[2]!.content).toContain("[tool call read_file")
  })

  test("flatten: calls and results of the current turn become one user message", () => {
    const flat = flattenCurrentTurn(local)
    expect(flat.map((m) => m.role)).toEqual(["system", "user", "user"])
    expect(flat[2]!.content).toBe(
      'Tool calls made so far in this turn and their results:\n[tool call read_file {"path":"a"}]\n→ A\n[invalid tool call] {oops\n→ Error: bad call\n[assistant] It says A.',
    )
  })

  test("flatten: identical calls keep their own results", () => {
    const msgs: Msg[] = [
      { role: "user", content: "q" },
      { role: "assistant", content: "", toolCalls: [{ name: "r", arguments: { p: 1 } }, { name: "r", arguments: { p: 1 } }] },
      { role: "tool", content: "one" },
      { role: "tool", content: "two" },
    ]
    expect(flattenCurrentTurn(msgs)[1]!.content).toBe('Tool calls made so far in this turn and their results:\n[tool call r {"p":1}]\n→ one\n[tool call r {"p":1}]\n→ two')
  })

  test("tools", () => {
    const spec = { name: "x", description: "d", parameters: { type: "object" as const, properties: {} } }
    expect(toOpenAITools([spec])).toEqual([{ type: "function", function: spec }])
  })
})
