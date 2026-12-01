import { describe, expect, test } from "bun:test"
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { Controller } from "../src/app/controller"
import { defaultConfig } from "../src/config"
import { CheckpointRecorder, SnapshotGuard } from "../src/control/checkpoints"
import { sha256Hex, SnapshotStore } from "../src/control/snapshots"
import { SessionStore } from "../src/sessions"
import { initialState, UiStore } from "../src/ui/state"
import { makeAgent, reply } from "./agent-helpers"
import { fakeCommand, tempDir } from "./helpers"

const hasGit = Bun.spawnSync(["git", "--version"]).exitCode === 0

describe("checkpoint recorder", () => {
  test("records before and after of each touched file once per turn", () => {
    const store = new SnapshotStore(join(tempDir(), "s"), 1 << 20)
    const dir = tempDir()
    writeFileSync(join(dir, "a"), "1")
    const r = new CheckpointRecorder(store)
    r.begin("fix a", 1)
    r.beforeWrite(join(dir, "a"))
    writeFileSync(join(dir, "a"), "2")
    r.beforeWrite(join(dir, "a"))
    r.beforeWrite(join(dir, "b"))
    writeFileSync(join(dir, "b"), "new")
    const cp = r.end()!
    expect(cp.question).toBe("fix a")
    expect(cp.msgIndex).toBe(1)
    expect(cp.files).toEqual([
      { path: join(dir, "a"), before: sha256Hex("1"), after: sha256Hex("2"), modeBefore: expect.any(Number), modeAfter: expect.any(Number) },
      { path: join(dir, "b"), before: null, after: sha256Hex("new"), modeAfter: expect.any(Number) },
    ])
    expect(r.end()).toBeNull()
  })

  test("a turn without changes leaves no checkpoint", () => {
    const store = new SnapshotStore(join(tempDir(), "s"), 1 << 20)
    const r = new CheckpointRecorder(store)
    const p = join(tempDir(), "x")
    writeFileSync(p, "same")
    r.begin("q", 1)
    r.beforeWrite(p)
    expect(r.end()).toBeNull()
  })

  test("an after-state that cannot be read is uncovered, never 'deleted'", () => {
    const dir = tempDir()
    const store = new SnapshotStore(join(tempDir(), "s"), 1 << 20, dir)
    for (const n of ["link", "folder", "outside"]) writeFileSync(join(dir, n), n)
    const other = join(tempDir(), "other")
    writeFileSync(other, "secret")
    const r = new CheckpointRecorder(store)
    r.begin("q", 1)
    for (const n of ["link", "folder", "outside"]) r.beforeWrite(join(dir, n))
    rmSync(join(dir, "link"))
    symlinkSync(join(dir, "folder"), join(dir, "link")) // ahora un enlace (dentro del proyecto)
    rmSync(join(dir, "folder"))
    mkdirSync(join(dir, "folder")) // ahora una carpeta
    rmSync(join(dir, "outside"))
    symlinkSync(other, join(dir, "outside")) // ahora un enlace afuera
    const cp = r.end()!
    expect(cp.files).toEqual([])
    expect(cp.uncovered).toHaveLength(3)
    for (const n of ["link", "folder", "outside"]) expect(cp.uncovered.some((u) => u.startsWith(join(dir, n) + " (could not read it after the turn"))).toBe(true)
    expect(cp.uncovered.find((u) => u.startsWith(join(dir, "link")))).toContain("symbolic link")
  })

  test("a file that grew past the limit keeps its after hash (not stored) and a real deletion is recorded", () => {
    const dir = tempDir()
    const store = new SnapshotStore(join(tempDir(), "s"), 4, dir)
    writeFileSync(join(dir, "a"), "1")
    writeFileSync(join(dir, "gone"), "2")
    const r = new CheckpointRecorder(store)
    r.begin("q", 3)
    r.beforeWrite(join(dir, "a"))
    r.beforeWrite(join(dir, "gone"))
    writeFileSync(join(dir, "a"), "much longer")
    rmSync(join(dir, "gone"))
    const cp = r.end()!
    expect(cp.files).toEqual([
      { path: join(dir, "a"), before: sha256Hex("1"), after: sha256Hex("much longer"), modeBefore: expect.any(Number), modeAfter: expect.any(Number) },
      { path: join(dir, "gone"), before: sha256Hex("2"), after: null, modeBefore: expect.any(Number) },
    ])
    expect(store.has(sha256Hex("much longer"))).toBe(false)
    expect(cp.uncovered).toEqual([])
  })

  test("uncovered entries stay within the session limits", () => {
    const r = new CheckpointRecorder(new SnapshotStore(join(tempDir(), "s"), 1 << 20))
    r.begin("q".repeat((1 << 20) + 10), 1)
    for (let i = 0; i < 1500; i++) r.noteUncovered(`cmd ${i}`)
    r.noteUncovered("x".repeat(200_000))
    const cp = r.end()!
    expect(cp.uncovered).toHaveLength(1000)
    expect(cp.uncovered.at(-1)).toBe("… and 502 more not covered")
    expect(cp.question.length).toBeLessThanOrEqual(1 << 20)
  })

  test("a path written without a backup is not given a mid-turn 'before' later in the turn", () => {
    const dir = tempDir()
    const r = new CheckpointRecorder(new SnapshotStore(join(tempDir(), "s"), 1 << 20, dir))
    writeFileSync(join(dir, "a"), "1")
    r.begin("q", 1)
    r.noteUncoveredPath(join(dir, "a"), "no backup: test")
    writeFileSync(join(dir, "a"), "2")
    r.beforeWrite(join(dir, "a"))
    r.noteTreeChange(join(dir, "a"), null)
    writeFileSync(join(dir, "a"), "3")
    const cp = r.end()!
    expect(cp.files).toEqual([])
    expect(cp.uncovered).toEqual([`${join(dir, "a")} (no backup: test)`])
  })
})

describe("checkpoints in the agent", () => {
  test("write_file and edit_file of a turn become one checkpoint (no git needed)", async () => {
    const r = await makeAgent({
      responses: [
        reply({ calls: [{ name: "write_file", arguments: { path: "new.txt", content: "n\n" } }, { name: "edit_file", arguments: { path: "README.md", old_string: "hello", new_string: "bye" } }] }),
        reply({ text: "Done." }),
      ],
      snapshots: true,
    })
    expect(await r.agent.send("change things")).toBe("done")
    expect(r.agent.checkpoints.length).toBe(1)
    const cp = r.agent.checkpoints[0]!
    expect(cp.question).toBe("change things")
    expect(r.agent.messages[cp.msgIndex]!.role).toBe("user")
    expect(cp.files.map((f) => [f.path.endsWith("new.txt"), f.before === null])).toEqual([
      [true, true],
      [false, false],
    ])
    expect(readFileSync(join(r.dir, "README.md"), "utf8")).toContain("bye")
    await r.engine.quit()
  })

  test.skipIf(!hasGit)("bash changes are recorded through the separate git", async () => {
    const r = await makeAgent({
      responses: [reply({ calls: [{ name: "bash", arguments: { command: "echo made > made.txt && rm README.md" } }] }), reply({ text: "Ok." })],
      snapshots: true,
    })
    expect(await r.agent.send("shell")).toBe("done")
    const cp = r.agent.checkpoints[0]!
    const byName = Object.fromEntries(cp.files.map((f) => [f.path.slice(r.dir.length + 1), f]))
    expect(byName["made.txt"]!.before).toBeNull()
    expect(byName["README.md"]!.after).toBeNull()
    expect(existsSync(join(r.dir, "made.txt"))).toBe(true)
    await r.engine.quit()
  })

  test("a backup that fails asks; deny means the tool does not run", async () => {
    const r = await makeAgent({
      responses: [reply({ calls: [{ name: "write_file", arguments: { path: "README.md", content: "x" } }] }), reply({ text: "Ok." })],
      snapshots: { maxFileBytes: 1 },
      answer: (req) => (req.rule === "no-backup" ? "deny" : "once"),
    })
    expect(await r.agent.send("overwrite")).toBe("done")
    expect(readFileSync(join(r.dir, "README.md"), "utf8")).toBe("# demo\nhello\n")
    const tool = r.agent.messages.find((m) => m.role === "tool")!
    expect(tool.content).toContain("could not back up")
    await r.engine.quit()
  })

  test("a backup that fails and is approved runs the tool and the file is listed as uncovered", async () => {
    const r = await makeAgent({
      responses: [
        reply({ calls: [{ name: "write_file", arguments: { path: "README.md", content: "x" } }] }),
        reply({ calls: [{ name: "write_file", arguments: { path: "README.md", content: "y" } }] }),
        reply({ text: "Ok." }),
      ],
      snapshots: { maxFileBytes: 1 },
      answer: (req) => (req.rule === "no-backup" ? "session" : "once"),
    })
    expect(await r.agent.send("overwrite")).toBe("done")
    expect(readFileSync(join(r.dir, "README.md"), "utf8")).toBe("y")
    // "esta sesión": el segundo respaldo fallido ya no pregunta
    expect(r.asks.filter((a) => a.rule === "no-backup")).toHaveLength(1)
    const cp = r.agent.checkpoints[0]!
    expect(cp.files).toEqual([])
    expect(cp.uncovered).toHaveLength(1)
    expect(cp.uncovered[0]).toStartWith(join(r.snapshots!.project, "README.md") + " (no backup: ")
    await r.engine.quit()
  })

  test("Esc in the backup dialog: the tool does not run", async () => {
    const r = await makeAgent({
      responses: [reply({ calls: [{ name: "write_file", arguments: { path: "README.md", content: "x" } }] }), reply({ text: "Ok." })],
      snapshots: { maxFileBytes: 1 },
      answer: (req, signal) => {
        if (req.rule !== "no-backup") return "once"
        setTimeout(() => r.agent.interrupt(), 10)
        return new Promise((res) => signal.addEventListener("abort", () => res("cancelled")))
      },
    })
    expect(await r.agent.send("overwrite")).toBe("interrupted")
    expect(readFileSync(join(r.dir, "README.md"), "utf8")).toBe("# demo\nhello\n")
    await r.engine.quit()
  })

  test("without git (no tree), a bash that is not read-only is uncovered and the dialog says so", async () => {
    const r = await makeAgent({
      responses: [reply({ calls: [{ name: "bash", arguments: { command: "echo hi > hi.txt" } }] }), reply({ text: "Ok." })],
      snapshots: true,
    })
    // el guard se creó con el árbol; uno nuevo sin árbol (sin git) para esta prueba
    r.agent.runner.guards.length = 0
    r.agent.runner.guards.push(
      new SnapshotGuard({ recorder: r.snapshots!.recorder, store: r.snapshots!.store, tree: null, project: r.dir, cwd: r.dir, confirm: async () => true }),
    )
    expect(await r.agent.send("shell")).toBe("done")
    expect(r.asks[0]!.note).toContain("/undo does not cover what this command does (git is not installed)")
    expect(r.agent.checkpoints[0]!.uncovered).toEqual(["echo hi > hi.txt (git is not installed)"])
    expect(r.agent.checkpoints[0]!.files).toEqual([])
    await r.engine.quit()
  })

  test("a read-only command takes no backup and leaves no checkpoint", async () => {
    const r = await makeAgent({
      responses: [reply({ calls: [{ name: "bash", arguments: { command: "ls" } }] }), reply({ text: "Ok." })],
      snapshots: true,
    })
    expect(await r.agent.send("look")).toBe("done")
    expect(r.asks).toEqual([])
    expect(r.agent.checkpoints).toEqual([])
    await r.engine.quit()
  })

  test.skipIf(!hasGit)("bash: a symlink is never recorded as a file; permissions come from the file, not from git", async () => {
    const r = await makeAgent({
      responses: [
        reply({ calls: [{ name: "bash", arguments: { command: "rm link && rm swapped && ln -s README.md swapped && echo more >> secret.txt" } }] }),
        reply({ text: "Ok." }),
      ],
      snapshots: true,
    })
    symlinkSync("README.md", join(r.dir, "link"))
    writeFileSync(join(r.dir, "swapped"), "plain")
    writeFileSync(join(r.dir, "secret.txt"), "s\n")
    chmodSync(join(r.dir, "secret.txt"), 0o600)
    expect(await r.agent.send("shell")).toBe("done")
    const cp = r.agent.checkpoints[0]!
    const p = (n: string) => join(r.snapshots!.project, n)
    expect(cp.files.map((f) => f.path)).toEqual([p("secret.txt")])
    expect(cp.files[0]).toMatchObject({ before: sha256Hex("s\n"), after: sha256Hex("s\nmore\n"), modeBefore: 0o600, modeAfter: 0o600 })
    expect(cp.uncovered).toContain(`${p("link")} (it was a symbolic link)`)
    expect(cp.uncovered.some((u) => u.startsWith(`${p("swapped")} (could not read it after the turn: it is now a symbolic link`))).toBe(true)
    expect(statSync(join(r.dir, "secret.txt")).mode & 0o777).toBe(0o600)
    await r.engine.quit()
  })

  test("a compaction leaves the checkpoints without a message index; /clear drops them", async () => {
    const r = await makeAgent({
      responses: [reply({ calls: [{ name: "write_file", arguments: { path: "a.txt", content: "a" } }] }), reply({ text: "Done." }), "Summary of it."],
      snapshots: true,
    })
    await r.agent.send("make a")
    expect(r.agent.checkpoints[0]!.msgIndex).toBe(1)
    await r.agent.compact()
    expect(r.agent.checkpoints[0]!.msgIndex).toBe(-1)
    await r.agent.clear()
    expect(r.agent.checkpoints).toEqual([])
    await r.engine.quit()
  })
})

describe("checkpoints in the session", () => {
  test("saved with the session, back after /resume, with the question as typed", async () => {
    const dir = tempDir()
    writeFileSync(join(dir, "README.md"), "# demo\nhello\n")
    const sessions = join(tempDir(), "sessions")
    const data = tempDir("chimp-data-")
    const make = (responses: string[]) => {
      const store = new UiStore(initialState({ cwd: dir, model: "m", theme: "tokyo-night", think: true, expectedLoadMs: 0 }))
      const c = new Controller({
        config: defaultConfig({ HOME: dir }),
        cwd: dir,
        engineCommand: fakeCommand({ responses, ctx: 32768 }),
        store,
        sessions: new SessionStore(sessions),
        statePath: join(tempDir(), "state.json"),
        dataDir: data,
        protectedDirs: [join(dir, ".config", "chimp")],
        onExit: () => {},
      })
      return { c, store }
    }
    const a = make([reply({ calls: [{ name: "write_file", arguments: { path: "out.txt", content: "o" } }] }), reply({ text: "Done." })])
    await a.c.start()
    a.c.submit("write it, see @README.md")
    const until = Date.now() + 20000
    while (Date.now() < until) {
      if (a.store.getState().permission) a.c.answerPermission("once")
      if (!a.c.busy && (a.c.agent?.checkpoints.length ?? 0) > 0) break
      await Bun.sleep(10)
    }
    const cp = a.c.agent!.checkpoints[0]!
    expect(cp.question).toBe("write it, see @README.md")
    expect(cp.files.map((f) => f.path)).toEqual([join(dir, "out.txt")])
    // el almacén vive en la carpeta de datos dada, nunca en el proyecto
    expect(existsSync(join(data, "snapshots"))).toBe(true)
    await a.c.exit()
    const id = new SessionStore(sessions).list(dir)[0]!.id
    expect(new SessionStore(sessions).load(id).checkpoints).toEqual([cp])
    const b = make([])
    await b.c.start()
    await b.c.resume(id)
    expect(b.c.agent!.checkpoints).toEqual([cp])
    await b.c.exit()
  })
})
