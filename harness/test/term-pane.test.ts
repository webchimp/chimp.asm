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
import { attachCommandText, attachEnv, checkPane, findWt, paneDir, paneEnv, PaneError, paneSize, paneTitle, SidePane, splitArgv, type PaneServer } from "../src/term/pane"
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
  test("only inside Windows Terminal (WT_SESSION), in WSL with a valid distribution name, with wt.exe found", () => {
    const find = () => FAKE_WT
    expect(checkPane({ WSL_DISTRO_NAME: "Ubuntu" }, { find })).toEqual({ ok: false, outside: true, why: "not inside Windows Terminal (WT_SESSION is not set)" })
    expect(checkPane({ WT_SESSION: "x" }, { find })).toEqual({ ok: false, why: "not running in WSL (WSL_DISTRO_NAME is not set)" })
    for (const d of ["Ubuntu;calc", "-x", "a b", 'U"x', "Ubuntu\n", "%PATH%"]) expect(checkPane({ WT_SESSION: "x", WSL_DISTRO_NAME: d }, { find }).ok).toBe(false)
    expect(checkPane({ WT_SESSION: "x", WSL_DISTRO_NAME: "Ubuntu-24.04" }, { find: () => null })).toMatchObject({ ok: false, why: expect.stringContaining("wt.exe was not found") })
    expect(checkPane({ WT_SESSION: "x", WSL_DISTRO_NAME: "Ubuntu-24.04" }, { find })).toEqual({ ok: true, wt: FAKE_WT, distro: "Ubuntu-24.04" })
  })

  test("findWt: an executable wt.exe in the PATH (never one inside the project), or the only user's WindowsApps alias", () => {
    const root = tempDir()
    const bin = join(root, "bin")
    const proj = join(root, "proj")
    mkdirSync(bin)
    mkdirSync(proj)
    writeFileSync(join(bin, "wt.exe"), "MZ", { mode: 0o755 })
    writeFileSync(join(proj, "wt.exe"), "MZ", { mode: 0o755 })
    const users = join(root, "Users")
    expect(findWt({ PATH: `${proj}:${bin}` }, [proj], users)).toBe(join(bin, "wt.exe"))
    expect(findWt({ PATH: `relative:${proj}` }, [proj], users)).toBeNull()
    // sin PATH: el alias de WindowsApps de /mnt/c/Users/<usuario> si hay uno solo (Public y Default no cuentan)
    const alias = (u: string, mode = 0o555) => {
      const d = join(users, u, "AppData", "Local", "Microsoft", "WindowsApps")
      mkdirSync(d, { recursive: true })
      writeFileSync(join(d, "wt.exe"), "", { mode })
      return join(d, "wt.exe")
    }
    const me = alias("Me")
    alias("Public")
    alias("Default")
    expect(findWt({ PATH: "/usr/bin" }, [], users)).toBe(me)
    const other = alias("Other", 0o444)
    expect(findWt({ PATH: "/usr/bin" }, [], users)).toBe(me)
    chmodSync(other, 0o555)
    expect(findWt({ PATH: "/usr/bin" }, [], users)).toBeNull()
    expect(findWt({ PATH: "/usr/bin" }, [], join(root, "nope"))).toBeNull()
  })

  test("the exact argv of wt.exe: split-pane on the right, the size, the title, the distribution, the project and tmux attach to the project's own server", () => {
    const s = new TermServer({ project: "/home/me/web-app", stateDir: "/home/me/.local/state/chimp/tmux", conf: TMUX_CONF, env: { PATH: "/usr/bin:/bin" }, tmuxBin: "/usr/bin/tmux" })
    const argv = splitArgv({ wt: FAKE_WT, distro: "Ubuntu", size: 0.45, project: "/home/me/web-app", attach: s.attachArgv() })
    expect(argv).toEqual([
      FAKE_WT,
      ...["-w", "0", "split-pane", "-V", "--size", "0.45", "--title", "chimp · web-app"],
      ...["wsl.exe", "-d", "Ubuntu", "--cd", "/home/me/web-app", "--"],
      ...["/usr/bin/tmux", "-S", s.socket, "-f", TMUX_CONF, "attach-session", "-t", "=chimp"],
    ])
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
    const argv = splitArgv({ wt: FAKE_WT, distro: "Ubuntu", size: 0.45, project: nasty, attach: ["/usr/bin/tmux", "-S", "/s/x.sock", "attach-session", "-t", "=chimp"] })
    expect(wtSubcommands(argv.slice(1))).toBe(1)
    for (const a of argv) expect(a).not.toMatch(/[;"%\\$`\u0000-\u001f]/)
    expect(argv[argv.indexOf("--cd") + 1]).toBe("/")
    for (const bad of ["/home/my dir/x.sock", "/s/x;calc.sock", "/s/$(id).sock", "/s/x%PATH%.sock", "/s/a\\b", "/s/x'y", ""])
      expect(() => splitArgv({ wt: FAKE_WT, distro: "Ubuntu", size: 0.45, project: "/p", attach: ["/usr/bin/tmux", "-S", bad, "attach-session", "-t", "=chimp"] })).toThrow(PaneError)
    expect(() => splitArgv({ wt: FAKE_WT, distro: "Ubuntu;x", size: 0.45, project: "/p", attach: ["/usr/bin/tmux"] })).toThrow(PaneError)
  })

  test("wt.exe gets only PATH, WSL_DISTRO_NAME and WSL_INTEROP; /attach's tmux client gets the server's environment with the real TERM (no keys, no TMUX)", () => {
    expect(paneEnv(WT_ENV)).toEqual({ PATH: "/usr/bin:/bin", WSL_DISTRO_NAME: "Ubuntu", WSL_INTEROP: "/run/WSL/123_interop" })
    expect(paneEnv({ WSL_DISTRO_NAME: "a;b", WSL_INTEROP: "/run/x y" })).toEqual({ PATH: "/usr/bin:/bin" })
    const a = attachEnv({ ...WT_ENV, TERM: "xterm-256color", COLORTERM: "truecolor", LANG: "C.UTF-8", AWS_SECRET_ACCESS_KEY: "s3cr3t" })
    expect(a).toEqual({ PATH: "/usr/bin:/bin", HOME: "/home/someone", LANG: "C.UTF-8", TERM: "xterm-256color", COLORTERM: "truecolor" })
    expect(attachEnv({ TERM: "x;y" }).TERM).toBe("xterm-256color")
    expect(attachCommandText(["/usr/bin/tmux", "-S", "/a b/s.sock", "attach-session", "-t", "=chimp"])).toBe("/usr/bin/tmux -S '/a b/s.sock' attach-session -t =chimp")
  })

  test("--doctor: wt.exe and the pane's settings, or why there is no pane and the alternative", () => {
    expect(paneDoctorLine({ autoSplit: true, splitSize: 0.45 }, { ok: true, wt: FAKE_WT, distro: "Ubuntu" })).toBe(
      `  pane      Windows Terminal ✓ (${FAKE_WT}) · split-pane on the right at 0.45 · opens with the first session (autoSplit) · wsl.exe -d Ubuntu`,
    )
    expect(paneDoctorLine({ autoSplit: false, splitSize: 0.3 }, { ok: true, wt: FAKE_WT, distro: "Ubuntu" })).toContain("at 0.3 · /split opens it (autoSplit off)")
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
      terminal: { ...term(stateDir), pane: { env: WT_ENV, launch: l.launch, find: () => FAKE_WT, graceMs: 0 } },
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
      expect(l.calls[0]!.argv).toEqual([FAKE_WT, "-w", "0", "split-pane", "-V", "--size", "0.45", "--title", `chimp · ${basename(dir)}`, "wsl.exe", "-d", "Ubuntu", "--cd", dir, "--", ...srv.attachArgv()])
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
      expect(infos(v)).toContain("attach-session -t =chimp (C-b d detaches)")
    } finally {
      await v.close()
    }
  }, 30_000)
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
