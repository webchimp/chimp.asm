import { describe, expect, test } from "bun:test"
import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { isCleanAbsolutePath, parseCheckpoints } from "../src/control/types"
import { SessionStore, type Session } from "../src/sessions"
import { tempDir } from "./helpers"

const A = "a".repeat(64)
const B = "b".repeat(64)
const good = () => ({
  id: "c1",
  at: "2026-11-30T10:00:00.000Z",
  question: "fix",
  msgIndex: 1,
  files: [{ path: "/p/a", before: A, after: B, modeBefore: 0o644, modeAfter: 0o755 }],
  uncovered: [] as string[],
})

describe("parseCheckpoints is strict", () => {
  test("paths must be absolute, normalized, without NUL and not the root", () => {
    for (const p of ["/p/a", "/p/a b/ñ.txt", "/x"]) expect(isCleanAbsolutePath(p)).toBe(true)
    for (const p of ["rel", "./a", "/", "/p/../etc/passwd", "/p/./a", "/p//a", "/p/a/", "/p/a\0b", "/" + "x".repeat(5000), 5, null])
      expect(isCleanAbsolutePath(p)).toBe(false)
    for (const path of ["/p/../etc/passwd", "/p/a\0", "/p//a", "rel"])
      expect(parseCheckpoints([{ ...good(), files: [{ path, before: A, after: null }] }])).toEqual([])
  })

  test("ids, dates, indexes and sizes", () => {
    expect(parseCheckpoints([good()])).toEqual([good()])
    for (const id of ["", "../x", "a b", "x".repeat(101), "c/1", 5]) expect(parseCheckpoints([{ ...good(), id }])).toEqual([])
    for (const at of ["yesterday", "2026-13-45T99:00:00Z", 0]) expect(parseCheckpoints([{ ...good(), at }])).toEqual([])
    // fechas que Date acomodaría en silencio, y formas que no son las de toISOString (M5 de la revisión)
    for (const at of ["2026-02-30T00:00:00.000Z", "2026-11-30T24:00:00.000Z", "2026-11-30T10:60:00.000Z", "2026-11-30T10:00:00Z", "2026-11-30T10:00:00.000+01:00"])
      expect(parseCheckpoints([{ ...good(), at }])).toEqual([])
    expect(parseCheckpoints([{ ...good(), at: "2024-02-29T23:59:59.999Z" }])).toHaveLength(1)
    for (const msgIndex of [-2, 1.5, 10_000_001, "1"]) expect(parseCheckpoints([{ ...good(), msgIndex }])).toEqual([])
    expect(parseCheckpoints([{ ...good(), msgIndex: -1 }])[0]!.msgIndex).toBe(-1)
    expect(parseCheckpoints([good()], { messages: 1 })).toEqual([])
    expect(parseCheckpoints([good()], { messages: 2 })).toEqual([good()])
    expect(parseCheckpoints([{ ...good(), question: "q".repeat((1 << 20) + 1) }])).toEqual([])
    expect(parseCheckpoints([{ ...good(), uncovered: ["x".repeat(100_001)] }])).toEqual([])
    expect(parseCheckpoints([{ ...good(), uncovered: [1] }])).toEqual([])
    // id repetido: queda el primero
    expect(parseCheckpoints([good(), { ...good(), question: "other" }]).map((c) => c.question)).toEqual(["fix"])
  })

  test("file entries: hashes, modes without setuid/setgid, no duplicates, nothing meaningless", () => {
    const withFile = (f: Record<string, unknown>) => parseCheckpoints([{ ...good(), files: [f] }])
    expect(withFile({ path: "/p/a", before: null, after: B, modeAfter: 0o1755 })).toHaveLength(1)
    for (const m of [0o4755, 0o2755, 0o6755, -1, 0.5, 0o10000]) expect(withFile({ path: "/p/a", before: A, after: B, modeBefore: m })).toEqual([])
    expect(withFile({ path: "/p/a", before: null, after: null })).toEqual([])
    expect(withFile({ path: "/p/a", before: null, after: B, modeBefore: 0o644 })).toEqual([])
    expect(withFile({ path: "/p/a", before: A, after: null, modeAfter: 0o644 })).toEqual([])
    expect(withFile({ path: "/p/a", before: "A".repeat(64), after: null })).toEqual([])
    expect(withFile({ path: "/p/a", before: "../" + A, after: null })).toEqual([])
    const dup = { ...good(), files: [good().files[0], { path: "/p/a", before: B, after: A }] }
    expect(parseCheckpoints([dup])).toEqual([])
  })

  test("a session keeps its checkpoints; indexes that no longer point at a user message become -1", () => {
    const st = new SessionStore(join(tempDir(), "sessions"))
    const base = {
      version: 2,
      id: "s",
      title: "t",
      cwd: "/p",
      createdAt: "2026-11-30T10:00:00.000Z",
      updatedAt: "2026-11-30T10:00:00.000Z",
      think: true,
      turns: 1,
      messages: [
        { role: "system", content: "s" },
        { role: "user", content: "q" },
        { role: "assistant", content: "ok", reasoning: "" },
      ],
    }
    st.save({ ...(base as unknown as Session), checkpoints: [good(), { ...good(), id: "c2", msgIndex: 2 }, { ...good(), id: "c3", msgIndex: 7 }] })
    expect(st.load("s").checkpoints!.map((c) => [c.id, c.msgIndex])).toEqual([
      ["c1", 1],
      ["c2", -1],
    ])
    // un mensaje dañado se descarta al cargar: los índices ya no son confiables
    const f = JSON.parse(readFileSync(join(st.dir, "s.json"), "utf8"))
    f.messages.unshift({ role: "bogus" })
    writeFileSync(join(st.dir, "s.json"), JSON.stringify(f))
    expect(st.load("s").checkpoints!.map((c) => [c.id, c.msgIndex])).toEqual([
      ["c1", -1],
      ["c2", -1],
      ["c3", -1],
    ])
  })
})
