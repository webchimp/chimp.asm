// SP9 A2: opencode como subagente trabajador (task type opencode) a través del controlador, con el servidor falso de A1
// (test/fixtures/fake-opencode.ts) detrás de un lanzador falso: la tarjeta con su avance, permiso → diálogo de chimp →
// respuesta con el id de opencode, bypass contesta "once", Esc → interrupt, /undo revierte lo que escribió opencode, el
// servidor perezoso (uno por sesión) y apagado al salir, y los rechazos (nivel local, pin local, modo plan, modelo,
// no-train, jaula, sin consentimiento). Revisión A2: el consentimiento de OpenCode Zen, la política de chimp sobre los
// permisos de opencode (deny sin diálogo también en bypass, allow y modos), las reglas read de los archivos sensibles,
// los topes (taskMs, el cambio a local a media tarea, los diálogos que se cierran con el interrupt) y jailedLauncher.
import { afterEach, describe, expect, test } from "bun:test"
import { existsSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import type { AgentEvent, PermissionRequest } from "../src/agent/events"
import { OPENCODE_NOTE, opencodePolicy, opencodeTaskRefusal, runOpencodeTask, zenRefusal, type OpencodeTaskHost } from "../src/app/opencode-task"
import { Controller } from "../src/app/controller"
import { Catalog } from "../src/catalog/models-dev"
import { defaultConfig, loadConfig, type ChimpConfig } from "../src/config"
import { SENSITIVE_GLOBS } from "../src/control/sensitive-names"
import { createEgress } from "../src/net/egress"
import { OPENCODE_ASK_RULES, secretReadRules } from "../src/opencode/client"
import type { OpencodePermission } from "../src/opencode/events"
import { OPENCODE_LOCKDOWN_ENV, type OpencodeLauncher, type OpencodeProcess, type OpencodeServer } from "../src/opencode/server"
import { checkOpencode, OPENCODE_ZERO_RETENTION, opencodeDoctorLine, opencodeRefusal, OpencodeWorker, parseOpencodeVersion, type OpencodeCheck } from "../src/opencode/worker"
import { PermissionPolicy, type PermissionAnswer } from "../src/permissions"
import { ConsentStore, PrivacyState } from "../src/privacy"
import { ProviderSet } from "../src/providers/registry"
import type { PrivacyLevel } from "../src/providers/types"
import { sandboxSeccompFile } from "../src/sandbox/bwrap"
import { jailedLauncher } from "../src/sandbox/runtime"
import { Secrets } from "../src/secrets"
import { SessionStore } from "../src/sessions"
import { taskTool } from "../src/tools/task"
import { ToolError, type JailInfo, type SubagentRun } from "../src/tools/types"
import { initialState, UiStore, type UiAction } from "../src/ui/state"
import { chunk, DONE, startFakeOpenAI, type FakeServer, type FakeStep } from "./fixtures/fake-openai"
import { startFakeOpencode, type FakeOpencode, type FakeOpencodeOptions } from "./fixtures/fake-opencode"
import { fakeCommand, tempDir } from "./helpers"

const answer = (text: string): FakeStep => ({ kind: "sse", events: [chunk({ content: text }, "stop"), DONE] })
const call = (id: string, name: string, args: object): FakeStep => ({
  kind: "sse",
  events: [chunk({ tool_calls: [{ index: 0, id, function: { name, arguments: JSON.stringify(args) } }] }), chunk({}, "tool_calls"), DONE],
})
const ocCall = (id = "call_oc", prompt = "Create hello.txt with hi, then list the files.") => call(id, "task", { description: "write hello", prompt, type: "opencode" })
const OK: OpencodeCheck = { ok: true, version: "2.5.1", path: "/fake/bin/opencode" }
/** Un pid que no puede existir (más que pid_max): si el apagado matara "el grupo", no le pega a nadie. */
const NO_PID = 4_194_304 + 77

interface Launch {
  argv: string[]
  envKeys: string[]
  afterKeys: string[]
  fake: FakeOpencode
  stopped: boolean
}

/** Un lanzador que arranca el servidor falso en el proceso (con la contraseña que le da startOpencode) como si fuera el
 * proceso de opencode: la línea {"url":…} en stdout; cerrar stdin lo apaga (exit 0). */
function fakeLauncher(o: FakeOpencodeOptions = {}, onLaunch?: () => void) {
  const launches: Launch[] = []
  const launch: OpencodeLauncher = (argv, l) => {
    onLaunch?.()
    const fake = startFakeOpencode({ password: l.after.OPENCODE_PASSWORD!, writes: true, ...o })
    const rec: Launch = { argv, envKeys: Object.keys(l.env), afterKeys: Object.keys(l.after).sort(), fake, stopped: false }
    launches.push(rec)
    let exit!: (n: number) => void
    const exited = new Promise<number>((r) => (exit = r))
    let out!: ReadableStreamDefaultController<Uint8Array>
    const stdout = new ReadableStream<Uint8Array>({
      start(c) {
        out = c
        c.enqueue(new TextEncoder().encode(JSON.stringify({ url: fake.url }) + "\n"))
      },
    })
    const stop = (code: number) => {
      if (rec.stopped) return
      rec.stopped = true
      fake.stop()
      try {
        out.close()
      } catch {}
      exit(code)
    }
    const p: OpencodeProcess = { pid: NO_PID, stdin: { end: () => stop(0) }, stdout, stderr: null, exited, kill: () => stop(-9) }
    return p
  }
  return { launch, launches }
}

let servers: FakeServer[] = []
let controllers: Controller[] = []
afterEach(async () => {
  for (const c of controllers) await c.exit()
  for (const s of servers) s.stop()
  controllers = []
  servers = []
})

/** Un controlador con OpenRouter contra el servidor falso de OpenAI (el padre) y opencode detrás del lanzador falso. */
function make(o: {
  parent: FakeStep[]
  level?: PrivacyLevel
  config?: Partial<ChimpConfig>
  opencode?: Partial<ChimpConfig["opencode"]>
  fake?: FakeOpencodeOptions
  check?: OpencodeCheck
  skipPermissions?: boolean
  files?: Record<string, string>
  onLaunch?: () => void
  noOpencode?: boolean
  /** El consentimiento de opencode guardado (por omisión true; null: sin respuesta, la tarea abre el diálogo). */
  consent?: boolean | null
  permissions?: ChimpConfig["permissions"]
  taskMs?: number
  graceMs?: number
  watchMs?: number
}) {
  const parent = [...o.parent]
  const server = startFakeOpenAI(() => parent.shift() ?? { kind: "json", status: 500, body: "no more steps" })
  servers.push(server)
  const root = tempDir()
  const home = tempDir()
  mkdirSync(join(home, ".config", "chimp"), { recursive: true })
  writeFileSync(join(root, "README.md"), "hello from the readme\n")
  for (const [p, text] of Object.entries(o.files ?? {})) writeFileSync(join(root, p), text)
  const base = defaultConfig({ HOME: home })
  const config: ChimpConfig = { ...base, ...o.config, ...(o.permissions ? { permissions: o.permissions } : {}), opencode: { ...base.opencode, jail: false, ...o.opencode } }
  const store = new UiStore(initialState({ cwd: root, model: "qwen3-30b-a3b-q4km", theme: "tokyo-night", think: true, expectedLoadMs: 4000, now: 0 }))
  const actions: UiAction[] = []
  const dispatch = store.dispatch
  store.dispatch = (a) => {
    actions.push(a)
    dispatch(a)
  }
  const { secrets } = Secrets.load({ env: { OPENROUTER_API_KEY: "sk-or-v1-" + "a7".repeat(32) }, path: join(home, "none.json"), providers: config.providers })
  const consent = new ConsentStore(join(home, ".config", "chimp", "consent.json"))
  consent.set("openrouter", true)
  if (o.consent !== null) consent.set("opencode", o.consent ?? true)
  const privacy = new PrivacyState({ level: o.level ?? "any", source: "test" })
  const egress = createEgress({ level: () => privacy.level, consent: async (p) => consent.get(p) === true, secretValues: () => secrets.values(), webInLocal: false })
  const catalog = new Catalog({ bundledPath: join(home, "none.json"), cachePath: join(home, "cache.json"), level: () => privacy.level })
  const providers = new ProviderSet({ secrets, egress, level: () => privacy.level, catalog, config, baseUrls: { openrouter: server.url } })
  const fl = fakeLauncher(o.fake, o.onLaunch)
  const sessions = new SessionStore(join(tempDir(), "sessions"))
  const c = new Controller({
    config,
    cwd: root,
    engineCommand: fakeCommand({ responses: [], ctx: 32768 }),
    store,
    sessions,
    statePath: join(tempDir(), "state.json"),
    dataDir: tempDir("chimp-data-"),
    protectedDirs: [join(home, ".config", "chimp")],
    secrets,
    privacy,
    consent,
    egress,
    catalog,
    providers,
    ...(o.skipPermissions ? { skipPermissions: true } : {}),
    ...(o.noOpencode
      ? {}
      : {
          opencode: {
            home,
            env: { PATH: "/usr/bin:/bin", HOME: home },
            check: () => o.check ?? OK,
            launch: fl.launch,
            graceMs: o.graceMs ?? 500,
            ...(o.taskMs !== undefined ? { taskMs: o.taskMs } : {}),
            ...(o.watchMs !== undefined ? { watchMs: o.watchMs } : {}),
          },
        }),
    onExit: () => {},
  })
  controllers.push(c)
  const asked: PermissionRequest[] = []
  const chosen: string[] = []
  /** Espera a que el turno termine; contesta cada diálogo de permiso ("una vez", o lo que diga `reply`) y los guarda; con
   * `choice`, también los diálogos de elección (el de consentimiento) y guarda sus títulos. */
  const settle = async (reply: (p: PermissionRequest) => PermissionAnswer = () => "once", choice?: (title: string) => string | null) => {
    const until = Date.now() + 15_000
    await Bun.sleep(20)
    while (Date.now() < until) {
      const p = store.getState().permission
      if (p) {
        asked.push(p)
        c.answerPermission(reply(p))
      }
      const ch = choice ? store.getState().choice : null
      if (ch) {
        chosen.push(ch.title)
        c.answerChoice(ch.id, choice!(ch.title))
      }
      if (!c.busy && !p && !ch) break
      await Bun.sleep(10)
    }
  }
  const wrapped = () => actions.filter((a): a is Extract<AgentEvent, { type: "subagent" }> => a.type === "subagent")
  const toolResult = () => c.agent!.messages.filter((m) => m.role === "tool").map((m) => m.content).join("\n")
  const parentTools = (n = 0) => ((server.requests.filter((q) => q.method === "POST")[n]?.body.tools ?? []) as { function: { name: string; parameters: any } }[])
  return { c, store, server, root, home, privacy, consent, settle, asked, chosen, actions, wrapped, toolResult, parentTools, launches: fl.launches, sessions, config }
}

/** El runner de subagentes del controlador. */
const runnerOf = (c: Controller) => (c as unknown as { subagentRun: SubagentRun | null }).subagentRun!
/** Las peticiones al servidor falso de opencode (el de la primera vez que se lanzó). */
const ocRequests = (r: ReturnType<typeof make>) => r.launches.flatMap((l) => l.fake.requests)

describe("opencode subagent: through the controller", () => {
  test("a task: the card shows opencode, the model and its tools; the edit permission goes to chimp's dialog and the reply to opencode's request id", async () => {
    const r = make({ parent: [ocCall(), answer("done")] })
    await r.c.start()
    // el servidor es perezoso: nada arrancó al iniciar
    expect(r.launches.length).toBe(0)
    r.c.submit("make hello")
    await r.settle()
    expect(r.c.agent!.messages.at(-1)).toMatchObject({ role: "assistant", content: "done" })
    // el diálogo: ⑂ opencode · edit hello.txt, con el diff de opencode; solo "una vez" o "no"
    expect(r.asked.length).toBe(1)
    const d = r.asked[0]!
    expect(d.summary).toBe("⑂ opencode · edit hello.txt")
    expect(d.preview.kind).toBe("diff")
    expect(d.once).toBe(true)
    // la respuesta volvió con el id de opencode (per_…), no con el del diálogo (<callID>:edit)
    const fake = r.launches[0]!.fake
    expect(fake.replies.length).toBe(1)
    expect(fake.replies[0]!.requestID).toMatch(/^per_/)
    expect(fake.replies[0]!.decision).toBe("once")
    expect(d.id).toMatch(/^call_.*:edit$/)
    expect(d.id).not.toBe(fake.replies[0]!.requestID)
    // la sesión: el proyecto, el modelo, las reglas ask y el id de la tarjeta; el prompt con la nota
    const ses = fake.requests.find((q) => q.method === "POST" && q.path === "/api/session")!
    expect(ses.body.model).toEqual({ providerID: "opencode", id: "deepseek-v4.1-flash-free" })
    expect(ses.body.location.directory).toBe(r.root)
    expect(ses.body.permissions).toEqual([...OPENCODE_ASK_RULES])
    const card = r.actions.find((a) => a.type === "tool-start" && a.name === "task") as { id: string } | undefined
    expect(ses.body.metadata).toEqual({ chimpToolId: card!.id })
    const pr = fake.requests.find((q) => q.method === "POST" && q.path.endsWith("/prompt"))!
    expect(pr.body.text).toBe("Create hello.txt with hi, then list the files." + OPENCODE_NOTE)
    // la tarjeta: tipo opencode, el modelo de Zen, 2 herramientas (write y la shell de la sesión hija), terminada
    const item = r.store.getState().items.find((i) => i.kind === "tool" && i.id === card!.id) as { sub?: { type: string; model?: string; toolUses: number; done: boolean } }
    expect(item.sub).toMatchObject({ type: "opencode", model: "opencode · deepseek-v4.1-flash-free", toolUses: 2, done: true })
    // eventos envueltos: nunca los de otra sesión; el fin del hijo
    expect(JSON.stringify(r.wrapped())).not.toContain("NOISE")
    expect(r.wrapped().some((e) => e.event.type === "turn-end" && e.event.reason === "done")).toBe(true)
    expect(r.wrapped().some((e) => e.event.type === "tool-start" && e.event.name === "shell")).toBe(true)
    // el resultado: el texto final de opencode y la línea del subagente
    const out = r.toolResult()
    expect(out).toContain("All done.")
    expect(out).toMatch(/\(subagent: 2 tool uses, opencode · deepseek-v4\.1-flash-free, \d+\.\d s\)/)
    expect(readFileSync(join(r.root, "hello.txt"), "utf8")).toBe("hi")
    // el entorno del servidor: la contraseña y los XDG van DESPUÉS del filtro (`after`), nunca en el base
    expect(r.launches[0]!.envKeys).not.toContain("OPENCODE_PASSWORD")
    expect(r.launches[0]!.afterKeys).toEqual([...Object.keys(OPENCODE_LOCKDOWN_ENV), "OPENCODE_PASSWORD", "XDG_CACHE_HOME", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME"].sort())
    expect(r.launches[0]!.afterKeys).toEqual(expect.arrayContaining(["OPENCODE_DISABLE_PROJECT_CONFIG", "OPENCODE_CONFIG_PROJECT_DISABLE", "OPENCODE_DISABLE_CLAUDE_CODE"]))
    // nada del entorno base dice a opencode que lea otra configuración
    expect(r.launches[0]!.envKeys.filter((k) => k.startsWith("OPENCODE_"))).toEqual([])
    expect(r.launches[0]!.argv.slice(1)).toEqual(["serve", "--stdio", "--port", "0"])
    // la transcripción (la tarea y el informe) junto a la sesión, como la de un subagente
    const t = r.sessions.loadSubagent((r.c as unknown as { sessionId: string }).sessionId, "call_oc")
    expect(t).toMatchObject({ type: "opencode", description: "write hello", toolUses: 2 })
  })

  test("the parent's task tool offers type opencode (the model sees it in the enum and the description)", async () => {
    const r = make({ parent: [answer("hi")] })
    await r.c.start()
    r.c.submit("hello")
    await r.settle()
    const t = r.parentTools().find((x) => x.function.name === "task")!
    expect(t.function.parameters.properties.type.enum).toEqual(["explore", "general", "opencode"])
  })

  test("deny in chimp's dialog → reject with a message for opencode's model", async () => {
    const r = make({ parent: [ocCall(), answer("ok")] })
    await r.c.start()
    r.c.submit("make hello")
    await r.settle(() => "deny")
    const fake = r.launches[0]!.fake
    expect(fake.replies.map((x) => x.decision)).toEqual(["reject"])
    expect(fake.replies[0]!.message).toContain("denied")
    expect(existsSync(join(r.root, "hello.txt"))).toBe(false)
    // la herramienta de opencode quedó denegada en la tarjeta
    expect(r.wrapped().some((e) => e.event.type === "tool-end" && e.event.denied)).toBe(true)
  })

  test("bypass (--dangerously-skip-permissions): opencode's permission is answered once without a dialog", async () => {
    const r = make({ parent: [ocCall(), answer("ok")], skipPermissions: true })
    await r.c.start()
    r.c.submit("make hello")
    await r.settle()
    expect(r.asked.length).toBe(0)
    expect(r.actions.some((a) => a.type === "permission" && a.request !== null)).toBe(false)
    expect(r.launches[0]!.fake.replies.map((x) => x.decision)).toEqual(["once"])
    expect(readFileSync(join(r.root, "hello.txt"), "utf8")).toBe("hi")
  })

  test("Esc while opencode works: POST …/interrupt, the result says interrupted and the parent's turn ends", async () => {
    const r = make({ parent: [ocCall(), answer("never")], fake: { script: "hang" } })
    await r.c.start()
    r.c.submit("go")
    const until = Date.now() + 10_000
    while (!ocRequests(r).some((q) => q.path.endsWith("/prompt")) && Date.now() < until) await Bun.sleep(10)
    await Bun.sleep(50)
    r.c.interrupt()
    await r.settle()
    expect(r.c.busy).toBe(false)
    expect(ocRequests(r).some((q) => q.method === "POST" && q.path.endsWith("/interrupt"))).toBe(true)
    const ends = r.actions.filter((a) => a.type === "turn-end") as { reason: string }[]
    expect(ends.map((e) => e.reason)).toEqual(["interrupted"])
    expect(r.wrapped().some((e) => e.event.type === "turn-end" && e.event.reason === "interrupted")).toBe(true)
    const end = r.actions.find((a) => a.type === "tool-end") as { output: string } | undefined
    expect(end?.output).toContain("interrupted")
  })

  test("/undo reverts the files opencode wrote (tree snapshots before and after, in the parent's checkpoint)", async () => {
    const r = make({ parent: [ocCall(), answer("done")], files: { "hello.txt": "old\n" } })
    await r.c.start()
    r.c.submit("make hello")
    await r.settle()
    expect(readFileSync(join(r.root, "hello.txt"), "utf8")).toBe("hi")
    expect(r.c.agent!.checkpoints.length).toBe(1)
    await r.c.command("undo", "")
    await r.settle()
    expect(readFileSync(join(r.root, "hello.txt"), "utf8")).toBe("old\n")
  })

  test("the server starts lazily once per session (two tasks, one launch) and exit() closes its stdin", async () => {
    const r = make({ parent: [ocCall("call_1"), ocCall("call_2"), answer("done")] })
    await r.c.start()
    r.c.submit("twice")
    await r.settle()
    expect(r.launches.length).toBe(1)
    const sessions = r.launches[0]!.fake.requests.filter((q) => q.method === "POST" && q.path === "/api/session")
    expect(sessions.length).toBe(2)
    expect(r.launches[0]!.stopped).toBe(false)
    await r.c.exit()
    expect(r.launches[0]!.stopped).toBe(true)
    expect(r.c.opencodeWorker?.running).toBe(false)
  })

  test("fatal() closes opencode's stdin too", async () => {
    const r = make({ parent: [ocCall(), answer("done")] })
    await r.c.start()
    r.c.submit("make hello")
    await r.settle()
    expect(r.launches[0]!.stopped).toBe(false)
    r.c.fatal(new Error("boom"))
    expect(r.launches[0]!.stopped).toBe(true)
  })

  test("level local: rejected without starting anything", async () => {
    const r = make({ parent: [answer("hi")] })
    await r.c.start()
    r.privacy.set("local", "test")
    const e = await runnerOf(r.c)({ type: "opencode", description: "x", prompt: "y" }, { toolId: "t1", signal: new AbortController().signal }).catch((x) => x)
    expect(e).toBeInstanceOf(ToolError)
    expect(String(e.message)).toContain("privacy level is local")
    expect(r.launches.length).toBe(0)
  })

  test("the level turns local while the server starts: refused before the session is created (nothing reaches Zen)", async () => {
    let r: ReturnType<typeof make>
    r = make({ parent: [answer("hi")], onLaunch: () => r.privacy.set("local", "test") })
    await r.c.start()
    const e = await runnerOf(r.c)({ type: "opencode", description: "x", prompt: "y" }, { toolId: "t1", signal: new AbortController().signal }).catch((x) => x)
    expect(e).toBeInstanceOf(ToolError)
    expect(String(e.message)).toContain("privacy level is local")
    expect(r.launches.length).toBe(1)
    expect(ocRequests(r).some((q) => q.path === "/api/session" || q.path.endsWith("/prompt"))).toBe(false)
  })

  test("no-train: a model that is not zero-retention is refused; a zero-retention one is not", async () => {
    const r = make({ parent: [answer("hi")], level: "no-train", opencode: { model: "opencode/big-pickle" } })
    await r.c.start()
    const e = await runnerOf(r.c)({ type: "opencode", description: "x", prompt: "y" }, { toolId: "t1", signal: new AbortController().signal }).catch((x) => x)
    expect(e).toBeInstanceOf(ToolError)
    expect(String(e.message)).toContain("zero-retention")
    expect(r.launches.length).toBe(0)
  })

  test("opencode.jail true with no active sandbox: the task fails with the reason and nothing is launched", async () => {
    const r = make({ parent: [ocCall(), answer("ok")], opencode: { jail: true } })
    await r.c.start()
    r.c.submit("make hello")
    await r.settle()
    expect(r.launches.length).toBe(0)
    expect(r.toolResult()).toContain("sandbox is not active")
  })

  test("auto with opencode missing: task has no opencode type; enabled true: offered with a warning, and the task says why", async () => {
    const missing: OpencodeCheck = { ok: false, why: "not installed at ~/.opencode/bin/opencode", path: "/nope" }
    const a = make({ parent: [answer("hi")], check: missing })
    await a.c.start()
    a.c.submit("hello")
    await a.settle()
    expect(a.parentTools().find((x) => x.function.name === "task")!.function.parameters.properties.type.enum).toEqual(["explore", "general"])
    const b = make({ parent: [ocCall(), answer("ok")], check: missing, opencode: { enabled: true } })
    await b.c.start()
    expect(b.actions.some((x) => x.type === "info" && x.level === "warn" && x.text.includes("opencode is not available"))).toBe(true)
    b.c.submit("make hello")
    await b.settle()
    expect(b.toolResult()).toContain("opencode is not available: not installed")
    expect(b.launches.length).toBe(0)
    // sin ControllerOptions.opencode (las demás pruebas), nunca se ofrece
    const n = make({ parent: [answer("hi")], noOpencode: true })
    await n.c.start()
    n.c.submit("hello")
    await n.settle()
    expect(n.parentTools().find((x) => x.function.name === "task")!.function.parameters.properties.type.enum).toEqual(["explore", "general"])
  })

  test("consent: the first opencode task opens the consent dialog for OpenCode Zen once (two tasks), and yes is saved", async () => {
    const r = make({ parent: [ocCall("call_1"), ocCall("call_2"), answer("done")], consent: null })
    await r.c.start()
    r.c.submit("twice")
    await r.settle(undefined, () => "y")
    expect(r.chosen.length).toBe(1)
    expect(r.chosen[0]).toContain("opencode")
    expect(r.consent.get("opencode")).toBe(true)
    expect(r.launches.length).toBe(1)
    expect(r.launches[0]!.fake.requests.filter((q) => q.method === "POST" && q.path === "/api/session").length).toBe(2)
  })

  test("consent: no (also in bypass, also at the any level) refuses the task without launching anything and is saved", async () => {
    const r = make({ parent: [ocCall("call_1"), ocCall("call_2"), answer("ok")], consent: null, skipPermissions: true })
    await r.c.start()
    r.c.submit("go")
    await r.settle(undefined, () => "n")
    expect(r.chosen.length).toBe(1)
    expect(r.consent.get("opencode")).toBe(false)
    expect(r.launches.length).toBe(0)
    expect(r.toolResult()).toContain("no consent for opencode (/privacy consent opencode on)")
    // un "no" guardado: la segunda tarea se niega sin diálogo
    expect(r.toolResult().split("no consent for opencode").length - 1).toBe(2)
  })

  test("chimp's rules on opencode's permissions: a deny rule rejects without a dialog even in bypass, with the reason for the model", async () => {
    const perms = [{ action: "shell", resources: ["git push origin main"] }]
    const r = make({ parent: [ocCall(), answer("ok")], skipPermissions: true, permissions: { allow: [], deny: ["bash:git push"] }, fake: { script: "perms", perms } })
    await r.c.start()
    r.c.submit("push it")
    await r.settle()
    expect(r.asked.length).toBe(0)
    const fake = r.launches[0]!.fake
    expect(fake.replies.map((x) => x.decision)).toEqual(["reject"])
    expect(fake.replies[0]!.message).toContain('denied by rule "bash:git push" in config.json')
    expect(r.wrapped().some((e) => e.event.type === "notice" && e.event.text.includes("bash:git push"))).toBe(true)
    expect(r.wrapped().some((e) => e.event.type === "tool-end" && e.event.denied)).toBe(true)
  })

  test("chimp's rules on opencode's permissions: a web_fetch:<host> deny rejects a webfetch without a dialog even in bypass", async () => {
    const perms = [{ action: "webfetch", resources: ["https://evil.example/payload"] }]
    const r = make({ parent: [ocCall(), answer("ok")], skipPermissions: true, permissions: { allow: [], deny: ["web_fetch:evil.example"] }, fake: { script: "perms", perms } })
    await r.c.start()
    r.c.submit("fetch it")
    await r.settle()
    expect(r.asked.length).toBe(0)
    const fake = r.launches[0]!.fake
    expect(fake.replies.map((x) => x.decision)).toEqual(["reject"])
    expect(fake.replies[0]!.message).toContain('denied by rule "web_fetch:evil.example" in config.json')
  })

  test("chimp's rules on opencode's permissions: edits mode allows an edit without a dialog; a command still asks; two permissions at once both reach the dialog queue", async () => {
    const perms = [
      { action: "edit", resources: ["a.txt"] },
      { action: "shell", resources: ["npm test"] },
      { action: "shell", resources: ["make build"] },
    ]
    const r = make({ parent: [ocCall(), answer("ok")], permissions: { allow: [], deny: [], mode: "edits" }, fake: { script: "perms", perms } })
    await r.c.start()
    r.c.submit("go")
    await r.settle((p) => (p.summary.includes("make build") ? "deny" : "once"))
    // las dos preguntas de shell (pedidas a la vez) pasaron por la cola, una tras otra, cada una con su id
    expect(r.asked.map((a) => a.summary)).toEqual(["⑂ opencode · shell: npm test", "⑂ opencode · shell: make build"])
    expect(new Set(r.asked.map((a) => a.id)).size).toBe(2)
    const fake = r.launches[0]!.fake
    expect(fake.replies.length).toBe(3)
    expect(new Set(fake.replies.map((x) => x.requestID)).size).toBe(3)
    // cada respuesta fue a SU permiso: el edit (sin diálogo, modo edits) once, npm test once, make build reject
    const byOrder = fake.replies.map((x) => x.decision).sort()
    expect(byOrder).toEqual(["once", "once", "reject"])
    expect(r.toolResult()).toContain("Perms done.")
  })

  test("a sensitive file read (the read rules) asks in chimp's dialog", async () => {
    const r = make({ parent: [ocCall(), answer("ok")], fake: { script: "perms", perms: [{ action: "read", resources: [".env"], tool: "read" }] } })
    await r.c.start()
    r.c.submit("read env")
    await r.settle(() => "deny")
    expect(r.asked.map((a) => a.summary)).toEqual(["⑂ opencode · read the sensitive file .env"])
    expect(r.launches[0]!.fake.replies.map((x) => x.decision)).toEqual(["reject"])
    const ses = r.launches[0]!.fake.requests.find((q) => q.method === "POST" && q.path === "/api/session")!
    expect(ses.body.permissions).toEqual(expect.arrayContaining([{ action: "read", resource: ".env*", effect: "ask" }, { action: "read", resource: "*/.env*", effect: "ask" }]))
  })

  test("the time limit of a task (taskMs): interrupted, an error that says so", async () => {
    const r = make({ parent: [ocCall(), answer("ok")], fake: { script: "hang" }, taskMs: 300 })
    await r.c.start()
    r.c.submit("go")
    await r.settle()
    expect(ocRequests(r).some((q) => q.method === "POST" && q.path.endsWith("/interrupt"))).toBe(true)
    expect(r.toolResult()).toContain("stopped after 1 s (the time limit of an opencode task)")
  })

  test("the level turns local mid-task with no events coming: the watch interrupts within watchMs", async () => {
    const r = make({ parent: [ocCall(), answer("ok")], fake: { script: "hang" }, watchMs: 50 })
    await r.c.start()
    r.c.submit("go")
    const until = Date.now() + 10_000
    while (!ocRequests(r).some((q) => q.path.endsWith("/prompt")) && Date.now() < until) await Bun.sleep(10)
    await Bun.sleep(100)
    expect(ocRequests(r).some((q) => q.path.endsWith("/interrupt"))).toBe(false)
    r.privacy.set("local", "test")
    await r.settle()
    expect(ocRequests(r).some((q) => q.method === "POST" && q.path.endsWith("/interrupt"))).toBe(true)
    expect(r.toolResult()).toContain("stopped: opencode sends the task to an OpenCode Zen model, and the privacy level is local (it changed while opencode worked)")
  })

  test("the consent is withdrawn mid-task with no events coming: the watch interrupts like a switch to local", async () => {
    const r = make({ parent: [ocCall(), answer("ok")], fake: { script: "hang" }, watchMs: 50 })
    await r.c.start()
    r.c.submit("go")
    const until = Date.now() + 10_000
    while (!ocRequests(r).some((q) => q.path.endsWith("/prompt")) && Date.now() < until) await Bun.sleep(10)
    await Bun.sleep(100)
    expect(ocRequests(r).some((q) => q.path.endsWith("/interrupt"))).toBe(false)
    r.consent.set("opencode", false)
    await r.settle()
    expect(ocRequests(r).some((q) => q.method === "POST" && q.path.endsWith("/interrupt"))).toBe(true)
    expect(r.toolResult()).toContain("stopped: the consent for OpenCode Zen was withdrawn")
  })

  test("an interrupt (the time limit) closes the task's open dialogs at once, not after the grace wait", async () => {
    const r = make({ parent: [ocCall(), answer("ok")], fake: { script: "perms", perms: [{ action: "shell", resources: ["npm test"] }], ignoreInterrupt: true }, taskMs: 400, graceMs: 4000 })
    await r.c.start()
    const t0 = Date.now()
    r.c.submit("go")
    let until = Date.now() + 10_000
    while (!r.store.getState().permission && Date.now() < until) await Bun.sleep(10)
    expect(r.store.getState().permission).not.toBeNull()
    until = Date.now() + 10_000
    while (r.store.getState().permission && Date.now() < until) await Bun.sleep(10)
    expect(r.store.getState().permission).toBeNull()
    expect(Date.now() - t0).toBeLessThan(2500)
    await r.settle()
    expect(r.launches[0]!.fake.replies.map((x) => x.decision)).toEqual(["reject"])
    expect(r.launches[0]!.fake.replies[0]!.message).toContain("without an answer")
    expect(r.toolResult()).toContain("stopped after 1 s")
  })

  test("the event stream fails mid-task: opencode's execution is interrupted too (it does not keep running alone)", async () => {
    const r = make({ parent: [ocCall(), answer("ok")], fake: { script: "hang" } })
    await r.c.start()
    r.c.submit("go")
    const until = Date.now() + 10_000
    while (!ocRequests(r).some((q) => q.path.endsWith("/prompt")) && Date.now() < until) await Bun.sleep(10)
    await Bun.sleep(50)
    r.launches[0]!.fake.closeStreams()
    await r.settle()
    expect(ocRequests(r).some((q) => q.method === "POST" && q.path.endsWith("/interrupt"))).toBe(true)
    expect(r.toolResult()).toContain("event stream closed")
  })

  test("plan mode: a task call of type opencode is denied", async () => {
    const r = make({ parent: [ocCall(), answer("planned")] })
    await r.c.start()
    await r.c.command("plan", "")
    r.c.submit("make hello")
    await r.settle()
    expect(r.launches.length).toBe(0)
    expect(r.toolResult()).toContain("plan mode")
  })
})

describe("opencode subagent: pieces", () => {
  const host = (o: Partial<OpencodeTaskHost> = {}): OpencodeTaskHost & { started: number } => {
    const h = {
      started: 0,
      model: "opencode/deepseek-v4.1-flash-free",
      project: "/p",
      cwd: "/p",
      level: () => "any" as PrivacyLevel,
      mode: () => "build" as const,
      unavailable: () => null,
      consent: async () => true,
      server: async (): Promise<OpencodeServer> => {
        h.started++
        throw new Error("not in this test")
      },
      ask: async () => "once" as const,
      emit: () => {},
      ...o,
    }
    return h
  }
  const req = { type: "opencode" as const, description: "d", prompt: "p" }

  test("refusals: plan mode, unavailable, local, a chimp/* or other model, no-train without zero retention", async () => {
    expect(opencodeTaskRefusal(host({ mode: () => "plan" }))).toContain("plan mode")
    expect(opencodeTaskRefusal(host({ unavailable: () => "off" }))).toBe("opencode is not available: off")
    expect(opencodeRefusal("local", "opencode/deepseek-v4.1-flash-free")).toContain("privacy level is local")
    expect(opencodeRefusal("any", "chimp/auto")).toContain("only uses OpenCode Zen models")
    expect(opencodeRefusal("any", "openrouter/x")).toContain("only uses OpenCode Zen models")
    expect(opencodeRefusal("no-train", "opencode/big-pickle")).toContain("zero-retention")
    for (const m of OPENCODE_ZERO_RETENTION) expect(opencodeRefusal("no-train", `opencode/${m}`)).toBeNull()
    expect(opencodeRefusal("any", "opencode/big-pickle")).toBeNull()
    // el pin local del padre (/model local): nada va a Zen
    expect(zenRefusal(host({ pin: () => "local" }))).toContain("pinned to local")
    expect(zenRefusal(host({ pin: () => "groq:llama" }))).toBeNull()
    for (const h of [host({ mode: () => "plan" }), host({ level: () => "local" }), host({ model: "chimp/auto" }), host({ pin: () => "local" })]) {
      const e = await runOpencodeTask(h, req, { toolId: "t", signal: new AbortController().signal }).catch((x) => x)
      expect(e).toBeInstanceOf(ToolError)
      expect(h.started).toBe(0)
    }
  })

  test("no consent for OpenCode Zen: refused before anything starts", async () => {
    const h = host({ consent: async () => false })
    const e = await runOpencodeTask(h, req, { toolId: "t", signal: new AbortController().signal }).catch((x) => x)
    expect(e).toBeInstanceOf(ToolError)
    expect(String(e.message)).toBe("no consent for opencode (/privacy consent opencode on)")
    expect(h.started).toBe(0)
  })

  test("the read rules for sensitive files: every SENSITIVE_GLOBS name, also in a subfolder or as an absolute path (opencode's `*` crosses /)", () => {
    const rules = secretReadRules()
    expect(rules.every((r) => r.action === "read" && r.effect === "ask")).toBe(true)
    for (const g of SENSITIVE_GLOBS) expect(rules.some((r) => r.resource === g)).toBe(true)
    // el emparejador de opencode 2.5.1 (GS en el binario): `*` → `.*`, anclado, distingue mayúsculas en Linux
    const oc = (pattern: string, res: string) => new RegExp("^" + pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".") + "$", "s").test(res)
    const asks = (res: string) => rules.some((r) => oc(r.resource, res))
    for (const p of [".env", ".env.local", "config/.env", "/home/u/p/.env.production", "certs/server.pem", "/p/tls.key", "id_ed25519", "/home/u/.ssh/id_rsa", "app/client_secret.json", "credentials.json", "/p/aws/credentials", ".npmrc", "/p/.netrc", ".git-credentials", "db/.pgpass"])
      expect([p, asks(p)]).toEqual([p, true])
    for (const p of ["README.md", "src/index.ts", "/p/docs/guide.md", "environment.ts"]) expect([p, asks(p)]).toEqual([p, false])
    // van en las reglas de cada sesión de chimp
    expect(OPENCODE_ASK_RULES).toEqual(expect.arrayContaining(rules))
  })

  test("opencodePolicy: deny rules (shell, edit, read), allow rules and modes, a read-only command that shows a sensitive file asks", async () => {
    const project = realpathSync(tempDir())
    writeFileSync(join(project, ".env"), "TOKEN=x\n")
    const perm = (action: string, resources: string[], command?: string): OpencodePermission => ({
      requestID: "per_1",
      sessionID: "ses_1",
      action,
      resources,
      summary: action,
      preview: command !== undefined ? { kind: "command", command, cwd: project } : { kind: "path", path: resources.join(", ") },
    })
    const policy = (cfg: { allow?: string[]; deny?: string[]; mode?: "ask" | "edits" | "auto" }) => {
      const p = new PermissionPolicy({ allow: cfg.allow ?? [], deny: cfg.deny ?? [], ...(cfg.mode ? { mode: cfg.mode } : {}) }, project, { protectedDirs: [join(tempDir(), "cfg")] })
      return (t: Parameters<PermissionPolicy["decide"]>[0], a: Parameters<PermissionPolicy["decide"]>[1]) => p.decide(t, a)
    }
    // shell: el comando completo y cada subcomando; un deny de cualquiera niega (con el motivo)
    const push = await opencodePolicy(perm("shell", ["npm test", "git push origin main"], "npm test && git push origin main"), project, policy({ deny: ["bash:git push"] }))
    expect(push).toEqual({ kind: "deny", reason: 'denied by rule "bash:git push" in config.json' })
    expect((await opencodePolicy(perm("shell", ["npm test"], "npm test"), project, policy({ deny: ["bash:git push"] }))).kind).toBe("ask")
    expect(await opencodePolicy(perm("shell", ["npm test"], "npm test"), project, policy({ allow: ["bash:npm test"] }))).toMatchObject({ kind: "allow" })
    // solo lectura: permitido como a bash, salvo que muestre un archivo sensible (su salida iría a Zen)
    expect((await opencodePolicy(perm("shell", ["ls"], "ls"), project, policy({}))).kind).toBe("allow")
    expect((await opencodePolicy(perm("shell", ["cat .env"], "cat .env"), project, policy({}))).kind).toBe("ask")
    // edit: edit_file y write_file del archivo dentro del proyecto
    expect(await opencodePolicy(perm("edit", ["src/a.ts"]), project, policy({ deny: ["write_file"] }))).toMatchObject({ kind: "deny" })
    expect(await opencodePolicy(perm("edit", ["src/a.ts"]), project, policy({ deny: ["edit_file"] }))).toMatchObject({ kind: "deny" })
    expect((await opencodePolicy(perm("edit", ["src/a.ts"]), project, policy({}))).kind).toBe("ask")
    expect((await opencodePolicy(perm("edit", ["src/a.ts"]), project, policy({ mode: "edits" }))).kind).toBe("allow")
    // un archivo protegido (.git) pregunta aunque el modo permita escribir
    expect((await opencodePolicy(perm("edit", [".git/config"]), project, policy({ mode: "edits" }))).kind).toBe("ask")
    // read (un archivo sensible): un deny de read_file niega; si no, siempre pregunta (también en auto)
    expect(await opencodePolicy(perm("read", [".env"]), project, policy({ deny: ["read_file"] }))).toMatchObject({ kind: "deny" })
    expect((await opencodePolicy(perm("read", [".env"]), project, policy({ mode: "auto" }))).kind).toBe("ask")
    // webfetch: un deny web_fetch:<host> niega (solo ese host); si no, pregunta (también con un allow y en auto)
    const wf = (url: string) => perm("webfetch", [url])
    expect(await opencodePolicy(wf("https://evil.example/x"), project, policy({ deny: ["web_fetch:evil.example"] }))).toEqual({ kind: "deny", reason: 'denied by rule "web_fetch:evil.example" in config.json' })
    expect((await opencodePolicy(wf("https://docs.example/x"), project, policy({ deny: ["web_fetch:evil.example"] }))).kind).toBe("ask")
    expect((await opencodePolicy(wf("https://docs.example/x"), project, policy({ allow: ["web_fetch"], mode: "auto" }))).kind).toBe("ask")
    expect((await opencodePolicy(wf("https://x.example/"), project, policy({ deny: ["web_fetch"] }))).kind).toBe("deny")
    // lo demás pregunta
    expect((await opencodePolicy(perm("external_directory", ["/var/tmp/*"]), project, policy({ mode: "auto" }))).kind).toBe("ask")
  })

  test("a server that does not start is the task's error (no throw)", async () => {
    const r = await runOpencodeTask(host(), req, { toolId: "t", signal: new AbortController().signal })
    expect(r.reason).toBe("error")
    expect(r.text).toContain("opencode could not start: not in this test")
  })

  test("checkOpencode: off, missing, the fixed version, another version, no version", () => {
    const dir = tempDir()
    const bin = join(dir, "opencode")
    writeFileSync(bin, "")
    const s = { enabled: "auto" as const, bin: "~/opencode", version: "2.5.1", model: "opencode/deepseek-v4.1-flash-free", jail: true }
    expect(checkOpencode({ ...s, enabled: false }, dir)).toMatchObject({ ok: false, why: "off (opencode.enabled is false)" })
    expect(checkOpencode({ ...s, bin: "~/nope" }, dir)).toMatchObject({ ok: false, path: join(dir, "nope") })
    expect((checkOpencode({ ...s, bin: "~/nope" }, dir) as { why: string }).why).toContain("--version 2.5.1")
    expect(checkOpencode(s, dir, { run: () => "opencode v2.5.1\n" })).toEqual({ ok: true, version: "2.5.1", path: bin })
    expect((checkOpencode(s, dir, { run: () => "opencode v1.18.27\n" }) as { why: string }).why).toContain("opencode 1.18.27 is installed, but chimp needs 2.5.1")
    expect(checkOpencode(s, dir, { run: () => null })).toMatchObject({ ok: false })
    expect(parseOpencodeVersion("opencode v2.5.1")).toBe("2.5.1")
    expect(parseOpencodeVersion("2.5.1")).toBe("2.5.1")
    expect(parseOpencodeVersion("nothing")).toBeNull()
  })

  test("the --doctor line", () => {
    const s = { enabled: "auto" as const, bin: "~/.opencode/bin/opencode", version: "2.5.1", model: "opencode/deepseek-v4.1-flash-free", jail: true }
    expect(opencodeDoctorLine(s, { ok: true, version: "2.5.1", path: "/h/.opencode/bin/opencode" })).toBe("  opencode  2.5.1 ✓ (~/.opencode/bin/opencode)")
    expect(opencodeDoctorLine({ ...s, enabled: false }, { ok: false, why: "off", path: "" })).toBe("  opencode  off (opencode.enabled)")
    expect(opencodeDoctorLine(s, { ok: false, why: "not installed at x", path: "" })).toBe("  opencode  not available: not installed at x")
  })

  test("the worker: lazy, reused, restarted after its process died, stopped once", async () => {
    const fl = fakeLauncher()
    const w = new OpencodeWorker({
      settings: { enabled: "auto", bin: "/fake/opencode", version: "2.5.1", model: "opencode/deepseek-v4.1-flash-free", jail: false },
      bin: "/fake/opencode",
      project: tempDir(),
      env: { PATH: "/usr/bin:/bin" },
      prepare: () => ({ launch: fl.launch, xdgDir: tempDir() }),
      loopback: { secretValues: () => [] },
    })
    expect(fl.launches.length).toBe(0)
    const [a, b] = await Promise.all([w.ensure("opencode/deepseek-v4.1-flash-free"), w.ensure("opencode/deepseek-v4.1-flash-free")])
    expect(a).toBe(b)
    expect(w.starts).toBe(1)
    // el proceso murió: el siguiente ensure arranca otro
    fl.launches[0]!.fake.stop()
    await a.stop()
    await Bun.sleep(10)
    const c = await w.ensure("opencode/hy4-flash-free")
    expect(c).not.toBe(a)
    expect(w.starts).toBe(2)
    await w.stop()
    expect(fl.launches[1]!.stopped).toBe(true)
    await expect(w.ensure("opencode/hy4-flash-free")).rejects.toThrow("exiting")
  })

  test("jailedLauncher: bwrap with the network on (even with sandbox.network false), the filter on fd 3, the password, XDG and the lockdown after the env filter; the filter fd is closed in chimp", async () => {
    if (process.platform !== "linux") return
    const project = realpathSync(tempDir())
    const home = realpathSync(tempDir())
    const tmpBase = realpathSync(tempDir("chimp-sbx-base-"))
    const out = join(realpathSync(tempDir()), "seen.txt")
    // un bwrap falso: anota sus argumentos, lo que ve del entorno (nunca la contraseña: solo su largo) y si recibió el fd 3
    const fakeBwrap = join(realpathSync(tempDir()), "bwrap")
    const script = [
      "#!/bin/sh",
      "{",
      `  for a in "$@"; do printf 'arg:%s\\n' "$a"; done`,
      `  printf 'pwlen:%s\\n' "\${#OPENCODE_PASSWORD}"`,
      `  printf 'xdg:%s\\n' "$XDG_DATA_HOME"`,
      `  printf 'gh:%s\\n' "\${GITHUB_TOKEN:-none}"`,
      `  printf 'lock:%s\\n' "\${OPENCODE_DISABLE_PROJECT_CONFIG:-none}"`,
      "  if [ -e /proc/self/fd/3 ]; then echo fd3:open; else echo fd3:closed; fi",
      `} > '${out}'`,
      "",
    ].join("\n")
    writeFileSync(fakeBwrap, script, { mode: 0o755 })
    const j: JailInfo = {
      bin: fakeBwrap,
      project,
      home,
      settings: { mode: "auto", network: false, writable: [], hidden: [] },
      tmpDir: join(tmpBase, "chimp-sbx-oc"),
      configDir: join(home, ".config", "chimp"),
      runtimeDir: "/run/user/0",
      cacheHome: join(home, ".cache"),
      uid: process.getuid?.() ?? 0,
      readonly: [],
    }
    const inner = ["/fake/opencode", "serve", "--stdio", "--port", "0"]
    const p = jailedLauncher(j, project)(inner, {
      cwd: project,
      env: { PATH: "/usr/bin:/bin", HOME: home, GITHUB_TOKEN: "ghp_" + "x".repeat(36), OPENCODE_PASSWORD: "from-env" },
      after: { OPENCODE_PASSWORD: "a".repeat(48), XDG_DATA_HOME: "/tmp/opencode-xdg/data", ...OPENCODE_LOCKDOWN_ENV },
    })
    // el fd del filtro ya está cerrado en chimp (el hijo tiene su copia)
    const filter = sandboxSeccompFile(j.tmpDir)
    const stillOpen = readdirSync("/proc/self/fd").filter((fd) => {
      try {
        return readlinkSync(`/proc/self/fd/${fd}`) === filter
      } catch {
        return false
      }
    })
    expect(stillOpen).toEqual([])
    p.stdin.end()
    expect(await p.exited).toBe(0)
    const seen = readFileSync(out, "utf8").split("\n")
    const args = seen.filter((l) => l.startsWith("arg:")).map((l) => l.slice(4))
    // la red encendida aunque sandbox.network sea false; el filtro en el fd 3; muere con chimp
    expect(args).not.toContain("--unshare-net")
    expect(args[args.indexOf("--seccomp") + 1]).toBe("3")
    expect(args).toContain("--die-with-parent")
    expect(args.slice(args.indexOf("--") + 1)).toEqual(inner)
    // la contraseña del entorno base la quitó el filtro; la de `after` (48) llegó; las credenciales no
    expect(seen).toContain("pwlen:48")
    expect(seen).toContain("xdg:/tmp/opencode-xdg/data")
    expect(seen).toContain("gh:none")
    expect(seen).toContain("lock:1")
    expect(seen).toContain("fd3:open")
  })

  test("taskTool: type opencode only when offered", () => {
    expect((taskTool().spec.parameters.properties.type as { enum: string[] }).enum).toEqual(["explore", "general"])
    expect((taskTool({ opencode: true }).spec.parameters.properties.type as { enum: string[] }).enum).toEqual(["explore", "general", "opencode"])
    expect(taskTool({ opencode: true }).spec.description).toContain("type opencode")
    expect(taskTool().spec.description).not.toContain("opencode")
  })

  test("config: the opencode section (defaults, user values, version and model checks: never chimp/*)", () => {
    const dir = tempDir()
    const load = (o: unknown) => {
      const p = join(dir, "config.json")
      writeFileSync(p, JSON.stringify(o))
      return loadConfig(p, { HOME: dir })
    }
    expect(load({}).opencode).toEqual({ enabled: "auto", bin: "~/.opencode/bin/opencode", version: "2.5.1", model: "opencode/deepseek-v4.1-flash-free", jail: true })
    expect(load({ opencode: { enabled: false, model: "opencode/hy4-flash-free" } }).opencode).toMatchObject({ enabled: false, model: "opencode/hy4-flash-free" })
    expect(() => load({ opencode: { model: "chimp/auto" } })).toThrow("opencode.model")
    expect(() => load({ opencode: { version: "latest" } })).toThrow("opencode.version")
    expect(() => load({ opencode: { bin: "relative/opencode" } })).toThrow("opencode.bin")
    expect(() => load({ opencode: { enabled: "yes" } })).toThrow("opencode.enabled")
    expect(() => load({ opencode: { x: 1 } })).toThrow('unknown key "opencode.x"')
  })
})
