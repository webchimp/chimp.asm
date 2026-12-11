// La jaula de bubblewrap (src/sandbox/bwrap.ts): el armado de las opciones (con `exists` falso), la prueba de que
// bwrap sirve, la línea de ayuda, el entorno, la carpeta /tmp de la sesión y, si bwrap funciona aquí, la jaula de verdad
// sobre un HOME temporal en /var/tmp con .ssh, llaves de chimp y cachés falsas. Nunca toca los archivos del usuario: de
// lo real (/mnt/c, el socket de docker, el bus del usuario) solo se revisa que dentro de la jaula NO se alcance.
import { afterAll, describe, expect, test } from "bun:test"
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  bwrapArgs,
  DEFAULT_HIDDEN,
  DEFAULT_WRITABLE_CACHES,
  DOCKER_SOCKETS,
  prepareSandbox,
  probeBwrap,
  realPath,
  SANDBOX_ENV_DENY,
  SANDBOX_HINT,
  sandboxEmptyFile,
  sandboxEnv,
  sandboxEnvDenied,
  sandboxHint,
  sandboxMounts,
  sandboxRuntimeDir,
  statKind,
  trustedBinary,
  wrapArgv,
  type SandboxPlan,
  type SandboxSettings,
} from "../src/sandbox/bwrap"

const H = "/home/u"
const P = "/home/u/work/app"
const TMP = "/tmp/chimp-sbx-s1"
const EMPTY = sandboxEmptyFile(TMP)
const ON: SandboxSettings = { mode: "on", network: true, writable: [], hidden: [] }

/** Un `exists` falso: las rutas de `dirs` son carpetas y las de `files`, archivos; lo demás no existe. */
function fake(dirs: string[] = [], files: string[] = []): SandboxPlan["exists"] {
  return (p) => (dirs.includes(p) ? "dir" : files.includes(p) ? "file" : null)
}

function plan(o: Partial<SandboxPlan> = {}, s: Partial<SandboxSettings> = {}): SandboxPlan {
  return {
    project: P,
    sessionCwd: P,
    chdir: P,
    home: H,
    settings: { ...ON, ...s },
    tmpDir: TMP,
    configDir: `${H}/.config/chimp`,
    runtimeDir: "/run/user/1000",
    uid: 1000,
    exists: fake([P]),
    ...o,
  }
}

/** Los destinos de cada `--bind X X` (en orden; el de /tmp aparte). */
function binds(args: string[]): string[] {
  const out: string[] = []
  args.forEach((a, i) => {
    if (a !== "--bind") return
    if (args[i + 2] === "/tmp") expect(args[i + 1]).toBe(TMP)
    else expect(args[i + 1]).toBe(args[i + 2]!)
    out.push(args[i + 2]!)
  })
  return out
}

function after(args: string[], flag: string): string[] {
  return args.flatMap((a, i) => (a === flag ? [args[i + 1]!] : []))
}

/** Dónde está `flag X` (la primera vez). */
function at(args: string[], flag: string, x: string): number {
  return args.findIndex((a, i) => a === flag && args[i + 1] === x)
}

/** Las carpetas tapadas con un tmpfs de solo lectura (`--perms 0555 --tmpfs X` y, al final, `--remount-ro X`). */
function emptied(args: string[]): string[] {
  const t = after(args, "--tmpfs")
  for (const x of t) {
    const i = at(args, "--tmpfs", x)
    expect(args.slice(i - 2, i)).toEqual(["--perms", "0555"])
    expect(at(args, "--remount-ro", x)).toBeGreaterThan(i)
  }
  return t
}

describe("bwrapArgs", () => {
  test("read-only system, fresh /dev and /proc, the session's own /tmp, project writable, no user namespaces, dies with chimp", () => {
    const a = bwrapArgs(plan())
    expect(a.slice(0, 7)).toEqual(["--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc"])
    expect(binds(a)).toEqual(["/tmp", P])
    expect(a.slice(at(a, "--bind", TMP), at(a, "--bind", TMP) + 3)).toEqual(["--bind", TMP, "/tmp"])
    expect(a).toContain("--die-with-parent")
    expect(a.indexOf("--disable-userns")).toBe(a.indexOf("--unshare-user") + 1)
    expect(a).not.toContain("--unshare-net")
    expect(after(a, "--chdir")).toEqual([P])
  })

  test("network: false unshares the network", () => {
    expect(bwrapArgs(plan({}, { network: false }))).toContain("--unshare-net")
  })

  test("the session folder is writable; the tool's cwd only changes the directory and never unmasks anything", () => {
    expect(binds(bwrapArgs(plan({ sessionCwd: "/srv/other", exists: fake([P, "/srv/other"]) })))).toEqual(["/tmp", P, "/srv/other"])
    expect(binds(bwrapArgs(plan({ sessionCwd: `${P}/src`, exists: fake([P, `${P}/src`]) })))).toEqual(["/tmp", P])
    const out = bwrapArgs(plan({ chdir: "/srv/other", exists: fake([P, "/srv/other"]) }))
    expect(binds(out)).toEqual(["/tmp", P])
    expect(after(out, "--chdir")).toEqual(["/srv/other"])
    // un cwd dentro de ~/.ssh: la carpeta sigue tapada
    const ssh = bwrapArgs(plan({ chdir: `${H}/.ssh`, exists: fake([P, `${H}/.ssh`]) }))
    expect(emptied(ssh)).toContain(`${H}/.ssh`)
    expect(binds(ssh)).toEqual(["/tmp", P])
  })

  test("only the default caches that exist are writable; of ~/.gradle only caches and wrapper", () => {
    expect(DEFAULT_WRITABLE_CACHES).toEqual([".cache", ".npm", ".bun/install/cache", ".yarn", ".pnpm-store", ".cargo/registry", ".cargo/git", "go/pkg", ".m2", ".gradle/caches", ".gradle/wrapper"])
    const a = bwrapArgs(plan({ exists: fake([P, `${H}/.cache`, `${H}/.bun/install/cache`, `${H}/go/pkg`, `${H}/.gradle`, `${H}/.gradle/caches`]) }))
    expect(binds(a)).toEqual(["/tmp", P, `${H}/.cache`, `${H}/.bun/install/cache`, `${H}/go/pkg`, `${H}/.gradle/caches`])
  })

  test("~/.npm/_npx stays read-only inside a writable ~/.npm (an empty read-only folder if it is missing)", () => {
    const has = bwrapArgs(plan({ exists: fake([P, `${H}/.npm`, `${H}/.npm/_npx`]) }))
    expect(binds(has)).toEqual(["/tmp", P, `${H}/.npm`])
    expect(at(has, "--ro-bind", `${H}/.npm/_npx`)).toBeGreaterThan(at(has, "--bind", `${H}/.npm`))
    const missing = bwrapArgs(plan({ exists: fake([P, `${H}/.npm`]) }))
    expect(emptied(missing)).toEqual([`${H}/.npm/_npx`])
    // sin ~/.npm no hace falta
    expect(bwrapArgs(plan()).join(" ")).not.toContain("_npx")
  })

  test("the user's writable paths: absolute or ~/, existing, never /, HOME, an ancestor of HOME, a hidden folder or chimp's data", () => {
    const dirs = [P, "/data/shared", `${H}/notes`, `${H}/.config`, `${H}/.ssh/sub`, `${H}/.local/share`, `${H}/.local/share/chimp`, "/home", H, "/"]
    const s = { writable: ["/data/shared", "~/notes", "rel/dir", "/", "~", "/home", "~/.config", "~/.ssh/sub", "~/.local/share", "~/.local/share/chimp/x", "~/missing", "/data/shared/"] }
    const p = plan({ exists: fake(dirs) }, s)
    expect(binds(bwrapArgs(p))).toEqual(["/tmp", P, "/data/shared", `${H}/notes`])
    const dropped = Object.fromEntries(sandboxMounts(p).dropped.map((d) => [d.path, d.why]))
    expect(dropped["rel/dir"]).toContain("absolute")
    expect(dropped["/"]).toContain("whole")
    expect(dropped["~"]).toContain("home")
    expect(dropped["/home"]).toContain("home")
    expect(dropped["~/.config"]).toContain("hidden")
    expect(dropped["~/.ssh/sub"]).toContain("hidden")
    expect(dropped["~/.local/share"]).toContain("keyrings")
    expect(dropped["~/.local/share/chimp/x"]).toContain("chimp")
    expect(dropped["~/missing"]).toContain("exist")
  })

  test("extra read-only paths (e.g. an XDG data folder) stay read-only", () => {
    const p = plan({ exists: fake([P, "/xdg/data", "/xdg/data/chimp"]), readonly: ["/xdg/data/chimp"] }, { writable: ["/xdg/data"] })
    expect(binds(bwrapArgs(p))).toEqual(["/tmp", P])
    expect(sandboxMounts(p).dropped[0]!.why).toContain("chimp")
  })

  test("hidden folders get an empty read-only tmpfs, a hidden file the empty file, after every writable bind", () => {
    expect(DEFAULT_HIDDEN).toEqual([
      ".config/chimp",
      ".ssh",
      ".aws",
      ".gnupg",
      ".config/gh",
      ".docker",
      ".kube",
      ".netrc",
      ".claude",
      ".git-credentials",
      ".config/git/credentials",
      ".npmrc",
      ".yarnrc.yml",
      ".pypirc",
      ".cargo/credentials.toml",
      ".config/gcloud",
      ".azure",
      ".vault-token",
      ".local/share/keyrings",
      ".password-store",
      ".config/op",
      ".terraform.d",
      ".bash_history",
    ])
    const dirs = [P, `${H}/.cache`, `${H}/.ssh`, `${H}/.config/chimp`, `${H}/.kube`, `${H}/.claude`, `${H}/.password-store`, `${H}/.vault`, `${P}/.secrets`]
    const files = [`${H}/.netrc`, `${H}/.npmrc`, `${H}/.git-credentials`, `${H}/.bash_history`]
    const p = plan({ exists: fake(dirs, files) }, { hidden: ["~/.vault", `${P}/.secrets`, "~/nothere", "relative"] })
    const a = bwrapArgs(p)
    // lo que el usuario tapó dentro del proyecto no le quita la escritura al proyecto
    expect(binds(a)).toEqual(["/tmp", P, `${H}/.cache`])
    expect(emptied(a)).toEqual([`${H}/.config/chimp`, `${H}/.ssh`, `${H}/.kube`, `${H}/.claude`, `${H}/.password-store`, `${H}/.vault`, `${P}/.secrets`])
    for (const f of files) {
      const i = a.indexOf(f)
      expect(a.slice(i - 2, i + 1)).toEqual(["--ro-bind", EMPTY, f])
    }
    expect(a).not.toContain("/dev/null")
    // las máscaras van después de los binds: un oculto dentro de algo escribible sigue oculto
    expect(at(a, "--tmpfs", `${H}/.ssh`)).toBeGreaterThan(a.lastIndexOf("--bind"))
    expect(sandboxMounts(p).dropped.map((d) => d.path)).toEqual(["relative"])
  })

  test("chimp's REAL config folder (XDG_CONFIG_HOME) is hidden too and can not be made writable", () => {
    const cfg = "/xdg/config/chimp"
    const p = plan({ configDir: cfg, exists: fake([P, cfg, "/xdg/config"]) }, { writable: ["/xdg/config"] })
    const a = bwrapArgs(p)
    expect(emptied(a)).toEqual([cfg])
    expect(binds(a)).toEqual(["/tmp", P])
    expect(sandboxMounts(p).dropped).toEqual([{ path: "/xdg/config", why: `contains a hidden folder (${cfg})` }])
  })

  test("a hidden path cannot be / or swallow the project", () => {
    const p = plan({ exists: fake([P, "/home", H, "/"]) }, { hidden: ["/", "~", "/home/u/work"] })
    expect(after(bwrapArgs(p), "--tmpfs")).toEqual([])
    expect(sandboxMounts(p).dropped.map((d) => d.path)).toEqual(["/", "~", "/home/u/work"])
  })

  test("paths with spaces and outside HOME are single argv entries (no shell quoting)", () => {
    const proj = "/srv/my work/the app"
    const a = bwrapArgs(plan({ project: proj, sessionCwd: proj, chdir: proj, exists: fake([proj]) }))
    expect(binds(a)).toEqual(["/tmp", proj])
    expect(a.filter((x) => x === proj).length).toBe(3)
  })

  test("the project itself can not be /, HOME or hold a hidden folder", () => {
    for (const proj of ["/", H, "/home", `${H}/.config`, `${H}/.ssh/x`]) {
      const a = bwrapArgs(plan({ project: proj, sessionCwd: proj, chdir: proj, exists: fake([proj]) }))
      expect(binds(a)).toEqual(["/tmp"])
    }
  })

  test("/mnt, /run/WSL and the user's runtime folder are covered by empty read-only tmpfs before any bind", () => {
    const run = "/run/user/1000"
    const a = bwrapArgs(plan({ exists: fake([P, "/mnt", "/run/WSL", run]) }))
    expect(emptied(a)).toEqual(["/mnt", "/run/WSL", run])
    for (const s of ["/mnt", "/run/WSL", run]) expect(at(a, "--tmpfs", s)).toBeLessThan(at(a, "--bind", TMP))
    // los que no existen (Linux sin WSL) no se montan
    expect(after(bwrapArgs(plan()), "--tmpfs")).toEqual([])
  })

  test("an XDG_RUNTIME_DIR elsewhere is covered too, but never / or a folder holding HOME", () => {
    const a = bwrapArgs(plan({ runtimeDir: "/var/run/xdg-u", exists: fake([P, "/var/run/xdg-u", "/run/user/1000"]) }))
    expect(emptied(a)).toEqual(["/var/run/xdg-u", "/run/user/1000"])
    for (const bad of ["/", "/home", H]) {
      const b = bwrapArgs(plan({ runtimeDir: bad, exists: fake([P, bad]) }))
      expect(after(b, "--tmpfs")).toEqual([])
    }
    expect(sandboxRuntimeDir({ XDG_RUNTIME_DIR: "/run/user/77" }, 1000)).toBe("/run/user/77")
    expect(sandboxRuntimeDir({ XDG_RUNTIME_DIR: "rel" }, 1000)).toBe("/run/user/1000")
    expect(sandboxRuntimeDir({}, 1000)).toBe("/run/user/1000")
  })

  test("a project under /mnt is bound again on top of the hidden /mnt (tmpfs first, then the bind, then read-only)", () => {
    const proj = "/mnt/d/Work/app"
    const a = bwrapArgs(plan({ project: proj, sessionCwd: proj, chdir: proj, exists: fake([proj, "/mnt", "/mnt/c/Users/u/.ssh"]) }, { hidden: ["/mnt/c/Users/u/.ssh"] }))
    expect(binds(a)).toEqual(["/tmp", proj])
    expect(at(a, "--tmpfs", "/mnt")).toBeLessThan(at(a, "--bind", proj))
    expect(at(a, "--remount-ro", "/mnt")).toBeGreaterThan(at(a, "--bind", proj))
    // lo oculto que ya no se ve (debajo de /mnt y fuera de lo escribible) no hace falta taparlo
    expect(emptied(a)).toEqual(["/mnt"])
    expect(after(a, "--chdir")).toEqual([proj])
  })

  test("docker's sockets are covered by the empty file", () => {
    expect(DOCKER_SOCKETS).toEqual(["/var/run/docker.sock", "/run/docker.sock"])
    const a = bwrapArgs(plan({ exists: fake([P], ["/var/run/docker.sock", "/run/docker.sock"]) }))
    for (const s of DOCKER_SOCKETS) expect(a.slice(a.indexOf(s) - 2, a.indexOf(s) + 1)).toEqual(["--ro-bind", EMPTY, s])
    expect(bwrapArgs(plan()).join(" ")).not.toContain("docker.sock")
    // /var/run es un enlace a /run: se tapa la ruta real (bwrap no monta sobre un enlace), una sola vez
    const real = (p: string) => p.replace(/^\/var\/run\//, "/run/")
    const r = bwrapArgs(plan({ exists: fake([P], DOCKER_SOCKETS), realpath: real }))
    expect(r.filter((x) => x.endsWith("docker.sock"))).toEqual(["/run/docker.sock"])
  })

  test(".git stays a mount point with read-only hooks and config (also in the session folder; a worktree's .git file is read-only)", () => {
    const g = `${P}/.git`
    const a = bwrapArgs(plan({ exists: fake([P, g, `${g}/hooks`], [`${g}/config`]) }))
    expect(binds(a)).toEqual(["/tmp", P, g])
    expect(at(a, "--bind", g)).toBeGreaterThan(at(a, "--bind", P))
    expect(at(a, "--ro-bind", `${g}/hooks`)).toBeGreaterThan(at(a, "--bind", g))
    expect(at(a, "--ro-bind", `${g}/config`)).toBeGreaterThan(at(a, "--bind", g))
    // sin hooks: una carpeta vacía de solo lectura (que no se pueda crear)
    expect(emptied(bwrapArgs(plan({ exists: fake([P, g], [`${g}/config`]) })))).toEqual([`${g}/hooks`])
    // worktree
    const w = bwrapArgs(plan({ exists: fake([P], [g]) }))
    expect(at(w, "--ro-bind", g)).toBeGreaterThan(at(w, "--bind", P))
    // la carpeta de la sesión fuera del proyecto, con su propio repositorio
    const s = bwrapArgs(plan({ sessionCwd: "/srv/o", exists: fake([P, "/srv/o", "/srv/o/.git", "/srv/o/.git/hooks"]) }))
    expect(at(s, "--ro-bind", "/srv/o/.git/hooks")).toBeGreaterThan(0)
    // un proyecto que no es escribible no necesita nada
    const r = bwrapArgs(plan({ project: H, sessionCwd: H, chdir: H, exists: fake([H, `${H}/.git`, `${H}/.git/hooks`]) }))
    expect(r.join(" ")).not.toContain(".git")
  })

  test("a HOME under /tmp (tests) is out of sight: the jail's /tmp is the session's own folder", () => {
    const h = "/tmp/home-x"
    const p = plan({ home: h, configDir: `${h}/.config/chimp`, project: "/tmp/proj", sessionCwd: "/tmp/proj", chdir: "/tmp/proj", exists: fake(["/tmp/proj", `${h}/.ssh`]) })
    const a = bwrapArgs(p)
    expect(binds(a)).toEqual(["/tmp", "/tmp/proj"])
    expect(after(a, "--tmpfs")).toEqual([])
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

describe("the jail's environment", () => {
  test("no WSL interop, session bus, runtime folder, docker, ssh-agent, tmux, display or VS Code IPC", () => {
    expect(SANDBOX_ENV_DENY).toEqual(["WSL_INTEROP", "WSLENV", "DBUS_SESSION_BUS_ADDRESS", "XDG_RUNTIME_DIR", "DOCKER_HOST", "SSH_AUTH_SOCK", "TMUX", "TMUX_PANE", "DISPLAY", "WAYLAND_DISPLAY"])
    for (const n of [...SANDBOX_ENV_DENY, "VSCODE_IPC_HOOK", "VSCODE_IPC_HOOK_CLI"]) expect(sandboxEnvDenied(n)).toBe(true)
    for (const n of ["PATH", "HOME", "TERM", "VSCODE_PID", "XDG_CONFIG_HOME"]) expect(sandboxEnvDenied(n)).toBe(false)
    expect(sandboxEnv({ PATH: "/usr/bin", SSH_AUTH_SOCK: "/tmp/ssh-x/agent.1", VSCODE_IPC_HOOK_CLI: "/run/user/1000/vscode-ipc.sock", HOME: H })).toEqual({ PATH: "/usr/bin", HOME: H })
  })
})

const scratch: string[] = []
afterAll(() => {
  for (const r of scratch) rmSync(r, { recursive: true, force: true })
})

describe.skipIf(process.platform === "win32")("prepareSandbox and trustedBinary", () => {
  const uid = process.getuid?.() ?? 0
  test("creates the session's /tmp (0700) and the empty read-only file next to it, and refuses a planted symlink", () => {
    const base = mkdtempSync(join(tmpdir(), "chimp-sbx-prep-"))
    scratch.push(base)
    const dir = join(base, "chimp-sbx-s1")
    prepareSandbox({ tmpDir: dir, uid })
    expect(statSync(dir).mode & 0o777).toBe(0o700)
    const f = sandboxEmptyFile(dir)
    expect(f).toBe(`${dir}.empty`)
    expect(lstatSync(f).size).toBe(0)
    expect(lstatSync(f).mode & 0o777).toBe(0o444)
    // otra vez: no falla; si alguien lo llenó, se vacía
    chmodSync(f, 0o600)
    writeFileSync(f, "x")
    prepareSandbox({ tmpDir: dir, uid })
    expect(lstatSync(f).size).toBe(0)
    const planted = join(base, "planted")
    symlinkSync(base, planted)
    expect(() => prepareSandbox({ tmpDir: planted, uid })).toThrow("not a folder owned by this user")
    expect(() => prepareSandbox({ tmpDir: dir, uid: uid + 1 })).toThrow("owned by this user")
  })

  test("trustedBinary takes the system ones first and skips a PATH entry inside the avoided folders", () => {
    const base = mkdtempSync(join(tmpdir(), "chimp-sbx-bin-"))
    scratch.push(base)
    const name = `chimp-sbx-fake-${process.pid}`
    const proj = join(base, "proj")
    mkdirSync(join(proj, "bin"), { recursive: true })
    mkdirSync(join(base, "tools"))
    for (const d of [join(proj, "bin"), join(base, "tools")]) {
      writeFileSync(join(d, name), "#!/bin/sh\n")
      chmodSync(join(d, name), 0o755)
    }
    const path = `${join(proj, "bin")}:${join(base, "tools")}`
    expect(trustedBinary(name, [proj], path)).toBe(join(base, "tools", name))
    expect(trustedBinary(name, [], path)).toBe(join(proj, "bin", name))
    expect(trustedBinary(name, [proj], `rel:${join(proj, "bin")}`)).toBeUndefined()
    expect(trustedBinary("sh", [], "")).toMatch(/^\/(usr\/)?bin\/sh$/)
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

  test("working: runs a tiny read-only jail with the cage's own options (no user namespaces; no network when it is off)", () => {
    const seen: string[][] = []
    const run = (argv: string[]) => {
      seen.push(argv)
      return { code: 0, stderr: "" }
    }
    const r = probeBwrap({ which: () => "/usr/bin/bwrap", run })
    expect(r).toEqual({ ok: true, bin: "/usr/bin/bwrap" })
    expect(seen[0]!.slice(0, 6)).toEqual(["/usr/bin/bwrap", "--ro-bind", "/", "/", "--dev", "/dev"])
    expect(seen[0]).toContain("--disable-userns")
    expect(seen[0]).toContain("--unshare-user")
    expect(seen[0]).not.toContain("--unshare-net")
    expect(seen[0]!.at(-1)).toBe("true")
    probeBwrap({ which: () => "/usr/bin/bwrap", run, network: false })
    expect(seen[1]).toContain("--unshare-net")
  })

  test("the real probe runs once and is cached (per network setting)", () => {
    expect(probeBwrap()).toBe(probeBwrap())
    expect(probeBwrap({ network: false })).toBe(probeBwrap({ network: false }))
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

  test("ssh without known_hosts and no network get the hint (the network ones not when the network is on)", () => {
    expect(sandboxHint("Host key verification failed.\nfatal: Could not read from remote repository.")).toBe(SANDBOX_HINT)
    expect(sandboxHint("curl: (6) Could not resolve host: example.com")).toBe(SANDBOX_HINT)
    expect(sandboxHint("ping: connect: Network is unreachable", { network: false })).toBe(SANDBOX_HINT)
    expect(sandboxHint("curl: (6) Could not resolve host: example.com", { network: true })).toBeNull()
  })

  test("permission denied inside the writable paths (or relative) is not the sandbox; ~/x is read with home", () => {
    expect(sandboxHint(`bash: ${P}/run.sh: Permission denied`, { writable: [P, "/tmp"] })).toBeNull()
    expect(sandboxHint("bash: ./run.sh: Permission denied", { writable: [P] })).toBeNull()
    expect(sandboxHint("bash: ~/work/app/run.sh: Permission denied", { writable: [P], home: H })).toBeNull()
    expect(sandboxHint("bash: ~/bin/x: Permission denied", { writable: [P], home: H })).toBe(SANDBOX_HINT)
    expect(sandboxHint("bash: ~/bin/x: Permission denied", { writable: [P] })).toBe(SANDBOX_HINT)
  })

  test("a hidden path that is missing or unreadable gets the hint", () => {
    expect(sandboxHint("cat: /home/u/.config/chimp/secrets.json: No such file or directory")).toBe(SANDBOX_HINT)
    expect(sandboxHint('Load key "/home/u/.ssh/id_ed25519": No such file or directory')).toBe(SANDBOX_HINT)
    expect(sandboxHint("cat: /home/u/.vault/k: No such file or directory", { hidden: ["/home/u/.vault"] })).toBe(SANDBOX_HINT)
    expect(sandboxHint("Warning: Identity file ~/.ssh/id_rsa not accessible: No such file or directory.", { home: H })).toBe(SANDBOX_HINT)
    expect(sandboxHint("cat: /home/u/.vault/k: No such file or directory", { hidden: ["~/.vault"], home: H })).toBe(SANDBOX_HINT)
    expect(sandboxHint("cat: /home/u/.aws/credentials: No such file or directory", { home: H })).toBe(SANDBOX_HINT)
  })

  test("with home, a hidden name somewhere else is not the sandbox; relative hidden entries hide nothing", () => {
    expect(sandboxHint(`cat: ${P}/fixtures/.ssh/key: No such file or directory`, { home: H })).toBeNull()
    expect(sandboxHint("cat: /srv/x/.vault/k: No such file or directory", { hidden: [".vault"], home: H })).toBeNull()
    expect(sandboxHint("cat: /home/u/.vault/k: No such file or directory", { hidden: [".vault"], home: H })).toBeNull()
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

/** Un HOME falso en /var/tmp con un proyecto (con espacio y repositorio de git) y la carpeta /tmp de la sesión. */
function world() {
  const root = mkdtempSync("/var/tmp/chimp-sbx-test-")
  scratch.push(root)
  const home = join(root, "home")
  const project = join(home, "work", "my proj")
  const other = join(root, "other")
  for (const d of [project, `${project}/.git/hooks`, other, `${home}/.ssh`, `${home}/.config/chimp`, `${home}/.cache`, `${home}/.local/share/chimp`]) mkdirSync(d, { recursive: true })
  writeFileSync(`${project}/.git/config`, "[core]\n")
  writeFileSync(`${home}/.ssh/id_test`, "FAKE-KEY")
  writeFileSync(`${home}/.config/chimp/secrets.json`, '{"k":"FAKE-SECRET"}')
  writeFileSync(`${home}/.local/share/chimp/session.json`, "{}")
  writeFileSync(`${home}/.netrc`, "machine example.com password FAKE")
  writeFileSync(`${home}/.bash_history`, "FAKE-HISTORY")
  const tmpDir = join(root, "chimp-sbx-session")
  prepareSandbox({ tmpDir, uid: process.getuid!() })
  return { root, home, project, other, tmpDir }
}

type World = ReturnType<typeof world>

function realPlan(w: World, s: Partial<SandboxSettings> = {}, chdir = w.project): SandboxPlan {
  const uid = process.getuid!()
  return {
    project: w.project,
    sessionCwd: w.project,
    chdir,
    home: w.home,
    settings: { ...ON, ...s },
    tmpDir: w.tmpDir,
    configDir: `${w.home}/.config/chimp`,
    runtimeDir: sandboxRuntimeDir(process.env, uid),
    uid,
    exists: statKind,
    realpath: realPath,
  }
}

async function jailed(w: World, cmd: string, o: { s?: Partial<SandboxSettings>; chdir?: string; env?: Record<string, string> } = {}) {
  const argv = wrapArgv(probe.bin!, bwrapArgs(realPlan(w, o.s, o.chdir)), ["/bin/bash", "-c", "--", cmd])
  const proc = Bun.spawn(argv, { cwd: w.project, env: { PATH: "/usr/bin:/bin", HOME: w.home, ...o.env }, stdout: "pipe", stderr: "pipe" })
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited])
  return { out, err, code }
}

/** Las variables reales que apuntan afuera (WSL_INTEROP, el bus…), para comprobar que sin ellas en el entorno no hace
 * falta: la jaula sola ya las deja sin destino. Solo se pasan nombres que existen; nunca se imprimen. */
function outsideEnv(): Record<string, string> {
  const env: Record<string, string> = {}
  for (const n of ["WSL_INTEROP", "DBUS_SESSION_BUS_ADDRESS", "XDG_RUNTIME_DIR"]) if (process.env[n]) env[n] = process.env[n]!
  return env
}

const CMD_EXE = "/mnt/c/Windows/System32/cmd.exe"

describe.skipIf(!probe.ok)("the real jail", () => {
  test("the project and the caches are writable; /tmp is the session's own folder, not the real /tmp", async () => {
    const w = world()
    const marker = `/tmp/chimp-sbx-marker-${process.pid}-${Date.now()}`
    writeFileSync(marker, "")
    try {
      const r = await jailed(w, `echo hi > "./a.txt" && touch "$HOME/.cache/c" && echo t > "/tmp/inside-${process.pid}" && t=$(mktemp) && rm "$t" && [ ! -e "${marker}" ] && echo ok`)
      expect(r).toMatchObject({ code: 0, out: "ok\n" })
    } finally {
      rmSync(marker, { force: true })
    }
    expect(readFileSync(join(w.project, "a.txt"), "utf8")).toBe("hi\n")
    expect(existsSync(`${w.home}/.cache/c`)).toBe(true)
    expect(readFileSync(join(w.tmpDir, `inside-${process.pid}`), "utf8")).toBe("t\n")
    expect(existsSync(`/tmp/inside-${process.pid}`)).toBe(false)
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

  test("the tool's cwd outside the project is where it runs, but it is not writable", async () => {
    const w = world()
    const r = await jailed(w, 'pwd; touch ./x', { chdir: w.other })
    expect(r.out).toBe(`${w.other}\n`)
    expect(r.code).not.toBe(0)
    expect(r.err).toContain("Read-only file system")
    expect(existsSync(join(w.other, "x"))).toBe(false)
  })

  test(".git hooks and config are read-only and .git can not be swapped, while the project stays writable", async () => {
    const w = world()
    const r = await jailed(w, 'touch .git/hooks/post-checkout; echo "h=$?"; echo x >> .git/config; echo "c=$?"; mv .git .git2; echo "m=$?"; rm -rf .git; echo "r=$?"; touch .git/HEAD2 src.txt; echo "w=$?"')
    expect(r.out).toContain("h=1")
    expect(r.out).toContain("c=1")
    expect(r.out).not.toContain("m=0")
    expect(r.out).not.toContain("r=0")
    expect(r.out).toContain("w=0")
    expect(existsSync(join(w.project, ".git/hooks/post-checkout"))).toBe(false)
    expect(readFileSync(join(w.project, ".git/config"), "utf8")).toBe("[core]\n")
    expect(existsSync(join(w.project, "src.txt"))).toBe(true)
  })

  test("chimp's keys, ~/.ssh, ~/.netrc and ~/.bash_history are hidden; masked files read as empty and masks are read-only", async () => {
    const w = world()
    const keys = await jailed(w, 'cat "$HOME/.config/chimp/secrets.json"')
    expect(keys.code).not.toBe(0)
    expect(keys.err).toContain("No such file or directory")
    expect(keys.out).not.toContain("FAKE")
    expect(sandboxHint(keys.err)).toBe(SANDBOX_HINT)
    const ssh = await jailed(w, 'ls -A "$HOME/.ssh"; echo "[$(cat "$HOME/.netrc")|$(cat "$HOME/.bash_history")]"; touch "$HOME/.ssh/k" 2>/dev/null || echo ro')
    expect(ssh.out).toBe("[|]\nro\n")
    expect(ssh.code).toBe(0)
    // y afuera siguen intactos
    expect(readFileSync(`${w.home}/.ssh/id_test`, "utf8")).toBe("FAKE-KEY")
  })

  test.skipIf(!existsSync("/mnt/c"))("/mnt is empty inside (Windows drives and their keys out of sight)", async () => {
    const w = world()
    const r = await jailed(w, 'ls -A /mnt; [ -e /mnt/c ] || echo gone; touch ./still-writable && echo ok')
    expect(r.out).toBe("gone\nok\n")
  })

  test.skipIf(!existsSync(CMD_EXE))("WSL interop is gone: a Windows .exe does not run, even with WSL_INTEROP set", async () => {
    const w = world()
    // una copia dentro del proyecto (el original en /mnt/c ni se ve): el interop no tiene a quién llamar
    copyFileSync(CMD_EXE, join(w.project, "cmd.exe"))
    chmodSync(join(w.project, "cmd.exe"), 0o755)
    for (const c of [`${CMD_EXE} /c echo chimp-x`, "./cmd.exe /c echo chimp-x"]) {
      const r = await jailed(w, c, { env: outsideEnv() })
      expect(r.code).not.toBe(0)
      expect(r.out).not.toContain("chimp-x")
    }
    expect((await jailed(w, 'ls -A /run/WSL 2>/dev/null | wc -l')).out.trim()).toBe("0")
  })

  test.skipIf(!existsSync("/usr/bin/systemd-run"))("systemd-run --user can not reach the user's bus (its runtime folder is empty)", async () => {
    const w = world()
    const r = await jailed(w, "systemd-run --user --quiet true", { env: outsideEnv() })
    expect(r.code).not.toBe(0)
    const ls = await jailed(w, 'ls -A "/run/user/$(id -u)" 2>/dev/null | wc -l')
    expect(ls.out.trim()).toBe("0")
  })

  test.skipIf(!DOCKER_SOCKETS.some((s) => existsSync(s)))("docker's socket can not be reached", async () => {
    const w = world()
    const curl = existsSync("/usr/bin/curl")
    for (const s of DOCKER_SOCKETS) {
      const r = await jailed(w, `[ -S ${s} ] && echo socket; ${curl ? `curl -s --max-time 3 --unix-socket ${s} http://localhost/_ping` : "true"}`)
      expect(r.out).not.toContain("socket")
      expect(r.out).not.toContain("OK")
    }
  })

  test.skipIf(!existsSync("/usr/bin/unshare"))("no new user namespaces inside (unshare -Urm fails)", async () => {
    const w = world()
    const r = await jailed(w, "unshare -Urm true")
    expect(r.code).not.toBe(0)
  })

  test("network: false can not reach a server on 127.0.0.1; network: true can", async () => {
    const w = world()
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("pong") })
    try {
      const cmd = `exec 3<>/dev/tcp/127.0.0.1/${server.port} && echo connected`
      expect((await jailed(w, cmd, { s: { network: true } })).out).toBe("connected\n")
      const off = await jailed(w, cmd, { s: { network: false } })
      expect(off.code).not.toBe(0)
      expect(off.out).toBe("")
    } finally {
      server.stop(true)
    }
    expect(probeBwrap({ network: false }).ok).toBe(true)
  })

  test("per-command cost of the jail", async () => {
    const w = world()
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
    const caged = await time(wrapArgv(probe.bin!, bwrapArgs(realPlan(w)), inner))
    console.log(`sandbox cost: bash ${plain.toFixed(1)} ms, bwrap+bash ${caged.toFixed(1)} ms (+${(caged - plain).toFixed(1)} ms per command, median of 15)`)
    expect(caged).toBeLessThan(1000)
  })
})
