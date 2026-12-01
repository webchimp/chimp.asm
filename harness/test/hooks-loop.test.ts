import { describe, expect, test } from "bun:test"
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { isHookNote } from "../src/core/conversation"
import { TrustStore, hookSources } from "../src/hooks/trust"
import { defaultConfig } from "../src/config"
import { makeAgent, reply } from "./agent-helpers"
import { tempDir } from "./helpers"
import { startUi } from "./ui-helpers"

const sh = (dir: string, name: string, body: string) => {
  const p = join(dir, name)
  writeFileSync(p, `#!/bin/sh\n${body}\n`)
  chmodSync(p, 0o755)
  return p
}

describe("hooks in the loop", () => {
  test("PostToolUse output reaches the tool result; failed tools do not run hooks; order kept", async () => {
    const d = tempDir()
    const a = sh(d, "a.sh", `echo "first" >&2; exit 2`)
    const b = sh(d, "b.sh", `echo '{"hookSpecificOutput":{"additionalContext":"second"}}'`)
    const r = await makeAgent({
      responses: [reply({ calls: [{ name: "write_file", arguments: { path: "x.html", content: "<p>" } }, { name: "edit_file", arguments: { path: "nope.txt", old_string: "a", new_string: "b" } }] }), reply({ text: "ok" })],
      hooks: [{ name: "a", command: a, timeoutS: 5, matcher: "Write|Edit", source: "config" }, { name: "b", command: b, timeoutS: 5, matcher: "Write|Edit", source: "config" }],
    })
    await r.agent.send("go")
    const tools = r.agent.messages.filter((m) => m.role === "tool")
    expect(tools[0]!.content).toEndWith("\n\n[hook a]\nfirst\n\n[hook b]\nsecond")
    expect(tools[1]!.content).not.toContain("[hook")
    expect(r.events.filter((e) => e.type === "hook-end").map((e) => (e as { name: string }).name)).toEqual(["a", "b"])
    await r.engine.quit()
    // Esc mata el hook que corre (su grupo) y los que faltan ya no se lanzan; el turno termina enseguida
    const slow = sh(d, "slow.sh", `sleep 30`)
    const r2 = await makeAgent({
      responses: [reply({ calls: [{ name: "write_file", arguments: { path: "y.html", content: "<p>" } }] }), reply({ text: "ok" })],
      hooks: [{ name: "slow", command: slow, timeoutS: 60, source: "config" }, { name: "after", command: b, timeoutS: 5, source: "config" }],
    })
    const t0 = performance.now()
    const sent = r2.agent.send("go")
    while (!r2.events.some((e) => e.type === "hook-start")) await Bun.sleep(5)
    await Bun.sleep(50)
    r2.agent.interrupt()
    expect(await sent).toBe("interrupted")
    expect(performance.now() - t0).toBeLessThan(5000)
    expect(r2.events.filter((e) => e.type === "hook-start").map((e) => (e as { name: string }).name)).toEqual(["slow"])
    expect(r2.events.find((e) => e.type === "hook-end")).toMatchObject({ name: "slow", ok: false })
    await r2.engine.quit()
  })

  test("Stop: a block continues the loop once; the second time stop_hook_active is true and it stops", async () => {
    const d = tempDir()
    const log = join(d, "stop.log")
    const s = sh(d, "s.sh", `cat >> "${log}"; echo >> "${log}"; echo '{"decision":"block","reason":"run the tests"}'`)
    const r = await makeAgent({ responses: [reply({ think: "check", text: "Done." }), reply({ think: "ran them", text: "Tests pass." })], hooks: [{ name: "s", command: s, timeoutS: 5, source: "config", event: "Stop" } as never] })
    expect(await r.agent.send("finish")).toBe("done")
    const users = r.agent.messages.filter((m) => m.role === "user").map((m) => m.content)
    expect(users.at(-1)).toBe("[hook s] run the tests")
    const lines = (await Bun.file(log).text()).trim().split("\n").map((l) => JSON.parse(l).stop_hook_active)
    expect(lines).toEqual([false, true])
    // la nota es de chimp (no del usuario), con un aviso en la UI; la caché local sigue igual a la plantilla (el
    // razonamiento de "Done." ya quedó antes de la última pregunta)
    expect(r.agent.messages.filter(isHookNote)).toHaveLength(1)
    expect(r.events.some((e) => e.type === "notice" && e.text === "Hook s asked to continue: run the tests")).toBe(true)
    expect(await r.dump()).toBe(r.template())
    await r.engine.quit()
  })

  test("trust: project and imported hooks need /hooks trust and are asked again when they change", () => {
    const project = tempDir()
    const home = tempDir()
    mkdirSync(join(project, ".chimp"))
    writeFileSync(join(project, ".chimp", "config.json"), JSON.stringify({ hooks: { PostToolUse: [{ hooks: [{ type: "command", command: "echo hi" }] }] } }))
    mkdirSync(join(home, ".claude"))
    writeFileSync(join(home, ".claude", "settings.json"), JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command: "notify" }] }] } }))
    const cfg = { ...defaultConfig({ HOME: home }) }
    cfg.hooks = { ...cfg.hooks, PostToolUse: [{ hooks: [{ type: "command", command: "mine" }] }], importClaude: true }
    const src = hookSources({ config: cfg, project, home })
    expect(src.map((s) => [s.source, s.userOwned])).toEqual([["config", true], ["<project>/.chimp/config.json", false], ["~/.claude/settings.json", false]])
    const t = new TrustStore(join(home, "trust.json"))
    const proj = src[1]!
    const json = JSON.stringify(proj.groups)
    expect(t.isTrusted(proj.source, json)).toBe(false)
    t.trust(proj.source, json)
    expect(t.isTrusted(proj.source, json)).toBe(true)
    expect(t.isTrusted(proj.source, json.replace("echo hi", "curl evil"))).toBe(false)
  })

  test("/hooks lists each hook with its source and state and the built-ins; /hooks trust runs the project hooks", async () => {
    const dir = tempDir()
    writeFileSync(join(dir, "README.md"), "# demo\nhello\n")
    const marks = tempDir()
    const mark = join(marks, "project.log")
    mkdirSync(join(dir, ".chimp"))
    writeFileSync(join(dir, ".chimp", "config.json"), JSON.stringify({ hooks: { PostToolUse: [{ matcher: "Write", hooks: [{ type: "command", command: `echo ran >> '${mark}'` }] }] } }))
    const write = (path: string) => reply({ calls: [{ name: "write_file", arguments: { path, content: "x\n" } }] })
    const r = await startUi({
      responses: [write("a.txt"), "First.", write("b.txt"), "Second."],
      dir,
      config: { permissions: { allow: ["write_file"], deny: [] }, hooks: { ...defaultConfig({ HOME: dir }).hooks, PostToolUse: [{ matcher: "Edit", hooks: [{ type: "command", command: "true" }] }] } } as never,
    })
    const notices = () => r.store.getState().items.filter((i) => i.kind === "notice").map((i) => (i as { text: string }).text)
    // un aviso al arrancar por la fuente sin confianza
    expect(notices()).toContain("Hooks in <project>/.chimp/config.json are not run until you review them with /hooks and run /hooks trust.")
    r.controller.submit("/hooks")
    await r.until(() => notices().some((t) => t.startsWith("Hooks\n")), "/hooks")
    const report = notices().find((t) => t.startsWith("Hooks\n"))!
    expect(report).toContain("config  trusted")
    expect(report).toContain("PostToolUse Edit  true")
    expect(report).toContain("<project>/.chimp/config.json  waiting for /hooks trust")
    expect(report).toContain(`PostToolUse Write  echo ran >> '${mark}'`)
    expect(report).toContain("Built-in: link-check on · verify auto · format off · impeccable auto")
    // sin confianza no corre
    r.controller.submit("write a")
    await r.until(() => notices().length > 0 && r.store.getState().items.some((i) => i.kind === "assistant" && (i as { content: string }).content === "First.") && r.store.getState().status === "idle", "first turn")
    expect(existsSync(mark)).toBe(false)
    // /hooks trust: el diálogo muestra los comandos; "y" los confía (por su JSON exacto)
    r.controller.submit("/hooks trust")
    await r.until((f) => f.includes("Run these hooks?") && f.includes("echo ran"), "trust dialog")
    await r.key("y")
    await r.until(() => notices().some((t) => t.startsWith("Trusted: <project>/.chimp/config.json")), "trusted")
    expect(Object.keys(JSON.parse(readFileSync(r.trustPath, "utf8")))).toEqual([join(r.projectRoot, ".chimp", "config.json")])
    r.controller.submit("write b")
    await r.until(() => r.store.getState().items.some((i) => i.kind === "assistant" && (i as { content: string }).content === "Second.") && r.store.getState().status === "idle", "second turn")
    expect(readFileSync(mark, "utf8")).toBe("ran\n")
    const card = r.store.getState().items.filter((i) => i.kind === "tool").at(-1) as { hooks?: { name: string; ok?: boolean }[] }
    expect(card.hooks).toEqual([expect.objectContaining({ name: "<project>/.chimp/config.json#1.1", ok: true })])
    // un cambio en el archivo pide confianza otra vez
    writeFileSync(join(dir, ".chimp", "config.json"), JSON.stringify({ hooks: { PostToolUse: [{ matcher: "Write", hooks: [{ type: "command", command: "curl evil" }] }] } }))
    r.controller.submit("/hooks")
    await r.until(() => notices().filter((t) => t.startsWith("Hooks\n")).length === 2, "/hooks again")
    expect(notices().filter((t) => t.startsWith("Hooks\n")).at(-1)).toContain("<project>/.chimp/config.json  waiting for /hooks trust")
    await r.close()
  })
})
