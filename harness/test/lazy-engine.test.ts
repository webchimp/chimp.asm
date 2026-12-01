// Motor local perezoso y aviso de otro motor corriendo (SP5 Task 31, spec §8.8).
import { afterEach, describe, expect, test } from "bun:test"
import { testRender } from "@opentui/react/test-utils"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { act, createElement } from "react"
import type { PermissionReply, PermissionRequest } from "../src/agent/events"
import { renderConversation } from "../src/agent/template"
import { Controller, shouldLoadAtStart } from "../src/app/controller"
import { Catalog } from "../src/catalog/models-dev"
import { defaultConfig, type ChimpConfig } from "../src/config"
import { findOtherEngines } from "../src/engine/others"
import { PrefixCache } from "../src/engine/prefix-cache"
import { createEgress } from "../src/net/egress"
import { ConsentStore, PrivacyState } from "../src/privacy"
import { localView } from "../src/providers/local"
import { ProviderSet } from "../src/providers/registry"
import type { PrivacyLevel } from "../src/providers/types"
import { Secrets } from "../src/secrets"
import { SessionStore } from "../src/sessions"
import type { ToolRegistry } from "../src/tools/registry"
import { App } from "../src/ui/App"
import { initialState, UiStore, type UiState } from "../src/ui/state"
import { reply } from "./agent-helpers"
import { chunk, DONE, startFakeOpenAI, type FakeServer, type FakeStep } from "./fixtures/fake-openai"
import { fakeCommand, tempDir, type ScriptItem } from "./helpers"

function fakeProc(entries: { pid: number; argv: string[]; uid: number }[]) {
  const d = tempDir()
  for (const e of entries) {
    mkdirSync(join(d, String(e.pid)))
    writeFileSync(join(d, String(e.pid), "cmdline"), e.argv.join("\0") + "\0")
    writeFileSync(join(d, String(e.pid), "status"), `Name:\tx\nUid:\t${e.uid}\t${e.uid}\t${e.uid}\t${e.uid}\n`)
  }
  mkdirSync(join(d, "self"))
  return d
}

const ok = (text: string): FakeStep => ({ kind: "sse", events: [chunk({ content: text }, "stop"), DONE] })

let servers: FakeServer[] = []
let controllers: Controller[] = []
afterEach(async () => {
  for (const c of controllers) await c.exit()
  for (const s of servers) s.stop()
  controllers = []
  servers = []
})

/** Un controlador con una llave de OpenRouter contra el servidor falso, el motor falso (con `--log`, que solo existe si
 * el motor se lanzó) y, si se pide, la caché de prefijo en `prefixDir`. */
function make(o: {
  level: PrivacyLevel
  cloud: FakeStep[]
  local: ScriptItem[]
  prefixDir?: string
  otherEngines?: () => { pid: number; cmd: string }[]
  config?: Partial<ChimpConfig>
}) {
  const server = startFakeOpenAI(o.cloud)
  servers.push(server)
  const root = tempDir()
  const home = tempDir()
  mkdirSync(join(home, ".config", "chimp"), { recursive: true })
  writeFileSync(join(root, "AGENTS.md"), "Answer in Mexican Spanish.")
  const config = { ...defaultConfig({ HOME: home }), ...o.config }
  const store = new UiStore(initialState({ cwd: root, model: "qwen3-30b-a3b-q4km", theme: "tokyo-night", think: true, expectedLoadMs: 4000, modelBytes: 18.6e9, now: 0 }))
  const { secrets } = Secrets.load({ env: { OPENROUTER_API_KEY: "sk-or-v1-" + "a7".repeat(32) }, path: join(home, "none.json"), providers: config.providers })
  const consent = new ConsentStore(join(home, ".config", "chimp", "consent.json"))
  consent.set("openrouter", true)
  const privacy = new PrivacyState({ level: o.level, source: "test" })
  const egress = createEgress({ level: () => privacy.level, consent: async (p) => consent.get(p) === true, secretValues: () => secrets.values(), webInLocal: false })
  const catalog = new Catalog({ bundledPath: join(home, "none.json"), cachePath: join(home, "cache.json"), level: () => privacy.level })
  const providers = new ProviderSet({ secrets, egress, level: () => privacy.level, catalog, config, baseUrls: { openrouter: server.url } })
  const log = join(tempDir(), "engine.log")
  const c = new Controller({
    config,
    cwd: root,
    engineCommand: fakeCommand({ responses: o.local, ctx: 32768, log, modelId: "5" }),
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
    ...(o.prefixDir ? { prefixCache: new PrefixCache({ dir: o.prefixDir, maxBytes: 1 << 30, engineId: "fake-engine" }) } : {}),
    ...(o.otherEngines ? { otherEngines: o.otherEngines } : {}),
    onExit: () => {},
  })
  controllers.push(c)
  const notices = () => store.getState().items.filter((i) => i.kind === "notice").map((i) => (i as { text: string }).text)
  const answers = async (n: number) => {
    const until = Date.now() + 15_000
    while ((c.busy || (c.agent?.messages.filter((m) => m.role === "assistant").length ?? 0) < n) && Date.now() < until) await Bun.sleep(10)
  }
  // la caché del motor contra la plantilla de la conversación (forma "siguiente pregunta")
  const template = () => {
    const a = c.agent!
    return renderConversation(localView(a.messages), (c as unknown as { tools: ToolRegistry }).tools.specs(), { addGenerationPrompt: false, think: a.think })
  }
  return { c, store, server, log, notices, answers, template, root }
}

/** Los estados del motor que vio la interfaz (acción engine). */
function track(store: UiStore): UiState["engine"][] {
  const seen: UiState["engine"][] = []
  store.subscribe(() => {
    const e = store.getState().engine
    if (seen.at(-1) !== e) seen.push(e)
  })
  return seen
}

describe("lazy engine", () => {
  test("load at start only for the local level, a local pin or eager", () => {
    expect(shouldLoadAtStart("auto", "local", null)).toBe(true)
    expect(shouldLoadAtStart("auto", "any", null)).toBe(false)
    expect(shouldLoadAtStart("auto", "any", "local")).toBe(true)
    expect(shouldLoadAtStart("eager", "any", null)).toBe(true)
    expect(shouldLoadAtStart("never", "local", null)).toBe(false)
  })

  test("another asm-moe --serve of the same user is found; others and ourselves are not", () => {
    const proc = fakeProc([
      { pid: 4121, argv: ["/home/r/llm-asm-moe/build/asm-moe", "-m", "/m.asmbin", "--serve"], uid: 1000 },
      { pid: 5000, argv: ["/home/r/llm-asm-moe/build/asm-moe", "-m", "/m.asmbin", "--serve"], uid: 1000 },
      { pid: 6000, argv: ["asm-moe", "-p", "hi"], uid: 1000 },
      { pid: 7000, argv: ["/x/asm-moe", "--serve"], uid: 0 },
      { pid: 8000, argv: ["vim", "asm-moe --serve"], uid: 1000 },
    ])
    expect(findOtherEngines({ procDir: proc, uid: 1000, selfPids: [5000] })).toEqual([{ pid: 4121, cmd: "/home/r/llm-asm-moe/build/asm-moe -m /m.asmbin --serve" }])
  })

  test('privacy "any" + engine.start "auto": ready at once without the preload splash, the header says local engine: not loaded, the engine is not launched', async () => {
    const r = make({ level: "any", cloud: [], local: [] })
    const t = await testRender(createElement(App, { store: r.store, actions: r.c, animate: false, permissionArmMs: 0 }), { width: 100, height: 24, exitOnCtrlC: false })
    try {
      await act(async () => {
        await r.c.start()
      })
      const s = r.store.getState()
      expect(s.phase).toBe("ready")
      // sin "loaded": el splash nunca pasó a la lectura del prompt de sistema; el motor no se lanzó
      expect(s.loading.loadedMs).toBeUndefined()
      expect(s.engine).toEqual({ loaded: false, loading: false, startedAt: 0 })
      expect(r.c.engine).toBeNull()
      expect(existsSync(r.log)).toBe(false)
      expect(r.c.agent!.session).not.toBe(r.c.agent!.local)
      await act(async () => {
        await t.renderOnce()
      })
      const f = t.captureCharFrame()
      const head = f.split("\n")[0]!
      expect(head).toContain("[any]")
      expect(head).toContain("○ local engine: not loaded")
      expect(head).not.toContain("▱")
      expect(f).not.toContain("into memory")
      expect(f).not.toContain("pure NASM")
    } finally {
      await act(async () => {
        await r.c.exit()
      })
      await t.dispose()
    }
  })

  test("/model local loads the engine with a progress notice (status row state), the prefix cache serves the preamble and the next message uses it (cache == template)", async () => {
    const prefixDir = join(tempDir(), "prefix")
    // otra corrida con el nivel local (motor al arrancar) deja el preámbulo en la caché de prefijo
    const warm = make({ level: "local", cloud: [], local: [], prefixDir })
    await warm.c.start()
    expect(existsSync(warm.log)).toBe(true)
    expect(readFileSync(warm.log, "utf8")).toMatch(/^SAVE \d+ \d+$/m)
    await warm.c.exit()
    const r = make({ level: "any", cloud: [ok("Hola desde la nube.")], local: [reply({ think: "t", text: "Local uno." })], prefixDir })
    const states = track(r.store)
    await r.c.start()
    r.c.submit("primera pregunta")
    await r.answers(1)
    expect(r.c.agent!.messages.at(-1)).toMatchObject({ content: "Hola desde la nube." })
    expect(existsSync(r.log)).toBe(false)
    await r.c.command("model", "local")
    // la fila de estado mostró la precarga (loading con su inicio) y terminó cargado
    const loading = states.find((e) => e.loading)
    expect(loading?.startedAt).toBeGreaterThan(0)
    expect(r.store.getState().engine).toMatchObject({ loaded: true, loading: false })
    const n = r.notices()
    expect(n.some((x) => x.startsWith("Loading the local engine (qwen3-30b-a3b-q4km, 18.6 GB)"))).toBe(true)
    expect(n.some((x) => /^Local engine loaded in \d+\.\d s\.$/.test(x))).toBe(true)
    expect(n.join("\n")).toContain("Using the local engine")
    expect(r.c.agent!.session).toBe(r.c.agent!.local)
    // primera vez del motor a media conversación: LOAD del preámbulo (sin MFEED de él) y luego lo que falta
    const log = readFileSync(r.log, "utf8")
    expect(log).toMatch(/^LOAD \d+$/m)
    expect(log).not.toMatch(/^SAVE /m)
    r.c.submit("segunda pregunta")
    await r.answers(2)
    expect(r.c.agent!.messages.at(-1)).toMatchObject({ content: "Local uno." })
    const dump = await r.c.agent!.engine.dump()
    expect(dump).toBe(r.template())
    expect(dump.split("<environment>\n").length - 1).toBe(1)
    expect(dump).toContain("Hola desde la nube.")
    expect(r.server.requests.filter((q) => q.method === "POST").length).toBe(1)
  })

  test("routing falls back to the lazy engine: the other-engine warning comes before the launch, then the engine loads and answers", async () => {
    const other = { pid: 4121, cmd: "/home/r/llm-asm-moe/build/asm-moe -m /m.asmbin --serve" }
    const r = make({
      level: "any",
      // la única llave es rechazada: ningún modelo de la nube puede contestar
      cloud: [{ kind: "json", status: 401, body: { error: { message: "bad key" } } }],
      local: [reply({ think: "u", text: "Local contesta." })],
      otherEngines: () => [other],
    })
    const warning = "another engine (pid 4121) is running; both will compete for the CPU"
    let launchedAtWarning = null as boolean | null
    r.store.subscribe(() => {
      if (launchedAtWarning === null && r.notices().some((x) => x.includes(warning))) launchedAtWarning = existsSync(r.log)
    })
    await r.c.start()
    expect(r.c.engine).toBeNull()
    expect(r.notices().some((x) => x.includes(warning))).toBe(false)
    r.c.submit("hola")
    await r.answers(1)
    expect(launchedAtWarning).toBe(false)
    expect(r.notices().filter((x) => x.includes(warning)).length).toBe(1)
    expect(r.notices().some((x) => x.includes("the local engine continues this task (loading it first)"))).toBe(true)
    expect(r.c.agent!.messages.at(-1)).toMatchObject({ content: "Local contesta." })
    expect(r.store.getState().engine).toMatchObject({ loaded: true, loading: false })
    expect(existsSync(r.log)).toBe(true)
    const dump = await r.c.agent!.engine.dump()
    expect(dump).toBe(r.template())
  })
})

describe("the cloud session does not depend on the local engine's health (I3)", () => {
  const bashCall = (id: string, command: string): FakeStep => ({
    kind: "sse",
    events: [chunk({ tool_calls: [{ index: 0, id, function: { name: "bash", arguments: JSON.stringify({ command }) } }] }), chunk({}, "tool_calls"), DONE],
  })
  const idle = async (c: Controller) => {
    const until = Date.now() + 15_000
    while (c.busy && Date.now() < until) await Bun.sleep(10)
  }
  const waitFor = async (what: string, f: () => boolean) => {
    const until = Date.now() + 15_000
    while (!f()) {
      if (Date.now() > until) throw new Error(`timed out waiting for ${what}`)
      await Bun.sleep(10)
    }
  }
  const kill = (c: Controller) => (c.engine as unknown as { proc: { kill(s: string): void } }).proc.kill("SIGKILL")

  test("a crash keeps the cloud's permission dialog open; with the engine down for good the cloud still asks and runs", async () => {
    const r = make({
      level: "any",
      cloud: [bashCall("c1", "echo one > one.txt"), ok("Done one."), bashCall("c2", "echo two > two.txt"), ok("Done two.")],
      local: [],
      config: { engine: { start: "eager" } },
    })
    await r.c.start()
    expect(r.c.engine?.alive).toBe(true)
    r.c.submit("write one")
    await waitFor("the first dialog", () => r.store.getState().permission !== null)
    expect(r.c.agent!.session).not.toBe(r.c.agent!.local)
    kill(r.c)
    await waitFor("the crash notice", () => r.notices().some((x) => x.startsWith("The local engine stopped")))
    // el diálogo de la nube sigue abierto: la caída del motor local no lo cancela
    expect(r.store.getState().permission).not.toBeNull()
    r.c.answerPermission("once")
    await idle(r.c)
    expect(r.c.agent!.messages.at(-1)).toMatchObject({ content: "Done one." })
    expect(readFileSync(join(r.root, "one.txt"), "utf8").trim()).toBe("one")
    await waitFor("the restart notice", () => r.notices().some((x) => x.startsWith("Local engine restarted")))
    expect(r.notices().join("\n")).not.toContain("the conversation was read again")
    // tres caídas: el motor queda apagado; la nube sigue pidiendo permisos (antes: "cancelled" para siempre)
    ;(r.c as unknown as { restarts: number[] }).restarts = [Date.now(), Date.now(), Date.now()]
    kill(r.c)
    await waitFor("the final crash notice", () => r.notices().some((x) => x.startsWith("The local engine stopped again")))
    expect(r.c.engine?.alive).toBe(false)
    r.c.submit("write two")
    await waitFor("the second dialog", () => r.store.getState().permission !== null)
    r.c.answerPermission("once")
    await idle(r.c)
    expect(r.c.agent!.messages.at(-1)).toMatchObject({ content: "Done two." })
    expect(r.c.agent!.messages.filter((m) => m.role === "tool").map((m) => m.status)).toEqual(["ok", "ok"])
  })
})

describe("Esc on a verifier's or formatter's dialog (m4)", () => {
  test("Esc skips only this run (null, the check stays on); n turns it off (false); Esc on a tool's dialog is still a no", async () => {
    const r = make({ level: "local", cloud: [], local: [] })
    await r.c.start()
    type AskVerify = (v: { label: string; argv: string[]; cwd: string; timeoutMs: number; rule: string }, toolId: string, kind?: "verify" | "format") => Promise<boolean | "session" | null>
    const askVerify = (r.c as unknown as { askVerify: AskVerify }).askVerify.bind(r.c)
    const v = { label: "tsc", argv: ["tsc", "--noEmit"], cwd: r.root, timeoutMs: 60_000, rule: "verify:tsc" }
    for (const kind of ["verify", "format"] as const) {
      let p = askVerify(v, "t1", kind)
      expect(r.store.getState().permission).toMatchObject({ escSkips: true })
      expect(r.store.getState().permission!.note).toContain("Esc skips only this time.")
      r.c.answerPermission("esc")
      expect(await p).toBeNull()
      p = askVerify(v, "t2", kind)
      r.c.answerPermission("deny")
      expect(await p).toBe(false)
    }
    type Ask = (q: PermissionRequest, s: AbortSignal) => Promise<PermissionReply>
    const ask = (r.c as unknown as { ask: Ask }).ask.bind(r.c)
    const p = ask({ id: "b1", tool: "bash", icon: "❯", summary: "rm x", preview: { kind: "command", command: "rm x", cwd: r.root }, rule: "bash:rm" }, new AbortController().signal)
    r.c.answerPermission("esc")
    expect(await p).toBe("deny")
  })
})
