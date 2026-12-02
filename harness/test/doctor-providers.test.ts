import { afterEach, describe, expect, test } from "bun:test"
import { join } from "node:path"
import { Catalog } from "../src/catalog/models-dev"
import { parseArgs } from "../src/cli"
import { defaultConfig } from "../src/config"
import { probeModels, probeRefs, providerLines, privacyLine } from "../src/doctor-providers"
import { createEgress } from "../src/net/egress"
import { ConsentStore } from "../src/privacy"
import { openrouterProfile } from "../src/providers/profiles/openrouter"
import { ProviderSet } from "../src/providers/registry"
import { Secrets } from "../src/secrets"
import { chunk, DONE, startFakeOpenAI, usageChunk, type FakeServer, type FakeStep } from "./fixtures/fake-openai"
import { tempDir } from "./helpers"

let server: FakeServer | null = null
afterEach(() => server?.stop())
const KEY = "sk-or-v1-" + "d4".repeat(32)

describe("doctor: providers", () => {
  test("key source, /models count, free requests and consent; the key never appears", async () => {
    server = startFakeOpenAI([], { models: { data: [{ id: "a:free", context_length: 1 }, { id: "b:free", context_length: 1 }] }, key: { data: { free_model_daily_requests: { limit: 50, remaining: 37 } } } })
    const dir = tempDir()
    const { secrets } = Secrets.load({ env: { OPENROUTER_API_KEY: KEY }, path: join(dir, "none.json"), providers: {} })
    const consent = new ConsentStore(join(dir, "consent.json"))
    consent.set("openrouter", true)
    const config = defaultConfig({ HOME: dir })
    const egress = createEgress({ level: () => "any", consent: async () => true, secretValues: () => [KEY], webInLocal: false })
    const catalog = new Catalog({ bundledPath: join(dir, "b.json"), cachePath: join(dir, "c.json"), level: () => "any" })
    const set = new ProviderSet({ secrets, egress, level: () => "any", catalog, config, profiles: { openrouter: { ...openrouterProfile, baseUrl: server.url } } })
    const lines = await providerLines({ set, secrets, consent, config, level: "any", probe: false })
    const text = lines.join("\n")
    expect(text).toContain("openrouter  key: env OPENROUTER_API_KEY · /models ok (2) · today: 37/50 free requests left · consent: yes")
    expect(text).toContain("nvidia      no key (NVIDIA_API_KEY or chimp --set-key nvidia)")
    expect(text).toContain("cloudflare  disabled")
    expect(text).not.toContain(KEY)
    expect(text).not.toContain(KEY.slice(9, 20))
  })

  test("at the local level nothing is contacted", async () => {
    const dir = tempDir()
    const { secrets } = Secrets.load({ env: { OPENROUTER_API_KEY: KEY }, path: join(dir, "none.json"), providers: {} })
    const config = defaultConfig({ HOME: dir })
    const egress = createEgress({ level: () => "local", consent: async () => true, secretValues: () => [KEY], webInLocal: false })
    const catalog = new Catalog({ bundledPath: join(dir, "b.json"), cachePath: join(dir, "c.json"), level: () => "local" })
    const set = new ProviderSet({ secrets, egress, level: () => "local", catalog, config })
    const text = (await providerLines({ set, secrets, consent: new ConsentStore(join(dir, "c2.json")), config, level: "local", probe: false })).join("\n")
    expect(text).toContain("not contacted (this project is local)")
    expect(privacyLine({ level: "local", source: "privacy.default" }, "/p")).toBe("privacy      this project (/p): local (privacy.default)")
  })
})

describe("doctor --probe", () => {
  const answer: FakeStep = { kind: "sse", events: [chunk({ role: "assistant", content: "O" }), chunk({}, "length"), usageChunk(9, 1), DONE] }
  const setWith = (url: string) => {
    const dir = tempDir()
    const { secrets } = Secrets.load({ env: { OPENROUTER_API_KEY: KEY }, path: join(dir, "none.json"), providers: {} })
    const config = defaultConfig({ HOME: dir })
    const egress = createEgress({ level: () => "any", consent: async () => true, secretValues: () => [KEY], webInLocal: false })
    const catalog = new Catalog({ bundledPath: join(dir, "b.json"), cachePath: join(dir, "c.json"), level: () => "any" })
    return new ProviderSet({ secrets, egress, level: () => "any", catalog, config, profiles: { openrouter: { ...openrouterProfile, baseUrl: url } } })
  }

  test("one request per model with max_tokens 1 and no tools", async () => {
    server = startFakeOpenAI(() => answer)
    const r = await probeModels({ set: setWith(server.url), refs: ["openrouter:a:free", "openrouter:b:free"], named: [], rpdByModel: () => undefined })
    expect(r).toEqual([
      { ref: "openrouter:a:free", ok: true },
      { ref: "openrouter:b:free", ok: true },
    ])
    const posts = server.requests.filter((q) => q.method === "POST")
    expect(posts.map((q) => q.body.model)).toEqual(["a:free", "b:free"])
    for (const q of posts) {
      expect(q.body.max_tokens).toBe(1)
      expect(q.body.tools).toBeUndefined()
      expect(q.body.tool_choice).toBeUndefined()
    }
  })

  test("a model with fewer than 100 requests per day is skipped unless it is named; a failure says why", async () => {
    server = startFakeOpenAI((n) => (n === 0 ? answer : { kind: "json", status: 401, body: { error: { message: "bad key", code: 401 } } }))
    const rpd = (ref: string) => (ref === "openrouter:small" ? 20 : undefined)
    const set = setWith(server.url)
    const skipped = await probeModels({ set, refs: ["openrouter:small"], named: [], rpdByModel: rpd })
    expect(skipped).toEqual([{ ref: "openrouter:small", ok: false, why: "skipped: fewer than 100 requests per day (name it to probe it)" }])
    expect(server.requests.filter((q) => q.method === "POST")).toHaveLength(0)
    const named = await probeModels({ set, refs: ["openrouter:small", "openrouter:other"], named: ["openrouter:small"], rpdByModel: rpd })
    expect(named[0]).toEqual({ ref: "openrouter:small", ok: true })
    expect(named[1]!.ok).toBe(false)
    expect(named[1]!.why).toContain("HTTP 401")
    // sin llave o sin la forma proveedor:modelo: no se manda nada
    const none = await probeModels({ set, refs: ["groq:x", "local"], named: [], rpdByModel: () => undefined })
    expect(none).toEqual([
      { ref: "groq:x", ok: false, why: "no key" },
      { ref: "local", ok: false, why: "not a provider:model reference" },
    ])
    expect(server.requests.filter((q) => q.method === "POST")).toHaveLength(2)
  })

  test("--probe [ref…] on the command line: empty means the chains", () => {
    expect(parseArgs(["--doctor", "--probe"]).probe).toEqual([])
    expect(parseArgs(["--doctor", "--probe", "gemini:gemini-4-hydrogen", "groq:qwen/qwen3.8-27b"]).probe).toEqual(["gemini:gemini-4-hydrogen", "groq:qwen/qwen3.8-27b"])
    expect(parseArgs(["--probe", "nvidia:x", "--doctor"]).probe).toEqual(["nvidia:x"])
    expect(parseArgs(["--doctor"]).probe).toBeUndefined()
    expect(() => parseArgs(["--probe"])).toThrow("--probe goes with --doctor")
  })

  test("the chain refs to probe: every class at the level, wildcards from /models, never local", () => {
    const config = defaultConfig({ HOME: tempDir() })
    config.routing.chains = { heavy: { any: ["openrouter:*", "gemini:g-small", "local"] }, fast: { any: ["groq:q", "@heavy"] }, aux: { any: ["groq:q"] }, vision: { any: ["openrouter:*vision"] } }
    const models = (p: string) => (p === "openrouter" ? [{ id: "m1", vision: false }, { id: "m2", vision: true }] : null)
    expect(probeRefs({ config, level: "any", models })).toEqual(["openrouter:m1", "openrouter:m2", "gemini:g-small", "groq:q"])
  })
})
