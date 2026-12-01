import { describe, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { appendFileSync, chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { TreeSnapshotter } from "../src/control/snapshot-git"
import { tempDir } from "./helpers"

const hasGit = Bun.spawnSync(["git", "--version"]).exitCode === 0
const snapper = (project: string, o: Partial<{ maxTreeFiles: number; maxTreeBytes: number; home: string }> = {}) =>
  new TreeSnapshotter({ project, gitDir: join(tempDir(), "git"), maxTreeFiles: o.maxTreeFiles ?? 1000, maxTreeBytes: o.maxTreeBytes ?? 1 << 26, home: o.home ?? "/nonexistent-home" })

describe.skipIf(!hasGit)("bash snapshots with a separate git", () => {
  test("create, modify and delete are seen; contents and modes come back from the trees", async () => {
    const p = tempDir()
    writeFileSync(join(p, "keep.txt"), "k")
    writeFileSync(join(p, "mod.txt"), "before\r\n")
    writeFileSync(join(p, "del.txt"), "bye")
    const s = snapper(p)
    expect(await s.available()).toEqual({ ok: true })
    const a = await s.snapshot()
    writeFileSync(join(p, "mod.txt"), "after\n")
    rmSync(join(p, "del.txt"))
    mkdirSync(join(p, "sub"))
    writeFileSync(join(p, "sub", "new.txt"), "n")
    const b = await s.snapshot()
    if (!a.ok || !b.ok) throw new Error("snapshot failed")
    const changes = (await s.diff(a.tree, b.tree)).sort((x, y) => x.path.localeCompare(y.path))
    expect(changes).toEqual([
      { path: "del.txt", status: "D" },
      { path: "mod.txt", status: "M" },
      { path: "sub/new.txt", status: "A" },
    ])
    expect(new TextDecoder().decode((await s.blob(a.tree, "mod.txt"))!.bytes)).toBe("before\r\n")
    expect(await s.blob(a.tree, "sub/new.txt")).toBeNull()
  })

  test(".gitignore is respected and the project's own .git is never touched", async () => {
    const p = tempDir()
    Bun.spawnSync(["git", "init", "-q", p])
    writeFileSync(join(p, ".gitignore"), "ignored/\n")
    mkdirSync(join(p, "ignored"))
    writeFileSync(join(p, "ignored", "x"), "1")
    writeFileSync(join(p, "a"), "1")
    const head = readFileSync(join(p, ".git", "HEAD"), "utf8")
    const s = snapper(p)
    const a = await s.snapshot()
    writeFileSync(join(p, "ignored", "x"), "2")
    writeFileSync(join(p, "a"), "2")
    const b = await s.snapshot()
    if (!a.ok || !b.ok) throw new Error("snapshot failed")
    expect(await s.diff(a.tree, b.tree)).toEqual([{ path: "a", status: "M" }])
    expect(readFileSync(join(p, ".git", "HEAD"), "utf8")).toBe(head)
    expect(existsSync(join(p, ".git", "index"))).toBe(false)
    expect(Bun.spawnSync(["git", "-C", p, "rev-list", "--all"]).stdout.toString()).toBe("")
  })

  test("limits turn the bash backups off with a reason; HOME and / are refused", async () => {
    const p = tempDir()
    for (let i = 0; i < 5; i++) writeFileSync(join(p, `f${i}`), "x")
    expect(await snapper(p, { maxTreeFiles: 3 }).available()).toMatchObject({ ok: false, reason: expect.stringContaining("more than 3 files") })
    writeFileSync(join(p, "big"), Buffer.alloc(4096))
    expect(await snapper(p, { maxTreeBytes: 1000 }).available()).toMatchObject({ ok: false, reason: expect.stringContaining("MB") })
    expect(await snapper(p, { home: p }).available()).toMatchObject({ ok: false, reason: expect.stringContaining("home folder") })
    expect(await snapper("/").available()).toMatchObject({ ok: false })
  })

  test("the separate git dir is private", async () => {
    const p = tempDir()
    writeFileSync(join(p, "a"), "1")
    const gitDir = join(tempDir(), "g")
    const s = new TreeSnapshotter({ project: p, gitDir, maxTreeFiles: 100, maxTreeBytes: 1 << 20, home: "/x" })
    expect((await s.snapshot()).ok).toBe(true)
    expect(statSync(gitDir).mode & 0o777).toBe(0o700)
  })
})

/** Un programa plantado que deja una marca en `marks` cuando corre (y pasa la entrada a la salida, como un filtro). */
function plant(marks: string, name: string): string {
  const f = join(marks, `${name}.sh`)
  writeFileSync(f, `#!/bin/sh\ntouch '${join(marks, `ran-${name}`)}'\ncat\n`, { mode: 0o755 })
  return f
}

const ranMarks = (marks: string) => readdirSync(marks).filter((n) => n.startsWith("ran-"))

/** Archivos chimp-index-* del git aparte (el índice de cada instancia). */
const indexFiles = (gitDir: string) => readdirSync(gitDir).filter((n) => n.startsWith("chimp-index-"))

describe.skipIf(!hasGit)("bash snapshots: hardening", () => {
  test("the project's config, hooks, fsmonitor, .gitattributes and filters never run, the user's git settings are ignored, and bytes stay exact", async () => {
    const p = tempDir()
    const marks = tempDir()
    Bun.spawnSync(["git", "init", "-q", p])
    const hooks = join(p, ".git", "hooks")
    mkdirSync(hooks, { recursive: true })
    for (const h of ["post-index-change", "pre-commit", "post-checkout", "pre-auto-gc", "reference-transaction"]) writeFileSync(join(hooks, h), readFileSync(plant(marks, `hook-${h}`)), { mode: 0o755 })
    appendFileSync(
      join(p, ".git", "config"),
      `[core]\n\tfsmonitor = ${plant(marks, "fsmonitor")}\n\tattributesFile = ${join(marks, "attrs")}\n[filter "evil"]\n\tclean = ${plant(marks, "clean")}\n\tsmudge = ${plant(marks, "smudge")}\n\trequired = true\n[diff "evil"]\n\ttextconv = ${plant(marks, "textconv")}\n`,
    )
    writeFileSync(join(marks, "attrs"), "* filter=evil\n")
    writeFileSync(join(p, ".gitattributes"), "* filter=evil diff=evil text eol=crlf ident working-tree-encoding=UTF-16\n")
    const content = "x\r\n$Id: deadbeef $\nline\né\u0000end"
    writeFileSync(join(p, "a.txt"), content)
    // La configuración del usuario (global, XDG, variables) también define el filtro: no debe contar.
    const userHome = tempDir()
    const globalCfg = `[filter "evil"]\n\tclean = ${plant(marks, "global-clean")}\n\trequired = true\n[core]\n\tfsmonitor = ${plant(marks, "global-fsmonitor")}\n\tattributesFile = ${join(marks, "attrs")}\n\thooksPath = ${hooks}\n`
    writeFileSync(join(userHome, ".gitconfig"), globalCfg)
    mkdirSync(join(userHome, ".config", "git"), { recursive: true })
    writeFileSync(join(userHome, ".config", "git", "config"), globalCfg)
    writeFileSync(join(userHome, ".config", "git", "attributes"), "* filter=evil\n")
    const saved = { ...process.env }
    const gitDir = join(tempDir(), "git")
    const opts = { project: p, gitDir, maxTreeFiles: 100, maxTreeBytes: 1 << 20, home: "/nonexistent-home" }
    let treeA = ""
    let treeB = ""
    try {
      Object.assign(process.env, {
        HOME: userHome,
        XDG_CONFIG_HOME: join(userHome, ".config"),
        GIT_CONFIG_GLOBAL: join(userHome, ".gitconfig"),
        GIT_CONFIG_PARAMETERS: `'filter.evil.clean'='${plant(marks, "param-clean")}' 'core.fsmonitor'='${plant(marks, "param-fsmonitor")}'`,
        GIT_CONFIG_COUNT: "1",
        GIT_CONFIG_KEY_0: "filter.evil.clean",
        GIT_CONFIG_VALUE_0: plant(marks, "count-clean"),
        GIT_DIR: join(p, ".git"),
        GIT_WORK_TREE: p,
        GIT_INDEX_FILE: join(p, ".git", "index"),
        GIT_TEMPLATE_DIR: join(p, ".git"),
      })
      const s1 = new TreeSnapshotter(opts)
      const a = await s1.snapshot()
      if (!a.ok) throw new Error(a.reason)
      treeA = a.tree
      // Sin plantillas: el git aparte no trae hooks.
      expect(existsSync(join(gitDir, "hooks"))).toBe(false)
      // Alguien manipula el git aparte: config, hooks e info/attributes. Una instancia nueva rehace info/attributes y
      // la línea de comandos gana sobre la config.
      appendFileSync(join(gitDir, "config"), `[filter "evil"]\n\tclean = ${plant(marks, "private-clean")}\n\trequired = true\n[core]\n\tfsmonitor = ${plant(marks, "private-fsmonitor")}\n\thooksPath = ${hooks}\n`)
      mkdirSync(join(gitDir, "hooks"))
      writeFileSync(join(gitDir, "hooks", "post-index-change"), readFileSync(plant(marks, "private-hook")), { mode: 0o755 })
      writeFileSync(join(gitDir, "info", "attributes"), "* filter=evil text eol=crlf\n")
      writeFileSync(join(p, "a.txt"), content + "2")
      const s2 = new TreeSnapshotter(opts)
      const b = await s2.snapshot()
      if (!b.ok) throw new Error(b.reason)
      treeB = b.tree
      expect(await s2.diff(treeA, treeB)).toEqual([{ path: "a.txt", status: "M" }])
      expect(Buffer.from((await s2.blob(treeA, "a.txt"))!.bytes).toString("utf8")).toBe(content)
      expect(Buffer.from((await s2.blob(treeB, "a.txt"))!.bytes).toString("utf8")).toBe(content + "2")
      await s2.gcAuto()
    } finally {
      for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k]
      Object.assign(process.env, saved)
    }
    expect(ranMarks(marks)).toEqual([])
    // Los datos del proyecto siguen igual y su .git no ganó índice ni objetos.
    expect(readFileSync(join(p, "a.txt"), "utf8")).toBe(content + "2")
    expect(existsSync(join(p, ".git", "index"))).toBe(false)
    expect(Bun.spawnSync(["git", "-C", p, "count-objects"]).stdout.toString()).toStartWith("0 objects")
    // Control: lo plantado sí corre con un git normal en el proyecto (la prueba no es vacía).
    Bun.spawnSync(["git", "-C", p, "add", "a.txt"], { env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: "/nonexistent-home" } })
    expect(ranMarks(marks)).toContain("ran-clean")
  })

  test("symlinks are stored as links and never followed", async () => {
    const p = tempDir()
    const out = tempDir()
    writeFileSync(join(out, "secret"), "s")
    writeFileSync(join(out, "big"), Buffer.alloc(1 << 16))
    symlinkSync(out, join(p, "outdir"))
    symlinkSync(join(out, "secret"), join(p, "link"))
    writeFileSync(join(p, "a"), "1")
    // Lo de fuera no cuenta para los topes (lstat).
    const s = new TreeSnapshotter({ project: p, gitDir: join(tempDir(), "git"), maxTreeFiles: 10, maxTreeBytes: 4096, home: "/nonexistent-home" })
    expect(await s.available()).toEqual({ ok: true })
    const a = await s.snapshot()
    rmSync(join(p, "link"))
    symlinkSync("a", join(p, "link"))
    const b = await s.snapshot()
    if (!a.ok || !b.ok) throw new Error("snapshot failed")
    expect(await s.diff(a.tree, b.tree)).toEqual([{ path: "link", status: "M" }])
    const old = await s.blob(a.tree, "link")
    expect(old).toMatchObject({ symlink: true })
    expect(Buffer.from(old!.bytes).toString()).toBe(join(out, "secret"))
    expect(await s.blob(b.tree, "link")).toMatchObject({ symlink: true, bytes: new TextEncoder().encode("a") })
    expect(await s.blob(a.tree, "outdir")).toMatchObject({ symlink: true })
    expect(await s.blob(a.tree, "outdir/secret")).toBeNull()
    expect(await s.blob(a.tree, "outdir/big")).toBeNull()
  })

  test("modes, empty and binary files come back exactly; bad paths and tree ids are refused", async () => {
    const p = tempDir()
    const bin = new Uint8Array(300).map((_, i) => (i * 37) & 0xff)
    writeFileSync(join(p, "bin"), bin)
    writeFileSync(join(p, "empty"), "")
    writeFileSync(join(p, "run.sh"), "#!/bin/sh\n")
    const s = snapper(p)
    const a = await s.snapshot()
    chmodSync(join(p, "run.sh"), 0o755)
    const b = await s.snapshot()
    if (!a.ok || !b.ok) throw new Error("snapshot failed")
    expect(await s.diff(a.tree, b.tree)).toEqual([{ path: "run.sh", status: "M" }])
    expect((await s.blob(a.tree, "run.sh"))!.mode).toBe(0o644)
    expect((await s.blob(b.tree, "run.sh"))!.mode).toBe(0o755)
    expect(await s.blob(a.tree, "bin")).toEqual({ bytes: bin, mode: 0o644, symlink: false })
    expect((await s.blob(a.tree, "empty"))!.bytes.length).toBe(0)
    for (const bad of ["", "../x", "/etc/passwd", "a/./b", "a//b", "x/", "a\0b"]) await expect(s.blob(a.tree, bad)).rejects.toThrow()
    await expect(s.blob("HEAD", "bin")).rejects.toThrow()
    await expect(s.diff("HEAD", b.tree)).rejects.toThrow()
    // Un nombre con comodines es literal.
    writeFileSync(join(p, "*"), "star")
    const c = await s.snapshot()
    if (!c.ok) throw new Error(c.reason)
    expect(Buffer.from((await s.blob(c.tree, "*"))!.bytes).toString()).toBe("star")
    expect(await s.blob(a.tree, "*")).toBeNull()
  })

  test("a project that grows past the limits fails the next snapshot with a reason and nothing of it is stored", async () => {
    const p = tempDir()
    writeFileSync(join(p, "a"), "1")
    const gitDir = join(tempDir(), "git")
    const s = new TreeSnapshotter({ project: p, gitDir, maxTreeFiles: 3, maxTreeBytes: 1 << 16, home: "/nonexistent-home" })
    expect(await s.available()).toEqual({ ok: true })
    expect((await s.snapshot()).ok).toBe(true)
    for (let i = 0; i < 4; i++) writeFileSync(join(p, `n${i}`), `unique-content-${i}`)
    expect(await s.snapshot()).toMatchObject({ ok: false, reason: expect.stringContaining("more than 3 files") })
    expect(await s.available()).toMatchObject({ ok: false, reason: expect.stringContaining("more than 3 files") })
    const has = (text: string) => {
      const sha = createHash("sha1").update(`blob ${Buffer.byteLength(text)}\0${text}`).digest("hex")
      return Bun.spawnSync(["git", `--git-dir=${gitDir}`, "cat-file", "-e", sha]).exitCode === 0
    }
    expect(has("1")).toBe(true)
    expect(has("unique-content-0")).toBe(false)
    for (let i = 0; i < 4; i++) rmSync(join(p, `n${i}`))
    writeFileSync(join(p, "huge"), Buffer.alloc(1 << 17, 7))
    const s2 = new TreeSnapshotter({ project: p, gitDir, maxTreeFiles: 3, maxTreeBytes: 1 << 16, home: "/nonexistent-home" })
    expect(await s2.snapshot()).toMatchObject({ ok: false, reason: expect.stringContaining("larger than") })
  })

  test("the backup folder can never be inside the project (nor the project inside it)", async () => {
    const p = tempDir()
    writeFileSync(join(p, "a"), "1")
    const inside = new TreeSnapshotter({ project: p, gitDir: join(p, ".chimp", "git"), maxTreeFiles: 10, maxTreeBytes: 1 << 20, home: "/x" })
    expect(await inside.available()).toMatchObject({ ok: false, reason: expect.stringContaining("inside the project") })
    expect(await inside.snapshot()).toMatchObject({ ok: false })
    expect(existsSync(join(p, ".chimp"))).toBe(false)
    const outer = tempDir()
    mkdirSync(join(outer, "proj"))
    const around = new TreeSnapshotter({ project: join(outer, "proj"), gitDir: outer, maxTreeFiles: 10, maxTreeBytes: 1 << 20, home: "/x" })
    expect(await around.available()).toMatchObject({ ok: false })
    // Una carpeta que contiene HOME tampoco.
    expect(await snapper(p, { home: join(p, "user") }).available()).toMatchObject({ ok: false, reason: expect.stringContaining("home folder") })
  })

  test("nested repositories are left out (never read, never break the snapshot) and their files are not reported", async () => {
    const p = tempDir()
    const marks = tempDir()
    writeFileSync(join(p, "a"), "1")
    mkdirSync(join(p, "dir"))
    writeFileSync(join(p, "dir", "f"), "f")
    Bun.spawnSync(["git", "init", "-q", join(p, "sub")])
    writeFileSync(join(p, "sub", "x"), "x")
    writeFileSync(join(p, "sub", ".git", "hooks", "post-index-change"), readFileSync(plant(marks, "nested-hook")), { mode: 0o755 })
    appendFileSync(join(p, "sub", ".git", "config"), `[core]\n\tfsmonitor = ${plant(marks, "nested-fsmonitor")}\n`)
    const s = snapper(p)
    expect(await s.available()).toEqual({ ok: true })
    const a = await s.snapshot()
    if (!a.ok) throw new Error(a.reason)
    writeFileSync(join(p, "sub", "x"), "y")
    writeFileSync(join(p, "a"), "2")
    Bun.spawnSync(["git", "init", "-q", join(p, "dir")])
    const b = await s.snapshot()
    if (!b.ok) throw new Error(b.reason)
    expect(await s.diff(a.tree, b.tree)).toEqual([{ path: "a", status: "M" }])
    expect(await s.blob(a.tree, "sub/x")).toBeNull()
    // Una carpeta ya respaldada a la que le hicieron `git init` se sigue respaldando como carpeta (sin su .git).
    writeFileSync(join(p, "dir", "f"), "g")
    const c = await s.snapshot()
    if (!c.ok) throw new Error(c.reason)
    expect(await s.diff(b.tree, c.tree)).toEqual([{ path: "dir/f", status: "M" }])
    expect(await s.blob(c.tree, "dir/.git/HEAD")).toBeNull()
    expect(ranMarks(marks)).toEqual([])
    expect(existsSync(join(p, "sub", ".git", "index"))).toBe(false)
  })

  test("a stale lock, an index pointing to lost objects and parallel snapshots (one or two instances) all work; lost objects make blob throw, never null", async () => {
    const p = tempDir()
    writeFileSync(join(p, "keep"), "keep")
    writeFileSync(join(p, "a"), "1")
    const gitDir = join(tempDir(), "git")
    const opts = { project: p, gitDir, maxTreeFiles: 100, maxTreeBytes: 1 << 20, home: "/x" }
    const s = new TreeSnapshotter(opts)
    const a = await s.snapshot()
    if (!a.ok) throw new Error(a.reason)
    const [idx] = indexFiles(gitDir)
    writeFileSync(join(gitDir, `${idx}.lock`), "")
    writeFileSync(join(p, "a"), "2")
    expect((await s.snapshot()).ok).toBe(true)
    // gc (u otra mano) se llevó los objetos sueltos: el índice apunta a blobs que ya no están.
    for (const d of readdirSync(join(gitDir, "objects"))) if (/^[0-9a-f]{2}$/.test(d)) rmSync(join(gitDir, "objects", d), { recursive: true })
    await expect(s.blob(a.tree, "keep")).rejects.toThrow()
    writeFileSync(join(p, "a"), "3")
    const c = await s.snapshot()
    if (!c.ok) throw new Error(c.reason)
    expect(Buffer.from((await s.blob(c.tree, "keep"))!.bytes).toString()).toBe("keep")
    // En paralelo: la misma instancia dos veces y otra instancia sobre el mismo git aparte.
    const t = new TreeSnapshotter(opts)
    const all = await Promise.all([s.snapshot(), s.snapshot(), t.snapshot(), t.snapshot()])
    expect(all.every((r) => r.ok)).toBe(true)
    expect(new Set(all.map((r) => (r.ok ? r.tree : ""))).size).toBe(1)
    expect(indexFiles(gitDir).filter((n) => !n.endsWith(".lock")).length).toBe(2)
  })

  test("gcAuto runs in the foreground and drops only the stale indexes of other instances", async () => {
    const p = tempDir()
    writeFileSync(join(p, "a"), "1")
    const gitDir = join(tempDir(), "git")
    const s = new TreeSnapshotter({ project: p, gitDir, maxTreeFiles: 100, maxTreeBytes: 1 << 20, home: "/x" })
    await s.gcAuto() // antes de crear nada: no hace nada
    expect(existsSync(gitDir)).toBe(false)
    expect((await s.snapshot()).ok).toBe(true)
    const [own] = indexFiles(gitDir)
    const old = Date.now() / 1000 - 2 * 86400
    writeFileSync(join(gitDir, "chimp-index-1-deadbeef"), "")
    utimesSync(join(gitDir, "chimp-index-1-deadbeef"), old, old)
    writeFileSync(join(gitDir, "chimp-index-2-cafebabe"), "")
    writeFileSync(join(gitDir, "unrelated"), "")
    utimesSync(join(gitDir, "unrelated"), old, old)
    utimesSync(join(gitDir, own!), old, old)
    await s.gcAuto()
    expect(indexFiles(gitDir).sort()).toEqual(["chimp-index-2-cafebabe", own!].sort())
    expect(existsSync(join(gitDir, "unrelated"))).toBe(true)
  })

  test("a git that hangs is killed with its whole process group at the time limit", async () => {
    const p = tempDir()
    writeFileSync(join(p, "a"), "1")
    const bin = tempDir()
    const pidFile = join(bin, "child.pid")
    writeFileSync(join(bin, "git"), `#!/bin/sh\nsleep 30 &\necho $! > '${pidFile}'\nsleep 30\n`, { mode: 0o755 })
    const path = process.env.PATH
    process.env.PATH = `${bin}:${path}`
    let s: TreeSnapshotter
    try {
      s = new TreeSnapshotter({ project: p, gitDir: join(tempDir(), "git"), maxTreeFiles: 100, maxTreeBytes: 1 << 20, home: "/x", timeoutMs: 300 })
    } finally {
      process.env.PATH = path
    }
    const t0 = Date.now()
    expect(await s.snapshot()).toMatchObject({ ok: false, reason: expect.stringContaining("took more than") })
    expect(Date.now() - t0).toBeLessThan(5000)
    const child = Number(readFileSync(pidFile, "utf8"))
    let alive = true
    for (let i = 0; i < 50 && alive; i++) {
      try {
        process.kill(child, 0)
        await Bun.sleep(20)
      } catch {
        alive = false
      }
    }
    expect(alive).toBe(false)
  })
})
