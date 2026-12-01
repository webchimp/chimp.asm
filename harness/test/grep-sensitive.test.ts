// grep en carpeta durante una sesión en la nube: los archivos de nombre sensible no se buscan (y se avisa en una línea).
import { beforeEach, describe, expect, test } from "bun:test"
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { isSensitivePath, SensitiveReadGuard, SENSITIVE_GLOBS, sensitiveName } from "../src/control/sensitive"
import { cloudReadRisk } from "../src/permissions"
import { bash } from "../src/tools/bash"
import { grep, grepFallback, SENSITIVE_NOTE } from "../src/tools/grep"
import type { ToolContext } from "../src/tools/types"
import { tempDir } from "./helpers"

let dir: string
let ctx: ToolContext
const hasRg = Bun.which("rg") !== null
beforeEach(() => {
  dir = tempDir("chimp-grep-sens-")
  ctx = { cwd: dir, signal: new AbortController().signal, maxOutputChars: 20000, bashTimeoutMs: 120000 }
  mkdirSync(join(dir, "src"), { recursive: true })
  writeFileSync(join(dir, ".env"), "API_KEY=abc\n")
  writeFileSync(join(dir, ".ENV.local"), "API_KEY=upper\n")
  writeFileSync(join(dir, "server.PEM"), "API_KEY=pem\n")
  writeFileSync(join(dir, "src", "a.ts"), "const k = process.env.API_KEY\n")
})
const cloud = (): ToolContext => ({ ...ctx, skipSensitive: true })
const body = (out: string) => out.split("\n").filter((l) => !l.startsWith("("))

describe("grep over a directory in a cloud session", () => {
  test.skipIf(!hasRg)("rg: sensitive files are skipped (case-insensitive) and a note is added", async () => {
    const r = await grep.run({ pattern: "API_KEY" }, cloud())
    expect(body(r.output)).toEqual(["src/a.ts:1:const k = process.env.API_KEY"])
    expect(r.output.endsWith(SENSITIVE_NOTE)).toBe(true)
  })
  test.skipIf(!hasRg)("rg: a glob from the model does not bring them back", async () => {
    const r = await grep.run({ pattern: "API_KEY", glob: "*" }, cloud())
    expect(body(r.output)).toEqual(["src/a.ts:1:const k = process.env.API_KEY"])
  })
  test.skipIf(!hasRg)("local session: unchanged, no note", async () => {
    const r = await grep.run({ pattern: "API_KEY" }, ctx)
    expect(body(r.output).sort()).toEqual([".ENV.local:1:API_KEY=upper", ".env:1:API_KEY=abc", "server.PEM:1:API_KEY=pem", "src/a.ts:1:const k = process.env.API_KEY"])
    expect(r.output).not.toContain(SENSITIVE_NOTE)
  })
  test("fallback (no rg): same exclusion", () => {
    const r = grepFallback({ pattern: "API_KEY" }, cloud(), 200)
    expect(body(r.output)).toEqual(["src/a.ts:1:const k = process.env.API_KEY"])
  })
  test("fallback local: unchanged", () => {
    expect(body(grepFallback({ pattern: "API_KEY" }, ctx, 200).output)).toHaveLength(4)
  })
  test("the exclusion list is the sensitive.ts one", () => {
    for (const g of SENSITIVE_GLOBS) expect(sensitiveName(g.replace(/\*/g, "x"))).toBe(true)
    expect(sensitiveName("a.ts")).toBe(false)
  })
})

describe("read-only bash in a cloud session (I1)", () => {
  const risk = (cmd: string) => cloudReadRisk(cmd, dir, isSensitivePath)
  test("cloudReadRisk: a sensitive operand (case-insensitive, through a link, a git path, a pattern file) or a recursive read", () => {
    writeFileSync(join(dir, "README.md"), "hi\n")
    symlinkSync(join(dir, ".env"), join(dir, "notes.txt"))
    for (const c of ["cat .env", "head -n 5 .env", "tail .env", "cat -- ./.ENV.local", "sort server.PEM", "diff src/a.ts .env", "grep -e KEY .env", "grep -f .env README.md", "cat notes.txt", "git show HEAD:.env", "git diff -- .env", `cat ${join(dir, ".env")}`])
      expect([c, risk(c)?.kind]).toEqual([c, "sensitive"])
    for (const c of ["grep -r PASSWORD .", "grep --recursive KEY src", "rg -uu PASSWORD", "rg KEY src", "rg --hidden KEY ."]) expect([c, risk(c)?.kind]).toEqual([c, "recursive"])
    // opciones fuera de la lista (permitidas por una regla del usuario): se supone lo peor
    for (const c of ["grep -R KEY", "grep -inR KEY src", "grep --dereference-recursive KEY", "rg -L KEY"]) expect([c, risk(c)?.kind]).toEqual([c, "recursive"])
    expect(risk("cat -z .env")?.kind).toBe("sensitive")
    // solo nombres, metadatos o cuentas; un archivo común; grep sobre un archivo; rg --files; fuera de la lista
    for (const c of ["cat README.md", "grep -n KEY src/a.ts", "rg KEY src/a.ts", "grep -r KEY src/a.ts", "rg --files", "ls -la", "ls .env", "stat .env", "file .env", "wc -l .env", "find . -name .env", "git status", "grep .env README.md", "echo .env", "python3 x.py .env"])
      expect([c, risk(c)]).toEqual([c, null])
  })
  test("the guard asks only with the cloud active; it also checks skill and command `!` lines (exec)", async () => {
    let target: string | null = "openrouter · m"
    const g = new SensitiveReadGuard({ cwd: dir, target: () => target })
    expect(g.exec).toBe(true)
    const check = (command: string, cwd?: string) => g.check({ id: "t", tool: bash, name: "bash", args: { command, ...(cwd ? { cwd } : {}) }, index: 0 })
    expect(await check("cat .env")).toEqual({ kind: "ask", note: ".env looks like a sensitive file: its content would be sent to openrouter · m", rule: "bash=cat .env" })
    expect(await check("grep -r PASSWORD .")).toEqual({ kind: "ask", note: "grep reads every file under the folder: it may send sensitive files such as .env to openrouter · m", rule: "bash=grep -r PASSWORD ." })
    expect(await check("cat src/a.ts")).toBeUndefined()
    // las rutas relativas se resuelven en el cwd de la llamada
    expect(await check("cat a.ts", "src")).toBeUndefined()
    expect(await check("cat ../.env", "src")).toMatchObject({ kind: "ask" })
    target = null
    expect(await check("cat .env")).toBeUndefined()
    expect(await check("rg -uu PASSWORD")).toBeUndefined()
  })
})

describe("SensitiveReadGuard.runCtx", () => {
  test("only grep on a directory (or no path) in the cloud", () => {
    let target: string | null = "p · m"
    const g = new SensitiveReadGuard({ cwd: dir, target: () => target })
    const call = (name: string, args: Record<string, unknown>) => g.runCtx({ id: "t", tool: name === "grep" ? grep : ({ ...grep, spec: { ...grep.spec, name } } as typeof grep), name, args, index: 0 })
    expect(call("grep", { pattern: "X" })).toEqual({ skipSensitive: true })
    expect(call("grep", { pattern: "X", path: "src" })).toEqual({ skipSensitive: true })
    expect(call("grep", { pattern: "X", path: "src/a.ts" })).toBeUndefined()
    expect(call("read_file", { path: "src" })).toBeUndefined()
    target = null
    expect(call("grep", { pattern: "X" })).toBeUndefined()
  })
})
