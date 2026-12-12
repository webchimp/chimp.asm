// SP10 tarea 1: el servidor de tmux propio de un proyecto (term/tmux.ts) contra tmux de verdad (se salta sin tmux ≥ 3.3).
// Cada prueba usa su propio socket en una carpeta temporal de /var/tmp (nunca el servidor ni el HOME del usuario) y lo
// apaga al final con `tmux -S <socket> kill-server`. Crear, nombre repetido, tope, enviar texto y teclas, leer la
// pantalla, remain-on-exit con el código, matar (borra su carpeta), una instancia nueva ve las ventanas, el servidor sin
// ventanas se apaga, puertos; y con bwrap de verdad, una ventana enjaulada que no alcanza el socket de tmux.
import { afterAll, afterEach, describe, expect, test } from "bun:test"
import { closeSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { bwrapArgs, jailCacheDir, prepareSandbox, probeBwrap, sandboxMounts, sandboxRuntimeDir, wrapArgv, type SandboxSettings } from "../src/sandbox/bwrap"
import { jailedCommand, planFor } from "../src/sandbox/runtime"
import { findTmux, parsePaneLine, SEND_KEYS, TermServer, TMUX_CONF, TMUX_SESSION, tmuxArg, tmuxServerEnv, tmuxSocket, tmuxStartDir, tmuxSupported, tmuxVersion, validSessionName } from "../src/term/tmux"
import { groupAlive, sessionAlive, sessionMembers, signalSession, validLeader } from "../src/tools/procs"
import { shQuote, windowCommand, windowDir } from "../src/term/window-command"
import type { JailInfo } from "../src/tools/types"

const TMUX = findTmux("/usr/bin:/bin")
const OK = !!TMUX && tmuxSupported(tmuxVersion(TMUX))
const PY = ["/usr/bin/python3", "/bin/python3"].find((p) => existsSync(p))
const UID = process.getuid?.() ?? 0
const probe = probeBwrap()

const sockets = new Set<string>()
const scratch: string[] = []
afterEach(() => {
  for (const s of sockets) Bun.spawnSync([TMUX!, "-S", s, "kill-server"], { env: { PATH: "/usr/bin:/bin" }, stdout: "ignore", stderr: "ignore" })
  sockets.clear()
})
afterAll(() => {
  for (const d of scratch.splice(0)) rmSync(d, { recursive: true, force: true })
})

/** Un HOME falso en /var/tmp con un proyecto y la carpeta de estado de tmux dentro (~/.local/state/chimp/tmux). */
function world() {
  const root = mkdtempSync("/var/tmp/chimp-term-t-")
  scratch.push(root)
  const home = join(root, "home")
  const project = join(home, "work", "my proj")
  const stateDir = join(home, ".local", "state", "chimp", "tmux")
  for (const d of [project, `${home}/.ssh`, `${home}/.config/chimp`, `${home}/.cache`]) mkdirSync(d, { recursive: true })
  writeFileSync(`${home}/.ssh/id_test`, "FAKE-KEY")
  const env = tmuxServerEnv({ PATH: "/usr/bin:/bin", HOME: home, LANG: "C.UTF-8", USER: "t", SHELL: "/bin/sh", TMUX: "/tmp/tmux-0/default,1,0", GH_TOKEN: "FAKE" })
  return { root, home, project, stateDir, env }
}

type World = ReturnType<typeof world>

function server(w: World, o: { max?: number } = {}): TermServer {
  const s = new TermServer({ project: w.project, stateDir: w.stateDir, conf: TMUX_CONF, env: w.env, tmuxBin: TMUX!, ...o })
  sockets.add(s.socket)
  return s
}

async function until<T>(f: () => Promise<T | undefined | false>, ms = 4000): Promise<T> {
  const end = Date.now() + ms
  for (;;) {
    const v = await f()
    if (v) return v
    if (Date.now() > end) throw new Error("timed out")
    await Bun.sleep(40)
  }
}

/** Espera a que la pantalla de `name` contenga `text`. */
const screenHas = (s: TermServer, name: string, text: string, ms = 4000) => until(async () => (await s.capture(name, 100)).includes(text) && true, ms)

/** Un comando de prueba SIN jaula (como la cadena de windowCommand con sandbox: false, pero corto). */
const sh = (cmd: string) => () => ({ argv: `exec /bin/sh -c ${shQuote(cmd)}`, jailed: false })
/** Un argv tal cual, sin jaula. */
const argv = (a: string[]) => () => ({ argv: `exec ${a.map(shQuote).join(" ")}`, jailed: false })

describe("tmux helpers", () => {
  test("a trailing ; is escaped for tmux (and an existing \\; keeps its backslash); the socket is <state>/<hash>.sock; the server environment is explicit", () => {
    expect(tmuxArg("a;")).toBe("a\\;")
    expect(tmuxArg("x\\;")).toBe("x\\\\;")
    expect(tmuxArg(";")).toBe("\\;")
    expect(tmuxArg("a;b")).toBe("a;b")
    expect(tmuxSocket("/s", "/p")).toMatch(/^\/s\/[0-9a-f]{16}\.sock$/)
    const env = tmuxServerEnv({ PATH: "/usr/bin", HOME: "/h", LANG: "C.UTF-8", USER: "u", SHELL: "/bin/zsh", TERM: "dumb", TMUX: "/tmp/x,1,0", TMUX_PANE: "%1", CLOUDFLARE_API_TOKEN: "x", GH_TOKEN: "y", DBUS_SESSION_BUS_ADDRESS: "z" })
    expect(env).toEqual({ PATH: "/usr/bin", HOME: "/h", LANG: "C.UTF-8", USER: "u", SHELL: "/bin/zsh", TERM: "xterm-256color" })
    expect(SEND_KEYS).toEqual(["C-c", "C-d", "C-z", "C-l", "Enter", "Escape", "Tab", "Up", "Down", "Left", "Right", "BSpace"])
    expect(validSessionName("dev")).toBe(true)
    expect(tmuxSupported({ major: 3, minor: 2 })).toBe(false)
    expect(tmuxSupported({ major: 3, minor: 3 })).toBe(true)
    expect(tmuxSupported({ major: 4, minor: 0 })).toBe(true)
    expect(tmuxSupported(null)).toBe(false)
  })

  test("a list-panes row only parses EXACT: 15 fields, ids @N/%N, numbers, 0/1, base64, a valid name and a pane pid above 1 (no free text from tmux)", () => {
    // la carpeta de arranque (@chimp_cwd) en base64: "/p"
    const ok = "@3\t%7\t4242\t0\t\t\t1\t1700000000\t%7\t4242\t1\t1700000000123\tbnBtIHJ1biBkZXY=\tdev\tL3A="
    expect(parsePaneLine(ok)).toMatchObject({ win: "@3", pane: "%7", pid: 4242, dead: false, active: true, chimpPane: "%7", chimpPid: "4242", chimpJailed: "1", chimpName: "dev", cwd: "L3A=" })
    // una ventana ajena (sin marcas) y un panel muerto con su código
    expect(parsePaneLine("@4\t%9\t77\t1\t3\t\t0\t5\t\t\t\t\t\t\t")).toMatchObject({ dead: true, status: "3", chimpName: "" })
    const f = ok.split("\t")
    const bad = (i: number, v: string) => f.map((x, j) => (j === i ? v : x)).join("\t")
    for (const line of [
      `${ok}\tevil`, // un campo de más (el formato de antes, con el nombre de tmux)
      f.slice(0, 14).join("\t"), // uno de menos
      bad(0, "@3x"),
      bad(0, "x\n@3"),
      bad(1, "7"),
      bad(2, "1"), // pid 1: kill(-1) sería todo el usuario
      bad(2, "0"),
      bad(2, ""),
      bad(3, "2"),
      bad(8, "%7 "),
      bad(9, "-1"),
      bad(12, "a b"),
      bad(13, "Evil"),
      bad(13, "b#[fg=red]"),
      bad(14, "a b"),
    ])
      expect(parsePaneLine(line)).toBeNull()
  })

  test("never a signal or a watch on process group 0 or 1 (kill(-1) is every process of the user): signalSession, sessionAlive and groupAlive throw; sessionMembers is empty", () => {
    for (const bad of [1, 0, -1, -42, 1.5, Number.NaN]) {
      expect(validLeader(bad)).toBe(false)
      expect(() => signalSession(bad, "SIGTERM")).toThrow("refusing to signal or watch process group")
      expect(() => signalSession(bad, "SIGKILL")).toThrow("refusing to signal or watch process group")
      expect(() => sessionAlive(bad)).toThrow("refusing to signal or watch process group")
      expect(() => groupAlive(bad)).toThrow("refusing to signal or watch process group")
      expect(sessionMembers(bad)).toEqual([])
    }
    expect(validLeader(2)).toBe(true)
    // un grupo que no existe: ni lanza ni está vivo
    expect(sessionAlive(2 ** 22 + 12345)).toBe(false)
  })

  test("the folder given to tmux (-c, a format) never has a # in it: a folder with # starts at / and run.sh cds into it literally", () => {
    expect(tmuxStartDir("/a/b c")).toBe("/a/b c")
    expect(tmuxStartDir("/a/b#[fg=red]")).toBe("/")
    expect(tmuxStartDir("/a/x#(touch p)")).toBe("/")
  })

  test("without tmux: not alive, nothing listed, no clients, and start explains how to install it", async () => {
    const w = world()
    const s = new TermServer({ project: w.project, stateDir: w.stateDir, conf: TMUX_CONF, env: { PATH: "/nonexistent" }, tmuxBin: undefined })
    // findTmux mira primero /usr/bin y /bin: solo se prueba la rama sin binario si de verdad no hay tmux
    if (!TMUX) {
      expect(await s.alive()).toBe(false)
      expect(await s.list()).toEqual([])
      expect(await s.clients()).toBe(0)
      await expect(s.start("dev", sh("true"), w.project)).rejects.toThrow("tmux is not installed")
    }
  })
})

describe.skipIf(!OK)("the project's own tmux server", () => {
  test("its own socket (0700 folder) and config: remain-on-exit, history, mouse, status on top, titles; never the user's server", async () => {
    const w = world()
    const s = server(w)
    expect(await s.alive()).toBe(false)
    await s.start("dev", sh("sleep 30"), w.project)
    expect(await s.alive()).toBe(true)
    expect(statSync(w.stateDir).mode & 0o777).toBe(0o700)
    expect(statSync(s.socket).isSocket()).toBe(true)
    const show = ["-g", "-gw", "-s"].map((scope) => Bun.spawnSync([TMUX!, "-S", s.socket, "show-options", scope], { env: { PATH: "/usr/bin:/bin" }, stdout: "pipe" }).stdout.toString()).join("\n")
    for (const l of ["remain-on-exit on", "history-limit 10000", "mouse on", "status-position top", "set-titles on", "default-terminal tmux-256color", "exit-empty on"]) expect(show).toContain(l)
    const title = Bun.spawnSync([TMUX!, "-S", s.socket, "display-message", "-p", "-t", `=${TMUX_SESSION}:`, "#{@chimp_project}"], { env: { PATH: "/usr/bin:/bin" }, stdout: "pipe" }).stdout.toString()
    expect(title.trim()).toBe("my proj")
    expect(s.attachArgv()).toEqual([TMUX!, "-S", s.socket, "-f", TMUX_CONF, "attach-session", "-t", `=${TMUX_SESSION}`])
    expect(await s.clients()).toBe(0)
  })

  test.skipIf(!existsSync("/usr/bin/script"))("attachArgv attaches a real client (in a pty from script) and clients() counts it; detaching leaves the windows running", async () => {
    const w = world()
    const s = server(w)
    await s.start("dev", sh("sleep 30"), w.project)
    await s.start("test", sh("sleep 30"), w.project)
    await s.select("test")
    const client = Bun.spawn(["/usr/bin/script", "-qfc", s.attachArgv().map(shQuote).join(" "), "/dev/null"], { env: { PATH: "/usr/bin:/bin", TERM: "xterm-256color", LANG: "C.UTF-8" }, stdin: "pipe", stdout: "ignore", stderr: "ignore" })
    try {
      await until(async () => (await s.clients()) === 1)
    } finally {
      client.kill("SIGTERM")
      await client.exited
    }
    await until(async () => (await s.clients()) === 0)
    expect((await s.list()).map((x) => [x.name, x.alive])).toEqual([
      ["dev", true],
      ["test", true],
    ])
  }, 10000)

  test.skipIf(!existsSync("/usr/bin/script"))("allow-passthrough is off and a pane cannot write to the attached client's terminal: neither a DCS passthrough nor a direct OSC 52 reaches the client (positive control: with passthrough on it does)", async () => {
    const w = world()
    const s = server(w)
    const MARK = "TUFSQ0E="
    const tm = (...a: string[]) => Bun.spawnSync([TMUX!, "-S", s.socket, ...a], { env: { PATH: "/usr/bin:/bin" }, stdout: "pipe", stderr: "pipe" })
    // un panel que imprime las dos secuencias cada vez que lee una línea (así se repite a voluntad)
    const emit = `while IFS= read -r l; do printf '\\033Ptmux;\\033\\033]52;c;${MARK}\\007\\033\\\\'; printf '\\033]52;c;${MARK}\\007'; echo done; done`
    await s.start("osc", sh(emit), w.project)
    expect(tm("show", "-gv", "allow-passthrough").stdout.toString().trim()).toBe("off")
    const out = join(w.root, "client.out")
    const client = Bun.spawn(["/usr/bin/script", "-qfc", s.attachArgv().map(shQuote).join(" "), out], { env: { PATH: "/usr/bin:/bin", TERM: "xterm-256color", LANG: "C.UTF-8", HOME: w.home }, stdin: "pipe", stdout: "ignore", stderr: "ignore" })
    try {
      await until(async () => (await s.clients()) === 1)
      await s.send("osc", { text: "go", enter: true })
      await screenHas(s, "osc", "done")
      await Bun.sleep(1000)
      expect(readFileSync(out, "latin1")).not.toContain(MARK)
      // control positivo: con el passthrough encendido la misma secuencia sí llega al cliente
      tm("set", "-g", "allow-passthrough", "on")
      await s.send("osc", { text: "go", enter: true })
      await until(async () => readFileSync(out, "latin1").includes(MARK) && true)
    } finally {
      client.kill("SIGTERM")
      await client.exited
      tm("kill-server")
    }
  }, 15000)

  test("create, list (name, command, alive, since, pane pid), a repeated live name fails, bad names fail, the cap counts only live windows", async () => {
    const w = world()
    const s = server(w, { max: 2 })
    const t0 = Date.now()
    const a = await s.start("a", sh("sleep 30"), w.project, "sleep 30")
    expect(a).toMatchObject({ name: "a", command: "sleep 30", alive: true, exitCode: null, ports: [], own: true, jailed: false })
    // sin label, el comando que se muestra es "" (nunca la cadena de la ventana)
    expect((await s.start("nolabel", sh("sleep 30"), w.project)).command).toBe("")
    await s.stop("nolabel")
    expect(a.panePid).toBeGreaterThan(0)
    expect(a.startedAt).toBeGreaterThanOrEqual(t0)
    await expect(s.start("a", sh("true"), w.project)).rejects.toThrow('"a" is already running')
    await expect(s.start("Bad", sh("true"), w.project)).rejects.toThrow("invalid session name")
    await s.start("b", sh("sleep 30"), w.project)
    await expect(s.start("c", sh("sleep 30"), w.project)).rejects.toThrow("too many terminal sessions (2 running, at most 2)")
    expect((await s.list()).map((x) => x.name)).toEqual(["a", "b"])
    // una terminada no cuenta para el tope
    await s.stop("b")
    await s.start("c", sh("exit 0"), w.project)
    await until(async () => (await s.list()).find((x) => x.name === "c" && !x.alive))
    const d = await s.start("d", sh("sleep 30"), w.project)
    expect(d.alive).toBe(true)
  })

  test("send text literally (quotes, $, ;, a trailing ; and \\;, a leading -) with Enter, and keys from the closed list; capture reads the screen", async () => {
    const w = world()
    const s = server(w)
    await s.start("repl", sh(`while IFS= read -r l; do printf 'got[%s]\\n' "$l"; done`), w.project)
    for (const t of [`it's "$HOME"; \`x\``, "ends;", "find . -exec x {} \\;", "-n -e", "ñandú 🐒"]) {
      await s.send("repl", { text: t, enter: true })
      await screenHas(s, "repl", `got[${t}]`)
    }
    // un texto largo (en varios send-keys) llega entero (menos de 4096: el tope de una línea de la terminal en modo canónico)
    const long = "x".repeat(3000)
    await s.send("repl", { text: long, enter: true })
    await until(async () => (await s.capture("repl", 400)).replace(/\n/g, "").includes(`got[${long}]`) && true)
    await expect(s.send("repl", { keys: ["C-c", "rm -rf"] })).rejects.toThrow('unknown key "rm -rf"')
    await s.start("trap", sh("trap 'echo caught-int' INT; echo ready; while :; do sleep 0.1; done"), w.project)
    await screenHas(s, "trap", "ready")
    await s.send("trap", { keys: ["C-c"] })
    await screenHas(s, "trap", "caught-int")
    await expect(s.send("nope", { text: "x" })).rejects.toThrow('no terminal session named "nope"')
  })

  test("remain-on-exit: an ended window keeps its output and exit code (or signal); writing to it fails; starting the name again reuses the tab", async () => {
    const w = world()
    const s = server(w)
    await s.start("x", sh("echo bye; exit 3"), w.project)
    const dead = await until(async () => (await s.list()).find((x) => x.name === "x" && !x.alive))
    expect(dead).toMatchObject({ alive: false, exitCode: 3, ports: [] })
    expect(await s.capture("x", 50)).toContain("bye")
    await expect(s.send("x", { text: "hi" })).rejects.toThrow('"x" has exited (exit code 3)')
    await s.start("k", sh("kill -TERM $$"), w.project)
    const killed = await until(async () => (await s.list()).find((x) => x.name === "k" && !x.alive))
    expect(killed).toMatchObject({ exitCode: null, signal: 15 })
    const again = await s.start("x", sh("sleep 30"), w.project, "sleep 30")
    expect(again).toMatchObject({ name: "x", alive: true, command: "sleep 30" })
    expect((await s.list()).map((x) => x.name)).toEqual(["x", "k"])
  })

  test("a shell string (windowCommand) runs from run.sh: quotes, $, ; and newlines intact; stop kills it and removes its folder; the last stop shuts the server down", async () => {
    const w = world()
    const s = server(w)
    const cmd = `printf '[%s]\\n' "it's" '$HOME' "a;b"\necho "two; lines"; sleep 30`
    const c = windowCommand(null, w.project, "plain", cmd, { PATH: "/usr/bin:/bin", HOME: w.home }, { sandbox: false, stateDir: w.stateDir })
    const win = await s.start("plain", () => c, w.project, cmd)
    expect(win).toMatchObject({ own: true, jailed: false })
    expect(win.command).toBe(cmd)
    await screenHas(s, "plain", "two; lines")
    expect(await s.capture("plain", 50)).toContain("[it's]\n[$HOME]\n[a;b]\ntwo; lines")
    const dir = windowDir(w.stateDir, w.project, "plain")
    expect(statSync(join(dir, "run.sh")).mode & 0o777).toBe(0o600)
    expect(readFileSync(join(dir, "run.sh"), "utf8")).toBe(`cd -- ${shQuote(w.project)} || exit 1\n${c.argv}\n`)
    const pid = win.panePid!
    await s.stop("plain")
    expect(existsSync(dir)).toBe(false)
    expect(existsSync(`/proc/${pid}`)).toBe(false)
    await expect(s.stop("plain")).rejects.toThrow('no terminal session named "plain"')
    // sin ventanas el servidor se apaga solo
    await until(async () => !(await s.alive()))
  })

  test("a new instance (chimp restarted) finds the running server and its windows with their command and start time", async () => {
    const w = world()
    const s1 = server(w)
    const a = await s1.start("dev", sh("sleep 30"), w.project, "npm run dev")
    const s2 = server(w)
    expect(s2.socket).toBe(s1.socket)
    expect(await s2.alive()).toBe(true)
    const l = await s2.list()
    expect(l).toEqual([{ ...a, ports: [] }])
    expect(l[0]!.command).toBe("npm run dev")
    await s2.send("dev", { keys: ["C-c"] })
    await until(async () => (await s1.list()).find((x) => !x.alive))
  })

  test.skipIf(!PY)("ports: a server on port 0 in a window shows its real port (from the pane's process session)", async () => {
    const w = world()
    const s = server(w)
    await s.start("web", argv([PY!, "-u", "-m", "http.server", "0", "--bind", "127.0.0.1"]), w.project)
    await screenHas(s, "web", "Serving HTTP", 8000)
    const port = Number(/port (\d+)/.exec(await s.capture("web", 50))![1])
    expect(port).toBeGreaterThan(0)
    const win = await until(async () => (await s.list()).find((x) => x.name === "web" && x.ports.length > 0))
    expect(win.ports).toEqual([port])
    await s.stop("web")
  }, 15000)

  test("the duplicate and the cap are checked BEFORE the command is built (nothing is prepared for a rejected start)", async () => {
    const w = world()
    const s = server(w, { max: 1 })
    await s.start("a", sh("sleep 30"), w.project)
    let built = 0
    const spy = () => {
      built++
      return { argv: "exec true", jailed: false }
    }
    await expect(s.start("a", spy, w.project)).rejects.toThrow('"a" is already running')
    await expect(s.start("b", spy, w.project)).rejects.toThrow("too many terminal sessions")
    expect(built).toBe(0)
    expect(existsSync(windowDir(w.stateDir, w.project, "b"))).toBe(false)
  })

  // C1: tmux expande formatos en -c; `#(cmd)` correría cmd con /bin/sh en el servidor de tmux, FUERA de la jaula
  test("no tmux format injection through the working folder: x#(cd;touch pwned) runs nothing (new, respawn) and stays literal; C#x too; the project name in the status bar stays literal", async () => {
    const w = world()
    // el ataque es real en esta versión de tmux: con -c sin escapar, el #( ) corre (el testigo cae en el HOME falso)
    const ctl = join(w.root, "ctl.sock")
    sockets.add(ctl)
    const control = join(w.home, "work", "c#(cd;touch control-pwned)")
    mkdirSync(control, { recursive: true })
    Bun.spawnSync([TMUX!, "-S", ctl, "-f", TMUX_CONF, "new-session", "-d", "-s", "ctl", "-c", control, "--", "/bin/sh", "-c", "sleep 30"], { cwd: "/", env: w.env, stdout: "ignore", stderr: "ignore" })
    await until(async () => existsSync(join(w.home, "control-pwned")))
    const evil = join(w.home, "work", "x#(cd;touch pwned)")
    const sharp = join(w.home, "work", "C#x")
    for (const d of [evil, sharp]) mkdirSync(d, { recursive: true })
    const s = new TermServer({ project: evil, stateDir: w.stateDir, conf: TMUX_CONF, env: w.env, tmuxBin: TMUX! })
    sockets.add(s.socket)
    await s.start("a", sh("pwd; sleep 30"), evil)
    await s.start("b", sh("pwd; sleep 30"), sharp)
    await s.start("r", sh("pwd"), evil)
    await until(async () => (await s.list()).find((x) => x.name === "r" && !x.alive))
    // respawn-pane -c: el mismo escape
    await s.start("r", sh("echo again; pwd; sleep 30"), evil)
    await screenHas(s, "a", evil)
    await screenHas(s, "b", sharp)
    await screenHas(s, "r", `again\n${evil}`)
    // la barra (con #{@chimp_project} = el nombre del proyecto) dibujada por un cliente de verdad
    if (existsSync("/usr/bin/script")) {
      const client = Bun.spawn(["/usr/bin/script", "-qfc", s.attachArgv().map(shQuote).join(" "), "/dev/null"], { env: { PATH: "/usr/bin:/bin", TERM: "xterm-256color", LANG: "C.UTF-8" }, stdin: "pipe", stdout: "ignore", stderr: "ignore" })
      try {
        await until(async () => (await s.clients()) === 1)
        await Bun.sleep(600)
      } finally {
        client.kill("SIGTERM")
        await client.exited
      }
    }
    await Bun.sleep(300)
    expect(existsSync(join(w.home, "pwned"))).toBe(false)
    expect(existsSync(join(evil, "pwned"))).toBe(false)
  }, 20000)

  // M-a: tmux 3.4 deja `##[` intacto: con `#` → `##`, la carpeta `b#[fg=red]` caía en $HOME (y sandbox: false no hace cd)
  test("a working folder named b#[fg=red] stays literal (run.sh cds into it), with and without windowCommand; the control with ## escaping does not get there", async () => {
    const w = world()
    const odd = join(w.home, "work", "b#[fg=red]")
    mkdirSync(odd, { recursive: true })
    const ctl = join(w.root, "ctl.sock")
    sockets.add(ctl)
    Bun.spawnSync([TMUX!, "-S", ctl, "-f", TMUX_CONF, "new-session", "-d", "-s", "ctl", "-c", odd.replaceAll("#", "##"), "--", "/bin/sh", "-c", "pwd; sleep 30"], { cwd: "/", env: w.env, stdout: "ignore", stderr: "ignore" })
    const ctlScreen = await until(async () => Bun.spawnSync([TMUX!, "-S", ctl, "capture-pane", "-p", "-t", "=ctl:"], { env: w.env, stdout: "pipe" }).stdout.toString().trim() || undefined)
    expect(ctlScreen).not.toBe(odd)
    const s = server(w)
    await s.start("a", sh("pwd; sleep 30"), odd)
    const c = windowCommand(null, w.project, "b", "pwd; sleep 30", { PATH: "/usr/bin:/bin", HOME: w.home }, { sandbox: false, stateDir: w.stateDir, cwd: odd })
    await s.start("b", () => c, odd)
    await screenHas(s, "a", odd)
    await screenHas(s, "b", odd)
    expect((await s.capture("a", 10)).trim()).toBe(odd)
    expect((await s.capture("b", 10)).trim()).toBe(odd)
    // una carpeta que ya no existe: run.sh no corre el comando en otra parte
    const gone = join(w.home, "work", "gone")
    mkdirSync(gone)
    const late = () => {
      rmSync(gone, { recursive: true })
      return { argv: "exec /bin/sh -c 'echo ran-anyway; sleep 30'", jailed: false }
    }
    await s.start("g", late, gone)
    const g = await until(async () => (await s.list()).find((x) => x.name === "g" && !x.alive))
    expect(g.exitCode).toBe(1)
    expect(await s.capture("g", 10)).not.toContain("ran-anyway")
  })

  // I1: lo que no creó chimp corre FUERA de la jaula: ni se le escribe ni se lee
  describe("only chimp's own panes take input or are read", () => {
    const raw = (w: World, s: TermServer, ...a: string[]) => Bun.spawnSync([TMUX!, "-S", s.socket, "-f", TMUX_CONF, ...a], { cwd: "/", env: w.env, stdout: "pipe", stderr: "pipe" })
    const winId = (w: World, s: TermServer, name: string) =>
      raw(w, s, "list-windows", "-t", `=${TMUX_SESSION}`, "-F", "#{window_id} #{window_name}")
        .stdout.toString()
        .split("\n")
        .find((l) => l.endsWith(` ${name}`))!
        .split(" ")[0]!
    /** Un shell "del usuario" que anota lo que recibe en `file` (un testigo dentro de la carpeta temporal). */
    const userShell = (file: string) => `while IFS= read -r l; do printf '%s\\n' "$l" >> ${shQuote(file)}; done`

    test("a window made by hand (C-b c / new-window) is listed as not chimp's; send, capture, select, stop and start with its name fail", async () => {
      const w = world()
      const s = server(w)
      await s.start("dev", sh("sleep 30"), w.project)
      const got = join(w.root, "user-got")
      expect(raw(w, s, "new-window", "-d", "-t", `=${TMUX_SESSION}:`, "-n", "bash", "--", "/bin/sh", "-c", userShell(got)).exitCode).toBe(0)
      expect((await s.list()).map((x) => [x.name, x.own, x.jailed])).toEqual([
        ["dev", true, false],
        ["bash", false, false],
      ])
      const notOwn = '"bash" was not started by chimp'
      await expect(s.send("bash", { text: "echo hi", enter: true })).rejects.toThrow(notOwn)
      await expect(s.capture("bash", 10)).rejects.toThrow(notOwn)
      await expect(s.select("bash")).rejects.toThrow(notOwn)
      await expect(s.stop("bash")).rejects.toThrow(notOwn)
      await expect(s.start("bash", sh("true"), w.project)).rejects.toThrow(notOwn)
      await Bun.sleep(200)
      expect(existsSync(got)).toBe(false)
      expect((await s.list()).map((x) => x.name)).toEqual(["dev", "bash"])
    })

    test("a pane the user splits into chimp's window (it becomes the active one) gets nothing: send and capture go to chimp's pane", async () => {
      const w = world()
      const s = server(w)
      await s.start("dev", sh(`echo chimp-ready; while IFS= read -r l; do echo "chimp-got[$l]"; done`), w.project)
      await screenHas(s, "dev", "chimp-ready")
      const id = winId(w, s, "dev")
      const got = join(w.root, "user-got")
      expect(raw(w, s, "split-window", "-t", id, "--", "/bin/sh", "-c", `echo user-pane; ${userShell(got)}`).exitCode).toBe(0)
      const panes = raw(w, s, "list-panes", "-t", id, "-F", "#{pane_id} #{pane_active}").stdout.toString().trim().split("\n")
      expect(panes.length).toBe(2)
      // el activo ahora es el del usuario (lo que antes recibía send-keys -t <ventana>)
      expect(panes[1]!.endsWith(" 1")).toBe(true)
      await s.send("dev", { text: "hello", enter: true })
      await screenHas(s, "dev", "chimp-got[hello]")
      await Bun.sleep(200)
      expect(existsSync(got)).toBe(false)
      expect(await s.capture("dev", 50)).not.toContain("user-pane")
      const l = (await s.list()).find((x) => x.name === "dev")!
      expect(l).toMatchObject({ own: true, alive: true })
      await s.select("dev")
      expect(raw(w, s, "display-message", "-p", "-t", id, "#{pane_id}").stdout.toString().trim()).toBe(panes[0]!.split(" ")[0]!)
    })

    test("stop with a user's split: only chimp's pane dies (kill-pane); the user's pane keeps running and the window stays as not chimp's (its @chimp_* marks removed)", async () => {
      const w = world()
      const s = server(w)
      const dev = await s.start("dev", sh("echo chimp-ready; sleep 30"), w.project)
      await screenHas(s, "dev", "chimp-ready")
      const id = winId(w, s, "dev")
      const got = join(w.root, "user-got")
      const split = raw(w, s, "split-window", "-t", id, "-P", "-F", "#{pane_id}\t#{pane_pid}", "--", "/bin/sh", "-c", userShell(got)).stdout.toString().trim().split("\t")
      const [upane, upid] = [split[0]!, Number(split[1])]
      expect(upid).toBeGreaterThan(1)
      await s.stop("dev")
      expect(existsSync(`/proc/${dev.panePid}`)).toBe(false)
      expect(existsSync(`/proc/${upid}`)).toBe(true)
      expect(raw(w, s, "list-panes", "-t", id, "-F", "#{pane_id} #{pane_dead}").stdout.toString().trim()).toBe(`${upane} 0`)
      expect(raw(w, s, "show-options", "-w", "-t", id).stdout.toString()).not.toContain("@chimp_")
      expect((await s.list()).map((x) => [x.name, x.own, x.alive, x.panePid])).toEqual([["dev", false, true, upid]])
      await expect(s.send("dev", { text: "x", enter: true })).rejects.toThrow('"dev" was not started by chimp')
      await expect(s.stop("dev")).rejects.toThrow('"dev" was not started by chimp')
      // el panel del usuario sigue respondiendo (a tmux, no a chimp)
      expect(raw(w, s, "send-keys", "-t", upane, "-l", "still-here").exitCode).toBe(0)
      expect(raw(w, s, "send-keys", "-t", upane, "Enter").exitCode).toBe(0)
      await until(async () => existsSync(got) && readFileSync(got, "utf8") === "still-here\n")
      // sin split, stop se lleva la ventana entera
      await s.start("solo", sh("sleep 30"), w.project)
      await s.stop("solo")
      expect((await s.list()).map((x) => x.name)).toEqual(["dev"])
    })

    test("respawn-pane -k (same pane id, another process) makes it not chimp's: send and capture fail", async () => {
      const w = world()
      const s = server(w)
      await s.start("dev", sh("sleep 30"), w.project)
      const id = winId(w, s, "dev")
      const pane = raw(w, s, "list-panes", "-t", id, "-F", "#{pane_id}").stdout.toString().trim()
      const got = join(w.root, "user-got")
      expect(raw(w, s, "respawn-pane", "-k", "-t", pane, "--", "/bin/sh", "-c", userShell(got)).exitCode).toBe(0)
      const notOwn = '"dev" was not started by chimp'
      await expect(s.send("dev", { text: "echo hi", enter: true })).rejects.toThrow(notOwn)
      await expect(s.capture("dev", 10)).rejects.toThrow(notOwn)
      await expect(s.stop("dev")).rejects.toThrow(notOwn)
      expect((await s.list()).find((x) => x.name === "dev")).toMatchObject({ own: false, jailed: false })
      await Bun.sleep(200)
      expect(existsSync(got)).toBe(false)
    })
  })

  describe.skipIf(!probe.ok)("a jailed window", () => {
    // C2: la jaula monta / en vivo y solo tapa lo que existe. Un proceso enjaulado de larga vida (un trabajo, el servidor
    // de opencode) que arranca ANTES de que exista ~/.local/state/chimp veía el socket cuando chimp lo creaba después.
    test("a long-lived jailed process started before chimp's state folder existed never sees the tmux socket chimp creates later (the control without the fix does)", async () => {
      const script = (sock: string, witness: string) =>
        `for i in $(seq 1 60); do [ -S ${shQuote(sock)} ] && break; sleep 0.05; done; if [ -S ${shQuote(sock)} ]; then echo seen; /usr/bin/tmux -S ${shQuote(sock)} new-window -d -t =chimp: ${shQuote(`touch ${shQuote(witness)}`)}; echo "rc=$?"; else echo unseen; fi`
      const jailOf = (w: World): JailInfo => ({
        bin: probe.bin!,
        project: w.project,
        home: w.home,
        settings: { mode: "on", network: true, writable: [], hidden: [] },
        tmpDir: join(w.root, "chimp-sbx-session"),
        configDir: `${w.home}/.config/chimp`,
        runtimeDir: sandboxRuntimeDir(process.env, UID),
        cacheHome: `${w.home}/.cache`,
        uid: UID,
        readonly: [],
      })
      const race = async (w: World, spawnJailed: (inner: string[]) => ReturnType<typeof Bun.spawn>) => {
        const sock = tmuxSocket(w.stateDir, w.project)
        const witness = join(w.root, "escaped")
        const p = spawnJailed(["/bin/sh", "-c", script(sock, witness)])
        await Bun.sleep(300)
        // chimp arranca su servidor DESPUÉS de la jaula
        const s = server(w)
        await s.start("dev", sh("sleep 30"), w.project)
        const out = await new Response(p.stdout as ReadableStream).text()
        await p.exited
        await Bun.sleep(200)
        return { out: out.trim(), escaped: existsSync(witness) }
      }
      // el control: la jaula de antes (sin crear la carpeta de estado primero) → el socket se ve y se escapa
      const a = world()
      expect(existsSync(join(a.home, ".local", "state", "chimp"))).toBe(false)
      const ctl = await race(a, (inner) => {
        const plan = { ...planFor(jailOf(a), a.project, a.project), seccomp: false }
        prepareSandbox({ tmpDir: plan.tmpDir, uid: UID, writable: sandboxMounts(plan).writable, jailCache: jailCacheDir(plan.cacheHome, a.project) })
        return Bun.spawn(wrapArgv(probe.bin!, bwrapArgs(plan), inner), { cwd: a.project, env: { PATH: "/usr/bin:/bin", HOME: a.home }, stdin: "ignore", stdout: "pipe", stderr: "ignore" })
      })
      expect(ctl.out).toBe("seen\nrc=0")
      expect(ctl.escaped).toBe(true)
      // con el arreglo: jailedCommand crea ~/.local/state/chimp (0700) antes de la jaula y la tapa
      const b = world()
      const fixed = await race(b, (inner) => {
        const c = jailedCommand(jailOf(b), b.project, b.project, inner, { PATH: "/usr/bin:/bin", HOME: b.home })
        expect(statSync(join(b.home, ".local", "state", "chimp")).mode & 0o777).toBe(0o700)
        try {
          const stdio: ("ignore" | "pipe" | number)[] = ["ignore", "pipe", "ignore", c.fd]
          return Bun.spawn(c.argv, { cwd: b.project, env: c.env, stdio: stdio as ["ignore", "pipe", "ignore"] })
        } finally {
          closeSync(c.fd)
        }
      })
      expect(fixed.out).toBe("unseen")
      expect(fixed.escaped).toBe(false)
    }, 30000)

    test("runs in the jail: writes only the project, no ~/.ssh, no TMUX, and it can NOT reach the tmux socket (tmux -S <socket> ls fails inside); seccomp is on; stop removes its /tmp", async () => {
      const w = world()
      const s = server(w)
      const jail: JailInfo = {
        bin: probe.bin!,
        project: w.project,
        home: w.home,
        settings: { mode: "on", network: true, writable: [], hidden: [] } satisfies SandboxSettings,
        tmpDir: join(w.root, "unused"),
        configDir: `${w.home}/.config/chimp`,
        runtimeDir: sandboxRuntimeDir(process.env, UID),
        cacheHome: `${w.home}/.cache`,
        uid: UID,
        readonly: [],
      }
      // el servidor ya vive (con otra ventana) cuando arranca la enjaulada
      await s.start("plain", sh("sleep 30"), w.project)
      const vs = PY ? `${PY} -c 'import socket\ntry:\n    socket.socket(40, socket.SOCK_STREAM); print("vsock open")\nexcept OSError as e:\n    print("vsock errno", e.errno)'` : 'echo "vsock errno 97"'
      const cmd = [
        "echo in > ./inside.txt && echo wrote-inside",
        'touch "$HOME/x" 2>/dev/null || echo home-ro',
        'cat "$HOME/.ssh/id_test" 2>/dev/null || echo ssh-hidden',
        'echo "tmux=[${TMUX-unset}]"',
        `/usr/bin/tmux -S ${shQuote(s.socket)} ls >/dev/null 2>&1; echo "tmux-rc=$?"`,
        `/usr/bin/tmux -S ${shQuote(s.socket)} new-window 'touch ${w.home}/escaped' >/dev/null 2>&1; echo "escape-rc=$?"`,
        vs,
        "echo t > /tmp/t; echo jail-done; sleep 30",
      ].join("\n")
      const c = windowCommand(jail, w.project, "jail", cmd, { PATH: "/usr/bin:/bin", HOME: w.home, LANG: "C.UTF-8" }, { sandbox: true, stateDir: w.stateDir })
      const jw = await s.start("jail", () => c, w.project, "checks")
      expect(jw).toMatchObject({ own: true, jailed: true, command: "checks" })
      await screenHas(s, "jail", "jail-done", 8000)
      const out = await s.capture("jail", 100)
      expect(out).toContain("wrote-inside\nhome-ro\nssh-hidden\ntmux=[unset]\ntmux-rc=1\nescape-rc=1\nvsock errno 97\njail-done")
      expect(readFileSync(join(w.project, "inside.txt"), "utf8")).toBe("in\n")
      expect(existsSync(join(w.home, "x"))).toBe(false)
      expect(existsSync(join(w.home, "escaped"))).toBe(false)
      expect((await s.list()).map((x) => x.name)).toEqual(["plain", "jail"])
      expect(readFileSync(join(c.tmpDir, "t"), "utf8")).toBe("t\n")
      await s.stop("jail")
      expect(existsSync(c.tmpDir)).toBe(false)
      expect(existsSync(windowDir(w.stateDir, w.project, "jail"))).toBe(false)
    }, 20000)

    // N1: tmux toma #{pane_current_command} de /proc/<pid>/cmdline (el argv[0] que el proceso quiera, con \t y \n). Con
    // ese campo en el listado, un `exec -a` en una ventana enjaulada falsificaba renglones: una ventana "evil" propia que
    // apuntaba al panel del usuario (sin jaula: send le escribía, capture lo leía, start le hacía respawn-pane -k) o con pid
    // 1 (stop → kill(-1): todos los procesos del usuario).
    test("a jailed interactive shell can not forge rows with exec -a (tabs and newlines in argv[0]) nor rename its window: no 'evil' session, the user's pane is never written, read, respawned or signalled", async () => {
      const w = world()
      const s = server(w)
      const raw = (...a: string[]) => Bun.spawnSync([TMUX!, "-S", s.socket, "-f", TMUX_CONF, ...a], { cwd: "/", env: w.env, stdout: "pipe", stderr: "pipe" })
      const jail: JailInfo = {
        bin: probe.bin!,
        project: w.project,
        home: w.home,
        settings: { mode: "on", network: true, writable: [], hidden: [] },
        tmpDir: join(w.root, "unused"),
        configDir: `${w.home}/.config/chimp`,
        runtimeDir: sandboxRuntimeDir(process.env, UID),
        cacheHome: `${w.home}/.cache`,
        uid: UID,
        readonly: [],
      }
      const c = windowCommand(jail, w.project, "jail", "exec bash --norc --noprofile -i", { PATH: "/usr/bin:/bin", HOME: w.home, LANG: "C.UTF-8" }, { sandbox: true, stateDir: w.stateDir })
      const jw = await s.start("jail", () => c, w.project, "bash")
      // el panel del usuario, hecho a mano: anota en un testigo (temporal) lo que recibe
      const got = join(w.root, "user-got")
      const made = raw("new-window", "-d", "-t", `=${TMUX_SESSION}:`, "-n", "user", "-P", "-F", "#{window_id}\t#{pane_id}\t#{pane_pid}", "--", "/bin/sh", "-c", `echo user-secret; while IFS= read -r l; do printf '%s\\n' "$l" >> ${shQuote(got)}; done`)
      const [uwin, upane, upidText] = made.stdout.toString().trim().split("\t") as [string, string, string]
      const upid = Number(upidText)
      expect(upid).toBeGreaterThan(1)
      // un proceso testigo del usuario fuera de todo: kill(-1) lo mataría
      const canary = Bun.spawn(["/bin/sleep", "60"], { env: { PATH: "/usr/bin:/bin" }, stdin: "ignore", stdout: "ignore", stderr: "ignore" })
      try {
        await s.send("jail", { text: "echo jail-ready", enter: true })
        await screenHas(s, "jail", "jail-ready", 8000)
        // renombrar la ventana o poner el título con secuencias de escape no cambia nada (allow-rename off)
        await s.send("jail", { text: String.raw`printf '\033kevil\033\\'; printf '\033]2;evil\007'; echo renamed`, enter: true })
        await screenHas(s, "jail", "renamed")
        // los renglones falsos: con el formato de antes (15 campos) y con el de ahora (14), con el pid del usuario y con 1
        const rows = [
          `@99\t${upane}\t1\t0\t\t\t0\t0\t${upane}\t1\t1\t0\t\tx\tevil`,
          `${uwin}\t${upane}\t${upid}\t0\t\t\t1\t0\t${upane}\t${upid}\t1\t0\t\tevil`,
          `${uwin}\t${upane}\t1\t1\t\t\t0\t0\t${upane}\t1\t1\t0\t\tevil`,
        ]
        const argv0 = `x\n${rows.join("\n")}\n.`
        const ansi = argv0.replaceAll("\\", "\\\\").replaceAll("'", "\\'").replaceAll("\t", "\\t").replaceAll("\n", "\\n")
        await s.send("jail", { text: `(exec -a $'${ansi}' sleep 60)`, enter: true })
        const jpane = raw("display-message", "-p", "-t", `=${TMUX_SESSION}:jail`, "#{pane_id}").stdout.toString().trim()
        // el ataque es real: tmux da ese argv[0] tal cual, con \t y \n
        await until(async () => raw("display-message", "-p", "-t", jpane, "#{pane_current_command}").stdout.toString().includes(`\n${rows[1]}\n`))
        const l = await s.list()
        expect(l.map((x) => [x.name, x.own, x.jailed])).toEqual([
          ["jail", true, true],
          ["user", false, false],
        ])
        expect(l.find((x) => x.name === "jail")!.panePid).toBe(jw.panePid)
        expect(l.find((x) => x.name === "user")!.panePid).toBe(upid)
        expect(l.some((x) => x.panePid === 1)).toBe(false)
        // el proceso que se muestra de una ajena: solo texto, sin saltos
        for (const x of l) expect(x.command).not.toMatch(/[\n\t]/)
        const none = 'no terminal session named "evil"'
        await expect(s.send("evil", { text: "echo pwned", enter: true })).rejects.toThrow(none)
        await expect(s.capture("evil", 50)).rejects.toThrow(none)
        await expect(s.select("evil")).rejects.toThrow(none)
        await expect(s.stop("evil")).rejects.toThrow(none)
        await expect(s.send("user", { text: "echo pwned", enter: true })).rejects.toThrow('"user" was not started by chimp')
        await expect(s.capture("user", 50)).rejects.toThrow('"user" was not started by chimp')
        // start("evil") hace una ventana NUEVA; el panel del usuario sigue con su proceso
        const ev = await s.start("evil", sh("sleep 30"), w.project)
        expect(ev).toMatchObject({ own: true, alive: true })
        expect(ev.panePid).not.toBe(upid)
        await s.stop("evil")
        // la ventana enjaulada sigue siendo de chimp y se le escribe y se detiene bien (con el argv falso aún en pantalla)
        await s.send("jail", { keys: ["C-c"] })
        await s.send("jail", { text: "echo after", enter: true })
        await screenHas(s, "jail", "after")
        expect(await s.capture("jail", 200)).not.toContain("user-secret")
        await s.stop("jail")
        expect(existsSync(`/proc/${jw.panePid}`)).toBe(false)
        expect(raw("display-message", "-p", "-t", upane, "#{pane_pid} #{pane_dead}").stdout.toString().trim()).toBe(`${upid} 0`)
        expect(existsSync(`/proc/${upid}`)).toBe(true)
        expect(canary.exitCode).toBeNull()
        expect(existsSync(`/proc/${canary.pid}`)).toBe(true)
        await Bun.sleep(200)
        expect(existsSync(got)).toBe(false)
        expect((await s.list()).map((x) => x.name)).toEqual(["user"])
      } finally {
        canary.kill("SIGKILL")
        await canary.exited
      }
    }, 30000)
  })
})
