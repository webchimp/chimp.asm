import { describe, expect, test } from "bun:test"
import cases from "./fixtures/template-cases.json"
import golden from "./fixtures/template-golden.json"
import { pyJson } from "../src/agent/pyjson"
import { parseAssistant, parseCall, repairJson } from "../src/agent/parse"
import {
  generationPrompt,
  lastQueryIndex,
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
    expect(chunks.map((x) => x.index)).toEqual([0, 1, 2, 3, 5, 6])
    expect(chunks.map((x) => x.text).join("") + generationPrompt(true)).toBe((golden as Record<string, string>)[c.name]!)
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

describe("pyJson", () => {
  test("python separators and no ASCII escaping", () => {
    expect(pyJson({ a: [1, "ñ", true, null], b: { c: "x\ny" } })).toBe('{"a": [1, "ñ", true, null], "b": {"c": "x\\ny"}}')
  })
})

describe("parse", () => {
  test("thinking, content and two calls", () => {
    const raw =
      '<think>\nplan\n</think>\n\nOk.\n<tool_call>\n{"name": "read_file", "arguments": {"path": "a.txt"}}\n</tool_call>\n<tool_call>\n{"name": "bash", "arguments": {"command": "ls"}}\n</tool_call><|im_end|>'
    const p = parseAssistant(raw)
    expect(p.reasoning).toBe("plan")
    expect(p.thinkingOpen).toBe(false)
    expect(p.content).toBe("Ok.")
    expect(p.calls).toEqual([
      { ok: true, name: "read_file", arguments: { path: "a.txt" }, raw: '{"name": "read_file", "arguments": {"path": "a.txt"}}' },
      { ok: true, name: "bash", arguments: { command: "ls" }, raw: '{"name": "bash", "arguments": {"command": "ls"}}' },
    ])
  })

  test("streaming: open think, then open call", () => {
    expect(parseAssistant("<think>\nhmm")).toMatchObject({ thinkingOpen: true, reasoning: "hmm", content: "" })
    const p = parseAssistant('<think>\nx\n</think>\n\nSure\n<tool_call>\n{"name": "ba')
    expect(p.content).toBe("Sure")
    expect(p.callOpen).toBe(true)
    expect(p.calls[0]!.ok).toBe(false)
  })

  test("no-think output has no think tags", () => {
    expect(parseAssistant("Just text.<|im_end|>")).toMatchObject({ reasoning: "", content: "Just text.", calls: [] })
  })

  test("raw newlines inside JSON strings are repaired", () => {
    const c = parseCall('{"name": "write_file", "arguments": {"path": "a", "content": "l1\nl2\tx"}}')
    expect(c).toMatchObject({ ok: true, arguments: { path: "a", content: "l1\nl2\tx" } })
    expect(repairJson('{"a": "x\ny"}')).toBe('{"a": "x\\ny"}')
  })

  test("invalid calls explain the error", () => {
    expect(parseCall("{not json")).toMatchObject({ ok: false })
    expect((parseCall("{not json") as { error: string }).error).toContain("invalid JSON")
    expect(parseCall('{"arguments": {}}')).toMatchObject({ ok: false, error: 'missing "name" in tool call' })
    expect(parseCall('{"name": "x", "arguments": "{\\"a\\": 1}"}')).toMatchObject({ ok: true, arguments: { a: 1 } })
    expect(parseCall('{"name": "x", "arguments": [1]}')).toMatchObject({ ok: false, error: '"arguments" must be a JSON object' })
  })
})
