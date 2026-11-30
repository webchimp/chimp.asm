import { beforeEach, describe, expect, test } from "bun:test"
import { existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { grepFallback } from "../src/tools/grep"
import { ToolRegistry } from "../src/tools/registry"
import type { ToolContext } from "../src/tools/types"
import { isInside, truncateMiddle } from "../src/tools/util"
import { tempDir } from "./helpers"

let dir: string
let ctx: ToolContext
const reg = new ToolRegistry()
beforeEach(() => {
  dir = tempDir()
  ctx = { cwd: dir, signal: new AbortController().signal, maxOutputChars: 20000, bashTimeoutMs: 120000 }
  writeFileSync(join(dir, "a.txt"), "alpha\nbeta\ngamma\nbeta\n")
  mkdirSync(join(dir, "src", "deep"), { recursive: true })
  writeFileSync(join(dir, "src", "x.ts"), "export const x = 1\n")
  writeFileSync(join(dir, "src", "deep", "y.ts"), "export const y = 'Beta'\n")
  mkdirSync(join(dir, "node_modules", "m"), { recursive: true })
  writeFileSync(join(dir, "node_modules", "m", "z.ts"), "beta\n")
})

describe("read_file", () => {
  test("numbers lines and honors offset/limit", async () => {
    const r = await reg.run("read_file", { path: "a.txt", offset: 2, limit: 2 }, ctx)
    expect(r).toEqual({ ok: true, output: "     2\tbeta\n     3\tgamma\n(showing lines 2-3 of 4)" })
  })
  test("errors are returned to the model, not thrown", async () => {
    expect(await reg.run("read_file", { path: "nope.txt" }, ctx)).toMatchObject({ ok: false })
    expect((await reg.run("read_file", {}, ctx)).output).toBe('Error: missing required argument "path"')
    expect((await reg.run("read_file", { path: "a.txt", lines: 3 }, ctx)).output).toContain('unknown argument "lines"')
    expect((await reg.run("read_file", { path: 3 }, ctx)).output).toBe('Error: argument "path" must be string')
    writeFileSync(join(dir, "bin"), new Uint8Array([1, 0, 2]))
    expect((await reg.run("read_file", { path: "bin" }, ctx)).output).toContain("binary")
  })
})

describe("write_file and edit_file", () => {
  test("write creates directories and reports a diff", async () => {
    const r = await reg.run("write_file", { path: "new/dir/f.txt", content: "one\ntwo\n" }, ctx)
    expect(r.ok).toBe(true)
    expect(r.output).toBe("Created new/dir/f.txt (2 lines)")
    expect(readFileSync(join(dir, "new/dir/f.txt"), "utf8")).toBe("one\ntwo\n")
    expect(r.display?.kind).toBe("diff")
    expect((r.display as { diff: string }).diff).toContain("+one")
  })
  test("edit requires a unique match unless replace_all", async () => {
    const dup = await reg.run("edit_file", { path: "a.txt", old_string: "beta", new_string: "BETA" }, ctx)
    expect(dup.ok).toBe(false)
    expect(dup.output).toContain("appears 2 times")
    const all = await reg.run("edit_file", { path: "a.txt", old_string: "beta", new_string: "BETA", replace_all: true }, ctx)
    expect(all.output).toBe("Edited a.txt: 2 replacements (+2 -2 lines)")
    expect(readFileSync(join(dir, "a.txt"), "utf8")).toBe("alpha\nBETA\ngamma\nBETA\n")
    const one = await reg.run("edit_file", { path: "a.txt", old_string: "gamma", new_string: "$& $1" }, ctx)
    expect(one.ok).toBe(true)
    expect(readFileSync(join(dir, "a.txt"), "utf8")).toBe("alpha\nBETA\n$& $1\nBETA\n")
    const miss = await reg.run("edit_file", { path: "a.txt", old_string: "zzz", new_string: "q" }, ctx)
    expect(miss.output).toContain("was not found")
  })
  test("edit preview shows the diff without writing", async () => {
    const t = reg.get("edit_file")!
    const p = await t.preview!({ path: "a.txt", old_string: "alpha", new_string: "ALPHA" }, ctx)
    expect(p.kind).toBe("diff")
    expect((p as { diff: string }).diff).toContain("-alpha\n+ALPHA")
    expect(readFileSync(join(dir, "a.txt"), "utf8")).toStartWith("alpha")
  })
  test("edit preserves CRLF line endings and a BOM", async () => {
    writeFileSync(join(dir, "w.txt"), "﻿one\r\ntwo\r\nthree\r\n")
    const r = await reg.run("edit_file", { path: "w.txt", old_string: "one\ntwo", new_string: "uno\ndos" }, ctx)
    expect(r.ok).toBe(true)
    expect(readFileSync(join(dir, "w.txt"), "utf8")).toBe("﻿uno\r\ndos\r\nthree\r\n")
    expect((r.display as { diff: string }).diff).not.toContain("\r")
    expect((await reg.run("read_file", { path: "w.txt" }, ctx)).output).toStartWith("     1\tuno\n     2\tdos")
  })
  test("edit and write refuse binary and non UTF-8 files, leaving them untouched", async () => {
    const bin = new Uint8Array([104, 105, 0, 1, 2])
    writeFileSync(join(dir, "b.bin"), bin)
    const latin = new Uint8Array([99, 97, 102, 0xe9, 10])
    writeFileSync(join(dir, "l.txt"), latin)
    for (const f of ["b.bin", "l.txt"]) {
      const e = await reg.run("edit_file", { path: f, old_string: "hi", new_string: "yo" }, ctx)
      expect(e.ok).toBe(false)
      const w = await reg.run("write_file", { path: f, content: "x" }, ctx)
      expect(w.ok).toBe(false)
    }
    expect(new Uint8Array(readFileSync(join(dir, "b.bin")))).toEqual(bin)
    expect(new Uint8Array(readFileSync(join(dir, "l.txt")))).toEqual(latin)
  })
  test("writes are atomic: no temp files left behind, symlink targets are written through", async () => {
    await reg.run("edit_file", { path: "a.txt", old_string: "alpha", new_string: "ALPHA" }, ctx)
    await reg.run("write_file", { path: "n.txt", content: "x" }, ctx)
    expect(readdirSync(dir).filter((f) => f.endsWith(".tmp"))).toEqual([])
    symlinkSync(join(dir, "a.txt"), join(dir, "link.txt"))
    await reg.run("write_file", { path: "link.txt", content: "via link\n" }, ctx)
    expect(readFileSync(join(dir, "a.txt"), "utf8")).toBe("via link\n")
  })
})

describe("list_dir, glob, grep", () => {
  test("list_dir marks directories", async () => {
    expect((await reg.run("list_dir", {}, ctx)).output).toBe("a.txt\nnode_modules/\nsrc/")
  })
  test("glob skips node_modules", async () => {
    expect((await reg.run("glob", { pattern: "**/*.ts" }, ctx)).output).toBe("src/deep/y.ts\nsrc/x.ts")
  })
  test("glob does not loop on symlink cycles", async () => {
    symlinkSync(dir, join(dir, "src", "loop"))
    expect((await reg.run("glob", { pattern: "**/*.ts" }, ctx)).output).toBe("src/deep/y.ts\nsrc/x.ts")
  })
  test("grep (rg or fallback) finds lines with path:line:text", async () => {
    const r = await reg.run("grep", { pattern: "beta", ignore_case: true }, ctx)
    const lines = r.output.split("\n").sort()
    expect(lines).toEqual(["a.txt:2:beta", "a.txt:4:beta", "src/deep/y.ts:1:export const y = 'Beta'"])
  })
  test("grep fallback without rg", () => {
    const r = grepFallback({ pattern: "beta", glob: "*.txt" }, ctx, 200)
    expect(r.output).toBe("a.txt:2:beta\na.txt:4:beta")
    expect(grepFallback({ pattern: "nothing-here" }, ctx, 200).output).toBe("(no matches)")
  })
  test("grep fallback respects .gitignore, skips symlinks and caps results", () => {
    writeFileSync(join(dir, ".gitignore"), "# comentario\n*.log\nbuild/\n!keep.log\n/only-root.txt\n")
    mkdirSync(join(dir, "build"))
    writeFileSync(join(dir, "build", "o.ts"), "needle\n")
    writeFileSync(join(dir, "x.log"), "needle\n")
    writeFileSync(join(dir, "keep.log"), "needle\n")
    writeFileSync(join(dir, "only-root.txt"), "needle\n")
    writeFileSync(join(dir, "src", "only-root.txt"), "needle\n")
    symlinkSync(dir, join(dir, "src", "loop"))
    const r = grepFallback({ pattern: "needle" }, ctx, 200)
    expect(r.output.split("\n")).toEqual(["keep.log:1:needle", "src/only-root.txt:1:needle"])
    writeFileSync(join(dir, "many.txt"), "needle\n".repeat(50))
    const c = grepFallback({ pattern: "needle", path: "many.txt" }, ctx, 5)
    expect(c.output).toContain("many.txt:5:needle")
    expect(c.output).toContain("more matches not shown")
  })
  test("grep reports a bad regex as an error", async () => {
    const r = await reg.run("grep", { pattern: "(" }, ctx)
    expect(r.ok).toBe(false)
  })
})

describe("bash", () => {
  test("stdout, stderr and exit code", async () => {
    const r = await reg.run("bash", { command: "echo hi; echo oops >&2; exit 3" }, ctx)
    expect(r).toEqual({ ok: false, output: "hi\n[stderr]\noops\n[exit code 3]" })
    expect(await reg.run("bash", { command: "pwd" }, ctx)).toEqual({ ok: true, output: dir })
  })
  test("timeout kills the whole process group", async () => {
    const t0 = Date.now()
    const r = await reg.run("bash", { command: "sleep 30 & sleep 30; echo never", timeout_ms: 1000 }, ctx)
    expect(Date.now() - t0).toBeLessThan(5000)
    expect(r.ok).toBe(false)
    expect(r.output).toContain("[timed out after 1000 ms]")
  })
  test("abort signal interrupts", async () => {
    const ac = new AbortController()
    setTimeout(() => ac.abort(), 200)
    const r = await reg.run("bash", { command: "sleep 30" }, { ...ctx, signal: ac.signal })
    expect(r.output).toContain("[interrupted by the user]")
  })
  test("output is capped while streaming, keeping head and tail", async () => {
    const small = { ...ctx, maxOutputChars: 1000 }
    const r = await reg.run("bash", { command: "echo START; head -c 3000000 /dev/zero | tr '\\0' 'x'; echo; echo END" }, small)
    expect(r.output.length).toBeLessThan(1300)
    expect(r.output).toStartWith("START")
    expect(r.output).toContain("characters omitted")
    expect(r.output).toEndWith("END")
  })
  test("a background process holding the pipes does not hang the call", async () => {
    const t0 = Date.now()
    const r = await reg.run("bash", { command: "sleep 30 & echo done" }, ctx)
    expect(Date.now() - t0).toBeLessThan(4000)
    expect(r).toEqual({ ok: true, output: "done" })
  })
  test("model input is passed as one argument, never re-parsed by a shell", async () => {
    const r = await reg.run("bash", { command: "printf '%s' \"$0\"; echo '$(echo pwned)'" }, ctx)
    expect(r.output).toContain("$(echo pwned)")
  })
  test("cwd must exist", async () => {
    expect((await reg.run("bash", { command: "pwd", cwd: "nope" }, ctx)).ok).toBe(false)
    expect((await reg.run("bash", { command: "pwd", cwd: "src" }, ctx)).output).toBe(join(dir, "src"))
  })
})

describe("util", () => {
  test("truncateMiddle keeps head and tail", () => {
    const s = "a".repeat(50) + "b".repeat(50)
    const t = truncateMiddle(s, 20)
    expect(t).toStartWith("a".repeat(8))
    expect(t).toEndWith("b".repeat(12))
    expect(t).toContain("[80 characters omitted]")
  })
  test("isInside resolves .. and symlinks", () => {
    expect(isInside(join(dir, "src/../a.txt"), dir)).toBe(true)
    expect(isInside(join(dir, "../x"), dir)).toBe(false)
    expect(isInside(join(dir, "not/yet/there.txt"), dir)).toBe(true)
    expect(existsSync(dir)).toBe(true)
  })
  test("isInside detects symlink escapes and accepts names starting with ..", () => {
    const outside = tempDir("chimp-outside-")
    writeFileSync(join(outside, "secret.txt"), "s")
    symlinkSync(outside, join(dir, "esc"))
    expect(isInside(join(dir, "esc", "secret.txt"), dir)).toBe(false)
    expect(isInside(join(dir, "esc", "new", "file.txt"), dir)).toBe(false)
    writeFileSync(join(dir, "..hidden"), "x")
    expect(isInside(join(dir, "..hidden"), dir)).toBe(true)
    expect(reg.get("read_file")!.paths({ path: "esc/secret.txt" }, dir)).toEqual([join(dir, "esc", "secret.txt")])
  })
})
