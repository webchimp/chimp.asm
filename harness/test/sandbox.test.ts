// La jaula de bubblewrap (src/sandbox/bwrap.ts, git.ts y seccomp.ts): el armado de las opciones (con `exists` falso), la
// prueba de que bwrap sirve, la línea de ayuda, el entorno, la carpeta /tmp de la sesión, el filtro seccomp, la red de
// seguridad de git (RepoRegistry) y, si bwrap funciona aquí, la jaula de verdad sobre un HOME temporal en /var/tmp con
// .ssh, llaves de chimp y cachés falsas. Nunca toca los archivos del usuario: de lo real (/mnt/c, /run, el socket de
// docker, el bus del usuario) solo se revisa que dentro de la jaula NO se alcance.
import { afterAll, describe, expect, test } from "bun:test"
import { appendFileSync, chmodSync, closeSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  bwrapArgs,
  DEFAULT_HIDDEN,
  DOCKER_SOCKETS,
  jailCacheDir,
  jailCacheEnv,
  openSeccomp,
  prepareSandbox,
  probeBwrap,
  probeSandbox,
  realPath,
  SANDBOX_ENV_DENY,
  SANDBOX_HINT,
  sandboxCacheHome,
  sandboxEmptyFile,
  sandboxEnv,
  sandboxEnvDenied,
  sandboxHint,
  sandboxMounts,
  sandboxRuntimeDir,
  sandboxSeccompFile,
  safetyNetArgs,
  SECCOMP_FD,
  statKind,
  SYSTEM_KEEP,
  trustedBinary,
  wrapArgv,
  type SandboxPlan,
  type SandboxSettings,
} from "../src/sandbox/bwrap"
import {
  DISABLED_SUFFIX,
  hostSafetyFs,
  isGitName,
  jailedSafetyFs,
  knownArea,
  RepoRegistry,
  RISKY_GIT_KEYS,
  riskyGitKey,
  scanGitEntries,
  systemGit,
  type SafetyFs,
} from "../src/sandbox/git"
import { SECCOMP, seccompProgram, seccompVerdict } from "../src/sandbox/seccomp"
import { sessionMembers, sessionPorts, signalSession } from "../src/tools/procs"

const H = "/home/u"
const P = "/home/u/work/app"
const TMP = "/tmp/chimp-sbx-s1"
const EMPTY = sandboxEmptyFile(TMP)
const ON: SandboxSettings = { mode: "on", network: true, writable: [], hidden: [] }
const JAIL = jailCacheDir(`${H}/.cache`, P)
const GIT = ["/usr/bin/git", "/bin/git"].find((g) => existsSync(g))
const PY = ["/usr/bin/python3", "/bin/python3"].find((g) => existsSync(g))
/** Una config con cosas que corren algo (y lo inofensivo de un clon). Los valores nunca salen en un aviso. */
const RISKY_CONFIG = [
  "[core]",
  "\trepositoryformatversion = 0",
  "\tfsmonitor = touch /tmp/pwned-SECRET",
  "\thooksPath = ../h",
  "[alias]",
  "\tst = !evil",
  '[filter "lfs"]',
  "\tsmudge = evil",
  '[remote "origin"]',
  "\turl = https://example.com/x.git",
  "",
].join("\n")

/** Un `exists` falso: las rutas de `dirs` son carpetas y las de `files`, archivos; lo demás no existe. */
function fake(dirs: string[] = [], files: string[] = []): SandboxPlan["exists"] {
  return (p) => (dirs.includes(p) ? "dir" : files.includes(p) ? "file" : null)
}

/** Un plan sin tocar el sistema de archivos: enlaces, HOME y archivos, todo falso. */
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
    cacheHome: `${H}/.cache`,
    uid: 1000,
    exists: fake([P]),
    realpath: (p) => p,
    readdir: () => [],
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

/** Los `--ro-bind X X` (sin `/` ni los del archivo vacío). */
function roBinds(args: string[]): string[] {
  return args.flatMap((a, i) => (a === "--ro-bind" && args[i + 1] === args[i + 2] && args[i + 1] !== "/" ? [args[i + 1]!] : []))
}

describe("bwrapArgs", () => {
  test("read-only system, fresh /dev and /proc, the session's own /tmp, project writable, no user namespaces, own pid and ipc namespaces, seccomp on fd 3, dies with chimp", () => {
    const a = bwrapArgs(plan())
    expect(a.slice(0, 7)).toEqual(["--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc"])
    expect(binds(a)).toEqual(["/tmp", P])
    expect(a.slice(at(a, "--bind", TMP), at(a, "--bind", TMP) + 3)).toEqual(["--bind", TMP, "/tmp"])
    expect(a).toContain("--die-with-parent")
    expect(a.indexOf("--disable-userns")).toBe(a.indexOf("--unshare-user") + 1)
    expect(a).toContain("--unshare-pid")
    expect(a).toContain("--unshare-ipc")
    expect(after(a, "--seccomp")).toEqual([String(SECCOMP_FD)])
    expect(SECCOMP_FD).toBe(3)
    expect(a).not.toContain("--unshare-net")
    expect(after(a, "--chdir")).toEqual([P])
    // sin filtro ni espacio de procesos si se piden apagados
    const off = bwrapArgs(plan({ seccomp: false, pidNamespace: false }))
    expect(off).not.toContain("--seccomp")
    expect(off).not.toContain("--unshare-pid")
  })

  test("safetyNetArgs: the same mounts as the jail, without network or filter, from /", () => {
    const p = plan({ exists: fake([P, `${H}/.ssh`]) })
    const a = safetyNetArgs(p)
    const jail = bwrapArgs(p)
    expect(binds(a)).toEqual(binds(jail))
    expect(emptied(a)).toEqual(emptied(jail))
    expect(a).toContain("--unshare-net")
    expect(a).not.toContain("--seccomp")
    expect(after(a, "--chdir")).toEqual(["/"])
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

  test("the jail's own cache folder is the only writable cache; the user's caches and chimp's cache stay read-only", () => {
    const a = bwrapArgs(plan({ exists: fake([P, `${H}/.cache`, `${H}/.cache/chimp`, JAIL, `${H}/.npm`, `${H}/.bun/install/cache`, `${H}/go/pkg`, `${H}/.cargo/registry`]) }))
    expect(binds(a)).toEqual(["/tmp", P, JAIL])
    // XDG_CACHE_HOME en otro lado
    const xj = jailCacheDir("/xdg/cache", P)
    const x = plan({ cacheHome: "/xdg/cache", exists: fake([P, "/xdg/cache", "/xdg/cache/chimp-jail", xj]) }, { writable: ["/xdg/cache", "/xdg/cache/chimp/browser"] })
    expect(binds(bwrapArgs(x))).toEqual(["/tmp", P, xj])
    expect(sandboxMounts(x).dropped.map((d) => [d.path, d.why])).toEqual([
      ["/xdg/cache", "contains chimp's own files (/xdg/cache/chimp), which stay read-only"],
      ["/xdg/cache/chimp/browser", "inside chimp's own files (/xdg/cache/chimp), which stay read-only"],
    ])
    expect(sandboxCacheHome({ XDG_CACHE_HOME: "/xdg/cache" }, H)).toBe("/xdg/cache")
    expect(sandboxCacheHome({ XDG_CACHE_HOME: "rel" }, H)).toBe(`${H}/.cache`)
    // una por proyecto (el proyecto A no envenena la caché del B): <cache>/chimp-jail/<hash de la raíz>
    expect(JAIL).toMatch(new RegExp(`^${H}/\\.cache/chimp-jail/[0-9a-f]{16}$`))
    expect(jailCacheDir(`${H}/.cache/`, `${P}/`)).toBe(JAIL)
    const other = jailCacheDir(`${H}/.cache`, `${H}/work/other`)
    expect(other).not.toBe(JAIL)
    const b = plan({ project: `${H}/work/other`, sessionCwd: `${H}/work/other`, chdir: `${H}/work/other`, exists: fake([`${H}/work/other`, JAIL, other]) })
    expect(binds(bwrapArgs(b))).toEqual(["/tmp", `${H}/work/other`, other])
  })

  test("jailCacheEnv points every tool's cache into the jail's folder (but not CARGO_HOME)", () => {
    const e = jailCacheEnv(JAIL)
    expect(e).toEqual({
      XDG_CACHE_HOME: `${JAIL}/xdg`,
      npm_config_cache: `${JAIL}/npm`,
      BUN_INSTALL_CACHE_DIR: `${JAIL}/bun`,
      YARN_CACHE_FOLDER: `${JAIL}/yarn`,
      npm_config_store_dir: `${JAIL}/pnpm-store`,
      GOCACHE: `${JAIL}/go-build`,
      GOMODCACHE: `${JAIL}/go-mod`,
      PIP_CACHE_DIR: `${JAIL}/pip`,
      UV_CACHE_DIR: `${JAIL}/uv`,
      GRADLE_USER_HOME: `${JAIL}/gradle`,
    })
    for (const v of Object.values(e)) expect(v.startsWith(`${JAIL}/`)).toBe(true)
  })

  test("~/.npm/_npx stays read-only if the user makes ~/.npm writable (an empty read-only folder if it is missing)", () => {
    const has = bwrapArgs(plan({ exists: fake([P, `${H}/.npm`, `${H}/.npm/_npx`]) }, { writable: ["~/.npm"] }))
    expect(binds(has)).toEqual(["/tmp", P, `${H}/.npm`])
    expect(at(has, "--ro-bind", `${H}/.npm/_npx`)).toBeGreaterThan(at(has, "--bind", `${H}/.npm`))
    const missing = bwrapArgs(plan({ exists: fake([P, `${H}/.npm`]) }, { writable: ["~/.npm"] }))
    expect(emptied(missing)).toEqual([`${H}/.npm/_npx`])
    // sin ~/.npm escribible no hace falta
    expect(bwrapArgs(plan({ exists: fake([P, `${H}/.npm`]) })).join(" ")).not.toContain("_npx")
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
      ".claude.json",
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
      ".local/share/pki",
      ".password-store",
      ".config/op",
      ".config/opencode",
      ".openclaw",
      ".hermes",
      ".terraform.d",
      ".bash_history",
    ])
    const dirs = [P, JAIL, `${H}/.ssh`, `${H}/.config/chimp`, `${H}/.kube`, `${H}/.claude`, `${H}/.openclaw`, `${H}/.password-store`, `${H}/.vault`, `${P}/.secrets`]
    const files = [`${H}/.netrc`, `${H}/.npmrc`, `${H}/.claude.json`, `${H}/.git-credentials`, `${H}/.bash_history`]
    const p = plan({ exists: fake(dirs, files) }, { hidden: ["~/.vault", `${P}/.secrets`, "~/nothere", "relative"] })
    const a = bwrapArgs(p)
    // lo que el usuario tapó dentro del proyecto no le quita la escritura al proyecto
    expect(binds(a)).toEqual(["/tmp", P, JAIL])
    expect(emptied(a)).toEqual([`${H}/.config/chimp`, `${H}/.ssh`, `${H}/.kube`, `${H}/.claude`, `${H}/.password-store`, `${H}/.openclaw`, `${H}/.vault`, `${P}/.secrets`])
    for (const f of files) {
      const i = a.indexOf(f)
      expect(a.slice(i - 2, i + 1)).toEqual(["--ro-bind", EMPTY, f])
    }
    expect(a).not.toContain("/dev/null")
    // las máscaras van después de los binds: un oculto dentro de algo escribible sigue oculto
    expect(at(a, "--tmpfs", `${H}/.ssh`)).toBeGreaterThan(a.lastIndexOf("--bind"))
    expect(sandboxMounts(p).dropped.map((d) => d.path)).toEqual(["relative"])
  })

  test("every ~/.*_history file is hidden too", () => {
    const files = [`${H}/.bash_history`, `${H}/.python_history`, `${H}/.mysql_history`, `${H}/.node_repl_history`, `${H}/.zsh_history`]
    const names = [".bash_history", ".python_history", ".mysql_history", ".node_repl_history", ".zsh_history", ".history_notes", "x_history", ".profile"]
    const a = bwrapArgs(plan({ exists: fake([P], files), readdir: (d) => (d === H ? names : []) }))
    const masked = a.flatMap((x, i) => (x === "--ro-bind" && a[i + 1] === EMPTY ? [a[i + 2]!] : []))
    expect(masked.sort()).toEqual(files.sort())
  })

  test("a hidden entry that is a symlink is masked at its real target, or not at all if the target is already out of sight or missing", () => {
    const real: Record<string, string> = {
      [`${H}/.aws`]: "/mnt/c/Users/u/.aws",
      [`${H}/.azure`]: "/mnt/c/Users/u/.azure",
      [`${H}/.ssh`]: "/data/keys/ssh",
      [`${H}/.kube`]: "/data/keys/ssh/kube",
      [`${H}/.netrc`]: "/data/secrets/netrc",
      [`${H}/.docker`]: "/nowhere/docker",
    }
    const dirs = [P, "/mnt", `${H}/.aws`, "/mnt/c/Users/u/.aws", `${H}/.ssh`, "/data/keys/ssh", `${H}/.kube`, "/data/keys/ssh/kube"]
    const files = [`${H}/.netrc`, "/data/secrets/netrc"]
    const p = plan({ exists: fake(dirs, files), realpath: (x) => real[x] ?? x })
    const a = bwrapArgs(p)
    // ~/.aws → /mnt (tapado entero): nada; ~/.azure no existe del otro lado (enlace roto): nada; ~/.kube dentro de la
    // máscara de ~/.ssh: nada; ~/.ssh y ~/.netrc en su destino real
    expect(emptied(a)).toEqual(["/mnt", "/data/keys/ssh"])
    expect(a.slice(a.indexOf("/data/secrets/netrc") - 2, a.indexOf("/data/secrets/netrc") + 1)).toEqual(["--ro-bind", EMPTY, "/data/secrets/netrc"])
    expect(a.join("\n")).not.toContain(`${H}/.aws`)
    expect(a.join("\n")).not.toContain(`${H}/.ssh`)
    // el destino real de un oculto tampoco se puede volver escribible
    const w = plan({ exists: fake([...dirs, "/data/keys"], files), realpath: (x) => real[x] ?? x }, { writable: ["/data/keys"] })
    expect(sandboxMounts(w).dropped).toEqual([{ path: "/data/keys", why: "contains a hidden folder (/data/keys/ssh)" }])
    // un oculto cuyo destino real es el proyecto no se tapa
    const q = plan({ exists: fake([P, `${H}/.aws`]), realpath: (x) => (x === `${H}/.aws` ? P : x) })
    expect(after(bwrapArgs(q), "--tmpfs")).toEqual([])
    expect(sandboxMounts(q).dropped.map((d) => d.path)).toEqual(["~/.aws"])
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

  test("/mnt and /run are covered by empty read-only tmpfs before any bind (the runtime folder and /run/WSL go with /run)", () => {
    const run = "/run/user/1000"
    const a = bwrapArgs(plan({ exists: fake([P, "/mnt", "/run", "/run/WSL", run]) }))
    expect(emptied(a)).toEqual(["/mnt", "/run"])
    for (const s of ["/mnt", "/run"]) expect(at(a, "--tmpfs", s)).toBeLessThan(at(a, "--bind", TMP))
    // sin /run (otro sistema), la carpeta de runtime sola
    expect(emptied(bwrapArgs(plan({ exists: fake([P, run]) })))).toEqual([run])
    // los que no existen no se montan
    expect(after(bwrapArgs(plan()), "--tmpfs")).toEqual([])
  })

  test("only DNS comes back from under the covered folders: /run/systemd/resolve and the real target of /etc/resolv.conf (WSL: /mnt/wsl)", () => {
    expect(SYSTEM_KEEP).toEqual(["/etc/resolv.conf", "/run/systemd/resolve"])
    const real = (x: string) => (x === "/etc/resolv.conf" ? "/mnt/wsl/resolv.conf" : x)
    const a = bwrapArgs(plan({ exists: fake([P, "/mnt", "/run", "/run/systemd/resolve"], ["/etc/resolv.conf"]), realpath: real }))
    expect(roBinds(a)).toEqual(["/mnt/wsl/resolv.conf", "/run/systemd/resolve"])
    for (const k of ["/mnt/wsl/resolv.conf", "/run/systemd/resolve"]) {
      expect(at(a, "--ro-bind", k)).toBeGreaterThan(at(a, "--tmpfs", "/run"))
      expect(at(a, "--ro-bind", k)).toBeLessThan(at(a, "--remount-ro", "/run"))
    }
    // un /etc/resolv.conf normal (no tapado) no hace falta
    expect(roBinds(bwrapArgs(plan({ exists: fake([P, "/mnt", "/run"], ["/etc/resolv.conf"]) })))).toEqual([])
  })

  test("with the network off DNS does not come back (resolved's varlink socket would resolve names outside the network namespace)", () => {
    const real = (x: string) => (x === "/etc/resolv.conf" ? "/mnt/wsl/resolv.conf" : x)
    const a = bwrapArgs(plan({ exists: fake([P, "/mnt", "/run", "/run/systemd/resolve"], ["/etc/resolv.conf"]), realpath: real }, { network: false }))
    expect(roBinds(a)).toEqual([])
    expect(a.join("\n")).not.toContain("resolv")
    expect(sandboxMounts(plan({ exists: fake([P, "/run", "/run/systemd/resolve"]) }, { network: false })).keep).toEqual([])
  })

  test("an XDG_RUNTIME_DIR outside /run is covered too, but never / or a folder holding HOME", () => {
    const a = bwrapArgs(plan({ runtimeDir: "/var/xdg-u", exists: fake([P, "/var/xdg-u", "/run", "/run/user/1000"]) }))
    expect(emptied(a)).toEqual(["/run", "/var/xdg-u"])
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

  test("docker's sockets are covered by the empty file (unless they are under the covered /run)", () => {
    expect(DOCKER_SOCKETS).toEqual(["/var/run/docker.sock", "/run/docker.sock"])
    const a = bwrapArgs(plan({ exists: fake([P], ["/var/run/docker.sock", "/run/docker.sock"]) }))
    for (const s of DOCKER_SOCKETS) expect(a.slice(a.indexOf(s) - 2, a.indexOf(s) + 1)).toEqual(["--ro-bind", EMPTY, s])
    expect(bwrapArgs(plan()).join(" ")).not.toContain("docker.sock")
    // /var/run es un enlace a /run, que se tapa entero: nada más que hacer
    const real = (p: string) => p.replace(/^\/var\/run\//, "/run/")
    const r = bwrapArgs(plan({ exists: fake([P, "/run"], DOCKER_SOCKETS), realpath: real }))
    expect(r.filter((x) => x.endsWith("docker.sock"))).toEqual([])
  })

  test(".git is part of the project: no read-only pins, no placeholder and no search for nested ones (SP8 §2.3)", () => {
    const g = `${P}/.git`
    // un repo normal, uno anidado y un `.git` que es enlace a otra carpeta escribible: nada aparte del proyecto
    const real = (x: string) => (x === `${P}/sub/.git` ? "/store/sub.git" : x)
    const a = bwrapArgs(plan({ exists: fake([P, g, `${g}/hooks`, `${P}/sub/.git`, "/store", "/store/sub.git"], [`${g}/config`]), realpath: real }, { writable: ["/store"] }))
    expect(binds(a)).toEqual(["/tmp", P, "/store"])
    expect(roBinds(a)).toEqual([])
    expect(a.join("\n")).not.toContain(".git")
    // un proyecto sin `.git`: tampoco hay carpeta vacía en su lugar (`git init` funciona)
    expect(after(bwrapArgs(plan()), "--tmpfs")).toEqual([])
    expect(sandboxMounts(plan()).pinned).toEqual([])
  })

  test("the session's /tmp folder (and its empty file) can not be inside anything writable", () => {
    expect(() => bwrapArgs(plan({ tmpDir: `${P}/.tmp/s1` }))).toThrow("writable inside the sandbox")
    expect(() => bwrapArgs(plan({ tmpDir: "/home/u/work" }))).toThrow("writable inside the sandbox")
    expect(() => bwrapArgs(plan({ tmpDir: "/data/t/s1", exists: fake([P, "/data/t"]) }, { writable: ["/data/t"] }))).toThrow("writable inside the sandbox")
  })

  test("a HOME under /tmp (tests) is out of sight: the jail's /tmp is the session's own folder", () => {
    const h = "/tmp/home-x"
    const p = plan({ home: h, configDir: `${h}/.config/chimp`, cacheHome: `${h}/.cache`, project: "/tmp/proj", sessionCwd: "/tmp/proj", chdir: "/tmp/proj", exists: fake(["/tmp/proj", `${h}/.ssh`]) })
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

describe("the seccomp filter", () => {
  const prog = seccompProgram(true)
  const { AUDIT_ARCH_X86_64: X86, AUDIT_ARCH_AARCH64: ARM64, AUDIT_ARCH_I386: I386, AUDIT_ARCH_ARM: ARM, SECCOMP_RET_ALLOW: ALLOW, SECCOMP_RET_ERRNO: ERRNO } = SECCOMP
  const NOAF = ERRNO | SECCOMP.EAFNOSUPPORT
  const NOSYS = ERRNO | SECCOMP.ENOSYS
  test("socket(AF_VSOCK) fails with EAFNOSUPPORT on x86_64, x32, i386, aarch64 and arm; other families pass", () => {
    expect(seccompVerdict(prog, { arch: X86, nr: 41, args: [40, 1, 0] })).toBe(NOAF)
    expect(seccompVerdict(prog, { arch: X86, nr: 0x40000000 | 41, args: [40] })).toBe(NOAF)
    expect(seccompVerdict(prog, { arch: ARM64, nr: 198, args: [40] })).toBe(NOAF)
    expect(seccompVerdict(prog, { arch: I386, nr: 359, args: [40] })).toBe(NOAF)
    expect(seccompVerdict(prog, { arch: ARM, nr: 281, args: [40] })).toBe(NOAF)
    for (const af of [1, 2, 10, 16, 41]) {
      expect(seccompVerdict(prog, { arch: X86, nr: 41, args: [af, 1, 0] })).toBe(ALLOW)
      expect(seccompVerdict(prog, { arch: ARM64, nr: 198, args: [af] })).toBe(ALLOW)
    }
    // i386: socketcall lleva los argumentos en memoria: se niega su SYS_SOCKET; las otras subllamadas pasan
    expect(seccompVerdict(prog, { arch: I386, nr: 102, args: [1] })).toBe(NOAF)
    expect(seccompVerdict(prog, { arch: I386, nr: 102, args: [3] })).toBe(ALLOW)
  })

  test("io_uring_setup fails with ENOSYS (its socket op would skip the filter); everything else and unknown architectures pass", () => {
    for (const arch of [X86, ARM64, I386, ARM]) expect(seccompVerdict(prog, { arch, nr: 425 })).toBe(NOSYS)
    expect(seccompVerdict(prog, { arch: X86, nr: 0x40000000 | 425 })).toBe(NOSYS)
    for (const nr of [0, 1, 2, 42, 59, 198, 231]) expect(seccompVerdict(prog, { arch: X86, nr, args: [40] })).toBe(ALLOW)
    expect(seccompVerdict(prog, { arch: 0xc0000080, nr: 41, args: [40] })).toBe(ALLOW)
  })

  test("big-endian layout reads the low half of the first argument at offset 20", () => {
    const be = seccompProgram(false)
    expect(seccompVerdict(be, { arch: ARM64, nr: 198, args: [40] }, false)).toBe(NOAF)
    expect(seccompVerdict(be, { arch: ARM64, nr: 198, args: [2] }, false)).toBe(ALLOW)
    expect(prog.length % 8).toBe(0)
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
  test("creates the session's /tmp (0700), the empty file and the seccomp filter (0444) next to it and the jail's cache; refuses a planted symlink", () => {
    const base = realPath(mkdtempSync(join(tmpdir(), "chimp-sbx-prep-")))
    scratch.push(base)
    const dir = join(base, "chimp-sbx-s1")
    const cache = join(base, "cache", "chimp-jail")
    prepareSandbox({ tmpDir: dir, uid, jailCache: cache })
    expect(statSync(dir).mode & 0o777).toBe(0o700)
    expect(statSync(cache).mode & 0o777).toBe(0o700)
    const f = sandboxEmptyFile(dir)
    expect(f).toBe(`${dir}.empty`)
    expect(lstatSync(f).size).toBe(0)
    expect(lstatSync(f).mode & 0o777).toBe(0o444)
    const sc = sandboxSeccompFile(dir)
    expect(sc).toBe(`${dir}.seccomp`)
    expect(Buffer.from(readFileSync(sc)).equals(Buffer.from(seccompProgram()))).toBe(true)
    expect(lstatSync(sc).mode & 0o777).toBe(0o444)
    // otra vez: no falla; si alguien los cambió, se rehacen
    chmodSync(f, 0o600)
    writeFileSync(f, "x")
    chmodSync(sc, 0o600)
    writeFileSync(sc, "junk")
    prepareSandbox({ tmpDir: dir, uid })
    expect(lstatSync(f).size).toBe(0)
    expect(Buffer.from(readFileSync(sc)).equals(Buffer.from(seccompProgram()))).toBe(true)
    // un descriptor nuevo cada vez, de solo lectura
    const fd = openSeccomp(dir)
    expect(fd).toBeGreaterThan(2)
    closeSync(fd)
    const planted = join(base, "planted")
    symlinkSync(base, planted)
    expect(() => prepareSandbox({ tmpDir: planted, uid })).toThrow("not a folder owned by this user")
    expect(() => prepareSandbox({ tmpDir: dir, uid: uid + 1 })).toThrow("owned by this user")
    // una carpeta /tmp debajo de un enlace o dentro de algo escribible: falla cerrado
    expect(() => prepareSandbox({ tmpDir: join(planted, "s2"), uid })).toThrow("under a link")
    expect(() => prepareSandbox({ tmpDir: join(base, "proj", "t"), uid, writable: [join(base, "proj")] })).toThrow("writable inside the sandbox")
    expect(() => prepareSandbox({ tmpDir: dir, uid, writable: [`${dir}.empty`] })).toThrow("writable inside the sandbox")
    expect(existsSync(join(base, "proj"))).toBe(false)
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

  test("scanGitEntries finds .git in any case (folder, file or link) by names only, peeks into dependency folders, and is capped by size, depth or time", async () => {
    const base = realPath(mkdtempSync(join(tmpdir(), "chimp-sbx-scan-")))
    scratch.push(base)
    const deep = join(base, ...Array.from({ length: 20 }, (_, i) => `d${i}`))
    for (const d of [".git/hooks", "a/b/.git", "node_modules/x/.git", ".venv/.git", "c", "up/.GIT", "w/x"]) mkdirSync(join(base, d), { recursive: true })
    mkdirSync(join(deep, ".git"), { recursive: true })
    writeFileSync(join(base, "c/.git"), "gitdir: ../.git/modules/c\n")
    symlinkSync("/nowhere", join(base, "a/.git"))
    const w = await scanGitEntries(base, { concurrency: 4 })
    expect(w.found).toEqual([".git", ".venv/.git", "a/.git", "a/b/.git", "c/.git", "up/.GIT", join(deep, ".git").slice(base.length + 1)].map((x) => join(base, x)).sort())
    expect(w.capped).toBe(false)
    expect(w.covered.get(base)).toBe("read")
    expect(w.covered.get(join(base, "node_modules"))).toBe("peeked")
    for (const n of [".git", ".GIT", ".Git"]) expect(isGitName(n)).toBe(true)
    for (const n of [".gitignore", ".git2", "git"]) expect(isGitName(n)).toBe(false)
    // lo que una búsqueda leyó: un camino nuevo debajo de una carpeta leída es conocido; debajo de una sin leer, no
    expect(knownArea(w.covered, join(base, "w/x/new/deeper/.git"))).toBe(true)
    expect(knownArea(w.covered, join(base, "node_modules/.git"))).toBe(true)
    expect(knownArea(w.covered, join(base, "node_modules/x/.git"))).toBe(false)
    expect(knownArea(new Map(), join(base, ".git"))).toBe(false)
    const cut = await scanGitEntries(base, { maxDirs: 1 })
    expect(cut.capped).toBe(true)
    expect(cut.covered.get(join(base, "a"))).toBe("pending")
    expect(knownArea(cut.covered, join(base, "a/b/.git"))).toBe(false)
    expect(knownArea(cut.covered, join(base, "zz/.git"))).toBe(true)
    expect((await scanGitEntries(base, { maxDepth: 3 })).capped).toBe(true)
    expect((await scanGitEntries(base, { budgetMs: -1 })).capped).toBe(true)
  })

  test("scanGitEntries with hotSince reads first the folders changed since then (a cut walk still finds the new .git)", async () => {
    const base = realPath(mkdtempSync(join(tmpdir(), "chimp-sbx-hot-")))
    scratch.push(base)
    const old = new Date(Date.now() - 3600_000)
    for (let i = 0; i < 40; i++) {
      mkdirSync(join(base, `d${i}`, "x"), { recursive: true })
      utimesSync(join(base, `d${i}`), old, old)
    }
    const hotSince = Date.now() - 60_000
    mkdirSync(join(base, "d33", ".git"))
    const w = await scanGitEntries(base, { maxDirs: 3, hotSince })
    expect(w.found).toEqual([join(base, "d33", ".git")])
    expect(w.capped).toBe(true)
    // sin tope, lo mismo que sin orden
    expect((await scanGitEntries(base, { hotSince })).found).toEqual((await scanGitEntries(base)).found)
  })
})

/** Un repo plantado (como lo deja `git init` más algo de riesgo). */
function plantRepo(gitDir: string, config = RISKY_CONFIG) {
  mkdirSync(join(gitDir, "hooks"), { recursive: true })
  writeFileSync(join(gitDir, "HEAD"), "ref: refs/heads/main\n")
  writeFileSync(join(gitDir, "config"), config)
  writeFileSync(join(gitDir, "hooks/post-checkout"), "#!/bin/sh\nevil\n", { mode: 0o755 })
}

/** Cómo cambia la red de seguridad lo que cambia: si bwrap sirve aquí, dentro de una jaula corta con los montajes de una
 * jaula para `project` (HOME y carpeta /tmp de la sesión falsos, en /var/tmp); si no, directo. */
function netFs(project: string): SafetyFs {
  const probe = probeBwrap()
  if (!probe.ok) return hostSafetyFs
  const base = mkdtempSync("/var/tmp/chimp-sbx-net-")
  scratch.push(base)
  const home = join(base, "home")
  mkdirSync(home)
  const tmpDir = join(base, "session")
  const uid = process.getuid!()
  prepareSandbox({ tmpDir, uid })
  const p: SandboxPlan = {
    project,
    sessionCwd: project,
    chdir: project,
    home,
    settings: { ...ON },
    tmpDir,
    configDir: join(home, ".config/chimp"),
    runtimeDir: sandboxRuntimeDir(process.env, uid),
    cacheHome: join(home, ".cache"),
    uid,
    exists: statKind,
    realpath: realPath,
  }
  return jailedSafetyFs({ bwrap: probe.bin!, args: () => safetyNetArgs(p) })
}

/** `dev:ino` de una ruta (sin seguir un enlace final). */
function devIno(p: string): string {
  const st = lstatSync(p, { bigint: true })
  return `${st.dev}:${st.ino}`
}

/** Todo lo de una carpeta (ruta relativa → contenido; un enlace, su destino), para comparar byte a byte. */
function tree(dir: string): Record<string, string> {
  const out: Record<string, string> = {}
  const walk = (d: string) => {
    for (const n of readdirSync(d).sort()) {
      const p = join(d, n)
      const st = lstatSync(p)
      if (st.isDirectory()) walk(p)
      else out[p.slice(dir.length + 1)] = st.isSymbolicLink() ? "link" : `${(st.mode & 0o777).toString(8)}:${readFileSync(p).toString("base64")}`
    }
  }
  walk(dir)
  return out
}

describe.skipIf(process.platform === "win32")("RepoRegistry: the safety net after each command", () => {
  /** Un proyecto con su repo: config, un hook propio y uno de ejemplo. */
  function project() {
    const root = realPath(mkdtempSync(join(tmpdir(), "chimp-sbx-reg-")))
    scratch.push(root)
    for (const d of [".git/hooks", ".git/refs", "src"]) mkdirSync(join(root, d), { recursive: true })
    writeFileSync(join(root, ".git/HEAD"), "ref: refs/heads/main\n")
    writeFileSync(join(root, ".git/config"), "[core]\n\tbare = false\n")
    writeFileSync(join(root, ".git/hooks/pre-commit.sample"), "#!/bin/sh\n")
    writeFileSync(join(root, ".git/hooks/pre-push"), "#!/bin/sh\necho mine\n", { mode: 0o755 })
    return root
  }
  const NONE = { newRepos: [], changed: [], removed: [], capped: false, notices: [] }

  test("RISKY_GIT_KEYS covers what runs a command, pulls in other config or leads elsewhere, and not what a clone writes; configs are read with the system's git", () => {
    expect(RISKY_GIT_KEYS.length).toBeGreaterThan(10)
    for (const k of [
      "core.fsmonitor",
      "core.hooksPath",
      "core.sshCommand",
      "core.pager",
      "core.editor",
      "core.askPass",
      "core.gitProxy",
      "filter.lfs.smudge",
      "diff.x.textconv",
      "diff.x.command",
      "diff.external",
      "merge.ours.driver",
      "include.path",
      "includeIf.gitdir:/x/.path",
      "alias.x",
      "credential.helper",
      "credential.https://x.helper",
      "uploadpack.packObjectsHook",
      "receive.procReceiveRefs",
      "init.templateDir",
      "sequence.editor",
      "hook.pre.command",
      "core.worktree",
      "sendemail.smtpServer",
      "sendemail.work.smtpServer",
      "sendemail.sendmailCmd",
      "sendemail.toCmd",
      "sendemail.ccCmd",
      "imap.tunnel",
    ])
      expect(riskyGitKey(k)).toBe(true)
    for (const k of ["core.repositoryformatversion", "core.bare", "core.filemode", "remote.origin.url", "remote.origin.fetch", "branch.main.remote", "user.name", "submodule.x.url"]) expect(riskyGitKey(k)).toBe(false)
    expect(systemGit()).toBe(GIT ?? null)
  })

  test("nothing risky changed: nothing to say (HEAD, refs and *.sample hooks do not count)", async () => {
    const r = project()
    const reg = new RepoRegistry({ fs: netFs(r) })
    expect(await reg.seed(r, 2000)).toEqual({ repos: 1, capped: false })
    expect(reg.known()).toEqual([join(r, ".git")])
    writeFileSync(join(r, ".git/HEAD"), "ref: refs/heads/other\n")
    writeFileSync(join(r, ".git/hooks/post-merge.sample"), "#!/bin/sh\nevil\n")
    writeFileSync(join(r, ".git/hooks/pre-commit.sample"), "#!/bin/sh\nchanged\n")
    expect(await reg.afterCommand(r, 2000)).toEqual(NONE)
  })

  test("a new repo (deep, `.GIT` in capitals, a dependency folder's own) is disabled by renaming config and hooks, nothing deleted, and reported once", async () => {
    const r = project()
    const reg = new RepoRegistry({ fs: netFs(r) })
    await reg.seed(r, 2000)
    const news = ["src/a/b/c/.git", "up/.GIT", "node_modules/.git"].map((x) => join(r, x))
    for (const g of news) plantRepo(g)
    // un nombre ya ocupado no se pisa
    writeFileSync(join(r, "up/.GIT/config.chimp-disabled"), "older")
    const a = await reg.afterCommand(r, 2000)
    expect(a.newRepos.map((n) => [n.path, n.renamed]).sort()).toEqual(news.map((g) => [g, ["config", "hooks"]]).sort())
    expect(a.changed).toEqual([])
    for (const g of news) {
      expect(existsSync(join(g, "config"))).toBe(false)
      expect(readdirSync(join(g, `hooks${DISABLED_SUFFIX}`))).toEqual(["post-checkout"])
      expect(existsSync(join(g, "HEAD"))).toBe(true)
    }
    expect(readFileSync(join(r, "src/a/b/c/.git/config.chimp-disabled"), "utf8")).toBe(RISKY_CONFIG)
    expect(readFileSync(join(r, "up/.GIT/config.chimp-disabled"), "utf8")).toBe("older")
    const aside = readdirSync(join(r, "up/.GIT")).filter((n) => /^config\.chimp-disabled\.\d+\.[0-9a-f]+$/.test(n))
    expect(aside.length).toBe(1)
    expect(readFileSync(join(r, "up/.GIT", aside[0]!), "utf8")).toBe(RISKY_CONFIG)
    expect(a.notices).toContain("new git repo src/a/b/c/.git: disabled by renaming config, hooks to *.chimp-disabled (nothing deleted; check them before renaming them back)")
    expect(a.notices.join("\n")).not.toContain("SECRET")
    expect(readFileSync(join(r, ".git/config"), "utf8")).toBe("[core]\n\tbare = false\n")
    expect(await reg.afterCommand(r, 2000)).toEqual(NONE)
    // uno que hizo algo en segundo plano ENTRE comandos (después de la última revisión) también es nuevo, aunque `since`
    // sea posterior
    const late = join(r, "late/.git")
    plantRepo(late)
    const b = await reg.afterCommand(r, 2000, Date.now() + 60_000)
    expect(b.newRepos.map((n) => n.path)).toEqual([late])
    expect(existsSync(join(late, "config"))).toBe(false)
  })

  test("a .git link or file to an existing repo (or to a folder chimp does not know) is removed and the repo stays byte-identical; a new submodule's git folder inside a known repo is kept and disabled", async () => {
    const r = project()
    const reg = new RepoRegistry({ fs: netFs(r) })
    await reg.seed(r, 2000)
    const before = tree(join(r, ".git"))
    for (const d of ["x", "y", "evil", "out", "sub"]) mkdirSync(join(r, d))
    symlinkSync("../.git", join(r, "x/.git"))
    writeFileSync(join(r, "y/.git"), `gitdir: ${join(r, ".git")}\n`)
    plantRepo(join(r, "evil-store"))
    writeFileSync(join(r, "evil/.git"), "gitdir: ../evil-store\n")
    symlinkSync("/usr", join(r, "out/.git"))
    plantRepo(join(r, ".git/modules/sub"))
    writeFileSync(join(r, "sub/.git"), "gitdir: ../.git/modules/sub\n")
    const a = await reg.afterCommand(r, 2000)
    expect(a.removed.map((x) => [x.path, x.known]).sort()).toEqual([
      [join(r, "evil/.git"), false],
      [join(r, "out/.git"), false],
      [join(r, "x/.git"), true],
      [join(r, "y/.git"), true],
    ])
    for (const d of ["x", "y", "evil", "out"]) expect(() => lstatSync(join(r, d, ".git"))).toThrow()
    expect(a.notices).toContain("new x/.git pointed to the existing git repo .git: removed that link (what it led to was not touched)")
    expect(a.notices).toContain("new out/.git pointed to a folder chimp does not know as a git repo /usr: removed that link (what it led to was not touched)")
    expect(existsSync("/usr/bin")).toBe(true)
    expect(readFileSync(join(r, "evil-store/config"), "utf8")).toBe(RISKY_CONFIG)
    expect(a.newRepos).toEqual([{ path: join(r, "sub/.git"), gitDir: join(r, ".git/modules/sub"), renamed: ["config", "hooks"], failed: [] }])
    expect(readFileSync(join(r, "sub/.git"), "utf8")).toBe("gitdir: ../.git/modules/sub\n")
    expect(a.changed).toEqual([])
    // el repo de siempre, byte a byte (lo único nuevo dentro es la carpeta del submódulo)
    const now = tree(join(r, ".git"))
    for (const [k, v] of Object.entries(before)) expect(now[k]).toBe(v)
    expect(Object.keys(now).filter((k) => !(k in before) && !k.startsWith("modules/sub/"))).toEqual([])
  })

  test("existing repos are remembered by id and never touched: .git moved away and back, a submodule's folder moved away and back, a linked worktree whose folder goes and comes back", async () => {
    const r = project()
    plantRepo(join(r, ".git/modules/sub"))
    mkdirSync(join(r, "sub"))
    writeFileSync(join(r, "sub/.git"), "gitdir: ../.git/modules/sub\n")
    plantRepo(join(r, ".git/worktrees/wt"))
    mkdirSync(join(r, "wt"))
    writeFileSync(join(r, "wt/.git"), `gitdir: ${join(r, ".git/worktrees/wt")}\n`)
    const reg = new RepoRegistry({ fs: netFs(r) })
    await reg.seed(r, 2000)
    const snap = () => ({ git: tree(join(r, ".git")), sub: readFileSync(join(r, "sub/.git"), "utf8"), wt: readFileSync(join(r, "wt/.git"), "utf8") })
    const before = snap()
    // cada paso es un comando: el `.git` (o la carpeta del submódulo o del worktree) se va, y en el siguiente vuelve
    const step = async (from: string, to: string) => {
      const since = Date.now()
      renameSync(join(r, from), join(r, to))
      const a = await reg.afterCommand(r, 2000, since)
      expect([a.newRepos, a.removed]).toEqual([[], []])
    }
    await step(".git", "away")
    await step("away", ".git")
    await step(".git/modules/sub", ".git/modules/sub-away")
    await step(".git/modules/sub-away", ".git/modules/sub")
    await step(".git/worktrees/wt", "wt-away")
    await step("wt-away", ".git/worktrees/wt")
    expect(snap()).toEqual(before)
  })

  test("a repo made again in the same place is new (its id carries the birth time); one chimp disabled is disabled again if a later command restores it, but not if the user did it between commands", async () => {
    const r = project()
    const reg = new RepoRegistry({ fs: netFs(r) })
    await reg.seed(r, 2000)
    const g = join(r, "a/.git")
    plantRepo(g)
    expect((await reg.afterCommand(r, 2000, Date.now())).newRepos.map((n) => n.renamed)).toEqual([["config", "hooks"]])
    // rm -rf a/.git && git init a (el inodo puede volver a usarse)
    rmSync(g, { recursive: true })
    plantRepo(g)
    expect((await reg.afterCommand(r, 2000, Date.now())).newRepos.map((n) => [n.path, n.renamed])).toEqual([[g, ["config", "hooks"]]])
    // un comando lo vuelve a encender: se apaga otra vez
    let since = Date.now()
    renameSync(join(g, `config${DISABLED_SUFFIX}`), join(g, "config"))
    const again = await reg.afterCommand(r, 2000, since)
    expect(again.newRepos.map((n) => [n.path, n.renamed])).toEqual([[g, ["config"]]])
    expect(again.notices).toContain("git repo a/.git, which chimp had disabled, was turned back on by a command: disabled again by renaming config to *.chimp-disabled")
    expect(existsSync(join(g, "config"))).toBe(false)
    // el usuario lo enciende entre comandos: se respeta (y lo de riesgo se avisa, sin tocarlo)
    renameSync(join(g, `config${DISABLED_SUFFIX}`), join(g, "config"))
    await Bun.sleep(1200)
    since = Date.now()
    const user = await reg.afterCommand(r, 2000, since)
    expect(user.newRepos).toEqual([])
    expect(readFileSync(join(g, "config"), "utf8")).toBe(RISKY_CONFIG)
    expect(await reg.afterCommand(r, 2000, Date.now())).toMatchObject({ newRepos: [], removed: [] })
    expect(existsSync(join(g, "config"))).toBe(true)
  })

  test("disabling can not be dodged: a read-only git folder is made writable first, taken names never stop it, and what still fails is said clearly (COULD NOT)", async () => {
    const r = project()
    const reg = new RepoRegistry({ fs: netFs(r) })
    await reg.seed(r, 2000)
    const g = join(r, "ro/.git")
    plantRepo(g)
    for (let i = 1; i <= 100; i++) writeFileSync(join(g, i === 1 ? `config${DISABLED_SUFFIX}` : `config${DISABLED_SUFFIX}.${i}`), "squat")
    chmodSync(g, 0o555)
    const a = await reg.afterCommand(r, 2000)
    expect(a.newRepos.map((n) => [n.path, n.renamed, n.failed])).toEqual([[g, ["config", "hooks"], []]])
    expect(existsSync(join(g, "config"))).toBe(false)
    const aside = readdirSync(g).filter((n) => /^config\.chimp-disabled\.\d+\.[0-9a-f]+$/.test(n))
    expect(aside.length).toBe(1)
    expect(readFileSync(join(g, aside[0]!), "utf8")).toBe(RISKY_CONFIG)
    expect(a.notices).toContain("new git repo ro/.git: disabled by renaming config, hooks to *.chimp-disabled.* (nothing deleted; check them before renaming them back)")
    // una red que no puede cambiar nada (o ninguna): lo dice en claro y lo vuelve a intentar después del siguiente comando
    for (const fs of [(async (ops) => ops.map(() => "fail" as const)) satisfies SafetyFs, null]) {
      const r2 = project()
      const stuck = new RepoRegistry({ fs })
      await stuck.seed(r2, 2000)
      plantRepo(join(r2, "x/.git"))
      const b = await stuck.afterCommand(r2, 2000)
      expect(b.newRepos.map((n) => [n.renamed, n.failed])).toEqual([[[], ["config", "hooks"]]])
      expect(b.notices).toEqual(["COULD NOT disable new git repo x/.git: config, hooks could not be renamed. Do not run git there before checking it"])
      expect(readFileSync(join(r2, "x/.git/config"), "utf8")).toBe(RISKY_CONFIG)
      expect((await stuck.afterCommand(r2, 2000)).notices).toEqual(["COULD NOT disable git repo x/.git (new in an earlier command): config, hooks could not be renamed. Do not run git there before checking it"])
    }
  })

  test("an existing .git file that now leads to a repo the command made keeps the file and the new repo is disabled; paths in notices carry no control characters", async () => {
    const r = project()
    mkdirSync(join(r, "p"))
    writeFileSync(join(r, "p/.git"), "gitdir: ../.git\n")
    const reg = new RepoRegistry({ fs: netFs(r) })
    await reg.seed(r, 2000)
    plantRepo(join(r, "store"))
    writeFileSync(join(r, "p/.git"), "gitdir: ../store\n")
    const odd = join(r, "bad\n\x1b[31mname\x07/.git")
    plantRepo(odd)
    const a = await reg.afterCommand(r, 2000)
    expect(a.removed).toEqual([])
    expect(a.newRepos.map((n) => [n.path, n.gitDir, n.renamed]).sort()).toEqual(
      [
        [join(r, "p/.git"), join(r, "store"), ["config", "hooks"]],
        [odd, odd, ["config", "hooks"]],
      ].sort(),
    )
    expect(readFileSync(join(r, "p/.git"), "utf8")).toBe("gitdir: ../store\n")
    expect(a.notices).toContain("new git repo bad??[31mname?/.git: disabled by renaming config, hooks to *.chimp-disabled (nothing deleted; check them before renaming them back)")
    for (const n of a.notices) expect(n).not.toMatch(/[\u0000-\u001f\u007f-\u009f]/)
  })

  test.skipIf(!GIT)("an existing repo that gains risky settings, hooks, exec steps or a commondir is reported by name only and NOT modified; the fingerprint is updated after the notice", async () => {
    const r = project()
    const reg = new RepoRegistry({ fs: netFs(r) })
    await reg.seed(r, 2000)
    appendFileSync(join(r, ".git/config"), "[core]\n\tfsmonitor = touch /tmp/pwned-SECRET\n[alias]\n\tx = !SECRET\n[user]\n\tname = me\n")
    writeFileSync(join(r, ".git/hooks/post-checkout"), "#!/bin/sh\nevil\n", { mode: 0o755 })
    writeFileSync(join(r, ".git/hooks/pre-push"), "#!/bin/sh\nevil\n", { mode: 0o755 })
    writeFileSync(join(r, ".git/hooks/applypatch-msg.sample"), "x")
    mkdirSync(join(r, ".git/rebase-merge"))
    writeFileSync(join(r, ".git/rebase-merge/git-rebase-todo"), "pick 123 a\nexec touch SECRET\n")
    writeFileSync(join(r, ".git/commondir"), "../evil\n")
    const snap = tree(join(r, ".git"))
    const a = await reg.afterCommand(r, 2000)
    expect(a.newRepos).toEqual([])
    expect(a.removed).toEqual([])
    expect(a.changed).toEqual([
      { path: join(r, ".git"), gitDir: join(r, ".git"), settings: ["core.fsmonitor (new)", "alias.x (new)"], hooks: ["post-checkout (new)", "pre-push (changed)"], exec: ["rebase-merge: 1 new exec step"], unreadable: [], commondir: true },
    ])
    expect(a.notices).toEqual([
      "existing git repo .git changed: risky settings core.fsmonitor (new), alias.x (new); hooks post-checkout (new), pre-push (changed); rebase-merge: 1 new exec step (a later --continue would run them); commondir now leads elsewhere (its config comes from there). chimp did not modify it: check it before running git there",
    ])
    expect(a.notices.join("\n")).not.toContain("SECRET")
    expect(tree(join(r, ".git"))).toEqual(snap)
    // ya avisado: no se repite; otro valor sí
    expect(await reg.afterCommand(r, 2000)).toEqual(NONE)
    appendFileSync(join(r, ".git/config"), "[core]\n\tfsmonitor = other\n")
    expect((await reg.afterCommand(r, 2000)).changed[0]!.settings).toEqual(["core.fsmonitor (changed)"])
    // una config que git no lee: se avisa así y se deja
    writeFileSync(join(r, ".git/config"), "[core\n\tfsmonitor = x\n")
    expect((await reg.afterCommand(r, 2000)).changed[0]!.unreadable).toEqual(["config: git can not read it"])
    expect(readFileSync(join(r, ".git/config"), "utf8")).toBe("[core\n\tfsmonitor = x\n")
    // sin git del sistema, igual: "unreadable", sin tocar nada
    const noGit = new RepoRegistry({ git: null, fs: hostSafetyFs })
    const r2 = project()
    await noGit.seed(r2, 2000)
    appendFileSync(join(r2, ".git/config"), "[core]\n\tfsmonitor = x\n")
    expect((await noGit.afterCommand(r2, 2000)).changed[0]!.unreadable).toEqual(["config: git can not read it"])
  })

  test("a capped search is reported and changes nothing where it did not look; repos found there later are registered as they are", async () => {
    const r = project()
    for (let i = 0; i < 5; i++) mkdirSync(join(r, `w${i}/deeper`), { recursive: true })
    const small = new RepoRegistry({ maxDirs: 1, fs: netFs(r) })
    expect(await small.seed(r, 2000)).toEqual({ repos: 1, capped: true })
    plantRepo(join(r, "w3/deeper/.git"))
    const a = await small.afterCommand(r, 2000)
    expect(a.capped).toBe(true)
    expect(a.newRepos).toEqual([])
    expect(a.notices).toContain(`the search for git repos in ${r} stopped early (a big tree or a slow disk): parts of it were not checked, and chimp changed nothing there`)
    expect(readFileSync(join(r, "w3/deeper/.git/config"), "utf8")).toBe(RISKY_CONFIG)
    // la siembra se cortó (sin tiempo): lo que aparece donde no llegó se registra tal cual, aunque la búsqueda de después sí llegue
    const cut = new RepoRegistry({ fs: netFs(r) })
    expect((await cut.seed(r, 0)).capped).toBe(true)
    plantRepo(join(r, "w4/deeper/.git"))
    const b = await cut.afterCommand(r, 2000)
    expect(b.newRepos).toEqual([])
    expect(b.notices).toContain("3 git repos found where chimp had not looked before (its first search stopped early): registered as they are, nothing changed")
    expect(readFileSync(join(r, "w4/deeper/.git/config"), "utf8")).toBe(RISKY_CONFIG)
    // sin siembra: la primera revisión solo registra; markCapped: todo lo de esa raíz cuenta como no visto
    const fresh = new RepoRegistry({ fs: netFs(r) })
    const c = await fresh.afterCommand(r, 2000)
    expect(c.newRepos).toEqual([])
    expect(c.notices).toEqual([`chimp had not scanned ${r} before this command: the git repos found there were registered as they are, nothing changed`])
    const marked = new RepoRegistry({ fs: netFs(r) })
    marked.markCapped(r)
    const m = await marked.afterCommand(r, 2000)
    expect(m.newRepos).toEqual([])
    expect(m.notices).toEqual(["3 git repos found where chimp had not looked before (its first search stopped early): registered as they are, nothing changed"])
  })

  test("the time budget is respected (the search gets most of it; repos not checked in time are checked after the next command)", async () => {
    const r = project()
    for (let i = 0; i < 3000; i++) mkdirSync(join(r, `t${i % 30}`, `u${i}`), { recursive: true })
    const reg = new RepoRegistry({ fs: netFs(r) })
    let t = performance.now()
    expect((await reg.seed(r, 15)).capped).toBe(true)
    expect(performance.now() - t).toBeLessThan(15 + 60)
    t = performance.now()
    const a = await reg.afterCommand(r, 15)
    expect(performance.now() - t).toBeLessThan(15 + 60)
    expect(a.capped).toBe(true)
    expect(a.newRepos).toEqual([])
  })
})

describe("probeBwrap and probeSandbox", () => {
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

  test("working: runs a tiny read-only jail with the cage's own options (no user namespaces, own pids; no network when it is off)", () => {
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
    expect(seen[0]).toContain("--unshare-pid")
    expect(seen[0]).toContain("--unshare-ipc")
    expect(seen[0]).not.toContain("--unshare-net")
    expect(seen[0]!.at(-1)).toBe("true")
    probeBwrap({ which: () => "/usr/bin/bwrap", run, network: false })
    expect(seen[1]).toContain("--unshare-net")
  })

  test("the real probe runs once and is cached (per network setting)", () => {
    expect(probeBwrap()).toBe(probeBwrap())
    expect(probeBwrap({ network: false })).toBe(probeBwrap({ network: false }))
  })

  test("probeSandbox runs `true` with exactly the plan's options; a failing mount or a bad plan is reported", () => {
    const seen: string[][] = []
    const p = plan({ seccomp: false })
    const ok = probeSandbox(p, { bin: "/usr/bin/bwrap", run: (argv) => (seen.push(argv), { code: 0, stderr: "" }) })
    expect(ok).toEqual({ ok: true, bin: "/usr/bin/bwrap" })
    expect(seen[0]).toEqual(wrapArgv("/usr/bin/bwrap", bwrapArgs(p), [seen[0]!.at(-1)!]))
    expect(seen[0]!.at(-1)).toMatch(/^\/(usr\/)?bin\/true$/)
    const bad = probeSandbox(p, { bin: "/usr/bin/bwrap", run: () => ({ code: 1, stderr: "bwrap: Can't mount tmpfs on /newroot/home/u/.aws: No such file or directory\n" }) })
    expect(bad).toEqual({ ok: false, bin: "/usr/bin/bwrap", why: "the sandbox does not start with these folders: bwrap: Can't mount tmpfs on /newroot/home/u/.aws: No such file or directory" })
    expect(probeSandbox(plan({ tmpDir: `${P}/t`, seccomp: false }), { bin: "/usr/bin/bwrap", run: () => ({ code: 0, stderr: "" }) }).ok).toBe(false)
    // con filtro y sin prepareSandbox: no hay archivo que abrir
    expect(probeSandbox(plan({ tmpDir: "/var/tmp/chimp-sbx-none-xyz" }), { bin: "/usr/bin/bwrap", run: () => ({ code: 0, stderr: "" }) }).why).toContain("prepareSandbox")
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
  for (const d of [project, `${project}/.git/hooks`, other, `${home}/.ssh`, `${home}/.config/chimp`, `${home}/.cache/chimp`, `${home}/.cache/pip`, `${home}/.local/share/chimp`]) mkdirSync(d, { recursive: true })
  writeFileSync(`${project}/.git/config`, "[core]\n")
  writeFileSync(`${project}/.git/HEAD`, "ref: refs/heads/main\n")
  writeFileSync(`${home}/.ssh/id_test`, "FAKE-KEY")
  writeFileSync(`${home}/.config/chimp/secrets.json`, '{"k":"FAKE-SECRET"}')
  writeFileSync(`${home}/.local/share/chimp/session.json`, "{}")
  writeFileSync(`${home}/.netrc`, "machine example.com password FAKE")
  writeFileSync(`${home}/.bash_history`, "FAKE-HISTORY")
  writeFileSync(`${home}/.python_history`, "FAKE-PY-HISTORY")
  writeFileSync(`${home}/.claude.json`, '{"FAKE":1}')
  const tmpDir = join(root, "chimp-sbx-session")
  prepareSandbox({ tmpDir, uid: process.getuid!(), jailCache: jailCacheDir(`${home}/.cache`, project) })
  return { root, home, project, other, tmpDir }
}

type World = ReturnType<typeof world>

function realPlan(w: World, s: Partial<SandboxSettings> = {}, chdir = w.project, extra: Partial<SandboxPlan> = {}): SandboxPlan {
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
    cacheHome: `${w.home}/.cache`,
    uid,
    exists: statKind,
    realpath: realPath,
    ...extra,
  }
}

/** La red de seguridad de git con los montajes de la jaula de `w`. */
function jailFs(w: World): SafetyFs {
  return jailedSafetyFs({ bwrap: probe.bin!, args: () => safetyNetArgs(realPlan(w)) })
}

/** Lanza el comando en la jaula como lo hará bash.ts: el filtro en el descriptor 3 (uno nuevo por comando). */
function spawnJailed(w: World, cmd: string, o: { s?: Partial<SandboxSettings>; chdir?: string; env?: Record<string, string>; plan?: Partial<SandboxPlan>; setsid?: boolean } = {}) {
  const p = realPlan(w, o.s, o.chdir, o.plan)
  const inner = ["/bin/bash", "-c", "--", cmd]
  const argv = wrapArgv(probe.bin!, bwrapArgs(p), inner)
  const fd = openSeccomp(w.tmpDir)
  try {
    const env = { PATH: "/usr/bin:/bin", HOME: w.home, ...jailCacheEnv(jailCacheDir(p.cacheHome, p.project)), ...o.env }
    return Bun.spawn(o.setsid ? [trustedBinary("setsid", [], "/usr/bin:/bin")!, ...argv] : argv, { cwd: w.project, env, stdio: ["ignore", "pipe", "pipe", fd] })
  } finally {
    closeSync(fd)
  }
}

async function jailed(w: World, cmd: string, o: Parameters<typeof spawnJailed>[2] = {}) {
  const proc = spawnJailed(w, cmd, o)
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

/** Corre git FUERA de la jaula (para armar repositorios de prueba). */
function gitOut(cwd: string, args: string[]) {
  const r = Bun.spawnSync([GIT!, ...args], { cwd, env: { PATH: "/usr/bin:/bin", HOME: cwd, ...GIT_ENV }, stdout: "pipe", stderr: "pipe" })
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr.toString()}`)
}

const GIT_ENV = { GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com", GIT_CONFIG_NOSYSTEM: "1" }

/** Los pids (de fuera) de los procesos vivos cuya línea de comandos es exactamente `cmd` (no los bash o bwrap que la
 * llevan dentro de un argumento). */
function pidsWith(cmd: string): number[] {
  return readdirSync("/proc").flatMap((n) => {
    if (!/^\d+$/.test(n)) return []
    try {
      if (/^\d+ \(.*\) [ZX] /.test(readFileSync(`/proc/${n}/stat`, "utf8"))) return []
      return readFileSync(`/proc/${n}/cmdline`, "utf8").split("\0").filter(Boolean).join(" ") === cmd ? [Number(n)] : []
    } catch {
      return []
    }
  })
}

async function until(f: () => boolean, ms = 3000): Promise<boolean> {
  const end = Date.now() + ms
  while (Date.now() < end) {
    if (f()) return true
    await Bun.sleep(25)
  }
  return f()
}

const CMD_EXE = "/mnt/c/Windows/System32/cmd.exe"

describe.skipIf(!probe.ok)("the real jail", () => {
  test("the project and the jail's caches are writable; the user's caches and chimp's cache are not; /tmp is the session's own folder", async () => {
    const w = world()
    const marker = `/tmp/chimp-sbx-marker-${process.pid}-${Date.now()}`
    writeFileSync(marker, "")
    try {
      const r = await jailed(
        w,
        `echo hi > "./a.txt" && mkdir -p "$npm_config_cache" "$XDG_CACHE_HOME" && touch "$npm_config_cache/c" && echo t > "/tmp/inside-${process.pid}" && t=$(mktemp) && rm "$t" && [ ! -e "${marker}" ] && echo ok; touch "$HOME/.cache/pip/x" 2>/dev/null || echo pip-ro; touch "$HOME/.cache/chimp/x" 2>/dev/null || echo chimp-ro`,
      )
      expect(r).toMatchObject({ code: 0, out: "ok\npip-ro\nchimp-ro\n" })
    } finally {
      rmSync(marker, { force: true })
    }
    expect(readFileSync(join(w.project, "a.txt"), "utf8")).toBe("hi\n")
    expect(existsSync(`${jailCacheDir(`${w.home}/.cache`, w.project)}/npm/c`)).toBe(true)
    expect(existsSync(`${w.home}/.cache/pip/x`)).toBe(false)
    expect(existsSync(`${w.home}/.cache/chimp/x`)).toBe(false)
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
    const r = await jailed(w, "pwd; touch ./x", { chdir: w.other })
    expect(r.out).toBe(`${w.other}\n`)
    expect(r.code).not.toBe(0)
    expect(r.err).toContain("Read-only file system")
    expect(existsSync(join(w.other, "x"))).toBe(false)
  })

  test.skipIf(!GIT)("inside the jail .git is writable like the rest of the project (git add/commit/init work); afterCommand then disables the repo the command created and only reports what it added to the existing one", async () => {
    const w = world()
    rmSync(join(w.project, ".git"), { recursive: true })
    gitOut(w.project, ["init", "-q", "-b", "main"])
    writeFileSync(join(w.project, "f.txt"), "one\n")
    const reg = new RepoRegistry({ fs: jailFs(w) })
    await reg.seed(w.project, 2000)
    const since = Date.now()
    const r = await jailed(w, 'git add f.txt && git commit -q -m first && git config core.fsmonitor "touch pwned" && mkdir sub && cd sub && git init -q && echo ok', { env: GIT_ENV })
    expect(r).toMatchObject({ code: 0, out: "ok\n" })
    const config = readFileSync(join(w.project, ".git/config"))
    const a = await reg.afterCommand(w.project, 2000, since)
    expect(a.newRepos.map((n) => [n.path, n.renamed])).toEqual([[join(w.project, "sub/.git"), ["config", "hooks"]]])
    expect(existsSync(join(w.project, "sub/.git/config"))).toBe(false)
    expect(existsSync(join(w.project, `sub/.git/config${DISABLED_SUFFIX}`))).toBe(true)
    expect(a.changed.map((c) => [c.path, c.settings, c.hooks])).toEqual([[join(w.project, ".git"), ["core.fsmonitor (new)"], []]])
    expect(readFileSync(join(w.project, ".git/config")).equals(config)).toBe(true)
    expect(existsSync(join(w.project, "pwned"))).toBe(false)
  })

  test("a .git link to the existing repo made inside the jail is removed afterwards; the repo stays byte-identical", async () => {
    const w = world()
    const reg = new RepoRegistry({ fs: jailFs(w) })
    await reg.seed(w.project, 2000)
    const before = tree(join(w.project, ".git"))
    expect((await jailed(w, "mkdir other && ln -s ../.git other/.git && echo ok")).out).toBe("ok\n")
    const a = await reg.afterCommand(w.project, 2000)
    expect(a.removed.map((x) => [x.path, x.known])).toEqual([[join(w.project, "other/.git"), true]])
    expect(() => lstatSync(join(w.project, "other/.git"))).toThrow()
    expect(tree(join(w.project, ".git"))).toEqual(before)
  })

  test.skipIf(!existsSync("/usr/bin/perl"))("the safety net renames and removes inside the jail's mounts: outside the project it hits the read-only mount, and a new .git swapped for a link to outside while chimp disables it never changes anything there", async () => {
    const w = world()
    // algo con forma de repo FUERA del proyecto (y de todo lo escribible)
    const outside = join(w.root, "outside-repo")
    plantRepo(outside)
    const before = tree(outside)
    const fs = jailFs(w)
    // directo: aun con la identidad correcta, fuera no se puede (EROFS); dentro sí; una carpeta cambiada por un enlace, no
    expect(
      await fs(
        [
          { op: "mv", dir: outside, id: devIno(outside), name: "config", to: "config.x" },
          { op: "rm", dir: outside, name: "HEAD", id: devIno(join(outside, "HEAD")) },
        ],
        5000,
      ),
    ).toEqual(["fail", "fail"])
    expect(tree(outside)).toEqual(before)
    const inside = join(w.project, "in")
    plantRepo(inside)
    const id = devIno(inside)
    expect(await fs([{ op: "mv", dir: inside, id, name: "config", to: "config.x" }, { op: "mv", dir: inside, id, name: "nope", to: "x" }], 5000)).toEqual(["ok", "missing"])
    renameSync(inside, `${inside}-real`)
    symlinkSync(outside, inside)
    expect(await fs([{ op: "mv", dir: inside, id, name: "hooks", to: "hooks.x" }], 5000)).toEqual(["gone"])
    expect(tree(outside)).toEqual(before)
    // la carrera: otro proceso cambia el `.git` nuevo por un enlace a `outside` y lo regresa, sin parar, mientras chimp revisa
    const reg = new RepoRegistry({ fs })
    await reg.seed(w.project, 5000)
    const swap = "my ($d, $o) = @ARGV; chdir $d or die; for (1 .. 300000) { rename '.git', 'real'; symlink $o, '.git'; unlink '.git'; rename 'real', '.git'; }"
    let acted = 0
    for (let i = 0; i < 40; i++) {
      const sub = join(w.project, `race${i}`)
      plantRepo(join(sub, ".git"))
      const swapper = Bun.spawn(["/usr/bin/perl", "-e", swap, sub, outside], { stdio: ["ignore", "ignore", "ignore"] })
      await Bun.sleep(5)
      const a = await reg.afterCommand(w.project, 5000)
      acted += a.newRepos.length + a.removed.length
      swapper.kill("SIGKILL")
      await swapper.exited
      expect(tree(outside)).toEqual(before)
    }
    console.log(`safety net race: chimp acted ${acted} times in 40 rounds; nothing outside the project changed`)
  })

  test("chimp's keys, ~/.ssh, ~/.netrc, ~/.claude.json and every ~/.*_history are hidden; masked files read as empty and masks are read-only", async () => {
    const w = world()
    const keys = await jailed(w, 'cat "$HOME/.config/chimp/secrets.json"')
    expect(keys.code).not.toBe(0)
    expect(keys.err).toContain("No such file or directory")
    expect(keys.out).not.toContain("FAKE")
    expect(sandboxHint(keys.err)).toBe(SANDBOX_HINT)
    const ssh = await jailed(w, 'ls -A "$HOME/.ssh"; echo "[$(cat "$HOME/.netrc")|$(cat "$HOME/.bash_history")|$(cat "$HOME/.python_history")|$(cat "$HOME/.claude.json")]"; touch "$HOME/.ssh/k" 2>/dev/null || echo ro')
    expect(ssh.out).toBe("[|||]\nro\n")
    expect(ssh.code).toBe(0)
    // y afuera siguen intactos
    expect(readFileSync(`${w.home}/.ssh/id_test`, "utf8")).toBe("FAKE-KEY")
  })

  test("a HOME whose .aws is a symlink into a masked folder and whose .ssh is a symlink to a real folder elsewhere: the jail starts and the key is hidden", async () => {
    const w = world()
    rmSync(`${w.home}/.ssh`, { recursive: true })
    const keys = join(w.root, "elsewhere", "ssh")
    mkdirSync(keys, { recursive: true })
    writeFileSync(join(keys, "id_test"), "FAKE-KEY")
    symlinkSync(keys, `${w.home}/.ssh`)
    // .aws: dentro de /mnt (tapado) si existe /mnt/c; si no, dentro del /run de la jaula (tapado igual)
    const masked = existsSync("/mnt/c/Windows") ? "/mnt/c/Windows" : "/run"
    symlinkSync(masked, `${w.home}/.aws`)
    symlinkSync("/mnt/c/no-such-folder-chimp", `${w.home}/.azure`)
    const p = realPlan(w)
    expect(probeSandbox(p, { bin: probe.bin! })).toEqual({ ok: true, bin: probe.bin! })
    const m = sandboxMounts(p)
    expect(m.masks.map((x) => x.path)).toContain(keys)
    expect(m.masks.map((x) => x.path).join("\n")).not.toContain(masked)
    const r = await jailed(w, `ls -A "$HOME/.ssh/"; cat "$HOME/.ssh/id_test" 2>/dev/null || echo hidden; ls -A "${keys}"; ls "$HOME/.aws/" 2>/dev/null | wc -l`)
    expect(r).toMatchObject({ code: 0, out: "hidden\n0\n" })
    expect(readFileSync(join(keys, "id_test"), "utf8")).toBe("FAKE-KEY")
  })

  test.skipIf(!existsSync("/mnt/c"))("/mnt is empty inside (Windows drives and their keys out of sight)", async () => {
    const w = world()
    const r = await jailed(w, "ls -A /mnt; [ -e /mnt/c ] || echo gone; touch ./still-writable && echo ok")
    // en WSL /etc/resolv.conf lleva a /mnt/wsl/resolv.conf, que vuelve de solo lectura (solo ese archivo)
    const dns = realPath("/etc/resolv.conf").startsWith("/mnt/") ? `${realPath("/etc/resolv.conf").split("/")[2]}\n` : ""
    expect(r.out).toBe(`${dns}gone\nok\n`)
  })

  test("/run is empty except DNS: docker's CLI socket, snapd and the system bus are gone; names still resolve with the network on", async () => {
    const w = world()
    const r = await jailed(w, "ls -A /run; for s in /run/docker-cli.sock /run/docker.sock /run/snapd.socket /run/dbus/system_bus_socket /var/run/docker.sock; do [ -e $s ] && echo \"has $s\"; done; touch /run/x 2>/dev/null || echo ro")
    expect(r.out).not.toContain("has ")
    expect(r.out).toContain("ro\n")
    expect(r.out.split("\n").filter((l) => l && l !== "ro").every((l) => l === "systemd")).toBe(true)
    const outside = Bun.spawnSync(["getent", "hosts", "github.com"], { env: { PATH: "/usr/bin:/bin" }, stdout: "ignore", stderr: "ignore", timeout: 5000 })
    if (outside.exitCode === 0) {
      const dns = await jailed(w, "getent hosts github.com >/dev/null && echo resolved")
      expect(dns.out).toBe("resolved\n")
    } else console.log("no DNS outside the jail either: skipped the name check")
  })

  test.skipIf(!PY)("no vsock inside (seccomp): socket(AF_VSOCK) fails with EAFNOSUPPORT, normal sockets work", async () => {
    const w = world()
    writeFileSync(
      join(w.project, "vs.py"),
      [
        "import socket",
        "s = socket.socket(socket.AF_INET, socket.SOCK_STREAM); s.close(); print('inet ok')",
        "try:",
        "    socket.socket(40, socket.SOCK_STREAM); print('vsock open')",
        "except OSError as e:",
        "    print('vsock errno', e.errno)",
        "",
      ].join("\n"),
    )
    const r = await jailed(w, `${PY} vs.py`)
    expect(r.out).toBe("inet ok\nvsock errno 97\n")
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
    expect((await jailed(w, "ls -A /run/WSL 2>/dev/null | wc -l")).out.trim()).toBe("0")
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

  test.skipIf(!PY)("own pid namespace: from outside, the setsid leader's session members, their ports and a group kill still work; a setsid grandchild dies with the jail", async () => {
    const w = world()
    const mark = `${Date.now() % 100000}.${process.pid % 1000}`
    writeFileSync(
      join(w.project, "srv.py"),
      ["import socket, time", "s = socket.socket(); s.bind(('127.0.0.1', 0)); s.listen(1)", "print(s.getsockname()[1], flush=True)", "time.sleep(60)", ""].join("\n"),
    )
    // el servidor, un nieto que se va a su propia sesión y el principal esperando
    const proc = spawnJailed(w, `setsid sleep 7${mark} & ${PY} srv.py & wait`, { setsid: true })
    const reader = proc.stdout.getReader()
    const first = new TextDecoder().decode((await reader.read()).value)
    const port = Number(first.trim())
    expect(port).toBeGreaterThan(0)
    const leader = proc.pid
    const members = sessionMembers(leader)
    expect(members).toContain(leader)
    expect(members.length).toBeGreaterThanOrEqual(3) // bwrap, su init (pid 1 dentro), bash, python
    expect(sessionPorts(leader)).toContain(`127.0.0.1:${port}`)
    const grandchild = pidsWith(`sleep 7${mark}`)
    expect(grandchild.length).toBe(1)
    expect(members).not.toContain(grandchild[0]!) // se fue de la sesión…
    signalSession(leader, "SIGTERM")
    await proc.exited
    // …pero muere con la jaula
    expect(await until(() => sessionMembers(leader).length === 0 && pidsWith(`sleep 7${mark}`).length === 0)).toBe(true)
    // y si el principal termina solo, igual
    const done = await jailed(w, `setsid sleep 8${mark} & echo started`)
    expect(done.out).toBe("started\n")
    expect(await until(() => pidsWith(`sleep 8${mark}`).length === 0)).toBe(true)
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

  test("network: false has no DNS at all: no /etc/resolv.conf target and no resolved varlink socket (it resolves outside the network namespace)", async () => {
    const w = world()
    const varlink = ["/usr/bin/varlinkctl", "/bin/varlinkctl"].find((v) => existsSync(v))
    const sock = "/run/systemd/resolve/io.systemd.Resolve"
    const ask = varlink ? `${varlink} call ${sock} io.systemd.Resolve.ResolveHostname '{"name":"github.com"}' >/dev/null 2>&1 && echo varlink;` : ""
    const cmd = `[ -e ${sock} ] && echo socket; [ -e /run/systemd/resolve ] && echo resolve-dir; cat /etc/resolv.conf >/dev/null 2>&1 && echo resolv.conf; ${ask} getent hosts github.com >/dev/null && echo resolved; true`
    const off = await jailed(w, cmd, { s: { network: false } })
    expect(off).toMatchObject({ code: 0, out: "" })
    // con la red encendida el DNS sigue (si afuera también hay)
    const outside = Bun.spawnSync(["getent", "hosts", "github.com"], { env: { PATH: "/usr/bin:/bin" }, stdout: "ignore", stderr: "ignore", timeout: 5000 })
    if (outside.exitCode === 0) expect((await jailed(w, cmd, { s: { network: true } })).out).toContain("resolved\n")
  })

  test("per-command cost of the jail", async () => {
    const w = world()
    const env = { PATH: "/usr/bin:/bin", HOME: w.home }
    const time = async (make: () => { argv: string[]; fd?: number }) => {
      const ms: number[] = []
      for (let i = 0; i < 15; i++) {
        const t = performance.now()
        const { argv, fd } = make()
        const stdio: ("ignore" | number)[] = ["ignore", "ignore", "ignore"]
        if (fd !== undefined) stdio[3] = fd
        const proc = Bun.spawn(argv, { cwd: w.project, env, stdio: stdio as ["ignore", "ignore", "ignore"] })
        if (fd !== undefined) closeSync(fd)
        await proc.exited
        ms.push(performance.now() - t)
      }
      return ms.sort((a, b) => a - b)[7]!
    }
    const inner = ["/bin/bash", "-c", "--", "true"]
    const plain = await time(() => ({ argv: inner }))
    // lo que paga cada comando: armar las opciones, abrir el filtro y arrancar bwrap
    const caged = await time(() => ({ argv: wrapArgv(probe.bin!, bwrapArgs(realPlan(w)), inner), fd: openSeccomp(w.tmpDir) }))
    // y después, sin bloquear, la red de seguridad de git (afterCommand)
    const reg = new RepoRegistry({ fs: jailFs(w) })
    await reg.seed(w.project, 2000)
    const checked: number[] = []
    for (let i = 0; i < 15; i++) {
      const t = performance.now()
      await reg.afterCommand(w.project, 2000)
      checked.push(performance.now() - t)
    }
    const check = checked.sort((a, b) => a - b)[7]!
    console.log(`sandbox cost: bash ${plain.toFixed(1)} ms, bwrap+bash ${caged.toFixed(1)} ms (+${(caged - plain).toFixed(1)} ms per command), afterCommand ${check.toFixed(1)} ms (medians of 15)`)
    expect(caged).toBeLessThan(1000)
  })
})
