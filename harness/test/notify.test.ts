import { describe, expect, test } from "bun:test"
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { BEL, Notifier, notifyText, osc777, PROGRESS_BUSY, PROGRESS_CLEAR, rendererWriter, type NotifySettings } from "../src/app/notify"
import { defaultConfig } from "../src/config"
import { hookEnv, runHook, specsFrom, type HookSpec } from "../src/hooks/runner"
import { hookSources, sourceJson } from "../src/hooks/trust"
import { reply } from "./agent-helpers"
import { tempDir } from "./helpers"
import { startUi } from "./ui-helpers"

// Avisos cuando un turno largo termina o espera al usuario (SP7 bloque 1, tarea 4): BEL, OSC 777 (notificación de
// escritorio), OSC 9;4 (progreso en la pestaña y la barra de tareas de Windows Terminal) y el hook Notification.

const ON: NotifySettings = { bell: true, desktop: true, minTurnSeconds: 20, onWaiting: true }

function rig(o: { settings?: Partial<NotifySettings>; progress?: boolean; hooks?: HookSpec[]; cwd?: string } = {}) {
  let t = 0
  const writes: string[] = []
  const notices: string[] = []
  const cwd = o.cwd ?? tempDir()
  const n = new Notifier({
    settings: () => ({ ...ON, ...o.settings }),
    write: (s) => writes.push(s),
    now: () => t,
    progress: o.progress ?? false,
    title: "chimp · proj",
    hooks: () => o.hooks ?? [],
    runHook: (h, input) => runHook(h, input, { cwd, env: hookEnv({ project: cwd }) }),
    input: (kind, message) => ({ session_id: "s1", sessionId: "s1", cwd, hook_event_name: "Notification", kind, message }),
    notice: (text) => notices.push(text),
  })
  return { n, writes, notices, cwd, at: (ms: number) => void (t = ms) }
}

const sh = (dir: string, name: string, body: string) => {
  const p = join(dir, name)
  writeFileSync(p, `#!/bin/sh\n${body}\n`)
  chmodSync(p, 0o755)
  return p
}

async function until(pred: () => boolean, ms = 5000) {
  const end = Date.now() + ms
  while (!pred()) {
    if (Date.now() > end) throw new Error("timed out")
    await Bun.sleep(10)
  }
}

describe("notify", () => {
  test("the sequences: BEL, OSC 777 notify and OSC 9;4 progress", () => {
    expect(BEL).toBe("\x07")
    expect(osc777("chimp", "Done after 25 s")).toBe("\x1b]777;notify;chimp;Done after 25 s\x07")
    expect(PROGRESS_BUSY).toBe("\x1b]9;4;3;0\x07")
    expect(PROGRESS_CLEAR).toBe("\x1b]9;4;0;0\x07")
  })

  test("the text of a notification has no control characters or semicolons and is capped", () => {
    expect(notifyText("a\x1b]0;x\x07b;c\nd")).toBe("a ]0,x b,c d")
    expect(notifyText("x".repeat(500))).toHaveLength(200)
  })

  test("a short turn does not notify", () => {
    const r = rig()
    r.n.turnStart()
    r.at(19_999)
    r.n.turnEnd("done")
    expect(r.writes).toEqual([])
  })

  test("a long turn notifies once with BEL and OSC 777", () => {
    const r = rig()
    r.n.turnStart()
    r.at(25_000)
    r.n.turnEnd("done")
    expect(r.writes).toEqual([BEL, osc777("chimp · proj", "Done after 25 s")])
    // el siguiente cierre sin turno no avisa otra vez
    r.n.turnEnd("done")
    expect(r.writes).toHaveLength(2)
  })

  test("errors and the step limit notify; an interrupted turn does not", () => {
    for (const [reason, text] of [
      ["error", "Stopped with an error after 2 min 5 s"],
      ["limit", "Stopped at the step limit after 2 min 5 s"],
    ] as const) {
      const r = rig({ settings: { bell: false } })
      r.n.turnStart()
      r.at(125_000)
      r.n.turnEnd(reason)
      expect(r.writes).toEqual([osc777("chimp · proj", text)])
    }
    const r = rig()
    r.n.turnStart()
    r.at(60_000)
    r.n.turnEnd("interrupted")
    expect(r.writes).toEqual([])
  })

  test("a progress-clear lost to a full native queue is retried on the next tick and, if lost again, on the next idle", async () => {
    let failures = 1
    const writes: string[] = []
    const n = new Notifier({
      settings: () => ({ ...ON, bell: false }),
      write: (s) => {
        if (s === PROGRESS_CLEAR && failures > 0) return failures--, false
        writes.push(s)
        return true
      },
      progress: true,
      title: "t",
      hooks: () => [],
      runHook: async () => ({ ok: true }) as never,
      input: () => ({}),
      notice: () => {},
      now: () => 0,
    })
    n.turnStart()
    n.idle()
    expect(writes).toEqual([PROGRESS_BUSY])
    await new Promise((res) => setTimeout(res, 5))
    expect(writes).toEqual([PROGRESS_BUSY, PROGRESS_CLEAR])
    // ya no hay nada pendiente: otro idle no repite
    n.idle()
    expect(writes).toEqual([PROGRESS_BUSY, PROGRESS_CLEAR])
    // si el reintento del tick también se pierde, el siguiente idle lo vuelve a intentar
    failures = 2
    n.turnStart()
    n.idle()
    await new Promise((res) => setTimeout(res, 5))
    expect(writes).toEqual([PROGRESS_BUSY, PROGRESS_CLEAR, PROGRESS_BUSY])
    n.idle()
    expect(writes).toEqual([PROGRESS_BUSY, PROGRESS_CLEAR, PROGRESS_BUSY, PROGRESS_CLEAR])
  })

  test("the progress ring (Windows Terminal) runs during the turn and is cleared at its end", () => {
    const r = rig({ progress: true, settings: { bell: false } })
    r.n.turnStart()
    expect(r.writes).toEqual([PROGRESS_BUSY])
    r.at(1000)
    r.n.idle()
    expect(r.writes).toEqual([PROGRESS_BUSY, PROGRESS_CLEAR])
    // close() (chimp sale) también lo quita y ya no avisa
    r.n.turnStart()
    r.n.close()
    r.at(60_000)
    r.n.turnEnd("done")
    expect(r.writes).toEqual([PROGRESS_BUSY, PROGRESS_CLEAR, PROGRESS_BUSY, PROGRESS_CLEAR])
  })

  test("waiting for the user notifies with onWaiting after minTurnSeconds without the user", () => {
    const r = rig()
    r.n.turnStart()
    r.at(5_000)
    r.n.waiting("allow bash?")
    expect(r.writes).toEqual([])
    r.n.attended()
    r.at(30_000)
    r.n.waiting("allow bash?")
    expect(r.writes).toEqual([BEL, osc777("chimp · proj", "Waiting for you: allow bash?")])
    // contestar reinicia la cuenta: la siguiente pregunta enseguida no avisa
    r.n.attended()
    r.at(31_000)
    r.n.waiting("allow bash?")
    r.n.turnEnd("done")
    expect(r.writes).toHaveLength(2)
    // sin onWaiting, nunca; sin turno, nunca
    const off = rig({ settings: { onWaiting: false } })
    off.n.turnStart()
    off.at(60_000)
    off.n.waiting("x")
    expect(off.writes).toEqual([])
    const idle = rig()
    idle.at(60_000)
    idle.n.waiting("x")
    expect(idle.writes).toEqual([])
  })

  test("notify off (bell and desktop false) writes nothing", () => {
    const r = rig({ progress: true, settings: { bell: false, desktop: false } })
    r.n.turnStart()
    r.at(60_000)
    r.n.waiting("x")
    r.at(120_000)
    r.n.turnEnd("done")
    expect(r.writes).toEqual([])
  })

  test("the Notification hook gets the JSON by stdin in the background; its matcher filters the kind", async () => {
    const d = tempDir()
    const out = join(d, "got.json")
    const waitOnly = join(d, "waiting.json")
    const slow = sh(d, "n.sh", `sleep 0.3; cat > "${out}"`)
    const only = sh(d, "w.sh", `cat > "${waitOnly}"`)
    const hooks = [...specsFrom([{ hooks: [{ type: "command", command: slow }] }], "config", "Notification"), ...specsFrom([{ matcher: "waiting", hooks: [{ type: "command", command: only }] }], "config", "Notification")]
    // los PostToolUse y Stop no corren como Notification
    hooks.push(...specsFrom([{ hooks: [{ type: "command", command: `touch "${join(d, "stop")}"` }] }], "config", "Stop"))
    expect(hooks[0]!.name).toBe("config Notification#1.1")
    const r = rig({ hooks, cwd: d, settings: { bell: false, desktop: false } })
    r.n.turnStart()
    r.at(30_000)
    const t0 = performance.now()
    r.n.turnEnd("done")
    // nunca bloquea: turnEnd vuelve antes de que el hook termine
    expect(performance.now() - t0).toBeLessThan(100)
    expect(existsSync(out)).toBe(false)
    await until(() => existsSync(out) && readFileSync(out, "utf8").length > 0)
    expect(JSON.parse(readFileSync(out, "utf8"))).toEqual({ session_id: "s1", sessionId: "s1", cwd: d, hook_event_name: "Notification", kind: "done", message: "Done after 30 s" })
    await Bun.sleep(100)
    expect(existsSync(waitOnly)).toBe(false)
    expect(existsSync(join(d, "stop"))).toBe(false)
    r.n.turnStart()
    r.at(90_000)
    r.n.waiting("allow bash?")
    await until(() => existsSync(waitOnly) && readFileSync(waitOnly, "utf8").length > 0)
    expect(JSON.parse(readFileSync(waitOnly, "utf8"))).toMatchObject({ kind: "waiting", message: "Waiting for you: allow bash?" })
  })

  test("Notification hooks of a project need /hooks trust like the others; a source without them keeps its fingerprint", () => {
    const project = tempDir()
    mkdirSync(join(project, ".chimp"))
    writeFileSync(join(project, ".chimp", "config.json"), JSON.stringify({ hooks: { Notification: [{ hooks: [{ type: "command", command: "notify-send hi" }] }] } }))
    const src = hookSources({ config: defaultConfig({ HOME: project }), project })
    expect(src.map((s) => [s.source, s.userOwned])).toEqual([["<project>/.chimp/config.json", false]])
    expect(src[0]!.groups.Notification).toEqual([{ hooks: [{ type: "command", command: "notify-send hi" }] }])
    // sin Notification, el JSON confiado es el de antes (trust.json sigue valiendo)
    writeFileSync(join(project, ".chimp", "config.json"), JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command: "x" }] }] } }))
    expect(sourceJson(hookSources({ config: defaultConfig({ HOME: project }), project })[0]!)).toBe('{"PostToolUse":[],"Stop":[{"hooks":[{"type":"command","command":"x"}]}]}')
  })

  test("a Notification hook group with paths is a problem and is ignored (a project source)", () => {
    const project = tempDir()
    mkdirSync(join(project, ".chimp"))
    const cmd = [{ type: "command" as const, command: "x" }]
    writeFileSync(join(project, ".chimp", "config.json"), JSON.stringify({ hooks: { Notification: [{ paths: ["src/**"], hooks: cmd }, { matcher: "done", hooks: cmd }] } }))
    const src = hookSources({ config: defaultConfig({ HOME: project }), project })[0]!
    expect(src.problems).toEqual(["hooks.Notification[0].paths: Notification hooks have no paths; use matcher on done|error|limit|waiting (group ignored)"])
    expect(src.groups.Notification).toEqual([{ matcher: "done", hooks: cmd }])
  })

  test("a failing Notification hook is a notice", async () => {
    const d = tempDir()
    const r = rig({ hooks: specsFrom([{ hooks: [{ type: "command", command: "echo nope >&2; exit 1" }] }], "config", "Notification"), cwd: d })
    r.n.turnStart()
    r.at(30_000)
    r.n.turnEnd("error")
    await until(() => r.notices.length > 0)
    expect(r.notices[0]).toContain("hook config Notification#1.1 failed with exit code 1: nope")
  })

  test("rendererWriter writes through the renderer's native session (in order with the frames); without one, nothing", () => {
    const got: string[] = []
    const w = rendererWriter({ nativeSession: { write: (b: Uint8Array) => (got.push(new TextDecoder().decode(b)), true) } })
    w(BEL)
    expect(got).toEqual([BEL])
    // una sesión que lanza (terminal cerrada) no rompe nada
    rendererWriter({ nativeSession: { write: () => { throw new Error("closed") } } })(BEL)
    rendererWriter({})(BEL)
  })
})

describe("notify in the controller", () => {
  /** Un reloj que avanza 30 s en cada lectura: cada tramo medido dura más que minTurnSeconds (20). */
  const slowClock = () => {
    let t = 0
    return () => (t += 30_000)
  }

  test("the OpenTUI test renderer has the raw write rendererWriter uses", async () => {
    const r = await startUi({ responses: [] })
    try {
      const s = (r.t.renderer as unknown as { nativeSession?: { write?: unknown } }).nativeSession
      expect(typeof s?.write).toBe("function")
      rendererWriter(r.t.renderer)("")
    } finally {
      await r.close()
    }
  })

  test("a long turn notifies once; a short one does not", async () => {
    const writes: string[] = []
    const r = await startUi({ responses: ["Ok.", "Again."], terminalWrite: (s) => writes.push(s), now: slowClock() })
    try {
      r.controller.submit("hi")
      await r.until((f) => f.includes("Ok.") && r.store.getState().status === "idle", "answer")
      await Bun.sleep(50)
      expect(writes.filter((w) => w === BEL)).toHaveLength(1)
      expect(writes.filter((w) => w.startsWith("\x1b]777;notify;"))).toEqual([expect.stringMatching(/^\x1b\]777;notify;chimp · [^;]+;Done after 30 s\x07$/)])
    } finally {
      await r.close()
    }
    const quiet: string[] = []
    const q = await startUi({ responses: ["Ok."], terminalWrite: (s) => quiet.push(s), now: () => 0 })
    try {
      q.controller.submit("hi")
      await q.until((f) => f.includes("Ok.") && q.store.getState().status === "idle", "answer")
      await Bun.sleep(50)
      expect(quiet).toEqual([])
    } finally {
      await q.close()
    }
  })

  test("a permission dialog notifies with onWaiting; notify off writes nothing", async () => {
    const writes: string[] = []
    const r = await startUi({ responses: [reply({ calls: [{ name: "bash", arguments: { command: "touch made.txt" } }] }), "Ok."], terminalWrite: (s) => writes.push(s), now: slowClock() })
    try {
      r.controller.submit("make a file")
      await r.until((f) => f.includes("Allow bash?"), "dialog")
      expect(writes.filter((w) => w.startsWith("\x1b]777;notify;chimp · ") && w.endsWith(";Waiting for you: allow bash?\x07"))).toHaveLength(1)
      r.controller.answerPermission("deny")
      await r.until((f) => f.includes("Ok.") && r.store.getState().status === "idle", "answer")
    } finally {
      await r.close()
    }
    const none: string[] = []
    const off = await startUi({
      responses: [reply({ calls: [{ name: "bash", arguments: { command: "touch made.txt" } }] }), "Ok."],
      terminalWrite: (s) => none.push(s),
      terminalProgress: true,
      now: slowClock(),
      config: { notify: { bell: false, desktop: false, minTurnSeconds: 20, onWaiting: true } } as never,
    })
    try {
      off.controller.submit("make a file")
      await off.until((f) => f.includes("Allow bash?"), "dialog")
      off.controller.answerPermission("deny")
      await off.until((f) => f.includes("Ok.") && off.store.getState().status === "idle", "answer")
      await Bun.sleep(50)
      expect(none).toEqual([])
    } finally {
      await off.close()
    }
  })

  test("the Notification hook from the user's config gets the session and cwd; a subagent's turn never notifies", async () => {
    const d = tempDir()
    const out = join(d, "got.json")
    const writes: string[] = []
    const r = await startUi({
      responses: ["Ok."],
      terminalWrite: (s) => writes.push(s),
      now: slowClock(),
      config: { hooks: { ...defaultConfig({ HOME: d }).hooks, Notification: [{ hooks: [{ type: "command", command: `cat > "${out}"` }] }] } } as never,
    })
    try {
      // los eventos de un subagente llegan envueltos: ni su status ni su turn-end cuentan como un turno
      const emit = (e: unknown) => r.controller["onAgentEvent"]({ type: "subagent", toolId: "t1", event: e } as never)
      emit({ type: "status", status: "generating" })
      emit({ type: "turn-end", reason: "done" })
      expect(writes).toEqual([])
      r.controller.submit("hi")
      await r.until((f) => f.includes("Ok.") && r.store.getState().status === "idle", "answer")
      await until(() => existsSync(out) && readFileSync(out, "utf8").length > 0)
      const got = JSON.parse(readFileSync(out, "utf8"))
      expect(got).toMatchObject({ hook_event_name: "Notification", kind: "done", message: "Done after 30 s", cwd: r.dir })
      expect(got.sessionId).toBeString()
      expect(got.session_id).toBe(got.sessionId)
    } finally {
      await r.close()
    }
  })
})
