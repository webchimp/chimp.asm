// Historial de la entrada en disco: ruta XDG, entradas de varias líneas, tope, permisos y líneas rotas.
import { describe, expect, test } from "bun:test"
import { appendFileSync, chmodSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { HISTORY_MAX, HistoryFile, historyPath } from "../src/ui/history-store"

const tempDir = () => mkdtempSync(join(tmpdir(), "chimp-hist-"))

describe("history file", () => {
  test("path: XDG_DATA_HOME first, then HOME/.local/share", () => {
    expect(historyPath({ HOME: "/home/u" })).toBe("/home/u/.local/share/chimp/history")
    expect(historyPath({ HOME: "/home/u", XDG_DATA_HOME: "/data" })).toBe("/data/chimp/history")
    expect(HISTORY_MAX).toBe(500)
  })

  test("entries survive a new instance, multi-line ones too; blanks and repeats are skipped; the file is 0600", () => {
    const home = tempDir()
    const path = historyPath({ HOME: home })
    const a = new HistoryFile(path)
    expect(a.entries()).toEqual([])
    a.add("first")
    a.add("first")
    a.add("   ")
    a.add("two\nlines with \\n and \"quotes\"")
    expect(a.entries()).toEqual(["first", 'two\nlines with \\n and "quotes"'])
    expect(statSync(path).mode & 0o777).toBe(0o600)
    expect(new HistoryFile(path).entries()).toEqual(["first", 'two\nlines with \\n and "quotes"'])
  })

  test("keeps the last `max` entries, in memory and on disk", () => {
    const path = join(tempDir(), "chimp", "history")
    const h = new HistoryFile(path, 5)
    for (let i = 0; i < 40; i++) h.add(`e${i}`)
    expect(h.entries()).toEqual(["e35", "e36", "e37", "e38", "e39"])
    // el archivo se recorta con holgura (no en cada entrada), pero nunca crece sin tope
    expect(readFileSync(path, "utf8").split("\n").filter(Boolean).length).toBeLessThanOrEqual(5 + 10)
    expect(new HistoryFile(path, 5).entries()).toEqual(["e35", "e36", "e37", "e38", "e39"])
  })

  test("broken lines are ignored and an old file with loose permissions ends up 0600", () => {
    const dir = join(tempDir(), "chimp")
    mkdirSync(dir, { recursive: true })
    const path = join(dir, "history")
    writeFileSync(path, '"ok one"\nnot json\n{"x":1}\n"ok two"\n"cut', { mode: 0o644 })
    chmodSync(path, 0o644)
    appendFileSync(path, "\n")
    const h = new HistoryFile(path)
    expect(h.entries()).toEqual(["ok one", "ok two"])
    h.add("three")
    expect(statSync(path).mode & 0o777).toBe(0o600)
    expect(new HistoryFile(path).entries()).toEqual(["ok one", "ok two", "three"])
  })

  test("a path that cannot be written does not throw (the history stays in memory)", () => {
    const blocker = join(tempDir(), "file")
    writeFileSync(blocker, "x")
    const h = new HistoryFile(join(blocker, "chimp", "history"))
    expect(() => h.add("still works")).not.toThrow()
    expect(h.entries()).toEqual(["still works"])
  })
})
