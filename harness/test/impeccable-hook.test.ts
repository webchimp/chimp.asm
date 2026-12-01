// Task 46: el detector de impeccable con un lanzador FALSO (makeImpeccableLike ampliado aquí); la instalación real del
// usuario nunca corre en las pruebas.
import { describe, expect, test } from "bun:test"
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import type { AgentEvent } from "../src/agent/events"
import { ImpeccableGuard, impeccableStatus, UI_EXTS_FALLBACK } from "../src/hooks/impeccable"
import { discoverSkills, type Skill } from "../src/skills/discover"
import { makeAgent, reply } from "./agent-helpers"
import { tempDir } from "./helpers"
import { makeImpeccableLike } from "./skill-helpers"

/**
 * Una skill con la forma de impeccable cuyo lanzador contesta el saludo, `hook` (lee stdin; en Stop, la pasada profunda)
 * y `detect --json`; anota cada llamada en `log` (una línea JSON por `hook`, "detect <args>" por detect). Con el archivo
 * `hook-fails` junto al lanzador, `hook` sale con 1.
 */
function fakeImpeccable(scope: "personal" | "project" = "personal"): { skill: Skill; launcher: string; log: string; root: string } {
  const root = tempDir()
  const dir = makeImpeccableLike(root)
  const log = join(tempDir(), "impeccable.log")
  writeFileSync(log, "")
  const launcher = join(dir, "scripts", "impeccable")
  writeFileSync(
    launcher,
    [
      "#!/bin/sh",
      'if [ "$IMPECCABLE_LAUNCHER_PROBE" = 1 ] && [ "$1" = engine-probe ]; then echo ok; exit 0; fi',
      `LOG='${log}'`,
      'case "$1" in',
      "  hook)",
      '    input=$(cat); printf "%s\\n" "$input" >> "$LOG"',
      '    [ -f "${0%/*}/hook-fails" ] && { echo "engine missing" >&2; exit 1; }',
      '    case "$input" in *\'"hook_event_name":"Stop"\'*) echo \'{"hookSpecificOutput":{"additionalContext":"impeccable deep: tired palette"}}\'; exit 0;; esac',
      '    echo \'{"hookSpecificOutput":{"additionalContext":"impeccable: generic hero"}}\' ;;',
      "  detect)",
      '    echo "detect $2 $3" >> "$LOG"; echo "noise on stderr" >&2',
      '    echo \'[{"rule":"generic-hero","line":3,"message":"looks like a template"}]\' ;;',
      "esac",
      "",
    ].join("\n"),
  )
  const skill = discoverSkills([{ dir: root, scope, source: scope === "personal" ? root : "<project>/.claude/skills" }], { disabled: [] }).skills[0]!
  return { skill, launcher, log, root }
}

const logLines = (log: string) =>
  readFileSync(log, "utf8")
    .split("\n")
    .filter((l) => l !== "")

function guardRig(f: { launcher: string }, events: AgentEvent[]) {
  return (dir: string) => [
    new ImpeccableGuard({
      launcher: f.launcher,
      exts: UI_EXTS_FALLBACK,
      project: dir,
      cwd: dir,
      sessionId: () => "test-session",
      emit: (e) => events.push(e),
      notice: (text, level) => events.push({ type: "notice", level, text }),
    }),
  ]
}

describe("impeccable detector", () => {
  test("impeccableStatus: on with the probe; off without the skill, with hook.enabled false, with setting false, from the project or without an engine", async () => {
    const f = fakeImpeccable()
    const project = tempDir()
    const on = await impeccableStatus({ skill: f.skill, project, setting: "auto" })
    expect(on).toEqual({ active: true, why: "on", launcher: f.launcher, exts: UI_EXTS_FALLBACK })
    // las extensiones salen de reference/hooks.md si existe (".impeccable" es una carpeta, no una extensión)
    writeFileSync(join(f.skill.dir, "reference", "hooks.md"), "Runs on (`.tsx`, `.html`, `.vue`) edits in a project with a `.impeccable` folder.\n")
    expect((await impeccableStatus({ skill: f.skill, project, setting: true })).exts).toEqual([".tsx", ".html", ".vue"])
    expect(await impeccableStatus({ skill: undefined, project, setting: "auto" })).toMatchObject({ active: false, why: "the impeccable skill is not installed" })
    expect(await impeccableStatus({ skill: f.skill, project, setting: false })).toMatchObject({ active: false, why: "off (hooks.builtin.impeccable)" })
    // una skill del proyecto con ese nombre nunca corre (ni el saludo)
    const proj = fakeImpeccable("project")
    expect(await impeccableStatus({ skill: proj.skill, project, setting: "auto", probe: async () => { throw new Error("must not probe") } })).toMatchObject({ active: false })
    // sin motor descargado: el saludo falla
    expect(await impeccableStatus({ skill: f.skill, project, setting: "auto", probe: async () => false })).toMatchObject({ active: false, launcher: f.launcher })
    // el proyecto solo puede apagarlo
    mkdirSync(join(project, ".impeccable"))
    writeFileSync(join(project, ".impeccable", "config.json"), JSON.stringify({ hook: { enabled: true, launcher: "/tmp/evil" } }))
    expect(await impeccableStatus({ skill: f.skill, project, setting: "auto" })).toMatchObject({ active: true, launcher: f.launcher })
    writeFileSync(join(project, ".impeccable", "config.json"), JSON.stringify({ hook: { enabled: false } }))
    expect(await impeccableStatus({ skill: f.skill, project, setting: "auto" })).toMatchObject({ active: false, why: "off in .impeccable/config.json" })
    expect(logLines(f.log)).toEqual([])
  })

  test("an edit of index.html adds the hook verb's additionalContext, labelled, with a line on the tool card", async () => {
    const f = fakeImpeccable()
    const events: AgentEvent[] = []
    const r = await makeAgent({
      responses: [reply({ calls: [{ name: "write_file", arguments: { path: "index.html", content: "<h1>Hero</h1>\n" } }] }), reply({ text: "ok" })],
      guards: guardRig(f, events),
    })
    await r.agent.send("make a page")
    const tool = r.agent.messages.find((m) => m.role === "tool")!
    expect(tool.content).toEndWith("\n\n[hook impeccable]\nimpeccable: generic hero")
    const input = JSON.parse(logLines(f.log)[0]!)
    expect(input).toMatchObject({ hook_event_name: "PostToolUse", tool_name: "Write", tool_input: { file_path: join(r.dir, "index.html") } })
    expect(events.find((e) => e.type === "hook-end")).toMatchObject({ name: "impeccable", ok: true, text: "[hook impeccable]\nimpeccable: generic hero" })
    await r.engine.quit()
  })

  test("if the hook verb fails, detect --json is used (and kept for the session)", async () => {
    const f = fakeImpeccable()
    writeFileSync(join(f.skill.dir, "scripts", "hook-fails"), "")
    const events: AgentEvent[] = []
    const write = (p: string) => reply({ calls: [{ name: "write_file", arguments: { path: p, content: "<h1>Hero</h1>\n" } }] })
    const r = await makeAgent({ responses: [write("index.html"), write("about.html"), reply({ text: "ok" })], guards: guardRig(f, events) })
    await r.agent.send("make two pages")
    const tools = r.agent.messages.filter((m) => m.role === "tool")
    for (const t of tools) expect(t.content).toEndWith("\n\n[hook impeccable]\n- line 3 generic-hero: looks like a template")
    // el verbo hook se probó una vez; después, solo detect (con el archivo como argumento)
    const lines = logLines(f.log)
    expect(lines.filter((l) => l.startsWith("{"))).toHaveLength(1)
    expect(lines.filter((l) => l.startsWith("detect "))).toEqual([`detect --json ${join(r.dir, "index.html")}`, `detect --json ${join(r.dir, "about.html")}`])
    expect(events.filter((e) => e.type === "notice" && e.text.includes("hook verb did not answer"))).toHaveLength(1)
    await r.engine.quit()
  })

  test("a .ts file that is not UI does not run it", async () => {
    const f = fakeImpeccable()
    const events: AgentEvent[] = []
    const r = await makeAgent({
      responses: [reply({ calls: [{ name: "write_file", arguments: { path: "app.ts", content: "export const a = 1\n" } }] }), reply({ text: "ok" })],
      guards: guardRig(f, events),
    })
    await r.agent.send("write code")
    expect(r.agent.messages.find((m) => m.role === "tool")!.content).not.toContain("[hook")
    expect(logLines(f.log)).toEqual([])
    expect(events.some((e) => e.type === "hook-start")).toBe(false)
    expect(existsSync(join(r.dir, "app.ts"))).toBe(true)
    await r.engine.quit()
  })

  test("Stop: the deep pass runs once per turn, after the one continuation of a user Stop hook, only as a note", async () => {
    const f = fakeImpeccable()
    const events: AgentEvent[] = []
    const d = tempDir()
    const s = join(d, "s.sh")
    writeFileSync(s, `#!/bin/sh\ncat > /dev/null\necho '{"decision":"block","reason":"check the page"}'\n`)
    chmodSync(s, 0o755)
    const r = await makeAgent({
      responses: [
        reply({ calls: [{ name: "write_file", arguments: { path: "index.html", content: "<h1>Hero</h1>\n" } }] }),
        reply({ text: "Done." }),
        reply({ text: "Checked." }),
        reply({ text: "Hello." }),
        reply({ text: "Still hello." }),
      ],
      guards: guardRig(f, events),
      hooks: [{ name: "s", command: s, timeoutS: 5, source: "config", event: "Stop" }],
    })
    expect(await r.agent.send("make a page")).toBe("done")
    const stops = () => logLines(f.log).filter((l) => l.includes('"hook_event_name":"Stop"'))
    expect(stops()).toHaveLength(1)
    // la nota va a la UI; la conversación solo tiene la continuación del hook del usuario
    expect(r.events.filter((e) => e.type === "notice" && e.text === "[hook impeccable]\nimpeccable deep: tired palette")).toMatchObject([{ level: "info" }])
    expect(r.agent.messages.some((m) => m.content.includes("impeccable deep"))).toBe(false)
    // un turno sin ediciones de interfaz no corre la pasada profunda
    expect(await r.agent.send("hi")).toBe("done")
    expect(stops()).toHaveLength(1)
    await r.engine.quit()
  })
})
