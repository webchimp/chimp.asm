// La aplicación completa (controlador + TUI) con el motor falso.
import { afterEach, describe, expect, test } from "bun:test"
import { EventEmitter } from "node:events"
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { CANCELLED_NOTE } from "../src/agent/agent"
import { hasEnvNote, stripEnvNote } from "../src/agent/prompt"
import { EXIT_SIGNALS, installProcessHandlers, readPersisted, readyTimeoutFor } from "../src/app/controller"
import { ConfigError } from "../src/config"
import { EngineError } from "../src/engine/client"
import { reply } from "./agent-helpers"
import { tempDir } from "./helpers"
import { STATE_FILE, startUi, type UiRig } from "./ui-helpers"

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

/** Los textos de los avisos de la transcripción. */
function notices(r: UiRig): string[] {
  return r.store
    .getState()
    .items.flatMap((it) => (it.kind === "notice" ? [it.text] : []))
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
    // la primera pregunta lleva la nota de entorno del controlador (directorio de trabajo incluido)
    const q = r.controller.agent!.messages[1]!
    expect(q.role).toBe("user")
    expect(hasEnvNote(q.content)).toBe(true)
    expect(q.content).toContain(`Working directory: ${JSON.stringify(r.dir)}`)
    expect(stripEnvNote(q.content)).toBe("/etc/passwd explain this")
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
    expect(r.controller.agent!.messages.filter((m) => m.role === "user").map((m) => stripEnvNote(m.content))).toEqual(["one", "two"])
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

  test("an engine crash with the permission dialog open cancels it: skipped (not a user denial), nothing runs, one error notice", async () => {
    // repro de la revisión final: antes la llamada quedaba "denied by the user" y las siguientes "denied" también
    const r = await ui({
      responses: [
        reply({
          text: "Writing.",
          calls: [
            { name: "write_file", arguments: { path: "a.txt", content: "x\n" } },
            { name: "bash", arguments: { command: "echo hi > b.txt" } },
          ],
        }),
        reply({ text: "after restart" }),
      ],
    })
    r.controller.submit("write a file")
    await r.until(() => r.store.getState().permission !== null, "dialog")
    ;(r.controller.engine as unknown as { proc: { kill(s: string): void } }).proc.kill("SIGKILL")
    await r.until(() => notices(r).some((t) => t.startsWith("Engine restarted")), "restart")
    expect(r.store.getState().permission).toBeNull()
    expect(r.controller.agent!.messages.filter((m) => m.role === "tool").map((m) => [m.status, m.content])).toEqual([
      ["skipped", CANCELLED_NOTE],
      ["skipped", CANCELLED_NOTE],
    ])
    const cards = r.store.getState().items.flatMap((it) => (it.kind === "tool" ? [[it.name, it.status]] : []))
    expect(cards).toEqual([
      ["write_file", "skipped"],
      ["bash", "skipped"],
    ])
    expect(existsSync(join(r.dir, "a.txt"))).toBe(false)
    expect(existsSync(join(r.dir, "b.txt"))).toBe(false)
    // nada dice que el usuario negó: ni la conversación, ni la sesión guardada, ni la pantalla
    const userDenial = /user denied|denied by the user|"status":\s*"denied"/
    const sessions = readdirSync(r.sessionsDir).filter((n) => n.endsWith(".json"))
    expect(sessions.length).toBe(1)
    expect(readFileSync(join(r.sessionsDir, sessions[0]!), "utf8")).not.toMatch(userDenial)
    expect(JSON.stringify(r.controller.agent!.messages)).not.toMatch(userDenial)
    const f = await r.until((f) => f.includes("Engine restarted") && f.includes("ready"), "ready again")
    expect(f).not.toContain("denied")
    // una caída, un aviso de error, con la señal que terminó el motor (no "code ?")
    const errors = r.store.getState().items.flatMap((it) => (it.kind === "notice" && it.level === "error" ? [it.text] : []))
    expect(errors).toEqual(["The engine stopped (engine exited (signal SIGKILL)). Restarting it…"])
    // la conversación sigue con el motor nuevo
    expect(r.controller.engine!.alive).toBe(true)
    expect(r.controller.agent!.engine).toBe(r.controller.engine!)
  }, 15000)

  test("quitting (exit or fatal) with the permission dialog open cancels it: skipped, never a user denial, nothing runs", async () => {
    const calls = [reply({ calls: [{ name: "bash", arguments: { command: "touch made.txt" } }] }), "Ok."]
    const a = await ui({ responses: calls })
    a.controller.submit("make a file")
    await a.until((f) => f.includes("Allow bash?"), "dialog")
    await a.controller.exit()
    expect(a.exitArgs()).toEqual([{ code: 0 }])
    expect(existsSync(join(a.dir, "made.txt"))).toBe(false)
    const saved = readdirSync(a.sessionsDir).filter((n) => n.endsWith(".json"))
    expect(saved.length).toBe(1)
    const s = JSON.parse(readFileSync(join(a.sessionsDir, saved[0]!), "utf8")) as { messages: { role: string; status?: string; content: string }[] }
    expect(s.messages.filter((m) => m.role === "tool").map((m) => [m.status, m.content])).toEqual([["skipped", CANCELLED_NOTE]])

    const b = await ui({ responses: calls })
    b.controller.submit("make a file")
    await b.until((f) => f.includes("Allow bash?"), "dialog")
    b.controller.fatal(new Error("boom"))
    expect(b.exitArgs().map((e) => e.code)).toEqual([1])
    for (let i = 0; i < 200 && b.controller.agent!.busy; i++) await Bun.sleep(10)
    expect(b.controller.agent!.busy).toBe(false)
    expect(existsSync(join(b.dir, "made.txt"))).toBe(false)
    expect(b.controller.agent!.messages.filter((m) => m.role === "tool").map((m) => m.status)).toEqual(["skipped"])
    expect(JSON.stringify(b.controller.agent!.messages)).not.toMatch(/user denied|denied by the user/)
  })

  test('"/" alone and "/ text" show a hint and never reach the model', async () => {
    const log = join(tempDir(), "engine.log")
    writeFileSync(log, "")
    const r = await ui({ responses: ["never"], log })
    for (const t of ["/", "/ explain this", "/   "]) r.controller.submit(t)
    await r.until(() => notices(r).filter((t) => t.startsWith('Type a command name right after the "/"')).length === 3, "three hints")
    expect(notices(r)[0]).toContain("/help")
    expect(r.controller.agent!.messages.map((m) => m.role)).toEqual(["system"])
    expect(readFileSync(log, "utf8")).not.toContain("GEN ")
  })

  test("/resume of a session from another folder is refused with a notice", async () => {
    const sessionsDir = join(tempDir(), "sessions")
    const a = await ui({ sessionsDir, responses: [reply({ text: "Answer in folder A." })] })
    a.controller.submit("question in A")
    await a.until((f) => f.includes("Answer in folder A.") && f.includes("ready"), "answer in A")
    const id = readdirSync(sessionsDir).find((n) => n.endsWith(".json"))!.replace(/\.json$/, "")
    const b = await ui({ sessionsDir, responses: [] })
    b.controller.submit(`/resume ${id}`)
    await b.until(() => notices(b).some((t) => t.includes("belongs to")), "refusal")
    expect(notices(b).find((t) => t.includes("belongs to"))).toBe(`Session ${id} belongs to ${a.dir}; run chimp there to resume it (chimp --resume ${id}).`)
    expect(b.controller.agent!.messages.map((m) => m.role)).toEqual(["system"])
    expect(b.frame()).not.toContain("Answer in folder A.")
    // la sesión de A sigue igual (cwd incluido)
    expect(JSON.parse(readFileSync(join(sessionsDir, `${id}.json`), "utf8")).cwd).toBe(a.dir)
  })

  test("answerPermission only answers the open request (a stale id is ignored)", async () => {
    const r = await ui({ responses: [reply({ calls: [{ name: "bash", arguments: { command: "touch made.txt" } }] }), "Ok."] })
    r.controller.submit("make a file")
    await r.until((f) => f.includes("Allow bash?"), "dialog")
    const req = r.store.getState().permission!
    r.controller.answerPermission("once", `${req.dialogId}-old`)
    await Bun.sleep(100)
    expect(r.store.getState().permission?.id).toBe(req.id)
    expect(existsSync(join(r.dir, "made.txt"))).toBe(false)
    r.controller.answerPermission("deny", req.dialogId!)
    await r.until((f) => f.includes("denied") && f.includes("Ok."), "denied")
    expect(existsSync(join(r.dir, "made.txt"))).toBe(false)
  })

  test("an engine that never reports READY times out with a clear message, and Ctrl+C quits", async () => {
    const r = await ui({ responses: [], loadMs: 60000, readyTimeoutMs: 400 })
    await r.until(() => r.store.getState().phase === "failed", "failed phase")
    expect(r.store.getState().loading.error).toBe(
      "The engine did not report READY within 0.4 s, so it was stopped. Reading the model from a slow disk can take longer: " +
        'raise the limit with chimp --ready-timeout SECONDS (0 = no limit) or "readyTimeoutMs" in config.json. ' +
        "It may also be out of memory; run chimp --doctor to check the paths.",
    )
    await r.until((f) => f.includes("the engine did not start") && f.includes("did not report READY"), "splash with the error")
    await r.key((m) => m.pressCtrlC())
    await r.until(() => r.exited(), "exit")
    expect(r.exitArgs()).toEqual([{ code: 0 }])
  })

  test("after an engine crash, a conversation summarized to fit continues in a new session; the saved one keeps the full transcript", async () => {
    // GEN 1: la respuesta; GEN 2 tumba el motor; el motor nuevo resume (su GEN 1) porque maxRefeedTokens es chico
    const r = await ui({ responses: [reply({ text: "First answer." }), "never"], crashOnGen: 2, config: { maxRefeedTokens: 64 } })
    r.controller.submit("remember this")
    await r.until((f) => f.includes("First answer.") && f.includes("ready"), "first answer")
    const files = () => readdirSync(r.sessionsDir).filter((n) => n.endsWith(".json")).sort()
    expect(files().length).toBe(1)
    const first = files()[0]!
    r.controller.submit("crash now")
    await r.until(() => notices(r).some((t) => t.startsWith("Engine restarted")), "restart")
    expect(notices(r).find((t) => t.startsWith("Engine restarted"))).toContain(`session ${first.replace(/\.json$/, "")} keeps the full transcript`)
    await r.until((f) => f.includes("ready"), "ready again")
    await r.controller.exit()
    expect(files().length).toBe(2)
    const full = JSON.parse(readFileSync(join(r.sessionsDir, first), "utf8"))
    expect(full.messages[1].role).toBe("user")
    expect(stripEnvNote(full.messages[1].content)).toBe("remember this")
    expect(full.messages.some((m: { content: string }) => m.content === "First answer.")).toBe(true)
    const next = JSON.parse(readFileSync(join(r.sessionsDir, files().find((n) => n !== first)!), "utf8"))
    // la sesión nueva empieza con el resumen, que también lleva la nota de entorno
    expect(hasEnvNote(next.messages[1].content)).toBe(true)
    expect(stripEnvNote(next.messages[1].content)).not.toBe("remember this")
  })

  test("fatal(): saves the session, kills the engine and exits once with code 1 and the error", async () => {
    const r = await ui({ responses: ["Hi."] })
    r.controller.submit("hello")
    await r.until((f) => f.includes("Hi.") && f.includes("ready"), "answer")
    for (const n of readdirSync(r.sessionsDir)) rmSync(join(r.sessionsDir, n))
    const err = new Error("boom")
    r.controller.fatal(err)
    r.controller.fatal(new Error("again"))
    expect(r.exitArgs()).toEqual([{ code: 1, error: err }])
    expect(readdirSync(r.sessionsDir).filter((n) => n.endsWith(".json")).length).toBe(1)
    const engine = r.controller.engine!
    for (let i = 0; i < 200 && engine.alive; i++) await Bun.sleep(10)
    expect(engine.alive).toBe(false)
    await r.controller.exit()
    expect(r.exitCalls()).toBe(1)
  })

  test("process handlers: exit signals (SIGINT too) call exit(); uncaught errors call fatal()", () => {
    const em = new EventEmitter()
    const calls: string[] = []
    installProcessHandlers(em, {
      exit: async () => {
        calls.push("exit")
      },
      fatal: (e) => {
        calls.push(`fatal:${(e as Error).message}`)
      },
    })
    for (const s of EXIT_SIGNALS) em.emit(s)
    em.emit("uncaughtException", new Error("x"))
    em.emit("unhandledRejection", new Error("y"))
    // también las que OpenTUI usa para restaurar la terminal (SIGABRT, SIGPIPE, SIGBUS): antes dejaban el
    // proceso y el motor vivos sin interfaz
    expect([...EXIT_SIGNALS]).toEqual(["SIGTERM", "SIGHUP", "SIGINT", "SIGQUIT", "SIGABRT", "SIGPIPE", "SIGBUS"])
    expect(calls).toEqual([...EXIT_SIGNALS.map(() => "exit"), "fatal:x", "fatal:y"])
  })

  test("the READY timeout is the largest of the configured minimum, the model read at 40 MB/s and 3 x the last preload", () => {
    expect(readyTimeoutFor()).toBe(120_000)
    expect(readyTimeoutFor({ lastLoadMs: 10_000 })).toBe(120_000)
    expect(readyTimeoutFor({ lastLoadMs: 90_000 })).toBe(270_000)
    // la primera precarga de 18.6 GB desde un disco lento (sin lastLoadMs): 465 s, no 120 s
    expect(readyTimeoutFor({ modelBytes: 18_600_000_000 })).toBe(465_000)
    expect(readyTimeoutFor({ modelBytes: 18_600_000_000, lastLoadMs: 200_000 })).toBe(600_000)
    expect(readyTimeoutFor({ minMs: 900_000, modelBytes: 18_600_000_000 })).toBe(900_000)
    // un mínimo configurado menor no corta la carga de un modelo grande
    expect(readyTimeoutFor({ minMs: 1000, modelBytes: 18_600_000_000 })).toBe(465_000)
    // 0 = sin límite
    expect(readyTimeoutFor({ minMs: 0, modelBytes: 18_600_000_000, lastLoadMs: 1 })).toBe(0)
  })

  test("the model size raises a small configured READY timeout (a slow disk never prevents startup)", async () => {
    // mínimo configurado 100 ms, pero 400 MB a 40 MB/s = 10 s; el motor falso tarda 500 ms (más su arranque) en dar
    // READY: con solo el mínimo se cortaría siempre. (Con 40 MB = 1 s, el arranque de bun en una máquina cargada se comía
    // los 500 ms de margen y la prueba fallaba sin que nada estuviera mal.)
    const r = await ui({ responses: ["Hi."], loadMs: 500, modelBytes: 400_000_000, config: { readyTimeoutMs: 100 } })
    expect({ phase: r.store.getState().phase, error: r.store.getState().loading.error }).toEqual({ phase: "ready", error: "" })
  })

  // Cada arranque de la app en su prueba (como el resto): dos seguidos en una sola pasaban del tope de 5 s con la
  // máquina cargada.
  test("without the model size the same small READY timeout does stop the engine, with a message on how to raise it", async () => {
    const slow = await ui({ responses: [], loadMs: 60_000, config: { readyTimeoutMs: 300 } })
    await slow.until(() => slow.store.getState().phase === "failed", "failed phase")
    expect(slow.store.getState().loading.error).toStartWith("The engine did not report READY within 0.3 s")
    expect(slow.store.getState().loading.error).toContain("chimp --ready-timeout SECONDS (0 = no limit)")
  })

  test("the preload duration is saved for the progress bar", async () => {
    const a = await ui({ responses: [] })
    // si el arranque falló, la prueba dice por qué (antes solo "values must be numbers": no había lastLoadMs)
    expect({ phase: a.store.getState().phase, error: a.store.getState().loading.error }).toEqual({ phase: "ready", error: "" })
    expect(readPersisted(join(a.dir, STATE_FILE)).lastLoadMs).toBeGreaterThan(0)
  })

  test("the preload duration is not saved when recordLoadMs is false (chimp --fake)", async () => {
    const b = await ui({ responses: [], recordLoadMs: false })
    expect({ phase: b.store.getState().phase, error: b.store.getState().loading.error }).toEqual({ phase: "ready", error: "" })
    expect(existsSync(join(b.dir, STATE_FILE))).toBe(false)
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

/** Sondea `pred` (cada 20 ms, dibujando) hasta `ms`; para esperas más largas que las de `until`. */
async function waitFor(r: UiRig, pred: () => boolean, what: string, ms = 30_000) {
  const end = Date.now() + ms
  while (!pred()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}. Last frame:\n${r.frame()}`)
    await r.key(async () => {
      await r.t.renderOnce()
      await Bun.sleep(20)
    })
  }
}

describe("startup: reading the system prompt (prefill progress)", () => {
  // el motor falso lee 1 token por byte a 1 ms: el prompt de sistema con las 7 herramientas tarda unos segundos
  test("after READY the splash shows the system prompt being read; ready only once it is in the cache", async () => {
    const r = await ui({ responses: ["Hello."], feedDelayMs: 1, waitStart: false, width: 120, height: 40 })
    const f = await r.until((f) => /reading the system prompt · [\d,]+ \/ [\d,]+ tokens/.test(f), "system prompt progress on the splash")
    expect(f).toContain("model loaded in")
    expect(f).toContain("esc skips · ctrl+c quits")
    expect(r.store.getState().phase).toBe("loading")
    const total = r.store.getState().loading.prefill!.total
    await waitFor(r, () => (r.store.getState().loading.prefill?.done ?? 0) > 0, "some progress")
    expect(r.store.getState().phase).toBe("loading")
    await r.started
    const s = r.store.getState()
    expect(s.phase).toBe("ready")
    expect(s.loading.prefill).toMatchObject({ done: total, total })
    expect(r.controller.agent!.cacheValid).toBe(true)
    expect(r.controller.engine!.pos).toBe(total)
    await r.until((f) => f.includes("◆ chimp"), "header")
    await r.type("hi")
    await r.key((m) => m.pressEnter())
    await r.until((f) => f.includes("Hello."), "answer")
  }, 60_000)

  test("Esc skips the reading: ready at once with a notice; the first message reads it (with progress) and is answered", async () => {
    const r = await ui({ responses: ["Hello."], feedDelayMs: 1, waitStart: false })
    await r.until((f) => /reading the system prompt · [\d,]+ \/ [\d,]+ tokens/.test(f), "system prompt progress on the splash")
    await r.key((m) => m.pressEscape())
    await waitFor(r, () => r.store.getState().phase === "ready", "ready after Esc", 5000)
    await r.started
    expect(r.controller.agent!.cacheValid).toBe(false)
    expect(notices(r).some((n) => n.includes("will be read again before the next message"))).toBe(true)
    await r.type("hi")
    await r.key((m) => m.pressEnter())
    await r.until((f) => /rebuilding the engine cache · [\d,]+ \/ [\d,]+ tokens/.test(f), "rebuild progress in the status row")
    await waitFor(r, () => r.store.getState().items.some((it) => it.kind === "assistant" && it.content === "Hello."), "answer")
    expect(r.controller.agent!.cacheValid).toBe(true)
  }, 60_000)

  test("Ctrl+C while the system prompt is read exits cleanly (engine stopped, exit code 0)", async () => {
    const r = await ui({ responses: [], feedDelayMs: 1, waitStart: false })
    await r.until((f) => /reading the system prompt · [\d,]+ \/ [\d,]+ tokens/.test(f), "system prompt progress on the splash")
    const t0 = Date.now()
    await r.key((m) => m.pressCtrlC())
    await waitFor(r, () => r.exited(), "exit", 5000)
    await r.started
    expect(Date.now() - t0).toBeLessThan(3000)
    expect(r.exitArgs()).toEqual([{ code: 0 }])
    expect(r.controller.engine!.alive).toBe(false)
    expect(r.store.getState().phase).toBe("loading")
  }, 30_000)
})
