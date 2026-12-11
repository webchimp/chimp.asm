import { describe, expect, spyOn, test } from "bun:test"
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, truncateSync, utimesSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { checkpointsFor, Controller } from "../src/app/controller"
import { defaultConfig } from "../src/config"
import { CheckpointRecorder, SnapshotGuard } from "../src/control/checkpoints"
import { BackupFailed, sha256Hex, SnapshotStore } from "../src/control/snapshots"
import { TreeSnapshotter } from "../src/control/snapshot-git"
import { CHECKPOINT_LIMITS, parseCheckpoints, type Checkpoint } from "../src/control/types"
import { CANCELLED_NOTE, DENIED_SKIP_NOTE, SKIPPED_NOTE, type GuardCall } from "../src/core/tool-runner"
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

  test("peek: the open turn as a checkpoint so far, without closing it (the same id end() gives later)", () => {
    const store = new SnapshotStore(join(tempDir(), "s"), 1 << 20)
    const dir = tempDir()
    writeFileSync(join(dir, "a"), "1")
    const r = new CheckpointRecorder(store)
    expect(r.peek()).toBeNull()
    r.begin("fix a", 1)
    r.beforeWrite(join(dir, "a"))
    // sin cambios todavía: nada que deshacer
    expect(r.peek()).toBeNull()
    writeFileSync(join(dir, "a"), "2")
    const p1 = r.peek()!
    expect(p1).toMatchObject({ question: "fix a", msgIndex: 1, uncovered: [] })
    expect(p1.files).toEqual([{ path: join(dir, "a"), before: sha256Hex("1"), after: sha256Hex("2"), modeBefore: expect.any(Number), modeAfter: expect.any(Number) }])
    // el "después" queda en el almacén (/redo tras retomar la sesión lo necesita)
    expect(store.has(sha256Hex("2"))).toBe(true)
    r.noteUncovered("rm -rf build (no git)")
    r.beforeWrite(join(dir, "b"))
    writeFileSync(join(dir, "b"), "new")
    const p2 = r.peek()!
    expect(p2.id).toBe(p1.id)
    expect(p2.files.map((f) => f.path)).toEqual([join(dir, "a"), join(dir, "b")])
    expect(p2.uncovered).toEqual(["rm -rf build (no git)"])
    // ver el turno no lo cambia: el primero sigue igual y peek otra vez da lo mismo
    expect(p1.files).toHaveLength(1)
    expect(r.peek()).toEqual(p2)
    expect(r.active).toBe(true)
    writeFileSync(join(dir, "a"), "3")
    const cp = r.end()!
    expect(cp.id).toBe(p1.id)
    expect(cp.files[0]!.after).toBe(sha256Hex("3"))
    expect(cp.uncovered).toEqual(["rm -rf build (no git)"])
    expect(r.peek()).toBeNull()
  })

  test("peek during a turn: marked partial with the time of the save; nothing changed yet is still null", () => {
    const store = new SnapshotStore(join(tempDir(), "s"), 1 << 20)
    const dir = tempDir()
    writeFileSync(join(dir, "a"), "1")
    const r = new CheckpointRecorder(store)
    r.begin("fix a", 1)
    r.beforeWrite(join(dir, "a"))
    expect(r.peek({ unfinishedAt: "2026-12-10T10:00:00.000Z" })).toBeNull()
    writeFileSync(join(dir, "a"), "2")
    r.noteUncovered("rm -rf build (no git)")
    const p = r.peek({ unfinishedAt: "2026-12-10T10:00:00.000Z" })!
    expect(p.partial).toBe(true)
    expect(p.uncovered).toEqual(["the turn was still running when this was saved (2026-12-10T10:00:00.000Z); changes after that are not covered", "rm -rf build (no git)"])
    expect(p.files).toHaveLength(1)
    // el turno abierto no cambia: al cerrarlo no lleva la nota ni queda parcial
    const cp = r.end()!
    expect(cp.partial).toBeUndefined()
    expect(cp.uncovered).toEqual(["rm -rf build (no git)"])
    // con `uncovered` lleno la nota va primero y el tope se respeta
    r.begin("many", 1)
    for (let i = 0; i < CHECKPOINT_LIMITS.uncovered + 5; i++) r.noteUncovered(`cmd ${i}`)
    const full = r.peek({ unfinishedAt: "2026-12-10T10:00:00.000Z" })!
    expect(full.uncovered).toHaveLength(CHECKPOINT_LIMITS.uncovered)
    expect(full.uncovered[0]).toStartWith("the turn was still running")
    expect(full.uncovered.at(-1)).toBe("… and 7 more not covered")
    expect(parseCheckpoints([full])).toHaveLength(1)
  })

  test("peek reads again only the files that changed since the last peek", () => {
    const store = new SnapshotStore(join(tempDir(), "s"), 10 << 20)
    const dir = tempDir()
    const big = join(dir, "big")
    const small = join(dir, "small")
    writeFileSync(big, "x")
    writeFileSync(small, "1")
    const r = new CheckpointRecorder(store)
    r.begin("change them", 1)
    r.beforeWrite(big)
    r.beforeWrite(small)
    writeFileSync(big, "y".repeat(4 << 20))
    writeFileSync(small, "2")
    // escritos hace rato (un archivo escrito en este mismo instante se vuelve a leer: podría cambiar sin que cambie su fecha)
    const old = new Date(Date.now() - 60_000)
    utimesSync(big, old, old)
    utimesSync(small, old, old)
    const reads: string[] = []
    const capture = spyOn(store, "capture")
    capture.mockImplementation(function (this: SnapshotStore, path: string, o?: { store?: boolean }) {
      reads.push(path)
      return SnapshotStore.prototype.capture.call(this, path, o)
    })
    const p1 = r.peek()!
    expect(reads).toEqual([big, small])
    expect(p1.files.map((f) => f.after)).toEqual([sha256Hex("y".repeat(4 << 20)), sha256Hex("2")])
    reads.length = 0
    // sin cambios: el segundo peek no lee nada y da lo mismo
    expect(r.peek()).toEqual(p1)
    expect(reads).toEqual([])
    // solo el que cambió se lee otra vez
    writeFileSync(small, "3")
    utimesSync(small, old, new Date(Date.now() - 30_000))
    const p2 = r.peek()!
    expect(reads).toEqual([small])
    expect(p2.files.map((f) => f.after)).toEqual([sha256Hex("y".repeat(4 << 20)), sha256Hex("3")])
    // uno recién escrito (fecha de ahora) se lee en cada peek
    reads.length = 0
    writeFileSync(small, "4")
    r.peek()
    r.peek()
    expect(reads).toEqual([small, small])
    // end() siempre lee todo (es el punto que queda)
    reads.length = 0
    expect(r.end()!.files.map((f) => f.after)).toEqual([sha256Hex("y".repeat(4 << 20)), sha256Hex("4")])
    expect(reads).toEqual([big, small])
    // un turno nuevo empieza sin lo que vio el anterior
    r.begin("again", 1)
    r.beforeWrite(big)
    writeFileSync(big, "z")
    utimesSync(big, old, old)
    reads.length = 0
    r.peek()
    expect(reads).toEqual([big])
    capture.mockRestore()
  })

  test("peek reads at most its byte budget per save; the rest is not covered by that save", () => {
    const store = new SnapshotStore(join(tempDir(), "s"), 1 << 20)
    const dir = tempDir()
    const [a, b] = [join(dir, "a"), join(dir, "b")]
    writeFileSync(a, "0")
    writeFileSync(b, "0")
    const r = new CheckpointRecorder(store, { peekBytes: 10 })
    r.begin("change them", 1)
    r.beforeWrite(a)
    r.beforeWrite(b)
    writeFileSync(a, "a".repeat(8))
    writeFileSync(b, "b".repeat(8))
    const old = new Date(Date.now() - 60_000)
    utimesSync(a, old, old)
    utimesSync(b, old, old)
    const p1 = r.peek()!
    expect(p1.files.map((f) => f.path)).toEqual([a])
    expect(p1.uncovered).toEqual([`${b} (not read for this save during the turn: over the 10 bytes it reads per save; /undo will not restore it from this save)`])
    expect(store.has(sha256Hex("b".repeat(8)))).toBe(false)
    // `a` ya está leído y no cambió: no gasta del presupuesto, así que ahora cabe `b`
    const p2 = r.peek()!
    expect(p2.files.map((f) => f.path)).toEqual([a, b])
    expect(p2.uncovered).toEqual([])
    // el cierre del turno no tiene presupuesto
    expect(r.end()!.files).toHaveLength(2)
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

  test("a file that grew past the limit is uncovered as too large without being read; a real deletion is recorded", () => {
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
    const read: string[] = []
    const capture = store.capture.bind(store)
    store.capture = (p, o) => (read.push(p), capture(p, o))
    const cp = r.end()!
    expect(cp.files).toEqual([{ path: join(dir, "gone"), before: sha256Hex("2"), after: null, modeBefore: expect.any(Number) }])
    expect(cp.uncovered).toEqual([`${join(dir, "a")} (too large after the turn: larger than the backup size limit; /undo will not restore it)`])
    // decidido por el tamaño: el archivo grande nunca se abre (ni para su hash)
    expect(read).toEqual([join(dir, "gone")])
    expect(store.has(sha256Hex("much longer"))).toBe(false)
  })

  test("end() with a 1 GiB file touched in the turn returns at once (sparse file, never hashed)", () => {
    const dir = tempDir()
    const store = new SnapshotStore(join(tempDir(), "s"), 10 << 20, dir)
    const r = new CheckpointRecorder(store)
    const big = join(dir, "big.bin")
    r.begin("q", 1)
    r.beforeWrite(big) // no existía
    writeFileSync(big, "")
    truncateSync(big, 1 << 30)
    const t0 = performance.now()
    const cp = r.end()!
    expect(performance.now() - t0).toBeLessThan(200)
    expect(cp.files).toEqual([])
    expect(cp.uncovered).toEqual([`${big} (too large after the turn: larger than the backup size limit; /undo will not restore it)`])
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
      new SnapshotGuard({ recorder: r.snapshots!.recorder, store: r.snapshots!.store, tree: null, project: r.dir, cwd: r.dir, confirm: async () => "once" }),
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

// Ronda de correcciones 1 (revisión adversaria de la Task 9: .superpowers/sdd/rv-m9/adv.test.ts).
describe("the backup dialog answers like the permission dialog", () => {
  const toolMsgs = (r: { agent: { messages: { role: string; content: string; status?: string }[] } }) => r.agent.messages.filter((m) => m.role === "tool")

  test("deny is a user denial: the tool does not run and the rest of the reply is skipped", async () => {
    const r = await makeAgent({
      responses: [
        reply({ calls: [{ name: "write_file", arguments: { path: "README.md", content: "x" } }, { name: "bash", arguments: { command: "echo ran > ran.txt" } }] }),
        reply({ text: "Ok." }),
      ],
      snapshots: { maxFileBytes: 1 },
      answer: (req) => (req.rule === "no-backup" ? "deny" : "once"),
    })
    expect(await r.agent.send("go")).toBe("done")
    const tools = toolMsgs(r)
    expect(tools.map((m) => m.status)).toEqual(["denied", "skipped"])
    expect(tools[0]!.content).toContain("could not back up")
    expect(tools[0]!.content).toContain("Do not retry it")
    expect(tools[1]!.content).toBe(DENIED_SKIP_NOTE)
    expect(existsSync(join(r.dir, "ran.txt"))).toBe(false)
    expect(readFileSync(join(r.dir, "README.md"), "utf8")).toBe("# demo\nhello\n")
    expect(r.asks.filter((a) => a.rule === "no-backup")).toHaveLength(1)
    await r.engine.quit()
  })

  test("a cancelled dialog (no answer) is skipped, not a denial, and the rest of the reply is skipped too", async () => {
    const r = await makeAgent({
      responses: [
        reply({ calls: [{ name: "write_file", arguments: { path: "README.md", content: "x" } }, { name: "write_file", arguments: { path: "z.txt", content: "z" } }] }),
        reply({ text: "Ok." }),
      ],
      snapshots: { maxFileBytes: 1 },
      answer: (req) => (req.rule === "no-backup" ? "cancelled" : "once"),
    })
    await r.agent.send("go")
    const tools = toolMsgs(r)
    expect(tools.map((m) => [m.status, m.content])).toEqual([
      ["skipped", CANCELLED_NOTE],
      ["skipped", CANCELLED_NOTE],
    ])
    const ends = r.events.filter((e) => e.type === "tool-end")
    expect(ends.map((e) => e.type === "tool-end" && [e.denied, e.skipped])).toEqual([
      [false, true],
      [false, true],
    ])
    expect(existsSync(join(r.dir, "z.txt"))).toBe(false)
    await r.engine.quit()
  })

  test("Esc in the dialog: skipped with the neutral note (never 'not approved'); the next call is skipped", async () => {
    let rr: Awaited<ReturnType<typeof makeAgent>> | undefined
    const r = await makeAgent({
      responses: [
        reply({ calls: [{ name: "write_file", arguments: { path: "README.md", content: "x" } }, { name: "write_file", arguments: { path: "z.txt", content: "z" } }] }),
        reply({ text: "Ok." }),
      ],
      snapshots: { maxFileBytes: 1 },
      answer: (req) => {
        if (req.rule !== "no-backup") return "once"
        setTimeout(() => rr!.agent.interrupt(), 10)
        return new Promise(() => {})
      },
    })
    rr = r
    expect(await r.agent.send("go")).toBe("interrupted")
    expect(toolMsgs(r).map((m) => [m.status, m.content])).toEqual([
      ["skipped", SKIPPED_NOTE],
      ["skipped", SKIPPED_NOTE],
    ])
    expect(existsSync(join(r.dir, "z.txt"))).toBe(false)
    expect(readFileSync(join(r.dir, "README.md"), "utf8")).toBe("# demo\nhello\n")
    await r.engine.quit()
  })

  test("the card asks while the backup dialog is open and runs again after it", async () => {
    let rr: Awaited<ReturnType<typeof makeAgent>> | undefined
    let atAsk: string | undefined
    const r = await makeAgent({
      responses: [reply({ calls: [{ name: "write_file", arguments: { path: "README.md", content: "x" } }] }), reply({ text: "Ok." })],
      snapshots: { maxFileBytes: 1 },
      answer: (req) => {
        if (req.rule === "no-backup") {
          const st = rr!.events.filter((e) => e.type === "tool-status" && e.id === req.id)
          atAsk = st.at(-1)?.type === "tool-status" ? (st.at(-1) as { status: string }).status : undefined
        }
        return "once"
      },
    })
    rr = r
    expect(await r.agent.send("go")).toBe("done")
    expect(atAsk).toBe("asking")
    const id = r.asks.find((a) => a.rule === "no-backup")!.id
    const seq = r.events.filter((e) => (e.type === "tool-status" || e.type === "tool-end") && e.id === id).map((e) => (e.type === "tool-status" ? e.status : "end"))
    expect(seq.slice(-2)).toEqual(["running", "end"])
    expect(readFileSync(join(r.dir, "README.md"), "utf8")).toBe("x")
    await r.engine.quit()
  })

  test("'this session' only covers the same reason: a disk error after 'too large' still asks", async () => {
    const r = await makeAgent({
      responses: [
        reply({
          calls: [
            { name: "write_file", arguments: { path: "README.md", content: "x" } },
            { name: "write_file", arguments: { path: "big.txt", content: "y" } },
            { name: "write_file", arguments: { path: "io.txt", content: "z" } },
          ],
        }),
        reply({ text: "Ok." }),
      ],
      snapshots: { maxFileBytes: 1 },
      answer: (req) => (req.rule === "no-backup" ? "session" : "once"),
    })
    writeFileSync(join(r.dir, "big.txt"), "big")
    const rec = r.snapshots!.recorder
    const orig = rec.beforeWrite.bind(rec)
    rec.beforeWrite = (p: string) => {
      if (p.endsWith("/io.txt")) throw new BackupFailed("could not save the backup 0123 (ENOSPC)")
      orig(p)
    }
    expect(await r.agent.send("go")).toBe("done")
    expect(r.asks.filter((a) => a.rule === "no-backup").map((a) => a.summary)).toEqual(["no backup (too large)", "no backup (backup error)"])
    expect(readFileSync(join(r.dir, "io.txt"), "utf8")).toBe("z")
    expect(r.agent.checkpoints[0]!.uncovered).toHaveLength(3)
    expect(r.agent.checkpoints[0]!.partial).toBeUndefined()
    // nunca una regla de la política
    expect([...(r.agent as unknown as { o: { policy: { sessionRules: Set<string> } } }).o.policy.sessionRules]).toEqual([])
    await r.engine.quit()
  })

  test("a write outside the project approved in the permission dialog: no backup dialog, the dialog said so, uncovered", async () => {
    const out = join(realpathSync(tempDir()), "outside.txt")
    const r = await makeAgent({
      responses: [reply({ calls: [{ name: "write_file", arguments: { path: out, content: "o" } }] }), reply({ calls: [{ name: "write_file", arguments: { path: out, content: "p" } }] }), reply({ text: "Ok." })],
      snapshots: true,
    })
    expect(await r.agent.send("out")).toBe("done")
    expect(r.asks.map((a) => a.rule)).not.toContain("no-backup")
    expect(r.asks[0]!.note).toContain(`/undo will not cover ${out}: it is outside the project`)
    expect(readFileSync(out, "utf8")).toBe("p")
    expect(r.agent.checkpoints[0]!.uncovered).toEqual([`${out} (outside the project, not backed up)`])
    expect(r.agent.checkpoints[0]!.files).toEqual([])
    await r.engine.quit()
  })

  test("a write outside the project allowed without a dialog still asks before running without a backup", async () => {
    const out = join(realpathSync(tempDir()), "o.txt")
    const r = await makeAgent({ responses: [], snapshots: true, answer: (req) => (req.rule === "no-backup" ? "deny" : "once") })
    const g = r.agent.runner.guards.find((x) => x.name === "snapshots")!
    r.snapshots!.recorder.begin("q", 1)
    const c: GuardCall = { id: "t9", tool: r.tools.get("write_file")!, name: "write_file", args: { path: out, content: "o" }, index: 0 }
    await g.check!(c, { kind: "allow", reason: 'rule "write_file" (config)' })
    expect(await g.beforeRun!(c)).toMatchObject({ kind: "deny" })
    expect(r.asks.map((a) => [a.rule, a.summary])).toEqual([["no-backup", "no backup (outside the project)"]])
    await r.engine.quit()
  })

  test("a guard that throws in beforeRun: the tool does not run", async () => {
    const r = await makeAgent({
      responses: [reply({ calls: [{ name: "write_file", arguments: { path: "README.md", content: "x" } }] }), reply({ text: "Ok." })],
      snapshots: true,
    })
    r.snapshots!.recorder.beforeWrite = () => {
      throw new Error("boom")
    }
    await r.agent.send("x")
    expect(readFileSync(join(r.dir, "README.md"), "utf8")).toBe("# demo\nhello\n")
    expect(toolMsgs(r)[0]!.content).toBe("Error: boom")
    await r.engine.quit()
  })
})

describe("checkpoints of a turn that ends badly", () => {
  test("an engine crash after a write still closes the checkpoint", async () => {
    const r = await makeAgent({
      responses: [reply({ calls: [{ name: "write_file", arguments: { path: "c.txt", content: "c" } }] }), reply({ text: "never" })],
      snapshots: true,
      crashOnGen: 2,
    })
    expect(await r.agent.send("crash")).toBe("error")
    const cp = r.agent.checkpoints[0]!
    expect(cp.files.map((f) => [f.path.endsWith("/c.txt"), f.before])).toEqual([[true, null]])
  })

  test.skipIf(!hasGit)("Esc in the middle of a bash: what it changed before the kill is recorded", async () => {
    let rr: Awaited<ReturnType<typeof makeAgent>> | undefined
    const r = await makeAgent({
      responses: [reply({ calls: [{ name: "bash", arguments: { command: "echo x > f.txt; echo y >> README.md; sleep 20" } }] }), reply({ text: "Ok." })],
      snapshots: true,
      answer: () => {
        setTimeout(() => rr!.agent.interrupt(), 1500)
        return "once"
      },
    })
    rr = r
    expect(await r.agent.send("sh")).toBe("interrupted")
    const cp = r.agent.checkpoints[0]!
    const by = Object.fromEntries(cp.files.map((f) => [f.path.split("/").pop()!, f]))
    expect(Object.keys(by).sort()).toEqual(["README.md", "f.txt"])
    expect(by["README.md"]!.before).toBe(sha256Hex("# demo\nhello\n"))
    expect(by["f.txt"]!.before).toBeNull()
    expect(cp.partial).toBeUndefined()
    await r.engine.quit()
  }, 30_000)
})

describe.skipIf(!hasGit)("bash checkpoints", () => {
  test("write, bash and edit on the same files: the first before and the last after", async () => {
    const r = await makeAgent({
      responses: [
        reply({ calls: [{ name: "write_file", arguments: { path: "a.txt", content: "1" } }, { name: "edit_file", arguments: { path: "README.md", old_string: "hello", new_string: "bye" } }] }),
        reply({ calls: [{ name: "bash", arguments: { command: "echo 2 > a.txt && sed -i s/bye/ciao/ README.md" } }] }),
        reply({ calls: [{ name: "edit_file", arguments: { path: "README.md", old_string: "ciao", new_string: "fin" } }] }),
        reply({ text: "Ok." }),
      ],
      snapshots: true,
    })
    await r.agent.send("go")
    const cp = r.agent.checkpoints[0]!
    const by = Object.fromEntries(cp.files.map((f) => [f.path.split("/").pop()!, f]))
    expect(by["a.txt"]!.before).toBeNull()
    expect(by["a.txt"]!.after).toBe(sha256Hex("2\n"))
    expect(by["README.md"]!.before).toBe(sha256Hex("# demo\nhello\n"))
    expect(by["README.md"]!.after).toBe(sha256Hex("# demo\nfin\n"))
    expect(r.snapshots!.store.get(by["README.md"]!.before!)).toBeTruthy()
    expect(cp.uncovered).toEqual([])
    await r.engine.quit()
  })

  test("a FIFO at the end of the turn does not hang and is reported", async () => {
    const r = await makeAgent({
      responses: [
        reply({ calls: [{ name: "write_file", arguments: { path: "p.txt", content: "p" } }] }),
        reply({ calls: [{ name: "bash", arguments: { command: "rm p.txt && mkfifo p.txt && mkfifo q.fifo" } }] }),
        reply({ text: "Ok." }),
      ],
      snapshots: true,
    })
    const t0 = Date.now()
    await r.agent.send("fifo")
    expect(Date.now() - t0).toBeLessThan(10_000)
    const cp = r.agent.checkpoints[0]!
    expect(cp.uncovered.some((u) => u.startsWith(`${join(r.snapshots!.project, "p.txt")} (could not read it after the turn`))).toBe(true)
    await r.engine.quit()
  })

  test("a file deleted by bash comes back with 0666 minus the umask (0777 if git had it executable)", async () => {
    const r = await makeAgent({
      responses: [reply({ calls: [{ name: "bash", arguments: { command: "rm README.md run.sh && chmod +x ex.sh" } }] }), reply({ text: "Ok." })],
      snapshots: true,
    })
    chmodSync(join(r.dir, "README.md"), 0o644)
    writeFileSync(join(r.dir, "run.sh"), "#!/bin/sh\n")
    chmodSync(join(r.dir, "run.sh"), 0o750)
    writeFileSync(join(r.dir, "ex.sh"), "#!/bin/sh\n")
    chmodSync(join(r.dir, "ex.sh"), 0o640)
    await r.agent.send("rm")
    const um = process.umask()
    const by = Object.fromEntries(r.agent.checkpoints[0]!.files.map((f) => [f.path.split("/").pop()!, f]))
    expect(by["README.md"]).toMatchObject({ modeBefore: 0o666 & ~um, after: null })
    expect(by["run.sh"]).toMatchObject({ modeBefore: 0o777 & ~um, after: null })
    // existe: sus permisos con el bit de ejecución de git
    expect(by["ex.sh"]).toMatchObject({ modeBefore: 0o640, modeAfter: statSync(join(r.dir, "ex.sh")).mode & 0o777 })
    await r.engine.quit()
  })

  test("a bash deleting 2100 files: every one is backed up (in batches)", async () => {
    const r = await makeAgent({
      responses: [reply({ calls: [{ name: "bash", arguments: { command: "rm -rf many" } }] }), reply({ text: "Ok." })],
      snapshots: true,
    })
    mkdirSync(join(r.dir, "many"))
    for (let i = 0; i < 2100; i++) writeFileSync(join(r.dir, "many", `f${i}`), `c${i % 7}\n`)
    await r.agent.send("rm")
    const cp = r.agent.checkpoints[0]!
    expect(cp.files).toHaveLength(2100)
    expect(cp.files.every((f) => f.before !== null && f.after === null)).toBe(true)
    expect(cp.files.find((f) => f.path.endsWith("/many/f9"))!.before).toBe(sha256Hex("c2\n"))
    expect(cp.uncovered).toEqual([])
    expect(cp.partial).toBeUndefined()
    await r.engine.quit()
  }, 120_000)

  test("a new Esc while a bash's changes are saved stops between batches: the rest is uncovered and the checkpoint is partial", async () => {
    const P = realpathSync(tempDir())
    for (let i = 0; i < 5; i++) writeFileSync(join(P, `f${i}`), `c${i}\n`)
    const store = new SnapshotStore(join(tempDir(), "s"), 1 << 20, P)
    const tree = new TreeSnapshotter({ project: P, gitDir: join(tempDir(), "git"), maxTreeFiles: 1000, maxTreeBytes: 1 << 26, home: "/nonexistent-home" })
    const rec = new CheckpointRecorder(store)
    let esc = 1 // el Esc que cortó el comando
    const blobs = tree.blobs.bind(tree)
    tree.blobs = async (t, p, o, each) => {
      const left = await blobs(t, p, o, each)
      esc = 2 // otro Esc tras la primera tanda
      return left
    }
    const g = new SnapshotGuard({ recorder: rec, store, tree, project: P, cwd: P, confirm: async () => "once", escapes: () => esc, blobBatch: 2 })
    g.turnStart("q", 1)
    const c = { id: "t1", name: "bash", args: { command: "rm f*" }, tool: {} as never, index: 0 } as GuardCall
    await g.beforeRun(c)
    for (let i = 0; i < 5; i++) rmSync(join(P, `f${i}`))
    await g.afterRun(c, { ok: true, output: "" })
    const cp = rec.end()!
    expect(cp.files.map((f) => [f.path.slice(P.length + 1), f.before])).toEqual([
      ["f0", sha256Hex("c0\n")],
      ["f1", sha256Hex("c1\n")],
    ])
    expect(cp.uncovered).toEqual(["rm f* (3 changed files not backed up: interrupted)"])
    expect(cp.partial).toBe(true)
  })

  test("an uncovered bash marks the checkpoint partial (a later covered bash sees a deleted file as new)", async () => {
    const P = realpathSync(tempDir())
    writeFileSync(join(P, "keep.txt"), "orig\n")
    const store = new SnapshotStore(join(tempDir(), "s"), 1 << 20, P)
    const tree = new TreeSnapshotter({ project: P, gitDir: join(tempDir(), "git"), maxTreeFiles: 1000, maxTreeBytes: 1 << 26, home: "/nonexistent-home" })
    const rec = new CheckpointRecorder(store)
    let n = 0
    const snap = tree.snapshot.bind(tree)
    tree.snapshot = async () => (++n === 1 ? { ok: false as const, reason: "transient" } : snap())
    const g = new SnapshotGuard({ recorder: rec, store, tree, project: P, cwd: P, confirm: async () => "once" })
    g.turnStart("q", 1)
    const c1 = { id: "t1", name: "bash", args: { command: "rm keep.txt" }, tool: {} as never, index: 0 } as GuardCall
    await g.beforeRun(c1)
    rmSync(join(P, "keep.txt"))
    await g.afterRun(c1, { ok: true, output: "" })
    const c2 = { id: "t2", name: "bash", args: { command: "echo new > keep.txt" }, tool: {} as never, index: 0 } as GuardCall
    await g.beforeRun(c2)
    writeFileSync(join(P, "keep.txt"), "new\n")
    await g.afterRun(c2, { ok: true, output: "" })
    const cp = rec.end()!
    expect(cp.files.map((f) => [f.path.slice(P.length + 1), f.before])).toEqual([["keep.txt", null]])
    expect(cp.uncovered).toEqual(["rm keep.txt (transient)"])
    expect(cp.partial).toBe(true)
  })
})

describe("checkpoint limits keep the newest", () => {
  const cp = (i: number): Checkpoint => ({ id: `c${i}`, at: "2026-11-30T00:00:00.000Z", question: "q", msgIndex: -1, files: [], uncovered: ["x"] })
  const n = CHECKPOINT_LIMITS.checkpoints

  test("parseCheckpoints and checkpointsFor keep the newest past the limit; partial is validated", () => {
    const many = Array.from({ length: n + 2 }, (_, i) => cp(i))
    for (const kept of [parseCheckpoints(many), checkpointsFor(many, [])]) {
      expect(kept).toHaveLength(n)
      expect(kept[0]!.id).toBe("c2")
      expect(kept.at(-1)!.id).toBe(`c${n + 1}`)
    }
    expect(parseCheckpoints([{ ...cp(1), partial: true }])).toEqual([{ ...cp(1), partial: true }])
    expect(parseCheckpoints([{ ...cp(1), partial: false }])).toEqual([cp(1)])
    expect(parseCheckpoints([{ ...cp(1), partial: "yes" }])).toEqual([])
  })

  test("checkpointsFor never keeps an index on a message that is not the user's", () => {
    const msgs = [
      { role: "system" as const, content: "" },
      { role: "user" as const, content: "a" },
      { role: "assistant" as const, content: "b" },
    ]
    const cps = [1, 2, 9, -1].map((msgIndex, i) => ({ ...cp(i), msgIndex }))
    expect(checkpointsFor(cps, msgs).map((c) => c.msgIndex)).toEqual([1, -1, -1, -1])
    expect(checkpointsFor(cps, msgs, false).map((c) => c.msgIndex)).toEqual([-1, -1, -1, -1])
  })

  test("the agent drops the oldest checkpoint past the limit", async () => {
    const r = await makeAgent({ responses: [reply({ calls: [{ name: "write_file", arguments: { path: "a.txt", content: "a" } }] }), reply({ text: "Ok." })], snapshots: true })
    r.agent.checkpoints = Array.from({ length: n }, (_, i) => cp(i))
    await r.agent.send("one more")
    expect(r.agent.checkpoints).toHaveLength(n)
    expect(r.agent.checkpoints[0]!.id).toBe("c1")
    expect(r.agent.checkpoints.at(-1)!.question).toBe("one more")
    await r.engine.quit()
  })
})
