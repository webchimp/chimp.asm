// La jaula de bubblewrap (src/sandbox/bwrap.ts): el armado de las opciones (con `exists` falso), la prueba de que
// bwrap sirve, la línea de ayuda y, si bwrap funciona aquí, la jaula de verdad sobre un HOME temporal (fuera de /tmp,
// que es escribible dentro de la jaula) con .ssh, llaves de chimp y cachés falsas. Nunca toca los archivos del usuario.
import { afterAll, describe, expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import {
  bwrapArgs,
  DEFAULT_HIDDEN,
  DEFAULT_WRITABLE_CACHES,
  probeBwrap,
  SANDBOX_HINT,
  sandboxHint,
  sandboxMounts,
  statKind,
  wrapArgv,
  type SandboxPlan,
  type SandboxSettings,
} from "../src/sandbox/bwrap"

const H = "/home/u"
const P = "/home/u/work/app"
const ON: SandboxSettings = { mode: "on", network: true, writable: [], hidden: [] }

/** Un `exists` falso: las rutas de `dirs` son carpetas y las de `files`, archivos; lo demás no existe. */
function fake(dirs: string[] = [], files: string[] = []): SandboxPlan["exists"] {
  return (p) => (dirs.includes(p) ? "dir" : files.includes(p) ? "file" : null)
}

function plan(o: Partial<SandboxPlan> = {}, s: Partial<SandboxSettings> = {}): SandboxPlan {
  return { project: P, cwd: P, home: H, settings: { ...ON, ...s }, exists: fake([P]), ...o }
}

/** Los destinos de cada `--bind X X` (en orden). */
function binds(args: string[]): string[] {
  const out: string[] = []
  args.forEach((a, i) => {
    if (a === "--bind") {
      expect(args[i + 1]).toBe(args[i + 2]!)
      out.push(args[i + 1]!)
    }
  })
  return out
}

function after(args: string[], flag: string): string[] {
  return args.flatMap((a, i) => (a === flag ? [args[i + 1]!] : []))
}

describe("bwrapArgs", () => {
  test("read-only system, fresh /dev and /proc, project and /tmp writable, dies with chimp, network on", () => {
    const a = bwrapArgs(plan())
    expect(a.slice(0, 7)).toEqual(["--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc"])
    expect(binds(a)).toEqual([P, "/tmp"])
    expect(a).toContain("--die-with-parent")
    expect(a).not.toContain("--unshare-net")
    expect(after(a, "--chdir")).toEqual([P])
  })

  test("network: false unshares the network", () => {
    expect(bwrapArgs(plan({}, { network: false }))).toContain("--unshare-net")
  })

  test("a cwd outside the project is writable too; one inside it is not bound twice", () => {
    expect(binds(bwrapArgs(plan({ cwd: "/srv/other", exists: fake([P, "/srv/other"]) })))).toEqual([P, "/srv/other", "/tmp"])
    expect(binds(bwrapArgs(plan({ cwd: `${P}/src`, exists: fake([P, `${P}/src`]) })))).toEqual([P, "/tmp"])
    expect(after(bwrapArgs(plan({ cwd: `${P}/src` })), "--chdir")).toEqual([`${P}/src`])
  })

  test("only the default caches that exist are writable", () => {
    expect(DEFAULT_WRITABLE_CACHES).toEqual([".cache", ".npm", ".bun/install/cache", ".yarn", ".pnpm-store", ".cargo/registry", ".cargo/git", "go/pkg", ".m2", ".gradle"])
    const a = bwrapArgs(plan({ exists: fake([P, `${H}/.cache`, `${H}/.bun/install/cache`, `${H}/go/pkg`]) }))
    expect(binds(a)).toEqual([P, "/tmp", `${H}/.cache`, `${H}/.bun/install/cache`, `${H}/go/pkg`])
  })

  test("the user's writable paths: absolute or ~/, existing, never /, HOME, an ancestor of HOME, a hidden folder or chimp's data", () => {
    const dirs = [P, "/data/shared", `${H}/notes`, `${H}/.config`, `${H}/.ssh/sub`, `${H}/.local/share`, `${H}/.local/share/chimp`, "/home", H, "/"]
    const s = { writable: ["/data/shared", "~/notes", "rel/dir", "/", "~", "/home", "~/.config", "~/.ssh/sub", "~/.local/share", "~/.local/share/chimp/x", "~/missing", "/data/shared/"] }
    const p = plan({ exists: fake(dirs) }, s)
    expect(binds(bwrapArgs(p))).toEqual([P, "/tmp", "/data/shared", `${H}/notes`])
    const dropped = Object.fromEntries(sandboxMounts(p).dropped.map((d) => [d.path, d.why]))
    expect(dropped["rel/dir"]).toContain("absolute")
    expect(dropped["/"]).toContain("whole")
    expect(dropped["~"]).toContain("home")
    expect(dropped["/home"]).toContain("home")
    expect(dropped["~/.config"]).toContain("hidden")
    expect(dropped["~/.ssh/sub"]).toContain("hidden")
    expect(dropped["~/.local/share"]).toContain("chimp")
    expect(dropped["~/.local/share/chimp/x"]).toContain("chimp")
    expect(dropped["~/missing"]).toContain("exist")
  })

  test("extra read-only paths (e.g. an XDG data folder) stay read-only", () => {
    const p = plan({ exists: fake([P, "/xdg/data", "/xdg/data/chimp"]), readonly: ["/xdg/data/chimp"] }, { writable: ["/xdg/data"] })
    expect(binds(bwrapArgs(p))).toEqual([P, "/tmp"])
    expect(sandboxMounts(p).dropped[0]!.why).toContain("chimp")
  })

  test("hidden folders get an empty tmpfs, a hidden file an unreadable /dev/null, after every writable bind", () => {
    expect(DEFAULT_HIDDEN).toEqual([".config/chimp", ".ssh", ".aws", ".gnupg", ".config/gh", ".docker", ".kube", ".netrc"])
    const dirs = [P, `${H}/.cache`, `${H}/.ssh`, `${H}/.config/chimp`, `${H}/.kube`, `${H}/.vault`, `${P}/.secrets`]
    const p = plan({ exists: fake(dirs, [`${H}/.netrc`]) }, { hidden: ["~/.vault", `${P}/.secrets`, "~/nothere", "relative"] })
    const a = bwrapArgs(p)
    // lo que el usuario tapó dentro del proyecto no le quita la escritura al proyecto
    expect(binds(a)).toEqual([P, "/tmp", `${H}/.cache`])
    expect(after(a, "--tmpfs")).toEqual([`${H}/.config/chimp`, `${H}/.ssh`, `${H}/.kube`, `${H}/.vault`, `${P}/.secrets`])
    const i = a.indexOf(`${H}/.netrc`)
    expect(a.slice(i - 2, i + 1)).toEqual(["--ro-bind", "/dev/null", `${H}/.netrc`])
    // las máscaras van después de los binds: un oculto dentro de algo escribible sigue oculto
    const lastBind = a.lastIndexOf("--bind")
    expect(a.indexOf("--tmpfs")).toBeGreaterThan(lastBind)
    expect(sandboxMounts(p).dropped.map((d) => d.path)).toEqual(["relative"])
  })

  test("a hidden path cannot be / or swallow the project", () => {
    const p = plan({ exists: fake([P, "/home", H, "/"]) }, { hidden: ["/", "~", "/home/u/work"] })
    expect(after(bwrapArgs(p), "--tmpfs")).toEqual([])
    expect(sandboxMounts(p).dropped.map((d) => d.path)).toEqual(["/", "~", "/home/u/work"])
  })

  test("paths with spaces and outside HOME are single argv entries (no shell quoting)", () => {
    const proj = "/srv/my work/the app"
    const a = bwrapArgs(plan({ project: proj, cwd: proj, exists: fake([proj]) }))
    expect(binds(a)).toEqual([proj, "/tmp"])
    expect(a.filter((x) => x === proj).length).toBe(3)
  })

  test("the project itself can not be /, HOME or hold a hidden folder", () => {
    for (const proj of ["/", H, "/home", `${H}/.config`, `${H}/.ssh/x`]) {
      const a = bwrapArgs(plan({ project: proj, cwd: proj, exists: fake([proj]) }))
      expect(binds(a)).toEqual(["/tmp"])
    }
  })

  test("a HOME under /tmp (tests) keeps /tmp writable and its hidden folders masked", () => {
    const h = "/tmp/home-x"
    const p = plan({ home: h, project: "/tmp/proj", cwd: "/tmp/proj", exists: fake(["/tmp/proj", `${h}/.ssh`]) })
    const a = bwrapArgs(p)
    expect(binds(a)).toEqual(["/tmp"])
    expect(after(a, "--tmpfs")).toEqual([`${h}/.ssh`])
  })

  test("wrapArgv puts the binary first and the command after --", () => {
    expect(wrapArgv("/usr/bin/bwrap", ["--ro-bind", "/", "/"], ["/bin/bash", "-c", "--", "echo hi"])).toEqual([
      "/usr/bin/bwrap",
      "--ro-bind",
      "/",
      "/",
      "--",
      "/bin/bash",
      "-c",
      "--",
      "echo hi",
    ])
  })
})

describe("probeBwrap", () => {
  test("not installed: not ok, with the install hint", () => {
    const r = probeBwrap({ which: () => null, run: () => ({ code: 0, stderr: "" }) })
    expect(r.ok).toBe(false)
    expect(r.bin).toBeNull()
    expect(r.why).toContain("apt install bubblewrap")
  })

  test("installed but failing (no user namespaces): not ok, with bwrap's own message", () => {
    const r = probeBwrap({ which: () => "/usr/bin/bwrap", run: () => ({ code: 1, stderr: "bwrap: setting up uid map: Permission denied\n" }) })
    expect(r).toEqual({ ok: false, bin: "/usr/bin/bwrap", why: "bwrap does not work here: bwrap: setting up uid map: Permission denied" })
  })

  test("working: runs a tiny read-only jail with the cage's own options", () => {
    const seen: string[][] = []
    const r = probeBwrap({
      which: () => "/usr/bin/bwrap",
      run: (argv) => {
        seen.push(argv)
        return { code: 0, stderr: "" }
      },
    })
    expect(r).toEqual({ ok: true, bin: "/usr/bin/bwrap" })
    expect(seen[0]!.slice(0, 6)).toEqual(["/usr/bin/bwrap", "--ro-bind", "/", "/", "--dev", "/dev"])
    expect(seen[0]!.at(-1)).toBe("true")
  })

  test("the real probe runs once and is cached", () => {
    expect(probeBwrap()).toBe(probeBwrap())
  })
})

describe("sandboxHint", () => {
  test("read-only file system and permission denied outside the writable paths get the hint", () => {
    expect(sandboxHint("touch: cannot touch '/home/u/x': Read-only file system")).toBe(SANDBOX_HINT)
    expect(sandboxHint("error: EROFS: read-only file system, open '/etc/x'")).toBe(SANDBOX_HINT)
    expect(sandboxHint("git@github.com: Permission denied (publickey).")).toBe(SANDBOX_HINT)
    expect(sandboxHint("mkdir: cannot create directory '/opt/x': Permission denied", { writable: [P] })).toBe(SANDBOX_HINT)
    expect(SANDBOX_HINT).toContain("sandbox: false")
  })

  test("permission denied inside the writable paths (or relative) is not the sandbox", () => {
    expect(sandboxHint(`bash: ${P}/run.sh: Permission denied`, { writable: [P, "/tmp"] })).toBeNull()
    expect(sandboxHint("bash: ./run.sh: Permission denied", { writable: [P] })).toBeNull()
  })

  test("a hidden path that is missing or unreadable gets the hint", () => {
    expect(sandboxHint("cat: /home/u/.config/chimp/secrets.json: No such file or directory")).toBe(SANDBOX_HINT)
    expect(sandboxHint('Load key "/home/u/.ssh/id_ed25519": No such file or directory')).toBe(SANDBOX_HINT)
    expect(sandboxHint("cat: /home/u/.vault/k: No such file or directory", { hidden: ["/home/u/.vault"] })).toBe(SANDBOX_HINT)
  })

  test("ordinary output and errors get nothing", () => {
    expect(sandboxHint("")).toBeNull()
    expect(sandboxHint("all 12 tests passed")).toBeNull()
    expect(sandboxHint("cat: missing.txt: No such file or directory")).toBeNull()
    expect(sandboxHint("error TS2304: Cannot find name 'x'")).toBeNull()
  })
})

// --- la jaula de verdad ---

const probe = probeBwrap()
const roots: string[] = []
afterAll(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true })
})

/** Un HOME falso fuera de /tmp (en /tmp todo es escribible dentro de la jaula) con un proyecto que tiene un espacio. */
function world() {
  const root = mkdtempSync("/var/tmp/chimp-sbx-test-")
  roots.push(root)
  const home = join(root, "home")
  const project = join(home, "work", "my proj")
  for (const d of [project, `${home}/.ssh`, `${home}/.config/chimp`, `${home}/.cache`, `${home}/.local/share/chimp`]) mkdirSync(d, { recursive: true })
  writeFileSync(`${home}/.ssh/id_test`, "FAKE-KEY")
  writeFileSync(`${home}/.config/chimp/secrets.json`, '{"k":"FAKE-SECRET"}')
  writeFileSync(`${home}/.local/share/chimp/session.json`, "{}")
  writeFileSync(`${home}/.netrc`, "machine example.com password FAKE")
  return { root, home, project }
}

async function jailed(w: { home: string; project: string }, cmd: string, s: Partial<SandboxSettings> = {}) {
  const p: SandboxPlan = { project: w.project, cwd: w.project, home: w.home, settings: { ...ON, ...s }, exists: statKind }
  const argv = wrapArgv(probe.bin!, bwrapArgs(p), ["/bin/bash", "-c", "--", cmd])
  const proc = Bun.spawn(argv, { cwd: w.project, env: { PATH: "/usr/bin:/bin", HOME: w.home }, stdout: "pipe", stderr: "pipe" })
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited])
  return { out, err, code }
}

describe.skipIf(!probe.ok)("the real jail", () => {
  test("the project, /tmp and the caches are writable", async () => {
    const w = world()
    const r = await jailed(w, 'echo hi > "./a.txt" && touch "$HOME/.cache/c" && t=$(mktemp) && rm "$t" && echo ok')
    expect(r).toMatchObject({ code: 0, out: "ok\n" })
    expect(readFileSync(join(w.project, "a.txt"), "utf8")).toBe("hi\n")
    expect(existsSync(`${w.home}/.cache/c`)).toBe(true)
  })

  test("HOME and chimp's data are read-only (EROFS) and the output gets the hint", async () => {
    const w = world()
    for (const target of ["$HOME/x", "$HOME/.local/share/chimp/x"]) {
      const r = await jailed(w, `touch "${target}"`)
      expect(r.code).not.toBe(0)
      expect(r.err).toContain("Read-only file system")
      expect(sandboxHint(r.err)).toBe(SANDBOX_HINT)
    }
    expect(existsSync(`${w.home}/x`)).toBe(false)
  })

  test.skipIf(!existsSync("/mnt/c"))("Windows drives are read-only", async () => {
    const w = world()
    const name = `/mnt/c/chimp-sbx-${process.pid}-${Date.now()}`
    try {
      const r = await jailed(w, `touch "${name}"`)
      expect(r.code).not.toBe(0)
      expect(r.err).toContain("Read-only file system")
    } finally {
      rmSync(name, { force: true })
    }
  })

  test("chimp's keys, ~/.ssh and ~/.netrc are hidden", async () => {
    const w = world()
    const keys = await jailed(w, 'cat "$HOME/.config/chimp/secrets.json"')
    expect(keys.code).not.toBe(0)
    expect(keys.err).toContain("No such file or directory")
    expect(keys.out).not.toContain("FAKE")
    expect(sandboxHint(keys.err)).toBe(SANDBOX_HINT)
    const ssh = await jailed(w, 'ls -A "$HOME/.ssh"; echo "[$(cat "$HOME/.netrc" 2>/dev/null)]"')
    expect(ssh.out).toBe("[]\n")
    // y afuera siguen intactos
    expect(readFileSync(`${w.home}/.ssh/id_test`, "utf8")).toBe("FAKE-KEY")
  })

  test("network: false can not reach a server on 127.0.0.1; network: true can", async () => {
    const w = world()
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("pong") })
    try {
      const cmd = `exec 3<>/dev/tcp/127.0.0.1/${server.port} && echo connected`
      expect((await jailed(w, cmd, { network: true })).out).toBe("connected\n")
      const off = await jailed(w, cmd, { network: false })
      expect(off.code).not.toBe(0)
      expect(off.out).toBe("")
    } finally {
      server.stop(true)
    }
  })

  test("per-command cost of the jail", async () => {
    const w = world()
    const p: SandboxPlan = { project: w.project, cwd: w.project, home: w.home, settings: ON, exists: statKind }
    const env = { PATH: "/usr/bin:/bin", HOME: w.home }
    const time = async (argv: string[]) => {
      const ms: number[] = []
      for (let i = 0; i < 15; i++) {
        const t = performance.now()
        await Bun.spawn(argv, { cwd: w.project, env, stdout: "ignore", stderr: "ignore" }).exited
        ms.push(performance.now() - t)
      }
      return ms.sort((a, b) => a - b)[7]!
    }
    const inner = ["/bin/bash", "-c", "--", "true"]
    const plain = await time(inner)
    const caged = await time(wrapArgv(probe.bin!, bwrapArgs(p), inner))
    console.log(`sandbox cost: bash ${plain.toFixed(1)} ms, bwrap+bash ${caged.toFixed(1)} ms (+${(caged - plain).toFixed(1)} ms per command, median of 15)`)
    expect(caged).toBeLessThan(1000)
  })
})
