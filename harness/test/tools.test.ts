import { beforeEach, describe, expect, test } from "bun:test"
import { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, symlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { grepFallback } from "../src/tools/grep"
import { ToolRegistry } from "../src/tools/registry"
import type { ToolContext } from "../src/tools/types"
import { diffStats, isInside, truncateMiddle } from "../src/tools/util"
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
    expect(r.ok).toBe(true)
    expect(r.output).toStartWith("WARNING: the background process(es) you started were stopped when this command finished")
    expect(r.output).toEndWith("\n\ndone")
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
    // paths() da la ruta física (la que abre el kernel): el enlace intermedio ya se siguió.
    expect(reg.get("read_file")!.paths({ path: "esc/secret.txt" }, dir)).toEqual([join(realpathSync(outside), "secret.txt")])
  })
})

const isRoot = process.getuid?.() === 0

describe("fix round 1: glob confinement (C-1)", () => {
  test("rejects absolute patterns and .. segments", async () => {
    for (const pattern of ["../*", "/etc/host*", "src/../../*", "**/../*"]) {
      const r = await reg.run("glob", { pattern }, ctx)
      expect(r.ok).toBe(false)
      expect(r.output).toContain("path argument")
    }
  })
  test("does not list through a symlinked directory that points outside", async () => {
    const outside = tempDir("chimp-outside-")
    writeFileSync(join(outside, "secret.txt"), "s")
    symlinkSync(outside, join(dir, "esc"))
    symlinkSync(join(outside, "secret.txt"), join(dir, "link.txt"))
    for (const pattern of ["esc/*", "esc/**", "**/secret.txt", "*.txt"]) {
      const r = await reg.run("glob", { pattern }, ctx)
      expect(r.output).not.toContain("secret.txt")
      expect(r.output).not.toContain("link.txt")
      expect(r.output).not.toContain("esc/")
    }
  })
  test("paths() reports the directory that is actually scanned", () => {
    const g = reg.get("glob")!
    expect(g.paths({ pattern: "*.ts" }, dir)).toEqual([dir])
    expect(g.paths({ pattern: "*.ts", path: "src" }, dir)).toEqual([join(dir, "src")])
    expect(isInside(g.paths({ pattern: "*", path: "/etc" }, dir)[0]!, dir)).toBe(false)
  })
  test("dot directories are still searched and results are sorted", async () => {
    mkdirSync(join(dir, ".hid"))
    writeFileSync(join(dir, ".hid", "q.ts"), "q")
    expect((await reg.run("glob", { pattern: "**/*.ts" }, ctx)).output).toBe(".hid/q.ts\nsrc/deep/y.ts\nsrc/x.ts")
  })
})

describe("fix round 1: non-regular files (I-1)", () => {
  test("a FIFO inside cwd does not freeze read, edit, write or grep", async () => {
    const fifo = join(dir, "pipe")
    expect(Bun.spawnSync(["mkfifo", fifo]).exitCode).toBe(0)
    const r = await reg.run("read_file", { path: "pipe" }, ctx)
    expect(r.ok).toBe(false)
    expect(r.output).toContain("not a regular file")
    expect((await reg.run("edit_file", { path: "pipe", old_string: "a", new_string: "b" }, ctx)).ok).toBe(false)
    const w = await reg.run("write_file", { path: "pipe", content: "x" }, ctx)
    expect(w.ok).toBe(false)
    expect(w.output).toContain("not a regular file")
    symlinkSync(fifo, join(dir, "pipelink"))
    expect((await reg.run("read_file", { path: "pipelink" }, ctx)).ok).toBe(false)
    expect(grepFallback({ pattern: "beta" }, ctx, 200).output).toBe("a.txt:2:beta\na.txt:4:beta\nsrc/deep/y.ts:1:export const y = 'Beta'".split("\n").slice(0, 2).join("\n"))
  })
  test("grep fallback on a FIFO given as path is an error, not a hang", () => {
    const fifo = join(dir, "pipe2")
    Bun.spawnSync(["mkfifo", fifo])
    expect(() => grepFallback({ pattern: "x", path: "pipe2" }, ctx, 200)).toThrow("not a regular file")
  })
})

describe("fix round 1: unreadable directories (I-2)", () => {
  test.skipIf(isRoot)("glob and grep fallback skip a chmod 000 directory", async () => {
    mkdirSync(join(dir, "locked"))
    writeFileSync(join(dir, "locked", "h.ts"), "beta")
    chmodSync(join(dir, "locked"), 0)
    try {
      const g = await reg.run("glob", { pattern: "**/*.ts" }, ctx)
      expect(g.ok).toBe(true)
      expect(g.output).toContain("src/x.ts")
      expect(g.output).toContain("1 directory skipped (permission denied)")
      const r = grepFallback({ pattern: "beta" }, ctx, 200)
      expect(r.output).toContain("a.txt:2:beta")
      expect(r.output).toContain("1 directory skipped (permission denied)")
    } finally {
      chmodSync(join(dir, "locked"), 0o755)
    }
  })
})

describe("fix round 1: large files (I-3)", () => {
  function bigFile(): string {
    const p = join(dir, "big.log")
    const line = "x".repeat(99) + "\n"
    const total = 70000
    let s = ""
    for (let i = 1; i <= total; i++) s += `L${i} ` + line
    writeFileSync(p, s)
    expect(statSync(p).size).toBeGreaterThan(5 * 1024 * 1024)
    return p
  }
  test("a range works on a file over 5 MB, without a range the message explains how", async () => {
    bigFile()
    const r = await reg.run("read_file", { path: "big.log", offset: 60001, limit: 2 }, ctx)
    expect(r.ok).toBe(true)
    expect(r.output.split("\n")[0]).toStartWith(" 60001\tL60001 xxx")
    expect(r.output).toContain(" 60002\tL60002 ")
    expect(r.output).toContain("continue with offset 60003")
    const tail = await reg.run("read_file", { path: "big.log", offset: 69999, limit: 50 }, ctx)
    expect(tail.output).toContain("L70000 ")
    expect(tail.output).not.toContain("more lines")
    const past = await reg.run("read_file", { path: "big.log", offset: 80000 }, ctx)
    expect(past.output).toBe("(no lines: the file has 70000 lines)")
    const whole = await reg.run("read_file", { path: "big.log" }, ctx)
    expect(whole.ok).toBe(false)
    expect(whole.output).toContain("70000 lines")
    expect(whole.output).toContain("offset and limit")
    // y lo que dice funciona
    expect((await reg.run("read_file", { path: "big.log", limit: 3 }, ctx)).output).toContain("     3\tL3 ")
  })
  test("editing a file over 5 MB says so instead of pointing at offset/limit", async () => {
    bigFile()
    const r = await reg.run("edit_file", { path: "big.log", old_string: "L1 ", new_string: "M1 " }, ctx)
    expect(r.ok).toBe(false)
    expect(r.output).toContain("cannot be edited")
  })
})

describe("fix round 1: atomic writes (I-4)", () => {
  test.skipIf(isRoot)("a read-only file is not replaced through rename", async () => {
    const p = join(dir, "ro.txt")
    writeFileSync(p, "keep\n")
    chmodSync(p, 0o444)
    const r = await reg.run("edit_file", { path: "ro.txt", old_string: "keep", new_string: "lost" }, ctx)
    expect(r.ok).toBe(false)
    expect(r.output).toContain("not writable")
    expect((await reg.run("write_file", { path: "ro.txt", content: "z" }, ctx)).ok).toBe(false)
    expect(readFileSync(p, "utf8")).toBe("keep\n")
    expect(statSync(p).mode & 0o777).toBe(0o444)
  })
  test("hard links keep sharing the content", async () => {
    linkSync(join(dir, "a.txt"), join(dir, "hard.txt"))
    const r = await reg.run("edit_file", { path: "a.txt", old_string: "alpha", new_string: "ALPHA" }, ctx)
    expect(r.ok).toBe(true)
    expect(readFileSync(join(dir, "hard.txt"), "utf8")).toStartWith("ALPHA")
    expect(statSync(join(dir, "a.txt")).nlink).toBe(2)
    expect(readdirSync(dir).filter((n) => n.endsWith(".tmp"))).toEqual([])
  })
  test.skipIf(isRoot)("writes in place when the directory does not allow creating the temp file", async () => {
    const sub = join(dir, "ro-dir")
    mkdirSync(sub)
    writeFileSync(join(sub, "f.txt"), "one\n")
    chmodSync(sub, 0o555)
    try {
      const r = await reg.run("write_file", { path: "ro-dir/f.txt", content: "two\n" }, ctx)
      expect(r.ok).toBe(true)
      expect(readFileSync(join(sub, "f.txt"), "utf8")).toBe("two\n")
    } finally {
      chmodSync(sub, 0o755)
    }
  })
  test("symlinks still write to the target and the mode is kept", async () => {
    writeFileSync(join(dir, "exec.sh"), "echo 1\n")
    chmodSync(join(dir, "exec.sh"), 0o755)
    symlinkSync(join(dir, "exec.sh"), join(dir, "lnk.sh"))
    expect((await reg.run("edit_file", { path: "lnk.sh", old_string: "1", new_string: "2" }, ctx)).ok).toBe(true)
    expect(readFileSync(join(dir, "exec.sh"), "utf8")).toBe("echo 2\n")
    expect(statSync(join(dir, "exec.sh")).mode & 0o777).toBe(0o755)
    expect(lstatSync(join(dir, "lnk.sh")).isSymbolicLink()).toBe(true)
  })
})

describe("fix round 1: grep", () => {
  test("rg output keeps the file name even for a single file and skips binary notices", async () => {
    const r = await reg.run("grep", { pattern: "gamma", path: "a.txt" }, ctx)
    expect(r.output).toBe("a.txt:3:gamma")
    writeFileSync(join(dir, "blob.dat"), Buffer.concat([Buffer.from("beta\n"), Buffer.from([0, 1, 2]), Buffer.from("beta\n")]))
    const b = await reg.run("grep", { pattern: "beta" }, ctx)
    expect(b.output.toLowerCase()).not.toContain("binary file")
  })
  test("an already aborted signal returns at once", async () => {
    const ac = new AbortController()
    ac.abort()
    const r = await reg.run("grep", { pattern: "beta" }, { ...ctx, signal: ac.signal })
    expect(r.ok).toBe(false)
    expect(r.output).toContain("interrupted")
  })
})

describe("fix round 1: diffStats", () => {
  test("counts content lines that start with -- or ++", async () => {
    writeFileSync(join(dir, "s.sql"), "-- comment\nselect 1\n")
    const r = await reg.run("edit_file", { path: "s.sql", old_string: "-- comment", new_string: "-- other\n++ x" }, ctx)
    expect(r.output).toBe("Edited s.sql: 1 replacement (+2 -1 lines)")
    expect(diffStats("Index: f\n===\n--- a/f\n+++ b/f\n@@ -1 +1 @@\n--x\n+++y\n")).toEqual({ added: 1, removed: 1 })
  })
})

describe("fix round 1: byte changes hidden by the diff", () => {
  test("write_file reports CRLF to LF and BOM removal in the preview and in the result", async () => {
    writeFileSync(join(dir, "crlf.txt"), "a\r\nb\r\n")
    const t = reg.get("write_file")!
    const p = await t.preview!({ path: "crlf.txt", content: "a\nb\n" }, ctx)
    expect(p).toMatchObject({ kind: "diff", note: "(line endings CRLF→LF)" })
    const r = await reg.run("write_file", { path: "crlf.txt", content: "a\nb\n" }, ctx)
    expect(r.output).toContain("(line endings CRLF→LF)")
    writeFileSync(join(dir, "bom.txt"), "﻿hi\n")
    const q = await t.preview!({ path: "bom.txt", content: "hi\n" }, ctx)
    expect(q).toMatchObject({ kind: "diff", note: "(BOM removed)" })
    const same = await t.preview!({ path: "a.txt", content: "alpha\nbeta\ngamma\nbeta\n" }, ctx)
    expect((same as { note?: string }).note).toBeUndefined()
  })
  test("edit_file on a CRLF file keeps CRLF and reports no change of endings", async () => {
    writeFileSync(join(dir, "crlf.txt"), "a\r\nb\r\n")
    const p = await reg.get("edit_file")!.preview!({ path: "crlf.txt", old_string: "a\nb", new_string: "a\nc" }, ctx)
    expect((p as { note?: string }).note).toBeUndefined()
    expect((await reg.run("edit_file", { path: "crlf.txt", old_string: "a\nb", new_string: "a\nc" }, ctx)).ok).toBe(true)
    expect(readFileSync(join(dir, "crlf.txt"), "utf8")).toBe("a\r\nc\r\n")
  })
})

describe("fix round 1: path handling", () => {
  test("~ is rejected instead of creating ./~", async () => {
    for (const [tool, args] of [
      ["write_file", { path: "~/x.txt", content: "x" }],
      ["read_file", { path: "~/.bashrc" }],
      ["edit_file", { path: "~/x", old_string: "a", new_string: "b" }],
      ["list_dir", { path: "~" }],
    ] as const) {
      const r = await reg.run(tool, args, ctx)
      expect(r.ok).toBe(false)
      expect(r.output).toContain("absolute path or a path relative to the working directory")
    }
    expect(existsSync(join(dir, "~"))).toBe(false)
  })
  test("write_file with a trailing slash is an error", async () => {
    const r = await reg.run("write_file", { path: "newdir/", content: "x" }, ctx)
    expect(r.ok).toBe(false)
    expect(r.output).toContain("ends with a slash")
    expect(existsSync(join(dir, "newdir"))).toBe(false)
  })
  test("read_file of an empty file", async () => {
    writeFileSync(join(dir, "empty.txt"), "")
    expect((await reg.run("read_file", { path: "empty.txt" }, ctx)).output).toBe("(empty file)")
  })
})

describe("fix round 1: edit_file overlapping matches", () => {
  test("aa in aaa is ambiguous", async () => {
    writeFileSync(join(dir, "o.txt"), "aaa")
    const r = await reg.run("edit_file", { path: "o.txt", old_string: "aa", new_string: "b" }, ctx)
    expect(r.ok).toBe(false)
    expect(r.output).toContain("appears 2 times")
    expect(readFileSync(join(dir, "o.txt"), "utf8")).toBe("aaa")
    const all = await reg.run("edit_file", { path: "o.txt", old_string: "aa", new_string: "b", replace_all: true }, ctx)
    expect(all.ok).toBe(true)
    expect(readFileSync(join(dir, "o.txt"), "utf8")).toBe("ba")
  })
})

describe("fix round 1: preview is binding (expectedHash)", () => {
  test("edit_file fails if the file changed after the preview", async () => {
    const t = reg.get("edit_file")!
    const args = { path: "a.txt", old_string: "alpha", new_string: "ALPHA" }
    const p = (await t.preview!(args, ctx)) as { baseHash?: string }
    expect(p.baseHash).toStartWith("sha256:")
    writeFileSync(join(dir, "a.txt"), "alpha\nchanged behind your back\n")
    const r = await reg.run("edit_file", args, ctx, { expectedHash: p.baseHash })
    expect(r.ok).toBe(false)
    expect(r.output).toContain("changed since it was approved")
    expect(readFileSync(join(dir, "a.txt"), "utf8")).toBe("alpha\nchanged behind your back\n")
    const p2 = (await t.preview!(args, ctx)) as { baseHash?: string }
    expect((await reg.run("edit_file", args, ctx, { expectedHash: p2.baseHash })).ok).toBe(true)
  })
  test("write_file checks existing content and 'did not exist'", async () => {
    const t = reg.get("write_file")!
    const args = { path: "new.txt", content: "n\n" }
    const p = (await t.preview!(args, ctx)) as { baseHash?: string }
    writeFileSync(join(dir, "new.txt"), "someone else\n")
    const r = await reg.run("write_file", args, ctx, { expectedHash: p.baseHash })
    expect(r.ok).toBe(false)
    expect(r.output).toContain("changed since it was approved")
    expect(readFileSync(join(dir, "new.txt"), "utf8")).toBe("someone else\n")
    const p2 = (await t.preview!(args, ctx)) as { baseHash?: string }
    expect((await reg.run("write_file", args, ctx, { expectedHash: p2.baseHash })).ok).toBe(true)
  })
})

describe("fix round 1: registry", () => {
  test("no double Error prefix and arguments must be an object", async () => {
    const r = await reg.run("list_dir", { path: "a.txt" }, ctx)
    expect(r.output.startsWith("Error: Error:")).toBe(false)
    for (const bad of [null, [1], "x", 3]) {
      const x = await reg.run("read_file", bad as never, ctx)
      expect(x).toEqual({ ok: false, output: "Error: arguments must be a JSON object" })
    }
  })
  test.skipIf(isRoot)("a generic fs error has a single Error prefix", async () => {
    mkdirSync(join(dir, "nope"))
    chmodSync(join(dir, "nope"), 0)
    try {
      const r = await reg.run("list_dir", { path: "nope" }, ctx)
      expect(r.output).toStartWith("Error: EACCES")
    } finally {
      chmodSync(join(dir, "nope"), 0o755)
    }
  })
})

describe("fix round 1: bash", () => {
  test("a command that starts with a dash does not become an option", async () => {
    const r = await reg.run("bash", { command: "-n" }, ctx)
    expect(r.ok).toBe(false)
    expect(r.output).toContain("command not found")
  })
  test("stragglers holding the pipes are reported", async () => {
    const r = await reg.run("bash", { command: "sleep 30 & echo started" }, ctx)
    expect(r.output).toContain("started")
    expect(r.output).toContain("background process(es) you started were stopped when this command finished")
  })
  test("death by signal is reported as such", async () => {
    const r = await reg.run("bash", { command: "kill -9 $$" }, ctx)
    expect(r.ok).toBe(false)
    expect(r.output).toContain("[killed by signal SIGKILL]")
    expect(r.output).not.toContain("exit code 137")
  })
  test("cwd must be a directory", async () => {
    const r = await reg.run("bash", { command: "pwd", cwd: "a.txt" }, ctx)
    expect(r.ok).toBe(false)
    expect(r.output).toContain("is not a directory")
    expect((await reg.run("bash", { command: "pwd", cwd: "src" }, ctx)).output).toBe(join(dir, "src"))
  })
  test("opts.env adds variables and undefined removes them", async () => {
    const cmd = 'printf "%s|%s|%s" "$CHIMP_X" "${HOME-unset}" "$GIT_PAGER"'
    expect((await reg.run("bash", { command: cmd }, ctx)).output).toBe(`|${process.env.HOME}|cat`)
    const r = await reg.run("bash", { command: cmd }, ctx, { env: { CHIMP_X: "1", HOME: undefined, GIT_PAGER: "less" } })
    expect(r.output).toBe("1|unset|less")
  })
})

describe("write_file and edit_file never write a new [REDACTED:…] placeholder", () => {
  test("a new marker is refused (new file, overwrite, edit); one already in the file may stay", async () => {
    const neu = await reg.run("write_file", { path: "conf/.env", content: "OPENROUTER_API_KEY=[REDACTED:openrouter]\n" }, ctx)
    expect(neu.ok).toBe(false)
    expect(neu.output).toContain("[REDACTED:openrouter] is a redaction placeholder")
    expect(existsSync(join(dir, "conf"))).toBe(false)
    writeFileSync(join(dir, ".env"), "OPENROUTER_API_KEY=sk-or-v1-real\nPORT=1\n")
    const over = await reg.run("write_file", { path: ".env", content: "OPENROUTER_API_KEY=[REDACTED:openrouter]\nPORT=2\n" }, ctx)
    expect([over.ok, readFileSync(join(dir, ".env"), "utf8")]).toEqual([false, "OPENROUTER_API_KEY=sk-or-v1-real\nPORT=1\n"])
    const edit = await reg.run("edit_file", { path: ".env", old_string: "PORT=1", new_string: "PORT=2\nGROQ=[REDACTED:loaded-key]" }, ctx)
    expect(edit.ok).toBe(false)
    expect(edit.output).toContain("do not write it")
    // una "[REDACTED:" suelta (p. ej. en una plantilla) en un archivo nuevo también
    expect((await reg.run("write_file", { path: "r.ts", content: "const m = `[REDACTED:${t}]`\n" }, ctx)).ok).toBe(false)
    // el mismo marcador ya estaba en el archivo (documentación, pruebas): se conserva, pero no se agrega otra copia
    writeFileSync(join(dir, "doc.md"), "Keys show up as [REDACTED:openrouter].\n")
    const more = await reg.run("edit_file", { path: "doc.md", old_string: "show up as", new_string: "appear as [REDACTED:openrouter] or" }, ctx)
    expect(more.ok).toBe(false)
    const keep = await reg.run("edit_file", { path: "doc.md", old_string: "show up as [REDACTED:openrouter]", new_string: "appear as [REDACTED:openrouter]" }, ctx)
    expect(keep.ok).toBe(true)
    expect((await reg.run("write_file", { path: "doc.md", content: "Only [REDACTED:openrouter].\n" }, ctx)).ok).toBe(true)
    // otro tipo de marcador no estaba
    expect((await reg.run("edit_file", { path: "doc.md", old_string: "Only", new_string: "[REDACTED:github] and" }, ctx)).ok).toBe(false)
    expect(readFileSync(join(dir, "doc.md"), "utf8")).toBe("Only [REDACTED:openrouter].\n")
    // la vista previa (el diálogo de permiso) muestra el mismo error
    const pv = await reg.get("write_file")!.preview!({ path: "n.txt", content: "[REDACTED:aws]" }, ctx)
    expect(pv).toMatchObject({ kind: "error", message: expect.stringContaining("redaction placeholder") })
  })

  test("fix 2: markers are counted (a file with one marker in its docs and a real key keeps the key)", async () => {
    const key = "sk-or-v1-" + "0123456789abcdef".repeat(4)
    const setup = `Keys show up as [REDACTED:openrouter].\n\nexport OPENROUTER_API_KEY=${key}\n`
    writeFileSync(join(dir, "setup.md"), setup)
    // el modelo ve dos marcadores (el de la documentación y la llave redactada) y reescribe el archivo tal cual lo vio
    const seen = "Keys show up as [REDACTED:openrouter].\n\nexport OPENROUTER_API_KEY=[REDACTED:openrouter]\nexport X=1\n"
    const w = await reg.run("write_file", { path: "setup.md", content: seen }, ctx)
    expect(w.ok).toBe(false)
    expect(w.output).toContain("[REDACTED:openrouter] is a redaction placeholder")
    expect(readFileSync(join(dir, "setup.md"), "utf8")).toBe(setup)
    // con edit_file: new_string no puede tener más marcadores que old_string
    expect((await reg.run("edit_file", { path: "setup.md", old_string: "Keys show up as", new_string: "Keys ([REDACTED:openrouter]) show up as" }, ctx)).ok).toBe(false)
    expect((await reg.run("edit_file", { path: "setup.md", old_string: "show up as [REDACTED:openrouter].", new_string: "appear as [REDACTED:openrouter] and [REDACTED:openrouter]." }, ctx)).ok).toBe(false)
    // el mismo número pasa, y la llave real sigue ahí
    expect((await reg.run("edit_file", { path: "setup.md", old_string: "show up as [REDACTED:openrouter].", new_string: "appear as [REDACTED:openrouter]." }, ctx)).ok).toBe(true)
    expect((await reg.run("edit_file", { path: "setup.md", old_string: "export OPENROUTER", new_string: "export X=1\nexport OPENROUTER" }, ctx)).ok).toBe(true)
    expect(readFileSync(join(dir, "setup.md"), "utf8")).toBe(`Keys appear as [REDACTED:openrouter].\n\nexport X=1\nexport OPENROUTER_API_KEY=${key}\n`)
    // write_file con el mismo número de marcadores que el archivo (o menos) pasa
    writeFileSync(join(dir, "doc2.md"), "A [REDACTED:openrouter] and B [REDACTED:openrouter].\n")
    expect((await reg.run("write_file", { path: "doc2.md", content: "Only [REDACTED:openrouter] twice: [REDACTED:openrouter].\n" }, ctx)).ok).toBe(true)
    expect((await reg.run("write_file", { path: "doc2.md", content: "x [REDACTED:openrouter] y [REDACTED:openrouter] z [REDACTED:openrouter]\n" }, ctx)).ok).toBe(false)
    // un "[REDACTED:" suelto en el archivo no autoriza un marcador completo
    writeFileSync(join(dir, "s.ts"), "const m = `[REDACTED:${t}]`\n")
    expect((await reg.run("edit_file", { path: "s.ts", old_string: "const m", new_string: "// e.g. [REDACTED:openrouter]\nconst m" }, ctx)).ok).toBe(false)
  })
})