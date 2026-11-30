import { describe, expect, test } from "bun:test"
import cases from "./fixtures/template-cases.json"
import golden from "./fixtures/template-golden.json"
import { pyJson, pyNumber } from "../src/agent/pyjson"
import { parseAssistant, parseCall, repairJson } from "../src/agent/parse"
import {
  generationPrompt,
  lastQueryIndex,
  PREAMBLE,
  renderToolCalls,
  renderChunks,
  renderConversation,
  type Msg,
  type ToolSpec,
} from "../src/agent/template"

const tools = cases.tools as unknown as ToolSpec[]

describe("Qwen3 template (goldens rendered by Jinja from the GGUF template)", () => {
  for (const c of cases.cases) {
    test(c.name, () => {
      const out = renderConversation(c.messages as Msg[], tools, { addGenerationPrompt: true, think: c.think })
      expect(out).toBe((golden as Record<string, string>)[c.name]!)
    })
  }

  test("chunks concatenate to the template and group tool messages", () => {
    const c = cases.cases.find((x) => x.name === "tool_loop_in_progress")!
    const msgs = c.messages as Msg[]
    const chunks = renderChunks(msgs, tools)
    expect(chunks.map((x) => x.index)).toEqual([PREAMBLE, 1, 2, 3, 5, 6])
    expect(chunks.map((x) => x.text).join("") + generationPrompt(true)).toBe((golden as Record<string, string>)[c.name]!)
  })

  test("tools without system, system without tools", () => {
    const u: Msg[] = [{ role: "user", content: "hi" }]
    const a = renderChunks(u, tools)
    expect(a.map((x) => x.index)).toEqual([PREAMBLE, 0])
    expect(a[0]!.text.startsWith("<|im_start|>system\n# Tools")).toBe(true)
    const b = renderChunks([{ role: "system", content: "S" }, ...u], [])
    expect(b).toEqual([
      { index: PREAMBLE, text: "<|im_start|>system\nS<|im_end|>\n" },
      { index: 1, text: "<|im_start|>user\nhi<|im_end|>\n" },
    ])
    expect(renderChunks(u, []).map((x) => x.index)).toEqual([0])
  })

  test("a user turn that only wraps <tool_response> is not a question", () => {
    const msgs: Msg[] = [
      { role: "user", content: "real" },
      { role: "assistant", content: "", reasoning: "r0", toolCalls: [{ name: "bash", arguments: { command: "ls" } }] },
      { role: "user", content: "<tool_response>\nx\n</tool_response>" },
      { role: "assistant", content: "ok", reasoning: "r1" },
    ]
    expect(lastQueryIndex(msgs)).toBe(0)
    const out = renderConversation(msgs, [], { addGenerationPrompt: false, think: true })
    expect(out).toContain("<|im_start|>assistant\n<think>\nr1\n</think>\n\nok")
    expect(out).toContain("<think>\nr0\n</think>") // r0 también conserva su razonamiento
  })

  test("text after the calls is kept in order", () => {
    expect(renderToolCalls([{ name: "a", arguments: {} }], "pre")).toBe('\n<tool_call>\n{"name": "a", "arguments": {}}\n</tool_call>')
  })

  test("lastQueryIndex skips tool-wrapped user messages", () => {
    const msgs: Msg[] = [
      { role: "system", content: "s" },
      { role: "user", content: "q" },
      { role: "user", content: "<tool_response>\nx\n</tool_response>" },
    ]
    expect(lastQueryIndex(msgs)).toBe(1)
  })
})

describe("pyNumber (Python repr rules)", () => {
  test.each([
    [1, "1"],
    [-3, "-3"],
    [2.5, "2.5"],
    [0.1, "0.1"],
    [1e-7, "1e-07"],
    [1.5e-7, "1.5e-07"],
    [0.0001, "0.0001"],
    [0.00001, "1e-05"],
    [1e21, "1e+21"],
    [1e16, "1e+16"],
    [123456789012345680, "1.2345678901234568e+17"],
    [-2.5e-10, "-2.5e-10"],
    [1234.5678, "1234.5678"],
  ])("%p", (n, s) => expect(pyNumber(n)).toBe(s))
})

describe("pyJson", () => {
  test("python separators and no ASCII escaping", () => {
    expect(pyJson({ a: [1, "ñ", true, null], b: { c: "x\ny" } })).toBe('{"a": [1, "ñ", true, null], "b": {"c": "x\\ny"}}')
  })
})

describe("parse", () => {
  test("thinking, content and two calls", () => {
    const raw =
      '<think>\nplan\n</think>\n\nOk.\n<tool_call>\n{"name": "read_file", "arguments": {"path": "a.txt"}}\n</tool_call>\n<tool_call>\n{"name": "bash", "arguments": {"command": "ls"}}\n</tool_call><|im_end|>'
    const p = parseAssistant(raw, true)
    expect(p.reasoning).toBe("plan")
    expect(p.thinkingOpen).toBe(false)
    expect(p.content).toBe("Ok.")
    expect(p.calls).toEqual([
      { ok: true, name: "read_file", arguments: { path: "a.txt" }, rawArguments: '{"path": "a.txt"}', raw: '{"name": "read_file", "arguments": {"path": "a.txt"}}' },
      { ok: true, name: "bash", arguments: { command: "ls" }, rawArguments: '{"command": "ls"}', raw: '{"name": "bash", "arguments": {"command": "ls"}}' },
    ])
  })

  test("streaming: open think, then open call", () => {
    expect(parseAssistant("<think>\nhmm", true)).toMatchObject({ thinkingOpen: true, reasoning: "hmm", content: "" })
    const p = parseAssistant('<think>\nx\n</think>\n\nSure\n<tool_call>\n{"name": "ba', true)
    expect(p.content).toBe("Sure")
    expect(p.callOpen).toBe(true)
    expect(p.calls[0]!.ok).toBe(false)
  })

  test("no-think output has no think tags", () => {
    expect(parseAssistant("Just text.<|im_end|>", false)).toMatchObject({ reasoning: "", content: "Just text.", calls: [] })
  })

  test("raw newlines inside JSON strings are repaired", () => {
    const c = parseCall('{"name": "write_file", "arguments": {"path": "a", "content": "l1\nl2\tx"}}')
    expect(c).toMatchObject({ ok: true, arguments: { path: "a", content: "l1\nl2\tx" } })
    expect(repairJson('{"a": "x\ny"}')).toBe('{"a": "x\\ny"}')
  })

  test("a </tool_call> inside a JSON string does not end the call", () => {
    const body = '{"name": "write", "arguments": {"c": "a </tool_call> b {x}"}}'
    const p = parseAssistant(`Before\n<tool_call>\n${body}\n</tool_call>\nAfter`, false)
    expect(p.calls).toHaveLength(1)
    expect(p.calls[0]).toMatchObject({ ok: true, name: "write", arguments: { c: "a </tool_call> b {x}" }, rawArguments: '{"c": "a </tool_call> b {x}"}' })
    expect(p.content).toBe("Before\nAfter")
    expect(p.callOpen).toBe(false)
  })

  test("several calls, the first containing the marker; text after the last", () => {
    const raw =
      '<tool_call>\n{"name": "w", "arguments": {"c": "x</tool_call>y"}}\n</tool_call>\nmid\n<tool_call>\n{"name": "b", "arguments": {}}\n</tool_call>\npost'
    const p = parseAssistant(raw, false)
    expect(p.calls.map((c) => (c.ok ? c.name : "ERR"))).toEqual(["w", "b"])
    expect(p.content).toBe("mid\npost")
  })

  test("a broken call closes at the first marker and the next call still parses", () => {
    const p = parseAssistant('<tool_call>\n{oops}\n</tool_call>\nt\n<tool_call>\n{"name": "b", "arguments": {}}\n</tool_call>', false)
    expect(p.calls[0]).toMatchObject({ ok: false, raw: "{oops}" })
    expect(p.calls[1]).toMatchObject({ ok: true, name: "b" })
    expect(p.content).toBe("t")
  })

  test("rawArguments keeps the exact text and renders back byte for byte", () => {
    const raw = '{"name": "m", "arguments": {"x":1.0,  "y": 1e-07, "s": "\\u00f1"}}'
    const c = parseCall(raw)
    if (!c.ok) throw new Error("not ok")
    expect(c.rawArguments).toBe('{"x":1.0,  "y": 1e-07, "s": "\\u00f1"}')
    expect(renderToolCalls([{ name: c.name, arguments: c.arguments, rawArguments: c.rawArguments }], "")).toBe(
      `<tool_call>\n{"name": "m", "arguments": {"x":1.0,  "y": 1e-07, "s": "\\u00f1"}}\n</tool_call>`,
    )
    expect(renderToolCalls([{ name: "m", arguments: c.arguments }], "")).toContain('"arguments": {"x": 1, "y": 1e-07, "s": "ñ"}')
  })

  test("</think> without <think>: reasoning only in thinking mode", () => {
    const raw = "plan\n</think>\n\nanswer"
    expect(parseAssistant(raw, true)).toMatchObject({ reasoning: "plan", content: "answer" })
    expect(parseAssistant(raw, false)).toMatchObject({ reasoning: "", content: "plan\n</think>\n\nanswer" })
    // con <think> como primer token vale en cualquier modo
    expect(parseAssistant("<think>\nr\n</think>\n\nok", false)).toMatchObject({ reasoning: "r", content: "ok" })
  })

  test("CRLF in reasoning is kept as the template does (only \\n is stripped)", () => {
    const p = parseAssistant("<think>\r\nr\r\n</think>\r\n\r\nfin", true)
    expect(p.reasoning).toBe("\r\nr\r")
  })

  test("invalid calls explain the error", () => {
    expect(parseCall("{not json")).toMatchObject({ ok: false })
    expect((parseCall("{not json") as { error: string }).error).toContain("invalid JSON")
    expect(parseCall('{"arguments": {}}')).toMatchObject({ ok: false, error: 'missing "name" in tool call' })
    expect(parseCall('{"name": "x", "arguments": "{\\"a\\": 1}"}')).toMatchObject({ ok: true, arguments: { a: 1 } })
    expect(parseCall('{"name": "x", "arguments": [1]}')).toMatchObject({ ok: false, error: '"arguments" must be a JSON object' })
  })
})
