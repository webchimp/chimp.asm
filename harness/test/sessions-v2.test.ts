import { describe, expect, test } from "bun:test"
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs"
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
})
