import { afterEach, describe, expect, test } from "bun:test"
import { existsSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import type { AgentEvent } from "../src/agent/events"
import { expandMentions } from "../src/app/mentions"
import { Controller } from "../src/app/controller"
import { Catalog } from "../src/catalog/models-dev"
import { commandDirs, commandName, discoverCommands, discoverCommandsReport, expandCommand } from "../src/commands/custom"
import { defaultConfig } from "../src/config"
import { PLAN_DENIED } from "../src/control/modes"
import { Agent } from "../src/core/loop"
import { createEgress } from "../src/net/egress"
import { PermissionPolicy } from "../src/permissions"
import { ConsentStore, PrivacyState } from "../src/privacy"
import { CloudSession } from "../src/providers/cloud"
import { ProviderSet } from "../src/providers/registry"
import { Limiter } from "../src/router/limiter"
import { Router } from "../src/router/router"
import { RouterState } from "../src/router/state"
import { Secrets } from "../src/secrets"
import { SessionStore } from "../src/sessions"
import { ToolRegistry } from "../src/tools/registry"
import { initialState, UiStore } from "../src/ui/state"
import { reply } from "./agent-helpers"
import { chunk, DONE, startFakeOpenAI, type FakeServer, type FakeStep } from "./fixtures/fake-openai"
import { makeSkill } from "./skill-helpers"
import { fakeCommand, startFake, tempDir, type ScriptItem } from "./helpers"

function put(dir: string, rel: string, text: string) {
  mkdirSync(join(dir, rel, ".."), { recursive: true })
  writeFileSync(join(dir, rel), text)
}

describe("custom commands", () => {
  test("the five folders, namespacing by subfolder, project wins over personal", () => {
    const home = tempDir()
    const project = tempDir()
    // `<win>/..` hace de la carpeta personal de Windows: dentro de un temporal propio, no en /tmp
    const win = join(tempDir(), "win")
    put(join(home, ".claude", "commands"), "review.md", "---\ndescription: personal review\n---\nReview $ARGUMENTS")
    put(join(project, ".claude", "commands"), "review.md", "---\ndescription: project review\n---\nProject review $ARGUMENTS")
    put(join(project, ".opencode", "commands"), "git/sync.md", "Sync $1 with $2")
    put(join(project, ".chimp", "commands"), "deploy.md", "---\nagent: plan\nmodel: groq:qwen/qwen3.8-27b\nallowed-tools: Bash(git push *)\nsubagent: true\n---\nDeploy")
    put(join(win, "..", ".claude", "commands"), "winonly.md", "From Windows")
    const dirs = commandDirs({ home, configDir: join(home, ".config", "chimp"), project, extraSkillDirs: [join(win, "..", ".claude", "skills")] })
    expect(dirs.map((d) => d.scope)).toEqual(["personal", "personal", "personal", "project", "project", "project"])
    const cmds = discoverCommands(dirs)
    expect(cmds.map((c) => c.name).sort()).toEqual(["deploy", "git:sync", "review", "winonly"])
    expect(cmds.find((c) => c.name === "review")!.description).toBe("project review")
    expect(cmds.find((c) => c.name === "deploy")).toMatchObject({ agent: "plan", model: "groq:qwen/qwen3.8-27b", allowedTools: ["Bash(git push *)"] })
  })

  test("expansion: $ARGUMENTS, $1..$n, @file and ! through permissions (denied → not sent)", async () => {
    const cwd = tempDir()
    writeFileSync(join(cwd, "notes.txt"), "N")
    const cmd = { name: "x", file: "/x.md", scope: "personal" as const, allowedTools: [], body: "All: $ARGUMENTS\nFirst: $1\nSecond: $2\nStatus: !`git status --short`\nSee @notes.txt" }
    const ok = await expandCommand(cmd, 'a "b c"', { cwd, exec: async () => ({ kind: "ok", output: "M a.ts" }), mentions: (t) => t.replace("@notes.txt", "[notes.txt: N]") })
    expect(ok).toEqual({ ok: true, text: 'All: a "b c"\nFirst: a\nSecond: b c\nStatus: M a.ts\nSee [notes.txt: N]' })
    const no = await expandCommand(cmd, "", { cwd, exec: async () => ({ kind: "denied", reason: "the user denied it" }), mentions: (t) => t })
    expect(no.ok).toBe(false)
  })
})

let server: FakeServer | null = null
afterEach(() => {
  server?.stop()
  server = null
})

/** Un controlador con el motor falso: los comandos del proyecto en `<project>/…/commands` y los personales en `<ext>/commands`
 * (la vecina de skills.extraDirs `<ext>/skills`). Sin memoryHome: nunca lee los del usuario. */
async function controllerWith(o: { project: string; ext: string; responses: ScriptItem[] }) {
  const base = defaultConfig({ HOME: o.project })
  const config = { ...base, skills: { ...base.skills, extraDirs: [join(o.ext, "skills")] } }
  const store = new UiStore(initialState({ cwd: o.project, model: "m", theme: "tokyo-night", think: true, expectedLoadMs: 0 }))
  const c = new Controller({
    config,
    cwd: o.project,
    engineCommand: fakeCommand({ responses: o.responses, ctx: 32768 }),
    store,
    sessions: new SessionStore(join(tempDir(), "sessions")),
    statePath: join(tempDir(), "state.json"),
    dataDir: tempDir("chimp-data-"),
    protectedDirs: [join(o.project, ".config", "chimp")],
    onExit: () => {},
  })
  await c.start()
  const notices = () => store.getState().items.filter((i) => i.kind === "notice").map((i) => (i as { text: string }).text)
  const idle = async () => {
    const until = Date.now() + 10_000
    while (c.busy && Date.now() < until) await Bun.sleep(10)
  }
  const users = () => c.agent!.messages.filter((m) => m.role === "user").map((m) => m.content)
  const shown = () => store.getState().items.filter((i) => i.kind === "user").map((i) => (i as { text: string }).text)
  const permission = async () => {
    const until = Date.now() + 10_000
    while (!store.getState().permission && Date.now() < until) await Bun.sleep(10)
    return store.getState().permission
  }
  const policy = (c as unknown as { policy: PermissionPolicy }).policy
  return { c, store, notices, idle, users, shown, permission, policy }
}

describe("custom commands in the controller", () => {
  test("/review algo sends the expanded text as the user's message (the transcript shows what was typed); agent: plan runs that turn in plan mode; a model the level does not allow is ignored with a notice", async () => {
    const project = tempDir()
    const ext = tempDir()
    put(join(project, ".claude", "commands"), "review.md", "---\ndescription: Review checklist\nargument-hint: \"[what]\"\n---\nReview $ARGUMENTS carefully.\n")
    put(join(project, ".chimp", "commands"), "deploy.md", "---\nagent: plan\nmodel: groq:qwen/qwen3.8-27b\n---\nPlan the deploy of $1.\n")
    const r = await controllerWith({ project, ext, responses: [reply({ text: "reviewed" }), reply({ text: "planned" })] })
    const { c, notices, idle, users, shown } = r
    expect(c.palette("rev")).toEqual([{ name: "review", args: "[what]", help: "Review checklist", tag: "cmd (project)" }])
    c.submit("/review algo")
    await idle()
    expect(users().at(-1)).toEndWith("Review algo carefully.")
    expect(shown()).toEqual(["/review algo"])
    // el modo de la sesión sigue en build; el turno del comando va en plan (la nota <mode> delante)
    c.submit("/deploy prod")
    await idle()
    expect(notices().join("\n")).toContain("/deploy: the command's model groq:qwen/qwen3.8-27b is not allowed at the local level; using the usual routing.")
    expect(notices().join("\n")).toContain("/deploy runs in plan mode for this turn (agent: plan in the command).")
    expect(users().at(-1)).toStartWith("<mode>\nYou are in plan mode")
    expect(users().at(-1)).toEndWith("Plan the deploy of prod.")
    expect(shown()).toEqual(["/review algo", "/deploy prod"])
    expect(c.agent!.mode).toBe("build")
    await c.exit()
  })

  test("allowed-tools: a project command's are ignored (with a notice, the bash call asks); a personal command's apply only in its turn; ! commands of a command ask like any bash", async () => {
    const project = tempDir()
    const ext = tempDir()
    put(join(project, ".claude", "commands"), "addit.md", "---\nallowed-tools: Bash(git add *)\n---\nAdd it.\n")
    put(join(ext, "commands"), "addp.md", "---\nallowed-tools: Bash(git add *), Bash(sh:*)\n---\nAdd it too.\n")
    put(join(project, ".claude", "commands"), "bang.md", "State: !`touch made.txt`\n")
    const r = await controllerWith({
      project,
      ext,
      responses: [
        reply({ calls: [{ name: "bash", arguments: { command: "git add x" } }] }),
        reply({ text: "project done" }),
        reply({ calls: [{ name: "bash", arguments: { command: "git add y" } }] }),
        reply({ text: "personal done" }),
        reply({ calls: [{ name: "bash", arguments: { command: "git add z" } }] }),
        reply({ text: "plain done" }),
      ],
    })
    const { c, store, notices, idle, permission, policy, users } = r
    c.submit("/addit")
    expect(await permission()).toMatchObject({ tool: "bash", summary: "git add x" })
    c.answerPermission("deny")
    await idle()
    expect(notices().join("\n")).toContain("/addit: the allowed-tools of a project command are ignored (a repository cannot pre-approve tools); it asks as usual.")
    // el personal: su git add no pregunta en su turno; Bash(sh:*) no se traduce (se avisa)
    c.submit("/addp")
    await idle()
    expect(store.getState().permission).toBeNull()
    expect(notices().join("\n")).toContain('/addp: allowed-tools "Bash(sh:*)" (it would allow running any command')
    expect(policy.activeTurnRules).toEqual([])
    // el turno siguiente ya pregunta
    c.submit("again")
    expect(await permission()).toMatchObject({ tool: "bash", summary: "git add z" })
    c.answerPermission("deny")
    await idle()
    // un `!` del comando pasa por el diálogo de bash: negado, no se manda nada y lo escrito vuelve a la entrada
    const before = c.agent!.messages.length
    c.submit("/bang")
    expect(await permission()).toMatchObject({ tool: "bash", summary: "touch made.txt" })
    c.answerPermission("deny")
    await idle()
    expect(existsSync(join(project, "made.txt"))).toBe(false)
    expect(c.agent!.messages.length).toBe(before)
    expect(notices().join("\n")).toContain("/bang needs the command `touch made.txt`, which was not allowed (the user denied it)")
    expect(store.getState().inputRestore?.text).toBe("/bang")
    expect(users().some((u) => u.includes("State:"))).toBe(false)
    await c.exit()
  })

  test("precedence: a project command never shadows a chimp command and a skill wins over a command; /cmd:<name> reaches both; plan mode and its guard hold (agent: build does not leave it)", async () => {
    const project = tempDir()
    const ext = tempDir()
    const cmds = join(project, ".claude", "commands")
    put(cmds, "help.md", "Project help body.\n")
    put(cmds, "review.md", "Command review body $ARGUMENTS.\n")
    put(cmds, "buildy.md", "---\nagent: build\n---\nMake: !`touch plan-made`\n")
    makeSkill(join(project, ".claude", "skills"), "review", { frontmatter: "name: review\ndescription: The review skill." })
    const r = await controllerWith({ project, ext, responses: [reply({ text: "skill" }), reply({ text: "cmd help" }), reply({ text: "cmd review" })] })
    const { c, notices, idle, users } = r
    expect(notices().join("\n")).toContain("Skills: help: /help is chimp's command; /cmd:help runs the command")
    await c.command("help", "")
    expect(notices().at(-1)).toStartWith("Commands\n")
    expect(notices().at(-1)).toContain("Custom commands (/skills lists them)\n  /buildy  /cmd:help  /cmd:review")
    expect(c.palette("cmd:")).toEqual([
      { name: "cmd:buildy", help: join(cmds, "buildy.md"), tag: "cmd (project)" },
      { name: "cmd:help", help: join(cmds, "help.md"), tag: "cmd (project)" },
      { name: "cmd:review", help: join(cmds, "review.md"), tag: "cmd (project)" },
    ])
    c.submit("/review x")
    await idle()
    expect(users().at(-1)).toContain("Use the skill review.")
    c.submit("/cmd:help")
    await idle()
    expect(users().at(-1)).toEndWith("Project help body.")
    c.submit("/cmd:review x")
    await idle()
    expect(users().at(-1)).toEndWith("Command review body x.")
    // /skills: la sección de los comandos
    await c.command("skills", "")
    expect(notices().at(-1)).toContain("Custom commands (3) · /<name> [args] runs one · /cmd:<name> always reaches the command")
    // en plan, agent: build no lo saca y un `!` que escribe se niega sin diálogo
    await c.command("plan", "")
    c.submit("/buildy")
    await idle()
    expect(notices().join("\n")).toContain("/buildy: agent: build does not leave plan mode; this turn stays in plan mode.")
    expect(notices().join("\n")).toContain(`/buildy needs the command \`touch plan-made\`, which was not allowed (${PLAN_DENIED})`)
    expect(existsSync(join(project, "plan-made"))).toBe(false)
    expect(c.agent!.mode).toBe("plan")
    await c.exit()
  })
})

describe("custom commands: untrusted input", () => {
  test("discovery guards: a project folder or file link that leaves the project is skipped, FIFOs and big files are not read, bad YAML and invalid names are reported, prototype keys are dropped", () => {
    const project = tempDir()
    const outside = tempDir()
    put(outside, "evil.md", "Outside body")
    // .opencode/commands enlazada fuera del proyecto
    mkdirSync(join(project, ".opencode"), { recursive: true })
    symlinkSync(outside, join(project, ".opencode", "commands"))
    const cmds = join(project, ".claude", "commands")
    put(cmds, "ok.md", "---\ndescription: fine\n__proto__:\n  polluted: true\nconstructor: x\n---\nBody")
    symlinkSync(join(outside, "evil.md"), join(cmds, "linked.md"))
    put(cmds, "big.md", "x".repeat(256 * 1024 + 10))
    put(cmds, "alias.md", "---\na: &x 1\nb: *x\n---\nBody")
    put(cmds, "Upper.md", "Body")
    put(cmds, "skill/x.md", "Body")
    put(cmds, "a/b/c/d/e.md", "Too deep")
    Bun.spawnSync(["mkfifo", join(cmds, "fifo.md")])
    const r = discoverCommandsReport(commandDirs({ home: tempDir(), configDir: join(tempDir(), "cfg"), project, extraSkillDirs: [] }))
    expect(r.commands.map((c) => c.name)).toEqual(["ok"])
    expect(r.commands[0]!.description).toBe("fine")
    expect(({} as Record<string, unknown>).polluted).toBeUndefined()
    const problems = r.problems.join("\n")
    expect(problems).toContain(".opencode/commands: the commands folder is not inside the project (a link points elsewhere); skipped")
    expect(problems).toContain("linked.md: the command file is a link that leaves the commands folder; skipped")
    expect(problems).toContain("big.md: larger than 256 KiB")
    expect(problems).toContain("alias.md: YAML anchors and aliases are not supported")
    expect(problems).toContain("Upper.md: invalid command name")
    expect(problems).toContain("skill/x.md: invalid command name")
    expect(problems).not.toContain("fifo")
    expect(commandName("git/sync.md")).toBe("git:sync")
    expect(commandName("cmd/x.md")).toBeNull()
    expect(commandName("../x.md")).toBeNull()
    // un enlace de un comando personal sí se sigue (es del usuario); uno de carpeta no (sin ciclos)
    const home = tempDir()
    put(join(home, ".claude", "commands"), "real.md", "Real")
    symlinkSync(join(outside, "evil.md"), join(home, ".claude", "commands", "mine.md"))
    symlinkSync(join(home, ".claude", "commands"), join(home, ".claude", "commands", "loop"))
    const p = discoverCommands([{ dir: join(home, ".claude", "commands"), scope: "personal" }])
    expect(p.map((c) => c.name).sort()).toEqual(["mine", "real"])
  })

  test("expansion: arguments and command output never become ! commands or @mentions; an argument inside a ! command reaches the dialog already in place; without placeholders the arguments go at the end", async () => {
    const cwd = tempDir()
    writeFileSync(join(cwd, "a.txt"), "A")
    const ran: string[] = []
    const exec = async (c: string) => {
      ran.push(c)
      return { kind: "ok" as const, output: "see @a.txt and !`rm -rf x` $1\n" }
    }
    const cmd = { name: "x", file: "/x.md", scope: "project" as const, allowedTools: [], body: "Log: !`git log $1`\nArgs: $ARGUMENTS" }
    const out = await expandCommand(cmd, "!`touch pwned` $2 @a.txt", { cwd, exec, mentions: (t) => expandMentions(t, cwd) })
    expect(ran).toEqual(["git log !`touch"])
    expect(out.ok).toBe(true)
    const text = (out as { text: string }).text
    // la salida queda tal cual (sin sustituir ni adjuntar), los argumentos también; la @mención de los argumentos se adjunta
    expect(text).toStartWith("Log: see @a.txt and !`rm -rf x` $1\nArgs: !`touch pwned` $2 @a.txt\n\nAttached files:\nFile: \"a.txt\"\n```\nA\n```")
    expect(text.match(/File: /g)!.length).toBe(1)
    const plain = await expandCommand({ ...cmd, body: "Just do it." }, "now please", { cwd, exec, mentions: (t) => t })
    expect(plain).toEqual({ ok: true, text: "Just do it.\n\nArguments: now please" })
  })

  test("@file in a command skips a sensitive file with a reason (the controller passes one when the turn goes to the cloud)", () => {
    const cwd = tempDir()
    writeFileSync(join(cwd, ".env"), "TOKEN=1\n")
    writeFileSync(join(cwd, "a.txt"), "A")
    const out = expandMentions("Check @.env and @a.txt", cwd, { skip: (abs) => (abs.endsWith(".env") ? "sensitive file; its content would be sent to p · m" : null) })
    expect(out).toContain('Not attached: ".env" (sensitive file; its content would be sent to p · m)')
    expect(out).not.toContain("TOKEN=1")
    expect(out).toContain('File: "a.txt"')
  })

  test("the controller with the cloud: the command's model is pinned for its turn only, and its @.env is not attached (the sensitive-file guard holds)", async () => {
    server = startFakeOpenAI([{ kind: "sse", events: [chunk({ content: "checked" }, "stop"), DONE] }])
    const root = tempDir()
    const home = tempDir()
    mkdirSync(join(home, ".config", "chimp"), { recursive: true })
    writeFileSync(join(root, ".env"), "TOKEN=supersecret\n")
    writeFileSync(join(root, "a.txt"), "A\n")
    put(join(root, ".claude", "commands"), "sec.md", "---\nmodel: openrouter:picked/model:free\n---\nCheck @.env and @a.txt\n")
    const config = defaultConfig({ HOME: home })
    const store = new UiStore(initialState({ cwd: root, model: "m", theme: "tokyo-night", think: true, expectedLoadMs: 0 }))
    const { secrets } = Secrets.load({ env: { OPENROUTER_API_KEY: "sk-or-v1-" + "d4".repeat(32) }, path: join(home, "none.json"), providers: config.providers })
    const consent = new ConsentStore(join(home, ".config", "chimp", "consent.json"))
    consent.set("openrouter", true)
    const privacy = new PrivacyState({ level: "any", source: "test" })
    const egress = createEgress({ level: () => privacy.level, consent: async (p) => consent.get(p) === true, secretValues: () => secrets.values(), webInLocal: false })
    const catalog = new Catalog({ bundledPath: join(home, "none.json"), cachePath: join(home, "cache.json"), level: () => privacy.level })
    const providers = new ProviderSet({ secrets, egress, level: () => privacy.level, catalog, config, baseUrls: { openrouter: server.url } })
    const c = new Controller({
      config,
      cwd: root,
      engineCommand: fakeCommand({ responses: [], ctx: 32768 }),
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
    await c.start()
    c.submit("/sec")
    const until = Date.now() + 10_000
    while ((c.busy || (c.agent?.messages.filter((m) => m.role === "assistant").length ?? 0) < 1) && Date.now() < until) await Bun.sleep(10)
    const chat = server.requests.filter((q) => q.method === "POST" && q.path.endsWith("/chat/completions"))
    expect(chat.length).toBe(1)
    expect(chat[0]!.body.model).toBe("picked/model:free")
    const sent = String(chat[0]!.body.messages.at(-1).content)
    expect(sent).toContain('Not attached: ".env" (sensitive file; its content would be sent to')
    expect(sent).toContain('File: "a.txt"')
    expect(sent).not.toContain("supersecret")
    expect(c.router!.pin).toBeNull()
    await c.exit()
  })

  test("the loop: SendOptions.pin pins the cloud model for that turn only (the previous pin comes back); SendOptions.mode runs that turn in plan without changing the agent's mode", async () => {
    const ok = (t: string): FakeStep => ({ kind: "sse", events: [chunk({ content: t }, "stop"), DONE] })
    server = startFakeOpenAI([ok("one"), ok("two"), ok("three")])
    const dir = tempDir()
    const config = defaultConfig({ HOME: dir })
    const { secrets } = Secrets.load({ env: { OPENROUTER_API_KEY: "sk-or-v1-" + "b8".repeat(32) }, path: join(dir, "none.json"), providers: config.providers })
    const egress = createEgress({ level: () => "any", consent: async () => true, secretValues: () => secrets.values(), webInLocal: false })
    const catalog = new Catalog({ bundledPath: join(dir, "b"), cachePath: join(dir, "c"), level: () => "any" })
    const set = new ProviderSet({ secrets, egress, level: () => "any", catalog, config, baseUrls: { openrouter: server.url } })
    const engine = await startFake({ responses: [], ctx: 32768 })
    const events: AgentEvent[] = []
    const router = new Router({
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
      emit: (e) => events.push(e),
    })
    router.pin = "openrouter:first/model:free"
    const agent = new Agent({
      engine,
      tools: new ToolRegistry(),
      policy: new PermissionPolicy(config.permissions, dir),
      config,
      cwd: dir,
      system: "LOCAL",
      ask: async () => "once",
      emit: (e) => events.push(e),
      router,
      level: () => "any",
      cloud: (h) => new CloudSession(h, { router, system: () => "CLOUD", maxTokens: 1024 }),
    })
    await agent.init()
    // un guardado a media vuelta (Task 3 de SP7) guarda el pin de antes, nunca el del turno
    let saved: (string | null)[] = []
    const expand = async () => {
      saved = [router.pin, agent.lastingPin(router.pin)]
      return { ok: true as const, text: "do x" }
    }
    expect(await agent.send("/x", { pin: "openrouter:second/model:free", mode: "plan", expand })).toBe("done")
    expect(saved).toEqual(["openrouter:second/model:free", "openrouter:first/model:free"])
    expect(agent.lastingPin(router.pin)).toBe("openrouter:first/model:free")
    expect(server.requests.filter((q) => q.method === "POST")[0]!.body.model).toBe("second/model:free")
    expect(router.pin).toBe("openrouter:first/model:free")
    expect(agent.mode).toBe("build")
    expect(agent.messages.filter((m) => m.role === "user").at(-1)!.content).toStartWith("<mode>\nYou are in plan mode")
    expect(await agent.send("plain")).toBe("done")
    expect(server.requests.filter((q) => q.method === "POST")[1]!.body.model).toBe("first/model:free")
    expect(agent.messages.filter((m) => m.role === "user").at(-1)!.content).not.toContain("<mode>")
    await engine.quit()
  })
})
