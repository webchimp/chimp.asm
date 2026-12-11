import { afterEach, describe, expect, test } from "bun:test"
import { CALL_ID_RE, sanitizeMsg, type Msg } from "../src/core/conversation"
import { createEgress } from "../src/net/egress"
import { modelList, OpenAICompatProvider, safeCallId } from "../src/providers/openai-compat"
import { genericParseError, retryAfterMs } from "../src/providers/profiles/common"
import { nextUtcMidnight, openrouterParseError, openrouterProfile } from "../src/providers/profiles/openrouter"
import type { ProviderProfile } from "../src/providers/profiles/types"
import { ProviderError, type GenRequest, type StreamEvent } from "../src/providers/types"
import { chunk, DONE, startFakeOpenAI, usageChunk, type FakeServer } from "./fixtures/fake-openai"

let server: FakeServer | null = null
afterEach(() => server?.stop())

const KEY = "sk-or-v1-test-key-123456"
type Opts = { level?: "no-train" | "any"; timeouts?: { firstEventMs: number; idleMs: number; catalogMs?: number; firstEventMaxMs?: number; keepAliveRecentMs?: number }; models?: unknown; key?: unknown; consent?: () => Promise<boolean>; profile?: ProviderProfile; baseUrl?: string }
function provider(steps: Parameters<typeof startFakeOpenAI>[0], o: Opts = {}) {
  server = startFakeOpenAI(steps, { models: o.models, key: o.key })
  const egress = createEgress({ level: () => o.level ?? "any", consent: o.consent ?? (async () => true), secretValues: () => [KEY], webInLocal: false })
  return new OpenAICompatProvider({ profile: o.profile ?? openrouterProfile, key: KEY, egress, level: () => o.level ?? "any", baseUrl: o.baseUrl ?? server.url, timeouts: o.timeouts })
}
/** El error con el que termina `p`, o un fallo de la prueba si no lanzó. */
async function errorOf(p: Promise<unknown>): Promise<ProviderError> {
  try {
    await p
  } catch (e) {
    if (e instanceof ProviderError) return e
    throw e
  }
  throw new Error("expected a ProviderError")
}
/** `p`, o un error si sigue esperando a los `ms` (una prueba de relojes que falla no se cuelga hasta el tope de bun). */
function within<T>(p: Promise<T>, ms: number): Promise<T> {
  let t: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<never>((_, rej) => {
    t = setTimeout(() => rej(new Error(`still waiting after ${ms} ms`)), ms)
  })
  return Promise.race([p, late]).finally(() => clearTimeout(t))
}
const writeTool = [{ name: "write_file", description: "w", parameters: { type: "object" as const, properties: {} } }]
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

  // SP7: OpenRouter manda ": OPENROUTER PROCESSING" mientras el modelo no contesta; si eso reinicia los relojes, un stream
  // trabado espera hasta el 504 de la pasarela (~300 s). Solo estira la espera del primer evento, hasta su tope
  test("keep-alive comments extend only the first-event wait, up to its cap (not the base limit, not forever)", async () => {
    const p = provider([{ kind: "sse", events: [], keepAliveMs: 50 }], { timeouts: { firstEventMs: 200, idleMs: 200, firstEventMaxMs: 900, keepAliveRecentMs: 150 } })
    const t0 = Date.now()
    const err = await errorOf(within(p.generate(req(), () => {}, new AbortController().signal), 4000))
    const ms = Date.now() - t0
    expect(err.cls).toEqual({ kind: "transient", stalled: true })
    expect(err.message).toContain("no response within the time limit")
    expect(ms).toBeGreaterThanOrEqual(850)
    expect(ms).toBeLessThan(2000)
  })

  test("without keep-alive comments the first event fails at the base limit", async () => {
    const p = provider([{ kind: "sse", events: [], hangAfter: true }], { timeouts: { firstEventMs: 200, idleMs: 200, firstEventMaxMs: 900, keepAliveRecentMs: 150 } })
    const t0 = Date.now()
    const err = await errorOf(within(p.generate(req(), () => {}, new AbortController().signal), 4000))
    const ms = Date.now() - t0
    expect(err.cls).toEqual({ kind: "transient", stalled: true })
    expect(ms).toBeGreaterThanOrEqual(180)
    expect(ms).toBeLessThan(700)
  })

  test("keep-alive comments after some reasoning do not reset or extend the idle timer", async () => {
    const p = provider([{ kind: "sse", events: [": OPENROUTER PROCESSING\n\n", chunk({ reasoning: "hmm" })], keepAliveMs: 50 }], { timeouts: { firstEventMs: 300, idleMs: 300, firstEventMaxMs: 5000, keepAliveRecentMs: 150 } })
    const t0 = Date.now()
    const err = await errorOf(within(p.generate(req(), () => {}, new AbortController().signal), 4000))
    expect(err).toMatchObject({ visible: false, cls: { kind: "transient", stalled: true } })
    expect(Date.now() - t0).toBeLessThan(1500)
  })

  test("chunks with only the role or an empty delta do not reset the timers", async () => {
    const roles = Array.from({ length: 30 }, () => chunk({ role: "assistant" }))
    let p = provider([{ kind: "sse", events: roles, delayMs: 50 }], { timeouts: { firstEventMs: 300, idleMs: 300, firstEventMaxMs: 5000, keepAliveRecentMs: 150 } })
    let t0 = Date.now()
    let err = await errorOf(within(p.generate(req(), () => {}, new AbortController().signal), 4000))
    expect(err).toMatchObject({ visible: false, cls: { kind: "transient", stalled: true } })
    expect(Date.now() - t0).toBeLessThan(1000)
    server!.stop()
    const empties = [chunk({ content: "a" }), ...Array.from({ length: 30 }, () => chunk({}))]
    p = provider([{ kind: "sse", events: empties, delayMs: 50 }], { timeouts: { firstEventMs: 300, idleMs: 300, firstEventMaxMs: 5000, keepAliveRecentMs: 150 } })
    t0 = Date.now()
    err = await errorOf(within(p.generate(req(), () => {}, new AbortController().signal), 4000))
    expect(err).toMatchObject({ visible: true, cls: { kind: "transient", stalled: true } })
    expect(Date.now() - t0).toBeLessThan(1000)
  })

  test("Esc during a stream of only keep-alive comments ends as interrupted, not stalled", async () => {
    const p = provider([{ kind: "sse", events: [], keepAliveMs: 50 }], { timeouts: { firstEventMs: 200, idleMs: 200, firstEventMaxMs: 3000, keepAliveRecentMs: 150 } })
    const ac = new AbortController()
    // después del primer vencimiento (200 ms), que el keep-alive estiró
    setTimeout(() => ac.abort(), 500)
    const r = await within(p.generate(req(), () => {}, ac.signal), 4000)
    expect(r.finish).toBe("interrupted")
  })

  test("keep-alive comments between useful data: no timeout while the data keeps coming", async () => {
    const events: (string | object)[] = []
    for (let i = 0; i < 6; i++) events.push(": keepalive\n\n", chunk({ content: `${i}` }))
    events.push(chunk({}, "stop"), DONE)
    // un dato cada 100 ms con relojes de 250 ms: el stream entero (~650 ms) dura más que los dos relojes
    const p = provider([{ kind: "sse", events, delayMs: 50 }], { timeouts: { firstEventMs: 250, idleMs: 250 } })
    const r = await p.generate(req(), () => {}, new AbortController().signal)
    expect(r.finish).toBe("stop")
    expect(r.msg.content).toBe("012345")
  })

  test("gateway timeouts 504/524 are a stalled transient; 502/503 a gateway transient; a plain 500 neither", async () => {
    for (const status of [504, 524]) expect(genericParseError(status, new Headers(), "x", 0)).toEqual({ kind: "transient", stalled: true })
    for (const status of [502, 503]) expect(genericParseError(status, new Headers(), "x", 0)).toEqual({ kind: "transient", gateway: true })
    expect(genericParseError(500, new Headers(), "x", 0)).toEqual({ kind: "transient" })
    let p = provider([{ kind: "json", status: 504, body: { error: { message: "Gateway Timeout" } } }])
    expect((await errorOf(p.generate(req(), () => {}, new AbortController().signal))).cls).toEqual({ kind: "transient", stalled: true })
    server!.stop()
    p = provider([{ kind: "json", status: 524, body: "A timeout occurred" }])
    expect((await errorOf(p.generate(req(), () => {}, new AbortController().signal))).cls).toEqual({ kind: "transient", stalled: true })
    server!.stop()
    p = provider([{ kind: "json", status: 503, body: { error: { message: "Service Unavailable" } } }])
    expect((await errorOf(p.generate(req(), () => {}, new AbortController().signal))).cls).toEqual({ kind: "transient", gateway: true })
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
    const now = Date.UTC(2026, 11, 1, 23, 30, 0)
    expect(retryAfterMs(new Headers({ "retry-after": "7" }), now)).toBe(7000)
    expect(retryAfterMs(new Headers({ "x-ratelimit-reset": String(now + 4000) }), now)).toBe(4000)
    expect(genericParseError(400, new Headers(), { error: { message: "This model's maximum context length is 8192 tokens" } }, now)).toEqual({ kind: "size" })
  })

  test("retryAfterMs with a real clock: ms epoch, s epoch, relative seconds, dates, Groq durations, junk", () => {
    const now = Date.UTC(2026, 11, 1, 23, 30, 0)
    const cases: [Record<string, string>, number | undefined][] = [
      [{ "x-ratelimit-reset": String(now + 4000) }, 4000],
      [{ "x-ratelimit-reset": String(Date.UTC(2026, 11, 2)) }, 30 * 60_000],
      [{ "x-ratelimit-reset": String(Math.floor(now / 1000) + 30) }, 30_000],
      [{ "x-ratelimit-reset": String(now / 1000 + 30.5) }, 30_500],
      [{ "x-ratelimit-reset": "30" }, 30_000],
      [{ "x-ratelimit-reset": "0.5" }, 500],
      [{ "x-ratelimit-reset": String(now - 2000) }, 0],
      [{ "x-ratelimit-reset": String(Math.floor(now / 1000) - 5) }, 0],
      [{ "retry-after": "3" }, 3000],
      [{ "retry-after": new Date(now + 10_000).toUTCString() }, 10_000],
      [{ "retry-after": "-1" }, undefined],
      [{ "retry-after": "abc", "x-ratelimit-reset": "5" }, 5000],
      [{ "x-ratelimit-reset-requests": "2m59.56s" }, 179_560],
      [{ "x-ratelimit-reset-requests": "500ms" }, 500],
      [{ "x-ratelimit-reset-requests": "1h2m3s" }, 3_723_000],
      [{ "x-ratelimit-reset-requests": "soon" }, undefined],
    ]
    for (const [h, want] of cases) expect([h, retryAfterMs(new Headers(h), now)]).toEqual([h, want])
    // relativos aunque el reloj sea chico
    expect(retryAfterMs(new Headers({ "x-ratelimit-reset": "30" }), 0)).toBe(30_000)
    expect(retryAfterMs(new Headers({ "x-ratelimit-reset": "30" }), 1000)).toBe(30_000)
  })

  test("a finish_reason length in the middle of a call's arguments never returns a runnable call", async () => {
    const p = provider([
      {
        kind: "sse",
        events: [
          chunk({ tool_calls: [{ index: 0, id: "call_ok", type: "function", function: { name: "write_file", arguments: '{"path":"b.txt","content":"x"}' } }] }),
          chunk({ tool_calls: [{ index: 1, id: "call_1", type: "function", function: { name: "write_file", arguments: '{"path":"a.txt","content":"line1\\nline2\\nli' } }] }),
          chunk({}, "length"),
          DONE,
        ],
      },
    ])
    const r = await p.generate(req({ tools: writeTool }), () => {}, new AbortController().signal)
    expect(r.finish).toBe("length")
    expect(r.msg.toolCalls).toEqual([
      { id: "call_ok", name: "write_file", arguments: { path: "b.txt", content: "x" } },
      { id: "call_1", name: "", arguments: "", invalidRaw: '{"path":"a.txt","content":"line1\\nline2\\nli' },
    ])
  })

  test("a stream closed without [DONE] nor finish_reason is a transient error (visible once something was shown)", async () => {
    let p = provider([{ kind: "sse", events: [chunk({ content: "ok " }), chunk({ tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "write_file", arguments: '{"path":"a.txt","content":"hello wor' } }] })] }])
    let e = await errorOf(p.generate(req({ tools: writeTool }), () => {}, new AbortController().signal))
    expect([e.cls, e.visible]).toEqual([{ kind: "transient" }, true])
    server!.stop()
    p = provider([{ kind: "sse", events: [chunk({ content: "The answer is" })] }])
    e = await errorOf(p.generate(req(), () => {}, new AbortController().signal))
    expect([e.cls, e.visible]).toEqual([{ kind: "transient" }, true])
    server!.stop()
    p = provider([{ kind: "sse", events: [": OPENROUTER PROCESSING\n\n"] }])
    e = await errorOf(p.generate(req(), () => {}, new AbortController().signal))
    expect([e.cls, e.visible]).toEqual([{ kind: "transient" }, false])
    server!.stop()
    // con finish_reason pero sin [DONE] la respuesta está completa
    p = provider([{ kind: "sse", events: [chunk({ content: "Done." }, "stop")] }])
    expect(await p.generate(req(), () => {}, new AbortController().signal)).toMatchObject({ finish: "stop", msg: { content: "Done." } })
  })

  test("the first-event timer starts after consent: a slow consent dialog is not a timeout", async () => {
    const p = provider([{ kind: "sse", events: [chunk({ content: "x" }, "stop"), DONE] }], { consent: () => new Promise((r) => setTimeout(() => r(true), 400)), timeouts: { firstEventMs: 150, idleMs: 150 } })
    expect(await p.generate(req(), () => {}, new AbortController().signal)).toMatchObject({ finish: "stop", msg: { content: "x" } })
  })

  test("an already aborted signal returns interrupted without asking consent or sending anything", async () => {
    let asked = 0
    const p = provider([{ kind: "sse", events: [chunk({ content: "x" }, "stop"), DONE] }], {
      consent: async () => {
        asked++
        return true
      },
    })
    const ac = new AbortController()
    ac.abort()
    const r = await p.generate(req(), () => {}, ac.signal)
    expect([r.finish, r.msg.content, r.msg.toolCalls, asked, server!.requests.length]).toEqual(["interrupted", "", undefined, 0, 0])
  })

  test("SSE error events are classified by their numeric code (429 daily or per minute, 400 size), 502 without one", async () => {
    const cases: [object, unknown][] = [
      [{ error: { code: 429, message: "Rate limit exceeded: free-models-per-day" } }, "daily"],
      [{ error: { code: 429, message: "Rate limit exceeded: free-models-per-min." } }, { kind: "minute" }],
      [{ error: { code: 400, message: "This endpoint's maximum context length is 131072 tokens" } }, { kind: "size" }],
      // sin código cuenta como 502: la pasarela dice que el modelo de atrás falló (gateway, SP7)
      [{ error: { message: "upstream" } }, { kind: "transient", gateway: true }],
    ]
    for (const [err, want] of cases) {
      const p = provider([{ kind: "sse", events: [chunk({}, "error", err)] }])
      const e = await errorOf(p.generate(req(), () => {}, new AbortController().signal))
      if (want === "daily") {
        expect(e.cls.kind).toBe("daily")
        const at = (e.cls as { resetAt?: number }).resetAt!
        expect(at > Date.now() && at % 86_400_000 === 0).toBe(true)
        expect(e.status).toBe(429)
      } else expect(e.cls).toEqual(want as never)
      server!.stop()
    }
  })

  test("OpenRouter: 404 data policy is privacy, 403 moderation is not auth, other 403 is auth", async () => {
    const cases: [object, string, string][] = [
      [{ kind: "json", status: 404, body: { error: { message: "No endpoints found matching your data policy (Free model training). Configure: https://openrouter.ai/settings/privacy", code: 404 } } }, "privacy", "data policy"],
      [{ kind: "json", status: 403, body: { error: { message: "Your input was flagged", code: 403, metadata: { reasons: ["x"] } } } }, "transient", "moderation"],
      [{ kind: "json", status: 403, body: { error: { message: "forbidden" } } }, "auth", "HTTP 403"],
    ]
    for (const [step, kind, msg] of cases) {
      const p = provider([step as never])
      const e = await errorOf(p.generate(req(), () => {}, new AbortController().signal))
      expect([e.cls.kind as string, e.message.includes(msg)]).toEqual([kind, true])
      server!.stop()
    }
  })

  test("OpenRouter 429: reset from error.metadata.headers, else the HTTP headers, else the next UTC midnight", () => {
    const now = Date.UTC(2026, 11, 1, 23, 0, 0)
    const mid = Date.UTC(2026, 11, 2)
    expect(openrouterProfile.dailyResetAt!(now)).toBe(mid)
    expect(nextUtcMidnight(Date.UTC(2026, 11, 31, 0, 0, 0))).toBe(Date.UTC(2027, 0, 1))
    const meta = { error: { message: "Rate limit exceeded: free-models-per-day. Add 10 credits", code: 429, metadata: { headers: { "X-RateLimit-Limit": "50", "X-RateLimit-Remaining": "0", "X-RateLimit-Reset": String(mid + 5000) } } } }
    expect(openrouterParseError(429, new Headers(), meta, now)).toEqual({ kind: "daily", resetAt: mid + 5000 })
    expect(openrouterParseError(429, new Headers({ "x-ratelimit-reset": String(mid) }), { error: { message: "Rate limit exceeded: free-models-per-day" } }, now)).toEqual({ kind: "daily", resetAt: mid })
    expect(openrouterParseError(429, new Headers(), { error: { message: "Rate limit exceeded: free-models-per-day" } }, now)).toEqual({ kind: "daily", resetAt: mid })
    const perMin = { error: { message: "Rate limit exceeded: free-models-per-min.", code: 429, metadata: { headers: { "X-RateLimit-Reset": String(now + 20_000) } } } }
    expect(openrouterParseError(429, new Headers(), perMin, now)).toEqual({ kind: "minute", retryAfterMs: 20_000 })
    expect(openrouterParseError(429, new Headers(), { error: { message: "nvidia/x:free is temporarily rate-limited upstream.", code: 429, metadata: { raw: "Quota exceeded per day", provider_name: "NVIDIA" } } }, now)).toEqual({ kind: "minute" })
  })

  test("/models and /key have a time limit and follow the caller's signal", async () => {
    const hang = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Promise<Response>(() => {}) })
    try {
      const p = provider([], { baseUrl: `http://127.0.0.1:${hang.port}/v1`, timeouts: { firstEventMs: 1000, idleMs: 1000, catalogMs: 150 } })
      const t = Date.now()
      const e = await errorOf(p.refreshModels())
      expect([e.cls.kind, e.message.includes("time limit"), Date.now() - t < 1500]).toEqual(["transient", true, true])
      const ac = new AbortController()
      setTimeout(() => ac.abort(), 50)
      const k = await errorOf(new OpenAICompatProvider({ profile: openrouterProfile, key: KEY, egress: createEgress({ level: () => "any", consent: async () => true, secretValues: () => [KEY], webInLocal: false }), level: () => "any", baseUrl: `http://127.0.0.1:${hang.port}/v1` }).keyInfo(ac.signal))
      expect([k.cls.kind, k.message.includes("cancelled")]).toEqual(["transient", true])
    } finally {
      hang.stop(true)
    }
  })

  test("/key: free_model_daily_requests, else a daily rate_limit, else is_free_tier (credits in limit_remaining are not requests)", async () => {
    const shapes: [unknown, object][] = [
      [{ data: { free_model_daily_requests: { count: 3, limit: 1000, remaining: 997 } } }, { rpdLimit: 1000, rpdRemaining: 997 }],
      [{ data: { label: "k", usage: 0, limit: null, is_free_tier: false, limit_remaining: null, rate_limit: { requests: 20, interval: "1m" } } }, { rpdLimit: 1000 }],
      [{ data: { is_free_tier: true, limit_remaining: 0 } }, { rpdLimit: 50 }],
      [{ data: { rate_limit: { requests: 200, interval: "1d" } } }, { rpdLimit: 200 }],
      [{ data: {} }, {}],
    ]
    for (const [key, want] of shapes) {
      const p = provider([], { key })
      expect(await p.keyInfo()).toEqual(want)
      expect(server!.requests.at(-1)).toMatchObject({ method: "GET", path: "/v1/key", headers: { authorization: `Bearer ${KEY}` } })
      server!.stop()
    }
  })

  test("catalog: a model without context_length keeps no window, so window() uses its default", async () => {
    const p = provider([], { models: { data: [{ id: "a/b:free", supported_parameters: ["tools"] }, { id: "c/d:free", context_length: 0 }] } })
    const ms = await p.refreshModels()
    expect(ms.map((m) => m.context)).toEqual([undefined, undefined])
    expect(p.window("a/b:free").context).toBe(32768)
  })

  test("catalog: reasoning.mandatory of /models becomes reasoningMandatory (kept through the cache)", async () => {
    const p = provider([], {
      models: {
        data: [
          { id: "meta/muse-ember-1.1:free", supported_parameters: ["tools", "reasoning"], reasoning: { mandatory: true, supported_efforts: ["max", "low", "minimal"] } },
          { id: "nvidia/nemotron-3.5-lightning:free", supported_parameters: ["tools", "reasoning"], reasoning: { mandatory: false } },
          { id: "a/b:free", supported_parameters: ["tools"] },
        ],
      },
    })
    const ms = await p.refreshModels()
    expect(ms.map((m) => [m.id, m.reasoningMandatory])).toEqual([
      ["meta/muse-ember-1.1:free", true],
      ["nvidia/nemotron-3.5-lightning:free", undefined],
      ["a/b:free", undefined],
    ])
    expect(modelList([{ id: "x", reasoningMandatory: true }, { id: "y", reasoningMandatory: "yes" }]).map((m) => m.reasoningMandatory)).toEqual([true, undefined])
  })

  test("a model with mandatory reasoning never gets an effort that turns it off (aux: low, not minimal); a normal one keeps its own", async () => {
    const answer = { kind: "sse" as const, events: [chunk({ content: "x" }, "stop"), DONE] }
    const p = provider([answer, answer, answer, answer], {
      models: {
        data: [
          { id: "must:free", supported_parameters: ["tools", "reasoning"], reasoning: { mandatory: true } },
          { id: "may:free", supported_parameters: ["tools", "reasoning"], reasoning: { mandatory: false } },
        ],
      },
    })
    await p.refreshModels()
    const ac = new AbortController()
    await p.generate(req({ model: "must:free", class: "aux", think: false }), () => {}, ac.signal)
    await p.generate(req({ model: "may:free", class: "aux", think: false }), () => {}, ac.signal)
    await p.generate(req({ model: "must:free", class: "vision", think: false }), () => {}, ac.signal)
    await p.generate(req({ model: "must:free", class: "heavy", think: false }), () => {}, ac.signal)
    const chats = server!.requests.filter((q) => q.path.endsWith("/chat/completions")).map((q) => q.body.reasoning)
    expect(chats).toEqual([{ effort: "low" }, { effort: "minimal" }, { effort: "low" }, { effort: "low" }])
  })

  test("ids of a new answer are kept as the provider sent them, never mapped through the ids of the history", async () => {
    const profile: ProviderProfile = { ...openrouterProfile, idFormat: (n) => `tc${n}` }
    const p = provider([{ kind: "sse", events: [chunk({ tool_calls: [{ index: 0, id: "tc1", type: "function", function: { name: "read_file", arguments: "{}" } }] }), chunk({}, "tool_calls"), DONE] }], { profile })
    const conv: Msg[] = [
      { role: "user", content: "hi" },
      { role: "assistant", content: "", toolCalls: [{ id: "abc", name: "read_file", arguments: {} }] },
      { role: "tool", content: "r", toolCallId: "abc" },
    ]
    const r = await p.generate(req({ conv: { messages: [{ role: "system", content: "s" }, ...conv] }, tools: [{ name: "read_file", description: "r", parameters: { type: "object", properties: {} } }] }), () => {}, new AbortController().signal)
    // la historia salió con el id del formato del perfil…
    expect(server!.requests[0]!.body.messages[2].tool_calls[0].id).toBe("tc1")
    // …y la llamada nueva conserva el suyo, aunque coincida con uno enviado
    expect(r.msg.toolCalls?.[0]?.id).toBe("tc1")
  })

  test("provider call ids that the conversation would drop are replaced by a safe deterministic id (also for extras)", async () => {
    const bad = ["call abc", "call/abc+def=", "x".repeat(129)]
    const run = async () => {
      const p = provider([
        {
          kind: "sse",
          events: [chunk({ tool_calls: bad.map((id, index) => ({ index, id, type: "function", function: { name: "read_file", arguments: "{}" }, thought_signature: `sig${index}` })) }), chunk({}, "tool_calls"), DONE],
        },
      ])
      const r = await p.generate(req({ tools: [{ name: "read_file", description: "r", parameters: { type: "object", properties: {} } }] }), () => {}, new AbortController().signal)
      server!.stop()
      return r
    }
    const r1 = await run()
    const r2 = await run()
    const ids = r1.msg.toolCalls!.map((c) => c.id!)
    expect(ids.every((id) => CALL_ID_RE.test(id))).toBe(true)
    expect(new Set(ids).size).toBe(3)
    expect(r2.msg.toolCalls!.map((c) => c.id)).toEqual(ids)
    expect(Object.keys((r1.msg.extras!.data as { calls: object }).calls)).toEqual(ids)
    // sobreviven a la restauración de la sesión
    expect((sanitizeMsg(r1.msg) as { toolCalls: { id?: string }[] }).toolCalls.map((c) => c.id)).toEqual(ids)
    expect(safeCallId("call_ok-1", 4)).toBe("call_ok-1")
  })
})
