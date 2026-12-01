import { afterEach, describe, expect, test } from "bun:test"
import { join } from "node:path"
import { Catalog } from "../src/catalog/models-dev"
import { defaultConfig } from "../src/config"
import { providerLines, privacyLine } from "../src/doctor-providers"
import { createEgress } from "../src/net/egress"
import { ConsentStore } from "../src/privacy"
import { openrouterProfile } from "../src/providers/profiles/openrouter"
import { ProviderSet } from "../src/providers/registry"
import { Secrets } from "../src/secrets"
import { startFakeOpenAI, type FakeServer } from "./fixtures/fake-openai"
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
