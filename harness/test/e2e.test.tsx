// La aplicación completa (controlador + TUI) con el motor falso.
import { afterEach, describe, expect, test } from "bun:test"
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { ConfigError } from "../src/config"
import { EngineError } from "../src/engine/client"
import { reply } from "./agent-helpers"
import { tempDir } from "./helpers"
import { startUi, type UiRig } from "./ui-helpers"

let rigs: UiRig[] = []
afterEach(async () => {
  for (const r of rigs) await r.close()
  rigs = []
})
async function ui(o: Parameters<typeof startUi>[0]) {
  const r = await startUi(o)
  rigs.push(r)
  return r
}

/** La línea de la entrada ("│ › …"). */
function inputLine(f: string): string {
  return f.split("\n").find((l) => l.includes("› ")) ?? ""
}

describe("full app with the fake engine", () => {
  test("a turn with thinking, a tool card and a Markdown answer", async () => {
    const r = await ui({
      responses: [
        reply({ think: "Let me read it.", calls: [{ name: "read_file", arguments: { path: "README.md" } }] }),
        reply({ think: "Easy.", text: "The README says **hello**.\n\n```ts\nconst x = 1\n```" }),
      ],
    })
    await r.until((f) => f.includes("◆ chimp"), "header")
    await r.type("what is in README?")
    await r.key((m) => m.pressEnter())
    const f = await r.until((f) => f.includes("const x = 1") && f.includes("ready"), "answer")
    expect(f).toContain("what is in README?")
    expect(f).toContain("read_file")
    expect(f).toContain("README.md")
    expect(f).toContain("✓")
    expect(f).toContain("▸ thought")
    expect(f).toContain("The README says hello.")
    // la sesión se guardó al terminar el turno
    expect(readdirSync(r.sessionsDir).filter((n) => n.endsWith(".json")).length).toBe(1)
  })

  test("write_file shows the permission dialog with a diff; y allows it", async () => {
    const r = await ui({
      responses: [reply({ calls: [{ name: "write_file", arguments: { path: "notes.txt", content: "first line\n" } }] }), "Written."],
    })
    await r.type("write notes")
    await r.key((m) => m.pressEnter())
    const f = await r.until((f) => f.includes("Allow write_file?") && f.includes("+ first line"), "permission dialog with its diff")
    expect(f).toContain("+ first line")
    expect(f).toContain("[y] Allow once")
    expect(f).toContain("[a] Always allow write_file this session")
    await r.key((m) => m.pressKey("y"))
    await r.until((f) => f.includes("Written."), "final answer")
    expect(readFileSync(join(r.dir, "notes.txt"), "utf8")).toBe("first line\n")
  })

  test("Esc in the permission dialog denies", async () => {
    const r = await ui({ responses: [reply({ calls: [{ name: "bash", arguments: { command: "touch made.txt" } }] }), "Ok."] })
    await r.type("make a file")
    await r.key((m) => m.pressEnter())
    // la vista previa se dibuja un cuadro después del diálogo
    await r.until((f) => f.includes("Allow bash?") && f.includes("$ touch made.txt"), "bash dialog with the command")
    await r.key((m) => m.pressEscape())
    await r.until((f) => f.includes("denied"), "denied card")
    expect(existsSync(join(r.dir, "made.txt"))).toBe(false)
  })

  test("Esc (interrupt) while the dialog is open closes it: the aborted request is denied and the input comes back", async () => {
    const r = await ui({ responses: [reply({ calls: [{ name: "bash", arguments: { command: "touch made.txt" } }] }), "Ok."] })
    await r.type("make a file")
    await r.key((m) => m.pressEnter())
    await r.until((f) => f.includes("Allow bash?"), "bash dialog")
    r.controller.interrupt()
    await r.until((f) => !f.includes("Allow bash?") && f.includes("Ask chimp anything"), "dialog closed, input back")
    expect(r.store.getState().permission).toBeNull()
    expect(existsSync(join(r.dir, "made.txt"))).toBe(false)
  })

  test("/ palette completes and runs commands", async () => {
    const r = await ui({ responses: [] })
    await r.type("/th")
    const f = await r.until((f) => f.includes("/theme [name]"), "palette")
    expect(f).toContain("/think")
    await r.key((m) => m.pressArrow("down"))
    await r.key((m) => m.pressEnter())
    await r.until(() => r.store.getState().theme === "dracula", "theme switch")
    await r.type("/no_think")
    await r.key((m) => m.pressEnter())
    await r.until((f) => f.includes("○ no_think"), "no_think badge")
    expect(r.controller.agent!.think).toBe(false)
    await r.type("/help")
    await r.key((m) => m.pressEnter())
    await r.until((f) => f.includes("Ctrl+C twice"), "help")
  })

  test("an unknown /command is reported and never reaches the model; with a leading space it is a message", async () => {
    const log = join(tempDir(), "engine.log")
    writeFileSync(log, "")
    const r = await ui({ responses: ["Sure."], log })
    r.controller.submit("/etc/passwd explain this")
    await r.until((f) => f.includes("Unknown command /etc/passwd"), "unknown command notice")
    expect(r.controller.agent!.messages.map((m) => m.role)).toEqual(["system"])
    expect(readFileSync(log, "utf8")).not.toContain("GEN ")
    r.controller.submit(" /etc/passwd explain this")
    await r.until((f) => f.includes("Sure.") && f.includes("ready"), "answer to the message")
    expect(r.controller.agent!.messages[1]).toMatchObject({ role: "user", content: "/etc/passwd explain this" })
  })

  test("a theme that cannot be saved is still applied, with a notice (ConfigError never crashes)", async () => {
    const r = await ui({
      responses: [],
      saveConfigPatch: () => {
        throw new ConfigError("/x/config.json: invalid JSON")
      },
    })
    r.controller.submit("/theme gruvbox-dark")
    await r.until((f) => f.includes("could not be saved"), "save notice")
    expect(r.store.getState().theme).toBe("gruvbox-dark")
  })

  test("@ completes paths and the file is attached to the message", async () => {
    const r = await ui({ responses: ["Got it."] })
    await r.type("explain @READ")
    await r.until((f) => f.includes("@README.md"), "mention list")
    await r.key((m) => m.pressTab())
    await r.until((f) => f.includes("explain @README.md"), "completed mention")
    await r.key((m) => m.pressEnter())
    await r.until((f) => f.includes("Got it.") && f.includes("ready"), "answer")
    const user = r.controller.agent!.messages[1]!
    expect(user.content).toContain('File: "README.md"')
    expect(user.content).toContain("# demo\nhello")
  })

  test("Esc interrupts a long answer", async () => {
    const r = await ui({ responses: [reply({ think: "x ".repeat(300), text: "never shown" })], tokDelayMs: 4 })
    await r.type("go")
    await r.key((m) => m.pressEnter())
    await r.until((f) => f.includes("thinking…"), "thinking")
    await r.key((m) => m.pressEscape())
    await r.until((f) => f.includes("interrupted"), "interrupted")
    expect(r.frame()).not.toContain("never shown")
  })

  test("a question interrupted before the model answers goes back to the input (user-returned)", async () => {
    const r = await ui({ responses: ["never"] })
    const engine = r.controller.engine!
    const orig = engine.mfeed.bind(engine)
    // Esc justo mientras se lee la pregunta (el motor contesta ERR INT sin tocar la caché, como el real)
    engine.mfeed = (text: string) => {
      if (text.includes("hello there")) {
        r.controller.interrupt()
        return Promise.reject(new EngineError("INT", []))
      }
      return orig(text)
    }
    await r.type("hello there")
    await r.key((m) => m.pressEnter())
    const f = await r.until((f) => inputLine(f).includes("hello there") && f.includes("ready"), "text back in the input")
    expect(r.store.getState().items.some((it) => it.kind === "user")).toBe(false)
    expect(r.controller.agent!.messages.map((m) => m.role)).toEqual(["system"])
    expect(f).not.toContain("never")
  })

  test("messages typed while the model works are queued and sent after the turn", async () => {
    const r = await ui({ responses: [reply({ think: "y ".repeat(60), text: "first answer" }), "second answer"], tokDelayMs: 3 })
    await r.type("one")
    await r.key((m) => m.pressEnter())
    await r.until((f) => f.includes("thinking…"), "busy")
    await r.type("two")
    await r.key((m) => m.pressEnter())
    await r.until(() => r.store.getState().queued.length === 1, "queued")
    // /clear necesita al agente quieto: avisa y no truena
    r.controller.submit("/clear")
    await r.until((f) => f.includes("/clear needs the model to be idle"), "busy notice")
    await r.until((f) => f.includes("second answer") && f.includes("ready"), "both answers")
    expect(r.controller.agent!.messages.filter((m) => m.role === "user").map((m) => m.content)).toEqual(["one", "two"])
  })

  test("sessions are saved after each turn and /resume brings them back", async () => {
    const r = await ui({ responses: [reply({ think: "hi", text: "Hello from the past." })] })
    await r.type("remember this")
    await r.key((m) => m.pressEnter())
    await r.until((f) => f.includes("Hello from the past.") && f.includes("ready"), "answer")
    await r.type("/clear")
    await r.key((m) => m.pressEnter())
    await r.until((f) => !f.includes("Hello from the past."), "cleared")
    await r.type("/sessions")
    await r.key((m) => m.pressEnter())
    await r.until((f) => f.includes("remember this") && f.includes("1 turns"), "session list")
    await r.type("/resume")
    await r.key((m) => m.pressEnter())
    const f = await r.until((f) => f.includes("Resumed session"), "resumed")
    expect(f).toContain("Hello from the past.")
    expect(r.controller.agent!.messages.map((m) => m.role)).toEqual(["system", "user", "assistant"])
  })

  test("--resume opens the latest session of the folder at startup", async () => {
    const dir = tempDir()
    writeFileSync(join(dir, "README.md"), "# demo\n")
    const sessionsDir = join(tempDir(), "sessions")
    const a = await ui({ dir, sessionsDir, responses: [reply({ text: "Answer kept on disk." })] })
    await a.type("keep this")
    await a.key((m) => m.pressEnter())
    await a.until((f) => f.includes("Answer kept on disk.") && f.includes("ready"), "first run")
    await a.close()
    rigs = rigs.filter((x) => x !== a)
    const b = await ui({ dir, sessionsDir, resume: "latest", responses: [] })
    const f = await b.until((f) => f.includes("Resumed session"), "resumed at startup")
    expect(f).toContain("Answer kept on disk.")
    expect(b.controller.agent!.messages.map((m) => m.role)).toEqual(["system", "user", "assistant"])
  })

  test("the engine is restarted when it crashes and the conversation is read again", async () => {
    // el motor falso sale con código 3 en el primer GEN (cada proceso nuevo también)
    const r = await ui({ responses: ["never"], crashOnGen: 1 })
    const first = r.controller.engine!
    await r.type("crash please")
    await r.key((m) => m.pressEnter())
    await r.until((f) => f.includes("Engine restarted"), "restart")
    expect(first.alive).toBe(false)
    expect(r.controller.engine!.alive).toBe(true)
    expect(r.controller.agent!.engine).toBe(r.controller.engine!)
  })

  test("Ctrl+C twice exits once; exit is idempotent and saves the session", async () => {
    const r = await ui({ responses: ["Saved on exit."] })
    await r.type("hi")
    await r.key((m) => m.pressEnter())
    await r.until((f) => f.includes("Saved on exit.") && f.includes("ready"), "answer")
    await r.key((m) => m.pressCtrlC())
    await r.until((f) => f.includes("press Ctrl+C again to quit"), "armed")
    await r.key((m) => m.pressCtrlC())
    await r.until(() => r.exited(), "exit")
    await r.controller.exit()
    await r.controller.exit()
    expect(r.exitCalls()).toBe(1)
    expect(r.controller.engine!.alive).toBe(false)
    expect(readdirSync(r.sessionsDir).filter((n) => n.endsWith(".json")).length).toBe(1)
  })
})
