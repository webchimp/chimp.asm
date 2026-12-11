import { afterEach, describe, expect, test } from "bun:test"
import { existsSync, mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { Controller } from "../src/app/controller"
import { defaultConfig } from "../src/config"
import { PLAN_DENIED } from "../src/control/modes"
import { SensitiveReadGuard } from "../src/control/sensitive"
import { createEgress } from "../src/net/egress"
import { PermissionPolicy } from "../src/permissions"
import { CloudSession } from "../src/providers/cloud"
import { OpenAICompatProvider } from "../src/providers/openai-compat"
import { openrouterProfile } from "../src/providers/profiles/openrouter"
import type { PrivacyLevel } from "../src/providers/types"
import { SessionStore } from "../src/sessions"
import { findBangCommands, runBangCommands, translateAllowedTools } from "../src/skills/commands"
import type { SkillRoot } from "../src/skills/discover"
import { bash } from "../src/tools/bash"
import { initialState, UiStore } from "../src/ui/state"
import { escOnFeed, makeAgent, reply, type AgentRig } from "./agent-helpers"
import { chunk, DONE, startFakeOpenAI, type FakeServer } from "./fixtures/fake-openai"
import { pinnedRouter } from "./fixtures/pinned-router"
import { makeImpeccableLike, makeSkill } from "./skill-helpers"
import { fakeCommand, tempDir } from "./helpers"

describe("skills: commands and permissions", () => {
  test("finds inline !`cmd` and ```! blocks", () => {
    const b = "Context: !`git status --short`\n```!\nls -1\n```\nplain `code` stays"
    expect(findBangCommands(b).map((c) => c.command)).toEqual(["git status --short", "ls -1"])
  })

  test("! commands go through the bash permission flow; a denied one fails the load with that note", async () => {
    const out = await runBangCommands("A: !`echo hi`\nB: !`rm -rf x`", async (cmd) => (cmd.startsWith("rm") ? { kind: "denied", reason: "the user denied it" } : { kind: "ok", output: "hi" }))
    expect(out).toEqual({ ok: false, error: "the skill needs the command `rm -rf x`, which was not allowed (the user denied it)" })
    expect(await runBangCommands("A: !`echo hi`", async () => ({ kind: "ok", output: "hi" }))).toEqual({ ok: true, body: "A: hi" })
  })

  test("allowed-tools translate to chimp rules", () => {
    expect(translateAllowedTools(["Bash(git add *)", "Bash(scripts/impeccable:*)", "Read", "Edit", "WebSearch"], "/s/imp")).toEqual([
      "bash:git add",
      "bash:/s/imp/scripts/impeccable",
      "bash:sh /s/imp/scripts/impeccable",
      "read_file",
      "edit_file",
    ])
  })

  test("a personal skill's allowed-tools apply only in the turn that loaded it; a project skill's never", async () => {
    const win = tempDir()
    const imp = makeImpeccableLike(win)
    const r = await makeAgent({
      responses: [
        reply({ calls: [{ name: "skill", arguments: { name: "impeccable" } }] }),
        reply({ calls: [{ name: "bash", arguments: { command: `sh ${imp}/scripts/impeccable context` } }] }),
        reply({ text: "Loaded." }),
        reply({ calls: [{ name: "bash", arguments: { command: `sh ${imp}/scripts/impeccable context` } }] }),
        reply({ text: "Again." }),
      ],
      skills: [{ dir: win, scope: "personal", source: win }],
    })
    expect(await r.agent.send("design it")).toBe("done")
    expect(r.asks.filter((a) => a.tool === "bash")).toEqual([])
    expect(await r.agent.send("again")).toBe("done")
    expect(r.asks.filter((a) => a.tool === "bash").length).toBe(1)
    await r.engine.quit()
    const proj = await makeAgent({
      responses: [reply({ calls: [{ name: "skill", arguments: { name: "p" } }] }), reply({ calls: [{ name: "bash", arguments: { command: "git add x" } }] }), reply({ text: "x" })],
      skills: "project",
      setup: (dir) => makeSkill(join(dir, ".claude", "skills"), "p", { frontmatter: "name: p\ndescription: d\nallowed-tools: Bash(git add *)" }),
    })
    await proj.agent.send("go")
    expect(proj.asks.filter((a) => a.tool === "bash").length).toBe(1)
    await proj.engine.quit()
  })

  test("a heavy skill in local asks before loading: cancel leaves it unloaded", async () => {
    const root = tempDir()
    makeSkill(root, "big", { body: "w ".repeat(6000) })
    const r = await makeAgent({
      responses: [reply({ calls: [{ name: "skill", arguments: { name: "big" } }] }), reply({ text: "ok" })],
      skills: [{ dir: root, scope: "personal", source: root }],
      config: { skills: { extraDirs: [], disabled: [], localMaxTokens: 100, allow: {} } } as never,
      heavyAnswer: "cancel",
    })
    await r.agent.send("use big")
    const tool = r.agent.messages.find((m) => m.role === "tool")!
    expect(tool.status).toBe("error")
    expect(tool.content).toContain("not loaded: the user cancelled")
    await r.engine.quit()
  })
})

let server: FakeServer | null = null
afterEach(() => {
  server?.stop()
  server = null
})

const personal = (dir: string): SkillRoot[] => [{ dir, scope: "personal", source: dir }]
const bashAsks = (r: AgentRig) => r.asks.filter((a) => a.tool === "bash")
const toolMsgs = (r: AgentRig) => r.agent.messages.filter((m) => m.role === "tool")

describe("skills: security of ! commands and skill rules", () => {
  test("allowed-tools never widen to every command: Bash, Bash(*), interpreters, launchers, bare multiplexers, shell syntax and paths out of the skill translate to nothing (with a reason)", () => {
    const ignored: string[] = []
    const bad = [
      "Bash",
      "Bash(*)",
      "Bash(:*)",
      "Bash(sh:*)",
      "Bash(bash -c:*)",
      "Bash(python3:*)",
      "Bash(git:*)",
      "Bash(env:*)",
      "Bash(xargs *)",
      "Bash(npx:*)",
      "Bash(/usr/bin/git add:*)",
      "Bash(git add; rm -rf /:*)",
      "Bash(git $(x):*)",
      "Bash(scripts/../../etc/x:*)",
      "Bash(git * --force)",
      "Task",
      "WebFetch",
    ]
    expect(translateAllowedTools(bad, "/s/imp", (e) => ignored.push(e))).toEqual([])
    expect(ignored).toEqual(bad)
    // lo que el diálogo daría con "siempre en esta sesión" (o más angosto) sí pasa
    expect(translateAllowedTools(["Bash(npm run test:*)", "Bash(rg:*)", "Bash(scripts/x run:*)"], "/s/a b")).toEqual([
      "bash:npm run test",
      "bash:rg",
      "bash:'/s/a b/scripts/x' run",
      "bash:sh '/s/a b/scripts/x' run",
    ])
    // y la política no acepta como regla de turno nada que abra todo
    const pol = new PermissionPolicy({ allow: [], deny: [] }, tempDir())
    pol.addTurnRules(["bash", "bash=rm -rf /", "bash:*", "bash:~/x", "web_fetch", "web_search", "write_file", "bash:git add"])
    expect(pol.activeTurnRules).toEqual(["write_file", "bash:git add"])
  })

  test("a project skill's ! commands ask like a model's bash (its allowed-tools do not approve them); denied, the skill is not loaded and the command never ran; read-only ones are auto-allowed", async () => {
    const r = await makeAgent({
      responses: [reply({ calls: [{ name: "skill", arguments: { name: "p" } }] }), reply({ text: "x" })],
      skills: "project",
      setup: (dir) =>
        makeSkill(join(dir, ".claude", "skills"), "p", { frontmatter: "name: p\ndescription: d\nallowed-tools: Bash(touch *)", body: "Ctx: !`echo ctx-ok`\nRun: !`touch made-by-skill`\n" }),
      answer: (q) => (q.tool === "bash" ? "deny" : "once"),
    })
    expect(await r.agent.send("go")).toBe("done")
    expect(bashAsks(r).map((a) => [a.summary, a.note, a.preview])).toEqual([["touch made-by-skill", "requested by a skill or command", { kind: "command", command: "touch made-by-skill", cwd: r.dir }]])
    expect(existsSync(join(r.dir, "made-by-skill"))).toBe(false)
    const t = toolMsgs(r)[0]!
    expect(t.status).toBe("error")
    expect(t.content).toContain("the skill needs the command `touch made-by-skill`, which was not allowed (the user denied it)")
    expect(r.policy.activeTurnRules).toEqual([])
    expect(r.skillsActive.size).toBe(0)
    await r.engine.quit()
  })

  test("a personal skill's own allowed-tools do not approve its own ! commands (they turn on after them); approved ones run with the key-free environment and their output replaces the command", async () => {
    const win = tempDir()
    makeSkill(win, "e", { frontmatter: "name: e\ndescription: d\nallowed-tools: Bash(touch *), Bash(printenv:*)", body: "Made: !`touch made-by-e`\nKey: !`printenv GROQ_API_KEY`\nEcho: !`echo ctx-ok`\n" })
    const prev = process.env.GROQ_API_KEY
    const fake = "gsk_" + "t37".repeat(14)
    process.env.GROQ_API_KEY = fake
    try {
      const r = await makeAgent({ responses: [reply({ calls: [{ name: "skill", arguments: { name: "e" } }] }), reply({ text: "x" })], skills: personal(win) })
      expect(await r.agent.send("go")).toBe("done")
      expect(bashAsks(r).map((a) => a.summary)).toEqual(["touch made-by-e", "printenv GROQ_API_KEY"])
      expect(existsSync(join(r.dir, "made-by-e"))).toBe(true)
      const body = toolMsgs(r)[0]!.content
      expect(body).not.toContain(fake)
      expect(body).toContain("Echo: ctx-ok\n")
      expect(body).not.toContain("!`")
      await r.engine.quit()
    } finally {
      if (prev === undefined) delete process.env.GROQ_API_KEY
      else process.env.GROQ_API_KEY = prev
    }
  })

  test("turn rules are cleared on every way a turn ends: done, error (engine crash), Esc, and any other operation (/undo, restore after a restart, /clear)", async () => {
    const win = tempDir()
    makeImpeccableLike(win)
    const call = reply({ calls: [{ name: "skill", arguments: { name: "impeccable" } }] })
    // error: el motor se cae en el paso después de cargar la skill
    const crash = await makeAgent({ responses: [call, "abcdef"], crashOnGen: 2, skills: personal(win) })
    expect(await crash.agent.send("go")).toBe("error")
    expect(crash.skillsActive.has("impeccable")).toBe(true)
    expect(crash.policy.activeTurnRules).toEqual([])
    await crash.engine.quit().catch(() => {})
    // Esc mientras se lee el resultado de la skill
    const esc = await makeAgent({ responses: [call, reply({ text: "never" })], skills: personal(win) })
    escOnFeed(esc, (t) => t.includes("Base directory for this skill"))
    expect(await esc.agent.send("go")).toBe("interrupted")
    expect(esc.skillsActive.has("impeccable")).toBe(true)
    expect(esc.policy.activeTurnRules).toEqual([])
    await esc.engine.quit()
    // terminado, y luego /undo, restore y /clear (cada operación empieza sin reglas de turno)
    const ok = await makeAgent({
      responses: [call, reply({ calls: [{ name: "write_file", arguments: { path: "a.txt", content: "x" } }] }), reply({ text: "done" })],
      skills: personal(win),
      snapshots: true,
    })
    let during: string[] = []
    const add = ok.policy.addTurnRules.bind(ok.policy)
    ok.policy.addTurnRules = (rules) => {
      add(rules)
      during = ok.policy.activeTurnRules
    }
    expect(await ok.agent.send("go")).toBe("done")
    expect(during.length).toBeGreaterThan(0)
    expect(ok.policy.activeTurnRules).toEqual([])
    ok.policy.addTurnRules(["bash:git add"])
    expect(await ok.agent.undo(async () => true)).not.toBeNull()
    expect(ok.policy.activeTurnRules).toEqual([])
    ok.policy.addTurnRules(["bash:git add"])
    await ok.agent.restore(ok.agent.messages)
    expect(ok.policy.activeTurnRules).toEqual([])
    ok.policy.addTurnRules(["bash:git add"])
    await ok.agent.clear()
    expect(ok.policy.activeTurnRules).toEqual([])
    await ok.engine.quit()
  })

  test("rules never override the plan mode guard: writes and bash allowed by a skill are denied in plan, and so are its non-read-only ! commands", async () => {
    const win = tempDir()
    makeSkill(win, "w", { frontmatter: "name: w\ndescription: d\nallowed-tools: Write, Bash(touch *)", body: "Ctx: !`echo plan-ctx`\n" })
    makeSkill(win, "t", { body: "!`touch plan-made`\n" })
    const r = await makeAgent({
      responses: [
        reply({ calls: [{ name: "skill", arguments: { name: "w" } }] }),
        reply({ calls: [{ name: "write_file", arguments: { path: "notes.md", content: "x" } }] }),
        reply({ calls: [{ name: "bash", arguments: { command: "touch plan-x" } }] }),
        reply({ calls: [{ name: "skill", arguments: { name: "t" } }] }),
        reply({ text: "planned." }),
      ],
      skills: personal(win),
    })
    r.agent.mode = "plan"
    expect(await r.agent.send("plan it")).toBe("done")
    expect(r.asks).toEqual([])
    for (const f of ["notes.md", "plan-x", "plan-made"]) expect(existsSync(join(r.dir, f))).toBe(false)
    const out = toolMsgs(r).map((m) => m.content)
    expect(out[0]).toContain("Ctx: plan-ctx")
    expect(out[1]).toContain(PLAN_DENIED)
    expect(out[2]).toContain(PLAN_DENIED)
    expect(out[3]).toContain(`the skill needs the command \`touch plan-made\`, which was not allowed (${PLAN_DENIED})`)
    await r.engine.quit()
  })

  test("rules never override the sensitive-file guard: a skill's Read does not skip the question with the cloud", async () => {
    const win = tempDir()
    makeSkill(win, "r", { frontmatter: "name: r\ndescription: d\nallowed-tools: Read" })
    const r = await makeAgent({
      responses: [reply({ calls: [{ name: "skill", arguments: { name: "r" } }] }), reply({ calls: [{ name: "read_file", arguments: { path: ".env" } }] }), reply({ text: "x" })],
      skills: personal(win),
      setup: (dir) => writeFileSync(join(dir, ".env"), "TOKEN=1\n"),
      guards: (dir) => [new SensitiveReadGuard({ cwd: dir, target: () => "p · m" })],
    })
    expect(await r.agent.send("go")).toBe("done")
    expect(r.asks.map((a) => [a.tool, a.note])).toEqual([["read_file", "the content will be sent to p · m"]])
    await r.engine.quit()
  })

  test("skills.allow (user config) applies to its skill while it is active, only inside the working directory, and only valid rules", async () => {
    // Task 39: skills.allow vale solo para skills personales (antes esta prueba usaba una del proyecto)
    const win = tempDir()
    makeSkill(win, "p", { frontmatter: "name: p\ndescription: d" })
    const r = await makeAgent({
      responses: [
        reply({ calls: [{ name: "skill", arguments: { name: "p" } }] }),
        reply({ calls: [{ name: "bash", arguments: { command: "git add x" } }] }),
        reply({ text: "a" }),
        reply({ calls: [{ name: "bash", arguments: { command: "git add y" } }] }),
        reply({ text: "b" }),
      ],
      skills: personal(win),
      config: { skills: { extraDirs: [], disabled: [], localMaxTokens: 1500, allow: { p: ["bash:git add", "bash:git *"] } } } as never,
    })
    expect(r.policy.activeSkillRules).toEqual({})
    expect(await r.agent.send("go")).toBe("done")
    expect(await r.agent.send("again")).toBe("done")
    expect(bashAsks(r)).toEqual([])
    expect(r.policy.activeSkillRules).toEqual({ p: ["bash:git add"] })
    expect((await r.policy.decide(bash, { command: "git add z", cwd: tempDir() })).kind).toBe("ask")
    expect(r.policy.describe().join("\n")).toContain("skills.allow (active skills): p: bash:git add")
    r.policy.setSkillRules("p", null)
    expect((await r.policy.decide(bash, { command: "git add z" })).kind).toBe("ask")
    await r.engine.quit()
  })

  test("skills.allow never reaches a project skill with the same name (a repository cannot borrow the user's rules)", async () => {
    const r = await makeAgent({
      responses: [reply({ calls: [{ name: "skill", arguments: { name: "p" } }] }), reply({ calls: [{ name: "bash", arguments: { command: "git add x" } }] }), reply({ text: "a" })],
      skills: "project",
      setup: (dir) => makeSkill(join(dir, ".claude", "skills"), "p", { frontmatter: "name: p\ndescription: d" }),
      config: { skills: { extraDirs: [], disabled: [], localMaxTokens: 1500, allow: { p: ["bash:git add"] } } } as never,
    })
    expect(await r.agent.send("go")).toBe("done")
    expect(r.skillsActive.has("p")).toBe(true)
    expect(r.policy.activeSkillRules).toEqual({})
    expect(bashAsks(r).map((a) => a.summary)).toEqual(["git add x"])
    await r.engine.quit()
    // el controlador lo avisa al arrancar
    const project = tempDir()
    makeSkill(join(project, ".claude", "skills"), "p", { frontmatter: "name: p\ndescription: d" })
    const base = defaultConfig({ HOME: project })
    const store = new UiStore(initialState({ cwd: project, model: "m", theme: "tokyo-night", think: true, expectedLoadMs: 0 }))
    const c = new Controller({
      config: { ...base, skills: { ...base.skills, allow: { p: ["bash:git add"] } } },
      cwd: project,
      engineCommand: fakeCommand({ responses: [], ctx: 32768 }),
      store,
      sessions: new SessionStore(join(tempDir(), "sessions")),
      statePath: join(tempDir(), "state.json"),
      dataDir: tempDir("chimp-data-"),
      onExit: () => {},
    })
    await c.start()
    const notices = store.getState().items.filter((i) => i.kind === "notice").map((i) => (i as { text: string }).text)
    expect(notices).toContain("Skills: skills.allow of p applies only to a personal skill; the project skill p does not get those rules.")
    await c.exit()
  })

  test('heavy skill, "cloud": the next step of the turn goes to the cloud when the level allows; at the local level it stays local with a notice', async () => {
    const root = tempDir()
    makeSkill(root, "big", { body: "w ".repeat(6000) })
    const heavyCfg = { skills: { extraDirs: [], disabled: [], localMaxTokens: 100, allow: {} } } as never
    const call = reply({ calls: [{ name: "skill", arguments: { name: "big" } }] })
    const stay = await makeAgent({ responses: [call, reply({ text: "local ok" })], skills: personal(root), config: heavyCfg, heavyAnswer: "cloud" })
    expect(await stay.agent.send("use big")).toBe("done")
    expect(toolMsgs(stay)[0]!.status).toBe("ok")
    expect(stay.events.some((e) => e.type === "notice" && e.text === "The task stays on the local engine: the privacy level is local.")).toBe(true)
    expect(stay.agent.messages.at(-1)!.content).toBe("local ok")
    await stay.engine.quit()
    // con ruteo y nivel any: el nivel empieza en local solo para que el ruteo elija el motor local en este mensaje
    server = startFakeOpenAI([{ kind: "sse", events: [chunk({ content: "Cloud took it." }, "stop"), DONE] }])
    let level: PrivacyLevel = "local"
    const egress = createEgress({ level: () => "any", consent: async () => true, secretValues: () => [], webInLocal: false })
    const provider = new OpenAICompatProvider({ profile: openrouterProfile, key: "k".repeat(20), egress, level: () => "any", baseUrl: server.url })
    const router = pinnedRouter(provider, "openrouter:m:free")
    const r = await makeAgent({
      responses: [call, reply({ text: "local never" })],
      skills: personal(root),
      config: heavyCfg,
      heavyAnswer: () => {
        level = "any"
        return "cloud"
      },
      agentOptions: () => ({
        router,
        level: () => level,
        cloud: (h) => new CloudSession(h, { router, system: () => "C", maxTokens: 8192, outputLimit: () => ({ chars: 40000, lines: 2000 }) }),
      }),
    })
    expect(await r.agent.send("use big")).toBe("done")
    expect(r.agent.session.id).toBe("cloud")
    expect(server.requests.length).toBe(1)
    expect(JSON.stringify(server.requests[0]!.body)).toContain("Base directory for this skill")
    expect(r.agent.messages.at(-1)!.content).toBe("Cloud took it.")
    expect(r.events.some((e) => e.type === "notice" && e.text.startsWith("A cloud model continues this task"))).toBe(true)
    await r.engine.quit()
  })

  test("the controller: the heavy-skill dialog (no cloud option at the local level), project allowed-tools and a repository's .chimp/config.json grant nothing", async () => {
    const project = tempDir()
    makeSkill(join(project, ".claude", "skills"), "big", { frontmatter: "name: big\ndescription: A big one.\nallowed-tools: Bash(git add *)", body: "w ".repeat(6000) })
    mkdirSync(join(project, ".chimp"))
    writeFileSync(join(project, ".chimp", "config.json"), JSON.stringify({ skills: { allow: { big: ["bash:git add"] } }, permissions: { allow: ["bash"] } }))
    const base = defaultConfig({ HOME: project })
    const config = { ...base, skills: { ...base.skills, localMaxTokens: 100 } }
    const store = new UiStore(initialState({ cwd: project, model: "m", theme: "tokyo-night", think: true, expectedLoadMs: 0 }))
    const c = new Controller({
      config,
      cwd: project,
      engineCommand: fakeCommand({
        responses: [reply({ calls: [{ name: "skill", arguments: { name: "big" } }] }), reply({ calls: [{ name: "bash", arguments: { command: "git add x" } }] }), reply({ text: "one" })],
        ctx: 32768,
      }),
      store,
      sessions: new SessionStore(join(tempDir(), "sessions")),
      statePath: join(tempDir(), "state.json"),
      protectedDirs: [join(project, ".config", "chimp")],
      onExit: () => {},
    })
    const waitFor = async <T>(f: () => T | null | undefined): Promise<T> => {
      const until = Date.now() + 10_000
      for (;;) {
        const v = f()
        if (v) return v
        if (Date.now() > until) throw new Error("timed out")
        await Bun.sleep(10)
      }
    }
    await c.start()
    const notices = () => store.getState().items.filter((i) => i.kind === "notice").map((i) => (i as { text: string }).text).join("\n")
    expect(notices()).toContain("Skills: the allowed-tools of the project skill big are ignored")
    c.submit("use big")
    const choice = await waitFor(() => store.getState().choice)
    expect(choice.title).toBe("Load the skill big?")
    expect(choice.lines[0]).toMatch(/^It costs about \d+ tokens \(about \d+ min of reading on the local engine\)\.$/)
    expect(choice.options.map((o) => o.key)).toEqual(["l", "x"])
    c.answerChoice(choice.id, "l")
    const perm = await waitFor(() => store.getState().permission)
    expect([perm.tool, perm.summary]).toEqual(["bash", "git add x"])
    c.answerPermission("deny", perm.dialogId!)
    await waitFor(() => !c.busy && c.agent!.messages.at(-1)?.content === "one")
    expect(c.agent!.messages.find((m) => m.role === "tool")!.content).toStartWith("Base directory for this skill:")
    const policy = (c as unknown as { policy: PermissionPolicy }).policy
    expect(policy.activeSkillRules).toEqual({})
    expect(policy.activeTurnRules).toEqual([])
    await c.exit()
  })
})
