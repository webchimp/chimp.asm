// El controlador sin interfaz: arranque fallido, salir durante la precarga, estado persistente.
import { describe, expect, spyOn, test } from "bun:test"
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { Controller, readPersisted } from "../src/app/controller"
import { bash } from "../src/tools/bash"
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

  test("the preload duration does not use the wall clock: a clock set back during the preload still saves it", async () => {
    // WSL (y NTP) atrasan el reloj del sistema de golpe: con Date.now() la duración salía negativa (-394 ms) y no se
    // guardaba (la prueba e2e "the preload duration is saved" fallaba de vez en cuando)
    const r = make(fakeCommand({ loadMs: 200, ctx: 32768 }))
    const realNow = Date.now.bind(Date)
    let back = 0
    const off = r.store.subscribe(() => {
      // la primera línea de la precarga: el reloj del sistema se atrasa 10 s
      if (r.store.getState().loading.lines.length > 0) back = 10_000
    })
    const spy = spyOn(Date, "now").mockImplementation(() => realNow() - back)
    try {
      await r.c.start()
    } finally {
      spy.mockRestore()
      off()
    }
    expect(back).toBe(10_000)
    expect([r.store.getState().phase, r.store.getState().loading.error]).toEqual(["ready", ""])
    expect(readPersisted(r.statePath).lastLoadMs).toBeGreaterThanOrEqual(150)
    expect(r.store.getState().loading.loadedMs).toBeGreaterThanOrEqual(150)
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

  test("background jobs: the status row count, /jobs, /jobs kill, and exit() kills the rest", async () => {
    const r = make(fakeCommand({ ctx: 4096 }))
    await r.c.start()
    const ctx = { cwd: r.dir, signal: new AbortController().signal, maxOutputChars: 20000, bashTimeoutMs: 120000, jobs: r.c.jobs }
    await bash.run({ command: "sleep 300", run_in_background: true }, ctx)
    await bash.run({ command: "sleep 300 & echo $! > child.pid; sleep 300", run_in_background: true }, ctx)
    expect(r.store.getState().jobs).toBe(2)
    const last = () => JSON.stringify(r.store.getState().items.at(-1))
    await r.c.command("jobs", "")
    expect(last()).toContain("Background jobs (/jobs kill <id> stops one; all stop when chimp exits):")
    expect(last()).toMatch(/job-1 +running/)
    expect(last()).toContain("sleep 300 & echo $! > child.pid; sleep 300")
    await r.c.command("jobs", "kill job-1")
    expect(last()).toContain("job-1 stopped.")
    expect(r.store.getState().jobs).toBe(1)
    await r.c.command("jobs", "kill nope")
    expect(last()).toContain('No background job \\"nope\\"')
    const job2 = r.c.jobs.get("job-2")!
    const child = Number(readFileSync(join(r.dir, "child.pid"), "utf8"))
    await r.c.exit()
    const dead = (pid: number) => {
      try {
        process.kill(pid, 0)
        return false
      } catch {
        return true
      }
    }
    for (let i = 0; i < 50 && !(dead(child) && dead(job2.pid)); i++) await Bun.sleep(50)
    expect([dead(child), dead(job2.pid)]).toEqual([true, true])
  })

  test("background jobs die on fatal() too", async () => {
    const r = make(fakeCommand({ ctx: 4096 }))
    await r.c.start()
    const ctx = { cwd: r.dir, signal: new AbortController().signal, maxOutputChars: 20000, bashTimeoutMs: 120000, jobs: r.c.jobs }
    await bash.run({ command: "sleep 300", run_in_background: true }, ctx)
    const pid = r.c.jobs.get("job-1")!.pid
    r.c.fatal(new Error("boom"))
    let alive = true
    for (let i = 0; i < 50 && alive; i++) {
      try {
        process.kill(pid, 0)
        await Bun.sleep(50)
      } catch {
        alive = false
      }
    }
    expect(alive).toBe(false)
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
