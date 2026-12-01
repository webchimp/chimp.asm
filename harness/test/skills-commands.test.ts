import { afterEach, describe, expect, test } from "bun:test"
import { existsSync, mkdirSync } from "node:fs"
import { join } from "node:path"
import type { AgentEvent } from "../src/agent/events"
import { renderConversation } from "../src/agent/template"
import { CommandRegistry, reattachSkills, skillInvocation } from "../src/app/command-registry"
import { COMMANDS } from "../src/app/commands"
import { Controller } from "../src/app/controller"
import { defaultConfig } from "../src/config"
import { Agent } from "../src/core/loop"
import { estimateTokens } from "../src/memory"
import { createEgress } from "../src/net/egress"
import { PermissionPolicy } from "../src/permissions"
import { CloudSession } from "../src/providers/cloud"
import { OpenAICompatProvider } from "../src/providers/openai-compat"
import { openrouterProfile } from "../src/providers/profiles/openrouter"
import { SessionStore } from "../src/sessions"
import { discoverSkills } from "../src/skills/discover"
import { ToolRegistry } from "../src/tools/registry"
import { initialState, UiStore } from "../src/ui/state"
import { reply } from "./agent-helpers"
import { chunk, DONE, startFakeOpenAI, type FakeServer } from "./fixtures/fake-openai"
import { pinnedRouter } from "./fixtures/pinned-router"
import { makeImpeccableLike, makeSkill } from "./skill-helpers"
import { fakeCommand, startFake, tempDir, type ScriptItem } from "./helpers"

const skillsIn = (root: string) => discoverSkills([{ dir: root, scope: "personal", source: root }], { disabled: [] }).skills

let server: FakeServer | null = null
afterEach(() => server?.stop())

/** Un controlador con el motor falso, las skills del proyecto en `<project>/.claude/skills` y las personales en `ext`. */
async function controllerWith(o: { project: string; ext: string; responses: ScriptItem[] }) {
  const base = defaultConfig({ HOME: o.project })
  const config = { ...base, skills: { ...base.skills, extraDirs: [o.ext] } }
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
  return { c, store, notices, idle, users }
}

describe("skills as / commands", () => {
  test("precedence: chimp > skill > custom command; /skill: and /cmd: always reach theirs", () => {
    const root = tempDir()
    makeSkill(root, "help", {})
    makeSkill(root, "review", {})
    makeSkill(root, "quiet", { frontmatter: "name: quiet\ndescription: d\nuser-invocable: false" })
    const skills = skillsIn(root)
    const custom = [{ name: "review", file: "/c/review.md", scope: "personal" as const, allowedTools: [], body: "x" }, { name: "deploy", file: "/c/deploy.md", scope: "project" as const, allowedTools: [], body: "y" }]
    const reg = new CommandRegistry({ builtin: COMMANDS, skills: () => skills, custom: () => custom })
    expect(reg.resolve("help")?.kind).toBe("builtin")
    expect(reg.resolve("skill:help")).toMatchObject({ kind: "skill", skill: { name: "help" } })
    expect(reg.resolve("review")).toMatchObject({ kind: "skill" })
    expect(reg.resolve("cmd:review")).toMatchObject({ kind: "custom" })
    expect(reg.resolve("deploy")).toMatchObject({ kind: "custom" })
    expect(reg.resolve("quiet")).toBeNull()
    // /redo también empieza con "re" (llegó después de escribir el plan)
    expect(reg.palette("re").map((p) => [p.name, p.tag])).toEqual([["resume", undefined], ["redo", undefined], ["review", "skill"], ["cmd:review", "command"]])
    // la skill tapada por un comando de chimp se ofrece como skill:<nombre>; con el prefijo "skill:" solo skills
    expect(reg.palette("he").map((p) => p.name)).toEqual(["help", "skill:help"])
    expect(reg.palette("skill:").map((p) => p.name)).toEqual(["skill:help", "skill:review"])
    expect(reg.palette("de")).toEqual([{ name: "deploy", help: "/c/deploy.md", tag: "command (project)" }])
  })

  test("/impeccable args sends the skill with its base directory and the arguments", () => {
    const win = tempDir()
    makeImpeccableLike(win)
    const s = skillsIn(win)[0]!
    const msg = skillInvocation(s, "a dog grooming site", { projectDir: "/p", sessionId: "s" })
    expect(msg).toStartWith(`Use the skill impeccable.\nBase directory for this skill: ${s.dir}\n\n# Impeccable`)
    expect(msg).toContain("Task: a dog grooming site")
  })

  test("after compaction: cloud re-attaches bodies (5,000 each, 15,000 total); local gets the names and a note", async () => {
    const root = tempDir()
    makeSkill(root, "a", { body: "a ".repeat(100) })
    makeSkill(root, "b", { body: "b ".repeat(20000) })
    const skills = skillsIn(root)
    const cloud = reattachSkills(skills, false)
    expect(cloud.msgs.length).toBe(1)
    expect(cloud.msgs[0]!.content).toContain("Skills that were active before the compaction")
    expect(cloud.msgs[0]!.content).toContain("[skill b: cut to fit]")
    // determinista y dentro del tope de cada una
    expect(reattachSkills(skills, false).msgs[0]!.content).toBe(cloud.msgs[0]!.content)
    const bPart = cloud.msgs[0]!.content.slice(cloud.msgs[0]!.content.indexOf("## b\n"))
    expect(estimateTokens(bPart)).toBeLessThanOrEqual(5000)
    expect(estimateTokens(bPart)).toBeGreaterThan(4900)
    const local = reattachSkills(skills, true)
    expect(local.msgs).toEqual([])
    expect(local.note).toBe("Active skills: a, b. Load one again with the skill tool if you need it.")
    // con poco lugar (una ventana chica) solo cabe la primera; la otra se nombra
    const tight = reattachSkills(skills, false, { total: 300 })
    expect(tight.msgs[0]!.content).toContain("## a\n")
    expect(tight.msgs[0]!.content).toContain("not re-attached (load them again with the skill tool if you need them): b.")
    // la sesión de la nube: el mensaje va después del resumen, como objeto nuevo, medido con su Estimator
    server = startFakeOpenAI([
      { kind: "sse", events: [chunk({ content: "One." }, "stop"), DONE] },
      { kind: "sse", events: [chunk({ content: "The user ran skill a." }, "stop"), DONE] },
    ])
    const dir = tempDir()
    const config = defaultConfig({ HOME: dir })
    const engine = await startFake({ responses: [], ctx: 32768 })
    const events: AgentEvent[] = []
    const egress = createEgress({ level: () => "any", consent: async () => true, secretValues: () => [], webInLocal: false })
    const provider = new OpenAICompatProvider({ profile: openrouterProfile, key: "k".repeat(20), egress, level: () => "any", baseUrl: server.url })
    const agent = new Agent({ engine, tools: new ToolRegistry(), policy: new PermissionPolicy(config.permissions, dir), config, cwd: dir, system: "LOCAL", ask: async () => "once", emit: (e) => events.push(e) })
    await agent.init()
    const router = pinnedRouter(provider, "openrouter:m:free", (e) => events.push(e))
    let measured = 0
    agent.useSession(
      (h) =>
        new CloudSession(h, {
          router,
          system: () => "CLOUD SYS",
          maxTokens: 8192,
          afterCompact: ({ measure, room }) => {
            measured = measure("x".repeat(3000))
            return reattachSkills([skills[0]!], false, { measure, total: room }).msgs
          },
        }),
    )
    await agent.send("use a")
    await agent.compact()
    expect(agent.messages.map((m) => m.role)).toEqual(["system", "user", "assistant", "user"])
    expect(agent.messages[1]!.content).toContain("The user ran skill a.")
    expect(agent.messages[3]!.content).toStartWith(`Skills that were active before the compaction (their instructions still apply):\n\n## a\nBase directory for this skill: ${skills[0]!.dir}\n\na a a`)
    expect(measured).toBeGreaterThan(0)
    await engine.quit()
  })

  test("the controller: /skills lists scope, license, version, warnings, unsupported fields and collisions; /name and /skill:name run through prepare (a denied ! command sends nothing)", async () => {
    const project = tempDir()
    const ext = tempDir()
    const imp = makeImpeccableLike(ext)
    makeSkill(ext, "bang", { body: "# Bang\nState: !`touch made.txt`\n" })
    const skills = join(project, ".claude", "skills")
    mkdirSync(skills, { recursive: true })
    makeSkill(skills, "help", { frontmatter: "name: help\ndescription: A project skill called help." })
    makeSkill(skills, "renamed", { frontmatter: "name: forky\ndescription: Runs in a fork in Claude Code.\ncontext: fork" })
    makeSkill(skills, "impeccable", {})
    const r = await controllerWith({ project, ext, responses: [reply({ text: "bakery done" }), reply({ text: "help done" })] })
    const { c, store, notices, idle, users } = r
    // al arrancar se avisa el choque con /help
    expect(notices().join("\n")).toContain("Skills: help: /help is chimp's command; /skill:help runs the skill (<project>/.claude/skills).")
    await c.command("skills", "")
    const list = notices().at(-1)!
    expect(list).toStartWith("Skills (4) · /<name> [args] runs one · /skill:<name> always reaches the skill")
    expect(list).toMatch(new RegExp(`\\n  impeccable  personal · ${ext} · Apache-2\\.0 · v4\\.12\\.0 · ~\\d+ tokens\\n {14}/impeccable \\[what to build\\]\\n`))
    expect(list).toContain("  forky       project · <project>/.claude/skills · no license")
    expect(list).toContain(`! the name "forky" differs from the folder "renamed"; the name wins`)
    expect(list).toContain("! context: fork not supported: runs inline")
    expect(list).toContain("Collisions\n  help: /help is chimp's command; /skill:help runs the skill (<project>/.claude/skills)")
    expect(list).toContain(`  impeccable: the one from <project>/.claude/skills is ignored; the one from ${ext} is used`)
    // la paleta de la entrada
    expect(c.palette("im")).toEqual([{ name: "impeccable", args: "[what to build]", help: "Design and polish frontends with a strong visual direction. Use for any website, landing page or UI work.", tag: "skill" }])
    expect(c.knownCommand("skill:help")).toBe(true)
    expect(c.knownCommand("nope")).toBe(false)

    // /impeccable args: la transcripción muestra lo escrito; el modelo recibe la skill con su carpeta base
    c.submit("/impeccable a bakery")
    await idle()
    expect(users().at(-1)).toContain(`Use the skill impeccable.\nBase directory for this skill: ${imp}\n\n# Impeccable`)
    expect(users().at(-1)).toContain("Task: a bakery")
    expect(store.getState().items.filter((i) => i.kind === "user").map((i) => (i as { text: string }).text)).toEqual(["/impeccable a bakery"])
    expect([...(c as unknown as { skillsActive: Set<string> }).skillsActive]).toEqual(["impeccable"])

    // /help sigue siendo el de chimp (con las skills al final); /skill:help llega a la skill
    await c.command("help", "")
    expect(notices().at(-1)).toStartWith("Commands\n")
    expect(notices().at(-1)).toContain("Skills (/skills lists them)\n  /bang  /forky  /impeccable  /skill:help")
    c.submit("/skill:help")
    await idle()
    expect(users().at(-1)).toStartWith(`Use the skill help.\nBase directory for this skill: ${join(skills, "help")}`)

    // un `!` pasa por el diálogo de bash: negado, no se manda nada y lo escrito vuelve a la entrada
    const before = c.agent!.messages.length
    c.submit("/bang")
    const until = Date.now() + 10_000
    while (!store.getState().permission && Date.now() < until) await Bun.sleep(10)
    expect(store.getState().permission).toMatchObject({ tool: "bash", summary: "touch made.txt" })
    c.answerPermission("deny")
    await idle()
    expect(existsSync(join(project, "made.txt"))).toBe(false)
    expect(c.agent!.messages.length).toBe(before)
    expect(notices().join("\n")).toContain("/bang: the skill needs the command `touch made.txt`, which was not allowed (the user denied it)")
    expect(store.getState().inputRestore?.text).toBe("/bang")
    expect([...(c as unknown as { skillsActive: Set<string> }).skillsActive].sort()).toEqual(["help", "impeccable"])
    // un nombre desconocido nunca va al modelo
    c.submit("/skill:nope")
    expect(notices().at(-1)).toStartWith("Unknown skill nope. Did you mean /skill:bang")
    await c.exit()
  })

  test("/skills reload on the local engine applies from the next conversation; a local compaction ends the summary with the active skills", async () => {
    const project = tempDir()
    const ext = tempDir()
    makeSkill(ext, "alpha", { frontmatter: "name: alpha\ndescription: The alpha skill." })
    const r = await controllerWith({ project, ext, responses: [reply({ text: "alpha done" }), "The user ran the alpha skill."] })
    const { c, notices, idle } = r
    const sys = c.agent!.messages[0]!.content
    expect(sys).toContain("\n- alpha: The alpha skill.")
    makeSkill(ext, "beta", { frontmatter: "name: beta\ndescription: The beta skill." })
    await c.command("skills", "reload")
    expect(notices().slice(-2)).toEqual(["2 skills (new: beta).", "Skills reloaded; the local engine uses the new list from the next conversation (/clear)."])
    // la conversación en curso no cambia de prompt (la caché sigue valiendo); /beta ya funciona
    expect(c.agent!.messages[0]!.content).toBe(sys)
    expect(c.knownCommand("beta")).toBe(true)

    c.submit("/alpha go")
    await idle()
    await c.command("compact", "")
    const agent = c.agent!
    expect(agent.messages.map((m) => m.role)).toEqual(["system", "user", "assistant"])
    expect(agent.messages[1]!.content).toEndWith("The user ran the alpha skill.\n\nActive skills: alpha. Load one again with the skill tool if you need it.")
    // la caché es la plantilla de la conversación compactada (en la forma de la siguiente pregunta)
    const specs = (c as unknown as { tools: ToolRegistry }).tools.specs()
    const next = renderConversation([...agent.messages, { role: "user", content: "" }], specs, { addGenerationPrompt: false, think: agent.think }).slice(0, -"<|im_start|>user\n<|im_end|>\n".length)
    expect(await agent.engine.dump()).toBe(next)

    // la conversación nueva toma la lista nueva
    await c.command("clear", "")
    expect(agent.messages[0]!.content).toContain("\n- beta: The beta skill.")
    expect(await agent.engine.dump()).toBe(renderConversation(agent.messages, specs, { addGenerationPrompt: false, think: agent.think }))
    await c.exit()
  })
})
