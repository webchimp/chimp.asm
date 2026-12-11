import { afterEach, describe, expect, test } from "bun:test"
import { existsSync, linkSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import type { AgentEvent } from "../src/agent/events"
import { EMPTY_MODE, envNote, joinEnvNote, MODE_CLOSE, MODE_OPEN, planNote, stripEnvNote, stripNotes, withModeNote } from "../src/agent/prompt"
import { Catalog } from "../src/catalog/models-dev"
import { defaultConfig } from "../src/config"
import { modelForMode, PLAN_DENIED, PlanModeGuard, type Mode } from "../src/control/modes"
import { Agent } from "../src/core/loop"
import type { GuardCall } from "../src/core/tool-runner"
import { MEMORY_CLOSE, MEMORY_OPEN, memoryBlock } from "../src/memory"
import { createEgress } from "../src/net/egress"
import { PermissionPolicy } from "../src/permissions"
import { CLOUD_OUTPUT_DEFAULT, CloudSession } from "../src/providers/cloud"
import { ProviderSet } from "../src/providers/registry"
import { Limiter } from "../src/router/limiter"
import { Router } from "../src/router/router"
import { RouterState } from "../src/router/state"
import { Secrets } from "../src/secrets"
import { writeFile } from "../src/tools/fs"
import { ALL_TOOLS, ToolRegistry } from "../src/tools/registry"
import { task } from "../src/tools/task"
import { THEMES } from "../src/ui/theme"
import { makeAgent, reply } from "./agent-helpers"
import { chunk, DONE, startFakeOpenAI, type FakeServer, type FakeStep } from "./fixtures/fake-openai"
import { startFake, tempDir } from "./helpers"
import { startUi } from "./ui-helpers"

describe("plan and build modes", () => {
  test("plan: edit_file and writing bash are denied without a dialog; write_file only in .chimp/plans", async () => {
    const r = await makeAgent({
      responses: [
        reply({
          calls: [
            { name: "edit_file", arguments: { path: "README.md", old_string: "hello", new_string: "bye" } },
            { name: "write_file", arguments: { path: "src.txt", content: "x" } },
            { name: "bash", arguments: { command: "rm -rf build" } },
            { name: "write_file", arguments: { path: ".chimp/plans/fix.md", content: "# Plan\n1. do it\n" } },
            { name: "read_file", arguments: { path: "README.md" } },
          ],
        }),
        reply({ text: "Plan written." }),
      ],
    })
    r.agent.mode = "plan"
    expect(await r.agent.send("plan the fix")).toBe("done")
    const tools = r.agent.messages.filter((m) => m.role === "tool")
    expect(tools.slice(0, 3).map((m) => m.content)).toEqual([`Error: ${PLAN_DENIED}.`, `Error: ${PLAN_DENIED}.`, `Error: ${PLAN_DENIED}.`])
    expect(tools[3]!.status).toBe("ok")
    expect(tools[4]!.status).toBe("ok")
    expect(r.asks.map((a) => a.tool)).toEqual(["write_file"])
    expect(readFileSync(join(r.dir, "README.md"), "utf8")).toContain("hello")
    expect(existsSync(join(r.dir, ".chimp", "plans", "fix.md"))).toBe(true)
    expect(r.agent.messages[1]!.content).toContain(planNote())
    expect(stripNotes(r.agent.messages[1]!.content)).toBe("plan the fix")
    await r.engine.quit()
  })

  test("plan: a task of type explore (read-only subagent) passes, a general one is denied", async () => {
    const r = await makeAgent({
      responses: [
        reply({
          calls: [
            { name: "task", arguments: { description: "look", prompt: "List the files.", type: "explore" } },
            { name: "task", arguments: { description: "edit", prompt: "Fix it.", type: "general" } },
          ],
        }),
        reply({ text: "Done." }),
      ],
      tools: [...ALL_TOOLS, task],
      agentOptions: () => ({ subagent: async () => ({ text: "ok", toolUses: 1, model: "m", ms: 10, reason: "done" as const }) }),
    })
    r.agent.mode = "plan"
    expect(await r.agent.send("plan it")).toBe("done")
    const tools = r.agent.messages.filter((m) => m.role === "tool")
    // la explore pasa el modo plan; la herramienta task la niega después porque este turno corre en el motor local
    expect(tools[0]!.content).not.toContain(PLAN_DENIED)
    expect(tools[0]!.content).toContain("this turn runs on the local engine")
    expect(tools[1]!.content).toBe(`Error: ${PLAN_DENIED}.`)
    await r.engine.quit()
  })

  test("switching to build cites the saved plan in the next message; the mode never touches the system prompt", async () => {
    const r = await makeAgent({ responses: [reply({ calls: [{ name: "write_file", arguments: { path: ".chimp/plans/p.md", content: "# P\n" } }] }), reply({ text: "ok" }), reply({ think: "build it", text: "building" })] })
    const sys = r.wireFeeds[0]
    r.agent.mode = "plan"
    await r.agent.send("plan")
    r.agent.mode = "build"
    await r.agent.send("now build it")
    const last = r.agent.messages.filter((m) => m.role === "user").at(-1)!
    expect(last.content.startsWith("The plan is in .chimp/plans/p.md.\n")).toBe(true)
    expect(last.content).not.toContain("<mode>")
    expect(r.wireFeeds[0]).toBe(sys)
    expect(await r.dump()).toBe(r.template())
    await r.engine.quit()
  })

  test("/resume: a conversation that ended in plan cites its plan in the next build message; one that ended in build never cites a stale plan", async () => {
    const r = await makeAgent({ responses: [reply({ text: "planned" }), reply({ text: "built" }), reply({ text: "again" }), reply({ text: "refined" }), reply({ text: "done" })] })
    // esta conversación termina en plan (el agente recuerda plan)
    r.agent.mode = "plan"
    await r.agent.send("plan here")
    mkdirSync(join(r.dir, ".chimp", "plans"), { recursive: true })
    writeFileSync(join(r.dir, ".chimp", "plans", "old.md"), "# old\n")
    const sys = r.agent.messages[0]!
    // otra conversación (como la de un archivo de sesión) que terminó en build: no cita nada
    const built = [sys, { role: "user" as const, content: "build this" }, { role: "assistant" as const, content: "ok", reasoning: "" }]
    await r.agent.restore(built)
    r.agent.mode = "build"
    await r.agent.send("go on")
    expect(r.agent.messages.filter((m) => m.role === "user").at(-1)!.content).toBe("go on")
    // el plan viejo es de antes de la sesión retomada: no se cita
    const hourAgo = new Date(Date.now() - 3600_000)
    utimesSync(join(r.dir, ".chimp", "plans", "old.md"), hourAgo, hourAgo)
    // una que terminó en plan (el último mensaje del usuario con la nota de plan): cita el plan escrito desde que empezó
    const since = Date.now()
    const planned = [sys, { role: "user" as const, content: "start" }, { role: "assistant" as const, content: "a", reasoning: "" }, { role: "user" as const, content: withModeNote(true, "plan it") }, { role: "assistant" as const, content: "b", reasoning: "" }]
    await r.agent.restore(planned, { planSince: since, planUntil: since + 1000 })
    writeFileSync(join(r.dir, ".chimp", "plans", "p.md"), "# P\n")
    // uno escrito después de la última vez que se guardó la sesión es de otra sesión: no se cita aunque sea el más nuevo
    const later = new Date(Date.now() + 3600_000)
    writeFileSync(join(r.dir, ".chimp", "plans", "later.md"), "# other session\n")
    utimesSync(join(r.dir, ".chimp", "plans", "later.md"), later, later)
    await r.agent.send("now build it")
    expect(r.agent.messages.filter((m) => m.role === "user").at(-1)!.content.startsWith("The plan is in .chimp/plans/p.md.\n")).toBe(true)
    // retomada en plan y con más mensajes en plan en esta corrida: el plan que se escribe ahora (después del último
    // guardado) sí es de esta sesión
    rmSync(join(r.dir, ".chimp", "plans", "later.md"))
    await r.agent.restore(planned.map((m) => ({ ...m })), { planSince: since, planUntil: since + 1000 })
    r.agent.mode = "plan"
    await r.agent.send("refine it")
    // (fuera de la ventana guardada, con su holgura: como si se hubiera escrito un rato después)
    const now = new Date(since + 10_000)
    writeFileSync(join(r.dir, ".chimp", "plans", "refined.md"), "# R\n")
    utimesSync(join(r.dir, ".chimp", "plans", "refined.md"), now, now)
    r.agent.mode = "build"
    await r.agent.send("build the refined one")
    expect(r.agent.messages.filter((m) => m.role === "user").at(-1)!.content.startsWith("The plan is in .chimp/plans/refined.md.\n")).toBe(true)
    await r.engine.quit()
  })

  test("/clear after resuming a session that ended in plan: the new conversation never cites that plan", async () => {
    const r = await makeAgent({ responses: [reply({ text: "a" }), reply({ text: "fresh" })] })
    await r.agent.send("hello")
    const plans = join(r.dir, ".chimp", "plans")
    mkdirSync(plans, { recursive: true })
    writeFileSync(join(plans, "theirs.md"), "# P\n")
    const since = Date.now() - 1000
    const sys = r.agent.messages[0]!
    await r.agent.restore([sys, { role: "user" as const, content: withModeNote(true, "plan it") }, { role: "assistant" as const, content: "b", reasoning: "" }], { planSince: since, planUntil: Date.now() + 1000 })
    await r.agent.clear()
    r.agent.mode = "build"
    await r.agent.send("something new")
    expect(r.agent.messages.filter((m) => m.role === "user").at(-1)!.content).toBe("something new")
    await r.engine.quit()
  })

  test("/resume: a plan message in this run that writes no plan does not open the window to a plan another session wrote after the last save", async () => {
    const r = await makeAgent({ responses: [reply({ text: "a" }), reply({ text: "still planning" }), reply({ text: "built" })] })
    await r.agent.send("hello")
    const plans = join(r.dir, ".chimp", "plans")
    mkdirSync(plans, { recursive: true })
    // la sesión retomada vivió hace un minuto (1 s) y escribió mine.md; otra sesión escribió other.md después
    const since = Date.now() - 60_000
    const until = since + 1000
    const at = (p: string, t: number) => {
      writeFileSync(join(plans, p), "# x\n")
      utimesSync(join(plans, p), new Date(t), new Date(t))
    }
    at("mine.md", since + 500)
    at("other.md", Date.now() - 10_000)
    const sys = r.agent.messages[0]!
    const planned = [sys, { role: "user" as const, content: withModeNote(true, "plan it") }, { role: "assistant" as const, content: "b", reasoning: "" }]
    await r.agent.restore(planned, { planSince: since, planUntil: until })
    r.agent.mode = "plan"
    await r.agent.send("keep planning")
    r.agent.mode = "build"
    await r.agent.send("build it")
    expect(r.agent.messages.filter((m) => m.role === "user").at(-1)!.content.startsWith("The plan is in .chimp/plans/mine.md.\n")).toBe(true)
    await r.engine.quit()
  })

  test("read-only bash still runs in plan mode", async () => {
    const r = await makeAgent({ responses: [reply({ calls: [{ name: "bash", arguments: { command: "ls" } }] }), reply({ text: "ok" })] })
    r.agent.mode = "plan"
    await r.agent.send("look")
    expect(r.agent.messages.find((m) => m.role === "tool")!.status).toBe("ok")
    await r.engine.quit()
  })

  test("modelForMode: the privacy level decides; a model the level does not allow is ignored", () => {
    const modes = { plan: { class: "heavy" as const }, build: { class: "auto" as const } }
    const trains = () => "trains" as const
    expect(modelForMode("plan", modes, "local", trains)).toEqual({ ref: "local" })
    expect(modelForMode("plan", modes, "any", trains)).toEqual({ class: "heavy" })
    expect(modelForMode("build", modes, "any", trains)).toBeNull()
    const pinned = { plan: { model: "nvidia:x" }, build: { class: "fast" as const } }
    expect(modelForMode("plan", pinned, "no-train", trains)).toBeNull()
    expect(modelForMode("plan", pinned, "no-train", () => "no-train")).toEqual({ ref: "nvidia:x" })
    expect(modelForMode("plan", pinned, "any", () => null)).toBeNull()
    expect(modelForMode("build", pinned, "no-train", trains)).toEqual({ class: "fast" })
  })
})

describe("plan mode: only what chimp added is stripped", () => {
  const env = { cwd: "/home/u/p", date: "2026-12-01", platform: "linux (x64)", gitRepo: true }

  test("a user message that starts with <project-memory> or <mode> keeps its own block", () => {
    const own = MEMORY_OPEN + "my notes\n" + MEMORY_CLOSE + "then the question"
    const ownMode = MODE_OPEN + "my mode\n" + MODE_CLOSE + "q"
    // sin memoria: un bloque vacío de chimp va antes del bloque del usuario (antes stripEnvNote se comía el del usuario)
    const noMem = envNote(env)
    expect(joinEnvNote(noMem, own)).toBe(noMem + MEMORY_OPEN + MEMORY_CLOSE + own)
    expect(stripNotes(joinEnvNote(noMem, own))).toBe(own)
    expect(stripEnvNote(joinEnvNote(noMem, own))).toBe(own)
    // con memoria: el primer bloque es el de chimp
    const withMem = envNote(env, '<memory-file path="AGENTS.md">\nrules\n</memory-file>\n')
    expect(joinEnvNote(withMem, own)).toBe(withMem + own)
    expect(stripNotes(joinEnvNote(withMem, withModeNote(true, own)))).toBe(own)
    // <mode> del usuario: en build no se toca; en plan, solo se quita la nota de chimp
    expect(stripNotes(joinEnvNote(noMem, withModeNote(false, ownMode)))).toBe(ownMode)
    expect(stripNotes(withModeNote(true, ownMode), false)).toBe(ownMode)
    // un texto que empieza EXACTAMENTE como la nota de chimp: en build lleva el bloque vacío delante y vuelve igual
    for (const exact of [planNote() + "x", EMPTY_MODE + "y"]) {
      expect(withModeNote(false, exact)).toBe(EMPTY_MODE + exact)
      expect(stripNotes(withModeNote(false, exact), false)).toBe(exact)
      expect(stripNotes(withModeNote(true, exact), false)).toBe(exact)
    }
    // en los mensajes que no son el primero no hay nota de entorno: una con su forma exacta es del usuario
    expect(stripNotes(noMem + "q", false)).toBe(noMem + "q")
    expect(stripNotes(noMem + "q")).toBe("q")
    // la memoria con un cierre dentro sigue saliendo completa
    expect(stripNotes(envNote(env, "a</project-memory>\n\nb") + planNote() + "hola")).toBe("hola")
    expect(memoryBlock("")).toBe("")
  })

  test("the agent keeps the user's block in the conversation through /resume (restore)", async () => {
    const note = envNote(env)
    const own = MEMORY_OPEN + "keep me\n" + MEMORY_CLOSE + "hello"
    const r = await makeAgent({ envNote: note, responses: [reply({ think: "a", text: "one" }), reply({ think: "b", text: "two" })] })
    await r.agent.send(own)
    const first = r.agent.messages[1]!.content
    expect(first).toBe(note + MEMORY_OPEN + MEMORY_CLOSE + own)
    expect(stripNotes(first)).toBe(own)
    await r.agent.restore(r.agent.messages.map((m) => ({ ...m })))
    expect(r.agent.messages[1]!.content).toBe(first)
    // restore() lee la conversación como quedará con la siguiente pregunta (sin el razonamiento del último turno)
    expect(await r.dump()).toBe(r.templateForNext())
    // un mensaje más en plan que empieza con <mode> del usuario: solo sale la nota de chimp
    r.agent.mode = "plan"
    const ownMode = MODE_OPEN + "x\n" + MODE_CLOSE + "y"
    await r.agent.send(ownMode)
    const last = r.agent.messages.filter((m) => m.role === "user").at(-1)!.content
    expect(last).toBe(planNote() + ownMode)
    expect(stripNotes(last, false)).toBe(ownMode)
    expect(await r.dump()).toBe(r.template())
    await r.engine.quit()
  })
})

describe("plan mode: plan paths are resolved before allowing a write", () => {
  const call = (dir: string, path: string): GuardCall => ({ id: "t1", tool: writeFile, name: "write_file", args: { path, content: "x" }, index: 0 })
  const ask = { kind: "ask" as const, rule: "write_file" }

  test(".., symlinks, a linked plans folder, hard links and dangling links never let a write out of .chimp/plans", async () => {
    const dir = tempDir()
    writeFileSync(join(dir, "README.md"), "hello\n")
    const outside = tempDir()
    let mode: Mode = "plan"
    const g = new PlanModeGuard({ mode: () => mode, cwd: dir, project: dir })
    const denied = { kind: "deny" as const, output: `Error: ${PLAN_DENIED}.` }
    expect(await g.check(call(dir, ".chimp/plans/a.md"), ask)).toBeUndefined()
    expect(await g.check(call(dir, join(dir, ".chimp/plans/sub/b.md")), ask)).toBeUndefined()
    expect(await g.check(call(dir, ".chimp/plans/../../README.md"), ask)).toEqual(denied)
    expect(await g.check(call(dir, ".chimp/plans"), ask)).toEqual(denied)
    expect(await g.check(call(dir, ".chimp/plansX/a.md"), ask)).toEqual(denied)
    expect(await g.check(call(dir, ".chimp/Plans/a.md"), ask)).toEqual(denied)
    mkdirSync(join(dir, ".chimp", "plans"), { recursive: true })
    // un enlace dentro de plans hacia fuera (carpeta o archivo) y uno colgante
    symlinkSync(outside, join(dir, ".chimp", "plans", "out"))
    symlinkSync(join(dir, "README.md"), join(dir, ".chimp", "plans", "readme.md"))
    symlinkSync(join(outside, "nope.md"), join(dir, ".chimp", "plans", "dangling.md"))
    expect(await g.check(call(dir, ".chimp/plans/out/x.md"), ask)).toEqual(denied)
    expect(await g.check(call(dir, ".chimp/plans/readme.md"), ask)).toEqual(denied)
    expect(await g.check(call(dir, ".chimp/plans/dangling.md"), ask)).toEqual(denied)
    // un enlace duro a un archivo del proyecto
    linkSync(join(dir, "README.md"), join(dir, ".chimp", "plans", "hard.md"))
    expect(await g.check(call(dir, ".chimp/plans/hard.md"), ask)).toEqual(denied)
    // la carpeta de planes como enlace (a la raíz del proyecto): nada pasa, ni siquiera "dentro"
    const other = tempDir()
    writeFileSync(join(other, "README.md"), "x\n")
    mkdirSync(join(other, ".chimp"))
    symlinkSync(other, join(other, ".chimp", "plans"))
    const g2 = new PlanModeGuard({ mode: () => "plan", cwd: other, project: other })
    expect(await g2.check(call(other, ".chimp/plans/README.md"), ask)).toEqual(denied)
    expect(await g2.check(call(other, "README.md"), ask)).toEqual(denied)
    // en build no se toca nada
    mode = "build"
    expect(await g.check(call(dir, "README.md"), ask)).toBeUndefined()
  })
})

const servers: FakeServer[] = []
afterEach(() => {
  for (const s of servers.splice(0)) s.stop()
})
const ok = (text: string): FakeStep => ({ kind: "sse", events: [chunk({ content: text }, "stop"), DONE] })

describe("the model of each mode", () => {
  test("a class for the task, or a model for that turn only (the /model pin and the routing come back after it)", async () => {
    const or = startFakeOpenAI([ok("planned"), ok("built"), ok("auto"), ok("pinned")])
    servers.push(or)
    const dir = tempDir()
    const config = defaultConfig({ HOME: dir })
    const { secrets } = Secrets.load({ env: { OPENROUTER_API_KEY: "sk-or-v1-" + "b3".repeat(32) }, path: join(dir, "none.json"), providers: config.providers })
    const egress = createEgress({ level: () => "any", consent: async () => true, secretValues: () => secrets.values(), webInLocal: false })
    const catalog = new Catalog({ bundledPath: join(dir, "b"), cachePath: join(dir, "c"), level: () => "any" })
    const set = new ProviderSet({ secrets, egress, level: () => "any", catalog, config, baseUrls: { openrouter: or.url } })
    const engine = await startFake({ responses: ["local answer"], ctx: 32768 })
    const events: AgentEvent[] = []
    let now = Date.UTC(2026, 11, 1, 12)
    const router = new Router({
      set,
      state: new RouterState({ path: null, now: () => now }),
      limiter: new Limiter(() => now),
      level: () => "any",
      chains: () => config.routing.chains,
      consent: () => undefined,
      localReady: () => engine.alive,
      now: () => now,
      sleep: async (ms) => {
        now += ms
      },
      random: () => 0.5,
      maxAttempts: 6,
      maxWaitMs: 60000,
      emit: (e) => events.push(e),
    })
    let build: { class: "heavy" } | { ref: string } | null = { ref: "openrouter:some/model:free" }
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
      cloud: (h) => new CloudSession(h, { router, system: (c) => `CLOUD ${c.model}`, maxTokens: 1024, outputLimit: () => CLOUD_OUTPUT_DEFAULT }),
      modeRoute: (m) => (m === "plan" ? { class: "heavy" } : build),
    })
    await agent.init()
    const routes = () => events.filter((e): e is Extract<AgentEvent, { type: "route" }> => e.type === "route")
    // "hi" sería fast; el modo plan pide heavy
    agent.mode = "plan"
    expect(await agent.send("hi")).toBe("done")
    expect(routes().at(-1)).toMatchObject({ provider: "openrouter", class: "heavy" })
    // build con un modelo fijo: solo para ese turno
    agent.mode = "build"
    expect(await agent.send("hi")).toBe("done")
    expect(or.requests[1]!.body.model).toBe("some/model:free")
    expect(router.pin).toBeNull()
    // sin modelo del modo: la clasificación de siempre ("hi" = fast)
    build = null
    expect(await agent.send("hi")).toBe("done")
    expect(routes().at(-1)).toMatchObject({ provider: "openrouter", class: "fast" })
    // un pin de /model manda sobre el modelo del modo
    build = { ref: "openrouter:some/model:free" }
    router.pin = "openrouter:pinned/x:free"
    expect(await agent.send("hi")).toBe("done")
    expect(or.requests[3]!.body.model).toBe("pinned/x:free")
    expect(router.pin).toBe("openrouter:pinned/x:free")
    router.pin = null
    // el modelo "local" de un modo va al motor local
    build = { ref: "local" }
    expect(await agent.send("hi")).toBe("done")
    expect(agent.messages.at(-1)).toMatchObject({ role: "assistant", content: "local answer" })
    expect(or.requests.length).toBe(4)
    await engine.quit()
  })
})

const hex = (c: { toInts(): number[] }) => "#" + c.toInts().slice(0, 3).map((v) => v.toString(16).padStart(2, "0")).join("")

describe("Tab, /plan and /build", () => {
  test("Tab with no list open switches the mode: header badge, input border, the next message and the saved session", async () => {
    const u = await startUi({ responses: [reply({ text: "Planned." })] })
    try {
      await u.ready()
      const th = THEMES[u.store.getState().theme]
      /** El color del borde de la entrada (el último cuadro redondeado). */
      const border = () => hex(u.t.captureSpans().lines.flatMap((l) => l.spans).filter((s) => s.text.startsWith("╭")).at(-1)!.fg)
      let f = await u.until((x) => x.includes("Ask chimp anything"), "input")
      expect(f).not.toContain("[plan]")
      const buildBorder = border()
      await u.key((m) => m.pressTab())
      f = await u.until((x) => x.includes("[plan]"), "plan badge")
      expect(u.store.getState().mode).toBe("plan")
      expect(u.controller.agent!.mode).toBe("plan")
      expect(border()).toBe(th.warn)
      expect(buildBorder).not.toBe(th.warn)
      expect(f).toContain("Plan mode: read-only; the plan goes to .chimp/plans/.")
      await u.type("look around")
      await u.key("return")
      await u.until((x) => x.includes("Planned."), "answer")
      await u.until((x) => x.includes("[plan]") && x.includes("Ask chimp anything"), "idle")
      const user = u.controller.agent!.messages.find((m) => m.role === "user")!
      expect(user.content).toContain(planNote())
      expect(stripNotes(user.content)).toBe("look around")
      // la transcripción muestra el texto del usuario, sin la nota
      f = u.frame()
      expect(f).toContain("look around")
      expect(f).not.toContain("You are in plan mode")
      const files = readdirSync(u.sessionsDir).filter((x) => x.endsWith(".json"))
      expect(JSON.parse(readFileSync(join(u.sessionsDir, files[0]!), "utf8")).mode).toBe("plan")
      await u.key((m) => m.pressTab())
      f = await u.until((x) => !x.includes("[plan]") && x.includes("Build mode."), "build")
      expect(u.controller.agent!.mode).toBe("build")
      expect(border()).toBe(buildBorder)
      // /plan y /build
      u.controller.submit("/plan")
      await u.until((x) => x.includes("[plan]"), "plan again")
      u.controller.submit("/build")
      await u.until((x) => !x.includes("[plan]"), "build again")
    } finally {
      await u.close()
    }
  })

  test("with the / or @ list open, Tab completes as before and the mode does not change", async () => {
    const u = await startUi({ responses: [] })
    try {
      await u.ready()
      await u.type("/thi")
      await u.until((x) => x.includes("Thinking on"), "command list")
      await u.key((m) => m.pressTab())
      await u.until((x) => x.includes("› /think "), "completed command")
      expect(u.store.getState().mode).toBe("build")
      await u.type("@READ")
      await u.until((x) => x.includes("@README.md") && x.includes("tab/enter insert"), "mention list")
      await u.key((m) => m.pressTab())
      const f = await u.until((x) => x.includes("› /think @README.md"), "completed mention")
      expect(f).not.toContain("[plan]")
      expect(u.store.getState().mode).toBe("build")
      expect(u.controller.agent!.mode).toBe("build")
    } finally {
      await u.close()
    }
  })
})
