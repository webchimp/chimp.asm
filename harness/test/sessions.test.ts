import { describe, expect, test } from "bun:test"
import { chmodSync, mkdirSync, readdirSync, readFileSync, statSync, truncateSync, writeFileSync } from "node:fs"
import { envNote } from "../src/agent/prompt"
import { itemsFromMessages } from "../src/app/history"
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
  test("titleOf ignores the environment note", () => {
    const n = envNote({ cwd: "/p", date: "2026-11-30", platform: "linux (x64)", gitRepo: true })
    expect(titleOf([{ role: "user", content: n + "fix the bug" }])).toBe("fix the bug")
  })
})

describe("fix round 1: sessions", () => {
  test("light header: list reads only the start; old files without it still list", () => {
    const st = new SessionStore(join(tempDir(), "sessions"))
    st.save(session("new", "2026-11-30T10:00:00.000Z"))
    const text = readFileSync(join(st.dir, "new.json"), "utf8")
    expect(text.indexOf('"turns"')).toBeLessThan(text.indexOf('"messages"'))
    // encabezado válido seguido de basura: list lo muestra (solo lee el inicio), load lo rechaza
    writeFileSync(join(st.dir, "tail.json"), text.slice(0, text.indexOf('"messages"')).replace('"id": "new"', '"id": "tail"') + '"messages": [ {{{')
    const old = { version: 1, id: "old", title: "old one", cwd: "/p", createdAt: "x", updatedAt: "2026-11-29T10:00:00.000Z", think: true, messages: [{ role: "user", content: "q" }] }
    writeFileSync(join(st.dir, "old.json"), JSON.stringify(old))
    const listed = st.list()
    expect(listed.map((s) => `${s.id}:${s.turns}`).sort()).toEqual(["new:1", "old:1", "tail:1"])
    expect(listed[2]!.id).toBe("old")
    expect(() => st.load("tail")).toThrow()
    // título con comillas y las palabras "messages"/"turns" adentro
    st.save({ ...session("tricky", "2026-12-01T10:00:00.000Z"), title: 'say "messages": 9 and "turns": 7' })
    expect(st.list()[0]).toMatchObject({ id: "tricky", title: 'say "messages": 9 and "turns": 7', turns: 1 })
  })
  test("size cap: load throws and list skips with a warning, without reading", () => {
    const st = new SessionStore(join(tempDir(), "sessions"))
    st.save(session("ok", "2026-11-30T10:00:00.000Z"))
    const big = join(st.dir, "big.json")
    writeFileSync(big, "")
    truncateSync(big, 51 * 1024 * 1024) // archivo disperso
    expect(() => st.load("big")).toThrow("too large")
    expect(st.list().map((s) => s.id)).toEqual(["ok"])
    expect(st.warnings.join()).toContain("big.json")
  })
  test("invalid message entries are dropped; titles keep surrogate pairs whole", () => {
    const st = new SessionStore(join(tempDir(), "sessions"))
    const msgs = [null, 5, { role: "wizard", content: "x" }, { role: "user", content: 7 }, { role: "user", content: "ok" }, { role: "assistant", content: "a", toolCalls: "nope" }, { role: "tool", content: "t", name: 3 }]
    st.save({ ...session("m", "2026-11-30T10:00:00.000Z"), messages: msgs as never })
    const loaded = st.load("m")
    expect(loaded.messages.map((m) => m.role)).toEqual(["user", "assistant", "tool"])
    expect((loaded.messages[1] as { toolCalls?: unknown }).toolCalls).toBeUndefined()
    expect((loaded.messages[2] as { name?: unknown }).name).toBeUndefined()
    expect(() => itemsFromMessages(loaded.messages)).not.toThrow()
    const t = titleOf([{ role: "user", content: "😀".repeat(70) }])
    expect(Array.from(t).length).toBe(60)
    expect(t).not.toContain("�")
    expect(titleOf([{ role: "user", content: 5 as never }, { role: "user", content: "later" }])).toBe("later")
    expect(titleOf([{ role: "assistant", content: "x" }])).toBe("(empty)")
  })
  test.skipIf(process.platform === "win32")("a looser existing sessions dir is chmod 0700", () => {
    const dir = join(tempDir(), "sessions")
    mkdirSync(dir)
    chmodSync(dir, 0o755)
    const st = new SessionStore(dir)
    st.list()
    expect(statSync(dir).mode & 0o777).toBe(0o700)
    chmodSync(dir, 0o755)
    st.save(session("a", "2026-11-30T10:00:00.000Z"))
    expect(statSync(dir).mode & 0o777).toBe(0o700)
  })
})
