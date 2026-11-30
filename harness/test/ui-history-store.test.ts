// Historial de la entrada en disco: ruta XDG, entradas de varias líneas, tope, permisos y líneas rotas.
import { describe, expect, test } from "bun:test"
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { ENTRY_MAX_BYTES, HISTORY_MAX, HistoryFile, historyPath, READ_MAX_BYTES } from "../src/ui/history-store"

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

  test("a torn last line (crash mid-write) does not swallow the next entry", () => {
    const dir = join(tempDir(), "chimp")
    mkdirSync(dir, { recursive: true })
    const path = join(dir, "history")
    writeFileSync(path, '"one"\n"two (cut', { mode: 0o600 })
    const h = new HistoryFile(path)
    h.add("three")
    h.add("four")
    expect(readFileSync(path, "utf8")).toBe('"one"\n"two (cut\n"three"\n"four"\n')
    expect(new HistoryFile(path).entries()).toEqual(["one", "three", "four"])
  })

  test("huge entries stay in memory only; startup reads at most the last READ_MAX_BYTES", () => {
    const path = join(tempDir(), "chimp", "history")
    const h = new HistoryFile(path)
    h.add("y".repeat(5_000_000))
    expect(existsSync(path)).toBe(false)
    expect(h.entries()).toHaveLength(1)
    h.add("small")
    expect(readFileSync(path, "utf8")).toBe('"small"\n')
    // un archivo de ~1.5 MB (escrito por otro lado): se lee solo la cola, sin la primera línea a medias
    const big = Array.from({ length: 3000 }, (_, i) => JSON.stringify(`e${i} ` + "p".repeat(500)) + "\n").join("")
    writeFileSync(path, big)
    expect(statSync(path).size).toBeGreaterThan(READ_MAX_BYTES)
    const all = new HistoryFile(path, 100_000).entries()
    expect(all.length).toBeLessThan(3000)
    expect(all.length).toBeGreaterThan(1500)
    expect(all.at(-1)).toStartWith("e2999 ")
    expect(all.every((e) => /^e\d+ p+$/.test(e))).toBe(true)
    expect(ENTRY_MAX_BYTES).toBe(16 * 1024)
  })

  test("enabled: false neither reads nor writes the file (Task 10 wires it to the config)", () => {
    const path = join(tempDir(), "chimp", "history")
    new HistoryFile(path).add("on disk")
    const off = new HistoryFile(path, HISTORY_MAX, { enabled: false })
    expect(off.enabled).toBe(false)
    expect(off.entries()).toEqual([])
    off.add("memory only")
    expect(off.entries()).toEqual(["memory only"])
    expect(readFileSync(path, "utf8")).toBe('"on disk"\n')
    expect(new HistoryFile(path).enabled).toBe(true)
  })

  test("four processes adding at once with frequent compaction: nothing broken, nothing lost after the last compaction", async () => {
    const path = join(tempDir(), "chimp", "history")
    const mod = join(import.meta.dir, "..", "src", "ui", "history-store.ts")
    // el escritor de la sonda del revisor (r9g/hist-writer.ts), en línea: 1500 entradas, una de cada 7 de 3000 bytes
    const writer = `const { HistoryFile } = await import(${JSON.stringify(mod)});
const [path, tag, n] = process.argv.slice(-3);
const h = new HistoryFile(path, 500);
for (let i = 0; i < Number(n); i++) h.add(tag + "-" + i + " " + "x".repeat(i % 7 === 0 ? 3000 : 20));`
    const tags = ["A", "B", "C", "D"]
    const procs = tags.map((tag) => Bun.spawn([process.execPath, "-e", writer, path, tag, "1500"], { stdout: "ignore", stderr: "pipe" }))
    const codes = await Promise.all(procs.map((p) => p.exited))
    const errs = await Promise.all(procs.map((p) => new Response(p.stderr).text()))
    expect(errs.map((e) => e.trim())).toEqual(["", "", "", ""])
    expect(codes).toEqual([0, 0, 0, 0])
    const lines = readFileSync(path, "utf8").split("\n")
    expect(lines.pop()).toBe("")
    const parsed = lines.map((l) => {
      try {
        return JSON.parse(l) as string
      } catch {
        return null
      }
    })
    expect(parsed.filter((p) => p === null)).toEqual([])
    // agregar y recortar van bajo el mismo candado: el archivo es un sufijo del orden en que se agregó todo (lo que
    // dejó el último recorte + lo agregado después). De cada proceso queda entonces un tramo SIN HUECOS que termina en
    // su última entrada, o nada (si terminó mucho antes que los demás, el recorte se llevó todo lo suyo)
    let present = 0
    for (const tag of tags) {
      const nums = (parsed as string[]).filter((e) => e.startsWith(tag + "-")).map((e) => Number(e.slice(2, e.indexOf(" "))))
      if (nums.length === 0) continue
      present++
      expect(`${tag} last ${nums.at(-1)}`).toBe(`${tag} last 1499`)
      const gaps = nums.filter((n, i) => i > 0 && n !== nums[i - 1]! + 1)
      expect(`${tag} gaps: ${gaps.join(",")}`).toBe(`${tag} gaps: `)
    }
    expect(present).toBeGreaterThan(0)
    // el archivo nunca crece sin tope (recortes con holgura de cada proceso)
    expect(lines.length).toBeLessThanOrEqual(500 + 4 * 50)
    expect(existsSync(path + ".lock")).toBe(false)
  }, 60_000)

  test("a stale lock left by a dead process is taken over", () => {
    const path = join(tempDir(), "chimp", "history")
    mkdirSync(join(path, ".."), { recursive: true })
    writeFileSync(path + ".lock", "")
    const old = new Date(Date.now() - 60_000)
    utimesSync(path + ".lock", old, old)
    const h = new HistoryFile(path)
    h.add("after a crash")
    expect(readFileSync(path, "utf8")).toBe('"after a crash"\n')
    expect(existsSync(path + ".lock")).toBe(false)
  })

  test("a path that cannot be written does not throw (the history stays in memory)", () => {
    const blocker = join(tempDir(), "file")
    writeFileSync(blocker, "x")
    const h = new HistoryFile(join(blocker, "chimp", "history"))
    expect(() => h.add("still works")).not.toThrow()
    expect(h.entries()).toEqual(["still works"])
  })
})
