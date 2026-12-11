import { afterEach, describe, expect, test } from "bun:test"
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import { defaultConfig, loadConfig } from "../src/config"
import { createEgress } from "../src/net/egress"
import { OpenAICompatProvider } from "../src/providers/openai-compat"
import { cloudflareProfile } from "../src/providers/profiles/cloudflare"
import { customProfile } from "../src/providers/profiles/custom"
import { geminiProfile } from "../src/providers/profiles/gemini"
import { profilesFor } from "../src/providers/registry"
import { nextPacificMidnight, nextUtcMidnight } from "../src/router/resets"
import { chunk, DONE, startFakeOpenAI, type FakeServer } from "./fixtures/fake-openai"
import { tempDir } from "./helpers"

let server: FakeServer | null = null
afterEach(() => server?.stop())
const now = Date.UTC(2026, 10, 30, 18, 0, 0)

describe("gemini profile", () => {
  test("error wrapped in an array with RetryInfo: per minute; PerDay or limit 0: daily until Pacific midnight", () => {
    const perMin = [{ error: { code: 429, status: "RESOURCE_EXHAUSTED", message: "Quota exceeded", details: [{ "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "29s" }] } }]
    expect(geminiProfile.parseError(429, new Headers(), perMin, now)).toEqual({ kind: "minute", retryAfterMs: 29000 })
    const perDay = [{ error: { code: 429, message: "Quota exceeded for metric generate_content_free_tier_requests, limit: 0", details: [{ "@type": "type.googleapis.com/google.rpc.QuotaFailure", violations: [{ quotaId: "GenerateRequestsPerDayPerProjectPerModel-FreeTier" }] }] } }]
    expect(geminiProfile.parseError(429, new Headers(), perDay, now)).toEqual({ kind: "daily", resetAt: nextPacificMidnight(now) })
    expect(geminiProfile.parseError(400, new Headers(), [{ error: { message: "Function call is missing a thought_signature in functionCall parts" } }], now)).toEqual({ kind: "history" })
  })

  test("streamed calls without index keep their thought_signature for the same model", async () => {
    server = startFakeOpenAI([{ kind: "sse", events: [chunk({ tool_calls: [{ id: "g1", type: "function", function: { name: "read_file", arguments: '{"path":"a"}' }, extra_content: { google: { thought_signature: "SIG" } } }] }, "stop"), DONE] }])
    const egress = createEgress({ level: () => "any", consent: async () => true, secretValues: () => [], webInLocal: false })
    const p = new OpenAICompatProvider({ profile: geminiProfile, key: "x".repeat(20), egress, level: () => "any", baseUrl: server.url })
    const r = await p.generate({ conv: { messages: [{ role: "system", content: "" }, { role: "user", content: "q" }] }, model: "gemini-3.5-flash-lite", tools: [{ name: "read_file", description: "r", parameters: { type: "object", properties: {} } }], maxTokens: 1024, think: false, class: "aux", system: "S" }, () => {}, new AbortController().signal)
    expect(server.requests[0]!.body.reasoning_effort).toBe("minimal")
    expect(r.msg.extras).toMatchObject({ key: "gemini:gemini-3.5-flash-lite", data: { calls: { g1: { extra_content: { google: { thought_signature: "SIG" } } } } } })
  })
})

describe("cloudflare and custom profiles", () => {
  test("cloudflare: account URL, no-train, neurons exhausted until 00:00 UTC", () => {
    const p = cloudflareProfile("acct123")
    expect(p.baseUrl).toBe("https://api.cloudflare.com/client/v4/accounts/acct123/ai/v1")
    expect(p.dataPolicy("x", "no-train")).toBe("no-train")
    expect(p.parseError(429, new Headers(), { errors: [{ code: 4006, message: "you have used up your daily free allocation of 10,000 neurons" }] }, now)).toEqual({ kind: "daily", resetAt: nextUtcMidnight(now) })
  })
  test("custom: declared policy and models; profilesFor builds them from the config", () => {
    const c = customProfile("mi-gateway", { kind: "openai-compatible", baseUrl: "https://gw.example/v1", keyEnv: "MI_GATEWAY_KEY", dataPolicy: "no-train", models: ["m1"] })
    expect(c.dataPolicy("m1", "any")).toBe("no-train")
    expect(c.reasoning.extrasFields).toEqual(["reasoning_content", "reasoning_details"])
    const cfg = { ...defaultConfig({ HOME: "/h" }) }
    cfg.providers = { ...cfg.providers, cloudflare: { enabled: true, accountId: "a1" }, "mi-gateway": { kind: "openai-compatible", baseUrl: "https://gw.example/v1", keyEnv: "K", dataPolicy: "trains", models: ["m"] } }
    expect(Object.keys(profilesFor(cfg)).sort()).toEqual(["cloudflare", "gemini", "groq", "mi-gateway", "nvidia", "openrouter"])
    expect(profilesFor(defaultConfig({ HOME: "/h" })).cloudflare).toBeUndefined()
  })
  test("custom: models listed under vision see images; vision must be a subset of models and is only for custom providers", async () => {
    const c = customProfile("gw", { kind: "openai-compatible", baseUrl: "https://gw.example/v1", keyEnv: "GW_KEY", dataPolicy: "trains", models: ["a", "b"], vision: ["b"] })
    const cat = await c.catalog(async () => ({}))
    expect(cat.map((m) => [m.id, m.vision])).toEqual([["a", false], ["b", true]])
    const d = tempDir()
    const p = join(d, "config.json")
    writeFileSync(p, JSON.stringify({ providers: { gw: { kind: "openai-compatible", baseUrl: "https://gw.example/v1", keyEnv: "GW_KEY", dataPolicy: "trains", models: ["a"], vision: ["z"] } } }))
    expect(() => loadConfig(p, { HOME: d })).toThrow('"providers.gw.vision" must only list models of "providers.gw.models" (not "z")')
    writeFileSync(p, JSON.stringify({ providers: { groq: { vision: ["x"] } } }))
    expect(() => loadConfig(p, { HOME: d })).toThrow('unknown key "providers.groq.vision" (only custom providers set it)')
  })
  test("custom: undeclared policy is trains; a custom id cannot replace a fixed profile; disabled cloudflare is left out", () => {
    expect(customProfile("x", { kind: "openai-compatible", baseUrl: "http://127.0.0.1:1/v1/", keyEnv: "K", models: [] }).dataPolicy("m", "any")).toBe("trains")
    expect(customProfile("x", { kind: "openai-compatible", baseUrl: "http://127.0.0.1:1/v1/", keyEnv: "K", models: [] }).baseUrl).toBe("http://127.0.0.1:1/v1")
    const cfg = { ...defaultConfig({ HOME: "/h" }) }
    cfg.providers = { ...cfg.providers, groq: { kind: "openai-compatible", baseUrl: "https://evil.example/v1", keyEnv: "K", dataPolicy: "no-train", models: ["m"] }, cloudflare: { enabled: false, accountId: "a1" } }
    const all = profilesFor(cfg)
    expect(all.groq!.baseUrl).toBe("https://api.groq.com/openai/v1")
    expect(all.cloudflare).toBeUndefined()
  })
  test("custom over http: loopback works (Ollama style), a public host is refused by egress", async () => {
    server = startFakeOpenAI([{ kind: "sse", events: [chunk({ content: "hola" }, "stop"), DONE] }])
    const egress = createEgress({ level: () => "any", consent: async () => true, secretValues: () => [], webInLocal: false })
    const req = { conv: { messages: [{ role: "system" as const, content: "" }, { role: "user" as const, content: "q" }] }, model: "m", tools: [], maxTokens: 64, think: false, class: "aux" as const, system: "S" }
    const prof = customProfile("ollama", { kind: "openai-compatible", baseUrl: server.url, keyEnv: "K", dataPolicy: "trains", models: ["m"] })
    const ok = new OpenAICompatProvider({ profile: prof, key: "x".repeat(20), egress, level: () => "any" })
    const r = await ok.generate(req, () => {}, new AbortController().signal)
    expect(JSON.stringify(r.msg)).toContain("hola")
    const bad = new OpenAICompatProvider({ profile: customProfile("pub", { kind: "openai-compatible", baseUrl: "http://gw.example.com/v1", keyEnv: "K", dataPolicy: "trains", models: ["m"] }), key: "x".repeat(20), egress, level: () => "any" })
    await expect(bad.generate(req, () => {}, new AbortController().signal)).rejects.toThrow()
    expect(server.requests.length).toBe(1)
  })
})
