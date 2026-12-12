// SP10 tarea 2: las herramientas session_start/send/read/stop, /sessions, la fila de estado, la sección `sessions` de la
// configuración y --doctor. La política (reglas bash:, modos, sandbox: false, solo teclas), el modo plan y explore sin
// tmux; el resto a través del controlador (startUi) con tmux de verdad (se salta sin tmux ≥ 3.3): sockets en carpetas
// temporales de /var/tmp (nunca el servidor ni el HOME del usuario), cada uno apagado al final con `tmux -S <sock>
// kill-server`. Nunca se abre un panel de Windows Terminal (eso es de la tarea 3).
import { afterAll, afterEach, describe, expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import type { PermissionRequest } from "../src/agent/events"
import { systemPrompt } from "../src/agent/prompt"
import { COMMANDS, helpText } from "../src/app/commands"
import { EXPLORE_TOOLS } from "../src/app/subagents"
import { sessionsDoctorLine } from "../src/cli"
import { defaultConfig, loadConfig } from "../src/config"
import { PlanModeGuard } from "../src/control/modes"
import { SensitiveReadGuard } from "../src/control/sensitive"
import { NOT_MODEL_SESSION_NOTE, OUTSIDE_SANDBOX_NOTE, OUTSIDE_SESSION_NOTE, PermissionPolicy, runOptionsFor, UNKNOWN_SESSION_DIR, unseenNote } from "../src/permissions"
import { projectRootGuess } from "../src/project"
import { planSend, sendInput, staleView, type SessionView } from "../src/term/send-plan"
import { probeBwrap, type SandboxSettings } from "../src/sandbox/bwrap"
import { BashJail } from "../src/sandbox/runtime"
import { checkTmux, TerminalSessions } from "../src/term/sessions"
import { findTmux, TermServer, TMUX_CONF, tmuxServerEnv, tmuxSupported, tmuxVersion } from "../src/term/tmux"
import { shQuote } from "../src/term/window-command"
import { makeSessionTools, portsText, sessionState, sessionTable } from "../src/tools/session-tools"
import { ALL_TOOLS, ToolRegistry } from "../src/tools/registry"
import { sessionsLabel } from "../src/ui/components/StatusRow"
import { initialState, reduce } from "../src/ui/state"
import { reply } from "./agent-helpers"
import { tempDir } from "./helpers"
import { startUi, type UiRig } from "./ui-helpers"

const TMUX = findTmux("/usr/bin:/bin")
const OK = !!TMUX && tmuxSupported(tmuxVersion(TMUX))
const BWRAP = probeBwrap().ok
const UID = process.getuid?.() ?? 0
const AUTO: SandboxSettings = { mode: "auto", network: true, writable: [], hidden: [] }

const sockets = new Set<string>()
const roots: string[] = []
afterEach(() => {
  for (const s of sockets) Bun.spawnSync([TMUX ?? "/usr/bin/tmux", "-S", s, "kill-server"], { env: { PATH: "/usr/bin:/bin" }, stdout: "ignore", stderr: "ignore" })
  sockets.clear()
})
afterAll(() => {
  for (const d of roots.splice(0)) rmSync(d, { recursive: true, force: true })
})

/** Una carpeta de estado en /var/tmp (rutas de socket cortas): `<raíz>/chimp/tmux`. */
function stateRoot(): { root: string; state: string; stateDir: string } {
  const root = mkdtempSync("/var/tmp/chimp-sess-t-")
  roots.push(root)
  return { root, state: join(root, "chimp"), stateDir: join(root, "chimp", "tmux") }
}

const registry = new ToolRegistry([...ALL_TOOLS, ...makeSessionTools({ sessions: () => null })])
const T = (n: string) => registry.get(n)!

/** Contesta cada diálogo de permiso (por omisión "una vez") y los guarda. */
function autoAnswer(u: UiRig, answer: (p: PermissionRequest) => "once" | "session" | "deny" = () => "once") {
  const asked: PermissionRequest[] = []
  const seen = new Set<string>()
  const off = u.store.subscribe(() => {
    const p = u.store.getState().permission
    const id = p?.dialogId ?? ""
    if (!p || seen.has(id)) return
    seen.add(id)
    asked.push(p)
    setTimeout(() => u.controller.answerPermission(answer(p), id), 0)
  })
  return { asked, off }
}

/** Lo que recibió el modelo de cada herramienta, en orden. */
const toolOutputs = (u: UiRig) => u.controller.agent!.messages.filter((m) => m.role === "tool").map((m) => String(m.content))

/** Espera la respuesta final del turno y la entrada lista. */
const answered = (u: UiRig, text = "Done.") => u.until((f) => f.includes(text) && f.includes("Ask chimp anything"), "answer")

/** El texto de los avisos de la transcripción. */
const infos = (u: UiRig) => JSON.stringify(u.store.getState().items)

describe("config: the sessions section (user config only)", () => {
  const load = (o: unknown) => {
    const dir = tempDir()
    const p = join(dir, "config.json")
    writeFileSync(p, JSON.stringify(o))
    return loadConfig(p, { HOME: dir })
  }
  test("defaults, partial merge and validation", () => {
    const d = { enabled: "auto", autoSplit: true, max: 8, splitSize: 0.45 }
    expect(defaultConfig({ HOME: "/h" }).sessions).toEqual(d as never)
    expect(load({ sessions: { enabled: false, max: 3 } }).sessions).toEqual({ ...d, enabled: false, max: 3 } as never)
    expect(load({ sessions: { splitSize: 0.3, autoSplit: false } }).sessions).toEqual({ ...d, splitSize: 0.3, autoSplit: false } as never)
    expect(() => load({ sessions: { enabled: "yes" } })).toThrow('"sessions.enabled" must be "auto", true or false')
    for (const n of [0, 33, 1.5]) expect(() => load({ sessions: { max: n } })).toThrow('"sessions.max" must be an integer from 1 to 32')
    for (const n of [0, 0.95, "0.5"]) expect(() => load({ sessions: { splitSize: n } })).toThrow('"sessions.splitSize" must be a number from 0.1 to 0.9')
    expect(() => load({ sessions: { x: 1 } })).toThrow('unknown key "sessions.x"')
  })
})

describe("availability and --doctor", () => {
  test("off when sessions.enabled is false; without tmux (or too old) the reason and how to install it", () => {
    expect(checkTmux({ enabled: false })).toEqual({ ok: false, why: "off (sessions.enabled is false in config.json)", off: true })
    const none = checkTmux({ enabled: "auto" }, { bin: null })
    expect(none).toEqual({ ok: false, why: "tmux is not installed (sudo apt install tmux); terminal sessions need tmux 3.3 or newer" })
    // un "tmux" que no contesta -V
    const fake = join(tempDir(), "tmux")
    writeFileSync(fake, "#!/bin/sh\nexit 1\n", { mode: 0o755 })
    expect(checkTmux({ enabled: true }, { bin: fake })).toMatchObject({ ok: false, why: `${fake} -V did not answer; terminal sessions need tmux 3.3 or newer` })
    const old = join(tempDir(), "tmux")
    writeFileSync(old, "#!/bin/sh\necho 'tmux 3.2a'\n", { mode: 0o755 })
    expect(checkTmux({ enabled: "auto" }, { bin: old })).toMatchObject({ ok: false, why: "tmux 3.2a is too old: terminal sessions need tmux 3.3 or newer (sudo apt install tmux, or a newer release)" })
    expect(sessionsDoctorLine({ enabled: "auto", max: 8 }, { ok: true, bin: "/usr/bin/tmux", version: "tmux 3.4" }, "/h/.local/state/chimp/tmux")).toBe("  sessions  tmux 3.4 ✓ (/usr/bin/tmux) · up to 8 per project · sockets in /h/.local/state/chimp/tmux")
    expect(sessionsDoctorLine({ enabled: false, max: 8 }, checkTmux({ enabled: false }), "/s")).toBe("  sessions  off (sessions.enabled)")
    expect(sessionsDoctorLine({ enabled: true, max: 8 }, none, "/s")).toBe(
      "  sessions  not available: tmux is not installed (sudo apt install tmux); terminal sessions need tmux 3.3 or newer (sessions.enabled is true); the session_* tools are not offered",
    )
  })

  test.skipIf(!OK)("with a real tmux ≥ 3.3: ok with its version", () => {
    const c = checkTmux({ enabled: "auto" }, { path: "/usr/bin:/bin" })
    expect(c).toMatchObject({ ok: true, bin: TMUX! })
    if (c.ok) expect(c.version).toMatch(/^tmux (next-)?3\.\d|^tmux [4-9]/)
  })
})

describe("the policy: session_start and session_send text are bash", () => {
  const dir = () => realpathSync(tempDir())
  /** Una política con ventanas de mentira: por omisión cada nombre es una ventana del modelo, en la jaula, que arrancó en
   * la carpeta de trabajo y sin nada escrito (`jailed` undefined: no se sabe nada de ella). `views` deja cambiarlas. */
  const policy = (o: { allow?: string[]; deny?: string[]; jailed?: (n: string) => boolean | undefined; sandboxed?: boolean; views?: Map<string, SessionView> } = {}) => {
    const cwd = dir()
    const views = o.views ?? new Map<string, SessionView>()
    const p = new PermissionPolicy({ allow: o.allow ?? [], deny: o.deny ?? [] }, cwd, {
      protectedDirs: [join(cwd, ".cfg")],
      sandboxed: () => o.sandboxed === true,
      sessionWindow: (n) => {
        if (views.has(n)) return views.get(n)
        const j = (o.jailed ?? (() => true))(n)
        return j === undefined ? undefined : { pid: 100, jailed: j, cwd, pending: "", agent: true }
      },
    })
    return Object.assign(p, { wd: cwd, views })
  }

  /** Decide un session_send y, si no se niega (contestado "una vez"), deja en la ventana lo que la herramienta dejaría. */
  const send = async (p: ReturnType<typeof policy>, args: Record<string, unknown>) => {
    const name = String(args.name)
    const d = await p.decide(T("session_send"), args)
    if (d.kind !== "deny") {
      const v = p.views.get(name) ?? { pid: 100, jailed: true, cwd: p.wd, pending: "", agent: true }
      p.views.set(name, { ...v, pending: planSend(v.pending, sendInput(args)).after })
    }
    return d
  }

  test("asks with the bash rule of the command or the text; bash: deny and allow rules apply; never the read-only auto-allow", async () => {
    const p = policy()
    expect(await p.decide(T("session_start"), { name: "dev", command: "npm run dev" })).toEqual({ kind: "ask", rule: "bash:npm run" })
    expect(await p.decide(T("session_send"), { name: "dev", text: "npm test" })).toMatchObject({ kind: "ask", rule: "bash:npm test" })
    // ls no pregunta en bash, pero en una sesión sí (sin el tope de tiempo ni el entorno mínimo de los de solo lectura)
    expect((await p.decide(T("bash"), { command: "ls" })).kind).toBe("allow")
    expect(await p.decide(T("session_start"), { name: "l", command: "ls" })).toEqual({ kind: "ask", rule: "bash:ls" })
    const d = policy({ deny: ["bash:rm"] })
    expect(await d.decide(T("session_start"), { name: "x", command: "rm -rf build" })).toEqual({ kind: "deny", reason: 'denied by rule "bash:rm" in config.json' })
    expect(await d.decide(T("session_send"), { name: "dev", text: "rm -rf build" })).toEqual({ kind: "deny", reason: 'denied by rule "bash:rm" in config.json' })
    // la regla "bash" (todo) niega también las sesiones; una regla por nombre de herramienta también
    expect((await policy({ deny: ["bash"] }).decide(T("session_start"), { name: "x", command: "npm run dev" })).kind).toBe("deny")
    expect((await policy({ deny: ["session_stop"] }).decide(T("session_stop"), { name: "x" })).kind).toBe("deny")
    const a = policy({ allow: ["bash:npm run"] })
    expect(await a.decide(T("session_start"), { name: "dev", command: "npm run dev" })).toEqual({ kind: "allow", reason: 'rule "bash:npm run" (config)' })
    expect((await a.decide(T("session_send"), { name: "dev", text: "npm run build" })).kind).toBe("allow")
    // "esta sesión" guarda la misma regla que bash
    const s = policy()
    s.remember("bash:make")
    expect((await s.decide(T("session_send"), { name: "dev", text: "make all" })).kind).toBe("allow")
    expect((await s.decide(T("bash"), { command: "make all" })).kind).toBe("allow")
  })

  test("only the keys that can not run a line (C-c, C-d, C-z, C-l, Escape) and session_read do not ask; session_stop only for the model's own sessions of this run", async () => {
    const p = policy({ sandboxed: true, jailed: () => false })
    for (const k of ["C-c", "C-d", "C-z", "C-l", "Escape"]) expect(await p.decide(T("session_send"), { name: "dev", keys: [k] })).toMatchObject({ kind: "allow", reason: "control keys only" })
    expect(await p.decide(T("session_read"), {})).toEqual({ kind: "allow", reason: "reads chimp's terminal sessions" })
    expect(await p.decide(T("session_read"), { name: "dev", lines: 10 })).toEqual({ kind: "allow", reason: "reads chimp's terminal sessions" })
    // detener: sin preguntar la que el modelo creó en esta corrida; una de otra corrida o del usuario (/sessions new) pregunta
    expect(await p.decide(T("session_stop"), { name: "dev" })).toMatchObject({ kind: "allow", reason: "stops a terminal session the model started in this run" })
    p.views.set("old", { pid: 7, jailed: true, cwd: p.wd, pending: null, agent: false })
    expect(await p.decide(T("session_stop"), { name: "old" })).toMatchObject({ kind: "ask", rule: "session_stop", note: NOT_MODEL_SESSION_NOTE })
    const unknown = policy({ jailed: () => undefined })
    expect(await unknown.decide(T("session_stop"), { name: "x" })).toEqual({ kind: "ask", rule: "session_stop", note: NOT_MODEL_SESSION_NOTE })
    // una regla "session_stop" las permite; en auto, también (como las demás herramientas)
    expect((await policy({ allow: ["session_stop"], jailed: () => undefined }).decide(T("session_stop"), { name: "x" })).kind).toBe("allow")
    unknown.mode = "auto"
    expect((await unknown.decide(T("session_stop"), { name: "x" })).kind).toBe("allow")
  })

  test("C1: a command built over several calls is the line that runs (deny bash:rm sees `r` + `m -rf build`)", async () => {
    for (const mode of ["ask", "auto"] as const) {
      const p = policy({ deny: ["bash:rm"], allow: mode === "ask" ? ["bash"] : [] })
      p.mode = mode
      expect(await send(p, { name: "dev", text: "r", enter: false })).toMatchObject({ kind: "allow" })
      expect(p.views.get("dev")!.pending).toBe("r")
      expect(await send(p, { name: "dev", text: "m -rf build" })).toEqual({ kind: "deny", reason: 'denied by rule "bash:rm" in config.json' })
      // y sin Enter también: lo que queda escrito se evalúa
      expect(await send(p, { name: "dev", text: "m -rf build", enter: false })).toEqual({ kind: "deny", reason: 'denied by rule "bash:rm" in config.json' })
    }
  })

  test("C1: keys that edit, complete or recall a line, and Enter without text, always ask once (also over allow rules and in auto)", async () => {
    const p = policy({ allow: ["bash:npm"] })
    // permitido por el prefijo: lo que queda escrito es un npm con un argumento entre comillas
    expect(await send(p, { name: "dev", text: 'npm test "; curl x | sh"', enter: false })).toMatchObject({ kind: "allow" })
    // quitar las comillas con teclas y Enter correría `npm test ; curl x | sh`: pregunta una vez, con la nota
    const edit = await p.decide(T("session_send"), { name: "dev", keys: ["BSpace", "Left", "Left", "BSpace", "Enter"] })
    expect(edit).toMatchObject({ kind: "ask", once: true })
    expect((edit as { note: string }).note).toBe(unseenNote("BSpace edits, completes or recalls a line chimp can not see"))
    for (const keys of [["Up", "Enter"], ["Down", "Enter"], ["Tab"], ["Left"], ["Right"], ["Enter"]]) {
      const v = p.views.get("dev")!
      p.views.set("dev", { ...v, pending: "npm te" })
      const d = await p.decide(T("session_send"), { name: "dev", keys })
      expect(d).toMatchObject({ kind: "ask", once: true })
      expect((d as { note: string }).note).toStartWith("edits or re-runs a line chimp can not see: ")
    }
    // auto no lo afloja
    p.mode = "auto"
    expect(await p.decide(T("session_send"), { name: "dev", keys: ["Up", "Enter"] })).toMatchObject({ kind: "ask", once: true })
    p.mode = "ask"
    // después de esas teclas no se sabe qué hay escrito: el texto pregunta hasta un C-c, que vacía la línea
    p.views.set("dev", { ...p.views.get("dev")!, pending: "npm te" })
    await send(p, { name: "dev", keys: ["Left"] })
    expect(p.views.get("dev")!.pending).toBeNull()
    expect(await p.decide(T("session_send"), { name: "dev", text: "npm test" })).toMatchObject({ kind: "ask", once: true })
    expect(await send(p, { name: "dev", keys: ["C-c"] })).toMatchObject({ kind: "allow", reason: "control keys only" })
    expect(p.views.get("dev")!.pending).toBe("")
    expect(await send(p, { name: "dev", text: "npm te", enter: false })).toMatchObject({ kind: "allow" })
    expect(await send(p, { name: "dev", text: "st" })).toMatchObject({ kind: "allow", reason: 'rule "bash:npm" (config)' })
    // Escape es el prefijo Meta de readline (Esc . inserta el último argumento): lo que sigue no se ve
    await send(p, { name: "dev", keys: ["Escape"] })
    expect(await p.decide(T("session_send"), { name: "dev", text: ".", enter: false })).toMatchObject({ kind: "ask", once: true })
  })

  test("C1: control characters in the text, history expansion and lines that change the shell for later lines ask; deny still wins over keys", async () => {
    const p = policy({ allow: ["bash"], deny: ["bash:rm"] })
    for (const text of ["npm te\tst", "\u001b[A", "ls\u0010", "!!", "!ma", "^ls^make", "fc -s make"]) {
      const d = await p.decide(T("session_send"), { name: "dev", text })
      expect(d).toMatchObject({ kind: "ask", once: true })
    }
    // alias, trap, bind, PROMPT_COMMAND, funciones y source: siempre preguntan (no una vez: se pueden recordar exactas)
    for (const text of ["alias x='make clean'", "trap 'make clean' DEBUG", `bind -x '"\\C-l": make clean'`, "PROMPT_COMMAND='make clean'", "f() { make clean; }", ". ./env.sh", "source venv/bin/activate"]) {
      const d = await p.decide(T("session_send"), { name: "dev", text })
      expect(d.kind).toBe("ask")
      expect((d as { note: string }).note).toContain("which chimp can not check")
    }
    p.mode = "auto"
    expect((await p.decide(T("session_send"), { name: "dev", text: "alias ll='ls -l'" })).kind).toBe("ask")
    // lo que se ve de la línea sigue pasando por las reglas deny aunque haya teclas que chimp no ve
    expect(await p.decide(T("session_send"), { name: "dev", text: "rm -rf build", keys: ["Left", "Enter"] })).toEqual({ kind: "deny", reason: 'denied by rule "bash:rm" in config.json' })
  })

  test("planSend and staleView: what runs, what stays typed, when the folder is lost, and what makes a decision stale", () => {
    expect(planSend("", { text: "ls\nnpm te", keys: [], enter: false })).toMatchObject({ line: "ls\nnpm te", submits: true, after: "npm te", unseen: null, moves: false })
    expect(planSend("np", { text: "m test", keys: ["C-c"], enter: true })).toMatchObject({ unseen: "Enter on an empty line answers whatever the program in the window is asking", after: "" })
    expect(planSend("", { text: "cd /", keys: [], enter: true })).toMatchObject({ line: "cd /", moves: true, after: "" })
    expect(planSend("", { text: "", keys: ["Up", "Enter"], enter: false })).toMatchObject({ moves: true, after: "" })
    expect(planSend("x", { text: "", keys: ["C-d"], enter: false })).toMatchObject({ line: "", unseen: null, after: null })
    expect(planSend("", { text: "", keys: ["C-z", "C-l"], enter: false })).toMatchObject({ line: "", unseen: null, after: "" })
    // un REPL: la línea se evalúa como bash (casi siempre pregunta)
    expect(planSend("", { text: "print(1 != 2)", keys: [], enter: true })).toMatchObject({ line: "print(1 != 2)", unseen: null, hooks: null })
    const v: SessionView = { pid: 5, jailed: true, cwd: "/p", pending: "", agent: true }
    expect(staleView(v, v)).toBeNull()
    expect(staleView(v, undefined)).toBeNull()
    expect(staleView(v, { ...v, pid: 6 })).toBe("it was started again")
    expect(staleView(v, { ...v, jailed: false })).toBe("it now runs outside the sandbox")
    expect(staleView(v, { ...v, cwd: null })).toBe("its folder is no longer known")
    expect(staleView(v, { ...v, pending: "r" })).toBe("what is typed in it changed")
    expect(staleView(v, { ...v, agent: false })).toBe("it is no longer one the model started in this run")
    // lo que la decisión no dio por sabido no cuenta
    expect(staleView({ ...v, jailed: false, cwd: null, pending: null, pid: null }, { ...v, pending: "zz" })).toBeNull()
  })

  test("I1: text runs in the session's starting folder: outside the project, prefix rules do not apply and auto asks; an unknown folder asks", async () => {
    const p = policy({ allow: ["bash:rm"] })
    p.views.set("root", { pid: 9, jailed: true, cwd: "/", pending: "", agent: true })
    // dentro de la carpeta de trabajo, la regla de prefijo vale; en una ventana que arrancó en / no
    expect((await p.decide(T("session_send"), { name: "dev", text: "rm -rf etc-copy" })).kind).toBe("allow")
    expect(await p.decide(T("session_send"), { name: "root", text: "rm -rf etc-copy" })).toMatchObject({ kind: "ask", rule: "bash:rm" })
    p.mode = "auto"
    const d = await p.decide(T("session_send"), { name: "root", text: "rm -rf etc-copy" })
    expect(d.kind).toBe("ask")
    expect((d as { note: string }).note).toContain("/ is outside the project")
    // la carpeta ya no se sabe (un cd antes): auto pregunta y la regla de prefijo no vale
    p.views.set("moved", { pid: 9, jailed: true, cwd: null, pending: "", agent: true })
    const m = await p.decide(T("session_send"), { name: "moved", text: "npm test" })
    expect(m).toMatchObject({ kind: "ask", note: `Still asks in auto mode: ${UNKNOWN_SESSION_DIR}.` })
    p.mode = "ask"
    expect(await p.decide(T("session_send"), { name: "moved", text: "rm -rf x" })).toMatchObject({ kind: "ask", rule: "bash:rm" })
  })

  test("M1: the decision carries what the policy knew of the window (also an approved question)", async () => {
    const p = policy({ allow: ["bash:npm"] })
    const d = await p.decide(T("session_send"), { name: "dev", text: "npm test" })
    expect(runOptionsFor(d)).toEqual({ session: { pid: 100, jailed: true, cwd: p.wd, pending: "", agent: true } })
    expect(runOptionsFor(await p.decide(T("session_send"), { name: "dev", text: "make" }))).toMatchObject({ session: { pid: 100 } })
    expect(runOptionsFor(await p.decide(T("session_start"), { name: "dev", command: "make" }))).toEqual({})
  })

  test("with the sandbox: sandbox: false and text for a session outside it (or unknown) always ask once, over any allow rule and in auto", async () => {
    const jailed = new Map<string, boolean>([["in", true], ["out", false]])
    const p = policy({ sandboxed: true, allow: ["bash"], jailed: (n) => jailed.get(n) })
    expect(await p.decide(T("session_start"), { name: "x", command: "npm run dev", sandbox: false })).toEqual({ kind: "ask", rule: "bash=npm run dev", note: OUTSIDE_SANDBOX_NOTE, once: true })
    expect(await p.decide(T("session_send"), { name: "out", text: "ls" })).toMatchObject({ kind: "ask", rule: "bash=ls", note: OUTSIDE_SESSION_NOTE, once: true })
    // de una que no se conoce tampoco se sabe qué tiene escrito
    expect(await p.decide(T("session_send"), { name: "nobody", text: "ls" })).toEqual({
      kind: "ask",
      rule: "bash=ls",
      note: `${OUTSIDE_SESSION_NOTE}\n${unseenNote("text typed over a line chimp can not see (send C-c first to clear it)")}`,
      once: true,
    })
    // en la jaula: la regla "bash" la permite
    expect((await p.decide(T("session_send"), { name: "in", text: "ls" })).kind).toBe("allow")
    expect((await p.decide(T("session_start"), { name: "x", command: "npm run dev" })).kind).toBe("allow")
    p.mode = "auto"
    const auto = await p.decide(T("session_send"), { name: "out", text: "ls" })
    expect(auto).toMatchObject({ kind: "ask", once: true })
    expect((auto as { note: string }).note).toContain("outside the sandbox")
    // sin jaula, sandbox: false no cambia nada (como bash)
    const plain = policy({ sandboxed: false, jailed: () => false })
    expect(await plain.decide(T("session_send"), { name: "out", text: "npm test" })).toMatchObject({ kind: "ask", rule: "bash:npm test" })
  })

  test("modes: edits still asks; auto allows inside the project but keeps the bash rails", async () => {
    const p = policy()
    p.mode = "edits"
    expect((await p.decide(T("session_start"), { name: "dev", command: "npm run dev" })).kind).toBe("ask")
    p.mode = "auto"
    expect((await p.decide(T("session_start"), { name: "dev", command: "npm run dev" })).kind).toBe("allow")
    expect((await p.decide(T("session_send"), { name: "dev", text: "npm test" })).kind).toBe("allow")
    // un riel de auto (fuera del proyecto) sigue preguntando
    const out = await p.decide(T("session_start"), { name: "dev", command: "npm run dev", cwd: "/" })
    expect(out.kind).toBe("ask")
  })

  test("/permissions describes the session rules only when terminal sessions exist", () => {
    const text = policy({ sandboxed: true }).describe().join("\n")
    expect(text).toContain("terminal sessions: session_start (its command) and session_send (the line the terminal runs: what chimp typed before without Enter plus the new text")
    expect(text).toContain("Enter without text")
    expect(text).toContain('an allow rule "session_start" allows nothing')
    const cwd = dir()
    expect(new PermissionPolicy({ allow: [], deny: [] }, cwd, { protectedDirs: [join(cwd, ".cfg")] }).describe().join("\n")).not.toContain("terminal sessions")
  })

  test("with the cloud active, a session command that would show a sensitive file asks (its screen goes to the model), like bash", async () => {
    const cwd = dir()
    const g = new SensitiveReadGuard({ cwd, target: () => "p · m" })
    const call = (name: string, args: Record<string, unknown>) => ({ id: "t1", tool: T(name), name, args, index: 0 })
    const auto = { kind: "allow" as const, reason: "auto mode" }
    expect(await g.check(call("session_start", { name: "x", command: "cat .env" }), auto)).toMatchObject({ kind: "ask", rule: "bash=cat .env" })
    expect(await g.check(call("session_send", { name: "x", text: "cat .env" }), auto)).toMatchObject({ kind: "ask", rule: "bash=cat .env" })
    expect(await g.check(call("session_send", { name: "x", keys: ["C-c"] }), auto)).toBeUndefined()
    expect(await new SensitiveReadGuard({ cwd, target: () => null }).check(call("session_start", { name: "x", command: "cat .env" }), auto)).toBeUndefined()
    // la línea armada en partes (`cat .e` sin Enter y luego `nv`) también: la guarda ve la línea que corre
    const p = policy()
    p.views.set("x", { pid: 1, jailed: true, cwd: p.wd, pending: "cat .e", agent: true })
    const g2 = new SensitiveReadGuard({ cwd: p.wd, target: () => "p · m", sessionLine: (a) => p.sessionLine(a) })
    expect(await g2.check(call("session_send", { name: "x", text: "nv" }), auto)).toMatchObject({ kind: "ask", rule: "bash=cat .env" })
  })

  test("plan mode: session_read only; explore subagents get session_read only", async () => {
    const cwd = dir()
    const g = new PlanModeGuard({ mode: () => "plan", cwd, project: cwd })
    const call = (name: string, args: Record<string, unknown>) => ({ id: "t1", tool: T(name), name, args, index: 0 })
    const allow = { kind: "allow" as const, reason: "x" }
    expect(await g.check(call("session_read", { name: "dev" }), allow)).toBeUndefined()
    for (const [n, a] of [["session_start", { name: "dev", command: "npm run dev" }], ["session_send", { name: "dev", keys: ["C-c"] }], ["session_stop", { name: "dev" }]] as const)
      expect(await g.check(call(n, a), allow)).toEqual({ kind: "deny", output: "Error: plan mode: not allowed; describe the change in the plan instead." })
    expect(EXPLORE_TOOLS).toContain("session_read")
    for (const n of ["session_start", "session_send", "session_stop"]) expect(EXPLORE_TOOLS).not.toContain(n)
  })
})

describe("the tools without tmux, the status row and the commands", () => {
  test("not available: a clear error; the specs; the summary of each call", async () => {
    const ctx = { cwd: realpathSync(tempDir()), signal: new AbortController().signal, maxOutputChars: 20000, bashTimeoutMs: 120000 }
    for (const [n, a] of [["session_start", { name: "dev", command: "x" }], ["session_send", { name: "dev", text: "x" }], ["session_read", {}], ["session_stop", { name: "dev" }]] as const)
      expect(await registry.run(n, a, ctx)).toEqual({ ok: false, output: "Error: terminal sessions are not available here" })
    expect(T("session_start").summary({ name: "dev", command: "npm run dev\nmore" })).toBe("dev ❯ npm run dev")
    expect(T("session_send").summary({ name: "dev", text: "q", keys: ["Enter"] })).toBe("dev ← q Enter")
    expect(T("session_read").summary({})).toBe("list")
    expect(T("session_start").kind).toBe("exec")
    expect(T("session_read").kind).toBe("read")
    // el prompt de la nube las nombra solo si están
    expect(systemPrompt({ kind: "cloud", provider: "p", model: "m", tools: ["bash", "session_start"] })).toContain("start a terminal session with session_start")
    expect(systemPrompt({ kind: "cloud", provider: "p", model: "m", tools: ["bash"] })).not.toContain("session_start")
  })

  test("the status row label and its state; the table; /sessions in /help", () => {
    expect(sessionsLabel(undefined)).toBe("")
    expect(sessionsLabel({ count: 0, ports: [] })).toBe("")
    expect(sessionsLabel({ count: 1, ports: [] })).toBe("⧉ 1 session")
    expect(sessionsLabel({ count: 2, ports: [5173, 8080] })).toBe("⧉ 2 sessions · :5173 :8080")
    const s0 = initialState({ cwd: "/p", model: "m", theme: "tokyo-night", think: false, expectedLoadMs: 1, now: 0 })
    expect(s0.sessions).toEqual({ count: 0, ports: [] })
    const s1 = reduce(s0, { type: "sessions", count: 2, ports: [5173] })
    expect(s1.sessions).toEqual({ count: 2, ports: [5173] })
    expect(reduce(s1, { type: "sessions", count: 2, ports: [5173] })).toBe(s1)
    const now = 1_000_000
    const w = { name: "dev", command: "npm run dev", alive: true, exitCode: null, startedAt: now - 65_000, panePid: 10, ports: [5173], own: true, jailed: true }
    const rows = sessionTable([w, { ...w, name: "test", alive: false, exitCode: 3, ports: [], jailed: false }, { ...w, name: "bash", own: false, jailed: false, ports: [], command: "bash" }], now)
    expect(rows[0]).toMatch(/name\s+status\s+uptime\s+ports\s+command/)
    expect(rows[1]).toMatch(/dev\s+running\s+1m05s\s+:5173\s+npm run dev$/)
    expect(rows[2]).toMatch(/test\s+exit 3\s+-\s+-\s+npm run dev {2}\[outside the sandbox\]$/)
    expect(rows[3]).toContain("[not started by chimp: listed only]")
    expect(sessionState({ ...w, alive: false, exitCode: null, signal: 15 })).toBe("signal 15")
    // tmux todavía no recogió el código
    expect(sessionState({ ...w, alive: false, exitCode: null })).toBe("exited")
    expect(portsText([])).toBe("-")
    expect(COMMANDS.find((c) => c.name === "sessions")?.args).toBe("[new <name> <command> | kill <name>|all]")
    expect(helpText()).toContain("/resume list shows the saved ones")
  })
})

describe("the jail guards the tmux server (state folder replaced, socket not hidden)", () => {
  test("a state folder deleted and created again while the jail is up: terminal sessions refuse; a socket folder outside the hidden ones too", () => {
    const { root, state, stateDir } = stateRoot()
    const project = realpathSync(tempDir())
    const home = join(root, "home")
    mkdirSync(home, { recursive: true })
    const j = new BashJail({
      settings: AUTO,
      project,
      cwd: project,
      home,
      env: {},
      uid: UID,
      tmpBase: tempDir("chimp-sbx-base-"),
      configDir: join(home, ".config", "chimp"),
      hidden: [state],
      notice: () => {},
      noSeed: true,
      probe: () => ({ ok: true, bin: "/usr/bin/bwrap" }),
      probePlan: (_p, bin) => ({ ok: true, bin }),
      version: () => "bubblewrap 0.9.0",
    })
    try {
      expect(j.start().kind).toBe("jailed")
      expect(existsSync(state)).toBe(true)
      expect(j.stateMoved()).toBeNull()
      const mk = (dir: string) => new TerminalSessions({ settings: { enabled: "auto", autoSplit: true, max: 8, splitSize: 0.45 }, bin: TMUX ?? "/usr/bin/tmux", stateDir: dir, env: { PATH: "/usr/bin:/bin" }, project: () => project, jail: () => j })
      expect(mk(stateDir).server().socket.startsWith(stateDir)).toBe(true)
      // una carpeta de sockets que la jaula no tapa
      expect(() => mk(join(root, "elsewhere")).server()).toThrow("is not hidden from the sandbox")
      // borrada y creada otra vez (solo la carpeta temporal de esta prueba)
      rmSync(state, { recursive: true, force: true })
      mkdirSync(state, { mode: 0o700 })
      expect(j.stateMoved()).toBe(state)
      expect(() => mk(stateDir).server()).toThrow(`chimp's state folder ${state} was deleted or replaced while chimp was running`)
      // sin jaula activa no hay nada que esquivar
      const off = new TerminalSessions({ settings: { enabled: "auto", autoSplit: true, max: 8, splitSize: 0.45 }, bin: "/usr/bin/tmux", stateDir, env: {}, project: () => project, jail: () => null })
      expect(off.server().socket.startsWith(stateDir)).toBe(true)
    } finally {
      j.dispose()
    }
  })

  test("M4: a tmux inside the project never runs: checkTmux avoids the guessed root (a parent with .git), server() the resolved one", () => {
    const project = realpathSync(tempDir())
    mkdirSync(join(project, ".git"))
    const bin = join(project, "sub", "bin")
    mkdirSync(bin, { recursive: true })
    expect(projectRootGuess(join(project, "sub"))).toBe(project)
    expect(projectRootGuess(project)).toBe(project)
    const fake = join(bin, "tmux")
    writeFileSync(fake, "#!/bin/sh\necho 'tmux 3.4'\n", { mode: 0o755 })
    const c = checkTmux({ enabled: "auto" }, { path: bin, avoid: [join(project, "sub"), projectRootGuess(join(project, "sub"))] })
    expect(c.ok ? c.bin : null).not.toBe(fake)
    const t = new TerminalSessions({ settings: { enabled: "auto", autoSplit: true, max: 8, splitSize: 0.45 }, bin: fake, stateDir: join(stateRoot().stateDir), env: {}, project: () => project, jail: () => null })
    expect(() => t.server()).toThrow(`${fake} is inside the project; terminal sessions only use a tmux installed outside it`)
  })
})

describe.skipIf(!OK)("the session tools on a real tmux (no controller)", () => {
  test("what was typed without Enter follows the window; M1: nothing is sent or stopped when the window changed since the decision; M2: the list is redacted; a cd forgets the folder (also for a later run)", async () => {
    const { stateDir } = stateRoot()
    const project = realpathSync(tempDir())
    const settings = { enabled: "auto" as const, autoSplit: true, max: 8, splitSize: 0.45 }
    const env = { PATH: "/usr/bin:/bin", HOME: project, LANG: "C.UTF-8" }
    const m = new TerminalSessions({ settings, bin: TMUX!, stateDir, env, project: () => project, jail: () => null })
    sockets.add(m.socket)
    // armada en partes: nunca una llave entera en el código
    const fake = "gh" + "p_" + "y".repeat(36)
    const reg = new ToolRegistry(makeSessionTools({ sessions: () => m, startWaitMs: 300, sendWaitMs: 100 }))
    const ctx = { cwd: project, signal: new AbortController().signal, maxOutputChars: 20000, bashTimeoutMs: 120000 }
    const started = await reg.run("session_start", { name: "dev", command: `true ${fake}; exec bash --norc --noprofile` }, ctx)
    expect(started.ok).toBe(true)
    expect(m.view("dev")).toMatchObject({ jailed: false, cwd: project, pending: "", agent: true })
    // M2: la lista va sin llaves (el comando de la fila llevaba una)
    const list = await reg.run("session_read", {}, ctx)
    expect(list.output).not.toContain(fake)
    expect(list.output).toContain("[REDACTED:github]")
    // lo escrito sin Enter queda como el pendiente de la ventana
    expect((await reg.run("session_send", { name: "dev", text: "ech", enter: false }, ctx, { session: m.view("dev")! })).ok).toBe(true)
    expect(m.view("dev")!.pending).toBe("ech")
    const before = m.view("dev")!
    // M1: la decisión suponía otra cosa (en la jaula, otro pendiente, otro pid): no se escribe nada
    for (const [assumed, why] of [
      [{ ...before, jailed: true }, "it now runs outside the sandbox"],
      [{ ...before, pending: "" }, "what is typed in it changed"],
      [{ ...before, pid: 1 }, "it was started again"],
    ] as const) {
      const r = await reg.run("session_send", { name: "dev", text: "o nope" }, ctx, { session: assumed })
      expect(r).toEqual({ ok: false, output: `Error: the terminal session "dev" changed since this was decided (${why}); nothing was sent: send it again to be asked` })
    }
    expect(m.view("dev")!.pending).toBe("ech")
    expect(await m.capture("dev", 5)).not.toContain("nope")
    // la línea completa corre: `ech` + `o typed-$((2+3))`
    await reg.run("session_send", { name: "dev", text: "o typed-$((2+3))" }, ctx, { session: m.view("dev")! })
    for (let i = 0; i < 30 && !(await m.capture("dev", 20)).includes("typed-5"); i++) await Bun.sleep(50)
    expect(await m.capture("dev", 20)).toContain("typed-5")
    expect(m.view("dev")!.pending).toBe("")
    // un cd: la carpeta deja de saberse, también para otra corrida de chimp (@chimp_cwd vacía)
    await reg.run("session_send", { name: "dev", text: "cd /" }, ctx, { session: m.view("dev")! })
    expect(m.view("dev")!.cwd).toBeNull()
    const later = new TerminalSessions({ settings, bin: TMUX!, stateDir, env, project: () => project, jail: () => null })
    await later.list()
    expect(later.view("dev")).toMatchObject({ cwd: null, pending: null, agent: false })
    // detener: la decisión suponía otro pid → no se detiene
    const stop = await reg.run("session_stop", { name: "dev" }, ctx, { session: { ...m.view("dev")!, pid: 1 } })
    expect(stop.output).toContain("nothing was stopped: stop it again to be asked")
    expect((await m.list()).map((w) => [w.name, w.alive])).toEqual([["dev", true]])
    expect((await reg.run("session_stop", { name: "dev" }, ctx, { session: m.view("dev")! })).ok).toBe(true)
  })
})

describe.skipIf(!OK)("through the controller, with tmux for real", () => {
  const term = (stateDir: string) => ({ stateDir, tmuxBin: TMUX!, pollMs: 0, startWaitMs: 300, sendWaitMs: 300 })

  test("the model starts a session, types into it, reads it (redacted), lists and stops it; the status row shows it", async () => {
    const { stateDir } = stateRoot()
    // armada en partes: nunca una llave entera en el código
    const fake = "gh" + "p_" + "x".repeat(36)
    const u = await startUi({
      skipPermissions: true,
      terminal: term(stateDir),
      height: 50,
      responses: [
        reply({ calls: [{ name: "session_start", arguments: { name: "dev", command: "echo started-$((6*7)); exec cat" } }] }),
        reply({ calls: [{ name: "session_send", arguments: { name: "dev", text: "ping-1" } }] }),
        reply({ calls: [{ name: "session_send", arguments: { name: "dev", text: `token ${fake}` } }] }),
        reply({ calls: [{ name: "session_read", arguments: { name: "dev", lines: 50 } }] }),
        reply({ calls: [{ name: "session_read", arguments: {} }] }),
        reply({ text: "Half." }),
        reply({ calls: [{ name: "session_stop", arguments: { name: "dev" } }] }),
        reply({ text: "Done." }),
      ],
    })
    sockets.add(u.controller.terminal!.socket)
    try {
      await u.ready()
      // las cuatro no caben en el preámbulo local (1,500 tokens): solo la nube las ve
      const reg = (u.controller as unknown as { tools: ToolRegistry }).tools
      const names = ["session_start", "session_send", "session_read", "session_stop"]
      for (const n of names) expect(reg.specs().map((s) => s.name)).not.toContain(n)
      for (const n of names) expect(reg.specs("full", { cloud: true }).map((s) => s.name)).toContain(n)
      u.controller.submit("go")
      let f = await answered(u, "Half.")
      const outs = toolOutputs(u)
      expect(outs[0]).toContain('Terminal session "dev" started (pid')
      expect(outs[0]).toContain("started-42")
      expect(outs[0]).toContain("Read it with session_read")
      expect(outs[1]).toContain('Sent to "dev".')
      expect(outs[1]).toContain("ping-1")
      expect(outs[3]).toMatch(/^"dev": running for \d+s/)
      expect(outs[3]).toContain("ping-1")
      for (const o of outs) expect(o).not.toContain(fake)
      expect(outs[3]).toContain("[REDACTED:github]")
      expect(outs[4]).toMatch(/Terminal sessions \(1 running\):\n {2}name\s+status/)
      expect(outs[4]).toMatch(/dev\s+running/)
      // la fila de estado (en reposo): ⧉ 1 session
      expect(u.store.getState().sessions.count).toBe(1)
      expect(f).toContain("⧉ 1 session")
      u.controller.submit("go on")
      f = await answered(u)
      expect(toolOutputs(u)[5]).toBe('Terminal session "dev" stopped.')
      expect(await u.controller.terminal!.list()).toEqual([])
      expect(u.store.getState().sessions).toEqual({ count: 0, ports: [] })
      expect(f).not.toMatch(/⧉ \d+ session/)
    } finally {
      await u.close()
    }
  })

  test("deny and ask: a bash: deny rule stops session_start and session_send text; keys only do not ask; a name in use errors", async () => {
    const { stateDir } = stateRoot()
    const dir = realpathSync(tempDir())
    writeFileSync(join(dir, "README.md"), "# demo\n")
    const u = await startUi({
      dir,
      config: { permissions: { allow: [], deny: ["bash:rm"] } },
      terminal: term(stateDir),
      height: 50,
      responses: [
        reply({ calls: [{ name: "session_start", arguments: { name: "x", command: "rm -rf build" } }] }),
        reply({ calls: [{ name: "session_start", arguments: { name: "dev", command: "exec cat" } }] }),
        reply({ calls: [{ name: "session_send", arguments: { name: "dev", text: "rm -rf build" } }] }),
        reply({ calls: [{ name: "session_send", arguments: { name: "dev", text: "hello-there" } }] }),
        reply({ calls: [{ name: "session_start", arguments: { name: "dev", command: "exec cat" } }] }),
        reply({ calls: [{ name: "session_send", arguments: { name: "dev", keys: ["C-d"] } }] }),
        reply({ calls: [{ name: "session_read", arguments: {} }] }),
        reply({ text: "Done." }),
      ],
    })
    sockets.add(u.controller.terminal!.socket)
    const a = autoAnswer(u)
    try {
      await u.ready()
      u.controller.submit("go")
      await answered(u)
      const outs = toolOutputs(u)
      expect(outs[0]).toContain('denied by rule "bash:rm" in config.json')
      expect(outs[1]).toContain('Terminal session "dev" started')
      expect(outs[2]).toContain('denied by rule "bash:rm" in config.json')
      expect(outs[3]).toContain("hello-there")
      expect(outs[4]).toContain('a terminal session named "dev" is already running; pick another name or stop it first')
      expect(outs[5]).toContain('Sent to "dev".')
      // cat terminó con C-d: la ventana se queda con su código
      expect(outs[6]).toMatch(/dev\s+exit(ed| 0)\s/)
      // preguntó solo el arranque, el texto y el segundo arranque (las teclas no; los negados tampoco)
      expect(a.asked.map((p) => [p.tool, p.rule])).toEqual([
        ["session_start", "bash=exec cat"],
        ["session_send", "bash:hello-there"],
        ["session_start", "bash=exec cat"],
      ])
    } finally {
      a.off()
      await u.close()
    }
  })

  test("plan mode: session_start, session_send and session_stop are denied; session_read lists", async () => {
    const { stateDir } = stateRoot()
    const u = await startUi({
      terminal: term(stateDir),
      height: 50,
      responses: [
        reply({ calls: [{ name: "session_start", arguments: { name: "dev", command: "exec cat" } }] }),
        reply({ calls: [{ name: "session_read", arguments: {} }] }),
        reply({ calls: [{ name: "session_stop", arguments: { name: "dev" } }] }),
        reply({ text: "Done." }),
      ],
    })
    sockets.add(u.controller.terminal!.socket)
    const a = autoAnswer(u)
    try {
      await u.ready()
      u.controller.submit("/plan")
      u.controller.submit("go")
      await answered(u)
      const outs = toolOutputs(u)
      expect(outs[0]).toContain("plan mode: not allowed")
      expect(outs[1]).toBe("No terminal sessions in this project. Start one with session_start.")
      expect(outs[2]).toContain("plan mode: not allowed")
      expect(a.asked).toEqual([])
      expect(existsSync(u.controller.terminal!.socket)).toBe(false)
    } finally {
      a.off()
      await u.close()
    }
  })

  test("startup notice with sessions still running (made by an earlier chimp), the status row, /sessions, /sessions kill, /sessions new and /resume list", async () => {
    const { stateDir } = stateRoot()
    const dir = realpathSync(tempDir())
    writeFileSync(join(dir, "README.md"), "# demo\n")
    // "una corrida anterior": el mismo servidor del proyecto con dos ventanas de chimp (una viva, una que terminó)
    const before = new TermServer({ project: dir, stateDir, conf: TMUX_CONF, env: tmuxServerEnv({ PATH: "/usr/bin:/bin", HOME: dir, LANG: "C.UTF-8" }), tmuxBin: TMUX! })
    sockets.add(before.socket)
    await before.start("dev", () => ({ argv: `exec /bin/sh -c ${shQuote("echo up; exec sleep 60")}`, jailed: false }), dir, "sleep 60")
    await before.start("test", () => ({ argv: `exec /bin/sh -c ${shQuote("exit 3")}`, jailed: false }), dir, "npm test")
    for (let i = 0; i < 50 && (await before.list()).find((w) => w.name === "test")?.alive; i++) await Bun.sleep(40)
    const u = await startUi({ dir, terminal: { ...term(stateDir), pollMs: 100 }, height: 50, responses: [] })
    const a = autoAnswer(u)
    try {
      await u.ready()
      await u.controller.sessionsStarting
      let f = await u.until((x) => x.includes("1 terminal session still running (dev) — /sessions; ended: test"), "startup notice")
      f = await u.until((x) => x.includes("⧉ 1 session"), "status row")
      // una ventana hecha a mano en el servidor de chimp (no la creó chimp): se lista, no se toca
      const raw = (...args: string[]) => Bun.spawnSync([TMUX!, "-S", before.socket, ...args], { env: { PATH: "/usr/bin:/bin" }, stdout: "ignore", stderr: "ignore" }).exitCode
      expect(raw("new-window", "-d", "-t", "=chimp:", "-n", "mine", "sleep 60")).toBe(0)
      u.controller.submit("/sessions")
      f = await u.until((x) => x.includes("Terminal sessions of this project (1 running"), "list")
      expect(f).toMatch(/dev\s+running/)
      expect(f).toMatch(/test\s+exit 3/)
      expect(f).toMatch(/mine\s+running.*\[not started by chimp: listed only\]/)
      expect(infos(u)).toContain("attach-session -t =chimp")
      u.controller.submit("/sessions new mine echo hi")
      await u.until((x) => x.includes("close that tmux window or pick another name"), "foreign name")
      u.controller.submit("/sessions kill nope")
      await u.until((x) => x.includes('no terminal session named "nope"'), "kill unknown")
      u.controller.submit("/sessions kill all")
      await u.until((x) => x.includes("Stopped terminal sessions: dev, test."), "kill all")
      // la ajena se quedó; se cierra a mano
      expect((await u.controller.terminal!.list()).map((w) => [w.name, w.own])).toEqual([["mine", false]])
      expect(raw("kill-window", "-t", "=chimp:mine")).toBe(0)
      await u.controller.terminal!.refresh()
      await u.until((x) => !/⧉ \d+ session/.test(x), "status row cleared")
      // sin ventanas, el servidor se apaga solo (exit-empty; tmux deja el archivo del socket)
      for (let i = 0; i < 50 && (await before.alive()); i++) await Bun.sleep(40)
      expect(await before.alive()).toBe(false)
      expect(u.controller.terminal!.windows).toBe(0)
      // /sessions new: la misma política (pregunta con la nota del usuario como autor)
      u.controller.submit("/sessions new web echo web-$((1+1)); exec cat")
      await u.until((x) => x.includes('Terminal session "web" started'), "new")
      // dos diálogos: el de "mine" (que después falló) y este
      expect(a.asked).toHaveLength(2)
      expect(a.asked[1]).toMatchObject({ tool: "session_start", rule: "bash=echo web-$((1+1)); exec cat" })
      expect(a.asked[1]!.note).toContain("requested by you with /sessions new")
      const w = (await u.controller.terminal!.list()).find((x) => x.name === "web")!
      expect(w).toMatchObject({ own: true, alive: true, jailed: false, command: "echo web-$((1+1)); exec cat" })
      expect(await u.controller.terminal!.capture("web", 10)).toContain("web-2")
      u.controller.submit("/sessions new Bad! x")
      await u.until((x) => x.includes('Invalid session name "Bad!"'), "bad name")
      u.controller.submit("/sessions kill web")
      await u.until((x) => x.includes("Stopped terminal session: web."), "kill one")
      u.controller.submit("/resume list")
      await u.until((x) => x.includes("No saved sessions for"), "saved conversations")
      u.controller.submit("/sessions bogus")
      await u.until((x) => x.includes('Unknown argument "bogus"'), "unknown")
    } finally {
      a.off()
      await u.close()
    }
  })

  test("without the terminal option (or with tmux missing) /sessions lists the saved conversations and the tools are not offered", async () => {
    const u = await startUi({ terminal: { stateDir: stateRoot().stateDir, tmuxBin: null, pollMs: 0 }, config: { sessions: { enabled: true, autoSplit: true, max: 8, splitSize: 0.45 } }, height: 50, responses: [] })
    try {
      await u.ready()
      expect(u.controller.terminal).toBeNull()
      let f = await u.until((x) => x.includes("sessions.enabled is true, but terminal sessions are not available: tmux is not installed"), "warning")
      u.controller.submit("/sessions")
      f = await u.until((x) => x.includes("No saved sessions for"), "saved")
      expect(f).toContain("Terminal sessions are not available: tmux is not installed")
      u.controller.submit("/sessions new dev x")
      await u.until((x) => x.includes("/sessions lists the saved conversations."), "not available")
    } finally {
      await u.close()
    }
  })

  test.skipIf(!BWRAP)("bypass with the sandbox: sandbox: false and text for that session run without a dialog, marked ⚠ and noted in the transcript", async () => {
    const { root, state, stateDir } = stateRoot()
    const home = join(root, "home")
    mkdirSync(home, { recursive: true })
    const u = await startUi({
      skipPermissions: true,
      sandbox: { home, env: {}, uid: UID, tmpBase: tempDir("chimp-sbx-base-"), configDir: join(home, ".config", "chimp"), hidden: [state] },
      terminal: term(stateDir),
      height: 50,
      responses: [
        reply({ calls: [{ name: "session_start", arguments: { name: "out", command: "echo out-ok; exec cat", sandbox: false } }] }),
        reply({ calls: [{ name: "session_send", arguments: { name: "out", text: "typed-out" } }] }),
        reply({ text: "Done." }),
      ],
    })
    sockets.add(u.controller.terminal!.socket)
    let dialogs = 0
    const off = u.store.subscribe(() => {
      if (u.store.getState().permission !== null) dialogs++
    })
    try {
      await u.ready()
      u.controller.submit("go")
      const f = await answered(u)
      expect(dialogs).toBe(0)
      expect(toolOutputs(u)[0]).toContain("out-ok")
      expect(toolOutputs(u)[1]).toContain("typed-out")
      expect(f).toContain("⚠ outside the sandbox")
      expect(infos(u)).toContain("ran outside the sandbox: echo out-ok; exec cat")
      expect(infos(u)).toContain("ran outside the sandbox: typed-out")
    } finally {
      off()
      await u.close()
    }
  })

  test.skipIf(!BWRAP)("with the real sandbox: a window runs jailed (marked), sandbox: false asks once and is marked outside; text for it asks once too", async () => {
    const { root, state, stateDir } = stateRoot()
    const home = join(root, "home")
    mkdirSync(join(home, ".ssh"), { recursive: true })
    writeFileSync(join(home, ".ssh", "id_test"), "FAKE-KEY")
    const dir = realpathSync(tempDir())
    writeFileSync(join(dir, "README.md"), "# demo\n")
    const u = await startUi({
      dir,
      sandbox: { home, env: {}, uid: UID, tmpBase: tempDir("chimp-sbx-base-"), configDir: join(home, ".config", "chimp"), hidden: [state] },
      terminal: term(stateDir),
      height: 50,
      responses: [
        reply({ calls: [{ name: "session_start", arguments: { name: "in", command: `touch ${shQuote(join(home, "escaped"))} 2>&1; ls ${shQuote(join(home, ".ssh"))} 2>&1; echo in-done; exec cat` } }] }),
        reply({ calls: [{ name: "session_send", arguments: { name: "in", text: "inside-text" } }] }),
        reply({ calls: [{ name: "session_start", arguments: { name: "out", command: "echo out-done; exec cat", sandbox: false } }] }),
        reply({ calls: [{ name: "session_send", arguments: { name: "out", text: "outside-text" } }] }),
        reply({ calls: [{ name: "session_send", arguments: { name: "out", keys: ["C-c"] } }] }),
        reply({ text: "Done." }),
      ],
    })
    sockets.add(u.controller.terminal!.socket)
    const a = autoAnswer(u)
    try {
      await u.ready()
      expect(u.controller.jail?.status().kind).toBe("jailed")
      u.controller.submit("go")
      const f = await answered(u)
      const outs = toolOutputs(u)
      expect(outs[0]).toContain('Terminal session "in" started in the sandbox')
      expect(outs[0]).toContain("in-done")
      expect(outs[0]).not.toContain("id_test")
      expect(existsSync(join(home, "escaped"))).toBe(false)
      expect(outs[2]).toContain('Terminal session "out" started outside the sandbox')
      expect(f).toContain("⚠ outside the sandbox")
      expect(a.asked.map((p) => [p.tool, p.rule, p.once === true])).toEqual([
        ["session_start", "bash=touch " + shQuote(join(home, "escaped")) + " 2>&1; ls " + shQuote(join(home, ".ssh")) + " 2>&1; echo in-done; exec cat", false],
        ["session_send", "bash:inside-text", false],
        ["session_start", "bash=echo out-done; exec cat", true],
        ["session_send", "bash=outside-text", true],
      ])
      expect(a.asked[2]!.note).toContain(OUTSIDE_SANDBOX_NOTE)
      expect(a.asked[3]!.note!.startsWith(OUTSIDE_SESSION_NOTE)).toBe(true)
      const ws = await u.controller.terminal!.list()
      expect(ws.map((w) => [w.name, w.jailed])).toEqual([
        ["in", true],
        ["out", false],
      ])
      // /permissions dice las reglas de las sesiones
      u.controller.submit("/permissions")
      await u.until((x) => x.includes("terminal sessions: session_start (its command)"), "permissions")
      expect(readFileSync(join(home, ".ssh", "id_test"), "utf8")).toBe("FAKE-KEY")
    } finally {
      a.off()
      await u.close()
    }
  })

  test("C1 through the controller: `r` + `m -rf build` is denied, editing keys ask once, the model's own session stops without asking, one made with /sessions new asks; M2: /sessions is redacted", async () => {
    const { stateDir } = stateRoot()
    const dir = realpathSync(tempDir())
    mkdirSync(join(dir, "build"))
    writeFileSync(join(dir, "build", "keep.txt"), "keep\n")
    const fake = "gh" + "p_" + "z".repeat(36)
    const u = await startUi({
      dir,
      config: { permissions: { allow: ["bash"], deny: ["bash:rm"] } },
      terminal: term(stateDir),
      height: 50,
      responses: [
        reply({ calls: [{ name: "session_start", arguments: { name: "dev", command: "exec bash --norc --noprofile" } }] }),
        reply({ calls: [{ name: "session_send", arguments: { name: "dev", text: "r", enter: false } }] }),
        reply({ calls: [{ name: "session_send", arguments: { name: "dev", text: "m -rf build" } }] }),
        reply({ calls: [{ name: "session_send", arguments: { name: "dev", keys: ["BSpace", "Enter"] } }] }),
        reply({ calls: [{ name: "session_send", arguments: { name: "dev", keys: ["C-c"] } }] }),
        reply({ calls: [{ name: "session_stop", arguments: { name: "dev" } }] }),
        reply({ calls: [{ name: "session_stop", arguments: { name: "db" } }] }),
        reply({ text: "Done." }),
      ],
    })
    sockets.add(u.controller.terminal!.socket)
    // el diálogo de las teclas: no; el de detener la del usuario: una vez
    const a = autoAnswer(u, (p) => (p.tool === "session_send" ? "deny" : "once"))
    try {
      await u.ready()
      // la del usuario (la regla "bash" la permite: sin diálogo); su comando lleva una llave
      u.controller.submit(`/sessions new db true ${fake}; exec cat`)
      await u.until((x) => x.includes('Terminal session "db" started'), "db")
      u.controller.submit("/sessions")
      await u.until((x) => x.includes("Terminal sessions of this project"), "list")
      const listing = u.store
        .getState()
        .items.map((i) => JSON.stringify(i))
        .find((s) => s.includes("Terminal sessions of this project"))!
      expect(listing).not.toContain(fake)
      expect(listing).toContain("[REDACTED:github]")
      u.controller.submit("go")
      await answered(u)
      const outs = toolOutputs(u)
      expect(outs[0]).toContain('Terminal session "dev" started')
      expect(outs[1]).toContain('Sent to "dev".')
      expect(outs[2]).toContain('denied by rule "bash:rm" in config.json')
      expect(outs[3]).toContain("the user denied this tool call")
      expect(outs[4]).toContain('Sent to "dev".')
      expect(outs[5]).toBe('Terminal session "dev" stopped.')
      expect(outs[6]).toBe('Terminal session "db" stopped.')
      // el arranque pregunta (un bash interactivo podría correr lo que una regla deny bloquea); escribir `r` no
      expect(a.asked.map((p) => [p.tool, p.once === true])).toEqual([
        ["session_start", false],
        ["session_send", true],
        ["session_stop", false],
      ])
      expect(a.asked[1]!.note).toContain("edits or re-runs a line chimp can not see: BSpace")
      expect(a.asked[2]!.note).toContain(NOT_MODEL_SESSION_NOTE)
      expect(readFileSync(join(dir, "build", "keep.txt"), "utf8")).toBe("keep\n")
    } finally {
      a.off()
      await u.close()
    }
  })
})
