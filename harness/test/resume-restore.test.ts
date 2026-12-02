// /resume y --resume recuperan el modelo fijado con /model (pin) y las skills activas de la sesión (tarea B2): el pin solo
// si el modelo sigue disponible, el nivel de privacidad (el más estricto entre el de la sesión y el del proyecto) lo deja
// y su proveedor tiene el consentimiento guardado; las skills solo si siguen existiendo. Lo que no se recupera se avisa en
// una línea que dice qué queda en uso.
import { afterEach, describe, expect, test } from "bun:test"
import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { Controller } from "../src/app/controller"
import { Catalog } from "../src/catalog/models-dev"
import { defaultConfig } from "../src/config"
import type { Msg } from "../src/agent/template"
import { createEgress } from "../src/net/egress"
import type { PermissionPolicy } from "../src/permissions"
import { ConsentStore, PrivacyState } from "../src/privacy"
import { ProviderSet } from "../src/providers/registry"
import type { PrivacyLevel } from "../src/providers/types"
import { Secrets } from "../src/secrets"
import { SessionStore, type Session } from "../src/sessions"
import { initialState, UiStore } from "../src/ui/state"
import { reply } from "./agent-helpers"
import { chunk, DONE, startFakeOpenAI, type FakeServer, type FakeStep } from "./fixtures/fake-openai"
import { fakeCommand, tempDir, type ScriptItem } from "./helpers"
import { makeSkill } from "./skill-helpers"

const servers: FakeServer[] = []
afterEach(() => {
  for (const s of servers.splice(0)) s.stop()
})
const ok = (text: string): FakeStep => ({ kind: "sse", events: [chunk({ content: text }, "stop"), DONE] })
const PARTICLE = "particle-ai/particle-1:free"
const OR_KEY = "sk-or-v1-" + "b8".repeat(32)
const MSGS: Msg[] = [
  { role: "system", content: "" },
  { role: "user", content: "hola" },
  { role: "assistant", content: "hi", reasoning: "" },
]

function session(cwd: string, id: string, extra: Partial<Session> = {}): Session {
  return { version: 2, id, title: "t", cwd, createdAt: "2026-12-01T10:00:00.000Z", updatedAt: "2026-12-01T10:00:00.000Z", think: true, messages: MSGS, privacy: "any", mode: "build", checkpoints: [], ...extra }
}

function rig(
  o: {
    responses?: FakeStep[]
    engine?: ScriptItem[]
    consent?: Record<string, boolean>
    level?: PrivacyLevel
    keys?: Record<string, string>
    skillsDir?: string
    setup?: (root: string) => void
    allow?: Record<string, string[]>
    start?: "auto" | "eager" | "never"
  } = {},
) {
  const or = startFakeOpenAI(o.responses ?? [])
  servers.push(or)
  const root = tempDir()
  o.setup?.(root)
  const home = tempDir()
  mkdirSync(join(home, ".config", "chimp"), { recursive: true })
  const base = defaultConfig({ HOME: home })
  const config = {
    ...base,
    engine: { ...base.engine, start: o.start ?? base.engine.start },
    skills: { ...base.skills, extraDirs: o.skillsDir ? [o.skillsDir] : [], allow: o.allow ?? {} },
  }
  const store = new UiStore(initialState({ cwd: root, model: "m", theme: "tokyo-night", think: true, expectedLoadMs: 0 }))
  const { secrets } = Secrets.load({ env: o.keys ?? { OPENROUTER_API_KEY: OR_KEY }, path: join(home, "none.json"), providers: config.providers })
  const consent = new ConsentStore(join(home, ".config", "chimp", "consent.json"))
  for (const [p, yes] of Object.entries(o.consent ?? { openrouter: true, nvidia: true })) consent.set(p, yes)
  const privacy = new PrivacyState({ level: o.level ?? "any", source: "test" })
  const egress = createEgress({ level: () => privacy.level, consent: async (p) => consent.get(p) === true, secretValues: () => secrets.values(), webInLocal: false })
  const catalog = new Catalog({ bundledPath: join(home, "none.json"), cachePath: join(home, "cache.json"), level: () => privacy.level })
  const providers = new ProviderSet({ secrets, egress, level: () => privacy.level, catalog, config, baseUrls: { openrouter: or.url } })
  const sessions = new SessionStore(join(tempDir(), "sessions"))
  const c = new Controller({
    config,
    cwd: root,
    engineCommand: fakeCommand({ responses: o.engine ?? [], ctx: 32768 }),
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
    onExit: () => {},
  })
  const notices = () => store.getState().items.filter((i) => i.kind === "notice") as { level: string; text: string }[]
  const warnings = () => notices().filter((n) => n.level !== "info").map((n) => n.text)
  const chats = () => or.requests.filter((r) => r.path.endsWith("/chat/completions"))
  const policy = () => (c as unknown as { policy: PermissionPolicy }).policy
  const active = () => [...(c as unknown as { skillsActive: Set<string> }).skillsActive].sort()
  const answered = async (text: string) => {
    const until = Date.now() + 10_000
    while ((c.busy || c.agent!.messages.at(-1)?.content !== text) && Date.now() < until) await Bun.sleep(10)
    expect(c.agent!.messages.at(-1)?.content).toBe(text)
  }
  return { c, store, root, sessions, notices, warnings, chats, policy, active, answered }
}

describe("/resume restores the pinned model and the active skills", () => {
  test("pin and skills come back (skills.allow too); the next message goes to the pinned model; the saved session keeps them", async () => {
    const skills = tempDir()
    makeSkill(skills, "p", { frontmatter: "name: p\ndescription: d" })
    const r = rig({ responses: [ok("Pinned.")], skillsDir: skills, allow: { p: ["bash:git add"] } })
    r.sessions.save(session(r.root, "s1", { pin: `openrouter:${PARTICLE}`, activeSkills: ["p"] }))
    await r.c.start()
    const before = r.warnings().length
    await r.c.resume("s1")
    expect(r.c.router!.pin).toBe(`openrouter:${PARTICLE}`)
    expect(r.c.agent!.session.id).toBe("cloud")
    expect(r.active()).toEqual(["p"])
    expect(r.policy().activeSkillRules).toEqual({ p: ["bash:git add"] })
    expect(r.warnings().slice(before)).toEqual([])
    expect(r.notices().at(-1)!.text).toBe(`Resumed session s1 (pinned: openrouter:${PARTICLE}; active skills: p).`)
    expect(r.store.getState().route).toMatchObject({ provider: "openrouter", model: PARTICLE })
    r.c.submit("otra")
    await r.answered("Pinned.")
    expect(r.chats()[0]!.body.model).toBe(PARTICLE)
    await r.c.exit()
    expect(r.sessions.load("s1")).toMatchObject({ pin: `openrouter:${PARTICLE}`, activeSkills: ["p"] })
  })

  test("a skill that no longer exists is not restored: one warning line; the others come back", async () => {
    const skills = tempDir()
    makeSkill(skills, "p", { frontmatter: "name: p\ndescription: d" })
    const r = rig({ skillsDir: skills })
    r.sessions.save(session(r.root, "s2", { activeSkills: ["gone", "p", "old-one"] }))
    await r.c.start()
    const before = r.warnings().length
    await r.c.resume("s2")
    expect(r.active()).toEqual(["p"])
    expect(r.warnings().slice(before)).toEqual(["Skills of the resumed session that are no longer available were not restored: gone, old-one."])
    await r.c.exit()
    // al guardarla, la sesión ya no las nombra
    expect(r.sessions.load("s2").activeSkills).toEqual(["p"])
  })

  test("a project skill named like a skills.allow entry comes back active but without those rules", async () => {
    const r = rig({ setup: (root) => makeSkill(join(root, ".claude", "skills"), "p", { frontmatter: "name: p\ndescription: d" }), allow: { p: ["bash:git add"] } })
    r.sessions.save(session(r.root, "s7", { activeSkills: ["p"] }))
    await r.c.start()
    await r.c.resume("s7")
    expect(r.active()).toEqual(["p"])
    expect(r.policy().activeSkillRules).toEqual({})
    await r.c.exit()
  })

  test("a model without a key, without consent or not allowed by the privacy level is not pinned: one warning line each, saying what stays in use", async () => {
    const auto = "automatic routing chooses the model"
    const cases: { name: string; pin: string; s?: Partial<Session>; o: Parameters<typeof rig>[0]; warn: string }[] = [
      { name: "no key", pin: "nvidia:some-model", o: {}, warn: `The resumed session's model nvidia:some-model is not available in this run (no key, or the provider is off), so it was not pinned (${auto}).` },
      { name: "no consent", pin: `openrouter:${PARTICLE}`, o: { consent: {} }, warn: `No consent for openrouter is recorded, so the resumed session's model openrouter:${PARTICLE} was not pinned (${auto}); /model openrouter:${PARTICLE} asks for it.` },
      { name: "consent no", pin: `openrouter:${PARTICLE}`, o: { consent: { openrouter: false } }, warn: `openrouter is excluded (consent: no), so the resumed session's model openrouter:${PARTICLE} was not pinned (${auto}); /privacy consent openrouter on gives it later.` },
      { name: "local level", pin: `openrouter:${PARTICLE}`, o: { level: "local" }, warn: `The resumed session's model openrouter:${PARTICLE} is not allowed at the local privacy level of this project, so it was not pinned (the local engine answers).` },
      {
        name: "no-train level, a model that trains",
        pin: "nvidia:some-model",
        o: { level: "no-train", keys: { OPENROUTER_API_KEY: OR_KEY, NVIDIA_API_KEY: "n".repeat(40) } },
        warn: `The resumed session's model nvidia:some-model is not allowed at the no-train privacy level of this project, so it was not pinned (${auto}).`,
      },
      {
        name: "recorded at no-train, project now any",
        pin: `openrouter:${PARTICLE}`,
        s: { privacy: "no-train" },
        o: {},
        warn: `The resumed session was recorded at the no-train privacy level, which does not allow its model openrouter:${PARTICLE}, so it was not pinned again automatically; ${auto} at the project's any level (/model openrouter:${PARTICLE} pins it).`,
      },
      {
        name: "recorded at local, project now any",
        pin: `openrouter:${PARTICLE}`,
        s: { privacy: "local" },
        o: {},
        warn: `The resumed session was recorded at the local privacy level, which does not allow its model openrouter:${PARTICLE}, so it was not pinned again automatically; ${auto} at the project's any level (/model openrouter:${PARTICLE} pins it).`,
      },
      { name: "local engine off", pin: "local", o: { start: "never" }, warn: `The resumed session was pinned to the local engine, which is off in this run (engine.start "never"), so it was not pinned (${auto}); /model local loads it.` },
    ]
    for (const k of cases) {
      const r = rig(k.o)
      r.sessions.save(session(r.root, "s3", { pin: k.pin, ...k.s }))
      await r.c.start()
      const before = r.warnings().length
      await r.c.resume("s3")
      expect([k.name, r.c.router!.pin]).toEqual([k.name, null])
      expect([k.name, r.warnings().slice(before)]).toEqual([k.name, [k.warn]])
      expect(r.notices().at(-1)!.text).toBe("Resumed session s3.")
      await r.c.exit()
    }
  })

  test("a pin that is not restored leaves the current pin in use, and the warning says so", async () => {
    const r = rig({ consent: { openrouter: true } })
    r.sessions.save(session(r.root, "s8", { pin: "nvidia:some-model" }))
    await r.c.start()
    await r.c.command("model", `openrouter:${PARTICLE}`)
    const before = r.warnings().length
    await r.c.resume("s8")
    expect(r.c.router!.pin).toBe(`openrouter:${PARTICLE}`)
    expect(r.warnings().slice(before)).toEqual([`The resumed session's model nvidia:some-model is not available in this run (no key, or the provider is off), so it was not pinned (openrouter:${PARTICLE} stays pinned).`])
    await r.c.exit()
  })

  test("the local pin comes back when the local engine can be used: with the cloud session active, the next message goes to the local engine", async () => {
    const r = rig({ engine: [reply({ think: "t", text: "Local answer." })] })
    r.sessions.save(session(r.root, "s4", { pin: "local" }))
    await r.c.start()
    // sin motor cargado (perezoso) la sesión activa es la de la nube
    expect(r.c.agent!.session.id).toBe("cloud")
    const before = r.warnings().length
    await r.c.resume("s4")
    expect(r.c.router!.pin).toBe("local")
    expect(r.warnings().slice(before)).toEqual([])
    r.c.submit("otra")
    await r.answered("Local answer.")
    expect(r.c.agent!.session).toBe(r.c.agent!.local)
    expect(r.chats()).toEqual([])
    await r.c.exit()
  })

  test("if the conversation cannot be read, the session's pin, skills and skills.allow are undone", async () => {
    const skills = tempDir()
    makeSkill(skills, "p", { frontmatter: "name: p\ndescription: d" })
    // con el motor cargado al arrancar, la sesión activa es la local: el pin de la nube la cambiaría
    const r = rig({ skillsDir: skills, allow: { p: ["bash:git add"] }, start: "eager" })
    r.sessions.save(session(r.root, "s9", { pin: `openrouter:${PARTICLE}`, activeSkills: ["p"] }))
    await r.c.start()
    const agent = r.c.agent!
    const was = agent.session
    expect(was).toBe(agent.local)
    const header = () => ({ route: r.store.getState().route, privacy: r.store.getState().privacy })
    const before = header()
    agent.restore = async () => {
      throw new Error("disk on fire")
    }
    await r.c.resume("s9")
    expect(r.warnings().at(-1)).toBe("Could not resume: disk on fire")
    expect(r.c.router!.pin).toBeNull()
    expect(agent.session).toBe(was)
    // la cabecera vuelve a decir el modelo y quién ve los datos de antes (no el pin deshecho)
    expect(header()).toEqual(before)
    expect(r.active()).toEqual([])
    expect(r.policy().activeSkillRules).toEqual({})
    await r.c.exit()
  })

  test("old sessions resume as before: a version 1 file and a version 2 file without pin and skills give no warnings, and the current pin stays", async () => {
    const r = rig()
    const v1 = { version: 1, id: "s5", title: "old", cwd: r.root, createdAt: "2026-11-29T10:00:00.000Z", updatedAt: "2026-11-29T10:00:00.000Z", think: true, turns: 1, messages: MSGS }
    const { pin: _pin, activeSkills: _skills, ...bare } = { ...session(r.root, "s6"), pin: null, activeSkills: [] }
    mkdirSync(r.sessions.dir, { recursive: true })
    writeFileSync(join(r.sessions.dir, "s5.json"), JSON.stringify(v1))
    writeFileSync(join(r.sessions.dir, "s6.json"), JSON.stringify(bare))
    await r.c.start()
    await r.c.command("model", `openrouter:${PARTICLE}`)
    for (const id of ["s5", "s6"]) {
      const before = r.warnings().length
      await r.c.resume(id)
      expect([id, r.c.router!.pin]).toEqual([id, `openrouter:${PARTICLE}`])
      expect(r.active()).toEqual([])
      expect([id, r.warnings().slice(before)]).toEqual([id, []])
      expect(r.notices().at(-1)!.text).toBe(`Resumed session ${id}.`)
    }
    await r.c.exit()
  })
})
