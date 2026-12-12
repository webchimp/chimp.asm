// SP10 tarea 1: el comando de una ventana de tmux (term/window-command.ts). El citado (comillas, $, ;, saltos de línea),
// el entorno explícito (`env -i`, sin TMUX ni llaves), la carpeta /tmp propia de la ventana y, con bwrap de verdad (se
// salta si no sirve), la jaula: no escribe fuera del proyecto, no ve ~/.ssh ni la carpeta de los sockets de tmux (tampoco
// si XDG_STATE_HOME la mueve fuera de HOME) y el filtro seccomp por `3<` está activo. Todo con un HOME falso en /var/tmp;
// la cadena se corre con /bin/sh, como la corre tmux (term-tmux.test.ts la corre en tmux de verdad).
import { afterAll, describe, expect, test } from "bun:test"
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { bwrapArgs, jailCacheDir, probeBwrap, projectHash, sandboxRuntimeDir, type SandboxPlan, type SandboxSettings } from "../src/sandbox/bwrap"
import { BashJail, jailedArgs, jailSystem } from "../src/sandbox/runtime"
import { badNameError, projectStateDir, shQuote, validSessionName, WINDOW_TERM, windowCommand, windowDir } from "../src/term/window-command"
import type { JailInfo } from "../src/tools/types"
import { chimpStateDir } from "../src/xdg"

const ON: SandboxSettings = { mode: "on", network: true, writable: [], hidden: [] }
const UID = process.getuid?.() ?? 0
const PY = ["/usr/bin/python3", "/bin/python3"].find((p) => existsSync(p))
const probe = probeBwrap()

const scratch: string[] = []
afterAll(() => {
  for (const d of scratch.splice(0)) rmSync(d, { recursive: true, force: true })
})

/** Un HOME falso en /var/tmp con un proyecto, una carpeta de fuera, una llave falsa y la carpeta de estado de tmux. */
function world(stateOutside = false) {
  const root = mkdtempSync("/var/tmp/chimp-term-w-")
  scratch.push(root)
  const home = join(root, "home")
  const project = join(home, "work", "my proj")
  const other = join(root, "other")
  const stateDir = stateOutside ? join(root, "xdg-state", "chimp", "tmux") : join(home, ".local", "state", "chimp", "tmux")
  for (const d of [project, other, `${home}/.ssh`, `${home}/.config/chimp`, `${home}/.cache`, stateDir]) mkdirSync(d, { recursive: true })
  writeFileSync(`${home}/.ssh/id_test`, "FAKE-KEY")
  // un "socket" (aquí un archivo) donde vive el de tmux: dentro de la jaula no debe verse
  const sock = join(stateDir, `${projectHash(project)}.sock`)
  writeFileSync(sock, "")
  const jail: JailInfo = {
    bin: probe.bin ?? "/usr/bin/bwrap",
    project,
    home,
    settings: ON,
    tmpDir: join(root, "chimp-sbx-session-unused"),
    configDir: `${home}/.config/chimp`,
    runtimeDir: sandboxRuntimeDir(process.env, UID),
    cacheHome: `${home}/.cache`,
    uid: UID,
    readonly: [],
    ...(stateOutside ? { hidden: [join(root, "xdg-state", "chimp")] } : {}),
  }
  return { root, home, project, other, stateDir, sock, jail }
}

/** Corre la cadena como la corre tmux: `/bin/sh run.sh` (aquí `/bin/sh -c`). */
async function sh(cmd: string, cwd = "/") {
  const p = Bun.spawn(["/bin/sh", "-c", cmd], { cwd, env: { PATH: "/usr/bin:/bin" }, stdin: "ignore", stdout: "pipe", stderr: "pipe" })
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited])
  return { out, err, code }
}

const NASTY = ["it's", `say "hi"`, "$HOME and ${'$'}{PATH}", "a; echo injected", "two\nlines", "back`tick`", "\\;", "'", "", "  spaced  ", "-n", "ñandú · 🐒"]

describe("shQuote and session names", () => {
  test("a quoted word is one literal word for sh: quotes, $, ;, backticks, backslashes and newlines survive", async () => {
    for (const s of NASTY) {
      const r = await sh(`printf '%s|' ${shQuote(s)}`)
      expect(r).toMatchObject({ code: 0, out: `${s}|` })
    }
  })

  test("names: lowercase letters, digits, - and _, 1 to 24, not starting with - or _", () => {
    for (const ok of ["dev", "test-1", "a", "web_2", "0", "x".repeat(24)]) expect(validSessionName(ok)).toBe(true)
    for (const bad of ["", "Dev", "-x", "_x", "a b", "a;b", "x".repeat(25), "../x", "a/b", "dév", "a.b"]) expect(validSessionName(bad)).toBe(false)
    expect(badNameError("A")).toContain("invalid session name")
  })

  test("the window folder is <state>/<project hash>/<name> (the jail cache's hash); a bad name throws", () => {
    expect(windowDir("/s", "/p/x", "dev")).toBe(`/s/${projectHash("/p/x")}/dev`)
    expect(projectStateDir("/s", "/p/x")).toBe(`/s/${projectHash("/p/x")}`)
    expect(jailCacheDir("/c", "/p/x").endsWith(projectHash("/p/x"))).toBe(true)
    expect(() => windowDir("/s", "/p/x", "../../etc")).toThrow("invalid session name")
  })
})

describe("windowCommand without the jail (sandbox: false)", () => {
  test("exec env -i with only the given environment (no TMUX, TMUX_PANE or CLOUDFLARE_API_TOKEN; TERM of tmux) and the command intact", async () => {
    const w = world()
    const env = { PATH: "/usr/bin:/bin", HOME: w.home, TMUX: "/tmp/tmux-0/default,1,0", TMUX_PANE: "%1", CLOUDFLARE_API_TOKEN: "FAKE-CF", FOO: "it's $x; `y`\nz", "BAD NAME": "x" }
    const cmd = `printf '[%s]\\n' "$FOO" "it's" '$HOME' "$TERM"; echo "tmux=[\${TMUX-unset}] pane=[\${TMUX_PANE-unset}] cf=[\${CLOUDFLARE_API_TOKEN-unset}]"; pwd`
    const c = windowCommand(null, w.project, "plain", cmd, env, { sandbox: false, stateDir: w.stateDir })
    expect(c.tmpDir).toBe("")
    expect(c.argv.startsWith("exec '/usr/bin/env' '-i' ")).toBe(true)
    const r = await sh(c.argv, w.project)
    expect(r.code).toBe(0)
    expect(r.out).toBe(`[it's $x; \`y\`\nz]\n[it's]\n[$HOME]\n[${WINDOW_TERM}]\ntmux=[unset] pane=[unset] cf=[unset]\n${w.project}\n`)
    expect(c.argv).not.toContain("FAKE-CF")
  })

  test("every nasty command runs as written (one argument of bash -c)", async () => {
    const w = world()
    for (const s of NASTY) {
      const c = windowCommand(null, w.project, "plain", `printf '%s|' ${shQuote(s)}`, { PATH: "/usr/bin:/bin" }, { sandbox: false, stateDir: w.stateDir })
      expect((await sh(c.argv)).out).toBe(`${s}|`)
    }
    const multi = windowCommand(null, w.project, "plain", "echo one\necho 'two;'\necho \"$((1+2))\"", { PATH: "/usr/bin:/bin" }, { sandbox: false, stateDir: w.stateDir })
    expect((await sh(multi.argv)).out).toBe("one\ntwo;\n3\n")
  })

  test("no credential reaches the string (it is written to run.sh): not by name, not by value; jailed says which one it is", () => {
    const w = world()
    const env = { PATH: "/usr/bin:/bin", HOME: w.home, ACME_API_KEY: "FAKE-VAL-1", MY_SECRET: "FAKE-VAL-2", DB_URI: "postgres://u:FAKE-VAL-3@db/x", OK_VAR: "fine" }
    for (const sandbox of [false, true]) {
      const c = windowCommand(sandbox ? w.jail : null, w.project, "env", "env", env, { sandbox, stateDir: w.stateDir })
      for (const k of ["FAKE-VAL-1", "FAKE-VAL-2", "FAKE-VAL-3", "ACME_API_KEY", "MY_SECRET", "DB_URI"]) expect(c.argv).not.toContain(k)
      expect(c.argv).toContain("'OK_VAR=fine'")
      expect(c.jailed).toBe(sandbox)
    }
  })

  test("errors: a bad name, a jailed window without a jail, a relative state folder or one inside the project", () => {
    const w = world()
    const env = { PATH: "/usr/bin:/bin" }
    expect(() => windowCommand(null, w.project, "Bad", "true", env, { sandbox: false, stateDir: w.stateDir })).toThrow("invalid session name")
    expect(() => windowCommand(null, w.project, "dev", "true", env, { sandbox: true, stateDir: w.stateDir })).toThrow("the sandbox is not active")
    expect(() => windowCommand(w.jail, w.project, "dev", "true", env, { sandbox: true, stateDir: "state" })).toThrow("must be absolute")
    expect(() => windowCommand(w.jail, w.project, "dev", "true", env, { sandbox: true, stateDir: join(w.project, ".state") })).toThrow("can not be inside the project")
  })
})

describe("windowCommand with the jail (the string only)", () => {
  test("bwrap between env -i and bash, --seccomp 3 opened by the string itself (3< filter), a /tmp of its own under the window folder (0700), the state folder masked", () => {
    const w = world(true)
    const env = { PATH: "/usr/bin:/bin", HOME: w.home, GH_TOKEN: "FAKE-GH", DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/0/bus", TMUX: "/tmp/x,1,0" }
    const c = windowCommand(w.jail, w.project, "dev", "echo hi", env, { sandbox: true, stateDir: w.stateDir, cwd: w.other })
    const dir = windowDir(w.stateDir, w.project, "dev")
    expect(c.tmpDir).toBe(join(dir, "tmp"))
    for (const d of [w.stateDir, projectStateDir(w.stateDir, w.project), dir, c.tmpDir]) expect(lstatSync(d).mode & 0o777).toBe(0o700)
    expect(existsSync(`${c.tmpDir}.seccomp`) && existsSync(`${c.tmpDir}.empty`)).toBe(true)
    expect(c.argv.startsWith(`exec '/usr/bin/env' '-i' `)).toBe(true)
    expect(c.argv).toContain(` ${shQuote(w.jail.bin)} `)
    expect(c.argv).toContain(`'--bind' ${shQuote(c.tmpDir)} '/tmp'`)
    expect(c.argv).toContain(`'--seccomp' '3'`)
    expect(c.argv).toContain(`'--chdir' ${shQuote(w.other)}`)
    // la carpeta de estado movida (JailInfo.hidden) se tapa entera; la de los sockets queda debajo (sin máscara propia)
    expect(c.argv).toContain(`'--tmpfs' ${shQuote(join(w.root, "xdg-state", "chimp"))}`)
    const alone = windowCommand({ ...w.jail, hidden: [] }, w.project, "solo", "true", env, { sandbox: true, stateDir: w.stateDir })
    expect(alone.argv).toContain(`'--tmpfs' ${shQuote(w.stateDir)}`)
    expect(c.argv.endsWith(` '-c' '--' 'echo hi' 3< ${shQuote(`${c.tmpDir}.seccomp`)}`)).toBe(true)
    expect(c.argv).not.toContain("FAKE-GH")
    expect(c.argv).not.toContain("DBUS_SESSION_BUS_ADDRESS")
    expect(c.argv).not.toContain("TMUX=")
    expect(c.argv).toContain(`'TERM=${WINDOW_TERM}'`)
    expect(c.argv).toContain("'TMPDIR=/tmp'")
    expect(c.argv).toContain(`'npm_config_cache=${jailCacheDir(w.jail.cacheHome, w.project)}/npm'`)
    // otra vez con el mismo nombre (una ventana viva): no borra nada de su /tmp
    writeFileSync(join(c.tmpDir, "keep"), "x")
    windowCommand(w.jail, w.project, "dev", "echo hi", env, { sandbox: true, stateDir: w.stateDir })
    expect(readFileSync(join(c.tmpDir, "keep"), "utf8")).toBe("x")
  })
})

// La jaula monta / en vivo y solo tapa lo que existe: la carpeta de estado de chimp (donde nacen los sockets de tmux)
// tiene que existir ANTES de la primera jaula, o un proceso enjaulado de larga vida vería el socket cuando chimp lo crea.
describe("chimp's state folder exists before any jail", () => {
  /** Un HOME nuevo SIN ~/.local/state/chimp. */
  function fresh() {
    const root = mkdtempSync("/var/tmp/chimp-term-s-")
    scratch.push(root)
    const home = join(root, "home")
    const project = join(home, "work", "p")
    const tmpBase = join(root, "tmp")
    for (const d of [project, tmpBase]) mkdirSync(d, { recursive: true })
    return { root, home, project, tmpBase }
  }
  /** ¿Los argumentos de bwrap tapan `dir` con un tmpfs vacío? */
  const masks = (args: string[], dir: string) => args.some((a, i) => a === "--tmpfs" && args[i + 1] === dir)

  for (const moved of [false, true]) {
    test(`BashJail.start creates ~/.local/state/chimp${moved ? " and the one XDG_STATE_HOME moves" : ""} (0700) before its first jail (the probe), and the jail masks it`, () => {
      const f = fresh()
      const env = moved ? { HOME: f.home, XDG_STATE_HOME: join(f.root, "xdg-state") } : { HOME: f.home }
      const dirs = [join(f.home, ".local", "state", "chimp"), ...(moved ? [join(f.root, "xdg-state", "chimp")] : [])]
      expect(chimpStateDir(env)).toBe(dirs[dirs.length - 1]!)
      for (const d of dirs) expect(existsSync(d)).toBe(false)
      const plans: SandboxPlan[] = []
      const atProbe: boolean[] = []
      const j = new BashJail({
        ...jailSystem(env),
        tmpBase: f.tmpBase,
        settings: ON,
        project: f.project,
        cwd: f.project,
        notice: () => {},
        noSeed: true,
        probe: () => ({ ok: true, bin: "/usr/bin/bwrap" }),
        probePlan: (p, bin) => {
          plans.push(p)
          atProbe.push(...dirs.map((d) => existsSync(d)))
          return { ok: true, bin }
        },
        version: () => "bubblewrap test",
      })
      try {
        expect(j.start().kind).toBe("jailed")
        expect(atProbe).toEqual(dirs.map(() => true))
        const args = bwrapArgs(plans[0]!)
        for (const d of dirs) {
          expect(statSync(d).mode & 0o777).toBe(0o700)
          expect(masks(args, d)).toBe(true)
        }
      } finally {
        j.dispose()
      }
    })
  }

  test("jailedArgs (every jailed command: bash, jobs, verifier, formatter, opencode, windows) creates it too before planning", () => {
    const f = fresh()
    const state = join(f.home, ".local", "state", "chimp")
    const jail: JailInfo = {
      bin: probe.bin ?? "/usr/bin/bwrap",
      project: f.project,
      home: f.home,
      settings: ON,
      tmpDir: join(f.tmpBase, "chimp-sbx-x"),
      configDir: `${f.home}/.config/chimp`,
      runtimeDir: sandboxRuntimeDir(process.env, UID),
      cacheHome: `${f.home}/.cache`,
      uid: UID,
      readonly: [],
    }
    expect(existsSync(state)).toBe(false)
    const c = jailedArgs(jail, f.project, f.project, ["/bin/true"], { PATH: "/usr/bin:/bin" })
    expect(statSync(state).mode & 0o777).toBe(0o700)
    expect(masks(c.argv, state)).toBe(true)
  })
})

describe.skipIf(!probe.ok)("windowCommand with the real jail", () => {
  for (const outside of [false, true]) {
    test(`does not write outside the project, does not see ~/.ssh nor the tmux sockets (state folder ${outside ? "moved by XDG_STATE_HOME" : "in ~/.local/state"}); /tmp is the window's own`, async () => {
      const w = world(outside)
      const cmd = [
        'echo in > ./inside.txt && echo wrote-inside',
        `touch ${shQuote(join(w.other, "x"))} 2>/dev/null || echo outside-ro`,
        'touch "$HOME/x" 2>/dev/null || echo home-ro',
        'cat "$HOME/.ssh/id_test" 2>/dev/null || echo ssh-hidden',
        `[ -e ${shQuote(w.sock)} ] && echo SOCK-VISIBLE || echo sock-hidden`,
        `ls -A ${shQuote(w.stateDir)} 2>/dev/null | wc -l`,
        'echo t > /tmp/t && echo "tmpdir=$TMPDIR"',
        'echo "tmux=[${TMUX-unset}]"',
      ].join("; ")
      const c = windowCommand(w.jail, w.project, "jail", cmd, { PATH: "/usr/bin:/bin", HOME: w.home, LANG: "C.UTF-8", TMUX: "/tmp/x,1,0" }, { sandbox: true, stateDir: w.stateDir })
      const r = await sh(c.argv, w.project)
      expect(r.out).toBe("wrote-inside\noutside-ro\nhome-ro\nssh-hidden\nsock-hidden\n0\ntmpdir=/tmp\ntmux=[unset]\n")
      expect(r.code).toBe(0)
      expect(readFileSync(join(w.project, "inside.txt"), "utf8")).toBe("in\n")
      expect(existsSync(join(w.other, "x"))).toBe(false)
      expect(readFileSync(join(c.tmpDir, "t"), "utf8")).toBe("t\n")
    })
  }

  test.skipIf(!PY)("seccomp is active through `3<` (AF_VSOCK fails with EAFNOSUPPORT, normal sockets work)", async () => {
    const w = world()
    writeFileSync(
      join(w.project, "vs.py"),
      ["import socket", "s = socket.socket(socket.AF_INET, socket.SOCK_STREAM); s.close(); print('inet ok')", "try:", "    socket.socket(40, socket.SOCK_STREAM); print('vsock open')", "except OSError as e:", "    print('vsock errno', e.errno)", ""].join("\n"),
    )
    const c = windowCommand(w.jail, w.project, "vs", `${PY} vs.py`, { PATH: "/usr/bin:/bin", HOME: w.home }, { sandbox: true, stateDir: w.stateDir })
    const r = await sh(c.argv, w.project)
    expect(r.out).toBe("inet ok\nvsock errno 97\n")
  })
})
