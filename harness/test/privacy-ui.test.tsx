import { afterEach, describe, expect, test } from "bun:test"
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import { Controller } from "../src/app/controller"
import { Catalog } from "../src/catalog/models-dev"
import { parseArgs } from "../src/cli"
import { defaultConfig } from "../src/config"
import { createEgress } from "../src/net/egress"
import { ConsentStore, PrivacyState } from "../src/privacy"
import { ProviderSet } from "../src/providers/registry"
import { Secrets } from "../src/secrets"
import { SessionStore } from "../src/sessions"
import { initialState, reduce, UiStore } from "../src/ui/state"
import { reply } from "./agent-helpers"
import { chunk, DONE, startFakeOpenAI, type FakeServer } from "./fixtures/fake-openai"
import { fakeCommand, tempDir } from "./helpers"
import { startUi } from "./ui-helpers"

let server: FakeServer | null = null
afterEach(() => {
  server?.stop()
  server = null
})

describe("privacy and consent UI", () => {
  test("first run in an unknown project asks the level with local highlighted; the answer is saved", async () => {
    const u = await startUi({ responses: [], interactive: true, config: { privacy: { default: "ask", projects: {} } } as never })
    const f = await u.until((s) => s.includes("Privacy level for this project"), "privacy dialog")
    expect(f).toContain("[l] local")
    expect(f).toContain("only the local engine")
    expect(f).toContain("[a] any")
    await Bun.sleep(450)
    await u.type("n")
    await u.until((s) => s.includes("[no-train]"), "badge")
    expect(u.savedConfig().privacy.projects[u.projectRoot]).toBe("no-train")
    await u.stop()
  })

  test("Esc in the privacy dialog means local for this session only", async () => {
    const u = await startUi({ responses: [], interactive: true, config: { privacy: { default: "ask", projects: {} } } as never })
    await u.until((s) => s.includes("Privacy level for this project"), "privacy dialog")
    await Bun.sleep(450)
    await u.key("escape")
    await u.until((s) => s.includes("[local]"), "local badge")
    expect(u.savedConfig().privacy?.projects?.[u.projectRoot]).toBeUndefined()
    await u.stop()
  })

  test("/privacy shows the level, its source and who sees the data; loosening asks", async () => {
    const u = await startUi({ responses: [], config: { privacy: { default: "local", projects: {} } } as never })
    await u.ready()
    u.controller.submit("/privacy")
    const f = await u.until((s) => s.includes("Privacy level: local"), "privacy info")
    expect(f).toContain("privacy.default")
    expect(f).toContain("nobody: only the local engine")
    u.controller.submit("/privacy any")
    await u.until((s) => s.includes("This sends the project's data to"), "loosen confirmation")
    await u.stop()
  })

  test('privacy.default "any" (Rodrigo\'s setting) never asks: every project starts at any with the badge', async () => {
    const u = await startUi({ responses: [], interactive: true, config: { privacy: { default: "any", projects: {} } } as never })
    await u.ready()
    const f = await u.until((s) => s.includes("[any]"), "any badge")
    expect(f).not.toContain("Privacy level for this project")
    u.controller.submit("/privacy")
    await u.until((s) => s.includes("Privacy level: any (from privacy.default)"), "source")
    await u.stop()
  })

  test("/privacy consent all records consent once, globally, for every known provider", async () => {
    const u = await startUi({ responses: [], config: { privacy: { default: "any", projects: {} } } as never })
    await u.ready()
    u.controller.submit("/privacy consent all")
    await u.until((s) => s.includes("Consent recorded for: openrouter, nvidia, gemini, groq, cloudflare"), "consent all")
    expect(u.consent().all()).toEqual({ openrouter: true, nvidia: true, gemini: true, groq: true, cloudflare: true })
    u.controller.submit("/privacy consent nvidia off")
    await u.until((s) => s.includes("Consent for nvidia: no"), "revoked")
    await u.stop()
  })

  test("the privacy event reaches the state the badge reads", () => {
    const s = reduce(initialState({ cwd: "/p", model: "m", theme: "tokyo-night", think: true, expectedLoadMs: 0, engine: "e", modelBytes: 0 }), { type: "privacy", level: "any", seenBy: "nvidia" })
    expect(s.privacy).toEqual({ level: "any", seenBy: "nvidia" })
  })

  test("--consent parses like --set-key", () => {
    expect(parseArgs(["--consent", "all"]).consent).toEqual({ target: "all", remove: false })
    expect(parseArgs(["--consent", "nvidia", "--remove"]).consent).toEqual({ target: "nvidia", remove: true })
  })

  test("in a cloud session reading a sensitive file asks (its content would go to the provider); with the local engine it does not", async () => {
    server = startFakeOpenAI([
      { kind: "sse", events: [chunk({ tool_calls: [{ index: 0, id: "call_e", function: { name: "read_file", arguments: '{"path":".env"}' } }] }), chunk({}, "tool_calls"), DONE] },
      { kind: "sse", events: [chunk({ content: "Not read." }, "stop"), DONE] },
    ])
    const root = tempDir()
    const home = tempDir()
    writeFileSync(join(root, ".env"), "TOKEN=synthetic-value\n")
    const config = defaultConfig({ HOME: home })
    const store = new UiStore(initialState({ cwd: root, model: "m", theme: "tokyo-night", think: true, expectedLoadMs: 0 }))
    const { secrets } = Secrets.load({ env: { OPENROUTER_API_KEY: "sk-or-v1-" + "d4".repeat(32) }, path: join(home, "none.json"), providers: config.providers })
    const consent = new ConsentStore(join(home, "consent.json"))
    consent.set("openrouter", true)
    const privacy = new PrivacyState({ level: "any", source: "test" })
    const egress = createEgress({ level: () => privacy.level, consent: async (p) => consent.get(p) === true, secretValues: () => secrets.values(), webInLocal: false })
    const catalog = new Catalog({ bundledPath: join(home, "none.json"), cachePath: join(home, "cache.json"), level: () => privacy.level })
    const providers = new ProviderSet({ secrets, egress, level: () => privacy.level, catalog, config, baseUrls: { openrouter: server.url } })
    const c = new Controller({
      config,
      cwd: root,
      engineCommand: fakeCommand({ responses: [reply({ calls: [{ name: "read_file", arguments: { path: ".env" } }] }), "Read locally."], ctx: 32768 }),
      store,
      sessions: new SessionStore(join(tempDir(), "sessions")),
      statePath: join(tempDir(), "state.json"),
      dataDir: tempDir("chimp-data-"),
      protectedDirs: [join(home, ".config", "chimp")],
      secrets,
      privacy,
      consent,
      egress,
      catalog,
      providers,
      onExit: () => {},
    })
    const waitFor = async (pred: () => boolean, what: string) => {
      const until = Date.now() + 10_000
      while (!pred()) {
        if (Date.now() > until) throw new Error(`timed out waiting for ${what}`)
        await Bun.sleep(10)
      }
    }
    await c.start()
    await c.command("model", "openrouter:m:free")
    expect(store.getState().privacy).toEqual({ level: "any", seenBy: "openrouter" })
    c.submit("show me .env")
    await waitFor(() => store.getState().permission !== null, "the sensitive-read dialog")
    const req = store.getState().permission!
    expect(req.tool).toBe("read_file")
    expect(req.note).toContain("the content will be sent to openrouter · m:free")
    c.answerPermission("deny")
    await waitFor(() => !c.busy && server!.requests.length === 2, "the cloud turn to end")
    // nada del archivo viajó: la llamada se negó
    expect(JSON.stringify(server.requests[1]!.body)).not.toContain("synthetic-value")
    await c.command("model", "local")
    let asked = false
    const unsub = store.subscribe(() => {
      if (store.getState().permission) asked = true
    })
    c.submit("and locally?")
    await waitFor(() => !c.busy && c.agent!.messages.at(-1)?.content === "Read locally.", "the local turn")
    unsub()
    expect(asked).toBe(false)
    expect(c.agent!.messages.some((m) => m.role === "tool" && String(m.content).includes("synthetic-value"))).toBe(true)
    await c.exit()
  })
})
