import { describe, expect, test } from "bun:test"
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, symlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { BackupFailed, ensurePrivateDir, sha256Hex, SnapshotStore, TargetChanged, TooLarge, UnsafeTarget, writeBytesAtomic } from "../src/control/snapshots"
import { projectRoot } from "../src/project"
import { tempDir } from "./helpers"

const store = (max = 1 << 20) => new SnapshotStore(join(tempDir(), "snap"), max)
const enc = (s: string) => new TextEncoder().encode(s)
const hasMkfifo = Bun.spawnSync(["sh", "-c", "command -v mkfifo"]).exitCode === 0

describe("snapshot store", () => {
  test("bytes come back exactly: CRLF, binary, empty, exec mode", () => {
    const s = store()
    const dir = tempDir()
    const cases: [string, Uint8Array, number][] = [
      ["crlf.txt", enc("a\r\nb\r\n"), 0o644],
      ["bin.dat", Uint8Array.from({ length: 256 }, (_, i) => i), 0o600],
      ["empty", new Uint8Array(0), 0o644],
      ["run.sh", enc("#!/bin/sh\necho hi\n"), 0o755],
    ]
    for (const [name, bytes, mode] of cases) {
      const p = join(dir, name)
      writeFileSync(p, bytes)
      chmodSync(p, mode)
      const st = s.capture(p)!
      writeFileSync(p, "changed")
      chmodSync(p, 0o600)
      s.restore(p, st, sha256Hex("changed"))
      expect(new Uint8Array(readFileSync(p))).toEqual(new Uint8Array(bytes))
      expect(statSync(p).mode & 0o777).toBe(mode)
    }
  })

  test("a file that did not exist is restored by deleting it; objects are private", () => {
    const s = store()
    const p = join(tempDir(), "new.txt")
    expect(s.capture(p)).toBeNull()
    writeFileSync(p, "x")
    s.restore(p, null, sha256Hex("x"))
    expect(existsSync(p)).toBe(false)
    const sha = s.put(enc("y"))
    expect(sha).toBe(sha256Hex("y"))
    const obj = join(s.root, "objects", sha.slice(0, 2), sha)
    expect(statSync(obj).mode & 0o777).toBe(0o600)
    expect(statSync(s.root).mode & 0o777).toBe(0o700)
    expect(statSync(join(s.root, "objects")).mode & 0o777).toBe(0o700)
  })

  test("a corrupt object fails verification on put and on get", () => {
    const s = store()
    const bytes = enc("hello")
    const sha = sha256Hex(bytes)
    const obj = join(s.root, "objects", sha.slice(0, 2), sha)
    mkdirSync(join(s.root, "objects", sha.slice(0, 2)), { recursive: true })
    writeFileSync(obj, "not hello")
    expect(() => s.put(bytes)).toThrow(BackupFailed)
    expect(() => s.get(sha)).toThrow(BackupFailed)
    expect(() => s.get("0".repeat(64))).toThrow(BackupFailed)
    expect(() => s.get("../../etc/passwd")).toThrow(BackupFailed)
    expect(s.has("../x")).toBe(false)
  })

  test("files over the limit are not backed up; a symlink is backed up through its target", () => {
    const s = store(4)
    const dir = tempDir()
    writeFileSync(join(dir, "big"), "12345")
    expect(() => s.capture(join(dir, "big"))).toThrow(TooLarge)
    expect(s.capture(join(dir, "big"), { store: false })).toEqual({ sha: sha256Hex("12345"), mode: statSync(join(dir, "big")).mode & 0o7777 })
    writeFileSync(join(dir, "t"), "abc")
    symlinkSync(join(dir, "t"), join(dir, "link"))
    expect(s.capture(join(dir, "link"))!.sha).toBe(sha256Hex("abc"))
    expect(s.current(join(dir, "nope"))).toBeNull()
  })

  test("projectRoot: the git top level, or the folder itself", async () => {
    const dir = realpathSync(tempDir())
    mkdirSync(join(dir, "a", "b"), { recursive: true })
    expect(await projectRoot(join(dir, "a", "b"))).toBe(join(dir, "a", "b"))
    const git = Bun.spawnSync(["git", "init", "-q", dir])
    if (git.exitCode === 0) expect(await projectRoot(join(dir, "a", "b"))).toBe(dir)
  })
})

describe("snapshot store: data safety", () => {
  test("restore refuses when the file is not in the expected state, and leaves it alone", () => {
    const s = store()
    const p = join(tempDir(), "f.txt")
    writeFileSync(p, "v1")
    const st = s.capture(p)!
    writeFileSync(p, "v2")
    expect(() => s.restore(p, st, sha256Hex("something else"))).toThrow(TargetChanged)
    expect(readFileSync(p, "utf8")).toBe("v2")
    // borrar: solo si el contenido es el esperado
    expect(() => s.restore(p, null, sha256Hex("v1"))).toThrow(TargetChanged)
    expect(() => s.restore(p, null, null)).toThrow(TargetChanged)
    expect(readFileSync(p, "utf8")).toBe("v2")
    s.restore(p, null, sha256Hex("v2"))
    expect(existsSync(p)).toBe(false)
    // ya no existe y se esperaba que no existiera: nada que hacer
    s.restore(p, null, null)
    // se esperaba ausente pero alguien lo creó
    writeFileSync(p, "user")
    expect(() => s.restore(p, st, null)).toThrow(TargetChanged)
    expect(readFileSync(p, "utf8")).toBe("user")
  })

  test("a missing backup object fails before the file is touched", () => {
    const s = store()
    const p = join(tempDir(), "f.txt")
    writeFileSync(p, "keep")
    expect(() => s.restore(p, { sha: "a".repeat(64), mode: 0o644 }, sha256Hex("keep"))).toThrow(BackupFailed)
    expect(readFileSync(p, "utf8")).toBe("keep")
  })

  test("non-regular files are refused (directory, FIFO) and nothing blocks", () => {
    const s = store()
    const dir = tempDir()
    mkdirSync(join(dir, "d"))
    expect(() => s.capture(join(dir, "d"))).toThrow(UnsafeTarget)
    expect(() => s.current(join(dir, "d"))).toThrow(UnsafeTarget)
    const sha = s.put(enc("x"))
    expect(() => s.restore(join(dir, "d"), { sha, mode: 0o644 }, null)).toThrow(UnsafeTarget)
    expect(statSync(join(dir, "d")).isDirectory()).toBe(true)
    if (hasMkfifo) {
      expect(Bun.spawnSync(["mkfifo", join(dir, "fifo")]).exitCode).toBe(0)
      expect(() => s.capture(join(dir, "fifo"))).toThrow(UnsafeTarget)
      expect(() => s.capture(join(dir, "fifo"), { store: false })).toThrow(UnsafeTarget)
      expect(() => s.restore(join(dir, "fifo"), null, null)).toThrow(UnsafeTarget)
      expect(statSync(join(dir, "fifo")).isFIFO()).toBe(true)
    }
    expect(() => s.capture("relative/path")).toThrow(UnsafeTarget)
    expect(() => s.capture(join(dir, "a\0b"))).toThrow(UnsafeTarget)
  })

  test("with a project, nothing outside it is captured, read or written, not even through a symlink", () => {
    const project = realpathSync(tempDir())
    const outside = realpathSync(tempDir("chimp-outside-"))
    writeFileSync(join(outside, "secret"), "outside")
    symlinkSync(join(outside, "secret"), join(project, "esc"))
    symlinkSync(outside, join(project, "escdir"))
    writeFileSync(join(project, "in.txt"), "in")
    const s = new SnapshotStore(join(tempDir(), "snap"), 1 << 20, project)
    const sha = s.put(enc("evil"))
    for (const p of [join(outside, "secret"), join(project, "esc"), join(project, "escdir", "secret"), join(project, "..", "x")]) {
      expect(() => s.capture(p)).toThrow(UnsafeTarget)
      expect(() => s.current(p)).toThrow(UnsafeTarget)
      expect(() => s.restore(p, { sha, mode: 0o644 }, sha256Hex("outside"))).toThrow(UnsafeTarget)
      expect(() => s.restore(p, null, sha256Hex("outside"))).toThrow(UnsafeTarget)
    }
    expect(readFileSync(join(outside, "secret"), "utf8")).toBe("outside")
    expect(s.capture(join(project, "in.txt"))!.sha).toBe(sha256Hex("in"))
  })

  test("a dangling symlink is refused instead of being written through", () => {
    const s = store()
    const dir = tempDir()
    symlinkSync(join(dir, "missing-target"), join(dir, "dl"))
    expect(() => s.capture(join(dir, "dl"))).toThrow(UnsafeTarget)
    const sha = s.put(enc("x"))
    expect(() => s.restore(join(dir, "dl"), { sha, mode: 0o644 }, null)).toThrow(UnsafeTarget)
    expect(existsSync(join(dir, "missing-target"))).toBe(false)
  })

  test("restoring through a symlink writes its target and keeps the link", () => {
    const s = store()
    const dir = tempDir()
    writeFileSync(join(dir, "t"), "old")
    symlinkSync(join(dir, "t"), join(dir, "link"))
    const st = s.capture(join(dir, "link"))!
    writeFileSync(join(dir, "t"), "new")
    s.restore(join(dir, "link"), st, sha256Hex("new"))
    expect(readFileSync(join(dir, "t"), "utf8")).toBe("old")
    expect(realpathSync(join(dir, "link"))).toBe(realpathSync(join(dir, "t")))
  })

  test("setuid and setgid are never recorded nor restored; invalid modes are refused", () => {
    const s = store()
    const dir = tempDir()
    const p = join(dir, "suid")
    writeFileSync(p, "x")
    chmodSync(p, 0o4755)
    if ((statSync(p).mode & 0o4000) !== 0) expect(s.capture(p)!.mode).toBe(0o755)
    const sha = s.put(enc("y"))
    s.restore(p, { sha, mode: 0o6755 }, sha256Hex("x"))
    expect(statSync(p).mode & 0o7777).toBe(0o755)
    s.restore(p, { sha: s.put(enc("z")), mode: 0o1644 }, sha256Hex("y"))
    expect(readFileSync(p, "utf8")).toBe("z")
    expect(() => s.restore(p, { sha, mode: -1 }, sha256Hex("z"))).toThrow(BackupFailed)
    expect(() => s.restore(p, { sha, mode: 0o17777 }, sha256Hex("z"))).toThrow(BackupFailed)
  })

  test("restore recreates missing folders and leaves no temporary files", () => {
    const s = store()
    const dir = tempDir()
    const p = join(dir, "x", "y", "f.txt")
    const sha = s.put(enc("deep"))
    s.restore(p, { sha, mode: 0o640 }, null)
    expect(readFileSync(p, "utf8")).toBe("deep")
    expect(statSync(p).mode & 0o777).toBe(0o640)
    expect(readdirSync(join(dir, "x", "y"))).toEqual(["f.txt"])
    // ya está así: no se reescribe (conserva el inodo)
    const ino = statSync(p).ino
    s.restore(p, { sha, mode: 0o640 }, sha)
    expect(statSync(p).ino).toBe(ino)
  })

  test("objectBytes and forget only count and delete backup objects", () => {
    const s = store()
    const a = s.put(enc("aaaa"))
    const b = s.put(enc("bb"))
    writeFileSync(join(s.root, "index.json"), "[]")
    writeFileSync(join(s.root, "objects", a.slice(0, 2), "notes.txt"), "not an object")
    expect(s.objectBytes()).toBe(6)
    expect(s.forget(new Set([a]))).toBe(1)
    expect(s.has(a)).toBe(true)
    expect(s.has(b)).toBe(false)
    expect(existsSync(join(s.root, "index.json"))).toBe(true)
    expect(existsSync(join(s.root, "objects", a.slice(0, 2), "notes.txt"))).toBe(true)
    expect(s.objectBytes()).toBe(4)
    expect(store().objectBytes()).toBe(0)
    expect(store().forget(new Set())).toBe(0)
  })

  test("writeBytesAtomic and ensurePrivateDir", () => {
    const dir = tempDir()
    const sub = join(dir, "open")
    mkdirSync(sub, { mode: 0o755 })
    chmodSync(sub, 0o755)
    ensurePrivateDir(sub)
    expect(statSync(sub).mode & 0o777).toBe(0o700)
    writeFileSync(join(dir, "file"), "x")
    expect(() => ensurePrivateDir(join(dir, "file"))).toThrow()
    const p = join(sub, "data.json")
    writeBytesAtomic(p, enc("{}\n"), 0o600)
    writeBytesAtomic(p, enc("{\"a\":1}\n"), 0o4600)
    expect(readFileSync(p, "utf8")).toBe("{\"a\":1}\n")
    expect(statSync(p).mode & 0o7777).toBe(0o600)
    expect(readdirSync(sub)).toEqual(["data.json"])
    expect(() => writeBytesAtomic(join(dir, "no-such-dir", "f"), enc("x"), 0o600)).toThrow()
  })

  test("projectRoot follows symlinks and ignores a GIT_DIR in the environment", async () => {
    const dir = realpathSync(tempDir())
    mkdirSync(join(dir, "real"))
    symlinkSync(join(dir, "real"), join(dir, "via"))
    expect(await projectRoot(join(dir, "via"))).toBe(join(dir, "real"))
    const other = realpathSync(tempDir())
    if (Bun.spawnSync(["git", "init", "-q", other]).exitCode !== 0) return
    const saved = process.env.GIT_DIR
    process.env.GIT_DIR = join(other, ".git")
    try {
      expect(await projectRoot(join(dir, "real"))).toBe(join(dir, "real"))
    } finally {
      if (saved === undefined) delete process.env.GIT_DIR
      else process.env.GIT_DIR = saved
    }
  })
})
