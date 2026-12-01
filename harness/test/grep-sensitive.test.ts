// grep en carpeta durante una sesión en la nube: los archivos de nombre sensible no se buscan (y se avisa en una línea).
import { beforeEach, describe, expect, test } from "bun:test"
import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { SensitiveReadGuard, SENSITIVE_GLOBS, sensitiveName } from "../src/control/sensitive"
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
