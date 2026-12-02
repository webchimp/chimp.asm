import { describe, expect, spyOn, test } from "bun:test"
import * as fs from "node:fs"
import {
  chmodSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import {
  BackupFailed,
  ensurePrivateDir,
  FORGET_GRACE_MS,
  HardLinked,
  sha256Hex,
  SnapshotStore,
  TargetChanged,
  TooLarge,
  UnsafeTarget,
  writeBytesAtomic,
} from "../src/control/snapshots"
import { projectRoot } from "../src/project"
import { tempDir } from "./helpers"

const store = (max = 1 << 20) => new SnapshotStore(join(tempDir(), "snap"), max)
const enc = (s: string) => new TextEncoder().encode(s)
const hasMkfifo = Bun.spawnSync(["sh", "-c", "command -v mkfifo"]).exitCode === 0
const objPath = (s: SnapshotStore, sha: string) => join(s.root, "objects", sha.slice(0, 2), sha)
/** Deja un objeto como si nadie lo usara hace dos horas (más que FORGET_GRACE_MS). */
const age = (s: SnapshotStore, sha: string) => {
  const t = new Date(Date.now() - 2 * FORGET_GRACE_MS)
  utimesSync(objPath(s, sha), t, t)
}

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

  test("a corrupt object fails verification on get; put rewrites it and verifies it again", () => {
    const s = store()
    const bytes = enc("hello")
    const sha = sha256Hex(bytes)
    const obj = join(s.root, "objects", sha.slice(0, 2), sha)
    mkdirSync(join(s.root, "objects", sha.slice(0, 2)), { recursive: true })
    writeFileSync(obj, "not hello")
    expect(() => s.get(sha)).toThrow(BackupFailed)
    expect(s.put(bytes)).toBe(sha)
    expect(new TextDecoder().decode(s.get(sha))).toBe("hello")
    expect(statSync(obj).mode & 0o777).toBe(0o600)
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
    // en una ruta registrada, una carpeta o un FIFO es un cambio del archivo (/undo pregunta), no una ruta insegura
    expect(() => s.current(join(dir, "d"))).toThrow(TargetChanged)
    const sha = s.put(enc("x"))
    expect(() => s.restore(join(dir, "d"), { sha, mode: 0o644 }, null)).toThrow(TargetChanged)
    expect(statSync(join(dir, "d")).isDirectory()).toBe(true)
    if (hasMkfifo) {
      expect(Bun.spawnSync(["mkfifo", join(dir, "fifo")]).exitCode).toBe(0)
      expect(() => s.capture(join(dir, "fifo"))).toThrow(UnsafeTarget)
      expect(() => s.capture(join(dir, "fifo"), { store: false })).toThrow(UnsafeTarget)
      expect(() => s.current(join(dir, "fifo"))).toThrow(TargetChanged)
      expect(() => s.restore(join(dir, "fifo"), null, null)).toThrow(TargetChanged)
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

  test("restore and current never go through a symlink: the recorded real path is restored, the link is TargetChanged", () => {
    const s = store()
    const dir = realpathSync(tempDir())
    writeFileSync(join(dir, "t"), "old")
    symlinkSync(join(dir, "t"), join(dir, "link"))
    const st = s.capture(join(dir, "link"))!
    writeFileSync(join(dir, "t"), "new")
    expect(() => s.current(join(dir, "link"))).toThrow(TargetChanged)
    expect(() => s.restore(join(dir, "link"), st, sha256Hex("new"))).toThrow(TargetChanged)
    expect(() => s.restore(join(dir, "link"), null, sha256Hex("new"))).toThrow(TargetChanged)
    expect(readFileSync(join(dir, "t"), "utf8")).toBe("new")
    // por la ruta real (la que registra la Task 9 con targetIdentity) sí
    s.restore(join(dir, "t"), st, s.current(join(dir, "t")))
    expect(readFileSync(join(dir, "t"), "utf8")).toBe("old")
    expect(lstatSync(join(dir, "link")).isSymbolicLink()).toBe(true)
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
    // recién usados: dentro de la gracia nada se borra (otra instancia puede estar usándolos)
    expect(s.forget(new Set([a]))).toBe(0)
    expect(s.has(b)).toBe(true)
    age(s, a)
    age(s, b)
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

// Revisión adversarial de la Task 7 (rv-m7: adv.test.ts, probe2.test.ts, conc.ts, efbig.ts), ronda de arreglos 1.
const real = (prefix?: string) => realpathSync(tempDir(prefix))
const isRoot = process.getuid?.() === 0
const gitOk = Bun.spawnSync(["git", "--version"]).exitCode === 0

describe("snapshot store: symlinks at the recorded path (C1)", () => {
  test("Task 9/10 flow: the turn creates new.txt, then swaps it for a link to victim.txt; /undo must not delete victim.txt", () => {
    const P = real()
    const s = new SnapshotStore(join(real(), "snap"), 1 << 20, P)
    writeFileSync(join(P, "victim.txt"), "precious user data")
    const path = join(P, "new.txt")
    expect(s.capture(path)).toBeNull()
    writeFileSync(path, "model output")
    // mismo turno, bash: rm new.txt && ln -s victim.txt new.txt
    unlinkSync(path)
    symlinkSync("victim.txt", path)
    // current() distingue "ahora es un enlace" de "no existe"
    expect(() => s.current(path)).toThrow(TargetChanged)
    expect(() => s.restore(path, null, sha256Hex("precious user data"))).toThrow(TargetChanged)
    expect(() => s.restore(path, null, null)).toThrow(TargetChanged)
    expect(readFileSync(join(P, "victim.txt"), "utf8")).toBe("precious user data")
    expect(lstatSync(path).isSymbolicLink()).toBe(true)
  })

  test("restoring content when the path became a symlink later is TargetChanged; the link's target is not written", () => {
    const P = real()
    const s = new SnapshotStore(join(real(), "snap"), 1 << 20, P)
    writeFileSync(join(P, "a.txt"), "A original")
    writeFileSync(join(P, "other.txt"), "other content")
    const st = s.capture(join(P, "a.txt"))!
    unlinkSync(join(P, "a.txt"))
    symlinkSync("other.txt", join(P, "a.txt"))
    expect(() => s.restore(join(P, "a.txt"), st, sha256Hex("other content"))).toThrow(TargetChanged)
    expect(readFileSync(join(P, "other.txt"), "utf8")).toBe("other content")
  })

  test("a folder of the path swapped for a symlink (inside the project) is TargetChanged for current and restore", () => {
    const P = real()
    const s = new SnapshotStore(join(real(), "snap"), 1 << 20, P)
    mkdirSync(join(P, "d"))
    mkdirSync(join(P, "elsewhere"))
    writeFileSync(join(P, "d", "f"), "mine")
    writeFileSync(join(P, "elsewhere", "f"), "theirs")
    const st = s.capture(join(P, "d", "f"))!
    renameSync(join(P, "d"), join(P, "d.real"))
    symlinkSync(join(P, "elsewhere"), join(P, "d"))
    expect(() => s.current(join(P, "d", "f"))).toThrow(TargetChanged)
    expect(() => s.restore(join(P, "d", "f"), st, sha256Hex("theirs"))).toThrow(TargetChanged)
    expect(() => s.restore(join(P, "d", "f"), null, sha256Hex("theirs"))).toThrow(TargetChanged)
    expect(readFileSync(join(P, "elsewhere", "f"), "utf8")).toBe("theirs")
  })

  test("links to devices are refused without opening them", () => {
    const P = real()
    const s = new SnapshotStore(join(real(), "snap"), 1 << 20)
    symlinkSync("/dev/null", join(P, "null"))
    symlinkSync("/dev/zero", join(P, "zero"))
    for (const n of ["null", "zero"]) {
      expect(() => s.capture(join(P, n))).toThrow(UnsafeTarget)
      expect(() => s.capture(join(P, n), { store: false })).toThrow(UnsafeTarget)
      expect(() => s.current(join(P, n))).toThrow(BackupFailed)
      expect(() => s.restore(join(P, n), null, sha256Hex(""))).toThrow(BackupFailed)
    }
  })

  test("a dangling folder link pointing outside: restore creates nothing outside the project", () => {
    const P = real()
    const O = real("chimp-outside-")
    symlinkSync(join(O, "made", "deep"), join(P, "d"))
    for (const s of [new SnapshotStore(join(real(), "snap"), 1 << 20, P), new SnapshotStore(join(real(), "snap"), 1 << 20)]) {
      const sha = s.put(enc("x"))
      expect(() => s.restore(join(P, "d", "f"), { sha, mode: 0o644 }, null)).toThrow(BackupFailed)
    }
    expect(existsSync(join(O, "made"))).toBe(false)
  })
})

describe("snapshot store: paths must be normalized (M3)", () => {
  test("`.`, `..`, `//` and a trailing slash are refused instead of being collapsed", () => {
    const P = real()
    const O = real("chimp-outside-")
    mkdirSync(join(O, "sub"))
    symlinkSync(O, join(P, "out"))
    writeFileSync(join(P, "f"), "real")
    const s = new SnapshotStore(join(real(), "snap"), 1 << 20, P)
    const sha = s.put(enc("restored"))
    for (const p of [`${P}/nope/../f`, `${P}/./f`, `${P}//f`, `${P}/f/`, `${P}/out/sub/../../x`, `${P}/nope/../g`]) {
      expect(() => s.capture(p)).toThrow(UnsafeTarget)
      expect(() => s.current(p)).toThrow(UnsafeTarget)
      expect(() => s.restore(p, { sha, mode: 0o644 }, null)).toThrow(UnsafeTarget)
      expect(() => s.restore(p, null, sha256Hex("real"))).toThrow(UnsafeTarget)
    }
    expect(readdirSync(P).sort()).toEqual(["f", "out"])
    expect(readdirSync(O)).toEqual(["sub"])
    expect(existsSync(join(O, "..", "x"))).toBe(false)
    expect(readFileSync(join(P, "f"), "utf8")).toBe("real")
  })
})

describe("snapshot store: hard links are never written in place (C-1)", () => {
  test("ESCAPE: the turn swaps a.txt for a hard link to a file outside the project; /undo never writes the outside file", () => {
    const P = real()
    const O = real("chimp-outside-")
    const s = new SnapshotStore(join(real(), "snap"), 1 << 20, P)
    writeFileSync(join(P, "a.txt"), "A original")
    const before = s.capture(join(P, "a.txt"))!
    writeFileSync(join(O, "secret"), "OUTSIDE secret config")
    chmodSync(join(O, "secret"), 0o600)
    const secretIno = statSync(join(O, "secret")).ino
    // el turno: rm a.txt && ln O/secret a.txt
    unlinkSync(join(P, "a.txt"))
    linkSync(join(O, "secret"), join(P, "a.txt"))
    const cur = s.current(join(P, "a.txt"))
    expect(cur).toBe(sha256Hex("OUTSIDE secret config"))
    // por omisión: HardLinked (un TargetChanged: /undo pregunta) y nada cambia
    let err: unknown
    try {
      s.restore(join(P, "a.txt"), before, cur)
    } catch (e) {
      err = e
    }
    expect(err).toBeInstanceOf(HardLinked)
    expect(err).toBeInstanceOf(TargetChanged)
    expect((err as Error).message).toContain("has other hard links")
    expect(readFileSync(join(O, "secret"), "utf8")).toBe("OUTSIDE secret config")
    expect(statSync(join(P, "a.txt")).ino).toBe(secretIno)
    // con breakLinks: a.txt vuelve por rename (inodo nuevo); el de fuera queda intacto, con su modo y ya sin el enlace
    s.restore(join(P, "a.txt"), before, cur, { breakLinks: true })
    expect(readFileSync(join(P, "a.txt"), "utf8")).toBe("A original")
    expect(statSync(join(P, "a.txt")).ino).not.toBe(secretIno)
    expect(readFileSync(join(O, "secret"), "utf8")).toBe("OUTSIDE secret config")
    expect(statSync(join(O, "secret")).mode & 0o777).toBe(0o600)
    expect(statSync(join(O, "secret")).nlink).toBe(1)
    expect(readdirSync(O)).toEqual(["secret"])
    expect(readdirSync(P)).toEqual(["a.txt"])
  })

  test("a hard link the turn created where nothing existed is just removed; the other name is untouched", () => {
    const P = real()
    const O = real("chimp-outside-")
    const s = new SnapshotStore(join(real(), "snap"), 1 << 20, P)
    writeFileSync(join(O, "secret"), "OUTSIDE")
    linkSync(join(O, "secret"), join(P, "new.txt"))
    s.restore(join(P, "new.txt"), null, s.current(join(P, "new.txt")))
    expect(existsSync(join(P, "new.txt"))).toBe(false)
    expect(readFileSync(join(O, "secret"), "utf8")).toBe("OUTSIDE")
    expect(statSync(join(O, "secret")).nlink).toBe(1)
  })

  test("a hard link inside the project: refused by default; breakLinks restores this name only (even if read-only)", () => {
    const P = real()
    const s = new SnapshotStore(join(real(), "snap"), 1 << 20, P)
    writeFileSync(join(P, "a"), "original")
    chmodSync(join(P, "a"), 0o640)
    linkSync(join(P, "a"), join(P, "b"))
    const st = s.capture(join(P, "a"))!
    // ya como en `state`: no hay nada que hacer, ni error
    s.restore(join(P, "a"), st, sha256Hex("original"))
    // el turno edita en el sitio (como writeAtomic con nlink > 1): cambian los dos nombres
    const turn = "the turn wrote something longer"
    writeFileSync(join(P, "a"), turn)
    chmodSync(join(P, "a"), 0o444)
    expect(() => s.restore(join(P, "a"), st, sha256Hex(turn))).toThrow(HardLinked)
    expect(readFileSync(join(P, "a"), "utf8")).toBe(turn)
    expect(statSync(join(P, "a")).nlink).toBe(2)
    // el estado esperado manda antes que el enlace: otro contenido es TargetChanged (no HardLinked)
    let err: unknown
    try {
      s.restore(join(P, "a"), st, sha256Hex("something else"), { breakLinks: true })
    } catch (e) {
      err = e
    }
    expect(err).toBeInstanceOf(TargetChanged)
    expect(err).not.toBeInstanceOf(HardLinked)
    s.restore(join(P, "a"), st, sha256Hex(turn), { breakLinks: true })
    expect(readFileSync(join(P, "a"), "utf8")).toBe("original")
    expect(statSync(join(P, "a")).mode & 0o777).toBe(0o640)
    expect(statSync(join(P, "a")).nlink).toBe(1)
    // el otro nombre conserva lo que tenía (contenido y modo del turno)
    expect(readFileSync(join(P, "b"), "utf8")).toBe(turn)
    expect(statSync(join(P, "b")).mode & 0o777).toBe(0o444)
    expect(statSync(join(P, "b")).nlink).toBe(1)
    expect(readdirSync(P).sort()).toEqual(["a", "b"])
  })
})

describe("snapshot store: sizes (M6)", () => {
  test("exact limits, and get() never reads past maxFileBytes plus a small margin", () => {
    const P = real()
    const s5 = new SnapshotStore(join(real(), "snap"), 5)
    writeFileSync(join(P, "five"), "12345")
    writeFileSync(join(P, "six"), "123456")
    expect(s5.capture(join(P, "five"))!.sha).toBe(sha256Hex("12345"))
    expect(() => s5.capture(join(P, "six"))).toThrow(TooLarge)
    const s0 = new SnapshotStore(join(real(), "snap"), 0)
    writeFileSync(join(P, "empty"), "")
    writeFileSync(join(P, "one"), "1")
    expect(s0.capture(join(P, "empty"))!.sha).toBe(sha256Hex(""))
    expect(() => s0.capture(join(P, "one"))).toThrow(TooLarge)
    // un objeto grande (de otra configuración) no se carga entero con un tope chico
    const root = join(real(), "snap")
    const bigSha = new SnapshotStore(root, 1 << 20).put(new Uint8Array(200 * 1024).fill(7))
    expect(() => new SnapshotStore(root, 1024).get(bigSha)).toThrow(BackupFailed)
    expect(new SnapshotStore(root, 1 << 20).get(bigSha).length).toBe(200 * 1024)
  })
})

describe("snapshot store: object integrity (M2)", () => {
  test("a damaged, linked or FIFO object fails before the file is touched, and put repairs it", () => {
    const P = real()
    const s = new SnapshotStore(join(real(), "snap"), 1 << 20, P)
    writeFileSync(join(P, "f"), "orig")
    const st = s.capture(join(P, "f"))!
    writeFileSync(join(P, "f"), "turn")
    const obj = objPath(s, st.sha)
    // dañado
    writeFileSync(obj, "orIg")
    expect(() => s.restore(join(P, "f"), st, sha256Hex("turn"))).toThrow(BackupFailed)
    expect(readFileSync(join(P, "f"), "utf8")).toBe("turn")
    writeFileSync(join(P, "g"), "orig")
    expect(s.capture(join(P, "g"))!.sha).toBe(st.sha)
    expect(readFileSync(obj, "utf8")).toBe("orig")
    // enlace a un archivo del usuario con el contenido correcto: no se usa, y put lo cambia por un objeto propio
    unlinkSync(obj)
    writeFileSync(join(P, "h"), "orig")
    symlinkSync(join(P, "h"), obj)
    expect(() => s.restore(join(P, "f"), st, sha256Hex("turn"))).toThrow(BackupFailed)
    expect(readFileSync(join(P, "f"), "utf8")).toBe("turn")
    expect(s.put(enc("orig"))).toBe(st.sha)
    expect(lstatSync(obj).isFile()).toBe(true)
    expect(lstatSync(join(P, "h")).isFile()).toBe(true)
    // FIFO
    if (hasMkfifo) {
      unlinkSync(obj)
      expect(Bun.spawnSync(["mkfifo", obj]).exitCode).toBe(0)
      expect(() => s.restore(join(P, "f"), st, sha256Hex("turn"))).toThrow(BackupFailed)
      expect(readFileSync(join(P, "f"), "utf8")).toBe("turn")
      expect(s.put(enc("orig"))).toBe(st.sha)
      expect(lstatSync(obj).isFile()).toBe(true)
    }
    s.restore(join(P, "f"), st, sha256Hex("turn"))
    expect(readFileSync(join(P, "f"), "utf8")).toBe("orig")
  })

  test("store permissions with umask 0 and pre-existing open folders; restore keeps the exact mode under umask 077", () => {
    const old = process.umask(0)
    try {
      const root = join(real(), "snap")
      mkdirSync(join(root, "objects"), { recursive: true, mode: 0o777 })
      chmodSync(root, 0o777)
      chmodSync(join(root, "objects"), 0o777)
      const s = new SnapshotStore(root, 1 << 20)
      const sha = s.put(enc("q"))
      expect(statSync(objPath(s, sha)).mode & 0o777).toBe(0o600)
      expect(statSync(join(root, "objects", sha.slice(0, 2))).mode & 0o777).toBe(0o700)
      expect(statSync(join(root, "objects")).mode & 0o777).toBe(0o700)
      expect(statSync(root).mode & 0o777).toBe(0o700)
      process.umask(0o077)
      const P = real()
      s.restore(join(P, "x"), { sha, mode: 0o664 }, null)
      expect(statSync(join(P, "x")).mode & 0o777).toBe(0o664)
    } finally {
      process.umask(old)
    }
  })

  test("a folder without write permission: restore fails cleanly and the original stays", () => {
    if (isRoot) return
    const P = real()
    const s = new SnapshotStore(join(real(), "snap"), 1 << 20, P)
    mkdirSync(join(P, "ro"))
    writeFileSync(join(P, "ro", "f"), "orig")
    const st = s.capture(join(P, "ro", "f"))!
    writeFileSync(join(P, "ro", "f"), "turn")
    chmodSync(join(P, "ro"), 0o555)
    try {
      expect(() => s.restore(join(P, "ro", "f"), st, sha256Hex("turn"))).toThrow(BackupFailed)
      expect(() => s.restore(join(P, "ro", "f"), null, sha256Hex("turn"))).toThrow(BackupFailed)
      expect(readFileSync(join(P, "ro", "f"), "utf8")).toBe("turn")
      expect(readdirSync(join(P, "ro"))).toEqual(["f"])
    } finally {
      chmodSync(join(P, "ro"), 0o755)
    }
  })

  test("a full disk (EFBIG under ulimit -f): the original stays and no temporary file is left, also when breaking a hard link", () => {
    for (const mode of ["rename", "link"]) {
      const D = real("chimp-efbig-")
      mkdirSync(join(D, "proj"))
      const script = join(import.meta.dir, "fixtures", "snapshot-efbig.ts")
      expect(Bun.spawnSync([process.execPath, script, D, "prep", mode]).exitCode).toBe(0)
      const r = Bun.spawnSync(["bash", "-c", `trap '' XFSZ; ulimit -f 200; exec "$0" "$@"`, process.execPath, script, D, "run"])
      const out = JSON.parse(r.stdout.toString().trim())
      expect(out.error).toMatch(/^BackupFailed: .*EFBIG.*the file was not changed/)
      expect(out.content).toBe("turn content")
      expect(out.files).toEqual(mode === "link" ? ["f", "g"] : ["f"])
    }
  }, 30000)
})

describe("snapshot store: several instances (I2)", () => {
  test("forget only deletes objects unused for the grace period; put of an existing object renews it", () => {
    const s = store()
    const a = s.put(enc("a"))
    const b = s.put(enc("b"))
    age(s, a)
    age(s, b)
    // otra instancia vuelve a guardar `a`: queda renovado y forget no lo borra
    expect(new SnapshotStore(s.root, 1 << 20).put(enc("a"))).toBe(a)
    expect(Date.now() - statSync(objPath(s, a)).mtimeMs).toBeLessThan(60_000)
    expect(s.forget(new Set())).toBe(1)
    expect(s.has(a)).toBe(true)
    expect(s.has(b)).toBe(false)
    // un temporal huérfano viejo se borra; las carpetas de prefijo vacías también
    const tmp = join(s.root, "objects", a.slice(0, 2), ".chimp-1-abcdef.tmp")
    writeFileSync(tmp, "x")
    const t = new Date(Date.now() - 2 * FORGET_GRACE_MS)
    utimesSync(tmp, t, t)
    age(s, a)
    expect(s.forget(new Set())).toBe(1)
    expect(existsSync(join(s.root, "objects", a.slice(0, 2)))).toBe(false)
    expect(existsSync(join(s.root, "objects", b.slice(0, 2)))).toBe(false)
    // put vuelve a crear la carpeta de prefijo que forget quitó
    expect(s.put(enc("a"))).toBe(a)
    expect(s.get(a)).toEqual(enc("a"))
  })

  test("an object swapped for an identical copy between lstat and open (another instance saving it again) is not damaged for put nor unreadable for get", () => {
    const s = store()
    const bytes = enc("shared content")
    const sha = s.put(bytes)
    const p = objPath(s, sha)
    // otra instancia guarda el mismo objeto (copia idéntica + rename atómico) justo antes de cada uno de los `swaps` open
    let swaps = 0
    const openSync = fs.openSync
    const spy = spyOn(fs, "openSync").mockImplementation(((path: fs.PathLike, ...rest: never[]) => {
      if (path === p && swaps > 0) {
        swaps--
        writeBytesAtomic(p, bytes, 0o600)
      }
      return (openSync as (...a: unknown[]) => number)(path, ...rest)
    }) as typeof fs.openSync)
    try {
      // antes: el primer cambio hacía reescribir el objeto y el segundo lo daba por dañado "right after saving it"
      swaps = 2
      expect(s.put(bytes)).toBe(sha)
      expect(swaps).toBe(0)
      // antes: "changed while it was being read"
      swaps = 1
      expect(s.get(sha)).toEqual(bytes)
      expect(swaps).toBe(0)
    } finally {
      spy.mockRestore()
    }
    expect(readdirSync(dirname(p)).filter((f) => f.includes(".chimp-"))).toEqual([])
  })

  test("a prefix folder created by another instance at the same moment (mkdir says EEXIST) does not fail put", () => {
    const s = store()
    const bytes = enc("shared content")
    const prefix = dirname(objPath(s, sha256Hex(bytes)))
    // forget de otra instancia quitó la carpeta de prefijo vacía y otra la vuelve a crear entre el lstat y el mkdir de
    // esta: el mkdirSync recursivo de Bun dice EEXIST en esa carrera (se vio en "6 instances…": "could not save the
    // backup … (EEXIST)")
    const realMkdir = fs.mkdirSync
    let raced = 0
    const spy = spyOn(fs, "mkdirSync").mockImplementation(((path: fs.PathLike, o?: fs.MakeDirectoryOptions) => {
      const r = (realMkdir as (...a: unknown[]) => string | undefined)(path, o)
      if (path === prefix && raced++ === 0) throw Object.assign(new Error(`EEXIST: file already exists, mkdir '${path}'`), { code: "EEXIST" })
      return r
    }) as typeof fs.mkdirSync)
    try {
      expect(s.put(bytes)).toBe(sha256Hex(bytes))
    } finally {
      spy.mockRestore()
    }
    expect(raced).toBe(1)
    expect(s.get(sha256Hex(bytes))).toEqual(bytes)
    // lo que otro dejó con ese nombre en la carrera se sigue revisando tras el EEXIST: un enlace o un archivo no se aceptan
    const outside = real("chimp-outside-")
    const cases: [string, (p: string) => void, string][] = [
      ["symlink", (p) => symlinkSync(outside, p), "is a symbolic link"],
      ["file", (p) => writeFileSync(p, "not a folder"), "is not a folder"],
    ]
    for (const [, plant, msg] of cases) {
      const other = store()
      const otherPrefix = dirname(objPath(other, sha256Hex(bytes)))
      let planted = 0
      const spy2 = spyOn(fs, "mkdirSync").mockImplementation(((path: fs.PathLike, o?: fs.MakeDirectoryOptions) => {
        if (path !== otherPrefix) return (realMkdir as (...a: unknown[]) => string | undefined)(path, o)
        planted++
        plant(otherPrefix)
        throw Object.assign(new Error(`EEXIST: file already exists, mkdir '${path}'`), { code: "EEXIST" })
      }) as typeof fs.mkdirSync)
      try {
        expect(() => other.put(bytes)).toThrow(msg)
      } finally {
        spy2.mockRestore()
      }
      expect(planted).toBe(1)
    }
    // nada se escribió a través del enlace
    expect(readdirSync(outside)).toEqual([])
  })

  test("6 instances putting and 1 forgetting at the same time: no failures and no leftover temporary files", async () => {
    const root = join(real(), "snap")
    // el objeto compartido ya existe y es viejo: forget compite con put para renovarlo
    const shared = new SnapshotStore(root, 1 << 20).put(enc("shared content"))
    const t = new Date(Date.now() - 2 * FORGET_GRACE_MS)
    utimesSync(join(root, "objects", shared.slice(0, 2), shared), t, t)
    const script = join(import.meta.dir, "fixtures", "snapshot-conc.ts")
    const run = (role: string, id: number) => Bun.spawn([process.execPath, script, root, role, String(id), "1500"], { stdout: "pipe", stderr: "pipe" })
    const procs = [1, 2, 3, 4, 5, 6].map((i) => run("put", i)).concat(run("forget", 0))
    const results = await Promise.all(procs.map(async (p) => JSON.parse((await new Response(p.stdout).text()).trim())))
    for (const r of results) {
      expect(r.errs).toEqual([])
      expect(r.fail).toBe(0)
      expect(r.ok).toBeGreaterThan(0)
    }
    const left = readdirSync(join(root, "objects"), { recursive: true }).map(String).filter((f) => f.includes(".chimp-"))
    expect(left).toEqual([])
  }, 30000)
})

describe("snapshot store: a racing folder swap", () => {
  test("a process swapping the folder for a link outside while restore runs: nothing is written outside", async () => {
    const P = real()
    const O = real("chimp-outside-")
    mkdirSync(join(P, "d"))
    const s = new SnapshotStore(join(real(), "snap"), 1 << 20, P)
    const script = join(real(), "racer.ts")
    writeFileSync(
      script,
      `import { renameSync, symlinkSync, unlinkSync } from "node:fs"
const [P, O] = process.argv.slice(2)
const end = Date.now() + 1500
while (Date.now() < end) {
  try { renameSync(P + "/d", P + "/d.real"); symlinkSync(O, P + "/d"); unlinkSync(P + "/d"); renameSync(P + "/d.real", P + "/d") } catch {}
}
`,
    )
    const r = Bun.spawn([process.execPath, script, P, O], { stdout: "ignore", stderr: "ignore" })
    const end = Date.now() + 1200
    let i = 0
    let ok = 0
    while (Date.now() < end) {
      // un nombre nuevo cada vez: nada se borra, así un archivo escrito fuera no puede quedar oculto
      const sha = s.put(enc(`v${i}`))
      try {
        s.restore(join(P, "d", `f${i++}`), { sha, mode: 0o644 }, null)
        ok++
      } catch (e) {
        expect(e).toBeInstanceOf(BackupFailed)
      }
    }
    await r.exited
    expect(readdirSync(O)).toEqual([])
    expect(ok).toBeGreaterThan(0)
  }, 15000)
})

describe("projectRoot: hostile repositories and environments (I3, M1, M4)", () => {
  test("core.worktree in the repository (or behind a .git file) never widens the root", async () => {
    if (!gitOk) return
    const P = real()
    mkdirSync(join(P, "sub"))
    Bun.spawnSync(["git", "init", "-q", P])
    expect(await projectRoot(join(P, "sub"))).toBe(P)
    Bun.spawnSync(["git", "-C", P, "config", "core.worktree", "/"])
    expect(await projectRoot(join(P, "sub"))).toBe(join(P, "sub"))
    Bun.spawnSync(["git", "-C", P, "config", "core.worktree", realpathSync(tmpdir())])
    expect(await projectRoot(join(P, "sub"))).toBe(join(P, "sub"))
    const Q = real()
    const R = real()
    Bun.spawnSync(["git", "init", "-q", R])
    Bun.spawnSync(["git", "-C", R, "config", "core.worktree", "/"])
    writeFileSync(join(Q, ".git"), `gitdir: ${join(R, ".git")}\n`)
    expect(await projectRoot(Q)).toBe(Q)
  })

  test("inside .git the root is the worktree, never the .git folder; GIT_WORK_TREE and GIT_DIR are ignored", async () => {
    if (!gitOk) return
    const P = real()
    Bun.spawnSync(["git", "init", "-q", P])
    expect(await projectRoot(join(P, ".git"))).toBe(P)
    expect(await projectRoot(join(P, ".git", "objects"))).toBe(P)
    mkdirSync(join(P, "x"))
    const saved = { GIT_WORK_TREE: process.env.GIT_WORK_TREE, GIT_DIR: process.env.GIT_DIR }
    try {
      process.env.GIT_WORK_TREE = "/"
      process.env.GIT_DIR = join(P, ".git")
      expect(await projectRoot(join(P, "x"))).toBe(P)
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k]
        else process.env[k] = v
      }
    }
  })

  test("$HOME as the git top level is not a project root: the folder itself", async () => {
    if (!gitOk) return
    const H = real("chimp-home-")
    mkdirSync(join(H, "work"))
    Bun.spawnSync(["git", "init", "-q", H])
    const saved = process.env.HOME
    try {
      process.env.HOME = H
      expect(await projectRoot(join(H, "work"))).toBe(join(H, "work"))
    } finally {
      if (saved === undefined) delete process.env.HOME
      else process.env.HOME = saved
    }
    expect(await projectRoot(join(H, "work"))).toBe(H)
  })

  test("from inside <HOME>/.git the root is never $HOME: cwd itself (m4)", async () => {
    const H = real("chimp-home-")
    mkdirSync(join(H, ".git", "x"), { recursive: true })
    const saved = process.env.HOME
    try {
      process.env.HOME = H
      // .git que no es un repositorio
      expect(await projectRoot(join(H, ".git", "x"))).toBe(join(H, ".git", "x"))
      expect(await projectRoot(join(H, ".git"))).toBe(join(H, ".git"))
      if (gitOk) {
        rmSync(join(H, ".git"), { recursive: true })
        Bun.spawnSync(["git", "init", "-q", H])
        expect(await projectRoot(join(H, ".git", "objects"))).toBe(join(H, ".git", "objects"))
        expect(await projectRoot(join(H, ".git"))).toBe(join(H, ".git"))
      }
    } finally {
      if (saved === undefined) delete process.env.HOME
      else process.env.HOME = saved
    }
  })

  test("a git planted inside the repository (first on PATH) is not used", async () => {
    const P = real()
    mkdirSync(join(P, "bin"))
    mkdirSync(join(P, "inner"))
    mkdirSync(join(P, ".git"))
    writeFileSync(join(P, "bin", "git"), "#!/bin/sh\necho /\n")
    chmodSync(join(P, "bin", "git"), 0o755)
    const saved = process.env.PATH
    try {
      process.env.PATH = `${join(P, "bin")}:${saved}`
      expect(await projectRoot(join(P, "inner"))).toBe(join(P, "inner"))
      process.env.PATH = `bin:${saved}`
      expect(await projectRoot(join(P, "inner"))).toBe(join(P, "inner"))
    } finally {
      process.env.PATH = saved
    }
  })

  test("the timeout holds for a slow git and for one whose grandchild keeps stdout open; the group is killed", async () => {
    const P = real()
    mkdirSync(join(P, "inner"))
    mkdirSync(join(P, ".git"))
    const F = real("chimp-fakegit-")
    const pidFile = join(F, "grandchild.pid")
    const saved = process.env.PATH
    try {
      process.env.PATH = `${F}:${saved}`
      writeFileSync(join(F, "git"), `#!/bin/sh\nsleep 5\necho ${P}\n`)
      chmodSync(join(F, "git"), 0o755)
      let t0 = Date.now()
      expect(await projectRoot(join(P, "inner"), { timeoutMs: 300 })).toBe(join(P, "inner"))
      expect(Date.now() - t0).toBeLessThan(2000)
      writeFileSync(join(F, "git"), `#!/bin/sh\n(sleep 4; echo ${P}) &\necho $! > ${pidFile}\nsleep 6\n`)
      t0 = Date.now()
      expect(await projectRoot(join(P, "inner"), { timeoutMs: 300 })).toBe(join(P, "inner"))
      expect(Date.now() - t0).toBeLessThan(2000)
      const pid = Number(readFileSync(pidFile, "utf8").trim())
      await Bun.sleep(100)
      expect(() => process.kill(pid, 0)).toThrow()
    } finally {
      process.env.PATH = saved
    }
  }, 20000)
})
