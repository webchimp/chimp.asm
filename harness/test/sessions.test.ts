import { describe, expect, test } from "bun:test"
import { readdirSync, statSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { newSessionId, SessionStore, titleOf, type Session } from "../src/sessions"
import { tempDir } from "./helpers"

function session(id: string, updatedAt: string, cwd = "/p"): Session {
  return {
    version: 1,
    id,
    title: "t " + id,
    cwd,
    createdAt: updatedAt,
    updatedAt,
    think: true,
    messages: [
      { role: "system", content: "s" },
      { role: "user", content: "hello" },
      { role: "assistant", content: "hi", reasoning: "" },
    ],
  }
}

describe("SessionStore", () => {
  test("save, load and list newest first", () => {
    const st = new SessionStore(join(tempDir(), "sessions"))
    st.save(session("a", "2026-11-30T10:00:00.000Z"))
    st.save(session("b", "2026-11-30T11:00:00.000Z", "/other"))
    writeFileSync(join(st.dir, "broken.json"), "{")
    expect(st.load("a").messages.length).toBe(3)
    expect(st.list().map((s) => s.id)).toEqual(["b", "a"])
    expect(st.warnings.length).toBe(1)
    expect(st.warnings[0]).toContain("broken.json")
    expect(st.list("/p").map((s) => s.id)).toEqual(["a"])
    expect(st.list()[0]).toMatchObject({ turns: 1, cwd: "/other" })
    expect(() => st.load("zzz")).toThrow('no session "zzz"')
  })
  test("atomic write: private modes, no temp files left, overwrite works", () => {
    const st = new SessionStore(join(tempDir(), "sessions"))
    st.save(session("a", "2026-11-30T10:00:00.000Z"))
    st.save({ ...session("a", "2026-11-30T12:00:00.000Z"), title: "second" })
    expect(readdirSync(st.dir)).toEqual(["a.json"])
    if (process.platform !== "win32") {
      expect(statSync(st.dir).mode & 0o777).toBe(0o700)
      expect(statSync(join(st.dir, "a.json")).mode & 0o777).toBe(0o600)
    }
    expect(st.load("a").title).toBe("second")
  })
  test("unsafe ids are refused; corrupt and mismatched files are skipped", () => {
    const st = new SessionStore(join(tempDir(), "sessions"))
    const warns: string[] = []
    const st2 = new SessionStore(st.dir, (w) => warns.push(w))
    expect(() => st.save(session("../evil", "2026-11-30T10:00:00.000Z"))).toThrow("unsafe session id")
    expect(() => st.load("../x")).toThrow("invalid id")
    expect(() => st.load("a/b")).toThrow("invalid id")
    st.save(session("ok", "2026-11-30T10:00:00.000Z"))
    writeFileSync(join(st.dir, "wrongid.json"), JSON.stringify(session("other", "2026-11-30T10:00:00.000Z")))
    writeFileSync(join(st.dir, "nomsgs.json"), JSON.stringify({ version: 1, id: "nomsgs" }))
    writeFileSync(join(st.dir, "null.json"), "null")
    expect(st2.list().map((s) => s.id)).toEqual(["ok"])
    expect(warns.length).toBe(3)
    expect(() => st.load("null")).toThrow("unknown session format")
  })
  test("ids and titles", () => {
    expect(newSessionId(new Date("2026-11-30T12:34:56.789Z"))).toMatch(/^2026-11-30_12-34-56-[a-z0-9]{1,4}$/)
    expect(titleOf([{ role: "user", content: "  fix\nthe   bug " }])).toBe("fix the bug")
    expect(titleOf([{ role: "user", content: "x".repeat(80) }]).length).toBe(60)
  })
})
