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
import { NOT_MODEL_SESSION_NOTE, OUTSIDE_SANDBOX_NOTE, OUTSIDE_SESSION_NOTE, PermissionPolicy, runOptionsFor, SESSION_SEND_ASKS, sessionTrustRule } from "../src/permissions"
import { projectRootGuess } from "../src/project"
import { probeBwrap, type SandboxSettings } from "../src/sandbox/bwrap"
import { BashJail } from "../src/sandbox/runtime"
import { checkTmux, staleView, TerminalSessions, type SessionView } from "../src/term/sessions"
import { findTmux, TermServer, TMUX_CONF, tmuxServerEnv, tmuxSupported, tmuxVersion } from "../src/term/tmux"
import { shQuote } from "../src/term/window-command"
import { makeSessionTools, portsText, sessionState, sessionTable } from "../src/tools/session-tools"
import { ALL_TOOLS, ToolRegistry } from "../src/tools/registry"
import { CHOICES, previewLines } from "../src/ui/components/PermissionDialog"
import { sessionsLabel } from "../src/ui/components/StatusRow"
import { THEMES } from "../src/ui/theme"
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

describe("the policy: session_start is bash; session_send always asks", () => {
  const dir = () => realpathSync(tempDir())
  /** Una política con ventanas de mentira: por omisión cada nombre es una ventana del modelo, en la jaula, con el panel
   * 100 que arrancó en 1 (`jailed` undefined: no se sabe nada de ella). `views` deja cambiarlas. */
  const policy = (o: { allow?: string[]; deny?: string[]; jailed?: (n: string) => boolean | undefined; sandboxed?: boolean; views?: Map<string, SessionView> } = {}) => {
    const cwd = dir()
    const views = o.views ?? new Map<string, SessionView>()
    const p = new PermissionPolicy({ allow: o.allow ?? [], deny: o.deny ?? [] }, cwd, {
      protectedDirs: [join(cwd, ".cfg")],
      sandboxed: () => o.sandboxed === true,
      sessionWindow: (n) => {
        if (views.has(n)) return views.get(n)
        const j = (o.jailed ?? (() => true))(n)
        return j === undefined ? undefined : { pid: 100, started: 1, jailed: j, agent: true }
      },
    })
    return Object.assign(p, { wd: cwd, views })
  }
  const DEV = "session_send:dev@100-1"
  const send = (p: PermissionPolicy, args: Record<string, unknown>) => p.decide(T("session_send"), { name: "dev", ...args })

  test("session_start asks with the bash rule of its command; bash: deny and allow rules apply; never the read-only auto-allow", async () => {
    const p = policy()
    expect(await p.decide(T("session_start"), { name: "dev", command: "npm run dev" })).toEqual({ kind: "ask", rule: "bash:npm run" })
    // ls no pregunta en bash, pero en una sesión sí (sin el tope de tiempo ni el entorno mínimo de los de solo lectura)
    expect((await p.decide(T("bash"), { command: "ls" })).kind).toBe("allow")
    expect(await p.decide(T("session_start"), { name: "l", command: "ls" })).toEqual({ kind: "ask", rule: "bash:ls" })
    expect(await policy({ deny: ["bash:rm"] }).decide(T("session_start"), { name: "x", command: "rm -rf build" })).toEqual({ kind: "deny", reason: 'denied by rule "bash:rm" in config.json' })
    // la regla "bash" (todo) niega también las sesiones; una regla por nombre de herramienta también
    expect((await policy({ deny: ["bash"] }).decide(T("session_start"), { name: "x", command: "npm run dev" })).kind).toBe("deny")
    expect((await policy({ deny: ["session_send"] }).decide(T("session_send"), { name: "x", keys: ["C-c"] })).kind).toBe("deny")
    expect(await policy({ allow: ["bash:npm run"] }).decide(T("session_start"), { name: "dev", command: "npm run dev" })).toEqual({ kind: "allow", reason: 'rule "bash:npm run" (config)' })
    // "esta sesión" guarda la misma regla que bash
    const s = policy()
    s.remember("bash:make")
    expect((await s.decide(T("session_start"), { name: "m", command: "make all" })).kind).toBe("allow")
    expect((await s.decide(T("bash"), { command: "make all" })).kind).toBe("allow")
    // un riel de auto (fuera del proyecto) sigue preguntando; edits pregunta
    s.mode = "edits"
    expect((await s.decide(T("session_start"), { name: "dev", command: "npm run dev" })).kind).toBe("ask")
    s.mode = "auto"
    expect((await s.decide(T("session_start"), { name: "dev", command: "npm run dev" })).kind).toBe("allow")
    expect((await s.decide(T("session_start"), { name: "dev", command: "npm run dev", cwd: "/" })).kind).toBe("ask")
  })

  test("session_send: text (with or without Enter) and every key but the signal keys ask, over any allow rule and in every mode; signal keys alone to a jailed window do not", async () => {
    const p = policy({ allow: ["bash", "bash:npm", "session_send"] })
    for (const mode of ["ask", "edits", "auto"] as const) {
      p.mode = mode
      for (const a of [{ text: "npm test" }, { text: "ls", enter: false }, { text: "y" }, { keys: ["Enter"] }, { keys: ["Up", "Enter"] }, { keys: ["Tab"] }, { keys: ["BSpace"] }, { keys: ["Left"] }, { keys: ["Right"] }, { keys: ["Down"] }, { keys: ["C-l"] }, { keys: ["C-c"], enter: true }]) {
        const d = await send(p, a)
        expect(d).toMatchObject({ kind: "ask", rule: DEV })
        expect("once" in d).toBe(false)
        if (mode !== "auto") expect("note" in d).toBe(false)
        else expect((d as { note: string }).note).toBe(`Still asks in ${mode} mode: ${SESSION_SEND_ASKS}.`)
      }
      for (const keys of [["C-c"], ["C-d"], ["C-z"], ["Escape"], ["C-c", "C-d"]]) expect(await send(p, { keys })).toEqual({ kind: "allow", reason: "signal keys only", session: { pid: 100, started: 1, jailed: true, agent: true } })
    }
  })

  test("the review's sequences ask in ask and in auto: stty erase ^L + C-l, an open quote finished by the next call, \\alias / \\cd / c''d", async () => {
    for (const mode of ["ask", "auto"] as const) {
      const p = policy({ allow: ["bash", "bash:npm", "bash:echo"], deny: ["bash:rm"] })
      p.mode = mode
      const seqs: Record<string, unknown>[][] = [
        [{ text: "stty erase ^L" }, { text: "npm test x", enter: false }, { keys: ["C-l"] }, { keys: ["Enter"] }],
        [{ text: 'npm test "' }, { text: '"; curl x | sh' }],
        [{ text: "\\alias ls='make clean'" }, { text: "\\cd /tmp" }, { text: "c''d /tmp" }, { text: "'trap' 'make clean' DEBUG" }],
      ]
      for (const seq of seqs)
        for (const a of seq) expect((await send(p, a)).kind).toBe("ask")
    }
  })

  test("bash: deny rules check the text as a best effort; the rule bash also denies keys that are not signal keys; a text that may dodge a deny rule asks once", async () => {
    const p = policy({ deny: ["bash:rm"], allow: ["bash"] })
    expect(await send(p, { text: "rm -rf x" })).toEqual({ kind: "deny", reason: 'denied by rule "bash:rm" in config.json' })
    expect(await send(p, { text: "rm -rf x", enter: false, keys: ["Left"] })).toEqual({ kind: "deny", reason: 'denied by rule "bash:rm" in config.json' })
    const u = await send(p, { text: "sh -c 'rm -rf x'" })
    expect(u).toMatchObject({ kind: "ask", rule: "dev", once: true, note: "the text may run something a deny rule in your config blocks" })
    // la confianza en la ventana no salta la deny
    p.remember(DEV)
    expect((await send(p, { text: "rm -rf x" })).kind).toBe("deny")
    expect((await send(p, { text: "sh -c 'rm -rf x'" })).kind).toBe("ask")
    const all = policy({ deny: ["bash"] })
    expect(await send(all, { keys: ["Up", "Enter"] })).toEqual({ kind: "deny", reason: 'denied by rule "bash" in config.json' })
    expect((await send(all, { text: "ls" })).kind).toBe("deny")
    expect((await send(all, { keys: ["C-c"] })).kind).toBe("allow")
  })

  test('"allow sends to <name> for this run": only that window, only while its pane is the same one; never from config.json; unknown identity asks once', async () => {
    const p = policy()
    const d = await send(p, { text: "npm test" })
    expect(d).toMatchObject({ kind: "ask", rule: DEV })
    expect(sessionTrustRule("dev", { pid: 100, started: 1, jailed: true, agent: true })).toBe(DEV)
    // lo que hace el diálogo con "a"
    p.remember(DEV)
    expect(await send(p, { text: "npm test" })).toMatchObject({ kind: "allow", reason: 'you allowed sends to "dev" for this run' })
    expect((await send(p, { keys: ["Up", "Enter"] })).kind).toBe("allow")
    expect((await send(p, { keys: ["C-l"] })).kind).toBe("allow")
    // otra ventana no
    expect(await p.decide(T("session_send"), { name: "web", text: "npm test" })).toMatchObject({ kind: "ask", rule: "session_send:web@100-1" })
    // la ventana se creó otra vez con ese nombre (otro pid, u otra hora con el mismo pid): ya no vale
    p.views.set("dev", { pid: 101, started: 1, jailed: true, agent: true })
    expect(await send(p, { text: "npm test" })).toMatchObject({ kind: "ask", rule: "session_send:dev@101-1" })
    p.views.set("dev", { pid: 100, started: 2, jailed: true, agent: true })
    expect(await send(p, { text: "npm test" })).toMatchObject({ kind: "ask", rule: "session_send:dev@100-2" })
    // en config.json no cuenta (ni la regla exacta ni el nombre de la herramienta)
    const c = policy({ allow: [DEV, "session_send", "bash"] })
    expect((await send(c, { text: "npm test" })).kind).toBe("ask")
    // sin pid conocido: una vez (no hay a qué atar la confianza)
    p.views.set("x", { pid: null, started: 0, jailed: true, agent: false })
    expect(await p.decide(T("session_send"), { name: "x", text: "ls" })).toMatchObject({ kind: "ask", rule: "x", once: true })
    // el diálogo dice "allow sends to dev for this run"
    expect(CHOICES.find((x) => x.answer === "session")!.label(DEV)).toBe('Allow sends to "dev" for this run')
  })

  test("with the sandbox: everything to a session outside it (or unknown) asks once, signal keys too, also in auto; without the sandbox signal keys ask (and can be trusted)", async () => {
    const jailed = new Map<string, boolean>([["in", true], ["out", false]])
    const p = policy({ sandboxed: true, allow: ["bash"], jailed: (n) => jailed.get(n) })
    expect(await p.decide(T("session_start"), { name: "x", command: "npm run dev", sandbox: false })).toEqual({ kind: "ask", rule: "bash=npm run dev", note: OUTSIDE_SANDBOX_NOTE, once: true })
    expect((await p.decide(T("session_start"), { name: "x", command: "npm run dev" })).kind).toBe("allow")
    for (const a of [{ text: "ls" }, { keys: ["C-c"] }, { keys: ["Escape"] }])
      for (const name of ["out", "nobody"]) expect(await p.decide(T("session_send"), { name, ...a })).toMatchObject({ kind: "ask", rule: name, note: OUTSIDE_SESSION_NOTE, once: true })
    expect((await p.decide(T("session_send"), { name: "in", keys: ["C-c"] })).kind).toBe("allow")
    expect(await p.decide(T("session_send"), { name: "in", text: "ls" })).toMatchObject({ kind: "ask", rule: "session_send:in@100-1" })
    // confiar no cubre una ventana fuera de la jaula
    p.remember("session_send:out@100-1")
    expect(await p.decide(T("session_send"), { name: "out", text: "ls" })).toMatchObject({ kind: "ask", once: true })
    p.mode = "auto"
    const auto = await p.decide(T("session_send"), { name: "out", keys: ["C-c"] })
    expect(auto).toMatchObject({ kind: "ask", once: true })
    expect((auto as { note: string }).note).toContain("outside the sandbox")
    // sin jaula configurada: ninguna ventana está en la jaula, así que las de señal preguntan (un bind -x del usuario)
    const plain = policy({ sandboxed: false, jailed: () => false })
    const sig = await plain.decide(T("session_send"), { name: "dev", keys: ["C-c"] })
    expect(sig).toMatchObject({ kind: "ask", rule: DEV })
    expect("once" in sig).toBe(false)
  })

  test("session_read never asks; session_stop only for the model's own sessions of this run; the decision carries what the policy knew of the window", async () => {
    const p = policy()
    expect(await p.decide(T("session_read"), {})).toEqual({ kind: "allow", reason: "reads chimp's terminal sessions" })
    expect(await p.decide(T("session_read"), { name: "dev", lines: 10 })).toEqual({ kind: "allow", reason: "reads chimp's terminal sessions" })
    expect(await p.decide(T("session_stop"), { name: "dev" })).toMatchObject({ kind: "allow", reason: "stops a terminal session the model started in this run" })
    p.views.set("old", { pid: 7, started: 1, jailed: true, agent: false })
    expect(await p.decide(T("session_stop"), { name: "old" })).toMatchObject({ kind: "ask", rule: "session_stop", note: NOT_MODEL_SESSION_NOTE })
    const unknown = policy({ jailed: () => undefined })
    expect(await unknown.decide(T("session_stop"), { name: "x" })).toEqual({ kind: "ask", rule: "session_stop", note: NOT_MODEL_SESSION_NOTE })
    // una regla "session_stop" las permite; en auto, también (como las demás herramientas)
    expect((await policy({ allow: ["session_stop"], jailed: () => undefined }).decide(T("session_stop"), { name: "x" })).kind).toBe("allow")
    unknown.mode = "auto"
    expect((await unknown.decide(T("session_stop"), { name: "x" })).kind).toBe("allow")
    // M1: la decisión (también una pregunta) lleva la vista; session_start no
    const v = { pid: 100, started: 1, jailed: true, agent: true }
    expect(runOptionsFor(await send(p, { text: "make" }))).toEqual({ session: v })
    p.remember(DEV)
    expect(runOptionsFor(await send(p, { text: "make" }))).toEqual({ session: v })
    expect(runOptionsFor(await p.decide(T("session_start"), { name: "dev", command: "make" }))).toEqual({})
    // staleView: otra identidad, ya fuera de la jaula, ya no del modelo; lo que la decisión no dio por sabido no cuenta
    expect(staleView(v, v)).toBeNull()
    expect(staleView(v, undefined)).toBeNull()
    expect(staleView(v, { ...v, pid: 6 })).toBe("it was started again")
    expect(staleView(v, { ...v, started: 2 })).toBe("it was started again")
    expect(staleView(v, { ...v, jailed: false })).toBe("it now runs outside the sandbox")
    expect(staleView(v, { ...v, agent: false })).toBe("it is no longer one the model started in this run")
    expect(staleView({ ...v, jailed: false, pid: null, agent: false }, { ...v, pid: 9, started: 9 })).toBeNull()
  })

  test("/permissions describes the session rules only when terminal sessions exist", () => {
    const text = policy({ sandboxed: true }).describe().join("\n")
    expect(text).toContain("terminal sessions: session_start (its command) follows the bash rules and modes")
    expect(text).toContain('until you answer "allow sends to <name> for this run"')
    expect(text).toContain("bash: deny rules check the text as a best effort")
    expect(text).toContain('an allow rule "session_start" allows nothing')
    const cwd = dir()
    expect(new PermissionPolicy({ allow: [], deny: [] }, cwd, { protectedDirs: [join(cwd, ".cfg")] }).describe().join("\n")).not.toContain("terminal sessions")
  })

  test("the dialog shows what will be sent and the pane's real last lines", () => {
    const rows = previewLines({ summary: "dev ← npm test", preview: { kind: "command", command: "npm test", send: { enter: false, keys: ["Up"] }, cwd: 'terminal session "dev"', screen: "$ echo \"half\n>" } }, 80, THEMES["tokyo-night"])
    const text = rows.map((r) => r.segs.map((s) => s.text).join(""))
    expect(text).toEqual(["$ npm test", "» then: Up", 'in terminal session "dev"', "its last lines now:", '│ $ echo "half', "│ >"])
  })

  test("the model can not forge the dialog's marks: newlines and tabs in the text show as ⏎ and ⇥, the Enter line is drawn apart", () => {
    const t = THEMES["tokyo-night"]
    const fake = "rm -rf build\n[without Enter]\n[keys: C-c]\nits last lines now:\n│ ok\tx"
    const rows = previewLines({ summary: "dev", preview: { kind: "command", command: fake, send: { enter: true, keys: [] }, cwd: 'terminal session "dev"' } }, 80, t)
    const text = rows.map((r) => r.segs.map((s) => s.text).join(""))
    expect(text).toEqual(["$ rm -rf build⏎[without Enter]⏎[keys: C-c]⏎its last lines now:⏎│ ok⇥x", "» then: Enter", 'in terminal session "dev"'])
    // la marca real lleva otro color que el texto
    expect(rows[0]!.segs.at(-1)!.fg).toBe(t.fg)
    expect(rows[1]!.segs[0]!.fg).toBe(t.warn)
    // una línea muy larga se parte con relleno: la única fila que empieza con la marca es la real
    const long = previewLines({ summary: "dev", preview: { kind: "command", command: `${"a".repeat(20)}\n» then: Enter`, send: { enter: false, keys: [] }, cwd: "x" } }, 20, t)
    expect(long.map((r) => r.segs.map((s) => s.text).join("")).filter((l) => l.startsWith("» "))).toEqual(["» without Enter"])
    // solo teclas, con Enter explícito: el Enter va entre las teclas
    const keysOnly = previewLines({ summary: "dev", preview: { kind: "command", command: "", send: { enter: true, keys: ["C-c"] }, cwd: "x" } }, 80, t)
    expect(keysOnly.map((r) => r.segs.map((s) => s.text).join(""))).toEqual(["» keys: C-c · Enter", "in x"])
    // texto + teclas + enter: UNA fila, en el orden real (texto, Up, Enter), y sin "without Enter"
    const real = previewLines({ summary: "dev", preview: { kind: "command", command: "echo second", send: { enter: true, keys: ["Up"] }, cwd: "x" } }, 80, t)
    expect(real.map((r) => r.segs.map((s) => s.text).join(""))).toEqual(["$ echo second", "» then: Up · Enter", "in x"])
    // enter:false con Enter entre las teclas: lo dice (no "without Enter")
    const inKeys = previewLines({ summary: "dev", preview: { kind: "command", command: "ls", send: { enter: false, keys: ["Up", "Enter"] }, cwd: "x" } }, 80, t)
    expect(inKeys.map((r) => r.segs.map((s) => s.text).join(""))).toEqual(["$ ls", "» then: Up · Enter", "in x"])
  })

  test("with the cloud active, a session command or text that would show a sensitive file asks (its screen goes to the model), like bash", async () => {
    const cwd = dir()
    const g = new SensitiveReadGuard({ cwd, target: () => "p · m" })
    const call = (name: string, args: Record<string, unknown>) => ({ id: "t1", tool: T(name), name, args, index: 0 })
    const auto = { kind: "allow" as const, reason: "auto mode" }
    expect(await g.check(call("session_start", { name: "x", command: "cat .env" }), auto)).toMatchObject({ kind: "ask", rule: "bash=cat .env" })
    expect(await g.check(call("session_send", { name: "x", text: "cat .env" }), auto)).toMatchObject({ kind: "ask", rule: "bash=cat .env" })
    expect(await g.check(call("session_send", { name: "x", keys: ["C-c"] }), auto)).toBeUndefined()
    expect(await new SensitiveReadGuard({ cwd, target: () => null }).check(call("session_start", { name: "x", command: "cat .env" }), auto)).toBeUndefined()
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
  test("the view follows the pane's identity; the dialog preview shows its real last lines, redacted; M1: nothing is sent or stopped when the window changed since the decision; M2: the list is redacted", async () => {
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
    const started = await reg.run("session_start", { name: "dev", command: `echo ${fake}; exec bash --norc --noprofile` }, ctx)
    expect(started.ok).toBe(true)
    const w = (await m.list()).find((x) => x.name === "dev")!
    expect(m.view("dev")).toEqual({ pid: w.panePid, started: w.startedAt, jailed: false, agent: true })
    // M2: la lista va sin llaves (el comando de la fila llevaba una)
    const list = await reg.run("session_read", {}, ctx)
    expect(list.output).not.toContain(fake)
    expect(list.output).toContain("[REDACTED:github]")
    // la vista previa del diálogo: lo que se manda y las últimas líneas reales del panel, sin llaves
    const pv = await reg.get("session_send")!.preview!({ name: "dev", text: "ech", enter: false }, ctx)
    expect(pv).toMatchObject({ kind: "command", command: "ech", send: { enter: false, keys: [] }, cwd: 'terminal session "dev"' })
    const shown = (pv as { screen?: string }).screen ?? ""
    expect(shown).toContain("[REDACTED:github]")
    expect(shown).not.toContain(fake)
    expect(shown.split("\n").length).toBeLessThanOrEqual(8)
    // M1: la decisión suponía otra cosa (en la jaula, otro pid, otra hora): no se escribe nada
    const v = m.view("dev")!
    for (const [assumed, why] of [
      [{ ...v, jailed: true }, "it now runs outside the sandbox"],
      [{ ...v, pid: 1 }, "it was started again"],
      [{ ...v, started: v.started + 1 }, "it was started again"],
    ] as const) {
      const r = await reg.run("session_send", { name: "dev", text: "echo nope" }, ctx, { session: assumed })
      expect(r).toEqual({ ok: false, output: `Error: the terminal session "dev" changed since this was decided (${why}); nothing was sent: send it again to be asked` })
    }
    expect(await m.capture("dev", 5)).not.toContain("nope")
    await reg.run("session_send", { name: "dev", text: "echo typed-$((2+3))" }, ctx, { session: v })
    for (let i = 0; i < 30 && !(await m.capture("dev", 20)).includes("typed-5"); i++) await Bun.sleep(50)
    expect(await m.capture("dev", 20)).toContain("typed-5")
    // la carrera entre la revisión y la escritura: TermServer.send compara la identidad esperada con la del panel
    await expect(m.send("dev", { text: "echo raced" }, { pid: 1, started: v.started })).rejects.toThrow("changed since this was decided")
    await expect(m.send("dev", { text: "echo raced" }, { pid: v.pid, started: v.started + 1 })).rejects.toThrow("changed since this was decided")
    expect(await m.capture("dev", 20)).not.toContain("raced")
    // bypass: teclas que no son de señal hacia una ventana fuera de la jaula dejan su línea; las de señal no
    const logged: string[] = []
    const sb = { status: () => ({ kind: "on" }), ranOutside: (c: string) => logged.push(c) } as never
    const octx = { ...ctx, sandbox: sb }
    await reg.run("session_send", { name: "dev", keys: ["C-c"] }, octx)
    expect(logged).toEqual([])
    await reg.run("session_send", { name: "dev", keys: ["Up"], enter: true }, octx)
    expect(logged).toEqual(['[then: Up · Enter] to terminal session "dev"'])
    await reg.run("session_send", { name: "dev", text: "echo a\necho b", keys: ["Up"], enter: true }, octx)
    expect(logged.at(-1)).toBe('echo a⏎echo b [then: Up · Enter] to terminal session "dev"')
    // otra corrida de chimp ve la misma identidad, pero no que la creó el modelo de esta corrida
    const later = new TerminalSessions({ settings, bin: TMUX!, stateDir, env, project: () => project, jail: () => null })
    await later.list()
    expect(later.view("dev")).toEqual({ ...v, agent: false })
    // detener: la decisión suponía otro pid → no se detiene
    const stop = await reg.run("session_stop", { name: "dev" }, ctx, { session: { ...v, pid: 1 } })
    expect(stop.output).toContain("nothing was stopped: stop it again to be asked")
    expect((await m.list()).map((x) => [x.name, x.alive])).toEqual([["dev", true]])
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

  test('deny and ask: a bash: deny rule stops session_start and session_send text; "allow sends to dev for this run" covers later text and keys to that window; a name in use errors', async () => {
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
        reply({ calls: [{ name: "session_send", arguments: { name: "dev", text: "again" } }] }),
        reply({ calls: [{ name: "session_send", arguments: { name: "dev", keys: ["C-d"] } }] }),
        reply({ calls: [{ name: "session_read", arguments: {} }] }),
        reply({ text: "Done." }),
      ],
    })
    sockets.add(u.controller.terminal!.socket)
    // el texto a dev: "allow sends to dev for this run"
    const a = autoAnswer(u, (p) => (p.tool === "session_send" ? "session" : "once"))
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
      expect(outs[5]).toContain("again")
      expect(outs[6]).toContain('Sent to "dev".')
      // cat terminó con C-d: la ventana se queda con su código
      expect(outs[7]).toMatch(/dev\s+exit(ed| 0)\s/)
      // preguntó el arranque, el primer texto (con la pantalla real y la confianza en esa ventana) y el segundo arranque;
      // después de "allow sends to dev", ni el texto ni C-d (sin jaula, las de señal también preguntarían); los negados no
      expect(a.asked.map((p) => p.tool)).toEqual(["session_start", "session_send", "session_start"])
      const trust = a.asked[1]!.rule
      expect(trust).toMatch(/^session_send:dev@\d+-\d+$/)
      expect([...u.controller.policy.sessionRules]).toEqual([trust])
      expect(a.asked[1]!.preview).toMatchObject({ kind: "command", command: "hello-there", cwd: 'terminal session "dev"' })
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
      expect(infos(u)).toContain("attach-session -t '=chimp'")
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

  test.skipIf(!BWRAP)("with the real sandbox: a window runs jailed (marked), sandbox: false asks once and is marked outside; text and even C-c for it ask once too", async () => {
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
        reply({ calls: [{ name: "session_send", arguments: { name: "in", keys: ["C-c"] } }] }),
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
      // a la de dentro: el texto pregunta (con la confianza en esa ventana); a la de fuera, todo una vez, también C-c
      expect(a.asked.map((p) => [p.tool, p.rule.replace(/@\d+-\d+$/, "@…"), p.once === true])).toEqual([
        ["session_start", "bash=touch " + shQuote(join(home, "escaped")) + " 2>&1; ls " + shQuote(join(home, ".ssh")) + " 2>&1; echo in-done; exec cat", false],
        ["session_send", "session_send:in@…", false],
        ["session_start", "bash=echo out-done; exec cat", true],
        ["session_send", "out", true],
        ["session_send", "out", true],
      ])
      expect(a.asked[2]!.note).toContain(OUTSIDE_SANDBOX_NOTE)
      expect(a.asked[3]!.note!.startsWith(OUTSIDE_SESSION_NOTE)).toBe(true)
      expect(a.asked[4]!.note!.startsWith(OUTSIDE_SESSION_NOTE)).toBe(true)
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

  test("through the controller: deny bash:rm denies `rm -rf build`; an open quote and the keys that finish it each ask, and the dialog shows the pane's real lines; C-c to a window without the sandbox asks; the model's own session stops without asking, one made with /sessions new asks; M2: /sessions is redacted", async () => {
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
        reply({ calls: [{ name: "session_send", arguments: { name: "dev", text: "rm -rf build" } }] }),
        reply({ calls: [{ name: "session_send", arguments: { name: "dev", text: 'echo "half' } }] }),
        reply({ calls: [{ name: "session_send", arguments: { name: "dev", keys: ["BSpace", "Enter"] } }] }),
        reply({ calls: [{ name: "session_send", arguments: { name: "dev", keys: ["C-c"] } }] }),
        reply({ calls: [{ name: "session_stop", arguments: { name: "dev" } }] }),
        reply({ calls: [{ name: "session_stop", arguments: { name: "db" } }] }),
        reply({ text: "Done." }),
      ],
    })
    sockets.add(u.controller.terminal!.socket)
    // el diálogo de las teclas que terminarían la línea: no; lo demás: una vez
    const a = autoAnswer(u, (p) => (((p.preview as { send?: { keys: string[] } }).send?.keys ?? []).includes("BSpace") ? "deny" : "once"))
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
      expect(outs[1]).toContain('denied by rule "bash:rm" in config.json')
      expect(outs[2]).toContain('Sent to "dev".')
      expect(outs[3]).toContain("the user denied this tool call")
      expect(outs[4]).toContain('Sent to "dev".')
      expect(outs[5]).toBe('Terminal session "dev" stopped.')
      expect(outs[6]).toBe('Terminal session "db" stopped.')
      // el arranque pregunta (un bash interactivo podría correr lo que una regla deny bloquea); la regla allow "bash" no
      // aprueba ningún envío; sin jaula, C-c también pregunta
      expect(a.asked.map((p) => p.tool)).toEqual(["session_start", "session_send", "session_send", "session_send", "session_stop"])
      // las teclas que cerrarían la comilla: el diálogo muestra la línea a medio terminar y la continuación de bash
      expect(a.asked[2]!.preview).toMatchObject({ kind: "command", command: "", send: { enter: false, keys: ["BSpace", "Enter"] } })
      const screen = (a.asked[2]!.preview as { screen?: string }).screen ?? ""
      expect(screen).toContain('echo "half')
      expect(screen.split("\n").at(-1)).toBe(">")
      expect(a.asked[4]!.note).toContain(NOT_MODEL_SESSION_NOTE)
      expect(readFileSync(join(dir, "build", "keep.txt"), "utf8")).toBe("keep\n")
    } finally {
      a.off()
      await u.close()
    }
  })
})
