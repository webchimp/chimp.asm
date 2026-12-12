// chimp serve-api (spec SP9 §3, plan B1): el endpoint compatible con OpenAI sobre el ruteo de chimp, con proveedores
// falsos (test/fixtures/fake-openai.ts) y el motor falso para chimp/local.
import { afterEach, describe, expect, test } from "bun:test"
import { chmodSync, existsSync, statSync, symlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { apiRouteDeps, LocalBackend, RouterBackend, runServeApi, serveApiPrivacy } from "../src/api/backend"
import { ApiFailure, loadOrCreateApiKey, startApiServer, type ApiBackend, type ApiOutcome, type ApiServer, type ApiServerOptions } from "../src/api/server"
import { BadRequest, parseChatRequest } from "../src/api/translate"
import { Catalog } from "../src/catalog/models-dev"
import { CliError, parseArgs } from "../src/cli"
import { defaultConfig } from "../src/config"
import type { Chains } from "../src/config-sections"
import { CALL_ID_RE, type Msg } from "../src/core/conversation"
import { EngineClient } from "../src/engine/client"
import { storeImage } from "../src/images"
import { createEgress } from "../src/net/egress"
import { ConsentStore } from "../src/privacy"
import { toOpenAIMessages } from "../src/providers/openai-translate"
import { groqProfile } from "../src/providers/profiles/groq"
import { nvidiaProfile } from "../src/providers/profiles/nvidia"
import { ProviderSet } from "../src/providers/registry"
import { Limiter } from "../src/router/limiter"
import type { StreamEvent } from "../src/providers/types"
import type { RouteDeps } from "../src/router/router"
import { RouterState } from "../src/router/state"
import { Secrets } from "../src/secrets"
import { chunk, DONE, startFakeOpenAI, usageChunk, type FakeStep } from "./fixtures/fake-openai"
import { fakeCommand, tempDir } from "./helpers"

const KEY = "chimp-" + "k".repeat(40)
const stops: (() => void)[] = []
afterEach(() => {
  for (const s of stops.splice(0)) s()
})

const ok = (text: string): FakeStep => ({ kind: "sse", events: [chunk({ content: text }, "stop"), DONE] })
const png = (w: number, h: number) => {
  const b = new Uint8Array(64)
  b.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52])
  new DataView(b.buffer).setUint32(16, w)
  new DataView(b.buffer).setUint32(20, h)
  return b
}

/** Dos proveedores falsos (nvidia:a primero, groq:b después) detrás de RouterBackend y el servidor de la API. */
function rig(nv: FakeStep[], gq: FakeStep[], o: { chains?: Chains; consent?: ConsentStore } = {}) {
  const a = startFakeOpenAI(nv)
  const b = startFakeOpenAI(gq)
  stops.push(a.stop, b.stop)
  const dir = tempDir()
  const config = defaultConfig({ HOME: dir })
  config.routing.chains = o.chains ?? { heavy: { any: ["nvidia:a", "groq:b"] }, fast: { any: ["groq:b"] }, aux: {}, vision: {} }
  const { secrets } = Secrets.load({ env: { NVIDIA_API_KEY: "n".repeat(20), GROQ_API_KEY: "g".repeat(20) }, path: join(dir, "x.json"), providers: {} })
  const egress = createEgress({ level: () => "any", consent: async () => true, secretValues: () => [], webInLocal: false })
  const catalog = new Catalog({ bundledPath: join(dir, "b"), cachePath: join(dir, "c"), level: () => "any" })
  const set = new ProviderSet({ secrets, egress, level: () => "any", catalog, config, profiles: { nvidia: { ...nvidiaProfile, baseUrl: a.url }, groq: { ...groqProfile, baseUrl: b.url } } })
  const deps: Omit<RouteDeps, "emit"> = o.consent
    ? { ...apiRouteDeps({ set, config, level: "any", consent: o.consent, statePath: null }), sleep: async () => {}, random: () => 0.5 }
    : {
        set,
        state: new RouterState({ path: null, now: Date.now }),
        limiter: new Limiter(Date.now),
        level: () => "any",
        chains: () => config.routing.chains,
        consent: () => true,
        localReady: () => false,
        now: Date.now,
        sleep: async () => {},
        random: () => 0.5,
        maxAttempts: 6,
        maxWaitMs: 60000,
      }
  const api = serve([new RouterBackend({ deps, config })], dir)
  return { a, b, api, dir, deps }
}

function serve(backends: ApiBackend[], dir: string, o: Partial<ApiServerOptions> = {}): ApiServer {
  const api = startApiServer({ host: "127.0.0.1", port: 0, key: KEY, backends, saveImage: (bytes) => storeImage(bytes, join(dir, "images")), ...o })
  stops.push(api.stop)
  return api
}

const auth = { authorization: `Bearer ${KEY}`, "content-type": "application/json" }
const post = (api: ApiServer, body: unknown, headers: Record<string, string> = {}) =>
  fetch(`${api.url}/chat/completions`, { method: "POST", headers: { ...auth, ...headers }, body: typeof body === "string" ? body : JSON.stringify(body) })
/** Los eventos SSE de una respuesta: cada `data:` como objeto, "[DONE]" como texto. */
async function sseEvents(res: Response): Promise<any[]> {
  return (await res.text())
    .split("\n\n")
    .filter((b) => b.trim() !== "")
    .map((b) => b.replace(/^data: /, ""))
    .map((d) => (d === "[DONE]" ? d : JSON.parse(d)))
}
const user = (content: string) => ({ role: "user", content })
const tool = (name: string) => ({ type: "function", function: { name, description: name, parameters: { type: "object", properties: { path: { type: "string" } } } } })

describe("chimp serve-api: translation (spec SP9 §3)", () => {
  test("an OpenAI request becomes chimp's conversation and goes back out the same (calls, results, data: images)", () => {
    const dir = tempDir()
    const img = png(3, 2)
    const url = `data:image/png;base64,${Buffer.from(img).toString("base64")}`
    const req = parseChatRequest(
      {
        model: "chimp/auto",
        messages: [
          { role: "system", content: "S" },
          { role: "user", content: [{ type: "text", text: "look" }, { type: "image_url", image_url: { url } }] },
          {
            role: "assistant",
            content: null,
            reasoning_content: "thinking",
            tool_calls: [
              { id: "call_1", type: "function", function: { name: "read", arguments: '{"path":"a"}' } },
              { id: "bad id/+", type: "function", function: { name: "ls", arguments: "{}" } },
            ],
          },
          { role: "tool", tool_call_id: "call_1", content: "A" },
          { role: "tool", tool_call_id: "bad id/+", content: [{ type: "text", text: "B" }] },
          { role: "developer", content: "mid note" },
        ],
        tools: [tool("read")],
        max_tokens: 99,
        reasoning_effort: "none",
        stream: true,
        stream_options: { include_usage: true },
      },
      { saveImage: (b) => storeImage(b, join(dir, "images")) },
    )
    expect(req).toMatchObject({ model: "auto", system: "S", maxTokens: 99, think: false, stream: true, includeUsage: true })
    expect(req.tools.map((t) => t.name)).toEqual(["read"])
    const calls = (req.messages[1] as Extract<Msg, { role: "assistant" }>).toolCalls!
    expect(calls[0]).toEqual({ id: "call_1", name: "read", arguments: { path: "a" } })
    // un id que no cumple CALL_ID_RE se cambia por uno determinista, el mismo en la llamada y en su resultado
    expect(CALL_ID_RE.test(calls[1]!.id!)).toBe(true)
    expect(req.messages[3]).toMatchObject({ role: "tool", toolCallId: calls[1]!.id, content: "B" })
    expect(req.messages[4]).toEqual({ role: "system", content: "mid note" })
    // de regreso (lo que manda el proveedor): lo mismo que entró
    const { messages } = toOpenAIMessages([{ role: "system", content: "" }, ...req.messages], req.system, { key: "x:y", vision: true })
    expect(messages.slice(0, 5)).toEqual([
      { role: "system", content: "S" },
      { role: "user", content: [{ type: "text", text: "look" }, { type: "image_url", image_url: { url } }] },
      {
        role: "assistant",
        content: null,
        tool_calls: [
          { id: "call_1", type: "function", function: { name: "read", arguments: '{"path":"a"}' } },
          { id: calls[1]!.id!, type: "function", function: { name: "ls", arguments: "{}" } },
        ],
      },
      { role: "tool", tool_call_id: "call_1", content: "A" },
      { role: "tool", tool_call_id: calls[1]!.id!, content: "B" },
    ])
    expect(messages[5]).toEqual({ role: "user", content: "[note] mid note" })
  })

  test("bad requests are 400 with a message (http images are never fetched)", async () => {
    const save = () => {
      throw new Error("no")
    }
    expect(() => parseChatRequest({ model: "auto", messages: [{ role: "user", content: [{ type: "image_url", image_url: { url: "https://x/y.png" } }] }] }, { saveImage: save })).toThrow(BadRequest)
    expect(() => parseChatRequest({ model: "auto", messages: [user("q")], max_tokens: 0 }, { saveImage: save })).toThrow("max_tokens must be a positive integer")
    expect(() => parseChatRequest({ model: "auto", messages: [] }, { saveImage: save })).toThrow("messages")
    expect(() => parseChatRequest({ model: "auto", messages: [{ role: "function", content: "x" }] }, { saveImage: save })).toThrow("unsupported role")
    const r = rig([], [])
    const res = await post(r.api, "{not json")
    expect(res.status).toBe(400)
    expect((await res.json()).error.type).toBe("invalid_request_error")
    expect((await post(r.api, { model: "auto", messages: [{ role: "user", content: [{ type: "image_url", image_url: { url: "http://127.0.0.1/x.png" } }] }] })).status).toBe(400)
    expect(r.a.requests.length + r.b.requests.length).toBe(0)
  })
})

describe("chimp serve-api: the server (spec SP9 §3)", () => {
  test("stream with 2 tool calls in pieces, reasoning_content, finish_reason and usage at the end", async () => {
    const r = rig(
      [
        {
          kind: "sse",
          events: [
            chunk({ reasoning_content: "plan" }),
            chunk({ content: "Reading." }),
            chunk({ tool_calls: [{ index: 0, id: "call_a", type: "function", function: { name: "read", arguments: "" } }] }),
            chunk({ tool_calls: [{ index: 0, function: { arguments: '{"path":' } }] }),
            chunk({ tool_calls: [{ index: 0, function: { arguments: '"a.ts"}' } }] }),
            chunk({ tool_calls: [{ index: 1, id: "call_b", type: "function", function: { name: "grep", arguments: '{"path":"b"}' } }] }),
            chunk({}, "tool_calls"),
            usageChunk(100, 20),
            DONE,
          ],
        },
      ],
      [],
    )
    const res = await post(r.api, { model: "chimp/auto", stream: true, stream_options: { include_usage: true }, max_completion_tokens: 500, messages: [user("hi")], tools: [tool("read"), tool("grep")] })
    expect(res.status).toBe(200)
    expect(res.headers.get("content-type")).toContain("text/event-stream")
    expect(res.headers.get("x-chimp-route")).toBe("nvidia:a")
    const ev = await sseEvents(res)
    expect(ev.at(-1)).toBe("[DONE]")
    const chunks = ev.slice(0, -1)
    expect(chunks.every((c) => c.object === "chat.completion.chunk" && c.model === "chimp/auto")).toBe(true)
    expect(chunks[0].choices[0].delta.role).toBe("assistant")
    const deltas = chunks.filter((c) => c.choices.length).map((c) => c.choices[0].delta)
    expect(deltas.map((d) => d.reasoning_content ?? "").join("")).toBe("plan")
    expect(deltas.map((d) => d.content ?? "").join("")).toBe("Reading.")
    const tc = deltas.flatMap((d) => d.tool_calls ?? [])
    // el primer pedazo de cada llamada lleva index, id, type y name; los demás solo argumentos
    expect(tc.filter((t) => t.id)).toEqual([
      { index: 0, id: "call_a", type: "function", function: { name: "read", arguments: "" } },
      { index: 1, id: "call_b", type: "function", function: { name: "grep", arguments: '{"path":"b"}' } },
    ])
    expect(tc.filter((t) => t.index === 0).map((t) => t.function.arguments).join("")).toBe('{"path":"a.ts"}')
    // finish_reason solo en el último chunk con choices; el uso aparte (include_usage) y al final
    const finishes = chunks.filter((c) => c.choices.length).map((c) => c.choices[0].finish_reason)
    expect(finishes.at(-1)).toBe("tool_calls")
    expect(finishes.slice(0, -1).every((f) => f === null)).toBe(true)
    expect(chunks.at(-1)).toMatchObject({ choices: [], usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 } })
    // lo que le llegó al proveedor: max_tokens pedido, herramientas y la conversación
    const sent = r.a.requests.find((q) => q.method === "POST")!.body
    expect(sent.max_tokens).toBe(500)
    expect(sent.tools.map((t: any) => t.function.name)).toEqual(["read", "grep"])
    expect(sent.messages.at(-1)).toEqual({ role: "user", content: "hi" })
  })

  test("not streamed: one message with reasoning_content, finish_reason stop and usage", async () => {
    const r = rig([{ kind: "sse", events: [chunk({ reasoning_content: "r" }), chunk({ content: "Hello" }, "stop"), usageChunk(5, 2), DONE] }], [])
    const res = await post(r.api, { model: "auto", messages: [user("hi")] })
    expect(res.status).toBe(200)
    const j = await res.json()
    expect(j).toMatchObject({
      object: "chat.completion",
      model: "chimp/auto",
      choices: [{ index: 0, message: { role: "assistant", content: "Hello", reasoning_content: "r" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
    })
  })

  test("auth: 401 without the key or with a wrong one, on every route", async () => {
    const r = rig([ok("x")], [])
    const wrong: Record<string, string>[] = [{}, { authorization: "Bearer nope" }, { authorization: KEY }]
    for (const h of wrong) {
      const m = await fetch(`${r.api.url}/models`, { headers: h })
      expect(m.status).toBe(401)
      expect((await m.json()).error.type).toBe("authentication_error")
      const c = await fetch(`${r.api.url}/chat/completions`, { method: "POST", headers: { ...h, "content-type": "application/json" }, body: JSON.stringify({ model: "auto", messages: [user("q")] }) })
      expect(c.status).toBe(401)
    }
    expect(r.a.requests.length).toBe(0)
  })

  test("/v1/models: chimp/auto and chimp/fast with their real window; an unknown model (Zen too) is 404", async () => {
    const r = rig([], [])
    const res = await fetch(`${r.api.url}/models`, { headers: auth })
    const j = await res.json()
    expect(j.object).toBe("list")
    expect(j.data.map((m: any) => m.id)).toEqual(["chimp/auto", "chimp/fast"])
    expect(j.data[0]).toMatchObject({ object: "model", owned_by: "chimp", context_length: 32768, max_output_tokens: 8192, capabilities: { tools: true } })
    for (const model of ["opencode/big-pickle", "chimp/local", "gpt-4o"]) {
      const c = await post(r.api, { model, messages: [user("q")] })
      expect(c.status).toBe(404)
      const e = (await c.json()).error
      expect(e.code).toBe("model_not_found")
      // el nombre tal como llegó y los publicados, con su prefijo chimp/
      expect(e.message).toContain(`"${model}"`)
      expect(e.message).toContain("chimp/auto, chimp/fast")
    }
  })

  // en las de fallback, max_tokens chico: groq:b (8K por petición en su perfil) no cabe con la salida de 8,192 por omisión
  test("fallback before the first token: a 429 on the first model, the second one answers", async () => {
    const r = rig([{ kind: "json", status: 429, body: { error: { message: "slow" } }, headers: { "retry-after": "5" } }], [ok("from b")])
    const res = await post(r.api, { model: "chimp/auto", stream: true, max_tokens: 200, messages: [user("q")] })
    expect(res.status).toBe(200)
    expect(res.headers.get("x-chimp-route")).toBe("groq:b")
    const ev = await sseEvents(res)
    expect(ev.filter((c) => c !== "[DONE]" && c.choices.length).map((c) => c.choices[0].delta.content ?? "").join("")).toBe("from b")
    expect(ev.at(-1)).toBe("[DONE]")
  })

  test("nobody answers before the first token: 429 with Retry-After, or 503", async () => {
    const busy = (s: string): FakeStep => ({ kind: "json", status: 429, body: { error: { message: "slow" } }, headers: { "retry-after": s } })
    const r = rig([busy("7")], [busy("9")])
    const res = await post(r.api, { model: "chimp/auto", stream: true, max_tokens: 200, messages: [user("q")] })
    expect(res.status).toBe(429)
    expect(Number(res.headers.get("retry-after"))).toBeGreaterThan(0)
    expect((await res.json()).error.type).toBe("rate_limit_error")
    const down: FakeStep = { kind: "json", status: 500, body: { error: { message: "boom" } } }
    const r2 = rig([down, down, down], [down, down, down])
    const res2 = await post(r2.api, { model: "chimp/auto", stream: true, max_tokens: 200, messages: [user("q")] })
    expect(res2.status).toBe(503)
    expect(res2.headers.get("retry-after")).toBe("10")
    expect((await res2.json()).error.message).toContain("No model is available")
  })

  test("an error mid-stream: what came stays, then an error event, no [DONE] and no second model", async () => {
    const r = rig([{ kind: "sse", events: [chunk({ content: "Hel" }), chunk({ content: "lo" }), chunk({ content: "!" })], cutAfter: 2, delayMs: 30 }], [ok("other answer")])
    const res = await post(r.api, { model: "chimp/auto", stream: true, max_tokens: 200, messages: [user("q")] })
    expect(res.status).toBe(200)
    const ev = await sseEvents(res)
    expect(ev).not.toContain("[DONE]")
    expect(ev.filter((c) => c.choices?.length).map((c) => c.choices[0].delta.content ?? "").join("")).toBe("Hello")
    expect(ev.at(-1)).toMatchObject({ error: { code: 503 } })
    expect(ev.at(-1).error.message).toContain("stopped mid-answer")
    expect(r.b.requests.length).toBe(0)
  })

  test("X-Chimp-Depth ≥ 1 (a request from an opencode that chimp launched) is refused with 508", async () => {
    const r = rig([ok("x"), ok("y")], [])
    const res = await post(r.api, { model: "auto", messages: [user("q")] }, { "x-chimp-depth": "1" })
    expect(res.status).toBe(508)
    expect((await res.json()).error.code).toBe("loop_detected")
    expect(r.a.requests.length).toBe(0)
    expect((await post(r.api, { model: "auto", messages: [user("q")] }, { "x-chimp-depth": "0" })).status).toBe(200)
  })

  test("privacy without questions: a provider without saved consent is never used", async () => {
    const dir = tempDir()
    const consent = new ConsentStore(join(dir, "consent.json"))
    consent.set("groq", true)
    const r = rig([ok("from a")], [ok("from b")], { consent })
    const res = await post(r.api, { model: "auto", max_tokens: 200, messages: [user("q")] })
    expect(res.status).toBe(200)
    expect((await res.json()).choices[0].message.content).toBe("from b")
    expect(r.a.requests.length).toBe(0)
  })

  test("/v1/models lists only classes with a provider that has saved consent (no id that would always answer 503)", async () => {
    const dir = tempDir()
    const none = rig([ok("a")], [ok("b")], { consent: new ConsentStore(join(dir, "none.json")) })
    const empty = await (await fetch(`${none.api.url}/models`, { headers: auth })).json()
    expect(empty.data).toEqual([])
    // solo groq con consentimiento: chimp/auto empieza en groq:b (nvidia:a se salta) y chimp/fast también
    const consent = new ConsentStore(join(dir, "some.json"))
    consent.set("groq", true)
    const some = rig([ok("a")], [ok("b")], { consent })
    const listed = await (await fetch(`${some.api.url}/models`, { headers: auth })).json()
    expect(listed.data.map((m: { id: string }) => m.id).sort()).toEqual(["chimp/auto", "chimp/fast"])
  })

  test("/v1/models: a model with an unknown max output (0: custom providers, gemini) publishes a quarter of its window, never 0", async () => {
    const r = rig([ok("a")], [ok("b")])
    const p = r.deps.set.get("nvidia")!
    p.window = () => ({ context: 65536, maxOutput: 0 })
    const auto = async () => (await (await fetch(`${r.api.url}/models`, { headers: auth })).json()).data.find((m: { id: string }) => m.id === "chimp/auto")
    expect(await auto()).toMatchObject({ context_length: 65536, max_output_tokens: 16384 })
    // nunca menos que el piso de la salida en la nube
    p.window = () => ({ context: 8192, maxOutput: 0 })
    expect(await auto()).toMatchObject({ context_length: 8192, max_output_tokens: 4096 })
  })

  test("listens only on loopback", () => {
    expect(() => startApiServer({ host: "0.0.0.0", port: 0, key: KEY, backends: [], saveImage: () => { throw new Error("x") } })).toThrow("loopback")
  })
})

describe("chimp serve-api: chimp/local with --local", () => {
  test("the local engine answers a tool call as tool_calls (fake engine)", async () => {
    const eng = await EngineClient.start({ command: fakeCommand({ responses: ['<tool_call>\n{"name": "read", "arguments": {"path": "a.ts"}}\n</tool_call>'] }) })
    stops.push(() => void eng.quit())
    const local = await LocalBackend.create(eng, { maxTokens: 512, think: false })
    const api = serve([local], tempDir())
    const models = await (await fetch(`${api.url}/models`, { headers: auth })).json()
    expect(models.data).toEqual([expect.objectContaining({ id: "chimp/local", context_length: 4096, max_output_tokens: 512 })])
    const res = await post(api, { model: "chimp/local", stream: true, reasoning_effort: "none", messages: [{ role: "system", content: "S" }, user("read a.ts")], tools: [tool("read")] })
    expect(res.status).toBe(200)
    const ev = await sseEvents(res)
    const deltas = ev.filter((c) => c !== "[DONE]" && c.choices.length).map((c) => c.choices[0])
    const calls = deltas.flatMap((d) => d.delta.tool_calls ?? [])
    expect(calls).toEqual([expect.objectContaining({ index: 0, type: "function", function: { name: "read", arguments: '{"path": "a.ts"}' } })])
    expect(deltas.at(-1).finish_reason).toBe("tool_calls")
    expect(ev.at(-1)).toBe("[DONE]")
  })
})

describe("chimp serve-api: startup (runServeApi)", () => {
  test("no TUI and no engine: the key file is created, privacy ask is local (nothing is sent), the server answers", async () => {
    const dir = tempDir()
    const saved = { c: process.env.XDG_CONFIG_HOME, d: process.env.XDG_DATA_HOME, k: process.env.XDG_CACHE_HOME }
    process.env.XDG_CONFIG_HOME = join(dir, "config")
    process.env.XDG_DATA_HOME = join(dir, "data")
    process.env.XDG_CACHE_HOME = join(dir, "cache")
    try {
      const config = defaultConfig({ HOME: dir })
      const { secrets } = Secrets.load({ env: {}, path: join(dir, "secrets.json"), providers: {} })
      const said: string[] = []
      const { server, stop } = await runServeApi({ config, secrets, harness: join(import.meta.dir, ".."), host: "127.0.0.1", port: 0, log: () => {}, say: (l) => said.push(l) })
      stops.push(() => void stop())
      const keyPath = join(dir, "config", "chimp", "api-key")
      expect(statSync(keyPath).mode & 0o777).toBe(0o600)
      const key = loadOrCreateApiKey(keyPath).key
      expect(said.join("\n")).not.toContain(key)
      expect(said.join("\n")).toContain("privacy   local")
      const res = await fetch(`${server.url}/models`, { headers: { authorization: `Bearer ${key}` } })
      expect((await res.json()).data).toEqual([])
      const c = await fetch(`${server.url}/chat/completions`, { method: "POST", headers: { authorization: `Bearer ${key}`, "content-type": "application/json" }, body: JSON.stringify({ model: "chimp/auto", messages: [user("q")] }) })
      expect(c.status).toBe(404)
    } finally {
      for (const [k, v] of [["XDG_CONFIG_HOME", saved.c], ["XDG_DATA_HOME", saved.d], ["XDG_CACHE_HOME", saved.k]] as const)
        if (v === undefined) delete process.env[k]
        else process.env[k] = v
    }
  })
})

describe("chimp serve-api: key and CLI", () => {
  test("the key file: created 0600 the first time, then reused; refused if others can read it", () => {
    const dir = tempDir()
    const path = join(dir, "chimp", "api-key")
    const k1 = loadOrCreateApiKey(path)
    expect(k1.created).toBe(true)
    expect(k1.key).toMatch(/^chimp-[A-Za-z0-9_-]{40,}$/)
    expect(statSync(path).mode & 0o777).toBe(0o600)
    expect(loadOrCreateApiKey(path)).toEqual({ key: k1.key, created: false })
    chmodSync(path, 0o644)
    expect(() => loadOrCreateApiKey(path)).toThrow("chmod 600")
    const bad = join(dir, "bad-key")
    writeFileSync(bad, "short\n", { mode: 0o600 })
    expect(() => loadOrCreateApiKey(bad)).toThrow("valid key")
  })

  test("chimp serve-api [--port N] [--host loopback] [--local]", () => {
    expect(parseArgs(["serve-api"]).serveApi).toEqual({ port: 4141, host: "127.0.0.1", local: false })
    expect(parseArgs(["serve-api", "--port", "5000", "--host", "localhost", "--local"]).serveApi).toEqual({ port: 5000, host: "127.0.0.1", local: true })
    expect(parseArgs(["serve-api", "--host", "::1", "--model", "/m.asmbin"])).toMatchObject({ serveApi: { host: "::1" }, model: "/m.asmbin" })
    expect(() => parseArgs(["serve-api", "--host", "0.0.0.0"])).toThrow("loopback")
    expect(() => parseArgs(["serve-api", "--port", "70000"])).toThrow(CliError)
    expect(() => parseArgs(["--port", "5000"])).toThrow("goes with chimp serve-api")
    expect(() => parseArgs(["--local"])).toThrow("goes with chimp serve-api")
    expect(() => parseArgs(["serve-api", "--doctor"])).toThrow(CliError)
    expect(parseArgs([]).serveApi).toBeUndefined()
    // --privacy LEVEL (solo endurece; lo decide serveApiPrivacy)
    expect(parseArgs(["serve-api", "--privacy", "no-train"]).serveApi).toEqual({ port: 4141, host: "127.0.0.1", local: false, privacy: "no-train" })
    expect(() => parseArgs(["serve-api", "--privacy", "ask"])).toThrow("--privacy must be local, no-train or any")
    expect(() => parseArgs(["--privacy", "local"])).toThrow("goes with chimp serve-api")
    // las opciones de la TUI no van con serve-api
    for (const tui of [["--theme", "dracula"], ["--probe"], ["--resume"], ["--dangerously-skip-permissions"]]) expect(() => parseArgs(["serve-api", ...tui])).toThrow("chimp serve-api takes only")
  })
})

/** Un backend de prueba: chimp/fake, con la generación que se le pase. */
function fakeBackend(gen: (onEvent: (e: StreamEvent) => boolean | void, signal: AbortSignal) => Promise<ApiOutcome>): ApiBackend & { calls: number; aborted: number } {
  const b = {
    calls: 0,
    aborted: 0,
    models: () => [{ id: "fake", context: 1000, maxOutput: 100, tools: true, vision: false }],
    complete: (_req: unknown, onEvent: (e: StreamEvent) => boolean | void, signal: AbortSignal) => {
      b.calls++
      signal.addEventListener("abort", () => b.aborted++, { once: true })
      return gen(onEvent, signal)
    },
  }
  return b
}
const untilAbort = (signal: AbortSignal) => new Promise<void>((res) => (signal.aborted ? res() : signal.addEventListener("abort", () => res(), { once: true })))
const waitFor = async (cond: () => boolean, ms = 3000) => {
  const t0 = Date.now()
  while (!cond() && Date.now() - t0 < ms) await Bun.sleep(20)
  return cond()
}

/** XDG_* en una carpeta temporal mientras corre `fn` (runServeApi lee y escribe ahí). */
async function withXdg<T>(dir: string, fn: () => Promise<T>): Promise<T> {
  const saved = { c: process.env.XDG_CONFIG_HOME, d: process.env.XDG_DATA_HOME, k: process.env.XDG_CACHE_HOME }
  process.env.XDG_CONFIG_HOME = join(dir, "config")
  process.env.XDG_DATA_HOME = join(dir, "data")
  process.env.XDG_CACHE_HOME = join(dir, "cache")
  try {
    return await fn()
  } finally {
    for (const [k, v] of [["XDG_CONFIG_HOME", saved.c], ["XDG_DATA_HOME", saved.d], ["XDG_CACHE_HOME", saved.k]] as const)
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
  }
}

describe("chimp serve-api review fixes: models never vanish under quota", () => {
  test("every model of the class cooling down or out of daily quota: /v1/models still lists them; a completion is 429 with Retry-After, never 404", async () => {
    const r = rig([ok("a")], [ok("b")])
    r.deps.state.applyError("nvidia:a", "nvidia", { kind: "minute", retryAfterMs: 30_000 })
    r.deps.state.applyError("groq:b", "groq", { kind: "daily", resetAt: Date.now() + 7_200_000 })
    const j = await (await fetch(`${r.api.url}/models`, { headers: auth })).json()
    expect(j.data.map((m: any) => m.id)).toEqual(["chimp/auto", "chimp/fast"])
    // la ventana del primer modelo de la cadena, sin mirar su estado
    expect(j.data[0]).toMatchObject({ context_length: 32768 })
    const auto = await post(r.api, { model: "chimp/auto", stream: true, max_tokens: 200, messages: [user("q")] })
    expect(auto.status).toBe(429)
    const wait = Number(auto.headers.get("retry-after"))
    expect(wait).toBeGreaterThan(0)
    expect(wait).toBeLessThanOrEqual(30)
    const fast = await post(r.api, { model: "chimp/fast", max_tokens: 200, messages: [user("q")] })
    expect(fast.status).toBe(429)
    expect(Number(fast.headers.get("retry-after"))).toBe(3600)
    expect(r.a.requests.length + r.b.requests.length).toBe(0)
  })

  test("disabled models (not quota) keep the id listed too: the completion is 503, never 404", async () => {
    const r = rig([ok("a")], [ok("b")])
    for (const [ref, p] of [["nvidia:a", "nvidia"], ["groq:b", "groq"]] as const) r.deps.state.applyError(ref, p, { kind: "auth" })
    expect((await (await fetch(`${r.api.url}/models`, { headers: auth })).json()).data.map((m: any) => m.id)).toEqual(["chimp/auto", "chimp/fast"])
    const res = await post(r.api, { model: "chimp/auto", max_tokens: 200, messages: [user("q")] })
    expect(res.status).toBe(503)
    expect(res.headers.get("retry-after")).toBe("10")
  })

  test("a nameless tool-call piece (nothing reaches the client) does not count as started: the next model still answers", async () => {
    const r = rig(
      [{ kind: "sse", events: [chunk({ tool_calls: [{ index: 0, function: { arguments: "{" } }] }), chunk({ content: "x" })], cutAfter: 1 }],
      [{ kind: "sse", events: [chunk({ tool_calls: [{ index: 0, id: "call_z", type: "function", function: { name: "read", arguments: '{"path":"z"}' } }] }, "tool_calls"), DONE] }],
    )
    const res = await post(r.api, { model: "chimp/auto", stream: true, max_tokens: 200, messages: [user("q")], tools: [tool("read")] })
    expect(res.status).toBe(200)
    expect(res.headers.get("x-chimp-route")).toBe("groq:b")
    const ev = await sseEvents(res)
    expect(ev.at(-1)).toBe("[DONE]")
    const tc = ev.filter((c) => c !== "[DONE]" && c.choices.length).flatMap((c) => c.choices[0].delta.tool_calls ?? [])
    // nada del primer intento se pega a la llamada del segundo
    expect(tc.map((t: any) => t.function.arguments).join("")).toBe('{"path":"z"}')
  })
})

describe("chimp serve-api review fixes: privacy for every client", () => {
  test("the strictest of privacy.default and every privacy.projects level; --privacy only hardens", () => {
    const P = (d: "ask" | "local" | "no-train" | "any", projects: Record<string, "local" | "no-train" | "any"> = {}) => ({ default: d, projects })
    expect(serveApiPrivacy(P("any")).level).toBe("any")
    expect(serveApiPrivacy(P("any", { "/work/a/**": "no-train", "/work/b/**": "any" })).level).toBe("no-train")
    expect(serveApiPrivacy(P("no-train", { "/work/secret/**": "local" })).level).toBe("local")
    // "ask" sin elegir es local
    expect(serveApiPrivacy(P("ask", { "/work/a/**": "any" })).level).toBe("local")
    expect(serveApiPrivacy(P("any"), "no-train").level).toBe("no-train")
    expect(serveApiPrivacy(P("any"), "local").level).toBe("local")
    const loose = serveApiPrivacy(P("no-train"), "any")
    expect(loose.level).toBe("no-train")
    expect(loose.why).toContain("--privacy any cannot loosen it")
    expect(serveApiPrivacy(P("any", { "/x/**": "no-train" })).why).toContain("privacy.projects")
  })

  test("startup says which level applies and that it applies to every client, whatever its folder (the launch folder does not matter)", async () => {
    const dir = tempDir()
    await withXdg(dir, async () => {
      const config = defaultConfig({ HOME: dir })
      // un proyecto local en otro lado: aunque se lance desde una carpeta "any", manda el más estricto
      config.privacy = { default: "any", projects: { [join(dir, "secret") + "/**"]: "local" } }
      const { secrets } = Secrets.load({ env: {}, path: join(dir, "secrets.json"), providers: {} })
      const said: string[] = []
      const { stop } = await runServeApi({ config, secrets, harness: join(import.meta.dir, ".."), host: "127.0.0.1", port: 0, log: () => {}, say: (l) => said.push(l) })
      stops.push(() => void stop())
      const text = said.join("\n")
      expect(text).toContain("privacy   local")
      expect(text).toContain("every client")
      const said2: string[] = []
      const s2 = await runServeApi({ config: { ...config, privacy: { default: "any", projects: {} } }, secrets, harness: join(import.meta.dir, ".."), host: "127.0.0.1", port: 0, privacy: "no-train", log: () => {}, say: (l) => said2.push(l) })
      stops.push(() => void s2.stop())
      expect(said2.join("\n")).toContain("privacy   no-train")
      expect(said2.join("\n")).toContain("--privacy no-train")
    })
  })
})

describe("chimp serve-api review fixes: loop guard, limits, logs", () => {
  test("egress marks llm requests with X-Chimp-Depth: 1, so a custom provider pointing at serve-api itself gets 508", async () => {
    const dir = tempDir()
    const fb = fakeBackend(async (on) => {
      on({ type: "content", text: "should not run" })
      return { finish: "stop" }
    })
    const api = serve([fb], dir)
    const egress = createEgress({ level: () => "any", consent: async () => true, secretValues: () => [], webInLocal: false })
    const res = await egress(
      {
        url: `${api.url}/chat/completions`,
        init: { method: "POST", headers: { authorization: `Bearer ${KEY}`, "content-type": "application/json" }, body: JSON.stringify({ model: "chimp/fake", messages: [user("q")] }) },
        provider: { id: "loop", host: new URL(api.url).host, dataPolicy: "no-train" },
      },
      "llm",
    )
    expect(res.status).toBe(508)
    expect((await res.json()).error.code).toBe("loop_detected")
    expect(fb.calls).toBe(0)
  })

  test("OPTIONS, HEAD and unknown paths without the key are 401", async () => {
    const api = serve([], tempDir())
    for (const [method, path] of [["OPTIONS", "/chat/completions"], ["HEAD", "/models"], ["GET", "/nope"], ["POST", "/../admin"], ["DELETE", "/models"]] as const) {
      const res = await fetch(`${api.url}${path}`, { method })
      expect([method, path, res.status]).toEqual([method, path, 401])
    }
  })

  test("a body over the cap is refused (413) and never reaches a backend", async () => {
    const fb = fakeBackend(async () => ({ finish: "stop" }))
    const api = serve([fb], tempDir(), { maxBodyBytes: 4096 })
    const res = await post(api, { model: "chimp/fake", messages: [user("x".repeat(20_000))] })
    // Bun corta la petición con 413 antes de leer el cuerpo
    expect(res.status).toBe(413)
    expect(fb.calls).toBe(0)
    expect((await post(api, { model: "chimp/fake", messages: [user("small")] })).status).toBe(200)
    expect(fb.calls).toBe(1)
  })

  test("the client closing the stream reaches the backend (abort); concurrent completions are capped (429) and the slot comes back", async () => {
    const fb = fakeBackend(async (on, signal) => {
      on({ type: "content", text: "x" })
      await untilAbort(signal)
      throw new ApiFailure(499, "the client closed the request")
    })
    const api = serve([fb], tempDir(), { maxConcurrent: 2 })
    const open = (ac: AbortController) => fetch(`${api.url}/chat/completions`, { method: "POST", headers: auth, body: JSON.stringify({ model: "chimp/fake", stream: true, messages: [user("q")] }), signal: ac.signal })
    const c1 = new AbortController()
    const c2 = new AbortController()
    const r1 = await open(c1)
    const r2 = await open(c2)
    expect([r1.status, r2.status]).toEqual([200, 200])
    const busy = await post(api, { model: "chimp/fake", stream: true, messages: [user("q")] })
    expect(busy.status).toBe(429)
    expect(fb.calls).toBe(2)
    expect(Number(busy.headers.get("retry-after"))).toBeGreaterThan(0)
    c1.abort()
    expect(await waitFor(() => fb.aborted === 1)).toBe(true)
    const c3 = new AbortController()
    const r3 = await open(c3)
    expect(r3.status).toBe(200)
    c2.abort()
    c3.abort()
    expect(await waitFor(() => fb.aborted === 3)).toBe(true)
  })

  test("a non-streamed request whose client goes away aborts the backend too", async () => {
    const fb = fakeBackend(async (_on, signal) => {
      await untilAbort(signal)
      throw new ApiFailure(499, "the client closed the request")
    })
    const api = serve([fb], tempDir())
    const ac = new AbortController()
    const p = fetch(`${api.url}/chat/completions`, { method: "POST", headers: auth, body: JSON.stringify({ model: "chimp/fake", messages: [user("q")] }), signal: ac.signal }).catch(() => null)
    await Bun.sleep(100)
    ac.abort()
    await p
    expect(await waitFor(() => fb.aborted === 1)).toBe(true)
  })

  test("Bun's idle timeout stays on, but an authenticated stream that goes quiet for a while (the model thinking) is not cut", async () => {
    const fb = fakeBackend(async (on) => {
      on({ type: "content", text: "early " })
      await Bun.sleep(6000)
      on({ type: "content", text: "late" })
      return { finish: "stop" }
    })
    const api = serve([fb], tempDir(), { idleTimeoutS: 1 })
    const res = await post(api, { model: "chimp/fake", stream: true, messages: [user("q")] })
    expect(res.status).toBe(200)
    const ev = await sseEvents(res)
    expect(ev.at(-1)).toBe("[DONE]")
    expect(ev.filter((c) => c !== "[DONE]" && c.choices.length).map((c) => c.choices[0].delta.content ?? "").join("")).toBe("early late")
  }, 20_000)

  test("internal errors are logged with keys redacted", async () => {
    const leaked = "nvapi-" + "Z".repeat(40)
    const fb = fakeBackend(async () => {
      throw new Error(`boom with ${KEY} and ${leaked}`)
    })
    const lines: string[] = []
    const api = serve([fb], tempDir(), { log: (l) => lines.push(l) })
    const res = await post(api, { model: "chimp/fake", messages: [user("q")] })
    expect(res.status).toBe(500)
    expect(lines.join("\n")).toContain("boom with")
    expect(lines.join("\n")).not.toContain(KEY)
    expect(lines.join("\n")).not.toContain(leaked)
  })

  test("not streamed with tool calls: content null, tool_calls with id/type/function, finish_reason tool_calls", async () => {
    const r = rig(
      [
        {
          kind: "sse",
          events: [
            chunk({ tool_calls: [{ index: 0, id: "call_a", type: "function", function: { name: "read", arguments: '{"path":' } }] }),
            chunk({ tool_calls: [{ index: 0, function: { arguments: '"a"}' } }] }),
            chunk({ tool_calls: [{ index: 1, id: "call_b", type: "function", function: { name: "grep", arguments: "{}" } }] }),
            chunk({}, "tool_calls"),
            usageChunk(9, 4),
            DONE,
          ],
        },
      ],
      [],
    )
    const res = await post(r.api, { model: "chimp/auto", messages: [user("q")], tools: [tool("read"), tool("grep")] })
    expect(res.status).toBe(200)
    const j = await res.json()
    expect(j.choices).toEqual([
      {
        index: 0,
        message: {
          role: "assistant",
          content: null,
          tool_calls: [
            { id: "call_a", type: "function", function: { name: "read", arguments: '{"path":"a"}' } },
            { id: "call_b", type: "function", function: { name: "grep", arguments: "{}" } },
          ],
        },
        finish_reason: "tool_calls",
      },
    ])
    expect(j.usage).toEqual({ prompt_tokens: 9, completion_tokens: 4, total_tokens: 13 })
  })

  test("a stream without include_usage: the usage rides on the finish chunk, no extra chunk with empty choices", async () => {
    const r = rig([{ kind: "sse", events: [chunk({ content: "Hi" }), chunk({}, "stop"), usageChunk(3, 1), DONE] }], [])
    const res = await post(r.api, { model: "chimp/auto", stream: true, messages: [user("q")] })
    const ev = await sseEvents(res)
    expect(ev.at(-1)).toBe("[DONE]")
    const chunks = ev.slice(0, -1)
    expect(chunks.every((c) => c.choices.length === 1)).toBe(true)
    expect(chunks.at(-1)).toMatchObject({ choices: [{ finish_reason: "stop" }], usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 } })
    expect(chunks.slice(0, -1).every((c) => c.usage === undefined)).toBe(true)
  })
})

describe("chimp serve-api review fixes: key file and shutdown", () => {
  test("the key file: a symlink or a file of another user is refused", () => {
    const dir = tempDir()
    const real = join(dir, "real-key")
    writeFileSync(real, "chimp-" + "a".repeat(40) + "\n", { mode: 0o600 })
    const link = join(dir, "api-key")
    symlinkSync(real, link)
    expect(() => loadOrCreateApiKey(link)).toThrow("regular file")
    const uid = process.getuid?.()
    if (uid !== undefined) expect(() => loadOrCreateApiKey(real, uid + 1)).toThrow("belongs to another user")
    expect(loadOrCreateApiKey(real).key).toBe("chimp-" + "a".repeat(40))
    // un enlace colgante tampoco se sigue al crear
    const dangling = join(dir, "dangling")
    symlinkSync(join(dir, "nowhere"), dangling)
    expect(() => loadOrCreateApiKey(dangling)).toThrow()
    expect(existsSync(join(dir, "nowhere"))).toBe(false)
  })

  test("a stop signal while --local loads the engine ends the startup cleanly (the engine load is cut, nothing listens)", async () => {
    const dir = tempDir()
    await withXdg(dir, async () => {
      const config = defaultConfig({ HOME: dir })
      const { secrets } = Secrets.load({ env: {}, path: join(dir, "secrets.json"), providers: {} })
      const ac = new AbortController()
      const t0 = Date.now()
      setTimeout(() => ac.abort(), 300)
      const p = runServeApi({
        config,
        secrets,
        harness: join(import.meta.dir, ".."),
        host: "127.0.0.1",
        port: 0,
        engine: { command: fakeCommand({ loadMs: 20_000 }), cwd: dir, timeoutMs: 0 },
        signal: ac.signal,
        log: () => {},
        say: () => {},
      })
      await expect(p).rejects.toThrow()
      expect(Date.now() - t0).toBeLessThan(5000)
    })
  }, 15_000)
})
