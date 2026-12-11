import { describe, expect, spyOn, test } from "bun:test"
import { chmodSync, existsSync, linkSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from "node:fs"
import { basename, join } from "node:path"
import { appendIndex, CheckpointRecorder, HARD_LINK_WHY, pruneStore, readIndex, summarize, type StoreIndexEntry, type UndoReport } from "../src/control/checkpoints"
import { SnapshotStore } from "../src/control/snapshots"
import type { Checkpoint } from "../src/control/types"
import { checkpointsFor, Controller } from "../src/app/controller"
import type { AgentEvent } from "../src/agent/events"
import { defaultConfig } from "../src/config"
import { SessionStore } from "../src/sessions"
import { initialState, UiStore } from "../src/ui/state"
import { skillBody } from "../src/app/command-registry"
import { expandCommand, type CustomCommand } from "../src/commands/custom"
import { discoverSkills } from "../src/skills/discover"
import { skillPrepare } from "../src/skills/prepare"
import type { ToolGuard } from "../src/core/tool-runner"
import type { ToolContext } from "../src/tools/types"
import { makeAgent, reply, type AgentRig } from "./agent-helpers"
import { fakeCommand, tempDir } from "./helpers"
import { makeSkill } from "./skill-helpers"

const hasGit = Bun.spawnSync(["git", "--version"]).exitCode === 0
const yes = async () => true

describe("/undo and /redo", () => {
  test("undo restores edited and created files, removes the turn and returns the question; redo puts it back", async () => {
    const r = await makeAgent({
      responses: [
        reply({ calls: [{ name: "write_file", arguments: { path: "new.txt", content: "n\n" } }, { name: "edit_file", arguments: { path: "README.md", old_string: "hello", new_string: "bye" } }] }),
        reply({ text: "Done." }),
        // con razonamiento: en modo think la plantilla de Qwen3 pone el bloque <think> en la última respuesta
        reply({ think: "again", text: "Again." }),
      ],
      snapshots: true,
    })
    expect(await r.agent.send("change things")).toBe("done")
    const before = r.agent.messages.length
    const rep = (await r.agent.undo(yes))!
    expect(rep).toMatchObject({ edited: 1, created: 1, deleted: 0, skipped: [], rewound: true })
    expect(readFileSync(join(r.dir, "README.md"), "utf8")).toBe("# demo\nhello\n")
    expect(existsSync(join(r.dir, "new.txt"))).toBe(false)
    expect(r.agent.messages.map((m) => m.role)).toEqual(["system"])
    expect(r.events.filter((e) => e.type === "user-returned").at(-1)).toEqual({ type: "user-returned", text: "change things" })
    expect(await r.dump()).toBe(r.templateForNext())
    const rr = (await r.agent.redo(yes))!
    expect(rr).toMatchObject({ edited: 1, created: 1 })
    expect(readFileSync(join(r.dir, "README.md"), "utf8")).toContain("bye")
    expect(r.agent.messages.length).toBe(before)
    expect(r.agent.cacheValid).toBe(false)
    expect(await r.agent.send("next")).toBe("done")
    expect(await r.dump()).toBe(r.template())
    await r.engine.quit()
  })

  test("a file changed after the turn asks before being overwritten", async () => {
    const r = await makeAgent({ responses: [reply({ calls: [{ name: "edit_file", arguments: { path: "README.md", old_string: "hello", new_string: "bye" } }] }), reply({ text: "Ok." })], snapshots: true })
    expect(await r.agent.send("edit")).toBe("done")
    writeFileSync(join(r.dir, "README.md"), "user edit\n")
    const asked: string[] = []
    const rep = (await r.agent.undo(async (p, why) => {
      asked.push(`${p.endsWith("README.md")}:${why}`)
      return false
    }))!
    expect(asked).toEqual(["true:it changed after the turn"])
    expect(rep.skipped.length).toBe(1)
    expect(readFileSync(join(r.dir, "README.md"), "utf8")).toBe("user edit\n")
    await r.engine.quit()
  })

  test.skipIf(!hasGit)("bash: create, modify, delete and an exec bit come back byte for byte; redo touches only those files", async () => {
    const r = await makeAgent({
      responses: [reply({ calls: [{ name: "bash", arguments: { command: "printf 'a\\r\\nb' > made.txt && chmod 755 run.sh && rm README.md && printf z >> other.txt" } }] }), reply({ text: "Ok." })],
      snapshots: true,
    })
    writeFileSync(join(r.dir, "run.sh"), "#!/bin/sh\n")
    chmodSync(join(r.dir, "run.sh"), 0o644)
    writeFileSync(join(r.dir, "other.txt"), "o")
    writeFileSync(join(r.dir, "untouched.txt"), "u")
    expect(await r.agent.send("shell")).toBe("done")
    const mtime = statSync(join(r.dir, "untouched.txt")).mtimeMs
    await r.agent.undo(yes)
    expect(existsSync(join(r.dir, "made.txt"))).toBe(false)
    expect(readFileSync(join(r.dir, "README.md"), "utf8")).toBe("# demo\nhello\n")
    expect(statSync(join(r.dir, "run.sh")).mode & 0o777).toBe(0o644)
    expect(readFileSync(join(r.dir, "other.txt"), "utf8")).toBe("o")
    await r.agent.redo(yes)
    expect(readFileSync(join(r.dir, "made.txt"), "utf8")).toBe("a\r\nb")
    expect(statSync(join(r.dir, "run.sh")).mode & 0o777).toBe(0o755)
    expect(statSync(join(r.dir, "untouched.txt")).mtimeMs).toBe(mtime)
    await r.engine.quit()
  })

  test("undo after a compaction restores files but cannot rewind the conversation", async () => {
    const r = await makeAgent({
      responses: [reply({ calls: [{ name: "write_file", arguments: { path: "n.txt", content: "1" } }] }), reply({ text: "Ok." }), "Summary of it."],
      snapshots: true,
    })
    expect(await r.agent.send("make n")).toBe("done")
    await r.agent.compact()
    const rep = (await r.agent.undo(yes))!
    expect(rep.rewound).toBe(false)
    expect(existsSync(join(r.dir, "n.txt"))).toBe(false)
    await r.engine.quit()
  })

  test("a new message empties the redo stack", async () => {
    const r = await makeAgent({ responses: [reply({ calls: [{ name: "write_file", arguments: { path: "n.txt", content: "1" } }] }), reply({ text: "Ok." }), reply({ text: "Hi." })], snapshots: true })
    await r.agent.send("make n")
    await r.agent.undo(yes)
    expect(r.agent.redoStack.length).toBe(1)
    await r.agent.send("hello")
    expect(r.agent.redoStack.length).toBe(0)
    expect(await r.agent.redo(yes)).toBeNull()
    await r.engine.quit()
  })
})

/** Los avisos de error del agente (p. ej. por qué no se mandó un /comando). */
const errors = (r: AgentRig) => r.events.filter((e) => e.type === "notice" && e.level === "error").map((e) => (e as { text: string }).text)
/** El `expand` de un comando propio, como lo arma el controlador (sin @menciones). */
const commandExpand = (r: AgentRig, cmd: CustomCommand) => (ctx: ToolContext) => expandCommand(cmd, "", { cwd: r.dir, exec: ctx.exec!, mentions: (t) => t })

describe("/undo covers the ! commands of skills and commands", () => {
  const cmdOf = (body: string): CustomCommand => ({ name: "fix", file: "/c/fix.md", scope: "personal", allowedTools: [], body })

  test.skipIf(!hasGit)("a skill the model loads: the file its approved ! command changed comes back and the turn is removed", async () => {
    const win = tempDir()
    makeSkill(win, "fix", { body: "Ctx: !`echo ctx-ok`\nRun: !`printf 'changed\\n' > README.md`\n" })
    const r = await makeAgent({ responses: [reply({ calls: [{ name: "skill", arguments: { name: "fix" } }] }), reply({ text: "Loaded." })], skills: [{ dir: win, scope: "personal", source: win }], snapshots: true })
    expect(await r.agent.send("use fix")).toBe("done")
    expect(readFileSync(join(r.dir, "README.md"), "utf8")).toBe("changed\n")
    const rep = (await r.agent.undo(yes))!
    expect(rep).toMatchObject({ edited: 1, created: 0, deleted: 0, failed: [], uncovered: [], partial: false, rewound: true, turns: 1 })
    expect(readFileSync(join(r.dir, "README.md"), "utf8")).toBe("# demo\nhello\n")
    expect(r.agent.messages.map((m) => m.role)).toEqual(["system"])
    // /redo vuelve a dejar lo que hizo el comando
    expect(await r.agent.redo(yes)).toMatchObject({ edited: 1, rewound: true })
    expect(readFileSync(join(r.dir, "README.md"), "utf8")).toBe("changed\n")
    await r.engine.quit()
  })

  test.skipIf(!hasGit)("/skill typed by the user: its ! commands run before the message and belong to that turn", async () => {
    const win = tempDir()
    makeSkill(win, "fix", { body: "Run: !`printf 'changed\\n' > README.md && printf n > made.txt`\n" })
    const [skill] = discoverSkills([{ dir: win, scope: "personal", source: win }], { disabled: [] }).skills
    const r = await makeAgent({ responses: [reply({ text: "Ok." })], snapshots: true })
    const prepare = skillPrepare({ policy: r.policy, localMaxTokens: 1e9, allow: {}, localActive: () => false, requestCloud: () => {}, active: new Set() })
    const expand = async (ctx: ToolContext) => {
      const p = await prepare(skill!, skillBody(skill!, "", { projectDir: r.dir, sessionId: "test-session" }), ctx)
      return p.ok ? { ok: true as const, text: p.body } : p
    }
    expect(await r.agent.send("/fix", { expand })).toBe("done")
    expect(r.asks.map((a) => a.summary)).toEqual(["printf 'changed\\n' > README.md && printf n > made.txt"])
    expect(existsSync(join(r.dir, "made.txt"))).toBe(true)
    const rep = (await r.agent.undo(yes))!
    expect(rep).toMatchObject({ edited: 1, created: 1, failed: [], partial: false, rewound: true, turns: 1 })
    expect(readFileSync(join(r.dir, "README.md"), "utf8")).toBe("# demo\nhello\n")
    expect(existsSync(join(r.dir, "made.txt"))).toBe(false)
    expect(r.agent.messages.map((m) => m.role)).toEqual(["system"])
    expect(r.events.filter((e) => e.type === "user-returned").at(-1)).toEqual({ type: "user-returned", text: "/fix" })
    expect(await r.dump()).toBe(r.templateForNext())
    await r.engine.quit()
  })

  test.skipIf(!hasGit)("a custom command: the file its approved ! command changed comes back with /undo, and only that turn goes", async () => {
    const r = await makeAgent({ responses: [reply({ text: "First." }), reply({ text: "Fixed." })], snapshots: true })
    expect(await r.agent.send("hello")).toBe("done")
    const cmd = cmdOf("Before: !`printf 'changed\\n' > README.md && echo done`\nNow fix it.")
    const expand = (ctx: ToolContext) => expandCommand(cmd, "", { cwd: r.dir, exec: ctx.exec!, mentions: (t) => t })
    expect(await r.agent.send("/fix", { expand })).toBe("done")
    expect(r.agent.messages.find((m) => m.role === "user" && m.content.includes("Before: done"))).toBeDefined()
    expect(readFileSync(join(r.dir, "README.md"), "utf8")).toBe("changed\n")
    const rep = (await r.agent.undo(yes))!
    expect(rep).toMatchObject({ edited: 1, failed: [], partial: false, rewound: true, turns: 1 })
    expect(readFileSync(join(r.dir, "README.md"), "utf8")).toBe("# demo\nhello\n")
    expect(r.agent.messages.filter((m) => m.role === "user")).toHaveLength(1)
    expect(await r.dump()).toBe(r.templateForNext())
    await r.engine.quit()
  })

  test.skipIf(!hasGit)("a command whose second ! is denied: the message is not sent, but /undo still restores what the first one changed", async () => {
    const r = await makeAgent({ responses: [reply({ text: "never" })], snapshots: true, answer: (q) => (q.summary.startsWith("rm") ? "deny" : "once") })
    const cmd = cmdOf("A: !`printf 'changed\\n' > README.md`\nB: !`rm -rf build`\n")
    const expand = (ctx: ToolContext) => expandCommand(cmd, "", { cwd: r.dir, exec: ctx.exec!, mentions: (t) => t })
    expect(await r.agent.send("/fix", { expand })).toBe("error")
    expect(readFileSync(join(r.dir, "README.md"), "utf8")).toBe("changed\n")
    expect(errors(r)).toEqual(["/fix needs the command `rm -rf build`, which was not allowed (the user denied it)\nFiles changed by earlier ! lines can be restored with /undo."])
    expect(r.agent.messages.map((m) => m.role)).toEqual(["system"])
    const rep = (await r.agent.undo(yes))!
    expect(rep).toMatchObject({ edited: 1, failed: [], rewound: false, turns: 0 })
    expect(r.agent.messages.map((m) => m.role)).toEqual(["system"])
    expect(summarize(rep, "undo")).toContain("its message never reached it")
    expect(readFileSync(join(r.dir, "README.md"), "utf8")).toBe("# demo\nhello\n")
    await r.engine.quit()
  })

  test.skipIf(!hasGit)("a deny rule still stops a ! command before it runs (nothing to undo)", async () => {
    const r = await makeAgent({ responses: [reply({ text: "never" })], snapshots: true, config: { permissions: { allow: [], deny: ["bash:touch"] } } as never })
    const cmd = cmdOf("A: !`touch made.txt`\n")
    const expand = (ctx: ToolContext) => expandCommand(cmd, "", { cwd: r.dir, exec: ctx.exec!, mentions: (t) => t })
    expect(await r.agent.send("/fix", { expand })).toBe("error")
    expect(r.asks).toEqual([])
    expect(existsSync(join(r.dir, "made.txt"))).toBe(false)
    expect(errors(r)).toEqual(['/fix needs the command `touch made.txt`, which was not allowed (denied by rule "bash:touch" in config.json)'])
    expect(await r.agent.undo(yes)).toBeNull()
    await r.engine.quit()
  })

  test.skipIf(!hasGit)("read-only ! commands take no snapshot and leave nothing to undo", async () => {
    const r = await makeAgent({ responses: [reply({ text: "Ok." })], snapshots: true })
    let snaps = 0
    const tree = r.snapshots!.tree!
    const orig = tree.snapshot.bind(tree)
    tree.snapshot = () => {
      snaps++
      return orig()
    }
    const cmd = cmdOf("A: !`echo ctx-ok`\nB: !`ls`\n")
    expect(await r.agent.send("/fix", { expand: commandExpand(r, cmd) })).toBe("done")
    expect(r.asks).toEqual([])
    expect(snaps).toBe(0)
    expect(await r.agent.undo(yes)).toBeNull()
    await r.engine.quit()
  })

  test.skipIf(!hasGit)("Esc in the middle of a ! command of a custom command: what it already changed comes back with /undo", async () => {
    const r = await makeAgent({ responses: [reply({ text: "never" })], snapshots: true })
    const cmd = cmdOf("A: !`printf 'changed\\n' > README.md && sleep 20`\n")
    const readme = join(r.dir, "README.md")
    const esc = (async () => {
      while (readFileSync(readme, "utf8") !== "changed\n") await Bun.sleep(10)
      r.agent.interrupt()
    })()
    const t0 = Date.now()
    expect(await r.agent.send("/fix", { expand: commandExpand(r, cmd) })).toBe("interrupted")
    await esc
    expect(Date.now() - t0).toBeLessThan(10_000)
    expect(r.agent.messages.map((m) => m.role)).toEqual(["system"])
    const rep = (await r.agent.undo(yes))!
    expect(rep).toMatchObject({ edited: 1, failed: [], rewound: false })
    expect(readFileSync(readme, "utf8")).toBe("# demo\nhello\n")
    await r.engine.quit()
  })

  test("without git: the dialog of a ! command says /undo does not cover it, and the checkpoint is partial with the command", async () => {
    const r = await makeAgent({ responses: [reply({ text: "Ok." })], snapshots: { tree: false } })
    const cmd = cmdOf("A: !`printf 'changed\\n' > README.md`\n")
    expect(await r.agent.send("/fix", { expand: commandExpand(r, cmd) })).toBe("done")
    expect(r.asks.map((a) => a.note)).toEqual(["requested by a skill or command\n/undo does not cover what this command does (git is not installed)."])
    const rep = (await r.agent.undo(yes))!
    expect(rep).toMatchObject({ edited: 0, partial: true, rewound: true, uncovered: ["printf 'changed\\n' > README.md (git is not installed)"] })
    expect(summarize(rep, "undo")).toContain("This turn was only partially backed up; /undo did not cover:\n  printf 'changed\\n' > README.md (git is not installed)")
    expect(readFileSync(join(r.dir, "README.md"), "utf8")).toBe("changed\n")
    await r.engine.quit()
  })
})

describe("guards around approved ! commands", () => {
  const cmdOf = (body: string): CustomCommand => ({ name: "fix", file: "/c/fix.md", scope: "personal", allowedTools: [], body })

  test("an exec guard whose beforeRun says no, or throws: the ! command does not run and the reason is clear", async () => {
    const deny: ToolGuard = { name: "fake", exec: true, beforeRun: async () => ({ kind: "deny", output: "Error: no." }) }
    const boom: ToolGuard = {
      name: "fake",
      exec: true,
      beforeRun: async () => {
        throw new Error("boom")
      },
    }
    for (const [g, why] of [
      [deny, "the user chose not to run it"],
      [boom, "guard fake failed: boom"],
    ] as const) {
      const r = await makeAgent({ responses: [reply({ text: "never" })], guards: () => [g] })
      expect(await r.agent.send("/fix", { expand: commandExpand(r, cmdOf("A: !`touch made.txt`\n")) })).toBe("error")
      expect(existsSync(join(r.dir, "made.txt"))).toBe(false)
      expect(errors(r)).toEqual([`/fix needs the command \`touch made.txt\`, which was not allowed (${why})`])
      await r.engine.quit()
    }
  })

  test("an exec guard's afterRun text stays inside the output cap; one that throws is a separate notice, never part of the text", async () => {
    const note: ToolGuard = { name: "fake", exec: true, afterRun: async () => "NOTE-FROM-GUARD" }
    const r = await makeAgent({ responses: [reply({ text: "Ok." })], guards: () => [note] })
    expect(await r.agent.send("/fix", { expand: commandExpand(r, cmdOf("Out: !`printf '%020000d' 0`")) })).toBe("done")
    const sent = r.agent.messages.find((m) => m.role === "user")!.content
    expect(sent).toContain("NOTE-FROM-GUARD")
    expect(sent.length).toBeLessThan(8000 + 200)
    await r.engine.quit()
    const boom: ToolGuard = {
      name: "fake",
      exec: true,
      afterRun: async () => {
        throw new Error("boom")
      },
    }
    const b = await makeAgent({ responses: [reply({ text: "Ok." })], guards: () => [boom] })
    expect(await b.agent.send("/fix", { expand: commandExpand(b, cmdOf("Out: !`touch made.txt && echo made`")) })).toBe("done")
    expect(existsSync(join(b.dir, "made.txt"))).toBe(true)
    expect(b.agent.messages.find((m) => m.role === "user")!.content).toBe("Out: made")
    expect(b.events.filter((e) => e.type === "notice" && e.level === "warn").map((e) => (e as { text: string }).text)).toEqual(["The ! command `touch made.txt && echo made`: [guard fake failed: boom]"])
    await b.engine.quit()
  })
})

/** Un turno que escribe a.txt y b.txt (y crea c.txt), para las pruebas de un archivo a la vez. */
async function threeFiles(): Promise<AgentRig> {
  const r = await makeAgent({
    responses: [
      reply({
        calls: [
          { name: "write_file", arguments: { path: "a.txt", content: "A2" } },
          { name: "write_file", arguments: { path: "b.txt", content: "B2" } },
          { name: "write_file", arguments: { path: "c.txt", content: "C2" } },
        ],
      }),
      reply({ text: "Ok." }),
    ],
    snapshots: true,
  })
  writeFileSync(join(r.dir, "a.txt"), "A1")
  writeFileSync(join(r.dir, "b.txt"), "B1")
  return r
}

describe("/undo never loses data: every file on its own", () => {
  test("nothing to undo without a checkpoint or without backups", async () => {
    const r = await makeAgent({ responses: [reply({ text: "Hi." })], snapshots: true })
    expect(await r.agent.undo(yes)).toBeNull()
    expect(await r.agent.redo(yes)).toBeNull()
    await r.engine.quit()
    const n = await makeAgent({ responses: [reply({ calls: [{ name: "write_file", arguments: { path: "x.txt", content: "x" } }] }), reply({ text: "Ok." })] })
    await n.agent.send("x")
    expect(await n.agent.undo(yes)).toBeNull()
    expect(readFileSync(join(n.dir, "x.txt"), "utf8")).toBe("x")
    await n.engine.quit()
  })

  test("a backup that is no longer in the store is reported as missing and its file is not touched; the others are restored", async () => {
    const r = await threeFiles()
    await r.agent.send("write")
    const cp = r.agent.checkpoints[0]!
    const a = cp.files.find((f) => f.path.endsWith("/a.txt"))!
    // la limpieza (u otra instancia) se llevó el respaldo de a.txt
    rmSync(join(r.snapshots!.store.root, "objects", a.before!.slice(0, 2), a.before!))
    const asked: string[] = []
    const rep = (await r.agent.undo(async (p) => {
      asked.push(p)
      return true
    }))!
    expect(asked).toEqual([])
    expect(rep.missing).toEqual([a.path])
    expect(readFileSync(join(r.dir, "a.txt"), "utf8")).toBe("A2")
    expect(readFileSync(join(r.dir, "b.txt"), "utf8")).toBe("B1")
    expect(existsSync(join(r.dir, "c.txt"))).toBe(false)
    expect(rep).toMatchObject({ edited: 1, created: 1, failed: [] })
    expect(summarize(rep, "undo", r.snapshots!.project)).toContain("No backup left (cleaned up or never saved), not touched:\n  a.txt")
    await r.engine.quit()
  })

  test("a file replaced by a symbolic link is asked about and, even if accepted, never written through", async () => {
    const r = await threeFiles()
    await r.agent.send("write")
    const outside = join(tempDir(), "victim.txt")
    writeFileSync(outside, "keep me")
    unlinkSync(join(r.dir, "a.txt"))
    symlinkSync(outside, join(r.dir, "a.txt"))
    const asked: string[] = []
    const rep = (await r.agent.undo(async (p, why) => {
      asked.push(`${p.endsWith("/a.txt")}:${why}`)
      return true
    }))!
    expect(asked).toHaveLength(1)
    expect(asked[0]).toStartWith("true:it changed after the turn (")
    expect(rep.failed).toHaveLength(1)
    expect(rep.failed[0]).toContain("a.txt")
    expect(readFileSync(outside, "utf8")).toBe("keep me")
    // los demás sí se restauraron
    expect(readFileSync(join(r.dir, "b.txt"), "utf8")).toBe("B1")
    expect(existsSync(join(r.dir, "c.txt"))).toBe(false)
    expect(rep.applied.map((f) => f.path.split("/").at(-1)).sort()).toEqual(["b.txt", "c.txt"])
    await r.engine.quit()
  })

  test("a folder where the file was and a file created after the turn: asked, kept, the rest restored", async () => {
    const r = await threeFiles()
    await r.agent.send("write")
    rmSync(join(r.dir, "a.txt"))
    mkdirSync(join(r.dir, "a.txt"))
    // c.txt lo creó el turno: si el usuario lo borra, /undo no tiene nada que hacer y no pregunta
    rmSync(join(r.dir, "c.txt"))
    const asked: string[] = []
    const rep = (await r.agent.undo(async (p, why) => {
      asked.push(`${p.split("/").at(-1)}:${why.split(" (")[0]}`)
      return false
    }))!
    expect(asked).toEqual(["a.txt:it changed after the turn"])
    expect(rep.skipped.map((p) => p.split("/").at(-1))).toEqual(["a.txt"])
    expect(statSync(join(r.dir, "a.txt")).isDirectory()).toBe(true)
    expect(readFileSync(join(r.dir, "b.txt"), "utf8")).toBe("B1")
    expect(rep).toMatchObject({ edited: 1, created: 1, failed: [], missing: [] })
    await r.engine.quit()
  })

  test("a file with other hard links: never restored without a confirmation that explains it; accepted, only this name changes", async () => {
    for (const accept of [false, true]) {
      const r = await threeFiles()
      await r.agent.send("write")
      const other = join(tempDir(), "other-name.txt")
      linkSync(join(r.dir, "b.txt"), other)
      const asked: string[] = []
      const rep = (await r.agent.undo(async (p, why) => {
        asked.push(`${p.split("/").at(-1)}:${why}`)
        return accept
      }))!
      expect(asked).toEqual([`b.txt:${HARD_LINK_WHY}`])
      expect(HARD_LINK_WHY).toContain("breaks the link")
      expect(readFileSync(other, "utf8")).toBe("B2")
      expect(readFileSync(join(r.dir, "b.txt"), "utf8")).toBe(accept ? "B1" : "B2")
      if (accept) expect(statSync(other).nlink).toBe(1)
      expect(rep.skipped.length).toBe(accept ? 0 : 1)
      expect(readFileSync(join(r.dir, "a.txt"), "utf8")).toBe("A1")
      await r.engine.quit()
    }
  })

  test("a confirm that throws counts as no", async () => {
    const r = await threeFiles()
    await r.agent.send("write")
    writeFileSync(join(r.dir, "a.txt"), "mine")
    const rep = (await r.agent.undo(async () => {
      throw new Error("dialog broke")
    }))!
    expect(rep.skipped.map((p) => p.split("/").at(-1))).toEqual(["a.txt"])
    expect(readFileSync(join(r.dir, "a.txt"), "utf8")).toBe("mine")
    expect(readFileSync(join(r.dir, "b.txt"), "utf8")).toBe("B1")
    await r.engine.quit()
  })

  test("Esc during a question keeps that file and asks nothing more; the files that need no question are restored", async () => {
    const r = await threeFiles()
    await r.agent.send("write")
    writeFileSync(join(r.dir, "a.txt"), "mine a")
    writeFileSync(join(r.dir, "b.txt"), "mine b")
    let asked = 0
    const rep = (await r.agent.undo(async (_p, _why, signal) => {
      asked++
      r.agent.interrupt()
      expect(signal.aborted).toBe(true)
      return true // tardía: ya no cuenta
    }))!
    expect(asked).toBe(1)
    expect(rep.skipped.length).toBe(2)
    expect(readFileSync(join(r.dir, "a.txt"), "utf8")).toBe("mine a")
    expect(readFileSync(join(r.dir, "b.txt"), "utf8")).toBe("mine b")
    expect(existsSync(join(r.dir, "c.txt"))).toBe(false)
    await r.engine.quit()
  })

  test("redo re-applies only what undo restored, with the same checks", async () => {
    const r = await threeFiles()
    await r.agent.send("write")
    writeFileSync(join(r.dir, "a.txt"), "mine")
    const rep = (await r.agent.undo(async () => false))!
    expect(rep.applied.length).toBe(2)
    // redo nunca toca a.txt (el usuario lo conservó), aunque confirm diga que sí
    const asked: string[] = []
    writeFileSync(join(r.dir, "b.txt"), "changed after undo")
    const rr = (await r.agent.redo(async (p, why) => {
      asked.push(`${p.split("/").at(-1)}:${why}`)
      return false
    }))!
    expect(asked).toEqual(["b.txt:it changed after /undo"])
    expect(readFileSync(join(r.dir, "a.txt"), "utf8")).toBe("mine")
    expect(readFileSync(join(r.dir, "b.txt"), "utf8")).toBe("changed after undo")
    expect(readFileSync(join(r.dir, "c.txt"), "utf8")).toBe("C2")
    expect(rr).toMatchObject({ created: 1, edited: 0, rewound: true })
    expect(r.agent.checkpoints.length).toBe(1)
    await r.engine.quit()
  })

  test("several /undo in a row go back several turns; the cache is the template after each one", async () => {
    const r = await makeAgent({
      responses: [
        reply({ calls: [{ name: "write_file", arguments: { path: "n.txt", content: "1" } }] }),
        reply({ text: "One." }),
        reply({ text: "Just talk." }),
        reply({ calls: [{ name: "write_file", arguments: { path: "n.txt", content: "2" } }] }),
        reply({ text: "Two." }),
      ],
      snapshots: true,
    })
    await r.agent.send("first")
    await r.agent.send("chat")
    await r.agent.send("second")
    expect(r.agent.checkpoints.length).toBe(2)
    const one = (await r.agent.undo(yes))!
    expect(one).toMatchObject({ rewound: true, turns: 1, edited: 1 })
    expect(readFileSync(join(r.dir, "n.txt"), "utf8")).toBe("1")
    expect(r.agent.messages.filter((m) => m.role === "user")).toHaveLength(2)
    expect(await r.dump()).toBe(r.templateForNext())
    // el turno sin cambios de archivos se va junto con el que sí los tuvo (lo que vino después del punto)
    const two = (await r.agent.undo(yes))!
    expect(two).toMatchObject({ rewound: true, turns: 2, created: 1 })
    expect(summarize(two, "undo")).toContain("removed 2 turns (that one and the ones after it) from the conversation")
    expect(existsSync(join(r.dir, "n.txt"))).toBe(false)
    expect(r.agent.messages.map((m) => m.role)).toEqual(["system"])
    expect(await r.dump()).toBe(r.templateForNext())
    expect(r.events.filter((e) => e.type === "user-returned").map((e) => (e as { text: string }).text)).toEqual(["second", "first"])
    expect(await r.agent.undo(yes)).toBeNull()
    await r.engine.quit()
  })
})

describe("the summary", () => {
  const base: UndoReport = { edited: 0, created: 0, deleted: 0, skipped: [], missing: [], failed: [], uncovered: [], partial: false, rewound: true, turns: 1, applied: [] }

  test("an uncovered path and a partially backed up turn are named", () => {
    const s = summarize({ ...base, edited: 2, created: 1, uncovered: ["npm install (git is not installed)", "/tmp/x.txt (outside the project, not backed up)"], partial: true }, "undo")
    expect(s).toBe(
      [
        "Undid 3 files (2 edited, 1 created) and removed the turn from the conversation; your message is back in the input.",
        "This turn was only partially backed up; /undo did not cover:",
        "  npm install (git is not installed)",
        "  /tmp/x.txt (outside the project, not backed up)",
      ].join("\n"),
    )
    expect(summarize({ ...base, uncovered: ["/tmp/x.txt (outside the project, not backed up)"] }, "undo")).toContain("Not covered by /undo:\n  /tmp/x.txt")
    expect(summarize({ ...base, partial: true }, "undo")).toContain("This turn was only partially backed up.")
    expect(summarize({ ...base, rewound: false, deleted: 1 }, "undo")).toContain("so it was not rewound: only the files were restored")
    // /redo no repite lo que no cubre /undo
    expect(summarize({ ...base, created: 1, uncovered: ["x (y)"], partial: true }, "redo")).toBe(
      "Redid 1 file (1 created) and put the turn back in the conversation (read again before the next message).",
    )
    const many = summarize({ ...base, failed: Array.from({ length: 25 }, (_, i) => `/p/f${i} (no)`) }, "undo", "/p")
    expect(many).toContain("Could not undo:\n  f0 (no)")
    expect(many).toContain("  … and 5 more")
  })

  test.skipIf(!hasGit)("a mixed turn (edits, bash, a path outside the project) says what it restored and what it did not cover", async () => {
    const outsideDir = tempDir()
    const outside = join(outsideDir, "notes.txt")
    const r = await makeAgent({
      responses: [
        reply({
          calls: [
            { name: "edit_file", arguments: { path: "README.md", old_string: "hello", new_string: "bye" } },
            { name: "write_file", arguments: { path: "src/new.ts", content: "export {}\n" } },
            { name: "bash", arguments: { command: "printf 'x' > built.txt && rm old.txt" } },
            { name: "write_file", arguments: { path: outside, content: "outside\n" } },
          ],
        }),
        reply({ text: "Done." }),
      ],
      snapshots: true,
    })
    writeFileSync(join(r.dir, "old.txt"), "old")
    expect(await r.agent.send("mixed turn")).toBe("done")
    const rep = (await r.agent.undo(yes))!
    const text = summarize(rep, "undo", r.snapshots!.project)
    if (process.env.CHIMP_UNDO_CAPTURE) writeFileSync(process.env.CHIMP_UNDO_CAPTURE, text + "\n")
    expect(rep).toMatchObject({ edited: 1, created: 2, deleted: 1, failed: [], missing: [], skipped: [], rewound: true })
    expect(rep.uncovered).toEqual([`${outside} (outside the project, not backed up)`])
    expect(text).toContain("Undid 4 files (1 edited, 2 created, 1 deleted)")
    expect(text).toContain(`Not covered by /undo:\n  ${outside} (outside the project, not backed up)`)
    expect(readFileSync(join(r.dir, "README.md"), "utf8")).toBe("# demo\nhello\n")
    expect(readFileSync(join(r.dir, "old.txt"), "utf8")).toBe("old")
    expect(existsSync(join(r.dir, "built.txt"))).toBe(false)
    expect(existsSync(join(r.dir, "src/new.ts"))).toBe(false)
    // lo de fuera del proyecto no se toca
    expect(readFileSync(outside, "utf8")).toBe("outside\n")
    await r.engine.quit()
  })
})

describe("store index and pruning", () => {
  const H = 3_600_000
  const DAY = 86_400_000
  /** Un almacén con un objeto por texto, envejecidos `ageMs`. */
  function storeWith(texts: string[], ageMs = 2 * H) {
    const root = join(tempDir(), "snap")
    const project = tempDir()
    const store = new SnapshotStore(root, 1 << 20, project)
    const shas = texts.map((t) => store.put(new TextEncoder().encode(t)))
    const old = new Date(Date.now() - ageMs)
    for (const s of shas) utimesSync(join(root, "objects", s.slice(0, 2), s), old, old)
    return { root, store, shas, project }
  }
  const at = (now: number, agoMs: number) => new Date(now - agoMs).toISOString()

  test("appendIndex records the objects of a checkpoint; readIndex drops bad entries", () => {
    const { root, shas, project } = storeWith(["a", "b"])
    const cp: Checkpoint = {
      id: "c1",
      at: new Date().toISOString(),
      question: "q",
      msgIndex: 1,
      files: [{ path: join(project, "a"), before: shas[0]!, after: shas[1]!, modeBefore: 0o644, modeAfter: 0o644 }],
      uncovered: [],
    }
    appendIndex(root, cp)
    appendIndex(root, cp) // mismo id: una sola entrada
    expect(readIndex(root)).toEqual([{ id: "c1", at: cp.at, shas: [shas[0]!, shas[1]!] }])
    writeFileSync(join(root, "index.json"), JSON.stringify([{ id: "../x", at: "2026-01-01T00:00:00.000Z", shas: [] }, { id: "ok", at: "nope", shas: [] }, { id: "ok2", at: cp.at, shas: ["bad", shas[0]] }]))
    expect(readIndex(root)).toEqual([{ id: "ok2", at: cp.at, shas: [shas[0]!] }])
    writeFileSync(join(root, "index.json"), "{broken")
    expect(readIndex(root)).toEqual([])
    // sin objetos (solo cosas no cubiertas) no se anota ni se crea nada
    const empty = join(tempDir(), "none")
    appendIndex(empty, { ...cp, files: [] })
    expect(existsSync(empty)).toBe(false)
  })

  test("keeps the last keepTurns or the last keepDays, plus live objects; old unused objects go, young ones stay (grace)", () => {
    const now = Date.now()
    const { root, store, shas } = storeWith(["old1", "old2", "recent", "turn", "live", "orphan"])
    const young = store.put(new TextEncoder().encode("young orphan"))
    const entries: StoreIndexEntry[] = [
      { id: "e1", at: at(now, 40 * DAY), shas: [shas[0]!] },
      { id: "e2", at: at(now, 30 * DAY), shas: [shas[1]!] },
      { id: "e3", at: at(now, 20 * DAY), shas: [shas[3]!] },
      { id: "e4", at: at(now, 1 * DAY), shas: [shas[2]!] },
    ]
    const removed = pruneStore(store, entries, { keepTurns: 2, keepDays: 14, maxStoreBytes: 1 << 30 }, now, { live: [shas[4]!] })
    // e1 y e2 fuera (ni de los 2 últimos ni de los 14 días); el huérfano viejo fuera; el joven se queda (gracia)
    expect(removed).toBe(3)
    for (const [i, kept] of [false, false, true, true, true, false].entries()) expect([i, store.has(shas[i]!)]).toEqual([i, kept])
    expect(store.has(young)).toBe(true)
    expect(readIndex(root).map((e) => e.id)).toEqual(["e3", "e4"])
  })

  test("the size limit drops the oldest kept checkpoints first (at least the newest stays); a shared object survives", () => {
    const now = Date.now()
    const big = (c: string) => c.repeat(1000)
    const { store, shas } = storeWith([big("a"), big("b"), big("c"), big("d")])
    const entries: StoreIndexEntry[] = [
      { id: "e1", at: at(now, 3 * H), shas: [shas[0]!, shas[3]!] },
      { id: "e2", at: at(now, 2 * H), shas: [shas[1]!] },
      { id: "e3", at: at(now, 1 * H), shas: [shas[2]!, shas[3]!] },
    ]
    pruneStore(store, entries, { keepTurns: 50, keepDays: 14, maxStoreBytes: 2500 }, now)
    expect(shas.map((s) => store.has(s))).toEqual([false, false, true, true])
    // con un tope imposible queda el más nuevo
    pruneStore(store, entries, { keepTurns: 50, keepDays: 14, maxStoreBytes: 1 }, now)
    expect(shas.map((s) => store.has(s))).toEqual([false, false, true, true])
  })

  test("the same checkpoint from index.json and from a session is counted once (newest date)", () => {
    const now = Date.now()
    const { store, shas } = storeWith(["x", "y"])
    const entries: StoreIndexEntry[] = [
      { id: "same", at: at(now, 30 * DAY), shas: [shas[0]!] },
      { id: "other", at: at(now, 20 * DAY), shas: [shas[1]!] },
      { id: "same", at: at(now, 1 * DAY), shas: [shas[0]!] },
    ]
    pruneStore(store, entries, { keepTurns: 1, keepDays: 14, maxStoreBytes: 1 << 30 }, now)
    expect(shas.map((s) => store.has(s))).toEqual([true, false])
  })
})

describe("undo through the controller", () => {
  test("/undo, /undo list and /redo in the app; the session keeps what is left; old backups of other sessions are pruned at start but never live ones", async () => {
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
    const infos = (s: UiStore) => s.getState().items.filter((i) => i.kind === "notice").map((i) => (i as { text: string }).text)
    const a = make([reply({ calls: [{ name: "write_file", arguments: { path: "out.txt", content: "o" } }] }), reply({ text: "Done." })])
    await a.c.start()
    a.c.submit("write it")
    const until = Date.now() + 20000
    while (Date.now() < until) {
      if (a.store.getState().permission) a.c.answerPermission("once")
      if (!a.c.busy && (a.c.agent?.checkpoints.length ?? 0) > 0) break
      await Bun.sleep(10)
    }
    await a.c.command("undo", "list")
    expect(infos(a.store).at(-1)).toMatch(/^Checkpoints \(newest last; \/undo undoes the last one\):\n {3}1\. \d{4}-\d\d-\d\d \d\d:\d\d {2}1 file {2}write it$/)
    // out.txt cambió después del turno: el diálogo de permisos pregunta y "n" lo conserva
    writeFileSync(join(dir, "out.txt"), "mine")
    const undo = a.c.command("undo", "")
    while (!a.store.getState().permission) await Bun.sleep(5)
    expect(a.store.getState().permission!.note).toBe("/undo: out.txt: it changed after the turn. Overwrite it with the backup? (n keeps your version)")
    a.c.answerPermission("deny")
    await undo
    expect(infos(a.store).at(-1)).toBe(
      "Removed the turn from the conversation; your message is back in the input. No files were restored.\nKept your later changes (not overwritten):\n  out.txt",
    )
    expect(a.store.getState().inputRestore?.text).toBe("write it")
    expect(readFileSync(join(dir, "out.txt"), "utf8")).toBe("mine")
    const id = new SessionStore(sessions).list(dir)[0]!.id
    // la sesión ya no guarda el turno deshecho ni su punto
    const saved = new SessionStore(sessions).load(id)
    expect(saved.messages.filter((m) => m.role === "user")).toHaveLength(0)
    expect(saved.checkpoints).toEqual([])
    await a.c.command("undo", "list")
    expect(infos(a.store).at(-1)).toBe("No checkpoints in this session.\n/redo can redo 1 undone turn.")
    await a.c.command("redo", "")
    expect(infos(a.store).at(-1)).toBe("Put the turn back in the conversation (read again before the next message). No files were redone.")
    expect(a.c.agent!.checkpoints).toHaveLength(1)
    await a.c.command("undo", "everything")
    expect(infos(a.store).at(-1)).toContain('Unknown argument "everything"')
    await a.c.exit()

    // otra sesión del mismo proyecto con un punto viejo (fuera de la política) y uno vivo: al arrancar se poda solo el viejo
    const project = realpathSync(dir)
    const sn = new SnapshotStore(SnapshotStore.rootFor(data, project), 10 << 20, project)
    expect(existsSync(sn.root)).toBe(true)
    const oldSha = sn.put(new TextEncoder().encode("old backup"))
    // out.txt lo creó el turno: su único objeto es el "después"
    const liveSha = new SessionStore(sessions).load(id).checkpoints![0]!.files[0]!.after!
    const old = new Date(Date.now() - 400 * 86_400_000)
    for (const s of [oldSha, liveSha]) utimesSync(join(sn.root, "objects", s.slice(0, 2), s), old, old)
    writeFileSync(
      join(sn.root, "index.json"),
      JSON.stringify([
        { id: "ancient1", at: old.toISOString(), shas: [oldSha] },
        ...Array.from({ length: 60 }, (_, i) => ({ id: `n${i}`, at: new Date(Date.now() - (60 - i) * 1000).toISOString(), shas: [] })),
      ]),
    )
    const b = make([])
    await b.c.start()
    await b.c.pruning
    expect(sn.has(oldSha)).toBe(false)
    // el objeto lo usa un punto de la sesión guardada (aunque sea viejo en disco y no esté en index.json)
    expect(sn.has(liveSha)).toBe(true)
    await b.c.exit()
  }, 30000)
})

describe("the session is saved during long turns (SP7 Task 3)", () => {
  test("onStep runs after each tool step with its results already in the conversation; openCheckpoint has the files changed so far", async () => {
    const seen: { last: string; files: string[]; question?: string; atUser: boolean; id?: string }[] = []
    let rig: AgentRig | undefined
    const r = await makeAgent({
      responses: [
        reply({ calls: [{ name: "write_file", arguments: { path: "a.txt", content: "a" } }] }),
        reply({ calls: [{ name: "write_file", arguments: { path: "b.txt", content: "b" } }] }),
        reply({ text: "Done." }),
        reply({ text: "Plain." }),
      ],
      snapshots: true,
      agentOptions: () => ({
        onStep: () => {
          const a = rig!.agent
          const cp = a.openCheckpoint()
          seen.push({
            last: a.messages.at(-1)!.role,
            files: cp?.files.map((f) => basename(f.path)) ?? [],
            question: cp?.question,
            atUser: cp !== null && a.messages[cp.msgIndex]?.role === "user",
            id: cp?.id,
          })
          // un onStep que lanza no rompe el turno
          if (seen.length === 1) throw new Error("boom")
        },
      }),
    })
    rig = r
    expect(await r.agent.send("write them")).toBe("done")
    const id = r.agent.checkpoints.at(-1)!.id
    expect(seen).toEqual([
      { last: "tool", files: ["a.txt"], question: "write them", atUser: true, id },
      { last: "tool", files: ["a.txt", "b.txt"], question: "write them", atUser: true, id },
    ])
    expect(r.agent.checkpoints.at(-1)!.files.map((f) => basename(f.path))).toEqual(["a.txt", "b.txt"])
    // sin turno abierto no hay punto abierto; un turno sin herramientas no tiene pasos
    expect(r.agent.openCheckpoint()).toBeNull()
    expect(await r.agent.send("hi")).toBe("done")
    expect(seen).toHaveLength(2)
    await r.engine.quit()
  })

  const makeCtl = (o: { dir: string; sessions: SessionStore; data: string; responses: string[]; now?: () => number }) => {
    const store = new UiStore(initialState({ cwd: o.dir, model: "m", theme: "tokyo-night", think: true, expectedLoadMs: 0 }))
    const c = new Controller({
      config: defaultConfig({ HOME: o.dir }),
      cwd: o.dir,
      engineCommand: fakeCommand({ responses: o.responses, ctx: 32768 }),
      store,
      sessions: o.sessions,
      statePath: join(tempDir(), "state.json"),
      dataDir: o.data,
      protectedDirs: [join(o.dir, ".config", "chimp")],
      ...(o.now ? { now: o.now } : {}),
      onExit: () => {},
    })
    return { c, store }
  }
  const notices = (s: UiStore) => s.getState().items.filter((i) => i.kind === "notice").map((i) => (i as { text: string }).text)

  test("a killed process keeps the finished steps and their /undo checkpoint; at most one save every 10 s; /resume of that file works", async () => {
    const dir = tempDir()
    writeFileSync(join(dir, "README.md"), "# demo\n")
    const sessionsDir = join(tempDir(), "sessions")
    const sessions = new SessionStore(sessionsDir)
    const data = tempDir("chimp-data-")
    let now = 0
    const write = (n: string) => reply({ calls: [{ name: "write_file", arguments: { path: `${n}.txt`, content: n } }] })
    const a = makeCtl({ dir, sessions, data, now: () => now, responses: [write("a"), write("b"), write("c"), write("d"), reply({ text: "Done." })] })
    await a.c.start()
    a.c.submit("write them")
    const results = (m: { messages: { role: string; content: string }[] }) => m.messages.filter((x) => x.role === "tool").length
    const file = () => {
      const list = sessions.list(dir)
      return list.length ? join(sessionsDir, `${list[0]!.id}.json`) : null
    }
    let dialogs = 0
    let crashed = ""
    const until = Date.now() + 20000
    while (Date.now() < until) {
      if (a.store.getState().permission) {
        dialogs++
        if (dialogs === 2) {
          // el paso 1 terminó a los 0 s del turno: no se guardó (menos de 10 s)
          expect(file()).toBeNull()
          now = 11_000
        } else if (dialogs === 3) {
          // el paso 2 terminó a los 11 s: el archivo ya tiene los resultados de los pasos 1 y 2 y el punto abierto
          const s = sessions.load(sessions.list(dir)[0]!.id)
          expect(results(s)).toBe(2)
          expect(s.messages.at(-1)!.role).toBe("tool")
          expect(s.checkpoints).toHaveLength(1)
          const cp = s.checkpoints![0]!
          expect(cp.files.map((f) => basename(f.path))).toEqual(["a.txt", "b.txt"])
          expect(cp.question).toBe("write them")
          expect(s.messages[cp.msgIndex]!.role).toBe("user")
          // nunca se presenta como completo: el turno seguía
          expect(cp.partial).toBe(true)
          expect(cp.uncovered).toEqual([expect.stringMatching(/^the turn was still running when this was saved \(\d{4}-\d\d-\d\dT[\d:.]+Z\); changes after that are not covered$/)])
          crashed = readFileSync(file()!, "utf8")
          now = 15_000
        } else if (dialogs === 4) {
          // el paso 3 terminó a los 15 s, solo 4 s después del último guardado: el archivo sigue igual
          expect(readFileSync(file()!, "utf8")).toBe(crashed)
          now = 21_500
        }
        a.c.answerPermission("once")
      }
      if (dialogs >= 4 && !a.c.busy) break
      await Bun.sleep(10)
    }
    expect(dialogs).toBe(4)
    const id = sessions.list(dir)[0]!.id
    // al terminar el turno se guarda como siempre: los cuatro archivos en el mismo punto (el mismo id)
    const end = sessions.load(id)
    expect(results(end)).toBe(4)
    expect(end.checkpoints!.map((c) => c.id)).toEqual([JSON.parse(crashed).checkpoints[0].id])
    expect(end.checkpoints![0]!.files.map((f) => basename(f.path))).toEqual(["a.txt", "b.txt", "c.txt", "d.txt"])
    // el guardado del final reemplaza al de a media vuelta: completo, sin la nota
    expect(end.checkpoints![0]!.partial).toBeUndefined()
    expect(end.checkpoints![0]!.uncovered).toEqual([])
    await a.c.exit()

    // el proceso murió en el tercer diálogo: en disco quedó el guardado de a media vuelta
    writeFileSync(file()!, crashed)
    const b = makeCtl({ dir, sessions, data, responses: [reply({ text: "Hi again." })] })
    await b.c.start()
    await b.c.command("resume", id)
    expect(notices(b.store)).toContain(`Resumed session ${id}.`)
    expect(results({ messages: b.c.agent!.messages })).toBe(2)
    expect(b.c.agent!.checkpoints).toHaveLength(1)
    // la conversación sigue después de los resultados de herramientas
    b.c.submit("go on")
    const until2 = Date.now() + 20000
    while (Date.now() < until2 && (b.c.busy || b.c.agent!.messages.at(-1)?.role !== "assistant")) await Bun.sleep(10)
    expect(b.c.agent!.messages.at(-1)!.content).toBe("Hi again.")
    // /undo deshace los pasos guardados (a y b); c y d se hicieron después del último guardado y se quedan
    await b.c.command("undo", "")
    expect(existsSync(join(dir, "a.txt"))).toBe(false)
    expect(existsSync(join(dir, "b.txt"))).toBe(false)
    expect(readFileSync(join(dir, "c.txt"), "utf8")).toBe("c")
    expect(readFileSync(join(dir, "d.txt"), "utf8")).toBe("d")
    // y lo dice: el punto se guardó con el turno a medias
    expect(notices(b.store).at(-1)).toMatch(
      /^Undid 2 files \(2 created\) and removed .*\nThis turn was only partially backed up; \/undo did not cover:\n {2}the turn was still running when this was saved \(\d{4}-[^)]+\); changes after that are not covered$/,
    )
    expect(b.c.agent!.messages.map((m) => m.role)).toEqual(["system"])
    expect(b.store.getState().inputRestore?.text).toBe("write them")
    await b.c.exit()
  }, 40000)

  test("a save that fails during the turn is one warning, and the turn goes on", async () => {
    class BrokenSessions extends SessionStore {
      override save(): void {
        throw new Error("disk full")
      }
    }
    const dir = tempDir()
    writeFileSync(join(dir, "README.md"), "# demo\n")
    let t = 0
    const read = reply({ calls: [{ name: "read_file", arguments: { path: "README.md" } }] })
    const a = makeCtl({ dir, sessions: new BrokenSessions(join(tempDir(), "sessions")), data: tempDir("chimp-data-"), now: () => (t += 20_000), responses: [read, read, read, reply({ text: "Read." })] })
    await a.c.start()
    a.c.submit("read it")
    const until = Date.now() + 20000
    while (Date.now() < until) {
      if (a.store.getState().permission) a.c.answerPermission("once")
      if (!a.c.busy && a.c.agent!.messages.at(-1)?.role === "assistant") break
      await Bun.sleep(10)
    }
    expect(a.c.agent!.messages.at(-1)!.content).toBe("Read.")
    const warned = notices(a.store).filter((n) => n.startsWith("Could not save the session"))
    // uno de los tres pasos (cada uno pasó el límite de 10 s) y el del final del turno, como siempre
    expect(warned).toEqual(["Could not save the session during the turn: disk full", "Could not save the session: disk full"])
    await a.c.exit()
  }, 30000)

  test("a checkpoint that cannot be read during the turn is the same one warning; the session is still saved", async () => {
    const peek = spyOn(CheckpointRecorder.prototype, "peek").mockImplementation(() => {
      throw new Error("cannot read")
    })
    try {
      const dir = tempDir()
      writeFileSync(join(dir, "README.md"), "# demo\n")
      const sessions = new SessionStore(join(tempDir(), "sessions"))
      let t = 0
      const write = (n: string) => reply({ calls: [{ name: "write_file", arguments: { path: `${n}.txt`, content: n } }] })
      const a = makeCtl({ dir, sessions, data: tempDir("chimp-data-"), now: () => (t += 20_000), responses: [write("a"), write("b"), write("c"), reply({ text: "Done." })] })
      await a.c.start()
      a.c.submit("write them")
      let dialogs = 0
      let midTurn: Checkpoint[] | undefined
      const until = Date.now() + 20000
      while (Date.now() < until) {
        if (a.store.getState().permission) {
          // el paso 1 ya se guardó: con sus resultados, sin el punto abierto
          if (++dialogs === 2) midTurn = sessions.load(sessions.list(dir)[0]!.id).checkpoints
          a.c.answerPermission("once")
        }
        if (dialogs >= 3 && !a.c.busy) break
        await Bun.sleep(10)
      }
      expect(midTurn).toEqual([])
      const warned = notices(a.store).filter((n) => n.startsWith("Could not save"))
      expect(warned).toEqual(["Could not save the /undo checkpoint of the turn in progress: cannot read (the session was saved without it)"])
      // el cierre del turno no usa peek: el punto queda entero
      expect(a.c.agent!.checkpoints.at(-1)!.files.map((f) => basename(f.path))).toEqual(["a.txt", "b.txt", "c.txt"])
      await a.c.exit()
    } finally {
      peek.mockRestore()
    }
  }, 30000)

  test("openCheckpoint after a compaction during the turn: without a message index (/undo restores only the files)", async () => {
    const seen: (Checkpoint | null)[] = []
    let rig: AgentRig | undefined
    const write = (n: string) => reply({ calls: [{ name: "write_file", arguments: { path: `${n}.txt`, content: n } }] })
    const r = await makeAgent({
      responses: [write("a"), write("b"), reply({ text: "Done." })],
      snapshots: true,
      agentOptions: () => ({
        onStep: () => {
          const a = rig!.agent
          // lo que ve el agente cuando una compactación reescribe la conversación a media vuelta (Agent.observe)
          if (seen.length === 0) (a as unknown as { emit(e: AgentEvent): void }).emit({ type: "compacted", before: 100, after: 10, summary: "s" })
          seen.push(a.openCheckpoint())
        },
      }),
    })
    rig = r
    expect(await r.agent.send("write them")).toBe("done")
    expect(seen.map((c) => c?.msgIndex)).toEqual([-1, -1])
    expect(seen.map((c) => c!.files.map((f) => basename(f.path)))).toEqual([["a.txt"], ["a.txt", "b.txt"]])
    expect(seen.every((c) => c!.partial === true)).toBe(true)
    // como se guardaría: el índice sigue en -1
    expect(checkpointsFor([seen[1]!], r.agent.messages)[0]!.msgIndex).toBe(-1)
    expect(r.agent.checkpoints.at(-1)!.msgIndex).toBe(-1)
    const rep = (await r.agent.undo(yes))!
    expect(rep.rewound).toBe(false)
    expect(existsSync(join(r.dir, "a.txt"))).toBe(false)
    expect(existsSync(join(r.dir, "b.txt"))).toBe(false)
    await r.engine.quit()
  })

  test.skipIf(!hasGit)("openCheckpoint during a /skill turn: its ! commands are in it, without a message index until the message is in", async () => {
    const win = tempDir()
    makeSkill(win, "fix", { body: "Run: !`printf 'changed\\n' > README.md && printf n > made.txt`\n" })
    const [skill] = discoverSkills([{ dir: win, scope: "personal", source: win }], { disabled: [] }).skills
    const seen: { where: string; cp: Checkpoint | null; role?: string }[] = []
    let rig: AgentRig | undefined
    const r = await makeAgent({
      responses: [reply({ calls: [{ name: "write_file", arguments: { path: "c.txt", content: "c" } }] }), reply({ text: "Ok." })],
      snapshots: true,
      agentOptions: () => ({
        onStep: () => {
          const cp = rig!.agent.openCheckpoint()
          seen.push({ where: "step", cp, role: cp ? rig!.agent.messages[cp.msgIndex]?.role : undefined })
        },
      }),
    })
    rig = r
    const prepare = skillPrepare({ policy: r.policy, localMaxTokens: 1e9, allow: {}, localActive: () => false, requestCloud: () => {}, active: new Set() })
    const expand = async (ctx: ToolContext) => {
      const p = await prepare(skill!, skillBody(skill!, "", { projectDir: r.dir, sessionId: "test-session" }), ctx)
      // sus `!` ya corrieron y su mensaje todavía no está en la conversación
      seen.push({ where: "expand", cp: r.agent.openCheckpoint() })
      return p.ok ? { ok: true as const, text: p.body } : p
    }
    expect(await r.agent.send("/fix", { expand })).toBe("done")
    const names = (cp: Checkpoint | null) => cp?.files.map((f) => basename(f.path)).sort()
    expect(seen.map((s) => [s.where, s.cp?.msgIndex === -1, names(s.cp), s.cp?.question, s.cp?.partial])).toEqual([
      ["expand", true, ["README.md", "made.txt"], "/fix", true],
      ["step", false, ["README.md", "c.txt", "made.txt"], "/fix", true],
    ])
    expect(seen[1]!.role).toBe("user")
    expect(seen[1]!.cp!.id).toBe(r.agent.checkpoints.at(-1)!.id)
    await r.engine.quit()
  })
})
