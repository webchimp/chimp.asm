import { describe, expect, test } from "bun:test"
import * as agentMod from "../src/agent/agent"
import {
  assignCallIds,
  EXTRAS_MAX_BYTES,
  LOCAL_ORIGIN,
  migrateV1Messages,
  originOf,
  sanitizeMsg,
  transcript,
  type AssistantMsg,
  type Msg,
} from "../src/core/conversation"

describe("sanitizeMsg v2", () => {
  test("is the same function the agent module exports", () => {
    expect(agentMod.sanitizeMsg).toBe(sanitizeMsg)
    expect(agentMod.transcript).toBe(transcript)
  })

  test("plain v1 messages come out exactly as before", () => {
    expect(sanitizeMsg({ role: "user", content: "a\0b" })).toEqual({ role: "user", content: "a�b" })
    expect(sanitizeMsg({ role: "tool", content: "r", status: "ok", name: "read_file" })).toEqual({ role: "tool", content: "r", name: "read_file", status: "ok" })
    expect(sanitizeMsg({ role: "assistant", content: "x", reasoning: "" })).toEqual({ role: "assistant", content: "x", reasoning: "" })
  })

  test("keeps valid ids, origin, usage and extras", () => {
    const a = sanitizeMsg({
      role: "assistant",
      content: "",
      reasoning: "",
      toolCalls: [{ id: "call_9", name: "read_file", arguments: { path: "a" } }],
      origin: { provider: "nvidia", model: "z-ai/glm-5.3-flash" },
      usage: { prompt: 10, completion: 2, cached: 4 },
      extras: { key: "nvidia:z-ai/glm-5.3-flash", data: { reasoning_content: "r" } },
    }) as AssistantMsg
    expect(a.toolCalls![0]!.id).toBe("call_9")
    expect(a.origin).toEqual({ provider: "nvidia", model: "z-ai/glm-5.3-flash" })
    expect(a.usage).toEqual({ prompt: 10, completion: 2, cached: 4 })
    expect(a.extras).toEqual({ key: "nvidia:z-ai/glm-5.3-flash", data: { reasoning_content: "r" } })
    expect(sanitizeMsg({ role: "tool", content: "r", toolCallId: "call_9" })).toEqual({ role: "tool", content: "r", toolCallId: "call_9" })
  })

  test("drops malformed v2 fields", () => {
    const a = sanitizeMsg({
      role: "assistant",
      content: "c",
      toolCalls: [{ id: "bad id with spaces", name: "x", arguments: {} }],
      origin: { provider: "UPPER CASE", model: "m" },
      usage: { prompt: -1, completion: 2 },
      extras: { key: "k", data: "x".repeat(EXTRAS_MAX_BYTES + 1) },
    }) as AssistantMsg
    expect(a).toEqual({ role: "assistant", content: "c", toolCalls: [{ name: "x", arguments: {} }] })
    expect(sanitizeMsg({ role: "tool", content: "r", toolCallId: 5 })).toEqual({ role: "tool", content: "r" })
  })

  test("image parts: kept only inside the images folder and well formed", () => {
    const ref = { path: "/data/images/ab.jpg", sha256: "a".repeat(64), mime: "image/jpeg" as const, width: 10, height: 20, bytes: 300 }
    const ok = sanitizeMsg({ role: "user", content: "see", parts: [{ type: "text", text: "see" }, { type: "image", ref }] }, { imagesDir: "/data/images" })
    expect(ok).toEqual({ role: "user", content: "see", parts: [{ type: "text", text: "see" }, { type: "image", ref }] })
    const out = sanitizeMsg({ role: "user", content: "see", parts: [{ type: "image", ref: { ...ref, path: "/etc/passwd" } }] }, { imagesDir: "/data/images" })
    expect(out).toEqual({ role: "user", content: "see" })
    expect(sanitizeMsg({ role: "user", content: "see", parts: [{ type: "image", ref }] })).toEqual({ role: "user", content: "see" })
    const tool = sanitizeMsg({ role: "tool", content: "shot", parts: [{ type: "image", ref: { ...ref, mime: "image/gif" } }] }, { imagesDir: "/data/images" })
    expect(tool).toEqual({ role: "tool", content: "shot" })
  })

  test("image parts: traversal, subdirectories and sibling folders are rejected; a file named ..x is not", () => {
    const ref = { sha256: "b".repeat(64), mime: "image/png" as const, width: 1, height: 1, bytes: 9 }
    const keep = (path: string) => sanitizeMsg({ role: "user", content: "c", parts: [{ type: "image", ref: { ...ref, path } }] }, { imagesDir: "/data/images" })
    const dropped: Msg = { role: "user", content: "c" }
    expect(keep("/data/images/../secret.png")).toEqual(dropped)
    expect(keep("/data/images/../../etc/passwd")).toEqual(dropped)
    expect(keep("/data/images")).toEqual(dropped)
    expect(keep("/data/images/..")).toEqual(dropped)
    expect(keep("/data/images/sub/a.png")).toEqual(dropped)
    expect(keep("/data/images/sub\\a.png")).toEqual(dropped)
    expect(keep("/data/images-evil/a.png")).toEqual(dropped)
    expect(keep("/data/images-evil")).toEqual(dropped)
    expect(keep("/data/images/..x.png")).toEqual({ role: "user", content: "c", parts: [{ type: "image", ref: { ...ref, path: "/data/images/..x.png" } }] })
    expect(keep("/data/images/./a.png")).toEqual({ role: "user", content: "c", parts: [{ type: "image", ref: { ...ref, path: "/data/images/a.png" } }] })
  })
})

describe("call ids and the v1 migration", () => {
  const v1: Msg[] = [
    { role: "system", content: "s" },
    { role: "user", content: "q" },
    { role: "assistant", content: "", reasoning: "", toolCalls: [{ name: "read_file", arguments: { path: "a" } }, { name: "bash", arguments: { command: "ls" } }] },
    { role: "tool", content: "A", status: "ok" },
    { role: "tool", content: "B", status: "ok" },
    { role: "assistant", content: "done", reasoning: "" },
  ]

  test("assignCallIds pairs results with calls by position and keeps existing ids", () => {
    const out = assignCallIds(v1)
    const a = out[2] as AssistantMsg
    expect(a.toolCalls!.map((c) => c.id)).toEqual(["call_1", "call_2"])
    expect(out.slice(3, 5).map((m) => (m as { toolCallId?: string }).toolCallId)).toEqual(["call_1", "call_2"])
    expect(out[5]).toBe(v1[5]!)
    expect(v1[2]).toEqual({ role: "assistant", content: "", reasoning: "", toolCalls: [{ name: "read_file", arguments: { path: "a" } }, { name: "bash", arguments: { command: "ls" } }] })
    const again = assignCallIds(out)
    expect(again).toEqual(out)
    const mixed = assignCallIds([
      { role: "assistant", content: "", toolCalls: [{ id: "call_1", name: "x", arguments: {} }, { name: "y", arguments: {} }] },
      { role: "tool", content: "1" },
      { role: "tool", content: "2" },
    ])
    expect((mixed[0] as AssistantMsg).toolCalls!.map((c) => c.id)).toEqual(["call_1", "call_2"])
    expect(mixed.slice(1).map((m) => (m as { toolCallId?: string }).toolCallId)).toEqual(["call_1", "call_2"])
  })

  test("a tool message after a user message gets no id", () => {
    const out = assignCallIds([{ role: "user", content: "q" }, { role: "tool", content: "stray" }])
    expect(out[1]).toEqual({ role: "tool", content: "stray" })
  })

  test("migrateV1Messages adds ids and the local origin to assistants only", () => {
    const out = migrateV1Messages(v1)
    expect(out.filter((m) => m.role === "assistant").every((m) => (m as AssistantMsg).origin?.provider === "local")).toBe(true)
    expect(out[1]).toEqual({ role: "user", content: "q" })
    expect(originOf({ role: "assistant", content: "" })).toEqual(LOCAL_ORIGIN)
  })

  test("migrateV1Messages gives each assistant its own origin object; LOCAL_ORIGIN is frozen", () => {
    const out = migrateV1Messages(v1).filter((m): m is AssistantMsg => m.role === "assistant")
    expect(out.length).toBe(2)
    for (const a of out) {
      expect(a.origin).toEqual(LOCAL_ORIGIN)
      expect(a.origin).not.toBe(LOCAL_ORIGIN)
    }
    expect(out[0]!.origin).not.toBe(out[1]!.origin)
    out[0]!.origin!.model = "changed"
    expect(LOCAL_ORIGIN).toEqual({ provider: "local", model: "qwen3-30b-a3b" })
    expect(out[1]!.origin!.model).toBe("qwen3-30b-a3b")
    expect(Object.isFrozen(LOCAL_ORIGIN)).toBe(true)
    expect(() => {
      ;(LOCAL_ORIGIN as { model: string }).model = "x"
    }).toThrow()
  })
})
