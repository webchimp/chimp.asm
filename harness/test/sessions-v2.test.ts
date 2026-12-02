import { describe, expect, test } from "bun:test"
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { parseCheckpoints } from "../src/control/types"
import type { AssistantMsg } from "../src/core/conversation"
import { SessionStore, type Session } from "../src/sessions"
import { tempDir } from "./helpers"

const v1File = (id: string) => ({
  version: 1,
  id,
  title: "old",
  cwd: "/p",
  createdAt: "2026-11-29T10:00:00.000Z",
  updatedAt: "2026-11-29T10:00:00.000Z",
  think: true,
  turns: 1,
  messages: [
    { role: "system", content: "s" },
    { role: "user", content: "q" },
    { role: "assistant", content: "", reasoning: "", toolCalls: [{ name: "read_file", arguments: { path: "a" } }] },
    { role: "tool", content: "A", status: "ok" },
    { role: "assistant", content: "done", reasoning: "" },
  ],
})

describe("sessions v2", () => {
  test("load migrates a v1 file; the next save keeps the original once as <id>.v1.json", () => {
    const st = new SessionStore(join(tempDir(), "sessions"))
    st.save({ ...(v1File("x") as unknown as Session), messages: [] })
    writeFileSync(join(st.dir, "old.json"), JSON.stringify(v1File("old")))
    const s = st.load("old")
    expect(s.version).toBe(2)
    expect(s.privacy).toBe("local")
    expect((s.messages[2] as AssistantMsg).toolCalls![0]!.id).toBe("call_1")
    expect((s.messages[3] as { toolCallId?: string }).toolCallId).toBe("call_1")
    expect((s.messages[4] as AssistantMsg).origin).toEqual({ provider: "local", model: "qwen3-30b-a3b" })
    const original = readFileSync(join(st.dir, "old.json"), "utf8")
    st.save({ ...s, updatedAt: "2026-11-30T10:00:00.000Z" })
    expect(readFileSync(join(st.dir, "old.v1.json"), "utf8")).toBe(original)
    if (process.platform !== "win32") expect(statSync(join(st.dir, "old.v1.json")).mode & 0o777).toBe(0o600)
    st.save({ ...s, updatedAt: "2026-11-30T11:00:00.000Z" })
    expect(readFileSync(join(st.dir, "old.v1.json"), "utf8")).toBe(original)
    expect(JSON.parse(readFileSync(join(st.dir, "old.json"), "utf8")).version).toBe(2)
  })

  test("list skips the v1 backups and reads v2 headers without parsing", () => {
    const st = new SessionStore(join(tempDir(), "sessions"))
    writeFileSync(join(st.dir.replace(/sessions$/, ""), ".keep"), "")
    st.save({ ...(v1File("a") as unknown as Session), version: 2, privacy: "any", pin: "nvidia:x", mode: "plan", activeSkills: ["impeccable"], checkpoints: [] })
    writeFileSync(join(st.dir, "a.v1.json"), JSON.stringify(v1File("a")))
    expect(st.list().map((s) => s.id)).toEqual(["a"])
    expect(st.warnings).toEqual([])
    const text = readFileSync(join(st.dir, "a.json"), "utf8")
    expect(text.indexOf('"privacy"')).toBeLessThan(text.indexOf('"messages"'))
    expect(text.indexOf('"checkpoints"')).toBeGreaterThan(text.indexOf('"messages"'))
    const back = st.load("a")
    expect(back).toMatchObject({ version: 2, privacy: "any", pin: "nvidia:x", mode: "plan", activeSkills: ["impeccable"], checkpoints: [] })
  })

  test("v2 fields with wrong types fall back to their defaults", () => {
    const st = new SessionStore(join(tempDir(), "sessions"))
    st.save({ ...(v1File("b") as unknown as Session), messages: [] })
    const f = JSON.parse(readFileSync(join(st.dir, "b.json"), "utf8"))
    Object.assign(f, { privacy: "everyone", pin: 5, mode: "fly", activeSkills: [1, "ok"], checkpoints: "no" })
    writeFileSync(join(st.dir, "b.json"), JSON.stringify(f))
    expect(st.load("b")).toMatchObject({ privacy: "local", pin: null, mode: "build", activeSkills: ["ok"], checkpoints: [] })
  })

  test("pin and active skills: a v2 file without them loads with none; skill names that no skill could have are dropped, repeats once", () => {
    const st = new SessionStore(join(tempDir(), "sessions"))
    st.save({ ...(v1File("c") as unknown as Session), version: 2, pin: "openrouter:m:free", activeSkills: ["review", "impeccable"], messages: [] })
    expect(st.load("c")).toMatchObject({ pin: "openrouter:m:free", activeSkills: ["review", "impeccable"] })
    const f = JSON.parse(readFileSync(join(st.dir, "c.json"), "utf8"))
    delete f.pin
    delete f.activeSkills
    writeFileSync(join(st.dir, "c.json"), JSON.stringify(f))
    expect(st.load("c")).toMatchObject({ version: 2, pin: null, activeSkills: [] })
    Object.assign(f, { activeSkills: ["ok", "ok", "Bad", "../x", "a\u001b[2Jb", "x".repeat(65), "", "cmd:review"] })
    writeFileSync(join(st.dir, "c.json"), JSON.stringify(f))
    expect(st.load("c").activeSkills).toEqual(["ok", "cmd:review"])
    // un v1 (sin esos campos) tampoco trae pin ni skills
    writeFileSync(join(st.dir, "old.json"), JSON.stringify(v1File("old")))
    expect(st.load("old")).toMatchObject({ pin: null, activeSkills: [] })
  })

  test("parseCheckpoints keeps only well formed entries", () => {
    const good = { id: "c1", at: "2026-11-30T10:00:00.000Z", question: "fix", msgIndex: 3, files: [{ path: "/p/a", before: "a".repeat(64), after: null }], uncovered: ["npm install"] }
    expect(parseCheckpoints([good, { id: 5 }, null])).toEqual([good])
    expect(parseCheckpoints({})).toEqual([])
    expect(parseCheckpoints([{ ...good, files: [{ path: "rel", before: null, after: null }] }])).toEqual([])
  })

  test("a save with no v1 on disk never creates a backup", () => {
    const st = new SessionStore(join(tempDir(), "sessions"))
    st.save({ ...(v1File("n") as unknown as Session), messages: [] })
    st.save({ ...(v1File("n") as unknown as Session), messages: [] })
    expect(readdirSync(st.dir)).toEqual(["n.json"])
    expect(existsSync(join(st.dir, "n.v1.json"))).toBe(false)
  })

  test("a v1 file is never converted when <id>.v1.json is a dangling symlink or a directory", () => {
    const kinds = process.platform === "win32" ? (["dir"] as const) : (["symlink", "dir"] as const)
    for (const kind of kinds) {
      const st = new SessionStore(join(tempDir(), "sessions"))
      st.save({ ...(v1File("x") as unknown as Session), messages: [] })
      writeFileSync(join(st.dir, "old.json"), JSON.stringify(v1File("old")))
      const original = readFileSync(join(st.dir, "old.json"), "utf8")
      const backup = join(st.dir, "old.v1.json")
      if (kind === "symlink") symlinkSync(join(st.dir, "missing-target"), backup)
      else mkdirSync(backup)
      const s = st.load("old")
      expect(() => st.save({ ...s, updatedAt: "2026-11-30T10:00:00.000Z" })).toThrow(/not a regular file/)
      expect(readFileSync(join(st.dir, "old.json"), "utf8")).toBe(original)
      expect(kind === "symlink" ? lstatSync(backup).isSymbolicLink() : lstatSync(backup).isDirectory()).toBe(true)
      expect(readdirSync(st.dir).filter((f) => f.endsWith(".tmp"))).toEqual([])
      // x.json ya es v2 (sin v1 en disco): el nombre ocupado no importa, no hace falta respaldo
      if (kind === "symlink") symlinkSync(join(st.dir, "missing-target"), join(st.dir, "x.v1.json"))
      else mkdirSync(join(st.dir, "x.v1.json"))
      expect(() => st.save({ ...(v1File("x") as unknown as Session), version: 2, messages: [] })).not.toThrow()
    }
  })

  test("list() and save() remove orphan temp files older than an hour and nothing else", () => {
    const st = new SessionStore(join(tempDir(), "sessions"))
    st.save({ ...(v1File("k") as unknown as Session), messages: [] })
    const old = Date.now() / 1000 - 2 * 3600
    const make = (name: string, age: number | null, dir = false) => {
      const p = join(st.dir, name)
      if (dir) mkdirSync(p)
      else writeFileSync(p, "x")
      if (age !== null) utimesSync(p, age, age)
    }
    make(".k.123.abc123.tmp", old)
    make(".k.v1.json.123.def456.tmp", old)
    make(".k.456.ghi789.tmp", null) // reciente: puede ser de otro proceso escribiendo ahora
    make(".notes.tmp", old) // no tiene la forma de los temporales de save()
    make("k.123.abc.tmp", old) // sin el punto inicial
    make(".k.789.dir.tmp", old, true) // carpeta: no se toca
    expect(st.list().map((x) => x.id)).toEqual(["k"])
    expect(readdirSync(st.dir).sort()).toEqual([".k.456.ghi789.tmp", ".k.789.dir.tmp", ".notes.tmp", "k.123.abc.tmp", "k.json"])
    make(".other-id.42.zz.tmp", old)
    make(".other-id.v1.json.42.zz.tmp", old)
    st.save({ ...(v1File("k") as unknown as Session), messages: [] })
    expect(readdirSync(st.dir).sort()).toEqual([".k.456.ghi789.tmp", ".k.789.dir.tmp", ".notes.tmp", "k.123.abc.tmp", "k.json"])
  })
})
