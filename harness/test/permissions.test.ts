import { describe, expect, test } from "bun:test"
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { ConfigError, loadConfig, saveConfigPatch } from "../src/config"
import { isReadOnlyCommand, PermissionPolicy, ruleFor, simpleWords } from "../src/permissions"
import { ToolRegistry } from "../src/tools/registry"
import { tempDir } from "./helpers"

const reg = new ToolRegistry()
const T = (n: string) => reg.get(n)!
const cwd = "/work/proj"

describe("simpleWords / isReadOnlyCommand", () => {
  test("splits quotes and rejects shell syntax", () => {
    expect(simpleWords(`git log -n 3 --format="%h %s"`)).toEqual(["git", "log", "-n", "3", "--format=%h %s"])
    expect(simpleWords(`echo "$(rm -rf x)"`)).toBeNull()
    expect(simpleWords("echo '$(literal)'")).toEqual(["echo", "$(literal)"])
    expect(simpleWords(`grep -n "a b" src`)).toEqual(["grep", "-n", "a b", "src"])
    expect(simpleWords("ls | wc -l")).toBeNull()
    expect(simpleWords("cat a > b")).toBeNull()
    expect(simpleWords("echo $(rm -rf x)")).toBeNull()
  })
  test("allowlist", () => {
    expect(isReadOnlyCommand("ls -la", cwd)).toBe(true)
    expect(isReadOnlyCommand("git status", cwd)).toBe(true)
    expect(isReadOnlyCommand("git diff --stat", cwd)).toBe(true)
    expect(isReadOnlyCommand("git branch -a", cwd)).toBe(true)
    expect(isReadOnlyCommand("git branch -D main", cwd)).toBe(false)
    expect(isReadOnlyCommand("git push", cwd)).toBe(false)
    expect(isReadOnlyCommand("git -C /etc status", cwd)).toBe(false)
    expect(isReadOnlyCommand("rm -rf build", cwd)).toBe(false)
    expect(isReadOnlyCommand("find . -name x -delete", cwd)).toBe(false)
    expect(isReadOnlyCommand("cat /etc/passwd", cwd)).toBe(false)
    expect(isReadOnlyCommand("cat ../secret", cwd)).toBe(false)
    expect(isReadOnlyCommand("cat src/../README.md", cwd)).toBe(true)
  })
  test("metacharacters and writing options are never read-only", () => {
    for (const c of ["ls; rm x", "ls && rm x", "ls || rm x", "ls | sh", "ls > f", "cat < f", "ls `id`", "ls $(id)", "ls\nrm x"])
      expect(isReadOnlyCommand(c, cwd)).toBe(false)
    expect(isReadOnlyCommand("sort -o out in", cwd)).toBe(false)
    expect(isReadOnlyCommand("sort --output=out in", cwd)).toBe(false)
    expect(isReadOnlyCommand("rg --pre sh x", cwd)).toBe(false)
    expect(isReadOnlyCommand("date -s tomorrow", cwd)).toBe(false)
    expect(isReadOnlyCommand("git diff --output=x", cwd)).toBe(false)
  })
  test("symlinks pointing outside cwd are not read-only targets", () => {
    const d = tempDir()
    const out = tempDir()
    writeFileSync(join(out, "secret"), "x")
    symlinkSync(join(out, "secret"), join(d, "link"))
    mkdirSync(join(d, "sub"))
    expect(isReadOnlyCommand("cat link", d)).toBe(false)
    expect(isReadOnlyCommand("cat sub", d)).toBe(true)
  })
})

describe("PermissionPolicy", () => {
  test("reads inside cwd are free, outside ask", () => {
    const p = new PermissionPolicy({ allow: [], deny: [] }, cwd)
    expect(p.check(T("read_file"), { path: "src/a.ts" }).kind).toBe("allow")
    expect(p.check(T("read_file"), { path: "/etc/hosts" })).toEqual({ kind: "ask", rule: "read_file" })
    expect(p.check(T("grep"), { pattern: "x", path: "../other" }).kind).toBe("ask")
  })
  test("writes and bash ask; read-only bash is allowed", () => {
    const p = new PermissionPolicy({ allow: [], deny: [] }, cwd)
    expect(p.check(T("write_file"), { path: "a", content: "" })).toEqual({ kind: "ask", rule: "write_file" })
    expect(p.check(T("bash"), { command: "npm test -- --watch" })).toEqual({ kind: "ask", rule: "bash:npm test" })
    expect(p.check(T("bash"), { command: "make -s moe" })).toEqual({ kind: "ask", rule: "bash:make -s" })
    expect(p.check(T("bash"), { command: "git status" }).kind).toBe("allow")
    expect(p.check(T("bash"), { command: "git status", cwd: "/" }).kind).toBe("ask")
  })
  test("session rules by tool and by command prefix", () => {
    const p = new PermissionPolicy({ allow: [], deny: [] }, cwd)
    p.remember(ruleFor(T("bash"), { command: "npm test" }))
    expect(p.check(T("bash"), { command: "npm test -- -t foo" }).kind).toBe("allow")
    expect(p.check(T("bash"), { command: "npm testx" }).kind).toBe("ask")
    expect(p.check(T("bash"), { command: "npm test; rm -rf /" }).kind).toBe("ask")
    expect(p.check(T("bash"), { command: "npm test\nrm -rf /" }).kind).toBe("ask")
    expect(p.check(T("bash"), { command: "npm test && rm x" }).kind).toBe("ask")
    expect(p.check(T("bash"), { command: "npm test | sh" }).kind).toBe("ask")
    expect(p.check(T("bash"), { command: "npm test > /etc/x" }).kind).toBe("ask")
    expect(p.check(T("bash"), { command: "npm test `id`" }).kind).toBe("ask")
    expect(p.check(T("bash"), { command: "npm test $(id)" }).kind).toBe("ask")
    p.remember("edit_file")
    expect(p.check(T("edit_file"), { path: "a", old_string: "x", new_string: "y" }).kind).toBe("allow")
    expect(p.check(T("write_file"), { path: "a", content: "" }).kind).toBe("ask")
  })
  test("config deny wins over allow", () => {
    const p = new PermissionPolicy({ allow: ["bash"], deny: ["bash:git push"] }, cwd)
    expect(p.check(T("bash"), { command: "git push origin main" }).kind).toBe("deny")
    expect(p.check(T("bash"), { command: "make" }).kind).toBe("allow")
  })
  test("deny rules also catch chained commands", () => {
    const p = new PermissionPolicy({ allow: ["bash"], deny: ["bash:git push"] }, cwd)
    expect(p.check(T("bash"), { command: "git status && git push origin main" }).kind).toBe("deny")
    expect(p.check(T("bash"), { command: "echo hi; git push" }).kind).toBe("deny")
  })
})

describe("config", () => {
  test("defaults, overrides and errors", () => {
    const d = tempDir()
    const path = join(d, "config.json")
    const env = { HOME: "/home/u", ASMBIN: "" }
    expect(loadConfig(path, env).modelPath).toBe("/home/u/models/qwen3-30b-a3b/qwen3-30b-a3b-q4km.asmbin")
    writeFileSync(path, JSON.stringify({ theme: "dracula", threads: 6, permissions: { allow: ["bash:make"] } }))
    const c = loadConfig(path, env)
    expect(c.theme).toBe("dracula")
    expect(c.threads).toBe(6)
    expect(c.permissions).toEqual({ allow: ["bash:make"], deny: [] })
    writeFileSync(path, JSON.stringify({ theme: "solarized" }))
    expect(() => loadConfig(path, env)).toThrow(ConfigError)
    writeFileSync(path, JSON.stringify({ thread: 6 }))
    expect(() => loadConfig(path, env)).toThrow('unknown key "thread"')
    writeFileSync(path, "{")
    expect(() => loadConfig(path, env)).toThrow("invalid JSON")
  })
  test("saveConfigPatch keeps other keys", () => {
    const d = tempDir()
    const path = join(d, "sub", "config.json")
    saveConfigPatch({ threads: 4 }, path)
    saveConfigPatch({ theme: "gruvbox-dark" }, path)
    expect(loadConfig(path, { HOME: "/h" })).toMatchObject({ threads: 4, theme: "gruvbox-dark" })
  })
})
