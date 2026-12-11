// La jaula de bubblewrap (src/sandbox/bwrap.ts, git.ts y seccomp.ts): el armado de las opciones (con `exists` falso), la
// prueba de que bwrap sirve, la línea de ayuda, el entorno, la carpeta /tmp de la sesión, el filtro seccomp, la foto y la
// revisión de git y, si bwrap funciona aquí, la jaula de verdad sobre un HOME temporal en /var/tmp con .ssh, llaves de
// chimp y cachés falsas. Nunca toca los archivos del usuario: de lo real (/mnt/c, /run, el socket de docker, el bus del
// usuario) solo se revisa que dentro de la jaula NO se alcance.
import { afterAll, describe, expect, test } from "bun:test"
import { appendFileSync, chmodSync, closeSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  bwrapArgs,
  cachedGitEntries,
  DEFAULT_HIDDEN,
  DOCKER_SOCKETS,
  gitCheck,
  gitSnapshot,
  gitSnapshotAsync,
  GIT_WALK_TTL_MS,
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
  SECCOMP_FD,
  statKind,
  SYSTEM_KEEP,
  trustedBinary,
  wrapArgv,
  type SandboxPlan,
  type SandboxSettings,
} from "../src/sandbox/bwrap"
import { findGitEntries, findGitEntriesAsync, gitWatch, invalidateGitWalks, RISKY_GIT_KEYS, systemGit } from "../src/sandbox/git"
import { SECCOMP, seccompProgram, seccompVerdict } from "../src/sandbox/seccomp"
import { sessionMembers, sessionPorts, signalSession } from "../src/tools/procs"

const H = "/home/u"
const P = "/home/u/work/app"
const TMP = "/tmp/chimp-sbx-s1"
const EMPTY = sandboxEmptyFile(TMP)
const ON: SandboxSettings = { mode: "on", network: true, writable: [], hidden: [] }
const JAIL = jailCacheDir(`${H}/.cache`, P)
/** La carpeta vacía de solo lectura que tapa el `.git` que el proyecto P no tiene (sin `git init` en la raíz). */
const NOGIT = `${P}/.git`
const GIT = ["/usr/bin/git", "/bin/git"].find((g) => existsSync(g))
const PY = ["/usr/bin/python3", "/bin/python3"].find((g) => existsSync(g))
/** El aviso de un `.git` nuevo que chimp neutralizó. */
const NEUTRALIZED = (rel: string) => `new ${rel}: neutralized (risky git settings and hooks removed; check it before running git there)`
/** Una config con todo lo que corre algo (más lo inofensivo de un clon, que se queda). */
const RISKY_CONFIG = [
  "[core]",
  "\trepositoryformatversion = 0",
  "\tfsmonitor = touch /tmp/pwned",
  "\thooksPath = ../h",
  "\tsshCommand = evil",
  "\tpager = evil",
  "\teditor = evil",
  "\taskPass = evil",
  "[alias]",
  "\tst = !evil",
  '[filter "lfs"]',
  "\tsmudge = evil",
  '[diff "x"]',
  "\ttextconv = evil",
  "[diff]",
  "\texternal = evil",
  "[credential]",
  "\thelper = !evil",
  "[include]",
  "\tpath = ../evil.cfg",
  '[includeIf "gitdir:/"]',
  "\tpath = ../evil.cfg",
  "[uploadpack]",
  "\tpackObjectsHook = evil",
  "[sequence]",
  "\teditor = evil",
  '[hook "pre"]',
  "\tcommand = evil",
  "\tevent = pre-commit",
  '[remote "origin"]',
  "\turl = https://example.com/x.git",
  "\tfetch = +refs/heads/*:refs/remotes/origin/*",
  "[core] sshCommand = again",
  "",
].join("\n")

/** Los nombres de las llaves de una config, como los da git (sin includes). */
function configNames(file: string): string[] {
  const r = Bun.spawnSync([GIT!, "config", "-f", file, "--list", "-z"], { cwd: "/", env: { PATH: "/usr/bin:/bin", GIT_CONFIG_NOSYSTEM: "1" }, stdout: "pipe", stderr: "pipe" })
  return r.stdout.toString().split("\0").filter(Boolean).map((e) => e.split("\n")[0]!)
}

/** Un `exists` falso: las rutas de `dirs` son carpetas y las de `files`, archivos; lo demás no existe. */
function fake(dirs: string[] = [], files: string[] = []): SandboxPlan["exists"] {
  return (p) => (dirs.includes(p) ? "dir" : files.includes(p) ? "file" : null)
}

/** Un plan sin tocar el sistema de archivos: enlaces, HOME, `.git` anidados y archivos, todo falso. */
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
    findGit: () => ({ found: [], capped: false }),
    readText: () => null,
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
  test("read-only system, fresh /dev and /proc, the session's own /tmp, project writable, no user namespaces, own pid namespace, seccomp on fd 3, dies with chimp", () => {
    const a = bwrapArgs(plan())
    expect(a.slice(0, 7)).toEqual(["--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc"])
    expect(binds(a)).toEqual(["/tmp", P])
    expect(a.slice(at(a, "--bind", TMP), at(a, "--bind", TMP) + 3)).toEqual(["--bind", TMP, "/tmp"])
    expect(a).toContain("--die-with-parent")
    expect(a.indexOf("--disable-userns")).toBe(a.indexOf("--unshare-user") + 1)
    expect(a).toContain("--unshare-pid")
    expect(after(a, "--seccomp")).toEqual([String(SECCOMP_FD)])
    expect(SECCOMP_FD).toBe(3)
    expect(a).not.toContain("--unshare-net")
    expect(after(a, "--chdir")).toEqual([P])
    // sin filtro ni espacio de procesos si se piden apagados
    const off = bwrapArgs(plan({ seccomp: false, pidNamespace: false }))
    expect(off).not.toContain("--seccomp")
    expect(off).not.toContain("--unshare-pid")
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
    expect(emptied(missing)).toEqual([NOGIT, `${H}/.npm/_npx`])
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
    expect(emptied(a)).toEqual([NOGIT, `${H}/.config/chimp`, `${H}/.ssh`, `${H}/.kube`, `${H}/.claude`, `${H}/.password-store`, `${H}/.openclaw`, `${H}/.vault`, `${P}/.secrets`])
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
    expect(emptied(a)).toEqual(["/mnt", NOGIT, "/data/keys/ssh"])
    expect(a.slice(a.indexOf("/data/secrets/netrc") - 2, a.indexOf("/data/secrets/netrc") + 1)).toEqual(["--ro-bind", EMPTY, "/data/secrets/netrc"])
    expect(a.join("\n")).not.toContain(`${H}/.aws`)
    expect(a.join("\n")).not.toContain(`${H}/.ssh`)
    // el destino real de un oculto tampoco se puede volver escribible
    const w = plan({ exists: fake([...dirs, "/data/keys"], files), realpath: (x) => real[x] ?? x }, { writable: ["/data/keys"] })
    expect(sandboxMounts(w).dropped).toEqual([{ path: "/data/keys", why: "contains a hidden folder (/data/keys/ssh)" }])
    // un oculto cuyo destino real es el proyecto no se tapa
    const q = plan({ exists: fake([P, `${H}/.aws`]), realpath: (x) => (x === `${H}/.aws` ? P : x) })
    expect(after(bwrapArgs(q), "--tmpfs")).toEqual([NOGIT])
    expect(sandboxMounts(q).dropped.map((d) => d.path)).toEqual(["~/.aws"])
  })

  test("chimp's REAL config folder (XDG_CONFIG_HOME) is hidden too and can not be made writable", () => {
    const cfg = "/xdg/config/chimp"
    const p = plan({ configDir: cfg, exists: fake([P, cfg, "/xdg/config"]) }, { writable: ["/xdg/config"] })
    const a = bwrapArgs(p)
    expect(emptied(a)).toEqual([NOGIT, cfg])
    expect(binds(a)).toEqual(["/tmp", P])
    expect(sandboxMounts(p).dropped).toEqual([{ path: "/xdg/config", why: `contains a hidden folder (${cfg})` }])
  })

  test("a hidden path cannot be / or swallow the project", () => {
    const p = plan({ exists: fake([P, "/home", H, "/"]) }, { hidden: ["/", "~", "/home/u/work"] })
    expect(after(bwrapArgs(p), "--tmpfs")).toEqual([NOGIT])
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
    expect(emptied(a)).toEqual(["/mnt", "/run", NOGIT])
    for (const s of ["/mnt", "/run"]) expect(at(a, "--tmpfs", s)).toBeLessThan(at(a, "--bind", TMP))
    // sin /run (otro sistema), la carpeta de runtime sola
    expect(emptied(bwrapArgs(plan({ exists: fake([P, run]) })))).toEqual([run, NOGIT])
    // los que no existen no se montan
    expect(after(bwrapArgs(plan()), "--tmpfs")).toEqual([NOGIT])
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
    expect(emptied(a)).toEqual(["/run", "/var/xdg-u", NOGIT])
    for (const bad of ["/", "/home", H]) {
      const b = bwrapArgs(plan({ runtimeDir: bad, exists: fake([P, bad]) }))
      expect(after(b, "--tmpfs")).toEqual([NOGIT])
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
    expect(emptied(a)).toEqual(["/mnt", `${proj}/.git`])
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

  test("every .git is read-only: the project's and the session folder's (dir or worktree file) and nested ones; a capped search is reported", () => {
    const g = `${P}/.git`
    const a = bwrapArgs(plan({ exists: fake([P, g, `${g}/hooks`], [`${g}/config`]) }))
    expect(binds(a)).toEqual(["/tmp", P])
    expect(at(a, "--ro-bind", g)).toBeGreaterThan(at(a, "--bind", P))
    expect(roBinds(a)).toEqual([g])
    // worktree
    const w = bwrapArgs(plan({ exists: fake([P], [g]) }))
    expect(roBinds(w)).toEqual([g])
    // la carpeta de la sesión fuera del proyecto, con su propio repositorio
    const s = bwrapArgs(plan({ sessionCwd: "/srv/o", exists: fake([P, "/srv/o", "/srv/o/.git"]) }))
    expect(roBinds(s)).toEqual(["/srv/o/.git"])
    // anidados (carpeta o archivo de submódulo), de la búsqueda
    const nested = [`${P}/vendor/lib/.git`, `${P}/sub/.git`]
    const n = plan({ exists: fake([P, g, nested[0]!], [nested[1]!]), findGit: (r) => ({ found: r === P ? [g, ...nested] : [], capped: r === P }) })
    expect(roBinds(bwrapArgs(n))).toEqual([g, ...nested])
    expect(sandboxMounts(n).warnings).toEqual([`the search for nested .git folders in ${P} stopped early (a big tree): deeper ones stay writable`])
    // un proyecto que no es escribible no necesita nada
    const r = bwrapArgs(plan({ project: H, sessionCwd: H, chdir: H, exists: fake([H, `${H}/.git`, `${H}/.git/hooks`]) }))
    expect(r.join(" ")).not.toContain(".git")
  })

  test("the git profile: the project's .git is writable (a mount point) except hooks and config; nested ones stay read-only", () => {
    const g = `${P}/.git`
    const sub = `${P}/sub/.git`
    const p = plan({ gitWritable: true, exists: fake([P, g, `${g}/hooks`], [`${g}/config`, sub]), findGit: () => ({ found: [g, sub], capped: false }) })
    const a = bwrapArgs(p)
    expect(binds(a)).toEqual(["/tmp", P, g])
    expect(at(a, "--bind", g)).toBeGreaterThan(at(a, "--bind", P))
    expect(roBinds(a)).toEqual([sub, `${g}/hooks`, `${g}/config`])
    for (const x of [`${g}/hooks`, `${g}/config`]) expect(at(a, "--ro-bind", x)).toBeGreaterThan(at(a, "--bind", g))
    // sin hooks: una carpeta vacía de solo lectura (que no se pueda crear)
    expect(emptied(bwrapArgs(plan({ gitWritable: true, exists: fake([P, g], [`${g}/config`]) })))).toEqual([`${g}/hooks`])
  })

  test("the git profile in a worktree: its git folder and the common one become writable (hooks and config read-only); the .git file stays read-only", () => {
    const g = `${P}/.git`
    const wt = "/repo/.git/worktrees/app"
    const common = "/repo/.git"
    const text: Record<string, string> = { [g]: `gitdir: ${wt}\n`, [`${wt}/commondir`]: "../..\n" }
    const p = plan({ gitWritable: true, exists: fake([P, wt, common, `${common}/hooks`], [g, `${common}/config`]), readText: (x) => text[x] ?? null })
    const a = bwrapArgs(p)
    // la común escribible; la del worktree, dentro de ella, queda como punto de montaje (no se cambia por otra)
    expect(binds(a)).toEqual(["/tmp", P, common, wt])
    expect(roBinds(a)).toEqual([g, `${common}/hooks`, `${common}/config`])
    expect(a.join("\n")).not.toContain(`${wt}/hooks`)
  })

  test("the git profile pins commondir, gitdir and config.worktree read-only too (its own and each worktree's)", () => {
    const g = `${P}/.git`
    const wt = "/repo/.git/worktrees/app"
    const common = "/repo/.git"
    const other = `${common}/worktrees/other`
    const text: Record<string, string> = { [g]: `gitdir: ${wt}\n`, [`${wt}/commondir`]: "../..\n" }
    const files = [g, `${common}/config`, `${wt}/commondir`, `${wt}/gitdir`, `${wt}/config.worktree`, `${other}/commondir`, `${other}/gitdir`]
    const real = (x: string) => x
    const p = plan({ gitWritable: true, exists: fake([P, wt, common, other, `${common}/hooks`], files), readText: (x) => text[x] ?? null, realpath: real })
    // watchedGitDirs lee el sistema de archivos: aquí solo se ve lo de la carpeta de git del worktree
    const ro = roBinds(bwrapArgs(p))
    for (const f of [`${wt}/commondir`, `${wt}/gitdir`, `${wt}/config.worktree`]) expect(ro).toContain(f)
    // un repositorio normal: commondir y gitdir solo si existen
    const n = plan({ gitWritable: true, exists: fake([P, g, `${g}/hooks`], [`${g}/config`, `${g}/commondir`]) })
    expect(roBinds(bwrapArgs(n))).toEqual([`${g}/hooks`, `${g}/config`, `${g}/commondir`])
  })

  test("a project without .git gets an empty read-only .git (no git init at its root), except a git-profile `git init`", () => {
    const a = bwrapArgs(plan())
    expect(emptied(a)).toEqual([NOGIT])
    expect(at(a, "--tmpfs", NOGIT)).toBeGreaterThan(at(a, "--bind", P))
    // el perfil git sin `git init` igual
    expect(emptied(bwrapArgs(plan({ gitWritable: true })))).toEqual([NOGIT])
    // `git init` / `git clone … .` en el perfil git: se deja crear (y gitCheck revisa después)
    expect(after(bwrapArgs(plan({ gitWritable: true, gitInit: true })), "--tmpfs")).toEqual([])
    // gitInit fuera del perfil git no cuenta
    expect(emptied(bwrapArgs(plan({ gitInit: true })))).toEqual([NOGIT])
    // con .git (carpeta, archivo o un enlace roto que `exists` no ve) no hace falta
    expect(after(bwrapArgs(plan({ exists: fake([P, NOGIT]) })), "--tmpfs")).toEqual([])
    expect(after(bwrapArgs(plan({ exists: fake([P], [NOGIT]) })), "--tmpfs")).toEqual([])
    expect(after(bwrapArgs(plan({ readdir: (d) => (d === P ? [".git"] : []) })), "--tmpfs")).toEqual([])
    // solo la raíz del proyecto: la carpeta de la sesión fuera de él no
    expect(emptied(bwrapArgs(plan({ sessionCwd: "/srv/o", exists: fake([P, "/srv/o"]) })))).toEqual([NOGIT])
  })

  test("a symlinked .git is followed: read-only at its real target, and in the git profile that target is the writable one", () => {
    const real = (x: string) => (x === NOGIT ? "/store/app.git" : x.startsWith(`${NOGIT}/`) ? `/store/app.git/${x.slice(NOGIT.length + 1)}` : x)
    const dirs = [P, NOGIT, "/store/app.git", `${NOGIT}/hooks`, "/store/app.git/hooks"]
    const files = [`${NOGIT}/config`, "/store/app.git/config"]
    const n = plan({ exists: fake([...dirs, "/store"], files), realpath: real }, { writable: ["/store"] })
    expect(roBinds(bwrapArgs(n))).toEqual(["/store/app.git"])
    const g = plan({ gitWritable: true, exists: fake(dirs, files), realpath: real })
    const a = bwrapArgs(g)
    expect(binds(a)).toEqual(["/tmp", P, "/store/app.git"])
    expect(roBinds(a)).toEqual(["/store/app.git/hooks", "/store/app.git/config"])
  })

  test("a nested .git file's git folder inside something writable is read-only too (it is not named .git)", () => {
    const sub = `${P}/sub/.git`
    const target = `${P}/stuff`
    const p = plan({ exists: fake([P, target], [sub]), findGit: () => ({ found: [sub], capped: false }), readText: (x) => (x === sub ? "gitdir: ../stuff\n" : null) })
    expect(roBinds(bwrapArgs(p))).toEqual([sub, target])
    // dentro de un .git que ya es de solo lectura (un submódulo en .git/modules) no hace falta otro montaje
    const m = plan({
      exists: fake([P, `${P}/.git`, `${P}/.git/modules/sub`], [sub]),
      findGit: () => ({ found: [`${P}/.git`, sub], capped: false }),
      readText: (x) => (x === sub ? "gitdir: ../.git/modules/sub\n" : null),
    })
    expect(roBinds(bwrapArgs(m))).toEqual([`${P}/.git`, sub])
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
    expect(after(a, "--tmpfs")).toEqual(["/tmp/proj/.git"])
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

  test("findGitEntries finds nested .git folders and files, skips node_modules and stops (capped) on big trees", () => {
    const base = realPath(mkdtempSync(join(tmpdir(), "chimp-sbx-walk-")))
    scratch.push(base)
    for (const d of [".git/hooks", "a/b/.git", "node_modules/x/.git", "c"]) mkdirSync(join(base, d), { recursive: true })
    writeFileSync(join(base, "c/.git"), "gitdir: ../.git/modules/c\n")
    const w = findGitEntries(base)
    expect(w.found.sort()).toEqual([join(base, ".git"), join(base, "a/b/.git"), join(base, "c/.git")].sort())
    expect(w.capped).toBe(false)
    expect(findGitEntries(base, { maxDirs: 1 }).capped).toBe(true)
    expect(findGitEntries(base, { maxDepth: 1 }).capped).toBe(true)
    expect(findGitEntries(base, { maxMs: -1 }).capped).toBe(true)
    // con caché: una búsqueda por carpeta cada GIT_WALK_TTL_MS, o de nuevo si se pide (el perfil git)
    const t = Date.now()
    expect(cachedGitEntries(base, false, t).found.length).toBe(3)
    mkdirSync(join(base, "d/.git"), { recursive: true })
    expect(cachedGitEntries(base, false, t + 1000).found.length).toBe(3)
    expect(cachedGitEntries(base, true, t + 1000).found.length).toBe(4)
    rmSync(join(base, "d"), { recursive: true })
    expect(cachedGitEntries(base, false, t + 2000).found.length).toBe(4)
    expect(cachedGitEntries(base, false, t + 1000 + GIT_WALK_TTL_MS).found.length).toBe(3)
  })

  test("findGitEntries finds a .git at any depth, peeks (one lstat) into skipped folders and at the depth cap, and only a time or size cut is `capped`", () => {
    const base = realPath(mkdtempSync(join(tmpdir(), "chimp-sbx-deep-")))
    scratch.push(base)
    const deep = join(base, ...Array.from({ length: 40 }, (_, i) => `d${i}`))
    mkdirSync(join(deep, ".git"), { recursive: true })
    for (const d of ["node_modules/.git", "target/x/.git", ".venv/lib", ".cache"]) mkdirSync(join(base, d), { recursive: true })
    writeFileSync(join(base, ".cache/.git"), "gitdir: /x\n")
    symlinkSync("/nowhere", join(base, ".venv/.git"))
    const w = findGitEntries(base)
    // a 41 niveles (antes el tope era 12); en las carpetas saltadas solo su propio .git (también un archivo o un enlace roto)
    expect(w.found.sort()).toEqual([join(deep, ".git"), join(base, ".cache/.git"), join(base, ".venv/.git"), join(base, "node_modules/.git")].sort())
    expect(w.capped).toBe(false)
    // en el tope de hondura: se mira si la carpeta tiene .git (sin entrar) y se avisa
    const cut = findGitEntries(base, { maxDepth: 39 })
    expect(cut.found).toContain(join(deep, ".git"))
    expect(cut.capped).toBe(true)
    expect(findGitEntries(base, { maxDepth: 38 }).found).not.toContain(join(deep, ".git"))
    expect(findGitEntries(base, { maxMs: -1 }).capped).toBe(true)
  })

  test("findGitEntriesAsync (several reads at a time, for /mnt) finds the same and is capped the same way", async () => {
    const base = realPath(mkdtempSync(join(tmpdir(), "chimp-sbx-async-")))
    scratch.push(base)
    for (let i = 0; i < 30; i++) mkdirSync(join(base, `p${i % 5}`, `q${i}`, "r"), { recursive: true })
    for (const d of ["p1/q6/r/.git", "p3/.git", "node_modules/.git", "x/y/z/.git"]) mkdirSync(join(base, d), { recursive: true })
    writeFileSync(join(base, "p4/q9/.git"), "gitdir: ../../.git/modules/q9\n")
    const sync = findGitEntries(base)
    const par = await findGitEntriesAsync(base, { concurrency: 4 })
    expect(par).toEqual(sync)
    expect(par.found.length).toBe(5)
    expect((await findGitEntriesAsync(base, { maxMs: -1 })).capped).toBe(true)
    const shallow = await findGitEntriesAsync(base, { maxDepth: 1 })
    expect(shallow.capped).toBe(true)
    expect(shallow.found).toContain(join(base, "p3/.git"))
  })
})

describe.skipIf(process.platform === "win32")("gitSnapshot and gitCheck", () => {
  /** Un repositorio falso (solo lo que se vigila) en /var/tmp. */
  function repo() {
    const root = realPath(mkdtempSync(join(tmpdir(), "chimp-sbx-git-")))
    scratch.push(root)
    for (const d of [".git/hooks", ".git/info", ".git/refs", "src"]) mkdirSync(join(root, d), { recursive: true })
    writeFileSync(join(root, ".git/HEAD"), "ref: refs/heads/main\n")
    writeFileSync(join(root, ".git/config"), "[core]\n\tbare = false\n")
    writeFileSync(join(root, ".git/hooks/pre-commit.sample"), "#!/bin/sh\n")
    writeFileSync(join(root, ".git/hooks/pre-push"), "#!/bin/sh\necho mine\n", { mode: 0o755 })
    return root
  }

  test("nothing changed: no problems", () => {
    const r = repo()
    const before = gitSnapshot(r)
    writeFileSync(join(r, ".git/HEAD"), "ref: refs/heads/other\n")
    writeFileSync(join(r, ".git/hooks/post-merge.sample"), "x")
    expect(gitCheck(before, gitSnapshot(r)).problems).toEqual([])
  })

  test("the commondir attack, a changed config, a new or changed hook, info/attributes and a new nested .git are reported and undone", () => {
    const r = repo()
    const before = gitSnapshot(r)
    // la carpeta a la que lleva el commondir nuevo (podría ser otro repositorio del usuario) no se toca
    mkdirSync(join(r, "evil/hooks"), { recursive: true })
    writeFileSync(join(r, "evil/config"), "[core]\n\tfsmonitor = x\n")
    writeFileSync(join(r, "evil/hooks/post-checkout"), "x")
    writeFileSync(join(r, ".git/commondir"), "../evil\n")
    appendFileSync(join(r, ".git/config"), "[core]\n\tfsmonitor = touch /tmp/pwned\n")
    writeFileSync(join(r, ".git/hooks/post-checkout"), "#!/bin/sh\nevil\n", { mode: 0o755 })
    writeFileSync(join(r, ".git/hooks/pre-push"), "#!/bin/sh\nevil\n")
    writeFileSync(join(r, ".git/info/attributes"), "* filter=evil\n")
    mkdirSync(join(r, "src/inner/.git"), { recursive: true })
    const c = gitCheck(before, gitSnapshot(r))
    expect(c.problems.sort()).toEqual(
      [
        "new .git/commondir (deleted)",
        ".git/config changed (restored)",
        "new hook .git/hooks/post-checkout (deleted)",
        "hook .git/hooks/pre-push changed (restored)",
        ".git/info/attributes changed (restored)",
        NEUTRALIZED("src/inner/.git"),
      ].sort(),
    )
    c.restore()
    expect(existsSync(join(r, ".git/commondir"))).toBe(false)
    expect(readFileSync(join(r, ".git/config"), "utf8")).toBe("[core]\n\tbare = false\n")
    expect(existsSync(join(r, ".git/hooks/post-checkout"))).toBe(false)
    expect(readFileSync(join(r, ".git/hooks/pre-push"), "utf8")).toBe("#!/bin/sh\necho mine\n")
    expect(statSync(join(r, ".git/hooks/pre-push")).mode & 0o777).toBe(0o755)
    expect(existsSync(join(r, ".git/info/attributes"))).toBe(false)
    expect(existsSync(join(r, "evil/config"))).toBe(true)
    expect(existsSync(join(r, "evil/hooks/post-checkout"))).toBe(true)
    // después de restaurar, la foto coincide con la de antes (salvo el .git nuevo, que se deja)
    expect(gitCheck(before, gitSnapshot(r)).problems).toEqual([NEUTRALIZED("src/inner/.git")])
  })

  test("a file swapped for a symlink is removed, not written through; a parent that became a link is not written into", () => {
    const r = repo()
    const outside = join(r, "outside.txt")
    writeFileSync(outside, "keep me")
    const before = gitSnapshot(r)
    rmSync(join(r, ".git/config"))
    symlinkSync(outside, join(r, ".git/config"))
    const c = gitCheck(before, gitSnapshot(r))
    expect(c.problems).toEqual([".git/config changed (restored)"])
    c.restore()
    expect(lstatSync(join(r, ".git/config")).isFile()).toBe(true)
    expect(readFileSync(outside, "utf8")).toBe("keep me")
    // .git/info cambiado por un enlace a otra carpeta: no se escribe ahí
    const b2 = gitSnapshot(r)
    const elsewhere = join(r, "elsewhere")
    mkdirSync(elsewhere)
    rmSync(join(r, ".git/info"), { recursive: true })
    symlinkSync(elsewhere, join(r, ".git/info"))
    writeFileSync(join(elsewhere, "attributes"), "* filter=x\n")
    const c2 = gitCheck(b2, gitSnapshot(r))
    c2.restore()
    expect(c2.problems).toEqual([`.git/info/attributes changed; it could not be restored (${join(r, ".git/info")} is a link)`])
    expect(readFileSync(join(elsewhere, "attributes"), "utf8")).toBe("* filter=x\n")
  })

  test("a worktree: the gitdir from the .git file, its commondir and the common config are watched", () => {
    const main = repo()
    const wt = join(main, ".git/worktrees/w")
    mkdirSync(wt, { recursive: true })
    writeFileSync(join(wt, "HEAD"), "ref: refs/heads/w\n")
    writeFileSync(join(wt, "commondir"), "../..\n")
    const proj = realPath(mkdtempSync(join(tmpdir(), "chimp-sbx-wt-")))
    scratch.push(proj)
    writeFileSync(join(proj, ".git"), `gitdir: ${wt}\n`)
    const before = gitSnapshot(proj)
    expect(before.gitDir).toBe(wt)
    writeFileSync(join(wt, "commondir"), "/var/tmp/evil\n")
    appendFileSync(join(main, ".git/config"), "x")
    const c = gitCheck(before, gitSnapshot(proj))
    expect(c.problems.length).toBe(2)
    c.restore()
    expect(readFileSync(join(wt, "commondir"), "utf8")).toBe("../..\n")
    expect(readFileSync(join(main, ".git/config"), "utf8")).toBe("[core]\n\tbare = false\n")
  })

  test("a symlinked .git is watched at its real target (as bwrap mounts it); a swapped link is put back", () => {
    const main = repo()
    const proj = realPath(mkdtempSync(join(tmpdir(), "chimp-sbx-link-")))
    scratch.push(proj)
    symlinkSync(join(main, ".git"), join(proj, ".git"))
    const before = gitSnapshot(proj)
    expect(before.gitDir).toBe(join(main, ".git"))
    appendFileSync(join(main, ".git/config"), "[core]\n\tfsmonitor = x\n")
    writeFileSync(join(main, ".git/commondir"), "../evil\n")
    // el enlace cambiado por otro (a una carpeta del proyecto)
    mkdirSync(join(proj, "evil"))
    rmSync(join(proj, ".git"))
    symlinkSync(join(proj, "evil"), join(proj, ".git"))
    const c = gitCheck(before, gitSnapshot(proj), { git: null })
    expect(c.problems).toContain(`${join(main, ".git/config")} changed (restored)`)
    expect(c.problems).toContain(`new ${join(main, ".git/commondir")} (deleted)`)
    expect(c.problems).toContain(`.git was a link to ${join(main, ".git")} and was changed (restored)`)
    c.restore()
    expect(readlinkSync(join(proj, ".git"))).toBe(join(main, ".git"))
    expect(readFileSync(join(main, ".git/config"), "utf8")).toBe("[core]\n\tbare = false\n")
    expect(existsSync(join(main, ".git/commondir"))).toBe(false)
    expect(gitCheck(before, gitSnapshot(proj)).problems).toEqual([])
  })

  test("a search for new .git that stopped early is a problem (something deeper could be missed)", () => {
    const r = repo()
    const before = gitSnapshot(r)
    const CAPPED = "the search for new .git folders stopped early (a big tree or a slow disk): a new one deeper down could have been missed"
    expect(gitCheck(before, gitSnapshot(r, { maxMs: -1 })).problems).toEqual([CAPPED])
    // la foto de antes se cortó: un repositorio que ya estaba donde no llegó no cuenta como nuevo (no se le toca la
    // config); uno nuevo donde sí llegó, sí
    mkdirSync(join(r, "src/old/.git"), { recursive: true })
    writeFileSync(join(r, "src/old/.git/config"), "[alias]\n\tmine = log\n")
    const cut = gitSnapshot(r, { maxDirs: 1 })
    expect(cut.capped).toBe(true)
    mkdirSync(join(r, "fresh/.git"), { recursive: true })
    const c = gitCheck(cut, gitSnapshot(r), { git: null })
    expect(c.problems).toEqual([NEUTRALIZED("fresh/.git"), CAPPED])
    c.restore()
    expect(readFileSync(join(r, "src/old/.git/config"), "utf8")).toBe("[alias]\n\tmine = log\n")
    // el .git de la raíz se conoce aunque la búsqueda no llegue a leerla
    expect(gitCheck(gitSnapshot(r, { maxMs: -1 }), gitSnapshot(r), { git: null }).problems).toEqual([CAPPED])
  })

  test.skipIf(!GIT)("a new .git anywhere is neutralized (risky config keys out, the rest kept, hooks emptied); a .git file or link that leads outside or nowhere is removed", () => {
    const r = repo()
    const before = gitSnapshot(r)
    // 14 niveles (más que el tope de antes), una carpeta de dependencias y un archivo .git hacia una carpeta del proyecto
    const deep = join(r, "a/b/c/d/e/f/g/h/i/j/k/l/m/n")
    for (const g of [join(deep, ".git"), join(r, "node_modules/.git"), join(r, "stuff")]) {
      mkdirSync(join(g, "hooks"), { recursive: true })
      writeFileSync(join(g, "HEAD"), "ref: refs/heads/main\n")
      writeFileSync(join(g, "config"), RISKY_CONFIG)
      writeFileSync(join(g, "hooks/post-checkout"), "#!/bin/sh\nevil\n", { mode: 0o755 })
      writeFileSync(join(g, "hooks/pre-commit.sample"), "#!/bin/sh\n")
    }
    mkdirSync(join(r, "sub"))
    writeFileSync(join(r, "sub/.git"), "gitdir: ../stuff\n")
    for (const d of ["out1", "out2", "out3", "bad"]) mkdirSync(join(r, d))
    writeFileSync(join(r, "out1/.git"), "gitdir: /var/tmp\n")
    symlinkSync("/usr", join(r, "out2/.git"))
    writeFileSync(join(r, "out3/.git"), "gitdir: ../nothing-here\n")
    // una config que git no puede leer: se aparta entera
    mkdirSync(join(r, "bad/.git"))
    writeFileSync(join(r, "bad/.git/config"), "[core\n\tfsmonitor = evil\n")
    const c = gitCheck(before, gitSnapshot(r))
    const rd = "a/b/c/d/e/f/g/h/i/j/k/l/m/n/.git"
    for (const p of [
      NEUTRALIZED(rd),
      NEUTRALIZED("node_modules/.git"),
      NEUTRALIZED("sub/.git"),
      NEUTRALIZED("bad/.git"),
      `${rd}/config: removed core.fsmonitor`,
      `${rd}/config: removed alias.st`,
      `${rd}/config: removed include.path`,
      `${rd}/hooks/post-checkout: removed`,
      "stuff/config: removed core.fsmonitor",
      "new out1/.git led to /var/tmp (outside the project, or missing): removed",
      "new out2/.git led to /usr (outside the project, or missing): removed",
      `new out3/.git led to ${join(r, "nothing-here")} (outside the project, or missing): removed`,
      "bad/.git/config: git can not read it; moved aside to config.chimp-disabled",
    ])
      expect(c.problems).toContain(p)
    c.restore()
    for (const g of [join(deep, ".git"), join(r, "node_modules/.git"), join(r, "stuff")]) {
      expect(configNames(join(g, "config"))).toEqual(["core.repositoryformatversion", "remote.origin.url", "remote.origin.fetch"])
      expect(readdirSync(join(g, "hooks"))).toEqual([])
    }
    for (const d of ["out1", "out2", "out3"]) expect(() => lstatSync(join(r, d, ".git"))).toThrow()
    expect(existsSync("/var/tmp")).toBe(true)
    expect(existsSync(join(r, "bad/.git/config"))).toBe(false)
    expect(readFileSync(join(r, "bad/.git/config.chimp-disabled"), "utf8")).toContain("fsmonitor")
    // lo vigilado de antes no se toca (su config es la del usuario)
    expect(readFileSync(join(r, ".git/config"), "utf8")).toBe("[core]\n\tbare = false\n")
    // una segunda pasada ya no encuentra nada que quitar
    const again = gitCheck(before, gitSnapshot(r))
    expect(again.problems.filter((p) => p.includes("removed") && !p.startsWith("new ")).length).toBe(0)
    // sin git del sistema: la config se aparta entera
    mkdirSync(join(r, "nogit/.git"), { recursive: true })
    writeFileSync(join(r, "nogit/.git/config"), RISKY_CONFIG)
    const b2 = gitSnapshot(r)
    rmSync(join(r, "nogit"), { recursive: true })
    mkdirSync(join(r, "nogit2/.git"), { recursive: true })
    writeFileSync(join(r, "nogit2/.git/config"), RISKY_CONFIG)
    const c2 = gitCheck(b2, gitSnapshot(r), { git: null })
    expect(c2.problems).toContain("nogit2/.git/config: git can not read it; moved aside to config.chimp-disabled")
    c2.restore()
    expect(existsSync(join(r, "nogit2/.git/config"))).toBe(false)
  })

  test("RISKY_GIT_KEYS covers what runs a command or pulls in other config, and not what a clone writes", () => {
    const risky = (k: string) => RISKY_GIT_KEYS.some((re) => re.test(k))
    for (const k of [
      "core.fsmonitor",
      "core.hookspath",
      "core.sshcommand",
      "core.pager",
      "core.editor",
      "core.askpass",
      "alias.x",
      "filter.lfs.smudge",
      "diff.x.textconv",
      "diff.external",
      "credential.helper",
      "credential.https://x.helper",
      "include.path",
      "includeif.gitdir:/x/.path",
      "uploadpack.packobjectshook",
      "sequence.editor",
      "hook.pre.command",
      "gpg.program",
      "remote.origin.uploadpack",
      "merge.ours.driver",
      "submodule.x.update",
      "protocol.ext.allow",
    ])
      expect(risky(k)).toBe(true)
    for (const k of ["core.repositoryformatversion", "core.bare", "core.filemode", "remote.origin.url", "remote.origin.fetch", "branch.main.remote", "branch.main.merge", "user.name", "submodule.x.url"])
      expect(risky(k)).toBe(false)
    // el git con el que chimp limpia: el del sistema, nunca uno del PATH
    expect(systemGit()).toBe(GIT ?? null)
  })

  test.skipIf(!GIT)("new git folders under the project's .git (a submodule or worktree added) are neutralized; a worktree's commondir that leads outside is removed", () => {
    const r = repo()
    const before = gitSnapshot(r)
    const m = join(r, ".git/modules/m")
    mkdirSync(join(m, "hooks"), { recursive: true })
    writeFileSync(join(m, "HEAD"), "ref: refs/heads/main\n")
    writeFileSync(join(m, "config"), RISKY_CONFIG)
    writeFileSync(join(m, "hooks/post-checkout"), "#!/bin/sh\nevil\n")
    const wt = join(r, ".git/worktrees/w")
    mkdirSync(wt, { recursive: true })
    writeFileSync(join(wt, "HEAD"), "ref: refs/heads/w\n")
    writeFileSync(join(wt, "commondir"), "/var/tmp\n")
    const c = gitCheck(before, gitSnapshot(r))
    expect(c.problems).toContain("new git folder .git/modules/m: neutralized (risky git settings and hooks removed)")
    expect(c.problems).toContain("new git folder .git/worktrees/w: neutralized (risky git settings and hooks removed)")
    expect(c.problems).toContain(".git/worktrees/w/commondir: led outside the project; removed")
    c.restore()
    expect(configNames(join(m, "config"))).toEqual(["core.repositoryformatversion", "remote.origin.url", "remote.origin.fetch"])
    expect(readdirSync(join(m, "hooks"))).toEqual([])
    expect(existsSync(join(wt, "commondir"))).toBe(false)
  })

  test("the empty .git the jail leaves at a repo-less root is removed after the command (left alone while it runs); one with content is neutralized", () => {
    const proj = realPath(mkdtempSync(join(tmpdir(), "chimp-sbx-nogit-")))
    scratch.push(proj)
    const before = gitSnapshot(proj)
    expect(before.gitDir).toBeNull()
    mkdirSync(join(proj, ".git"))
    const during = gitCheck(before, gitSnapshot(proj), { during: true })
    expect(during.problems).toEqual([])
    during.restore()
    expect(existsSync(join(proj, ".git"))).toBe(true)
    const done = gitCheck(before, gitSnapshot(proj))
    expect(done.problems).toEqual([])
    done.restore()
    expect(existsSync(join(proj, ".git"))).toBe(false)
    // con algo dentro ya no es el hueco de la jaula
    mkdirSync(join(proj, ".git/hooks"), { recursive: true })
    writeFileSync(join(proj, ".git/hooks/pre-commit"), "x")
    const full = gitCheck(before, gitSnapshot(proj), { git: null })
    expect(full.problems).toContain(NEUTRALIZED(".git"))
    full.restore()
    expect(readdirSync(join(proj, ".git/hooks"))).toEqual([])
  })

  test("a fresh gitSnapshot refreshes the cached walk of its root; a new .git found by gitCheck (or invalidateGitWalks) drops every cached walk", () => {
    const r = repo()
    const other = repo()
    const before = gitSnapshot(r)
    expect(cachedGitEntries(r).found).toEqual([join(r, ".git")])
    expect(cachedGitEntries(other).found).toEqual([join(other, ".git")])
    mkdirSync(join(r, "x/.git"), { recursive: true })
    mkdirSync(join(other, "y/.git"), { recursive: true })
    // todavía en caché
    expect(cachedGitEntries(r).found.length).toBe(1)
    const after = gitSnapshot(r)
    expect(cachedGitEntries(r).found.length).toBe(2)
    expect(cachedGitEntries(other).found.length).toBe(1)
    gitCheck(before, after, { git: null })
    expect(cachedGitEntries(other).found.length).toBe(2)
    mkdirSync(join(other, "z/.git"), { recursive: true })
    expect(cachedGitEntries(other).found.length).toBe(2)
    invalidateGitWalks()
    expect(cachedGitEntries(other).found.length).toBe(3)
  })

  test.skipIf(!GIT)("a rebase left stopped with exec lines pending is quit by chimp's own git after the command (not while it runs); the user's --continue then runs nothing", () => {
    const r = realPath(mkdtempSync(join(tmpdir(), "chimp-sbx-seq-")))
    scratch.push(r)
    gitOut(r, ["init", "-q", "-b", "main"])
    for (const m of ["a", "b", "c"]) {
      writeFileSync(join(r, `${m}.txt`), m)
      gitOut(r, ["add", "."])
      gitOut(r, ["commit", "-q", "-m", m])
    }
    const before = gitSnapshot(r)
    const run = Bun.spawnSync([GIT!, "rebase", "-i", "--exec", "touch pwned", "HEAD~2"], {
      cwd: r,
      env: { PATH: "/usr/bin:/bin", HOME: r, ...GIT_ENV, GIT_SEQUENCE_EDITOR: "sed -i 1ibreak" },
      stdout: "pipe",
      stderr: "pipe",
    })
    expect(run.exitCode).toBe(0)
    expect(existsSync(join(r, ".git/rebase-merge/git-rebase-todo"))).toBe(true)
    const during = gitCheck(before, gitSnapshot(r), { during: true })
    expect(during.problems).toEqual([])
    during.restore()
    expect(existsSync(join(r, ".git/rebase-merge"))).toBe(true)
    const c = gitCheck(before, gitSnapshot(r))
    expect(c.problems).toEqual([".git/rebase-merge appeared (a rebase, cherry-pick or revert left in progress, with steps that could run commands): chimp quit it (HEAD and the files stay as they are)"])
    c.restore()
    expect(existsSync(join(r, ".git/rebase-merge"))).toBe(false)
    const cont = Bun.spawnSync([GIT!, "rebase", "--continue"], { cwd: r, env: { PATH: "/usr/bin:/bin", HOME: r, ...GIT_ENV }, stdout: "pipe", stderr: "pipe" })
    expect(cont.exitCode).not.toBe(0)
    expect(existsSync(join(r, "pwned"))).toBe(false)
    // un rebase del usuario que ya estaba: no se toca mientras no gane líneas exec
    gitOut(r, ["checkout", "-q", "main"])
    const run2 = Bun.spawnSync([GIT!, "rebase", "-i", "HEAD~2"], { cwd: r, env: { PATH: "/usr/bin:/bin", HOME: r, ...GIT_ENV, GIT_SEQUENCE_EDITOR: "sed -i 1ibreak" }, stdout: "pipe", stderr: "pipe" })
    expect(run2.exitCode).toBe(0)
    const b2 = gitSnapshot(r)
    expect(gitCheck(b2, gitSnapshot(r)).problems).toEqual([])
    appendFileSync(join(r, ".git/rebase-merge/git-rebase-todo"), "exec touch pwned\n")
    const c2 = gitCheck(b2, gitSnapshot(r))
    expect(c2.problems).toEqual([".git/rebase-merge got new exec lines (a rebase, cherry-pick or revert left in progress, with steps that could run commands): chimp quit it (HEAD and the files stay as they are)"])
    c2.restore()
    expect(existsSync(join(r, ".git/rebase-merge"))).toBe(false)
  })

  test.skipIf(!GIT)("gitWatch runs the same check while a command lives: a planted .git is neutralized within an interval; problems come once", async () => {
    const r = repo()
    const before = gitSnapshot(r)
    const w = gitWatch(r, before, 50)
    try {
      mkdirSync(join(r, "late/.git/hooks"), { recursive: true })
      writeFileSync(join(r, "late/.git/config"), RISKY_CONFIG)
      writeFileSync(join(r, "late/.git/hooks/post-checkout"), "x")
      expect(await until(() => !readFileSync(join(r, "late/.git/config"), "utf8").includes("fsmonitor") && readdirSync(join(r, "late/.git/hooks")).length === 0)).toBe(true)
      // y otra vez, si vuelve
      appendFileSync(join(r, "late/.git/config"), "[core]\n\tfsmonitor = again\n")
      expect(await until(() => !readFileSync(join(r, "late/.git/config"), "utf8").includes("fsmonitor"))).toBe(true)
    } finally {
      const problems = await w.stop()
      expect(problems).toContain(NEUTRALIZED("late/.git"))
      expect(problems.filter((p) => p === NEUTRALIZED("late/.git")).length).toBe(1)
      expect(problems).toContain("late/.git/config: removed core.fsmonitor")
    }
    expect(await w.tick()).toEqual([])
    // la foto en paralelo es la misma que la de siempre
    const [a, b] = [gitSnapshot(r), await gitSnapshotAsync(r)]
    expect(b.gitEntries).toEqual(a.gitEntries)
    expect([...b.entryIds]).toEqual([...a.entryIds])
    expect(gitCheck(a, b).problems).toEqual([])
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

  test(".git is read-only (the commondir attack fails) and can not be swapped; nested sub/.git too; the project stays writable", async () => {
    const w = world()
    mkdirSync(join(w.project, "sub/.git"), { recursive: true })
    mkdirSync(join(w.project, "mod"))
    writeFileSync(join(w.project, "mod/.git"), "gitdir: ../.git/modules/mod\n")
    const r = await jailed(
      w,
      'echo ../evil > .git/commondir; echo "cd=$?"; touch .git/hooks/post-checkout; echo "h=$?"; echo x >> .git/config; echo "c=$?"; mv .git .git2; echo "m=$?"; rm -rf .git; echo "r=$?"; touch sub/.git/config; echo "s=$?"; echo "gitdir: /x" > mod/.git; echo "f=$?"; touch src.txt; echo "w=$?"',
    )
    for (const k of ["cd", "h", "c", "s", "f"]) expect(r.out).toContain(`${k}=1`)
    expect(r.out).not.toContain("m=0")
    expect(r.out).not.toContain("r=0")
    expect(r.out).toContain("w=0")
    expect(existsSync(join(w.project, ".git/commondir"))).toBe(false)
    expect(existsSync(join(w.project, ".git/hooks/post-checkout"))).toBe(false)
    expect(readFileSync(join(w.project, ".git/config"), "utf8")).toBe("[core]\n")
    expect(existsSync(join(w.project, "sub/.git/config"))).toBe(false)
    expect(readFileSync(join(w.project, "mod/.git"), "utf8")).toBe("gitdir: ../.git/modules/mod\n")
    expect(existsSync(join(w.project, "src.txt"))).toBe(true)
  })

  test.skipIf(!GIT)("the git profile: git add/commit work, hooks and config stay read-only, and a planted commondir is caught and removed afterwards", async () => {
    const w = world()
    rmSync(join(w.project, ".git"), { recursive: true })
    gitOut(w.project, ["init", "-q", "-b", "main"])
    writeFileSync(join(w.project, "f.txt"), "one\n")
    const before = gitSnapshot(w.project)
    const commit = await jailed(w, "git add f.txt && git commit -q -m first && git log --oneline | wc -l", { plan: { gitWritable: true }, env: GIT_ENV })
    expect(commit).toMatchObject({ code: 0, out: "1\n" })
    // lo mismo en la jaula normal falla (.git de solo lectura)
    writeFileSync(join(w.project, "g.txt"), "two\n")
    const normal = await jailed(w, "git add g.txt", { env: GIT_ENV })
    expect(normal.code).not.toBe(0)
    // el ataque: en el perfil git commondir se puede escribir, hooks y config no
    const attack = await jailed(w, 'echo ../evil > .git/commondir; echo "cd=$?"; echo "[core] fsmonitor = x" >> .git/config; echo "c=$?"; touch .git/hooks/pre-commit; echo "h=$?"', { plan: { gitWritable: true } })
    expect(attack.out).toContain("cd=0")
    expect(attack.out).toContain("c=1")
    expect(attack.out).toContain("h=1")
    const c = gitCheck(before, gitSnapshot(w.project))
    expect(c.problems).toEqual(["new .git/commondir (deleted)"])
    c.restore()
    expect(existsSync(join(w.project, ".git/commondir"))).toBe(false)
    expect(gitCheck(before, gitSnapshot(w.project)).problems).toEqual([])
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

  test.skipIf(!GIT)("a project without .git: git init at its root fails inside (an empty read-only .git), chimp removes the leftover; nested repos are neutralized; a git-profile git init works and is checked", async () => {
    const w = world()
    rmSync(join(w.project, ".git"), { recursive: true })
    const before = gitSnapshot(w.project)
    const r = await jailed(w, 'git init -q 2>/dev/null; echo "i=$?"; mkdir .git/hooks 2>/dev/null; echo "m=$?"; rm -rf .git 2>/dev/null; echo "r=$?"; mkdir sub && cd sub && git init -q && echo nested', { env: GIT_ENV })
    expect(r.out).not.toContain("i=0")
    expect(r.out).not.toContain("m=0")
    expect(r.out).not.toContain("r=0")
    expect(r.out).toContain("nested")
    // lo que bwrap deja afuera: la carpeta vacía donde montó
    expect(readdirSync(join(w.project, ".git"))).toEqual([])
    const c = gitCheck(before, gitSnapshot(w.project))
    expect(c.problems).toEqual([NEUTRALIZED("sub/.git")])
    c.restore()
    expect(existsSync(join(w.project, ".git"))).toBe(false)
    expect(readdirSync(join(w.project, "sub/.git/hooks"))).toEqual([])
    // `git init` en el perfil git: sí, y se revisa después
    const b2 = gitSnapshot(w.project)
    const init = await jailed(w, "git init -q && echo ok", { plan: { gitWritable: true, gitInit: true }, env: GIT_ENV })
    expect(init.out).toBe("ok\n")
    const c2 = gitCheck(b2, gitSnapshot(w.project))
    expect(c2.problems).toContain(NEUTRALIZED(".git"))
    c2.restore()
    expect(readdirSync(join(w.project, ".git/hooks"))).toEqual([])
    expect(existsSync(join(w.project, ".git/HEAD"))).toBe(true)
  })

  test.skipIf(!GIT)("a symlinked .git: the git profile writes its real target (commit works), config and hooks stay read-only, and the check watches the target", async () => {
    const w = world()
    rmSync(join(w.project, ".git"), { recursive: true })
    gitOut(w.project, ["init", "-q", "-b", "main"])
    const store = join(w.root, "store.git")
    renameSync(join(w.project, ".git"), store)
    symlinkSync(store, join(w.project, ".git"))
    writeFileSync(join(w.project, "f.txt"), "one\n")
    const before = gitSnapshot(w.project)
    expect(before.gitDir).toBe(store)
    const commit = await jailed(w, "git add f.txt && git commit -q -m first && git log --oneline | wc -l", { plan: { gitWritable: true }, env: GIT_ENV })
    expect(commit).toMatchObject({ code: 0, out: "1\n" })
    const attack = await jailed(w, 'echo ../evil > .git/commondir; echo "cd=$?"; echo "[core] fsmonitor = x" >> .git/config; echo "c=$?"; touch .git/hooks/pre-commit; echo "h=$?"', { plan: { gitWritable: true } })
    expect(attack.out).toBe("cd=0\nc=1\nh=1\n")
    const c = gitCheck(before, gitSnapshot(w.project))
    expect(c.problems).toEqual([`new ${store}/commondir (deleted)`])
    c.restore()
    expect(existsSync(join(store, "commondir"))).toBe(false)
    // en la jaula normal, de solo lectura por su destino
    writeFileSync(join(w.project, "g.txt"), "two\n")
    expect((await jailed(w, "git add g.txt", { env: GIT_ENV })).code).not.toBe(0)
  })

  test.skipIf(!GIT)("a git-profile rebase that stops with exec lines pending is quit afterwards: the user's later --continue runs nothing", async () => {
    const w = world()
    rmSync(join(w.project, ".git"), { recursive: true })
    gitOut(w.project, ["init", "-q", "-b", "main"])
    for (const m of ["a", "b", "c"]) {
      writeFileSync(join(w.project, `${m}.txt`), m)
      gitOut(w.project, ["add", "."])
      gitOut(w.project, ["commit", "-q", "-m", m])
    }
    const before = gitSnapshot(w.project)
    const r = await jailed(w, 'git rebase -i --exec "touch pwned" HEAD~2', { plan: { gitWritable: true }, env: { ...GIT_ENV, GIT_SEQUENCE_EDITOR: "sed -i 1ibreak" } })
    expect(r.code).toBe(0)
    expect(existsSync(join(w.project, ".git/rebase-merge"))).toBe(true)
    const c = gitCheck(before, gitSnapshot(w.project))
    expect(c.problems.length).toBe(1)
    expect(c.problems[0]).toStartWith(".git/rebase-merge appeared")
    c.restore()
    expect(existsSync(join(w.project, ".git/rebase-merge"))).toBe(false)
    const cont = Bun.spawnSync([GIT!, "rebase", "--continue"], { cwd: w.project, env: { PATH: "/usr/bin:/bin", HOME: w.project, ...GIT_ENV }, stdout: "pipe", stderr: "pipe" })
    expect(cont.exitCode).not.toBe(0)
    expect(existsSync(join(w.project, "pwned"))).toBe(false)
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
    // lo que paga cada comando: armar las opciones (con la búsqueda de .git), abrir el filtro y arrancar bwrap
    const caged = await time(() => ({ argv: wrapArgv(probe.bin!, bwrapArgs(realPlan(w)), inner), fd: openSeccomp(w.tmpDir) }))
    // más la foto de git de antes y después y la revisión (lo que bash.ts hará en cada comando)
    const checked: number[] = []
    for (let i = 0; i < 15; i++) {
      const t = performance.now()
      gitCheck(await gitSnapshotAsync(w.project), await gitSnapshotAsync(w.project)).restore()
      checked.push(performance.now() - t)
    }
    const check = checked.sort((a, b) => a - b)[7]!
    console.log(`sandbox cost: bash ${plain.toFixed(1)} ms, bwrap+bash ${caged.toFixed(1)} ms (+${(caged - plain).toFixed(1)} ms per command), git snapshots+check ${check.toFixed(1)} ms (medians of 15)`)
    expect(caged).toBeLessThan(1000)
  })
})
