import { afterEach, describe, expect, test } from "bun:test"
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { act } from "react"
import { Controller } from "../src/app/controller"
import { Catalog } from "../src/catalog/models-dev"
import { parseArgs } from "../src/cli"
import { defaultConfig } from "../src/config"
import { isSensitivePath, SensitiveReadGuard } from "../src/control/sensitive"
import { readFile } from "../src/tools/fs"
import { grep } from "../src/tools/grep"
import type { Tool } from "../src/tools/types"
import { cloudLabel, fitPath, midCut } from "../src/ui/components/Header"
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

type Rig = Awaited<ReturnType<typeof startUi>>
const notices = (u: Rig) => u.store.getState().items.flatMap((i) => (i.kind === "notice" ? [i.text] : []))
/** Espera un aviso que contenga `s` (los avisos largos se parten en el cuadro: se mira el estado). */
async function waitNotice(u: Rig, s: string): Promise<string> {
  for (let i = 0; i < 500; i++) {
    const n = notices(u).find((x) => x.includes(s))
    if (n) return n
    await act(async () => void (await Bun.sleep(10)))
  }
  throw new Error(`timed out waiting for a notice with "${s}"; notices: ${JSON.stringify(notices(u))}`)
}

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

  test('privacy.default "any" (an all-cloud setting) never asks: every project starts at any with the badge', async () => {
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
    // también opencode (OpenCode Zen, el trabajador de task type opencode)
    await u.until((s) => s.includes("Consent recorded for: openrouter, nvidia, gemini, groq, cloudflare, opencode"), "consent all")
    expect(u.consent().all()).toEqual({ openrouter: true, nvidia: true, gemini: true, groq: true, cloudflare: true, opencode: true })
    u.controller.submit("/privacy consent opencode off")
    await u.until((s) => s.includes("Consent for opencode: no"), "opencode revoked")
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
    await waitFor(() => !c.busy && server!.requests.filter((q) => q.method === "POST").length === 2, "the cloud turn to end")
    // nada del archivo viajó: la llamada se negó
    expect(JSON.stringify(server.requests.filter((q) => q.method === "POST")[1]!.body)).not.toContain("synthetic-value")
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

  test("two concurrent consent requests for the same provider share one dialog and its answer; s works as yes", async () => {
    const u = await startUi({ responses: [], config: { privacy: { default: "any", projects: {} } } as never })
    await u.ready()
    const shown = new Set<string>()
    const unsub = u.store.subscribe(() => {
      const c = u.store.getState().choice
      if (c) shown.add(c.id)
    })
    const p1 = u.controller.askConsent("nvidia")
    const p2 = u.controller.askConsent("nvidia")
    const f = await u.until((s) => s.includes("Send conversations and files to nvidia? (all projects)"), "consent dialog")
    expect(f).toContain("[y] yes (always)")
    expect(f).toContain("y / n answer")
    // la tecla de la spec (s, sí) también contesta que sí
    await u.type("s")
    expect([await p1, await p2]).toEqual([true, true])
    unsub()
    expect(shown.size).toBe(1)
    expect(u.store.getState().choice).toBeNull()
    expect(u.consent().get("nvidia")).toBe(true)
    await u.stop()
  })

  test("a consent request while /privacy's dialog is open waits its turn instead of cancelling it; loosening lists only new providers", async () => {
    const u = await startUi({ responses: [], config: { privacy: { default: "no-train", projects: {} } } as never })
    await u.ready()
    u.controller.submit("/privacy any")
    await u.until((s) => s.includes("Loosen the privacy level to any?"), "loosen dialog")
    const loosen = u.store.getState().choice!
    // openrouter (data_collection: deny) ya estaba permitido en no-train: no es nuevo
    expect(loosen.lines[0]).toBe("This sends the project's data to: nvidia, gemini.")
    expect(loosen.lines[1]).toContain("openrouter (already allowed) is no longer limited to data_collection: deny")
    const consent = u.controller.askConsent("groq")
    await act(async () => void (await Bun.sleep(50)))
    // el de /privacy sigue abierto; el del consentimiento espera
    expect(u.store.getState().choice!.id).toBe(loosen.id)
    u.controller.answerChoice(loosen.id, "y")
    await u.until((s) => s.includes("Send conversations and files to groq? (all projects)"), "consent after the loosen dialog")
    await waitNotice(u, "Privacy level: any for")
    expect(notices(u).some((n) => n.includes("Privacy level unchanged"))).toBe(false)
    expect(u.store.getState().privacy?.level).toBe("any")
    u.controller.answerChoice(u.store.getState().choice!.id, "y")
    expect(await consent).toBe(true)
    expect(u.store.getState().choice).toBeNull()
    await u.stop()
  })

  test("exiting cancels the open dialog and the queued ones", async () => {
    const u = await startUi({ responses: [], config: { privacy: { default: "any", projects: {} } } as never })
    await u.ready()
    const a = u.controller.askConsent("nvidia")
    const b = u.controller.askConsent("gemini")
    await u.until((s) => s.includes("Send conversations and files to nvidia?"), "first dialog")
    await u.stop()
    expect([await a, await b]).toEqual([null, null])
    expect(u.consent().all()).toEqual({})
  })

  test("hardening mid-session says that what was already sent stays sent", async () => {
    const u = await startUi({ responses: [], config: { privacy: { default: "any", projects: {} } } as never })
    await u.ready()
    u.controller.submit("/privacy no-train")
    const n = await waitNotice(u, "Privacy level: no-train for")
    expect(n).toContain("it applies from the next request. What was already sent stays sent.")
    // aflojar (con su confirmación) no lo dice en el aviso final
    u.controller.submit("/privacy any")
    await u.until((s) => s.includes("Loosen the privacy level to any?"), "loosen dialog")
    u.controller.answerChoice(u.store.getState().choice!.id, "y")
    expect(await waitNotice(u, "Privacy level: any for")).not.toContain("stays sent")
    await u.stop()
  })

  test("sensitive paths: a symlink to .env counts, .git-credentials and .pgpass too; grep of a single sensitive file asks in a cloud session", async () => {
    const dir = tempDir()
    writeFileSync(join(dir, ".env"), "X=1\n")
    symlinkSync(join(dir, ".env"), join(dir, "notes.txt"))
    writeFileSync(join(dir, "README.md"), "# x\n")
    mkdirSync(join(dir, "src"))
    expect(isSensitivePath(join(dir, "notes.txt"))).toBe(true)
    expect(isSensitivePath(join(dir, "README.md"))).toBe(false)
    expect(isSensitivePath(join(dir, "missing.txt"))).toBe(false)
    for (const n of [".git-credentials", ".pgpass", ".env.local", ".envrc", "id_ed25519", "server.key", "cert.PEM", "credentials.json", ".npmrc", ".netrc", "my-secret.txt"])
      expect([n, isSensitivePath(join(dir, n))]).toEqual([n, true])
    let target: string | null = "openrouter · m:free"
    const g = new SensitiveReadGuard({ cwd: dir, target: () => target })
    const call = (tool: Tool, args: Record<string, unknown>) => g.check({ id: "t", tool, name: tool.spec.name, args, index: 0 })
    const ask = { kind: "ask", note: "the content will be sent to openrouter · m:free" }
    expect(await call(readFile, { path: "notes.txt" })).toMatchObject(ask)
    expect(await call(grep, { pattern: "X", path: "notes.txt" })).toMatchObject(ask)
    expect(await call(grep, { pattern: "X", path: ".env" })).toMatchObject({ ...ask, rule: `grep=${join(dir, ".env")}` })
    // una carpeta, la carpeta de trabajo o un archivo cualquiera: sin pregunta
    expect(await call(grep, { pattern: "X" })).toBeUndefined()
    expect(await call(grep, { pattern: "X", path: "src" })).toBeUndefined()
    expect(await call(grep, { pattern: "X", path: "README.md" })).toBeUndefined()
    // con el motor local nada viaja: no pregunta
    target = null
    expect(await call(readFile, { path: "notes.txt" })).toBeUndefined()
    expect(await call(grep, { pattern: "X", path: ".env" })).toBeUndefined()
  })

  test("header with a cloud model: provider and model are cut first (middle ellipsis on the model), the folder stays legible", async () => {
    expect(midCut("llama-3.1-nemotron-ultra-253b-v1-instruct-preview", 10)).toBe("llama…view")
    expect(midCut("short", 10)).toBe("short")
    expect(fitPath("~/work/client/my-project", 30)).toBe("~/work/client/my-project")
    expect(fitPath("/home/u/work/client/my-project", 20)).toBe("…/client/my-project")
    expect(fitPath("/home/u/work/client/my-project", 14)).toBe("…/my-project")
    expect(fitPath("/home/u/work/client/my-project", 10)).toBe("my-project")
    expect(cloudLabel("openrouter", "meta-llama/llama-3.3-70b-instruct:free", 60, false)).toEqual({ provider: "openrouter", model: "llama-3.3-70b-instruct" })
    expect(cloudLabel("my-company-custom-gateway", "nvidia/llama-3.1-nemotron-ultra-253b-v1-instruct-preview:free", 28, false)).toEqual({ provider: "my-company-cus…", model: "llama…view" })
    // sin lugar para 10 celdas del modelo: solo el proveedor (quién ve los datos)
    expect(cloudLabel("my-company-custom-gateway", "x/a-very-long-model-name", 18, false)).toEqual({ provider: "my-company-custom…" })
    expect(cloudLabel("my-company-custom-gateway", "x/model", 18, false)).toEqual({ provider: "my-compan…", model: "model" })
    const base = tempDir()
    const dir = join(base, "my-project")
    mkdirSync(dir)
    writeFileSync(join(dir, "README.md"), "# x\n")
    for (const width of [100, 110]) {
      const u = await startUi({ responses: [], dir, width, height: 24, config: { privacy: { default: "no-train", projects: {} } } as never })
      await act(async () => {
        u.store.dispatch({ type: "route", provider: "my-company-custom-gateway", model: "nvidia/llama-3.1-nemotron-ultra-253b-v1-instruct-preview:free", reason: "x", class: "heavy" })
      })
      const head = (await u.until((s) => s.includes("[no-train]") && s.includes("my-company"), "header")).split("\n")[0]!
      expect(head).toContain(" my-project ")
      expect(head).toContain("[no-train]")
      expect(head).toContain("● think")
      if (width === 110) expect(head).toMatch(/my-company-\S*… · \S+…\S+ /)
      else expect(head).toMatch(/my-company-\S*… /)
      await u.stop()
    }
  })
})
