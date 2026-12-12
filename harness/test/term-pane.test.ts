// SP10 tarea 3: el panel lateral de Windows Terminal (term/pane.ts), /split, sessions.autoSplit, /attach (ui/suspend.ts)
// y la línea de --doctor. Ninguna prueba lanza wt.exe: el lanzador es falso y wt.exe se "encuentra" en una ruta
// inventada (o en carpetas temporales). tmux de verdad con sockets en /var/tmp (nunca el servidor ni el HOME del
// usuario), cada uno apagado con `tmux -S <sock> kill-server`. En vivo (CHIMP_LIVE=1): una sesión enjaulada real con un
// servidor HTTP y session_read ve su puerto (sin panel).
import { afterAll, afterEach, describe, expect, test } from "bun:test"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { basename, join } from "node:path"
import type { PermissionRequest } from "../src/agent/events"
import { COMMANDS, helpText } from "../src/app/commands"
import { paneDoctorLine } from "../src/cli"
import { probeBwrap } from "../src/sandbox/bwrap"
import { attachCommandText, attachEnv, AUTO_PANES_MAX, checkPane, currentUser, findWt, paneDir, paneEnv, PaneError, paneSize, paneTitle, SidePane, splitArgv, windowsHome, type PaneServer } from "../src/term/pane"
import { ignoreSignals, ResumeError, runSuspended, SUSPEND_IGNORED } from "../src/ui/suspend"
import { EventEmitter } from "node:events"
import { findTmux, TermServer, TMUX_CONF, tmuxServerEnv, tmuxSupported, tmuxVersion } from "../src/term/tmux"
import { shQuote } from "../src/term/window-command"
import { reply } from "./agent-helpers"
import { tempDir } from "./helpers"
import { startUi, type UiRig } from "./ui-helpers"

const TMUX = findTmux("/usr/bin:/bin")
const OK = !!TMUX && tmuxSupported(tmuxVersion(TMUX))
const BWRAP = probeBwrap().ok
const SCRIPT = existsSync("/usr/bin/script")
const LIVE = process.env.CHIMP_LIVE === "1"
const WSLPATH = existsSync("/usr/bin/wslpath") || existsSync("/bin/wslpath")
const UID = process.getuid?.() ?? 0
/** Un wt.exe inventado: nunca existe ni se ejecuta (el lanzador de las pruebas es falso). */
const FAKE_WT = "/mnt/c/Users/nobody/AppData/Local/Microsoft/WindowsApps/wt.exe"
/** El entorno de "dentro de Windows Terminal" (con cosas que nunca deben llegar a wt.exe). */
const WT_ENV = {
  WT_SESSION: "0b6c9c1e-6f5e-4d1a-9a59-000000000000",
  WSL_DISTRO_NAME: "Ubuntu",
  WSL_INTEROP: "/run/WSL/123_interop",
  PATH: "/usr/bin:/bin",
  HOME: "/home/someone",
  GH_TOKEN: "gh" + "p_" + "y".repeat(36),
  TMUX: "/tmp/tmux-1000/default,1,0",
}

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
  const root = mkdtempSync("/var/tmp/chimp-pane-t-")
  roots.push(root)
  return { root, state: join(root, "chimp"), stateDir: join(root, "chimp", "tmux") }
}

/** Un lanzador falso: guarda cada argv y su entorno (nunca corre nada). */
function fakeLauncher(fail?: string) {
  const calls: { argv: string[]; env: Record<string, string> }[] = []
  const launch = async (argv: string[], env: Record<string, string>) => {
    calls.push({ argv, env })
    if (fail) throw new Error(fail)
  }
  return { calls, launch }
}

/** Contesta cada diálogo de permiso "una vez". */
function autoAnswer(u: UiRig) {
  const asked: PermissionRequest[] = []
  const seen = new Set<string>()
  const off = u.store.subscribe(() => {
    const p = u.store.getState().permission
    const id = p?.dialogId ?? ""
    if (!p || seen.has(id)) return
    seen.add(id)
    asked.push(p)
    setTimeout(() => u.controller.answerPermission("once", id), 0)
  })
  return { asked, off }
}

const infos = (u: UiRig) => JSON.stringify(u.store.getState().items)

/** Separa los subcomandos como wt.exe: en cada `;` que no lleve `\` antes, también dentro de un argumento. */
function wtSubcommands(args: string[]): number {
  return 1 + args.reduce((n, a) => n + (a.match(/(^|[^\\]);/g)?.length ?? 0), 0)
}

describe("the pane: Windows Terminal detection and wt.exe", () => {
  test("only inside Windows Terminal (WT_SESSION), in WSL with a valid distribution name and Linux user name, with wt.exe found", () => {
    const find = () => FAKE_WT
    expect(checkPane({ WSL_DISTRO_NAME: "Ubuntu" }, { find })).toEqual({ ok: false, outside: true, why: "not inside Windows Terminal (WT_SESSION is not set)" })
    expect(checkPane({ WT_SESSION: "x" }, { find })).toEqual({ ok: false, why: "not running in WSL (WSL_DISTRO_NAME is not set)" })
    for (const d of ["Ubuntu;calc", "-x", "a b", 'U"x', "Ubuntu\n", "%PATH%"]) expect(checkPane({ WT_SESSION: "x", WSL_DISTRO_NAME: d }, { find, user: "me" }).ok).toBe(false)
    for (const u of ["", "-root", "a b", "a;b", 'a"b', "%U%", "x".repeat(40), "a\n"])
      expect(checkPane({ WT_SESSION: "x", WSL_DISTRO_NAME: "Ubuntu" }, { find, user: u })).toMatchObject({ ok: false, why: expect.stringContaining("wsl.exe -u") })
    expect(checkPane({ WT_SESSION: "x", WSL_DISTRO_NAME: "Ubuntu-24.04" }, { find: () => null, user: "me" })).toMatchObject({ ok: false, why: expect.stringContaining("wt.exe was not found") })
    expect(checkPane({ WT_SESSION: "x", WSL_DISTRO_NAME: "Ubuntu-24.04" }, { find, user: "chimp_2.dev" })).toEqual({ ok: true, wt: FAKE_WT, distro: "Ubuntu-24.04", user: "chimp_2.dev" })
    // por omisión, el usuario con el que corre chimp
    expect(checkPane({ WT_SESSION: "x", WSL_DISTRO_NAME: "Ubuntu" }, { find })).toMatchObject({ user: currentUser() })
  })

  test("findWt: an executable wt.exe in the PATH (never one inside the project), or the WindowsApps alias of this session's Windows user (never a guess among several)", () => {
    const root = tempDir()
    const bin = join(root, "bin")
    const proj = join(root, "proj")
    mkdirSync(bin)
    mkdirSync(proj)
    writeFileSync(join(bin, "wt.exe"), "MZ", { mode: 0o755 })
    writeFileSync(join(proj, "wt.exe"), "MZ", { mode: 0o755 })
    const nobody = { home: () => null }
    expect(findWt({ PATH: `${proj}:${bin}` }, [proj], nobody)).toBe(join(bin, "wt.exe"))
    expect(findWt({ PATH: `relative:${proj}` }, [proj], nobody)).toBeNull()
    // sin PATH: el alias de WindowsApps de la carpeta del usuario de Windows de esta sesión
    const users = join(root, "Users")
    const alias = (u: string, mode = 0o555) => {
      const d = join(users, u, "AppData", "Local", "Microsoft", "WindowsApps")
      mkdirSync(d, { recursive: true })
      writeFileSync(join(d, "wt.exe"), "", { mode })
      return join(d, "wt.exe")
    }
    const me = alias("Me")
    const other = alias("Other")
    expect(findWt({ PATH: "/usr/bin" }, [], { home: () => join(users, "Me") })).toBe(me)
    expect(findWt({ PATH: "/usr/bin" }, [], { home: () => join(users, "Other") })).toBe(other)
    // sin saber quién: nada (nunca uno de los que haya en /mnt/c/Users)
    expect(findWt({ PATH: "/usr/bin" }, [], nobody)).toBeNull()
    chmodSync(me, 0o444)
    expect(findWt({ PATH: "/usr/bin" }, [], { home: () => join(users, "Me") })).toBeNull()
    expect(findWt({ PATH: "/usr/bin" }, [join(users, "Other")], { home: () => join(users, "Other") })).toBeNull()
  })

  test("windowsHome: USERPROFILE shared through WSLENV (Linux path or C:\\ path through wslpath -u), else wslvar USERPROFILE; nothing when unknown", () => {
    const root = tempDir()
    const home = join(root, "Users", "Me")
    mkdirSync(home, { recursive: true })
    const calls: string[][] = []
    const run = (answers: Record<string, string | null>) => (argv: string[]) => {
      calls.push(argv)
      return answers[basename(argv[0]!)] ?? null
    }
    expect(windowsHome({ USERPROFILE: home }, [], run({}))).toBe(home)
    expect(calls).toEqual([])
    if (WSLPATH) {
      expect(windowsHome({ USERPROFILE: "C:\\Users\\Me" }, [], run({ wslpath: home }))).toBe(home)
      expect(calls.at(-1)!.slice(1)).toEqual(["-u", "C:\\Users\\Me"])
    }
    // sin USERPROFILE: wslvar (si wslu está instalado)
    calls.length = 0
    const viaWslvar = windowsHome({}, [], run({ wslvar: "C:\\Users\\Me", wslpath: home }))
    if (calls.some((c) => basename(c[0]!) === "wslvar")) {
      expect(viaWslvar).toBe(home)
      expect(calls[0]!.slice(1)).toEqual(["USERPROFILE"])
    } else expect(viaWslvar).toBeNull()
    // lo que no es una carpeta, o lleva controles o comillas, no cuenta
    expect(windowsHome({ USERPROFILE: join(root, "nope") }, [], run({}))).toBeNull()
    expect(windowsHome({ USERPROFILE: 'C:\\Users\\"x' }, [], run({ wslpath: home, wslvar: null }))).toBeNull()
    expect(windowsHome({ USERPROFILE: "C:\\Users\\Me" }, [], run({ wslpath: home + "\n/x", wslvar: null }))).toBeNull()
    expect(windowsHome({}, [], run({ wslvar: null }))).toBeNull()
  })

  test("the exact argv of wt.exe: split-pane on the right, the size, the title, the distribution, chimp's Linux user, the project and tmux attach to the project's own server without the user's shell (-e)", () => {
    const s = new TermServer({ project: "/home/me/web-app", stateDir: "/home/me/.local/state/chimp/tmux", conf: TMUX_CONF, env: { PATH: "/usr/bin:/bin" }, tmuxBin: "/usr/bin/tmux" })
    const argv = splitArgv({ wt: FAKE_WT, distro: "Ubuntu", user: "me", size: 0.45, project: "/home/me/web-app", attach: s.attachArgv() })
    expect(argv).toEqual([
      FAKE_WT,
      ...["-w", "0", "split-pane", "-V", "--size", "0.45", "--title", "chimp · web-app"],
      ...["wsl.exe", "-d", "Ubuntu", "-u", "me", "--cd", "/home/me/web-app", "-e"],
      ...["/usr/bin/tmux", "-S", s.socket, "-f", TMUX_CONF, "attach-session", "-t", "=chimp"],
    ])
    // nunca `--` (pasaría el comando por la shell del usuario)
    expect(argv).not.toContain("--")
    expect(wtSubcommands(argv.slice(1))).toBe(1)
    expect(paneSize(0.3)).toBe("0.3")
    expect(paneSize(0.333333)).toBe("0.33")
    expect(paneSize(5)).toBe("0.9")
    expect(paneSize(Number.NaN)).toBe("0.45")
  })

  test("nothing in the argv can split wt.exe's command line or reach the Linux shell: the title is cleaned, an odd project folder becomes /, an odd tmux command is refused", () => {
    expect(paneTitle("/home/me/web-app")).toBe("chimp · web-app")
    expect(paneTitle('/x/a;calc.exe "b" %PATH% $(id) `x`\\y')).toBe("chimp · a_calc.exe _b_ _PATH_ __id_ _x__y")
    expect(paneTitle("/x/ñandú 漢字")).toBe("chimp · ñandú 漢字")
    expect(paneTitle("/x/a" + String.fromCharCode(7) + "b" + String.fromCharCode(0x202e) + "c")).toBe("chimp · a_b_c")
    expect(paneTitle("/")).toBe("chimp · project")
    expect(paneTitle("/x/" + "z".repeat(80))).toBe("chimp · " + "z".repeat(40))
    expect(paneDir("/mnt/d/My Project (2)")).toBe("/mnt/d/My Project (2)")
    for (const p of ["/x/a;calc", '/x/a"b', "/x/%PATH%", "/x/$HOME", "/x/a\\b", "/x/`id`", "/x/a'b", "/x/a\nb", "/x/a!b", "/x/a&b"]) expect(paneDir(p)).toBe("/")
    const nasty = '/tmp/p;wt.exe new-tab cmd "x" %USERPROFILE%'
    const argv = splitArgv({ wt: FAKE_WT, distro: "Ubuntu", user: "me", size: 0.45, project: nasty, attach: ["/usr/bin/tmux", "-S", "/s/x.sock", "attach-session", "-t", "=chimp"] })
    expect(wtSubcommands(argv.slice(1))).toBe(1)
    for (const a of argv) expect(a).not.toMatch(/[;"%\\$`\u0000-\u001f]/)
    expect(argv[argv.indexOf("--cd") + 1]).toBe("/")
    for (const bad of ["/home/my dir/x.sock", "/s/x;calc.sock", "/s/$(id).sock", "/s/x%PATH%.sock", "/s/a\\b", "/s/x'y", ""])
      expect(() => splitArgv({ wt: FAKE_WT, distro: "Ubuntu", user: "me", size: 0.45, project: "/p", attach: ["/usr/bin/tmux", "-S", bad, "attach-session", "-t", "=chimp"] })).toThrow(PaneError)
    expect(() => splitArgv({ wt: FAKE_WT, distro: "Ubuntu;x", user: "me", size: 0.45, project: "/p", attach: ["/usr/bin/tmux"] })).toThrow(PaneError)
    for (const u of ["-e", "a;b", "a b", ""]) expect(() => splitArgv({ wt: FAKE_WT, distro: "Ubuntu", user: u, size: 0.45, project: "/p", attach: ["/usr/bin/tmux"] })).toThrow(PaneError)
  })

  test("wt.exe gets only PATH, WSL_DISTRO_NAME and WSL_INTEROP; /attach's tmux client gets the server's environment with the real TERM (no keys, no TMUX)", () => {
    expect(paneEnv(WT_ENV)).toEqual({ PATH: "/usr/bin:/bin", WSL_DISTRO_NAME: "Ubuntu", WSL_INTEROP: "/run/WSL/123_interop" })
    expect(paneEnv({ WSL_DISTRO_NAME: "a;b", WSL_INTEROP: "/run/x y" })).toEqual({ PATH: "/usr/bin:/bin" })
    const a = attachEnv({ ...WT_ENV, TERM: "xterm-256color", COLORTERM: "truecolor", LANG: "C.UTF-8", AWS_SECRET_ACCESS_KEY: "s3cr3t" })
    expect(a).toEqual({ PATH: "/usr/bin:/bin", HOME: "/home/someone", LANG: "C.UTF-8", TERM: "xterm-256color", COLORTERM: "truecolor" })
    expect(attachEnv({ TERM: "x;y" }).TERM).toBe("xterm-256color")
    // citado para cualquier shell: `=x` (zsh lo expande a una ruta) y `~x` (bash y zsh) van entre comillas
    expect(attachCommandText(["/usr/bin/tmux", "-S", "/a b/s.sock", "attach-session", "-t", "=chimp"])).toBe("/usr/bin/tmux -S '/a b/s.sock' attach-session -t '=chimp'")
    expect(attachCommandText(["~x", "a=b", "x'y"])).toBe("'~x' a=b 'x'\\''y'")
  })

  test("--doctor: wt.exe and the pane's settings, or why there is no pane and the alternative", () => {
    expect(paneDoctorLine({ autoSplit: true, splitSize: 0.45 }, { ok: true, wt: FAKE_WT, distro: "Ubuntu", user: "me" })).toBe(
      `  pane      Windows Terminal ✓ (${FAKE_WT}) · split-pane on the right at 0.45 · opens with the first session and /sessions new (autoSplit) · wsl.exe -d Ubuntu -u me`,
    )
    expect(paneDoctorLine({ autoSplit: false, splitSize: 0.3 }, { ok: true, wt: FAKE_WT, distro: "Ubuntu", user: "me" })).toContain("at 0.3 · /split opens it (autoSplit off)")
    expect(paneDoctorLine({ autoSplit: true, splitSize: 0.45 }, checkPane({}))).toBe("  pane      not inside Windows Terminal (WT_SESSION is not set); /attach shows the sessions in this terminal")
    expect(paneDoctorLine({ autoSplit: true, splitSize: 0.45 }, checkPane({ WT_SESSION: "x", WSL_DISTRO_NAME: "U" }, { find: () => null }))).toContain("  pane      not available: wt.exe was not found")
  })

  test("/split and /attach are commands (in /help)", () => {
    expect(COMMANDS.map((c) => c.name)).toEqual(expect.arrayContaining(["split", "attach"]))
    expect(helpText()).toContain("/attach [name]")
    expect(helpText()).toContain("/split")
  })
})

describe("SidePane: when the pane opens", () => {
  /** Un servidor falso: cuántos clientes, a qué se adjunta y qué ventana se eligió. */
  const server = (clients: number) => {
    const selected: string[] = []
    const s: PaneServer & { selected: string[] } = { selected, clients: async () => clients, attachArgv: () => ["/usr/bin/tmux", "-S", "/s/x.sock", "-f", "/c/tmux.conf", "attach-session", "-t", "=chimp"], select: async (n) => void selected.push(n) }
    return s
  }

  test("outside Windows Terminal nothing is launched, not even with /split", async () => {
    const l = fakeLauncher()
    const p = new SidePane({ env: { WSL_DISTRO_NAME: "Ubuntu", PATH: "/usr/bin" }, launch: l.launch, find: () => FAKE_WT })
    expect(await p.open(server(0), { project: "/p", size: 0.45, force: false })).toEqual({ kind: "unavailable", outside: true, why: "not inside Windows Terminal (WT_SESSION is not set)" })
    expect(await p.open(server(0), { project: "/p", size: 0.45, force: true })).toMatchObject({ kind: "unavailable", outside: true })
    expect(l.calls).toEqual([])
  })

  test("autoSplit: with no client it opens (showing the new window); with a client attached, or right after opening one, it does not; /split always does", async () => {
    let t = 1000
    const l = fakeLauncher()
    const p = new SidePane({ env: WT_ENV, launch: l.launch, find: () => FAKE_WT, now: () => t })
    const none = server(0)
    expect(await p.open(none, { project: "/p", size: 0.45, force: false, select: "dev" })).toEqual({ kind: "opened", title: "chimp · p" })
    expect(none.selected).toEqual(["dev"])
    expect(l.calls).toHaveLength(1)
    expect(l.calls[0]!.env).toEqual({ PATH: "/usr/bin:/bin", WSL_DISTRO_NAME: "Ubuntu", WSL_INTEROP: "/run/WSL/123_interop" })
    // el cliente del panel nuevo tarda en adjuntarse: otra sesión enseguida no abre otro
    t += 2000
    expect(await p.open(none, { project: "/p", size: 0.45, force: false, select: "web" })).toEqual({ kind: "attached", clients: 0 })
    t += 20_000
    const one = server(1)
    expect(await p.open(one, { project: "/p", size: 0.45, force: false, select: "web" })).toEqual({ kind: "attached", clients: 1 })
    expect(one.selected).toEqual([])
    expect(l.calls).toHaveLength(1)
    // /split: aunque haya clientes, sin cambiar la pestaña que miran
    expect(await p.open(one, { project: "/p", size: 0.45, force: true })).toMatchObject({ kind: "opened" })
    expect(l.calls).toHaveLength(2)
    expect(one.selected).toEqual([])
  })

  test("autoSplit opens at most 3 panes in a run and nothing after stopAuto(); /split still does; wt.exe is resolved when the SidePane is made", async () => {
    let finds = 0
    const l = fakeLauncher()
    const p = new SidePane({ env: WT_ENV, launch: l.launch, find: () => (finds++, FAKE_WT), user: "me", graceMs: 0 })
    // resuelto al crearlo (no al primer open), una sola vez
    expect(finds).toBe(1)
    expect(p.check()).toEqual({ ok: true, wt: FAKE_WT, distro: "Ubuntu", user: "me" })
    const none = server(0)
    for (let i = 0; i < AUTO_PANES_MAX; i++) expect(await p.open(none, { project: "/p", size: 0.45, force: false })).toMatchObject({ kind: "opened" })
    expect(await p.open(none, { project: "/p", size: 0.45, force: false })).toEqual({ kind: "capped", max: AUTO_PANES_MAX })
    expect(l.calls).toHaveLength(AUTO_PANES_MAX)
    expect(await p.open(none, { project: "/p", size: 0.45, force: true })).toMatchObject({ kind: "opened" })
    expect(l.calls[0]!.argv.slice(9)).toEqual(["wsl.exe", "-d", "Ubuntu", "-u", "me", "--cd", "/p", "-e", ...none.attachArgv()])
    const q = new SidePane({ env: WT_ENV, launch: l.launch, find: () => FAKE_WT, user: "me", graceMs: 0 })
    expect(q.auto).toBe(true)
    q.stopAuto()
    expect(q.auto).toBe(false)
    expect(await q.open(none, { project: "/p", size: 0.45, force: false })).toEqual({ kind: "off" })
    expect(await q.open(none, { project: "/p", size: 0.45, force: true })).toMatchObject({ kind: "opened" })
    expect(finds).toBe(1)
  })

  test("a launcher that fails and a tmux command that would not survive the command line are reported, not thrown", async () => {
    const bad = fakeLauncher("wt.exe exit code 1")
    const p = new SidePane({ env: WT_ENV, launch: bad.launch, find: () => FAKE_WT })
    expect(await p.open(server(0), { project: "/p", size: 0.45, force: true })).toEqual({ kind: "failed", why: "wt.exe exit code 1" })
    const l = fakeLauncher()
    const q = new SidePane({ env: WT_ENV, launch: l.launch, find: () => FAKE_WT })
    const odd: PaneServer = { clients: async () => 0, attachArgv: () => ["/usr/bin/tmux", "-S", "/home/my dir/x.sock"], select: async () => {} }
    expect(await q.open(odd, { project: "/p", size: 0.45, force: true })).toMatchObject({ kind: "failed", why: expect.stringContaining("would not reach the pane intact") })
    expect(l.calls).toEqual([])
  })
})

describe.skipIf(!OK)("through the controller, with tmux for real (the pane's launcher is fake)", () => {
  const term = (stateDir: string) => ({ stateDir, tmuxBin: TMUX!, pollMs: 0, startWaitMs: 200, sendWaitMs: 200 })

  test("autoSplit: the first session opens the pane with the exact argv (the model's session_start and /sessions new); with a client attached it does not; /split always does", async () => {
    const { stateDir } = stateRoot()
    const dir = realpathSync(tempDir())
    writeFileSync(join(dir, "README.md"), "# demo\n")
    const l = fakeLauncher()
    const u = await startUi({
      dir,
      skipPermissions: true,
      terminal: { ...term(stateDir), pane: { env: WT_ENV, launch: l.launch, find: () => FAKE_WT, user: "me", graceMs: 0, verifyMs: 0 } },
      height: 50,
      responses: [reply({ calls: [{ name: "session_start", arguments: { name: "dev", command: "exec cat" } }] }), reply({ text: "Done." })],
    })
    sockets.add(u.controller.terminal!.socket)
    try {
      await u.ready()
      u.controller.submit("go")
      await u.until((f) => f.includes("Done.") && f.includes("Ask chimp anything"), "answer")
      const srv = u.controller.terminal!.server()
      expect(l.calls).toHaveLength(1)
      expect(l.calls[0]!.argv).toEqual([FAKE_WT, "-w", "0", "split-pane", "-V", "--size", "0.45", "--title", `chimp · ${basename(dir)}`, "wsl.exe", "-d", "Ubuntu", "-u", "me", "--cd", dir, "-e", ...srv.attachArgv()])
      expect(l.calls[0]!.env).toEqual({ PATH: "/usr/bin:/bin", WSL_DISTRO_NAME: "Ubuntu", WSL_INTEROP: "/run/WSL/123_interop" })
      await u.until((f) => f.includes("Terminal sessions in a pane on the right"), "opened notice")
      // un cliente de verdad (el panel, en un pty de script): otra sesión ya no abre otro panel
      if (SCRIPT) {
        const client = Bun.spawn(["/usr/bin/script", "-qfc", srv.attachArgv().map(shQuote).join(" "), "/dev/null"], { env: { PATH: "/usr/bin:/bin", TERM: "xterm-256color", LANG: "C.UTF-8" }, stdin: "pipe", stdout: "ignore", stderr: "ignore" })
        try {
          for (let i = 0; i < 100 && (await srv.clients()) !== 1; i++) await Bun.sleep(50)
          expect(await srv.clients()).toBe(1)
          u.controller.submit("/sessions new web exec cat")
          await u.until((f) => f.includes('Terminal session "web" started'), "web")
          expect(l.calls).toHaveLength(1)
          // /split: siempre
          u.controller.submit("/split")
          for (let i = 0; i < 50 && l.calls.length < 2; i++) await Bun.sleep(40)
          expect(l.calls).toHaveLength(2)
          expect(l.calls[1]!.argv).toEqual(l.calls[0]!.argv)
        } finally {
          client.kill("SIGTERM")
          await client.exited
        }
        for (let i = 0; i < 100 && (await srv.clients()) !== 0; i++) await Bun.sleep(50)
      }
      // sin clientes otra vez: la siguiente sesión abre el panel
      const before = l.calls.length
      u.controller.submit("/sessions new api exec cat")
      await u.until((f) => f.includes('Terminal session "api" started'), "api")
      expect(l.calls).toHaveLength(before + 1)
    } finally {
      await u.close()
    }
  }, 30_000)

  test("autoSplit: only the run's first session among the model's opens a pane; a pane whose client never attaches turns autoSplit off for the run (one warning), /split still opens", async () => {
    const { stateDir } = stateRoot()
    const l = fakeLauncher()
    const u = await startUi({
      skipPermissions: true,
      terminal: { ...term(stateDir), pane: { env: WT_ENV, launch: l.launch, find: () => FAKE_WT, user: "me", graceMs: 0, verifyMs: 300 } },
      height: 50,
      responses: [
        reply({ calls: [{ name: "session_start", arguments: { name: "dev", command: "exec cat" } }] }),
        reply({ calls: [{ name: "session_start", arguments: { name: "db", command: "exec cat" } }] }),
        reply({ text: "Done." }),
      ],
    })
    sockets.add(u.controller.terminal!.socket)
    try {
      await u.ready()
      u.controller.submit("go")
      await u.until((f) => f.includes("Done.") && f.includes("Ask chimp anything"), "answer")
      // dev (la primera de la corrida) abre; db (otra del modelo) no, aunque no haya clientes
      expect(l.calls).toHaveLength(1)
      // el lanzador falso no adjunta a nadie: a los 300 ms autoSplit se apaga y se avisa con /split y el comando
      await u.until((f) => f.includes("The side pane did not attach"), "dead pane")
      u.controller.submit("/sessions new web exec cat")
      await u.until((f) => f.includes('Terminal session "web" started'), "web")
      await Bun.sleep(400)
      expect(l.calls).toHaveLength(1)
      expect(infos(u).match(/The side pane did not attach/g)).toHaveLength(1)
      expect(infos(u)).toContain("attach-session -t '=chimp'")
      u.controller.submit("/split")
      for (let i = 0; i < 50 && l.calls.length < 2; i++) await Bun.sleep(40)
      expect(l.calls).toHaveLength(2)
    } finally {
      await u.close()
    }
  }, 30_000)

  test("autoSplit: a session the user starts opens the pane even when it is not the run's first", async () => {
    const { stateDir } = stateRoot()
    const l = fakeLauncher()
    const u = await startUi({
      skipPermissions: true,
      terminal: { ...term(stateDir), pane: { env: WT_ENV, launch: l.launch, find: () => FAKE_WT, user: "me", graceMs: 0, verifyMs: 0 } },
      height: 50,
      responses: [reply({ calls: [{ name: "session_start", arguments: { name: "db", command: "exec cat" } }] }), reply({ text: "Done." })],
    })
    sockets.add(u.controller.terminal!.socket)
    try {
      await u.ready()
      u.controller.submit("/sessions new dev exec cat")
      await u.until((f) => f.includes('Terminal session "dev" started'), "dev")
      expect(l.calls).toHaveLength(1)
      u.controller.submit("go")
      await u.until((f) => f.includes("Done.") && f.includes("Ask chimp anything"), "answer")
      expect(l.calls).toHaveLength(1)
      u.controller.submit("/sessions new web exec cat")
      await u.until((f) => f.includes('Terminal session "web" started'), "web")
      expect(l.calls).toHaveLength(2)
    } finally {
      await u.close()
    }
  }, 30_000)

  test("/attach: when chimp's interface can not come back (ResumeError) chimp exits through fatal(), which restores the terminal", async () => {
    const { stateDir } = stateRoot()
    const u = await startUi({
      skipPermissions: true,
      terminal: { ...term(stateDir), attach: async () => Promise.reject(new ResumeError(new Error("setRawMode failed"))) },
      height: 50,
      responses: [],
    })
    sockets.add(u.controller.terminal!.socket)
    try {
      await u.ready()
      u.controller.submit("/sessions new dev exec cat")
      await u.until((f) => f.includes('Terminal session "dev" started'), "dev")
      u.controller.submit("/attach")
      for (let i = 0; i < 100 && !u.exited(); i++) await Bun.sleep(30)
      expect(u.exitArgs()).toEqual([{ code: 1, error: expect.any(ResumeError) }])
    } finally {
      await u.close()
    }
  }, 20_000)

  test("sessions.autoSplit false: creating a session opens nothing; /split still does", async () => {
    const { stateDir } = stateRoot()
    const l = fakeLauncher()
    const u = await startUi({
      skipPermissions: true,
      config: { sessions: { enabled: "auto", autoSplit: false, max: 8, splitSize: 0.3 } },
      terminal: { ...term(stateDir), pane: { env: WT_ENV, launch: l.launch, find: () => FAKE_WT } },
      height: 50,
      responses: [],
    })
    sockets.add(u.controller.terminal!.socket)
    try {
      await u.ready()
      u.controller.submit("/split")
      await u.until((f) => f.includes("No terminal sessions in this project yet"), "nothing to show")
      u.controller.submit("/sessions new dev exec cat")
      await u.until((f) => f.includes('Terminal session "dev" started'), "dev")
      expect(l.calls).toEqual([])
      u.controller.submit("/split")
      for (let i = 0; i < 50 && !l.calls.length; i++) await Bun.sleep(40)
      expect(l.calls).toHaveLength(1)
      expect(l.calls[0]!.argv.slice(5, 7)).toEqual(["--size", "0.3"])
      u.controller.submit("/split now")
      await u.until((f) => f.includes("Usage: /split"), "usage")
    } finally {
      await u.close()
    }
  }, 20_000)

  test("outside Windows Terminal: no pane (one hint), /split says why; /attach [name] hands the terminal over (fake runner) on that window and comes back; without a runner it shows the command", async () => {
    const { stateDir } = stateRoot()
    const l = fakeLauncher()
    const runs: { argv: string[]; env: Record<string, string> }[] = []
    // el entorno de la prueba sin WT_SESSION (la suite puede correr dentro de Windows Terminal), con una llave y un TMUX
    const { WT_SESSION: _wt, ...base } = process.env
    const env = { ...base, WSL_DISTRO_NAME: "Ubuntu", TERM: "xterm-256color", GH_TOKEN: WT_ENV.GH_TOKEN, TMUX: WT_ENV.TMUX }
    let current = ""
    const u = await startUi({
      skipPermissions: true,
      terminal: {
        ...term(stateDir),
        env,
        pane: { env, launch: l.launch, find: () => FAKE_WT },
        attach: async (argv, e) => {
          runs.push({ argv, env: e })
          // lo que vería el cliente: la ventana actual de la sesión
          current = Bun.spawnSync([TMUX!, "-S", u.controller.terminal!.socket, "display-message", "-p", "-t", "=chimp:", "#{@chimp_name}"], { env: { PATH: "/usr/bin:/bin" } }).stdout.toString().trim()
          return 0
        },
      },
      height: 50,
      responses: [],
    })
    sockets.add(u.controller.terminal!.socket)
    try {
      await u.ready()
      u.controller.submit("/attach")
      await u.until((f) => f.includes("No terminal sessions in this project yet"), "nothing to attach")
      u.controller.submit("/sessions new dev exec cat")
      await u.until((f) => f.includes('Terminal session "dev" started'), "dev")
      u.controller.submit("/sessions new web exec cat")
      await u.until((f) => f.includes('Terminal session "web" started'), "web")
      expect(l.calls).toEqual([])
      // una sola pista en la corrida
      expect(infos(u).match(/Not inside Windows Terminal, so no side pane/g)).toHaveLength(1)
      u.controller.submit("/split")
      await u.until((f) => f.includes("No side pane: not inside Windows Terminal (WT_SESSION is not set)"), "split refused")
      expect(l.calls).toEqual([])
      u.controller.submit("/attach dev")
      await u.until((f) => f.includes("Back in chimp. The terminal sessions keep running"), "back")
      expect(runs).toHaveLength(1)
      expect(runs[0]!.argv).toEqual(u.controller.terminal!.server().attachArgv())
      expect(current).toBe("dev")
      expect(runs[0]!.env).toEqual(attachEnv(env))
      expect(runs[0]!.env).toMatchObject({ PATH: process.env.PATH!, TERM: "xterm-256color" })
      expect(Object.keys(runs[0]!.env)).not.toContain("GH_TOKEN")
      expect(Object.keys(runs[0]!.env)).not.toContain("TMUX")
      u.controller.submit("/attach nope")
      await u.until((f) => f.includes('No terminal session "nope"'), "unknown")
      u.controller.submit("/attach Bad!")
      await u.until((f) => f.includes('No terminal session "Bad!"'), "bad name")
      expect(runs).toHaveLength(1)
    } finally {
      await u.close()
    }
    // sin forma de suspender la interfaz: el comando para otra terminal
    const v = await startUi({ skipPermissions: true, terminal: term(stateRoot().stateDir), height: 50, responses: [] })
    sockets.add(v.controller.terminal!.socket)
    try {
      await v.ready()
      v.controller.submit("/sessions new dev exec cat")
      await v.until((f) => f.includes('Terminal session "dev" started'), "dev")
      v.controller.submit("/split")
      await v.until((f) => f.includes("No side pane in this run"), "no pane option")
      v.controller.submit("/attach")
      await v.until((f) => f.includes("chimp can not hand this terminal over in this run. Run in another terminal:"), "command shown")
      expect(infos(v)).toContain("attach-session -t '=chimp' (C-b d detaches)")
    } finally {
      await v.close()
    }
  }, 30_000)
})

describe("runSuspended: Ctrl+C while the terminal is tmux's, and an interface that does not come back", () => {
  /** Un proceso falso (sus señales) con los oyentes de siempre de chimp. */
  const fakeProc = () => {
    const proc = new EventEmitter()
    const hits: string[] = []
    proc.on("SIGINT", () => hits.push("opentui"))
    proc.once("SIGINT", () => hits.push("controller-once"))
    proc.on("SIGQUIT", () => hits.push("quit"))
    proc.on("SIGTERM", () => hits.push("term"))
    return { proc, hits }
  }

  test("SIGINT and SIGQUIT are ignored from before suspend() until after resume(), then the same listeners come back in order (SIGTERM untouched)", async () => {
    const { proc, hits } = fakeProc()
    const steps: string[] = []
    const renderer = {
      suspend: async () => {
        proc.emit("SIGINT")
        steps.push("suspend")
      },
      resume: async () => {
        proc.emit("SIGINT")
        proc.emit("SIGQUIT")
        steps.push("resume")
      },
    }
    const code = await runSuspended(renderer, ["/bin/sh", "-c", "exit 3"], { PATH: "/usr/bin:/bin" }, proc)
    expect(code).toBe(3)
    expect(steps).toEqual(["suspend", "resume"])
    expect(hits).toEqual([])
    proc.emit("SIGTERM")
    proc.emit("SIGINT")
    proc.emit("SIGINT")
    proc.emit("SIGQUIT")
    expect(hits).toEqual(["term", "opentui", "controller-once", "opentui", "quit"])
    // el proceso de verdad tiene lo que hace falta
    expect(typeof process.rawListeners).toBe("function")
    expect(SUSPEND_IGNORED).toEqual(["SIGINT", "SIGQUIT"])
    const restore = ignoreSignals(proc, ["SIGHUP"])
    expect(proc.listenerCount("SIGHUP")).toBe(1)
    restore()
    expect(proc.listenerCount("SIGHUP")).toBe(0)
  })

  test("a resume() that fails is a ResumeError (the controller exits through fatal()); a command that can not start is a plain error after resuming", async () => {
    const { proc, hits } = fakeProc()
    const bad = { suspend: async () => {}, resume: async () => Promise.reject(new Error("setRawMode failed")) }
    const e = await runSuspended(bad, ["/bin/true"], { PATH: "/usr/bin:/bin" }, proc).catch((x: unknown) => x)
    expect(e).toBeInstanceOf(ResumeError)
    expect((e as Error).message).toContain("setRawMode failed")
    let resumed = 0
    const ok = { suspend: async () => {}, resume: async () => void resumed++ }
    const f = await runSuspended(ok, ["/nonexistent/chimp-no-such-binary"], { PATH: "/usr/bin:/bin" }, proc).catch((x: unknown) => x)
    expect(f).toBeInstanceOf(Error)
    expect(f).not.toBeInstanceOf(ResumeError)
    expect(resumed).toBe(1)
    // suspend() a medias: se intenta volver; si tampoco, ResumeError
    const half = { suspend: async () => Promise.reject(new Error("no tty")), resume: async () => Promise.reject(new Error("still no tty")) }
    expect(await runSuspended(half, ["/bin/true"], { PATH: "/usr/bin:/bin" }, proc).catch((x: unknown) => x)).toBeInstanceOf(ResumeError)
    proc.emit("SIGINT")
    expect(hits).toEqual(["opentui", "controller-once"])
  })
})

describe.skipIf(!SCRIPT)("/attach with a real OpenTUI renderer (in a pty from script)", () => {
  test("runSuspended: the child gets every key while chimp is suspended, its exit code comes back, and chimp reads keys again after", async () => {
    const d = tempDir()
    const out = join(d, "probe")
    const fixture = join(import.meta.dir, "fixtures", "attach-probe.ts")
    const p = Bun.spawn(["/usr/bin/script", "-qfc", `${shQuote(process.execPath)} ${shQuote(fixture)}`, "/dev/null"], {
      env: { PATH: "/usr/bin:/bin", TERM: "xterm-256color", LANG: "C.UTF-8", HOME: process.env.HOME ?? d, OUT: out },
      stdin: "pipe",
      stdout: "ignore",
      stderr: "ignore",
    })
    const wait = async (f: string) => {
      for (let i = 0; i < 200 && !existsSync(f); i++) await Bun.sleep(50)
      expect(existsSync(f)).toBe(true)
    }
    try {
      await wait(out + ".suspending")
      await Bun.sleep(600)
      p.stdin.write("abcdef")
      p.stdin.flush()
      await wait(out + ".resumed")
      await Bun.sleep(300)
      p.stdin.write("xyz")
      p.stdin.flush()
      await wait(out + ".json")
    } finally {
      p.kill("SIGTERM")
      await p.exited
    }
    expect(readFileSync(out + ".child", "utf8")).toBe("abcdef")
    expect(JSON.parse(readFileSync(out + ".json", "utf8"))).toEqual({ code: 7, keys: ["x", "y", "z"] })
  }, 30_000)
})

describe.skipIf(!LIVE || !OK || !BWRAP)("live (CHIMP_LIVE=1): a real jailed session with an HTTP server", () => {
  test("session_start runs python's HTTP server in the jail; session_read lists its port and shows its screen; no pane is opened", async () => {
    const { root, state, stateDir } = stateRoot()
    const home = join(root, "home")
    mkdirSync(home, { recursive: true })
    const dir = realpathSync(tempDir())
    writeFileSync(join(dir, "index.html"), "<h1>chimp</h1>\n")
    const u = await startUi({
      dir,
      skipPermissions: true,
      sandbox: { home, env: {}, uid: UID, tmpBase: tempDir("chimp-sbx-base-"), configDir: join(home, ".config", "chimp"), hidden: [state] },
      terminal: { stateDir, tmuxBin: TMUX!, pollMs: 0, startWaitMs: 1500, sendWaitMs: 300 },
      height: 50,
      responses: [
        reply({ calls: [{ name: "session_start", arguments: { name: "web", command: "exec python3 -u -m http.server 0 --bind 127.0.0.1" } }] }),
        reply({ calls: [{ name: "session_read", arguments: {} }] }),
        reply({ calls: [{ name: "session_read", arguments: { name: "web" } }] }),
        reply({ text: "Half." }),
        reply({ calls: [{ name: "session_stop", arguments: { name: "web" } }] }),
        reply({ text: "Done." }),
      ],
    })
    sockets.add(u.controller.terminal!.socket)
    try {
      await u.ready()
      expect(u.controller.jail?.status().kind).toBe("jailed")
      u.controller.submit("go")
      await u.until((f) => f.includes("Half.") && f.includes("Ask chimp anything"), "answer")
      let outs = u.controller.agent!.messages.filter((m) => m.role === "tool").map((m) => String(m.content))
      expect(outs[0]).toContain('Terminal session "web" started in the sandbox')
      const port = /Serving HTTP on 127\.0\.0\.1 port (\d+)/.exec(outs[2]!)?.[1]
      expect(port).toBeDefined()
      expect(outs[1]).toMatch(new RegExp(`web\\s+running.*:${port}`))
      // el servidor (en la jaula, en tmux) contesta desde fuera mientras la sesión vive (la red está encendida)
      expect(await (await fetch(`http://127.0.0.1:${port}/index.html`)).text()).toContain("<h1>chimp</h1>")
      u.controller.submit("go on")
      await u.until((f) => f.includes("Done.") && f.includes("Ask chimp anything"), "stop")
      outs = u.controller.agent!.messages.filter((m) => m.role === "tool").map((m) => String(m.content))
      expect(outs[3]).toBe(`Terminal session "web" stopped; :${port} no longer listening.`)
      // sin la opción del panel no hay panel (y nunca wt.exe)
      expect(u.controller.pane).toBeNull()
    } finally {
      await u.close()
    }
  }, 60_000)
})
