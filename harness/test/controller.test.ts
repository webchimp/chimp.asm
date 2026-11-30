// El controlador sin interfaz: arranque fallido, salir durante la precarga, estado persistente.
import { describe, expect, test } from "bun:test"
import { existsSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { Controller, readPersisted } from "../src/app/controller"
import { defaultConfig } from "../src/config"
import { SessionStore } from "../src/sessions"
import { initialState, UiStore } from "../src/ui/state"
import { fakeCommand, tempDir } from "./helpers"

function make(engineCommand: string[]) {
  const dir = tempDir()
  const store = new UiStore(initialState({ cwd: dir, model: "m", theme: "tokyo-night", think: true, expectedLoadMs: 0 }))
  let exits = 0
  const statePath = join(dir, "state", "state.json")
  const c = new Controller({
    config: defaultConfig({ HOME: dir }),
    cwd: dir,
    engineCommand,
    store,
    sessions: new SessionStore(join(dir, "sessions")),
    statePath,
    protectedDirs: [join(dir, ".config", "chimp")],
    onExit: () => {
      exits++
    },
  })
  return { c, store, dir, statePath, exits: () => exits }
}

describe("controller", () => {
  test("an engine that cannot start shows the failure on the splash", async () => {
    const r = make(["/nonexistent/asm-moe", "--serve"])
    await r.c.start()
    expect(r.store.getState().phase).toBe("failed")
    expect(r.store.getState().loading.error).not.toBe("")
    expect(r.c.agent).toBeNull()
  })

  test("the preload's stderr lines reach the splash and its duration is remembered", async () => {
    const r = make(fakeCommand({ loadMs: 200, ctx: 32768 }))
    await r.c.start()
    expect([r.store.getState().phase, r.store.getState().loading.error]).toEqual(["ready", ""])
    expect(r.store.getState().loading.lines.at(-1)).toBe("precarga 100%")
    expect(readPersisted(r.statePath).lastLoadMs).toBeGreaterThanOrEqual(150)
    await r.c.exit()
  })

  test("Ctrl+C during the preload exits at once and kills the loading engine", async () => {
    const r = make(fakeCommand({ loadMs: 5000 }))
    const started = r.c.start()
    await Bun.sleep(100)
    const t0 = Date.now()
    await r.c.exit()
    await started
    expect(Date.now() - t0).toBeLessThan(1500)
    expect(r.exits()).toBe(1)
    expect(r.c.engine).toBeNull()
    expect(r.store.getState().phase).toBe("loading") // no "failed": salir no es una falla
  })

  test("readPersisted ignores a damaged or odd state file", () => {
    const d = tempDir()
    const p = join(d, "s.json")
    expect(readPersisted(p)).toEqual({})
    writeFileSync(p, "{not json")
    expect(readPersisted(p)).toEqual({})
    writeFileSync(p, JSON.stringify({ lastLoadMs: "soon" }))
    expect(readPersisted(p)).toEqual({})
    writeFileSync(p, JSON.stringify({ lastLoadMs: 41000, other: 1 }))
    expect(readPersisted(p)).toEqual({ lastLoadMs: 41000 })
    expect(existsSync(join(d, "s.json"))).toBe(true)
  })

  test("searchFiles ranks paths and reports a partial index", async () => {
    const r = make(fakeCommand())
    writeFileSync(join(r.dir, "README.md"), "x")
    writeFileSync(join(r.dir, "main.ts"), "x")
    expect(await r.c.searchFiles("READ")).toEqual({ paths: ["README.md"], partial: false })
  })
})
