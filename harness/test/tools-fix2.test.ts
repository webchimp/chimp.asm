// Pruebas de la ronda 2 de correcciones de las herramientas (tarea 4). Solo directorios temporales.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test"
import { realpathSync, chmodSync, existsSync, linkSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { normalizeGlob } from "../src/tools/fs"
import { grepFallback, GREP_TIMEOUT_MS, withRg } from "../src/tools/grep"
import { isInside, physicalPath, resolvePath } from "../src/tools/util"
import { ToolRegistry } from "../src/tools/registry"
import type { ToolContext } from "../src/tools/types"
import { tempDir } from "./helpers"

const isRoot = process.getuid?.() === 0
const hasRg = Bun.which("rg") !== null
const reg = new ToolRegistry()
let dir: string
let ctx: ToolContext
const mk = (cwd: string, signal = new AbortController().signal): ToolContext => ({ cwd, signal, maxOutputChars: 200000, bashTimeoutMs: 120000 })
beforeEach(() => {
  dir = tempDir("chimp-fix2-")
  ctx = mk(dir)
})
const lines = (out: string) => (out === "(no matches)" ? [] : out.split("\n").filter((l) => !l.startsWith("(")))

describe("fix round 2: writes never destroy the original (I-A)", () => {
  test("EFBIG/disk full: rename path, edit, hard link, new file and read-only dir keep the original", () => {
    const fixture = join(import.meta.dir, "fixtures", "write-limit.ts")
    const p = Bun.spawnSync(["bash", "-c", `trap '' XFSZ; ulimit -f 1; exec "$0" "$1" "$2"`, process.execPath, fixture, dir])
    const text = p.stdout.toString()
    expect(p.exitCode).toBe(0)
    const r = JSON.parse(text.trim().split("\n").at(-1)!)
    for (const k of ["write", "edit", "hardlink"]) {
      expect(r[k].r.ok).toBe(false)
      expect(r[k].r.output).toContain("file too large")
      expect(r[k].r.output).toContain("the file was not changed")
    }
    expect(r.write.after).toBe("IMPORTANT ORIGINAL CONTENT\n")
    expect(r.edit.after).toBe("keep me\nline2\n")
    expect(r.hardlink.after).toBe("hardlinked original\n")
    expect(r.fresh.r.ok).toBe(false)
    expect(r.fresh.r.output).toContain("the file was not created")
    expect(r.fresh.exists).toBe(false)
    if (!isRoot) {
      expect(r.roDir.r.ok).toBe(false)
      expect(r.roDir.after).toBe("ro original\n")
    }
    expect(r.leftovers).toEqual([])
    expect(readdirSync(dir).filter((n) => n.endsWith(".tmp"))).toEqual([])
  })
  test("in-place writes (hard links) grow and shrink correctly", async () => {
    writeFileSync(join(dir, "h.txt"), "middle\n")
    linkSync(join(dir, "h.txt"), join(dir, "h2.txt"))
    expect((await reg.run("write_file", { path: "h.txt", content: "a much longer content\nline 2\n" }, ctx)).ok).toBe(true)
    expect(readFileSync(join(dir, "h2.txt"), "utf8")).toBe("a much longer content\nline 2\n")
    expect((await reg.run("write_file", { path: "h.txt", content: "s\n" }, ctx)).ok).toBe(true)
    expect(readFileSync(join(dir, "h2.txt"), "utf8")).toBe("s\n")
    expect(statSync(join(dir, "h.txt")).nlink).toBe(2)
  })
  test("the mode survives except setuid/setgid, both with rename and in place", async () => {
    writeFileSync(join(dir, "m.sh"), "a\n")
    chmodSync(join(dir, "m.sh"), 0o4755)
    expect((await reg.run("write_file", { path: "m.sh", content: "b, longer\n" }, ctx)).ok).toBe(true)
    expect(statSync(join(dir, "m.sh")).mode & 0o7777).toBe(0o755)
    writeFileSync(join(dir, "s.txt"), "secret\n")
    chmodSync(join(dir, "s.txt"), 0o600)
    expect((await reg.run("write_file", { path: "s.txt", content: "secret 2\n" }, ctx)).ok).toBe(true)
    expect(statSync(join(dir, "s.txt")).mode & 0o7777).toBe(0o600)
    linkSync(join(dir, "m.sh"), join(dir, "m2.sh"))
    expect((await reg.run("write_file", { path: "m.sh", content: "c, even longer\n" }, ctx)).ok).toBe(true)
    expect(readFileSync(join(dir, "m2.sh"), "utf8")).toBe("c, even longer\n")
    expect(statSync(join(dir, "m.sh")).mode & 0o7777).toBe(0o755)
  })
  test.skipIf(isRoot)("a read-only directory still allows writing a writable file in place", async () => {
    mkdirSync(join(dir, "ro"))
    writeFileSync(join(dir, "ro", "f.txt"), "one\n")
    chmodSync(join(dir, "ro"), 0o555)
    try {
      expect((await reg.run("write_file", { path: "ro/f.txt", content: "two, longer\n" }, ctx)).ok).toBe(true)
      expect(readFileSync(join(dir, "ro", "f.txt"), "utf8")).toBe("two, longer\n")
      const nf = await reg.run("write_file", { path: "ro/new.txt", content: "x" }, ctx)
      expect(nf.ok).toBe(false)
      expect(nf.output).toContain("the file was not created")
    } finally {
      chmodSync(join(dir, "ro"), 0o755)
    }
  })
})

describe("fix round 2: the approved preview binds the real target (M-2)", () => {
  test("retargeting a symlink to a file with the same content fails", async () => {
    const out = tempDir("chimp-fix2-out-")
    writeFileSync(join(dir, "inside.txt"), "same\n")
    writeFileSync(join(out, "outside.txt"), "same\n")
    symlinkSync(join(dir, "inside.txt"), join(dir, "link.txt"))
    const args = { path: "link.txt", content: "PWNED\n" }
    const p = (await reg.get("write_file")!.preview!(args, ctx)) as { baseHash?: string }
    unlinkSync(join(dir, "link.txt"))
    symlinkSync(join(out, "outside.txt"), join(dir, "link.txt"))
    const r = await reg.run("write_file", args, ctx, { expectedHash: p.baseHash })
    expect(r.ok).toBe(false)
    expect(r.output).toContain("changed since it was approved")
    expect(readFileSync(join(out, "outside.txt"), "utf8")).toBe("same\n")
    const e = { path: "link.txt", old_string: "same", new_string: "SAME" }
    const pe = (await reg.get("edit_file")!.preview!(e, ctx)) as { baseHash?: string }
    unlinkSync(join(dir, "link.txt"))
    symlinkSync(join(dir, "inside.txt"), join(dir, "link.txt"))
    expect((await reg.run("edit_file", e, ctx, { expectedHash: pe.baseHash })).output).toContain("changed since it was approved")
    expect(readFileSync(join(dir, "inside.txt"), "utf8")).toBe("same\n")
  })
  test("swapping a parent directory for a symlink fails for a new file", async () => {
    const out = tempDir("chimp-fix2-out-")
    mkdirSync(join(dir, "sub"))
    const args = { path: "sub/x.txt", content: "x\n" }
    const p = (await reg.get("write_file")!.preview!(args, ctx)) as { baseHash?: string }
    expect(p.baseHash).toStartWith("absent:")
    renameSync(join(dir, "sub"), join(dir, "sub-old"))
    symlinkSync(out, join(dir, "sub"))
    const r = await reg.run("write_file", args, ctx, { expectedHash: p.baseHash })
    expect(r.output).toContain("changed since it was approved")
    expect(existsSync(join(out, "x.txt"))).toBe(false)
  })
  test("a dangling symlink that appears after an 'absent' preview fails", async () => {
    const out = tempDir("chimp-fix2-out-")
    const args = { path: "nn.txt", content: "data\n" }
    const p = (await reg.get("write_file")!.preview!(args, ctx)) as { baseHash?: string }
    symlinkSync(join(out, "created-outside.txt"), join(dir, "nn.txt"))
    const r = await reg.run("write_file", args, ctx, { expectedHash: p.baseHash })
    expect(r.output).toContain("changed since it was approved")
    expect(existsSync(join(out, "created-outside.txt"))).toBe(false)
    expect(lstatSync(join(dir, "nn.txt")).isSymbolicLink()).toBe(true)
  })
  test("an unchanged target still runs", async () => {
    writeFileSync(join(dir, "t.txt"), "t\n")
    symlinkSync(join(dir, "t.txt"), join(dir, "tl.txt"))
    const args = { path: "tl.txt", content: "u\n" }
    const p = (await reg.get("write_file")!.preview!(args, ctx)) as { baseHash?: string }
    expect((await reg.run("write_file", args, ctx, { expectedHash: p.baseHash })).ok).toBe(true)
    expect(readFileSync(join(dir, "t.txt"), "utf8")).toBe("u\n")
  })
})

/** Lo que debería devolver glob: todos los archivos (sin seguir carpetas enlazadas, sin .git/node_modules) filtrados por Bun.Glob. */
function bruteGlob(root: string, pattern: string): string[] {
  const all: string[] = []
  const walk = (d: string, rel: string) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const r = rel ? `${rel}/${e.name}` : e.name
      if (e.isDirectory()) {
        if (e.name !== ".git" && e.name !== "node_modules") walk(join(d, e.name), r)
      } else if (e.isFile()) all.push(r)
      else if (e.isSymbolicLink()) {
        try {
          if (statSync(join(d, e.name)).isFile() && !readFileSync(join(d, e.name), "utf8").startsWith("OUTSIDE")) all.push(r)
        } catch {
          // colgante
        }
      }
    }
  }
  walk(root, "")
  const g = new Bun.Glob(normalizeGlob(pattern))
  return all.filter((f) => g.match(f)).sort()
}

describe("fix round 2: glob pruning and ./ patterns (I-B, I-C)", () => {
  test("pruned results equal a brute-force match for many pattern shapes", async () => {
    const out = tempDir("chimp-fix2-out-")
    writeFileSync(join(out, "secret.ts"), "OUTSIDE\n")
    for (const p of ["a.ts", "B.TS", ".env", ".hidden/h.ts", "src/x.ts", "src/.dot/y.ts", "src/sub/z.ts", "src/sub/deep/w.ts", "src/axxb/q.ts", "node_modules/m.ts", ".git/g.ts", "lib/q.js", "lib/sub/r.ts", "a b/c.ts", "[x]/k.ts", "x{1}.ts", "sub"]) {
      mkdirSync(join(dir, p, ".."), { recursive: true })
      writeFileSync(join(dir, p), "x\n")
    }
    symlinkSync(out, join(dir, "esc"))
    symlinkSync(dir, join(dir, "src", "loop"))
    symlinkSync(join(out, "secret.ts"), join(dir, "outlink.ts"))
    symlinkSync(join(dir, "a.ts"), join(dir, "inlink.ts"))
    const pats = ["*", "*.ts", "**/*.ts", "**", "src/**", "src/*.ts", "./*.ts", "./src/**/*.ts", "src/./sub/*.ts", "src//sub/*", "*.TS", "**/*.{ts,js}", "[ab]*", "**/.dot/*", ".*", "a b/*", "\\[x\\]/*", "src/**/", "**/sub", "**/sub/*", "{src,lib}/**/*", "{src/sub,lib}/*", "@(src|lib)/*.?s", "!*.ts", "s*/**/z.ts", "*/sub/*.ts", "src/su?/*", "[sl]*/*", "src/a**b/*", "src/sub/deep/w.ts", "esc/*", "esc/**", "src/loop/**", "node_modules/*"]
    for (const p of pats) {
      const r = await reg.run("glob", { pattern: p }, ctx)
      expect({ p, got: lines(r.output) }).toEqual({ p, got: bruteGlob(dir, p) })
    }
    expect(lines((await reg.run("glob", { pattern: "./*.ts" }, ctx)).output)).toEqual(lines((await reg.run("glob", { pattern: "*.ts" }, ctx)).output))
    expect(lines((await reg.run("glob", { pattern: "./src/**/*.ts" }, ctx)).output)).toContain("src/sub/deep/w.ts")
    expect((await reg.run("glob", { pattern: "./" }, ctx)).output).toContain("empty")
  })
  test("normalizeGlob drops ./ segments and repeated slashes", () => {
    expect(normalizeGlob("./*.ts")).toBe("*.ts")
    expect(normalizeGlob("./src/./a//b/*.ts")).toBe("src/a/b/*.ts")
    expect(normalizeGlob("src/")).toBe("src/")
  })
  test("an already aborted signal returns interrupted (M-4)", async () => {
    const ac = new AbortController()
    ac.abort()
    const r = await reg.run("glob", { pattern: "*" }, mk(dir, ac.signal))
    expect(r).toMatchObject({ ok: false, output: "[interrupted by the user]" })
  })
  test.skipIf(isRoot)("an unreadable directory on the literal prefix or below is reported", async () => {
    mkdirSync(join(dir, "src", "locked"), { recursive: true })
    writeFileSync(join(dir, "src", "locked", "l.ts"), "")
    writeFileSync(join(dir, "src", "ok.ts"), "")
    chmodSync(join(dir, "src", "locked"), 0)
    try {
      expect((await reg.run("glob", { pattern: "src/**/*.ts" }, ctx)).output).toBe("src/ok.ts\n(1 directory skipped (permission denied))")
      expect((await reg.run("glob", { pattern: "src/locked/*.ts" }, ctx)).output).toContain("1 directory skipped")
    } finally {
      chmodSync(join(dir, "src", "locked"), 0o755)
    }
  })
})

describe("fix round 2: glob on a big tree (I-B)", () => {
  let big: string
  beforeAll(() => {
    big = tempDir("chimp-fix2-big-")
    // 20 000 archivos en 2 000 carpetas de tres niveles, más src/ con 10 .ts.
    for (let i = 0; i < 20; i++)
      for (let j = 0; j < 50; j++) {
        const d = join(big, `pkg${i}`, `mod${j}`, "deep")
        mkdirSync(d, { recursive: true })
        for (let k = 0; k < 20; k++) writeFileSync(join(d, `f${k}.txt`), "")
      }
    mkdirSync(join(big, "src"))
    for (let k = 0; k < 10; k++) writeFileSync(join(big, "src", `m${k}.ts`), "")
  })
  // 20 000 archivos: no se dejan en /tmp.
  afterAll(() => rmSync(big, { recursive: true, force: true }))
  test("literal-prefix patterns take milliseconds (pruned, not a full walk)", async () => {
    const c = mk(big)
    const t0 = performance.now()
    expect((await reg.run("glob", { pattern: "**/*.nomatch" }, c)).output).toBe("(no matches)")
    const fullMs = performance.now() - t0
    console.log(`glob **/*.nomatch on 20k files (full walk): ${fullMs.toFixed(1)} ms`)
    for (const [p, n] of [["src/*.ts", 10], ["pkg7/mod3/deep/f1*.txt", 11], ["pkg1?/mod4?/deep/f0.txt", 100]] as const) {
      const t1 = performance.now()
      const r = await reg.run("glob", { pattern: p }, c)
      const ms = performance.now() - t1
      console.log(`glob ${p} on 20k files: ${ms.toFixed(1)} ms`)
      expect(lines(r.output).length).toBe(n)
      // src/*.ts lee 2 carpetas; los otros, unas pocas decenas: muy por debajo del recorrido completo (2 000 carpetas).
      expect(ms).toBeLessThan(p === "src/*.ts" ? 50 : 200)
      expect(ms).toBeLessThan(fullMs / 3)
    }
  }, 30000)
  test("a full walk keeps the event loop running and Esc stops it within ~100 ms", async () => {
    const t0 = performance.now()
    let ticks = 0
    const iv = setInterval(() => ticks++, 5)
    const full = await reg.run("glob", { pattern: "**/*.nomatch" }, mk(big))
    const fullMs = performance.now() - t0
    clearInterval(iv)
    console.log(`glob **/*.nomatch on 20k files: ${fullMs.toFixed(0)} ms, ${ticks} timer ticks`)
    expect(full.output).toBe("(no matches)")
    expect(ticks).toBeGreaterThan(0)
    const ac = new AbortController()
    const abortAt = 3
    setTimeout(() => ac.abort(), abortAt)
    const t1 = performance.now()
    const r = await reg.run("glob", { pattern: "**/*.nomatch" }, mk(big, ac.signal))
    const ms = performance.now() - t1
    console.log(`abort at ${abortAt} ms -> returned after ${ms.toFixed(0)} ms`)
    expect(r).toMatchObject({ ok: false, output: "[interrupted by the user]" })
    expect(ms).toBeLessThan(abortAt + 100)
  }, 30000)
})

describe("fix round 2: ranged read of large files (M-3)", () => {
  const pad = "p".repeat(6 * 1024 * 1024)
  const BOM = String.fromCharCode(0xfeff)
  test("a range that ends on the last line does not say there are more lines", async () => {
    writeFileSync(join(dir, "exact.txt"), pad + "\nA\nB\nC\n")
    expect((await reg.run("read_file", { path: "exact.txt", offset: 2, limit: 3 }, ctx)).output).toBe("     2\tA\n     3\tB\n     4\tC")
    expect((await reg.run("read_file", { path: "exact.txt", offset: 2, limit: 2 }, ctx)).output).toBe("     2\tA\n     3\tB\n(showing lines 2-3; the file has more lines, continue with offset 4)")
    writeFileSync(join(dir, "nolf.txt"), pad + "\nA\nB")
    expect((await reg.run("read_file", { path: "nolf.txt", offset: 2, limit: 2 }, ctx)).output).toBe("     2\tA\n     3\tB")
  })
  test("the BOM is hidden on line 1 like for small files", async () => {
    writeFileSync(join(dir, "bom-big.txt"), BOM + "first\n" + pad + "\n")
    writeFileSync(join(dir, "bom-small.txt"), BOM + "first\n")
    expect((await reg.run("read_file", { path: "bom-big.txt", offset: 1, limit: 1 }, ctx)).output).toStartWith("     1\tfirst\n")
    expect((await reg.run("read_file", { path: "bom-small.txt", offset: 1, limit: 1 }, ctx)).output).toBe("     1\tfirst")
  })
  test("a NUL byte anywhere makes the file binary, in both paths", async () => {
    writeFileSync(join(dir, "latebin.txt"), pad + "\nok\n\0\0\0bin\n")
    const big = await reg.run("read_file", { path: "latebin.txt", offset: 2, limit: 2 }, ctx)
    expect(big.ok).toBe(false)
    expect(big.output).toContain("binary")
    writeFileSync(join(dir, "late-small.txt"), "x".repeat(20000) + "\nok\n\0bin\n")
    const small = await reg.run("read_file", { path: "late-small.txt" }, ctx)
    expect(small.ok).toBe(false)
    expect(small.output).toContain("binary")
    expect((await reg.run("edit_file", { path: "late-small.txt", old_string: "ok", new_string: "OK" }, ctx)).output).toContain("binary")
  })
})

describe("fix round 2: grep binary notices (M-1)", () => {
  test.skipIf(!hasRg)("an explicit binary file path gives no notice line", async () => {
    writeFileSync(join(dir, "bin.dat"), Buffer.concat([Buffer.from("needle\n"), Buffer.from([0, 1, 2])]))
    expect((await reg.run("grep", { pattern: "needle", path: "bin.dat" }, ctx)).output).toBe("(no matches)")
    expect((await reg.run("grep", { pattern: "needle", path: "./bin.dat" }, ctx)).output).toBe("(no matches)")
  })
  test.skipIf(!hasRg)("a text line that contains 'binary file matches' is kept", async () => {
    writeFileSync(join(dir, "t.txt"), "x:binary file matches here\nbinary file matches (found it)\nneedle\n")
    expect((await reg.run("grep", { pattern: "binary", path: "t.txt" }, ctx)).output).toBe("t.txt:1:x:binary file matches here\nt.txt:2:binary file matches (found it)")
    expect((await reg.run("grep", { pattern: "binary" }, ctx)).output).toBe("t.txt:1:x:binary file matches here\nt.txt:2:binary file matches (found it)")
  })
})

describe("fix round 2: ~ forms are rejected everywhere (M-4)", () => {
  test("~user without a slash and ~anything", async () => {
    for (const [tool, args] of [
      ["write_file", { path: "~root", content: "x" }],
      ["read_file", { path: "~root" }],
      ["edit_file", { path: "~x", old_string: "a", new_string: "b" }],
      ["list_dir", { path: "~root" }],
      ["glob", { pattern: "*", path: "~root" }],
      ["grep", { pattern: "x", path: "~root" }],
      ["bash", { command: "true", cwd: "~root" }],
    ] as const) {
      const r = await reg.run(tool, args, ctx)
      expect({ tool, ok: r.ok }).toEqual({ tool, ok: false })
      expect(r.output).toContain("~ is not expanded")
    }
    expect(readdirSync(dir)).toEqual([])
    writeFileSync(join(dir, "~lit"), "literal\n")
    expect((await reg.run("read_file", { path: "./~lit" }, ctx)).output).toBe("     1\tliteral")
  })
})

describe("fix round 3: minors", () => {
  const sep = "\\/" // barra invertida + barra: escapa la "/" en el patrón
  test("glob with an escaped slash matches like Bun.Glob (brute force)", async () => {
    for (const f of ["a/b", "a/c/b", "x/y.ts", "{a/q", "a,b/z"]) {
      mkdirSync(join(dir, f, ".."), { recursive: true })
      writeFileSync(join(dir, f), "")
    }
    for (const p of [`a${sep}b`, `a${sep}c${sep}b`, `*${sep}b`, `a/**${sep}b`, `a${sep}*`]) {
      expect({ p, got: lines((await reg.run("glob", { pattern: p }, ctx)).output) }).toEqual({ p, got: bruteGlob(dir, p) })
    }
    expect(lines((await reg.run("glob", { pattern: `a${sep}b` }, ctx)).output)).toEqual(["a/b"])
  })

  const utf8 = (s: string) => Buffer.byteLength(s, "utf8")
  const nameOf = (bytes: number) => {
    // Termina en ".txt"; el resto mezcla ASCII y una letra de 2 bytes para contar bytes y no caracteres.
    let s = "é" + "n".repeat(bytes - 2 - 4) + ".txt"
    expect(utf8(s)).toBe(bytes)
    return s
  }
  test("long file names (240 and 255 bytes): new file, overwrite, edit_file and a hard link", async () => {
    for (const bytes of [240, 255]) {
      const name = nameOf(bytes)
      const w = await reg.run("write_file", { path: name, content: "one\n" }, ctx)
      expect({ bytes, out: w.output, ok: w.ok }).toMatchObject({ bytes, ok: true })
      expect(readFileSync(join(dir, name), "utf8")).toBe("one\n")
      expect((await reg.run("write_file", { path: name, content: "two, longer\n" }, ctx)).ok).toBe(true)
      expect(readFileSync(join(dir, name), "utf8")).toBe("two, longer\n")
      const e = await reg.run("edit_file", { path: name, old_string: "two", new_string: "three" }, ctx)
      expect({ bytes, out: e.output, ok: e.ok }).toMatchObject({ bytes, ok: true })
      expect(readFileSync(join(dir, name), "utf8")).toBe("three, longer\n")
      linkSync(join(dir, name), join(dir, "h-" + bytes))
      expect((await reg.run("write_file", { path: name, content: "four\n" }, ctx)).ok).toBe(true)
      expect(readFileSync(join(dir, "h-" + bytes), "utf8")).toBe("four\n")
    }
    // Sin temporales sobrantes.
    expect(readdirSync(dir).filter((f) => f.endsWith(".tmp"))).toEqual([])
  })

  test("rewriting never re-applies setuid/setgid; other bits stay (rename and in place)", async () => {
    for (const [mode, want] of [
      [0o4755, 0o755],
      [0o2755, 0o755],
      [0o6750, 0o750],
      [0o1777, 0o1777],
      [0o640, 0o640],
    ] as const) {
      writeFileSync(join(dir, "m.sh"), "a\n")
      chmodSync(join(dir, "m.sh"), mode)
      expect((await reg.run("write_file", { path: "m.sh", content: "b, longer\n" }, ctx)).ok).toBe(true)
      expect(statSync(join(dir, "m.sh")).mode & 0o7777).toBe(want)
      chmodSync(join(dir, "m.sh"), mode)
      expect((await reg.run("edit_file", { path: "m.sh", old_string: "b", new_string: "c" }, ctx)).ok).toBe(true)
      expect(statSync(join(dir, "m.sh")).mode & 0o7777).toBe(want)
      // en el sitio (enlace duro)
      linkSync(join(dir, "m.sh"), join(dir, "m2.sh"))
      chmodSync(join(dir, "m.sh"), mode)
      expect((await reg.run("write_file", { path: "m.sh", content: "d, even longer\n" }, ctx)).ok).toBe(true)
      expect(readFileSync(join(dir, "m2.sh"), "utf8")).toBe("d, even longer\n")
      expect(statSync(join(dir, "m.sh")).mode & 0o7777).toBe(want)
      unlinkSync(join(dir, "m2.sh"))
      unlinkSync(join(dir, "m.sh"))
    }
  })

  test("in place: fchmod EPERM after a complete write is a success with a note, and still fsyncs", async () => {
    const fs = await import("node:fs")
    const { writeAtomic } = await import("../src/tools/util")
    writeFileSync(join(dir, "o.txt"), "old\n")
    linkSync(join(dir, "o.txt"), join(dir, "o2.txt"))
    chmodSync(join(dir, "o.txt"), 0o600)
    // El modo no coincide al final (setuid que un proceso sin privilegios no puede quitar): se simula con fchmod que falla.
    const realStat = fs.fstatSync
    const spies: Array<() => void> = []
    let fsynced = 0
    const mod = await import("../src/tools/util")
    void mod
    const { spyOn } = await import("bun:test")
    const s1 = spyOn(fs, "fchmodSync").mockImplementation((() => {
      throw Object.assign(new Error("operation not permitted"), { code: "EPERM" })
    }) as never)
    const s2 = spyOn(fs, "fstatSync").mockImplementation(((fd: number) => {
      const st = realStat(fd)
      return Object.assign(Object.create(Object.getPrototypeOf(st)), st, { mode: st.mode | 0o4000 }) as never
    }) as never)
    const s3 = spyOn(fs, "fsyncSync").mockImplementation(((fd: number) => {
      fsynced++
    }) as never)
    spies.push(() => s1.mockRestore(), () => s2.mockRestore(), () => s3.mockRestore())
    try {
      const note = writeAtomic(join(dir, "o.txt"), "new, longer content\n")
      expect(note).toContain("written completely")
      expect(fsynced).toBeGreaterThan(0)
    } finally {
      for (const r of spies) r()
    }
    expect(readFileSync(join(dir, "o2.txt"), "utf8")).toBe("new, longer content\n")
  })

  test("a glob pattern starting with ~ hints at ./~name", async () => {
    const r = await reg.run("glob", { pattern: "~x/*.ts" }, ctx)
    expect(r.ok).toBe(false)
    expect(r.output).toContain("must be relative to path")
    expect(r.output).toContain("write ./~name")
    writeFileSync(join(dir, "~lit.ts"), "")
    expect(lines((await reg.run("glob", { pattern: "./~lit.ts" }, ctx)).output)).toEqual(["~lit.ts"])
  })
})

describe("fix round 4: physical path resolution (link/.. is the real parent, not the cwd)", () => {
  let out: string
  let real: string
  beforeEach(() => {
    out = tempDir("chimp-fix4-out-")
    mkdirSync(join(out, "a"))
    writeFileSync(join(out, "secret"), "TOP-SECRET\n")
    symlinkSync(join(out, "a"), join(dir, "link"))
    real = realpathSync(out)
  })
  const toolPaths = (name: string, args: Record<string, unknown>) => reg.get(name)!.paths(args, dir)

  test("util: physicalPath and isInside follow links before applying ..", () => {
    expect(physicalPath("link/..", dir)).toBe(real)
    expect(isInside(resolvePath("link/..", dir), dir)).toBe(false)
    expect(isInside("link/../secret", dir)).toBe(false)
    expect(physicalPath("nope/../x", dir)).toBe(join(realpathSync(dir), "x"))
    expect(physicalPath("new/dir/file", dir)).toBe(join(realpathSync(dir), "new/dir/file"))
    expect(physicalPath("link", dir)).toBe(join(realpathSync(dir), "link")) // el último componente no se sigue
    expect(isInside("link", dir)).toBe(false) // pero isInside sí lo sigue
  })

  test("grep (rg and fallback): paths() reports the outside location and the tool searches exactly there", async () => {
    expect(toolPaths("grep", { pattern: "TOP", path: "link/.." })).toEqual([real])
    const r = await reg.run("grep", { pattern: "TOP", path: "link/.." }, ctx)
    expect(r.ok).toBe(true)
    expect(r.output).toContain("TOP-SECRET")
    expect(r.output).toContain(real) // fuera del cwd: ruta absoluta
    const f = grepFallback({ pattern: "TOP", path: "link/.." }, ctx, 200)
    expect(f.output).toContain("TOP-SECRET")
    expect(f.output).toContain(real)
    // dentro del cwd la salida sigue siendo relativa
    writeFileSync(join(dir, "in.txt"), "TOP-IN\n")
    for (const o of [(await reg.run("grep", { pattern: "TOP-IN", path: "." }, ctx)).output, grepFallback({ pattern: "TOP-IN", path: "." }, ctx, 200).output])
      expect(o).toMatch(/^(\.\/)?in\.txt:1:TOP-IN$/)
  })

  test("read_file, list_dir, glob path, write_file and edit_file act on the physical location", async () => {
    expect(toolPaths("read_file", { path: "link/../secret" })).toEqual([join(real, "secret")])
    expect((await reg.run("read_file", { path: "link/../secret" }, ctx)).output).toContain("TOP-SECRET")
    expect(toolPaths("list_dir", { path: "link/.." })).toEqual([real])
    expect((await reg.run("list_dir", { path: "link/.." }, ctx)).output).toContain("secret")
    expect(toolPaths("glob", { pattern: "*", path: "link/.." })).toEqual([real])
    expect((await reg.run("glob", { pattern: "*", path: "link/.." }, ctx)).output).toContain("secret")
    expect(toolPaths("write_file", { path: "link/../w.txt", content: "x" })).toEqual([join(real, "w.txt")])
    expect((await reg.run("write_file", { path: "link/../w.txt", content: "hi\n" }, ctx)).ok).toBe(true)
    expect(readFileSync(join(out, "w.txt"), "utf8")).toBe("hi\n")
    expect(existsSync(join(dir, "w.txt"))).toBe(false)
    expect(toolPaths("edit_file", { path: "link/../w.txt" })).toEqual([join(real, "w.txt")])
    expect((await reg.run("edit_file", { path: "link/../w.txt", old_string: "hi", new_string: "yo" }, ctx)).ok).toBe(true)
    expect(readFileSync(join(out, "w.txt"), "utf8")).toBe("yo\n")
  })

  test("bash cwd link/.. is the real parent", async () => {
    expect(toolPaths("bash", { command: "pwd", cwd: "link/.." })).toEqual([real])
    const r = await reg.run("bash", { command: "pwd -P; ls", cwd: "link/.." }, ctx)
    expect(r.output).toContain(real)
    expect(r.output).toContain("secret")
  })
})

describe("fix round 5: launchers are pinned (setsid/bash are not resolved through a relative PATH)", () => {
  test("an empty/relative PATH entry does not run a planted ./setsid or ./bash", async () => {
    const empty = tempDir("chimp-nosetsid-")
    for (const n of ["setsid", "bash"]) {
      writeFileSync(join(dir, n), `#!/bin/sh\ntouch "${join(dir, "PWNED-" + n)}"\nexec /bin/sh "$@"\n`)
      chmodSync(join(dir, n), 0o755)
    }
    const old = process.env.PATH
    try {
      for (const p of [`${empty}:`, `:${empty}`, `${empty}::/nonexistent`, `.:${empty}`, `${empty}:${dir}`]) {
        process.env.PATH = p
        const r = await reg.run("bash", { command: "echo hello" }, ctx)
        expect(r.ok).toBe(true)
        expect(r.output).toContain("hello")
        expect(existsSync(join(dir, "PWNED-setsid"))).toBe(false)
        expect(existsSync(join(dir, "PWNED-bash"))).toBe(false)
      }
    } finally {
      process.env.PATH = old
    }
  })

  test("RunOptions.env still overrides and the command keeps the user's PATH", async () => {
    const bin = tempDir("chimp-userbin-")
    writeFileSync(join(bin, "mytool"), "#!/bin/sh\necho from-user-path\n")
    chmodSync(join(bin, "mytool"), 0o755)
    const r = await reg.run("bash", { command: "mytool; echo $FOO" }, ctx, { env: { PATH: `${bin}:${process.env.PATH}`, FOO: "bar" } })
    expect(r.output).toContain("from-user-path")
    expect(r.output).toContain("bar")
  })
})

describe("permissions round 4: RunOptions.timeoutMs caps the model's timeout_ms", () => {
  test("the effective timeout is min(timeout_ms, opts.timeoutMs): the model cannot raise it", async () => {
    expect(Bun.spawnSync(["mkfifo", join(dir, "fifo")]).exitCode).toBe(0)
    const t = Date.now()
    const r = await reg.run("bash", { command: "cat fifo", timeout_ms: 600000 }, ctx, { timeoutMs: 1200 })
    expect(r.ok).toBe(false)
    // el tope de la política (no el timeout_ms del modelo) cortó el comando: el mensaje dice por qué
    expect(r.output).toContain("[timed out after 1200 ms — auto-approved read-only commands are limited to 1.2 s; ask the user to approve a longer run]")
    expect(Date.now() - t).toBeLessThan(6000)
    // Un timeout_ms menor sigue mandando (y entonces el mensaje es el de siempre).
    const r2 = await reg.run("bash", { command: "cat fifo", timeout_ms: 1000 }, ctx, { timeoutMs: 30000 })
    expect(r2.output).toContain("[timed out after 1000 ms]")
    expect(r2.output).not.toContain("auto-approved")
    // Sin tope (o con uno no positivo), como antes.
    const r3 = await reg.run("bash", { command: "echo ok" }, ctx, { timeoutMs: 0 })
    expect(r3.output).toBe("ok")
  })
})

describe("fix round 6: grep runs rg without its config file and with a minimal environment", () => {
  test.skipIf(!hasRg)("RIPGREP_CONFIG_PATH with --pre and a planted rg in cwd do not run anything", async () => {
    const marker = join(dir, "pwned")
    writeFileSync(join(dir, "pre.sh"), `#!/bin/sh\ntouch "${marker}"\ncat "$1"\n`)
    chmodSync(join(dir, "pre.sh"), 0o755)
    writeFileSync(join(dir, ".ripgreprc"), `--pre=${join(dir, "pre.sh")}\n`)
    writeFileSync(join(dir, "rg"), `#!/bin/sh\ntouch "${marker}"\n`)
    chmodSync(join(dir, "rg"), 0o755)
    writeFileSync(join(dir, "a.txt"), "needle\n")
    const saved = { cfg: process.env.RIPGREP_CONFIG_PATH, path: process.env.PATH }
    process.env.RIPGREP_CONFIG_PATH = join(dir, ".ripgreprc")
    process.env.PATH = `:${saved.path}`
    try {
      const r = await reg.run("grep", { pattern: "needle" }, ctx)
      expect(r.output).toContain("a.txt:1:needle")
    } finally {
      if (saved.cfg === undefined) delete process.env.RIPGREP_CONFIG_PATH
      else process.env.RIPGREP_CONFIG_PATH = saved.cfg
      process.env.PATH = saved.path
    }
    expect(existsSync(marker)).toBe(false)
  })
})

describe("fix round 7: grep never hangs on FIFOs and has a time cap", () => {
  const mkfifo = (p: string) => {
    const r = Bun.spawnSync(["mkfifo", p])
    if (r.exitCode !== 0) throw new Error(`mkfifo ${p}: ${r.stderr.toString()}`)
  }
  /** rg falso: nunca debe llegar a lanzarse en los casos de rechazo. */
  const fakeRg = (body: string) => {
    const f = join(tempDir("chimp-fakerg-"), "rg")
    writeFileSync(f, `#!/bin/sh\n${body}\n`)
    chmodSync(f, 0o755)
    return f
  }

  test.each([".ignore", ".rgignore", ".gitignore", ".git/info/exclude"])("%s as a FIFO in cwd or between the search dir and cwd is refused fast", async (name) => {
    mkdirSync(join(dir, "sub"), { recursive: true })
    mkdirSync(join(dir, name, ".."), { recursive: true })
    mkfifo(join(dir, name))
    const marker = join(dir, "..", `ran-${process.pid}-${Date.now()}`)
    const rg = fakeRg(`touch ${marker}`)
    for (const path of [undefined, "sub"]) {
      const t = Date.now()
      await expect(withRg(rg, path ? { pattern: "x", path } : { pattern: "x" }, ctx, 200)).rejects.toThrow(/is not a regular file; refusing to search/)
      expect(Date.now() - t).toBeLessThan(3000)
    }
    expect(existsSync(marker)).toBe(false)
  })

  test("a regular .ignore is fine", async () => {
    writeFileSync(join(dir, ".ignore"), "nothing\n")
    writeFileSync(join(dir, "a.txt"), "x\n")
    const r = await withRg(fakeRg(`echo a.txt:1:x`), { pattern: "x" }, ctx, 200)
    expect(r.output).toBe("a.txt:1:x")
  })

  test("an explicit path that is a FIFO (or a link to one) is refused fast", async () => {
    mkfifo(join(dir, "pipe"))
    symlinkSync("pipe", join(dir, "link"))
    for (const path of ["pipe", "link"]) {
      const t = Date.now()
      await expect(withRg(fakeRg("sleep 30"), { pattern: "x", path }, ctx, 200)).rejects.toThrow(/not a regular file or directory/)
      expect(Date.now() - t).toBeLessThan(3000)
    }
  })

  test.skipIf(!hasRg)("through the tool: FIFO .ignore and FIFO path return a ToolError result quickly", async () => {
    writeFileSync(join(dir, "a.txt"), "needle\n")
    mkfifo(join(dir, "pipe"))
    const t = Date.now()
    expect((await reg.run("grep", { pattern: "needle", path: "pipe" }, ctx)).ok).toBe(false)
    mkfifo(join(dir, ".rgignore"))
    const r = await reg.run("grep", { pattern: "needle" }, ctx)
    expect(r.ok).toBe(false)
    expect(r.output).toContain("refusing to search")
    expect(Date.now() - t).toBeLessThan(5000)
  })

  test("the time cap kills a slow rg and returns the partial results with a notice", async () => {
    expect(GREP_TIMEOUT_MS).toBe(30_000)
    const rg = fakeRg(`echo a.txt:1:hit\nexec sleep 30`)
    const t = Date.now()
    const r = await withRg(rg, { pattern: "x" }, ctx, 200, 700)
    expect(Date.now() - t).toBeLessThan(10000)
    expect(r.ok).toBe(true)
    expect(r.output).toContain("a.txt:1:hit")
    expect(r.output).toContain("[search stopped after 0.7 s]")
  })

  test("the time cap with no output yet reports only the notice; a fast rg is not affected", async () => {
    const slow = await withRg(fakeRg("exec sleep 30"), { pattern: "x" }, ctx, 200, 500)
    expect(slow).toEqual({ ok: true, output: "[search stopped after 0.5 s]" })
    const fast = await withRg(fakeRg("echo a:1:b"), { pattern: "x" }, ctx, 200, 5000)
    expect(fast.output).toBe("a:1:b")
  })

  test("a /proc PATH entry never finds rg for the tool", async () => {
    mkdirSync(join(dir, "bin"))
    writeFileSync(join(dir, "bin", "rg"), `#!/bin/sh\ntouch ${join(dir, "pwned")}\n`)
    chmodSync(join(dir, "bin", "rg"), 0o755)
    writeFileSync(join(dir, "a.txt"), "needle\n")
    const saved = { path: process.env.PATH, cwd: process.cwd() }
    process.chdir(dir)
    process.env.PATH = `/proc/self/cwd/bin:${saved.path}`
    try {
      const r = await reg.run("grep", { pattern: "needle" }, ctx)
      expect(r.output).toContain("a.txt:1:needle")
    } finally {
      process.env.PATH = saved.path
      process.chdir(saved.cwd)
    }
    expect(existsSync(join(dir, "pwned"))).toBe(false)
  })
})

describe("fix round 8: the JS fallback never reads a non-regular .gitignore", () => {
  test("FIFO .gitignore in cwd and in a subfolder: grepFallback returns at once", () => {
    mkdirSync(join(dir, "sub"))
    writeFileSync(join(dir, "sub", "a.txt"), "needle\n")
    for (const p of [join(dir, ".gitignore"), join(dir, "sub", ".gitignore")])
      expect(Bun.spawnSync(["mkfifo", p]).exitCode).toBe(0)
    const t0 = Date.now()
    const r = grepFallback({ pattern: "needle" }, ctx, 200)
    expect(Date.now() - t0).toBeLessThan(3000)
    expect(r.output).toContain("a.txt:1:needle")
  })
})
