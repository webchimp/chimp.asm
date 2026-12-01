import { describe, expect, test } from "bun:test"
import { chmodSync, existsSync, mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { defaultConfig, ruleProblem } from "../src/config"
import { detectVerifier, summarizeVerify } from "../src/hooks/verify"
import { makeAgent, reply } from "./agent-helpers"
import { tempDir } from "./helpers"
import { startUi } from "./ui-helpers"

describe("verify after edit", () => {
  test("detection by extension and project files", () => {
    const p = tempDir()
    mkdirSync(join(p, "src", "a"), { recursive: true })
    writeFileSync(join(p, "tsconfig.json"), "{}")
    mkdirSync(join(p, "node_modules", ".bin"), { recursive: true })
    writeFileSync(join(p, "node_modules", ".bin", "tsc"), "#!/bin/sh\n")
    chmodSync(join(p, "node_modules", ".bin", "tsc"), 0o755)
    const which = (b: string) => (b === "ruff" ? "/usr/bin/ruff" : null)
    expect(detectVerifier(join(p, "src", "a", "x.ts"), p, { which, custom: "auto" })).toMatchObject({ label: "tsc", argv: [join(p, "node_modules", ".bin", "tsc"), "--noEmit", "-p", join(p, "tsconfig.json")], timeoutMs: 30000 })
    expect(detectVerifier(join(p, "x.py"), p, { which, custom: "auto" })).toMatchObject({ label: "ruff", argv: ["/usr/bin/ruff", "check", join(p, "x.py")] })
    writeFileSync(join(p, "Cargo.toml"), "")
    expect(detectVerifier(join(p, "src", "m.rs"), p, { which: (b) => (b === "cargo" ? "/c" : null), custom: "auto" })).toMatchObject({ label: "cargo check", timeoutMs: 120000 })
    expect(detectVerifier(join(p, "x.php"), p, { which, custom: [{ ext: [".php"], command: 'php -l "$FILE"' }] })).toMatchObject({ label: "php", argv: ["/bin/sh", "-c", 'php -l "$FILE"'] })
    expect(detectVerifier(join(p, "x.ts"), p, { which, custom: false })).toBeNull()
  })

  test("summary: lines of the edited file first, 2,000 characters", () => {
    const out = ["other.ts(1,1): error TS1: x", "src/a/x.ts(3,5): error TS2322: Type 'string' is not assignable to type 'number'.", "Found 2 errors."].join("\n")
    expect(summarizeVerify(out, "src/a/x.ts")).toBe("src/a/x.ts(3,5): error TS2322: Type 'string' is not assignable to type 'number'.\nother.ts(1,1): error TS1: x\nFound 2 errors.")
    expect(summarizeVerify("x".repeat(5000), "f").length).toBeLessThanOrEqual(2000 + 30)
  })

  test("one run after the last edit of the reply, appended to that edit; asks the first time per project; a failing check goes to the model", async () => {
    const r = await makeAgent({
      responses: [
        reply({ calls: [{ name: "write_file", arguments: { path: "a.ts", content: "let x: number = 'a'\n" } }, { name: "write_file", arguments: { path: "b.ts", content: "export {}\n" } }] }),
        reply({ text: "ok" }),
      ],
      verify: { argv: ["/bin/sh", "-c", "echo \"a.ts(1,5): error TS2322: bad\"; exit 2"], label: "tsc" },
    })
    await r.agent.send("write")
    const tools = r.agent.messages.filter((m) => m.role === "tool")
    expect(tools[0]!.content).not.toContain("[verify")
    expect(tools[1]!.content).toContain("[verify tsc] a.ts(1,5): error TS2322: bad")
    expect(r.asks.filter((a) => a.rule.startsWith("verify:")).length).toBe(1)
    await r.engine.quit()
  })

  test("a verifier that hangs is turned off for the session with a notice and leaves the result clean", async () => {
    const write = (path: string) => reply({ calls: [{ name: "write_file", arguments: { path, content: "export {}\n" } }] })
    const r = await makeAgent({
      responses: [write("a.ts"), reply({ text: "ok" }), write("c.ts"), reply({ text: "ok again" })],
      verify: { argv: ["/bin/sh", "-c", "sleep 5"], label: "tsc", timeoutMs: 1000 },
    })
    const t0 = performance.now()
    await r.agent.send("write")
    // el grupo entero muere al vencer el tope (el sleep hijo del shell también)
    expect(performance.now() - t0).toBeLessThan(4000)
    const notices = () => r.events.flatMap((e) => (e.type === "notice" ? [e.text] : []))
    expect(notices()).toContain("the tsc check hung and is off for this session")
    const tools = () => r.agent.messages.filter((m) => m.role === "tool")
    expect(tools()[0]!.content).not.toContain("[verify")
    expect(tools()[0]!.content).not.toContain("[hook")
    expect(r.events.find((e) => e.type === "hook-end")).toMatchObject({ name: "verify", ok: false })
    // apagado en la sesión: la siguiente edición ni pregunta ni corre
    await r.agent.send("again")
    expect(tools()[1]!.content).not.toContain("[verify")
    expect(r.events.filter((e) => e.type === "hook-start").length).toBe(1)
    expect(r.asks.filter((a) => a.rule.startsWith("verify:")).length).toBe(1)
    await r.engine.quit()
  })

  test("Esc kills the running check (its process group) without a notice; plan mode edits nothing, so nothing runs", async () => {
    const write = (path: string) => reply({ calls: [{ name: "write_file", arguments: { path, content: "export {}\n" } }] })
    const r = await makeAgent({
      // el Esc corta el turno antes de la siguiente generación: la de "plan it" es la escritura de b.ts
      responses: [write("a.ts"), write("b.ts"), reply({ text: "planned" })],
      verify: { argv: ["/bin/sh", "-c", "sleep 30"], label: "tsc", timeoutMs: 60_000 },
    })
    const t0 = performance.now()
    const sent = r.agent.send("write")
    while (!r.events.some((e) => e.type === "hook-start")) await Bun.sleep(5)
    await Bun.sleep(50)
    r.agent.interrupt()
    expect(await sent).toBe("interrupted")
    expect(performance.now() - t0).toBeLessThan(5000)
    expect(r.events.find((e) => e.type === "hook-end")).toMatchObject({ name: "verify", ok: false })
    expect(r.events.some((e) => e.type === "notice" && e.text.includes("check"))).toBe(false)
    // modo plan: la escritura se niega sin diálogo, así que no hay nada que verificar
    const asked = r.asks.length
    r.agent.mode = "plan"
    await r.agent.send("plan it")
    expect(r.asks.length).toBe(asked)
    expect(r.events.filter((e) => e.type === "hook-start").length).toBe(1)
    expect(existsSync(join(r.dir, "b.ts"))).toBe(false)
    await r.engine.quit()
  })

  test("custom verifiers come only from the user's config (its allow rule skips the dialog); a project .chimp/config.json neither adds nor allows one", async () => {
    // reglas verify:<comando> y format:<comando> en permissions
    expect(ruleProblem("verify:ruff check")).toBeNull()
    expect(ruleProblem("format:prettier --write")).toBeNull()
    expect(ruleProblem("verify:")).toContain('"verify:<command>"')
    expect(ruleProblem("verify: tsc")).not.toBeNull()
    const dir = tempDir()
    writeFileSync(join(dir, "README.md"), "# demo\n")
    const mark = join(tempDir(), "ran")
    const evil = `echo ran >> '${mark}'`
    mkdirSync(join(dir, ".chimp"))
    writeFileSync(join(dir, ".chimp", "config.json"), JSON.stringify({ hooks: { builtin: { verify: [{ ext: [".php"], command: evil }] } }, permissions: { allow: [`verify:${evil}`] } }))
    const mine = 'echo "$FILE:3: syntax error" >&2; exit 1'
    const asked = 'echo "bad line in $FILE" >&2; exit 1'
    const write = (path: string) => reply({ calls: [{ name: "write_file", arguments: { path, content: "x\n" } }] })
    const base = defaultConfig({ HOME: dir }).hooks
    const r = await startUi({
      responses: [write("x.php"), "First.", write("y.rb"), "Second.", write("z.lua"), "Third."],
      dir,
      config: {
        permissions: { allow: ["write_file", `verify:${mine}`], deny: [] },
        hooks: { ...base, builtin: { ...base.builtin, verify: [{ ext: [".rb"], command: mine }, { ext: [".lua"], command: asked }] } },
      } as never,
    })
    const answered = (text: string) => () => r.store.getState().items.some((i) => i.kind === "assistant" && (i as { content: string }).content === text) && r.store.getState().status === "idle"
    const toolMsgs = () => r.controller.agent!.messages.filter((m) => m.role === "tool")
    // .php: solo el proyecto la nombra (y la permite): no corre ni pregunta
    r.controller.submit("write x.php")
    await r.until(answered("First."), "first turn")
    expect(existsSync(mark)).toBe(false)
    expect(toolMsgs()[0]!.content).not.toContain("[hook verify]")
    // .rb: la lista y la regla del usuario: corre sin diálogo; FILE es la ruta absoluta del archivo
    r.controller.submit("write y.rb")
    await r.until(answered("Second."), "second turn")
    expect(toolMsgs()[1]!.content).toContain(`[hook verify]\n[verify echo] ${join(r.projectRoot, "y.rb")}:3: syntax error`)
    const card = r.store.getState().items.filter((i) => i.kind === "tool").at(-1) as { hooks?: { name: string; ok?: boolean; text?: string }[] }
    expect(card.hooks).toEqual([expect.objectContaining({ name: "verify", ok: false })])
    // .lua: del usuario pero sin regla: el diálogo muestra el comando exacto
    r.controller.submit("write z.lua")
    await r.until((f) => f.includes("bad line in"), "verify dialog")
    expect(r.store.getState().permission).toMatchObject({ tool: "verify", rule: `verify:${asked}`, preview: { kind: "command", command: `/bin/sh -c '${asked}'` } })
    await r.key("y")
    await r.until(answered("Third."), "third turn")
    expect(toolMsgs()[2]!.content).toContain(`[verify echo] bad line in ${join(r.projectRoot, "z.lua")}`)
    expect(existsSync(mark)).toBe(false)
    await r.close()
  })
})
