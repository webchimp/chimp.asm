import { afterEach, describe, expect, test } from "bun:test"
import type { Msg } from "../src/core/conversation"
import { createEgress } from "../src/net/egress"
import { OpenAICompatProvider } from "../src/providers/openai-compat"
import { genericParseError, retryAfterMs } from "../src/providers/profiles/common"
import { openrouterProfile } from "../src/providers/profiles/openrouter"
import { ProviderError, type GenRequest, type StreamEvent } from "../src/providers/types"
import { chunk, DONE, startFakeOpenAI, usageChunk, type FakeServer } from "./fixtures/fake-openai"

let server: FakeServer | null = null
afterEach(() => server?.stop())

function provider(steps: Parameters<typeof startFakeOpenAI>[0], o: { level?: "no-train" | "any"; timeouts?: { firstEventMs: number; idleMs: number }; models?: unknown } = {}) {
  server = startFakeOpenAI(steps, { models: o.models })
  const egress = createEgress({ level: () => o.level ?? "any", consent: async () => true, secretValues: () => ["sk-or-v1-test-key-123456"], webInLocal: false })
  return new OpenAICompatProvider({ profile: openrouterProfile, key: "sk-or-v1-test-key-123456", egress, level: () => o.level ?? "any", baseUrl: server.url, timeouts: o.timeouts })
}
const conv = (msgs: Msg[]) => ({ messages: [{ role: "system" as const, content: "s" }, ...msgs] })
const req = (o: Partial<GenRequest> = {}): GenRequest => ({ conv: conv([{ role: "user", content: "hi" }]), model: "m:free", tools: [], maxTokens: 8192, think: true, class: "heavy", system: "SYS", ...o })

describe("openai-compatible client (OpenRouter profile)", () => {
  test("request shape: stream, usage, auto tools, max_tokens, attribution headers, bearer key", async () => {
    const p = provider([{ kind: "sse", events: [chunk({ content: "Hi" }, "stop"), usageChunk(5, 1), DONE] }])
    const r = await p.generate(req(), () => {}, new AbortController().signal)
    expect(r).toMatchObject({ finish: "stop", usage: { prompt: 5, completion: 1 } })
    expect(r.msg).toMatchObject({ role: "assistant", content: "Hi", origin: { provider: "openrouter", model: "m:free" } })
    const sent = server!.requests[0]!
    expect(sent.path).toBe("/v1/chat/completions")
    expect(sent.headers.authorization).toBe("Bearer sk-or-v1-test-key-123456")
    expect(sent.headers["x-title"]).toBe("chimp")
    expect(sent.body).toMatchObject({ model: "m:free", stream: true, stream_options: { include_usage: true }, max_tokens: 8192, messages: [{ role: "system", content: "SYS" }, { role: "user", content: "hi" }] })
    expect(sent.body.tool_choice).toBeUndefined()
  })

  test("no-train sends provider.data_collection deny; any does not", async () => {
    let p = provider([{ kind: "sse", events: [chunk({ content: "x" }, "stop"), DONE] }], { level: "no-train" })
    await p.generate(req(), () => {}, new AbortController().signal)
    expect(server!.requests[0]!.body.provider).toEqual({ data_collection: "deny" })
    server!.stop()
    p = provider([{ kind: "sse", events: [chunk({ content: "x" }, "stop"), DONE] }])
    await p.generate(req(), () => {}, new AbortController().signal)
    expect(server!.requests[0]!.body.provider).toBeUndefined()
  })

  test("tool calls come back as records with ids and the extras of this model", async () => {
    const tools = [{ name: "read_file", description: "r", parameters: { type: "object" as const, properties: {} } }]
    const p = provider([
      {
        kind: "sse",
        events: [
          ": OPENROUTER PROCESSING\n\n",
          chunk({ reasoning: "think", reasoning_details: [{ type: "reasoning.text", text: "think" }] }),
          chunk({ tool_calls: [{ index: 0, id: "call_x", type: "function", function: { name: "read_file", arguments: '{"path":"a"}' } }] }),
          chunk({}, "tool_calls"),
          DONE,
        ],
      },
    ])
    const ev: StreamEvent[] = []
    const r = await p.generate(req({ tools }), (e) => ev.push(e), new AbortController().signal)
    expect(server!.requests[0]!.body).toMatchObject({ tool_choice: "auto", tools: [{ type: "function", function: tools[0] }] })
    expect(r.finish).toBe("tool_calls")
    expect(r.msg.toolCalls).toEqual([{ id: "call_x", name: "read_file", arguments: { path: "a" } }])
    expect(r.msg.reasoning).toBe("think")
    expect(r.msg.extras).toEqual({ key: "openrouter:m:free", data: { message: { reasoning_details: [{ type: "reasoning.text", text: "think" }] }, calls: {} } })
    expect(ev.some((e) => e.type === "visible")).toBe(true)
  })

  test("errors are classified: 429 with retry-after, daily, 401, 402, 404, 5xx, an SSE error before anything visible", async () => {
    const cases: [object, string][] = [
      [{ kind: "json", status: 429, body: { error: { message: "slow" } }, headers: { "retry-after": "3" } }, "minute"],
      [{ kind: "json", status: 429, body: { error: { message: "Rate limit exceeded: free-models-per-day" } }, headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(Date.now() + 5 * 3600_000) } }, "daily"],
      [{ kind: "json", status: 401, body: { error: { message: "bad key sk-or-v1-test-key-123456" } } }, "auth"],
      [{ kind: "json", status: 402, body: "no credits" }, "payment"],
      [{ kind: "json", status: 404, body: { error: { message: "no endpoints" } } }, "catalog"],
      [{ kind: "json", status: 503, body: "busy" }, "transient"],
      [{ kind: "sse", events: [chunk({}, "error", { error: { code: 502, message: "upstream" } })] }, "transient"],
    ]
    for (const [step, kind] of cases) {
      const p = provider([step as never])
      let err: unknown
      try {
        await p.generate(req(), () => {}, new AbortController().signal)
      } catch (e) {
        err = e
      }
      expect([kind, err instanceof ProviderError ? (err as ProviderError).cls.kind : String(err)]).toEqual([kind, kind])
      expect(String((err as Error).message)).not.toContain("sk-or-v1-test-key-123456")
      server!.stop()
    }
  })

  test("timeouts: first event and idle; a cut after visible text is visible", async () => {
    let p = provider([{ kind: "hang" }], { timeouts: { firstEventMs: 150, idleMs: 150 } })
    await expect(p.generate(req(), () => {}, new AbortController().signal)).rejects.toMatchObject({ cls: { kind: "transient" } })
    server!.stop()
    p = provider([{ kind: "sse", events: [chunk({ content: "partial" })], hangAfter: true }], { timeouts: { firstEventMs: 1000, idleMs: 150 } })
    await expect(p.generate(req(), () => {}, new AbortController().signal)).rejects.toMatchObject({ visible: true })
    server!.stop()
    // delayMs: sin la pausa, Bun corta la conexión antes de mandar el primer trozo y no hay nada visible que cortar
    p = provider([{ kind: "sse", events: [chunk({ content: "partial" }), chunk({ content: "more" })], cutAfter: 1, delayMs: 20 }])
    await expect(p.generate(req(), () => {}, new AbortController().signal)).rejects.toMatchObject({ visible: true, cls: { kind: "transient" } })
  })

  test("Esc: the partial answer is kept, unfinished calls are dropped", async () => {
    const p = provider([{ kind: "sse", events: [chunk({ content: "Half an" }), chunk({ tool_calls: [{ index: 0, id: "c", function: { name: "x", arguments: "{" } }] })], hangAfter: true, delayMs: 20 }])
    const ac = new AbortController()
    const r = p.generate(req(), (e) => {
      if (e.type === "call-delta") ac.abort()
    }, ac.signal)
    const res = await r
    expect(res.finish).toBe("interrupted")
    expect(res.msg.content).toBe("Half an")
    expect(res.msg.toolCalls).toBeUndefined()
  })

  test("catalog from /models: only :free models, never openrouter/free; context and modalities", async () => {
    const p = provider([], {
      models: {
        data: [
          { id: "nvidia/nemotron-3-ultra-550b-a55b:free", context_length: 1000000, top_provider: { max_completion_tokens: 65536 }, architecture: { input_modalities: ["text"] }, supported_parameters: ["tools", "reasoning"] },
          { id: "nvidia/nemotron-3.5-super-vl:free", context_length: 1000000, architecture: { input_modalities: ["text", "image"] }, supported_parameters: ["tools"] },
          { id: "openrouter/free", context_length: 200000 },
          { id: "paid/model", context_length: 1 },
        ],
      },
    })
    const ms = await p.refreshModels()
    expect(ms.map((m) => [m.id, m.vision, m.tools, m.context])).toEqual([
      ["nvidia/nemotron-3-ultra-550b-a55b:free", false, true, 1000000],
      ["nvidia/nemotron-3.5-super-vl:free", true, true, 1000000],
    ])
  })

  test("helpers: retry-after in seconds, as a date and x-ratelimit-reset in ms", () => {
    const now = 1_000_000
    expect(retryAfterMs(new Headers({ "retry-after": "7" }), now)).toBe(7000)
    expect(retryAfterMs(new Headers({ "x-ratelimit-reset": String(now + 4000) }), now)).toBe(4000)
    expect(genericParseError(400, new Headers(), { error: { message: "This model's maximum context length is 8192 tokens" } }, now)).toEqual({ kind: "size" })
  })
})
