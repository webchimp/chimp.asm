import { describe, expect, test } from "bun:test"
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { hookInput, pathGlob, toolInput } from "../src/hooks/format"
import { hookEnv, matches, runHook, specsFrom, type HookSpec } from "../src/hooks/runner"
import { tempDir } from "./helpers"

const script = (dir: string, name: string, body: string) => {
  const p = join(dir, name)
  writeFileSync(p, `#!/bin/sh\n${body}\n`)
  chmodSync(p, 0o755)
  return p
}
const spec = (command: string, o: Partial<HookSpec> = {}): HookSpec => ({ name: "t", command, timeoutS: 5, source: "config", ...o })

describe("hooks in the Claude Code format", () => {
  test("stdin carries the Claude Code input; tool names and paths are matched both ways", async () => {
    const d = tempDir()
    const out = join(d, "in.json")
    const s = script(d, "cat.sh", `cat > "${out}"`)
    const input = hookInput({ sessionId: "s1", cwd: d, event: "PostToolUse", tool: { name: "write_file", args: toolInput("write_file", { path: "a.html", content: "<p>" }, d), ok: true, output: "x".repeat(10000) } })
    await runHook(spec(s), input, { cwd: d, env: hookEnv({ project: d, file: join(d, "a.html") }) })
    const got = JSON.parse(readFileSync(out, "utf8"))
    expect(got).toMatchObject({ session_id: "s1", cwd: d, hook_event_name: "PostToolUse", tool_name: "Write", tool_input: { file_path: join(d, "a.html"), content: "<p>" }, tool_response: { success: true } })
    expect(got.tool_response.output.length).toBe(8192)
    expect(matches(spec("x", { matcher: "Write|Edit" }), "write_file", ["a.html"])).toBe(true)
    expect(matches(spec("x", { matcher: "edit_file" }), "edit_file", [])).toBe(true)
    expect(matches(spec("x", { matcher: "Bash" }), "write_file", [])).toBe(false)
    expect(matches(spec("x", { paths: ["**/*.css"] }), "write_file", ["site/a.css"])).toBe(true)
    expect(matches(spec("x", { paths: ["**/*.css"] }), "write_file", ["a.html"])).toBe(false)
    expect(pathGlob("**/*.html").test("index.html")).toBe(true)
  })

  test("exit 0 with JSON, exit 2, other codes, timeout", async () => {
    const d = tempDir()
    const ctx = { cwd: d, env: hookEnv({ project: d }) }
    expect(await runHook(spec(script(d, "a.sh", `echo '{"hookSpecificOutput":{"additionalContext":"fix the alt text"},"systemMessage":"checked"}'`)), {}, ctx)).toMatchObject({ ok: true, toModel: "[hook t]\nfix the alt text", toUser: "checked" })
    expect(await runHook(spec(script(d, "b.sh", `echo "plain stdout ignored"`)), {}, ctx)).toMatchObject({ ok: true, toModel: undefined })
    expect(await runHook(spec(script(d, "c.sh", `echo "type error" >&2; exit 2`)), {}, ctx)).toMatchObject({ ok: false, toModel: "[hook t]\ntype error" })
    expect(await runHook(spec(script(d, "d.sh", `echo oops >&2; exit 1`)), {}, ctx)).toMatchObject({ ok: false, toModel: undefined, toUser: expect.stringContaining("exit code 1") })
    expect(await runHook(spec(script(d, "e.sh", `echo '{"decision":"block","reason":"tests fail"}'`)), {}, ctx)).toMatchObject({ block: "tests fail" })
    const t0 = Date.now()
    expect(await runHook(spec(script(d, "f.sh", "sleep 10"), { timeoutS: 1 }), {}, ctx)).toMatchObject({ ok: false, toUser: expect.stringContaining("timed out") })
    expect(Date.now() - t0).toBeLessThan(5000)
    const long = await runHook(spec(script(d, "g.sh", `head -c 9000 /dev/zero | tr '\\0' x >&2; exit 2`)), {}, ctx)
    expect(long.toModel!.length).toBeLessThanOrEqual(4000 + "[hook t]\n".length + 30)
  })

  test("the hook environment has no keys and has the project variables", () => {
    const env = hookEnv({ project: "/p", file: "/p/a.ts", base: { PATH: "/bin", HOME: "/h", OPENROUTER_API_KEY: "sk-or-x", CLOUDFLARE_API_TOKEN: "dns", LANG: "C.UTF-8" } })
    expect(env).toEqual({ PATH: "/bin", HOME: "/h", LANG: "C.UTF-8", CHIMP_PROJECT_DIR: "/p", CLAUDE_PROJECT_DIR: "/p", FILE: "/p/a.ts" })
    expect(specsFrom([{ matcher: "Write", hooks: [{ type: "command", command: "x" }, { type: "command", command: "y", timeout: 60 }] }], "config").map((h) => [h.command, h.timeoutS])).toEqual([["x", 30], ["y", 60]])
  })

  test("hardening: no ReDoS in path globs, CLOUDFLARE_API_TOKEN never read, no interpolation, unread stdin, abort and process-group kill, control characters", async () => {
    // globs patológicos: por segmentos, sin RegExp del usuario
    let t0 = performance.now()
    expect(pathGlob("*a".repeat(30) + "*b").test("a".repeat(20000))).toBe(false)
    expect(pathGlob("**/".repeat(40) + "x").test("a/".repeat(500) + "y")).toBe(false)
    expect(pathGlob("./src/**/*.ts").test("src/a/b/c.ts")).toBe(true)
    expect(performance.now() - t0).toBeLessThan(1000)
    // matcher: "*" y "" = todas; regex anclada; regex inválida no lanza
    expect(matches(spec("x", { matcher: "*" }), "bash", [])).toBe(true)
    expect(matches(spec("x", { matcher: "" }), "bash", [])).toBe(true)
    expect(matches(spec("x", { matcher: "Web.*" }), "web_search", [])).toBe(true)
    expect(matches(spec("x", { matcher: "Write" }), "write_filex", [])).toBe(false)
    expect(matches(spec("x", { matcher: "(" }), "bash", [])).toBe(false)
    // nombres y parámetros de Claude Code
    expect(hookInput({ sessionId: "s", cwd: "/p", event: "PostToolUse", tool: { name: "skill", args: toolInput("skill", { name: "impeccable", args: "x" }, "/p"), ok: true, output: "" } })).toMatchObject({ tool_name: "Skill", tool_input: { skill: "impeccable", args: "x" } })
    expect(hookInput({ sessionId: "s", cwd: "/p", event: "PostToolUse", tool: { name: "web_search", args: toolInput("web_search", { query: "q" }, "/p"), ok: false, output: "" } })).toMatchObject({ tool_name: "WebSearch", tool_input: { query: "q" }, tool_response: { success: false } })
    expect(toolInput("bash", { command: "ls", timeout_ms: 5 }, "/p")).toEqual({ command: "ls", timeout: 5 })
    expect(toolInput("grep", { pattern: "a", path: "src", ignore_case: true }, "/p")).toEqual({ pattern: "a", path: "/p/src", "-i": true })
    expect(toolInput("edit_file", { path: "/abs/f.ts", old_string: "a", new_string: "b" }, "/p")).toEqual({ file_path: "/abs/f.ts", old_string: "a", new_string: "b" })
    expect(hookInput({ sessionId: "s", cwd: "/p", event: "Stop", stopActive: true })).toEqual({ session_id: "s", cwd: "/p", hook_event_name: "Stop", stop_hook_active: true })
    // el corte de 8 KiB no deja media pareja sustituta
    const cut = hookInput({ sessionId: "s", cwd: "/p", event: "PostToolUse", tool: { name: "bash", args: {}, ok: true, output: "x".repeat(8191) + "\u{1F600}" } }) as { tool_response: { output: string } }
    expect(cut.tool_response.output).toBe("x".repeat(8191))

    // CLOUDFLARE_API_TOKEN: se borra sin leer su valor; las llaves de proveedores propios tampoco pasan
    const guarded = new Proxy({ PATH: "/bin", CLOUDFLARE_API_TOKEN: "FAKE-DNS", MI_GW_KEY: "gw", GROQ_API_KEY: "g" } as Record<string, string | undefined>, {
      get(t, k) {
        if (k === "CLOUDFLARE_API_TOKEN") throw new Error("CLOUDFLARE_API_TOKEN was read")
        return t[k as string]
      },
      getOwnPropertyDescriptor(t, k) {
        if (k === "CLOUDFLARE_API_TOKEN") throw new Error("CLOUDFLARE_API_TOKEN was read")
        return Object.getOwnPropertyDescriptor(t, k)
      },
    })
    expect(hookEnv({ project: "/p", base: guarded, providers: { "mi-gw": { keyEnv: "MI_GW_KEY" } } })).toEqual({ PATH: "/bin", CHIMP_PROJECT_DIR: "/p", CLAUDE_PROJECT_DIR: "/p" })

    const d = tempDir()
    const env = hookEnv({ project: d })
    // la entrada viaja por stdin; nunca se interpola en el comando
    const evil = "$(touch " + join(d, "pwned") + ")`touch " + join(d, "pwned2") + "`"
    const sink = join(d, "sink.json")
    await runHook(spec(`cat > "${sink}"`), { tool_input: { command: evil } }, { cwd: d, env })
    expect(JSON.parse(readFileSync(sink, "utf8")).tool_input.command).toBe(evil)
    expect(existsSync(join(d, "pwned")) || existsSync(join(d, "pwned2"))).toBe(false)
    // un hook que no lee una entrada grande termina igual
    t0 = performance.now()
    expect(await runHook(spec("exit 0"), { big: "y".repeat(4 << 20) }, { cwd: d, env })).toMatchObject({ ok: true })
    expect(performance.now() - t0).toBeLessThan(4000)
    // cancelación: antes de lanzar y a medio camino
    const pre = new AbortController()
    pre.abort()
    expect(await runHook(spec(`touch "${join(d, "ran")}"`), {}, { cwd: d, env, signal: pre.signal })).toMatchObject({ ok: false, toUser: expect.stringContaining("cancelled") })
    expect(existsSync(join(d, "ran"))).toBe(false)
    const ac = new AbortController()
    setTimeout(() => ac.abort(), 200)
    t0 = performance.now()
    expect(await runHook(spec("sleep 10"), {}, { cwd: d, env, signal: ac.signal })).toMatchObject({ ok: false, toUser: expect.stringContaining("cancelled") })
    expect(performance.now() - t0).toBeLessThan(3000)
    // al vencer el tope se mata el grupo entero (también un nieto en segundo plano)
    const pidFile = join(d, "grandchild.pid")
    const r = await runHook(spec(script(d, "bg.sh", `sh -c 'echo $$ > "${pidFile}"; exec sleep 30' &\nwait`), { timeoutS: 1 }), {}, { cwd: d, env })
    expect(r).toMatchObject({ ok: false, toUser: expect.stringContaining("timed out") })
    const pid = Number(readFileSync(pidFile, "utf8").trim())
    await Bun.sleep(100)
    expect(() => process.kill(pid, 0)).toThrow()
    // lo que va al modelo y al usuario, sin caracteres de control
    const ansi = await runHook(spec(script(d, "ansi.sh", `printf '\\033[31mred\\033[0m\\007' >&2; exit 2`)), {}, { cwd: d, env })
    expect(ansi.toModel).toBe("[hook t]\n[31mred[0m")
    const msg = await runHook(spec(script(d, "msg.sh", `printf '{"systemMessage":"a\\\\u001b]0;x\\\\u0007b"}'`)), {}, { cwd: d, env })
    expect(msg.toUser).toBe("a]0;xb")
  })
})
