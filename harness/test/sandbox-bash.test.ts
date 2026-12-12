// La jaula conectada a bash (SP8 tarea 2): la configuración `sandbox`, el arranque (BashJail: auto/on/off), launch() con y
// sin jaula, `sandbox: false` (la pregunta fija de la política; bypass la contesta y lo marca), la red de seguridad de git
// después de cada comando (avisos y el hook Notification con kind "git"), la línea de ayuda, la marca de la tarjeta,
// /permissions y --doctor. Las pruebas de integración usan bwrap de verdad (se saltan si no sirve) con un HOME falso en
// /var/tmp; nunca tocan las llaves ni la configuración del usuario.
import { afterAll, afterEach, describe, expect, test } from "bun:test"
import { closeSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import type { AgentEvent, PermissionRequest } from "../src/agent/events"
import { Notifier } from "../src/app/notify"
import { defaultConfig, loadConfig } from "../src/config"
import { ToolRunner } from "../src/core/tool-runner"
import { FormatGuard } from "../src/hooks/format-on-edit"
import { specsFrom, type HookSpec } from "../src/hooks/runner"
import { runSandboxed, VerifyGuard } from "../src/hooks/verify"
import { OUTSIDE_SANDBOX_NOTE, PermissionPolicy } from "../src/permissions"
import { credentialEnvName, jailCacheDir, probeBwrap, SANDBOX_HINT, sandboxEmptyFile, sandboxEnv, sandboxEnvDenied, sandboxSeccompFile, type SandboxSettings } from "../src/sandbox/bwrap"
import { GIT_KEY_SHOWN_MAX, GIT_NOTIFY_KIND, RepoRegistry, shownGitKey, systemGit } from "../src/sandbox/git"
import { BashJail, brokenJailError, cleanStaleJailDirs, noJailNotice, sandboxDoctorLine, type JailOptions } from "../src/sandbox/runtime"
import { launch } from "../src/tools/bash"
import { JOB_TOOLS } from "../src/tools/job-tools"
import { JobManager } from "../src/tools/jobs"
import { ALL_TOOLS, ToolRegistry } from "../src/tools/registry"
import type { JailInfo, ToolContext } from "../src/tools/types"
import { choicesFor } from "../src/ui/components/PermissionDialog"
import { sandboxTag } from "../src/ui/components/ToolCard"
import { initialState, reduce } from "../src/ui/state"
import { reply } from "./agent-helpers"
import { tempDir } from "./helpers"
import { startUi } from "./ui-helpers"

const reg = new ToolRegistry([...ALL_TOOLS, ...JOB_TOOLS])
const T = (n: string) => reg.get(n)!
const AUTO: SandboxSettings = { mode: "auto", network: true, writable: [], hidden: [] }
const UID = process.getuid?.() ?? 0
const GIT = systemGit()
const PY = ["/usr/bin/python3", "/bin/python3"].find((p) => existsSync(p))

const jails: BashJail[] = []
const managers: JobManager[] = []
const scratch: string[] = []
afterEach(() => {
  for (const m of managers.splice(0)) m.dispose()
})
afterAll(() => {
  for (const j of jails.splice(0)) j.dispose()
  for (const d of scratch.splice(0)) rmSync(d, { recursive: true, force: true })
})

function ctxFor(cwd: string, o: Partial<ToolContext> = {}): ToolContext {
  return { cwd, signal: new AbortController().signal, maxOutputChars: 20000, bashTimeoutMs: 120000, ...o }
}

/** Una jaula con probes inyectadas (o las de verdad) y sus avisos. */
function jailWith(o: Partial<JailOptions> & { project: string; home: string }) {
  const notices: [string, string][] = []
  const notified: string[] = []
  const j = new BashJail({
    settings: AUTO,
    cwd: o.project,
    env: {},
    uid: UID,
    tmpBase: tempDir("chimp-sbx-base-"),
    configDir: join(o.home, ".config", "chimp"),
    notice: (level, text) => notices.push([level, text]),
    notify: (t) => notified.push(t),
    ...o,
  })
  jails.push(j)
  return { j, notices, notified }
}

const noBwrap = () => ({ ok: false, bin: null, why: "bubblewrap is not installed (sudo apt install bubblewrap)" })

describe("config: the sandbox section (user config only)", () => {
  const load = (o: unknown) => {
    const dir = tempDir()
    const p = join(dir, "config.json")
    writeFileSync(p, JSON.stringify(o))
    return loadConfig(p, { HOME: dir })
  }
  test("defaults, partial merge and validation (paths absolute or ~/)", () => {
    expect(defaultConfig({ HOME: "/h" }).sandbox).toEqual(AUTO)
    expect(load({ sandbox: { mode: "on", network: false } }).sandbox).toEqual({ mode: "on", network: false, writable: [], hidden: [] })
    expect(load({ sandbox: { writable: ["~/data", "/srv/x"], hidden: ["~/.env.d"] } }).sandbox).toMatchObject({ writable: ["~/data", "/srv/x"], hidden: ["~/.env.d"] })
    expect(() => load({ sandbox: { mode: "yes" } })).toThrow('"sandbox.mode" must be one of auto, on, off')
    expect(() => load({ sandbox: { writable: ["data"] } })).toThrow('"sandbox.writable[0]" must be an absolute path or one that starts with ~/')
    expect(() => load({ sandbox: { hidden: ["~x"] } })).toThrow("sandbox.hidden[0]")
    expect(() => load({ sandbox: { network: "on" } })).toThrow("sandbox.network")
    expect(() => load({ sandbox: { x: 1 } })).toThrow('unknown key "sandbox.x"')
  })
})

describe("launch(): the argv of a command with and without the jail", () => {
  test("without a jail it is setsid bash -c as before (the environment untouched); with one, prepareSandbox runs first, bwrap goes between setsid and bash, the environment loses outside sockets and gains the jail's caches and the filter fd is open", () => {
    const project = realpathSync(tempDir())
    const other = realpathSync(tempDir())
    const home = realpathSync(tempDir())
    const tmpBase = realpathSync(tempDir("chimp-sbx-base-"))
    const info: JailInfo = {
      bin: "/usr/bin/bwrap",
      project,
      home,
      settings: AUTO,
      tmpDir: join(tmpBase, "chimp-sbx-unit"),
      configDir: join(home, ".config", "chimp"),
      runtimeDir: "/run/user/0",
      cacheHome: join(home, ".cache"),
      uid: UID,
      readonly: [],
    }
    const saved = { WSL_INTEROP: process.env.WSL_INTEROP, DBUS_SESSION_BUS_ADDRESS: process.env.DBUS_SESSION_BUS_ADDRESS, VSCODE_IPC_HOOK_CLI: process.env.VSCODE_IPC_HOOK_CLI }
    process.env.WSL_INTEROP = "/run/WSL/1_interop"
    process.env.DBUS_SESSION_BUS_ADDRESS = "unix:path=/run/user/0/bus"
    process.env.VSCODE_IPC_HOOK_CLI = "/tmp/vscode-ipc.sock"
    try {
      const plain = launch("echo hi", ctxFor(project), undefined, project)
      expect(plain.argv.slice(1)).toEqual([plain.argv[1]!, "-c", "--", "echo hi"])
      expect(plain.argv[0]).toMatch(/\/setsid$/)
      expect(plain.argv[1]).toMatch(/\/bash$/)
      expect(plain.fd).toBeUndefined()
      expect(plain.env.WSL_INTEROP).toBe("/run/WSL/1_interop")
      expect(plain.env.npm_config_cache).toBeUndefined()

      const l = launch("echo hi", ctxFor(project), undefined, other, info)
      try {
        // prepareSandbox: la carpeta /tmp de la sesión, el archivo vacío, el filtro y la caché de la jaula
        expect(existsSync(info.tmpDir) && existsSync(sandboxEmptyFile(info.tmpDir)) && existsSync(sandboxSeccompFile(info.tmpDir))).toBe(true)
        const cache = jailCacheDir(info.cacheHome, project)
        expect(existsSync(cache)).toBe(true)
        expect(l.argv[0]).toBe(plain.argv[0]!)
        expect(l.argv[1]).toBe("/usr/bin/bwrap")
        expect(l.argv.slice(-5)).toEqual(["--", plain.argv[1]!, "-c", "--", "echo hi"])
        // el cwd de la herramienta solo es --chdir; lo escribible es la carpeta de la sesión
        const a = l.argv.join("\n")
        expect(a).toContain(`--chdir\n${other}`)
        expect(a).toContain(`--bind\n${project}\n${project}`)
        expect(a).not.toContain(`--bind\n${other}\n`)
        expect(a).toContain("--seccomp\n3")
        expect(l.writable).toContain(project)
        expect(l.writable).not.toContain(other)
        for (const k of ["WSL_INTEROP", "DBUS_SESSION_BUS_ADDRESS", "VSCODE_IPC_HOOK_CLI"]) expect(l.env[k]).toBeUndefined()
        expect(l.env.npm_config_cache).toBe(join(cache, "npm"))
        expect(l.env.XDG_CACHE_HOME).toBe(join(cache, "xdg"))
        expect(l.env.TMPDIR).toBe("/tmp")
        expect(typeof l.fd).toBe("number")
      } finally {
        if (l.fd !== undefined) closeSync(l.fd)
      }
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k]
        else process.env[k] = v
      }
    }
  })
})

describe("BashJail: the mode at start", () => {
  test('"on" without bwrap: one error notice and every bash call fails with the reason; sandbox: false still runs (outside)', async () => {
    const project = realpathSync(tempDir())
    const { j, notices } = jailWith({ project, home: tempDir(), settings: { ...AUTO, mode: "on" }, probe: noBwrap })
    expect(j.start()).toEqual({ kind: "broken", why: noBwrap().why })
    expect(j.start().kind).toBe("broken")
    expect(notices).toEqual([["error", brokenJailError(noBwrap().why)]])
    const r = await reg.run("bash", { command: "echo hi > a.txt" }, ctxFor(project, { sandbox: j }))
    expect(r.ok).toBe(false)
    expect(r.output).toContain('sandbox.mode "on"')
    expect(r.output).toContain("bubblewrap is not installed")
    expect(existsSync(join(project, "a.txt"))).toBe(false)
    const out = await reg.run("bash", { command: "echo hi", sandbox: false }, ctxFor(project, { sandbox: j }))
    expect(out).toMatchObject({ ok: true, output: "hi", sandbox: "outside" })
    expect(j.describe()).toContain("required")
    expect(sandboxDoctorLine(j.status(), { ...AUTO, mode: "on" })).toContain("NOT WORKING")
  })

  test('"auto" without bwrap: one warn notice with the install hint, and bash runs as before (no mark)', async () => {
    const project = realpathSync(tempDir())
    const { j, notices } = jailWith({ project, home: tempDir(), probe: noBwrap })
    expect(j.start()).toEqual({ kind: "off", why: noBwrap().why })
    j.start()
    expect(notices).toEqual([["warn", noJailNotice(noBwrap().why)]])
    expect(notices[0]![1]).toBe("bash runs without a sandbox: bubblewrap is not installed (sudo apt install bubblewrap); install bubblewrap: sudo apt install bubblewrap")
    const r = await reg.run("bash", { command: "echo hi > a.txt && cat a.txt" }, ctxFor(project, { sandbox: j }))
    expect(r).toEqual({ ok: true, output: "hi" })
    expect(sandboxDoctorLine(j.status(), AUTO)).toBe(`  sandbox   not available · auto: ${noBwrap().why} (bash runs without it)`)
  })

  test('"off" never probes; a full probe that fails is like no bwrap (and leaves no session folder)', () => {
    const project = realpathSync(tempDir())
    const off = jailWith({ project, home: tempDir(), settings: { ...AUTO, mode: "off" }, probe: () => { throw new Error("probed") } })
    expect(off.j.start()).toEqual({ kind: "off", why: null })
    expect(off.notices).toEqual([])
    expect(off.j.describe()).toBe('sandbox: off (sandbox.mode "off" in config.json)')
    expect(sandboxDoctorLine(off.j.status(), { ...AUTO, mode: "off" })).toBe("  sandbox   off (sandbox.mode)")
    const bad = jailWith({
      project,
      home: realpathSync(tempDir()),
      settings: { ...AUTO, mode: "on" },
      probe: () => ({ ok: true, bin: "/usr/bin/bwrap" }),
      probePlan: (_p, bin) => ({ ok: false, bin, why: "the sandbox does not start with these folders: bwrap: Can't mount tmpfs" }),
    })
    expect(bad.j.start()).toMatchObject({ kind: "broken", why: expect.stringContaining("Can't mount tmpfs") })
    expect(existsSync(bad.j.sessionTmp)).toBe(false)
  })

  test("jailed (fake probes): the doctor line, /permissions text and the seeded registry; dispose removes the session folder", async () => {
    const project = realpathSync(tempDir())
    const { j } = jailWith({ project, home: realpathSync(tempDir()), probe: () => ({ ok: true, bin: "/usr/bin/bwrap" }), probePlan: (_p, bin) => ({ ok: true, bin }), version: () => "bubblewrap 0.9.0" })
    expect(j.start()).toEqual({ kind: "jailed", version: "bubblewrap 0.9.0" })
    expect(sandboxDoctorLine(j.status(), AUTO)).toBe("  sandbox   bubblewrap 0.9.0 · auto · network on")
    expect(sandboxDoctorLine(j.status(), { ...AUTO, network: false })).toBe("  sandbox   bubblewrap 0.9.0 · auto · network off")
    expect(j.describe()).toStartWith("sandbox: active (bubblewrap 0.9.0 · auto · network on)")
    await j.ready()
    expect(existsSync(j.sessionTmp)).toBe(true)
    j.dispose()
    expect(existsSync(j.sessionTmp)).toBe(false)
    expect(existsSync(sandboxEmptyFile(j.sessionTmp))).toBe(false)
  })
})

describe("credentials and leftovers", () => {
  test("credential env vars never reach a jailed command; common ones (PATH, HOME, LANG, TERM…) do", () => {
    for (const n of ["GH_TOKEN", "GITHUB_TOKEN", "GITLAB_TOKEN", "NPM_TOKEN", "NODE_AUTH_TOKEN", "HF_TOKEN", "AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN", "AZURE_CLIENT_SECRET", "SSH_PRIVATE_KEY", "DEPLOY_PRIVATE_KEY", "DB_PASS", "FTP_PASSWD", "GITHUB_PAT", "SLACK_WEBHOOK_URL", "DOCKER_AUTH_CONFIG", "AZURE_TENANT_ID", "GOOGLE_APPLICATION_CREDENTIALS", "STRIPE_SECRET", "DJANGO_SECRET_KEY", "CLIENT_SECRET_VALUE", "DB_PASSWORD", "OPENAI_API_KEY", "MAPS_APIKEY", "MINIO_ACCESS_KEY", "R2_ACCESS_KEY_ID", "DATABASE_URL", "SENTRY_DSN", "PGPASSWORD", "npm_config__authToken", "gh_token"])
      expect([n, credentialEnvName(n), sandboxEnvDenied(n)]).toEqual([n, true, true])
    for (const n of ["PATH", "HOME", "USER", "LOGNAME", "SHELL", "LANG", "LC_ALL", "TERM", "COLORTERM", "TZ", "TMPDIR", "EDITOR", "PAGER", "NO_COLOR", "GIT_PAGER", "NODE_ENV", "CI", "GOPATH", "CARGO_HOME", "RUSTUP_HOME", "JAVA_HOME", "VIRTUAL_ENV", "AWS_REGION", "AWS_DEFAULT_REGION", "AWS_ENDPOINT_URL", "AWS_ENDPOINT_URL_S3", "AWS_CA_BUNDLE", "AWS_PROFILE", "AWS_CONFIG_FILE", "AZURE_CONFIG_DIR", "PASSWORD_STORE_DIR", "SSH_TTY", "TOKENIZERS_PARALLELISM", "KEYMAP", "PASSWORD_STORE_DIR_X", "XDG_SESSION_TYPE"])
      expect([n, credentialEnvName(n)]).toEqual([n, false])
    expect(sandboxEnv({ PATH: "/usr/bin", GH_TOKEN: "t", AWS_REGION: "x", AWS_SECRET_ACCESS_KEY: "s" })).toEqual({ PATH: "/usr/bin", AWS_REGION: "x" })
    // por valor: una URL con contraseña se quita sea cual sea el nombre; sin contraseña pasa
    const withPw = { REDIS_URL: "redis://:hunter2@h:6379/0", MONGODB_URI: "mongodb+srv://u:pw@c.example/db", POSTGRES_URL: "postgres://u:pw@h/db", AMQP_URL: "amqps://u:pw@h", AWS_ENDPOINT_URL: "https://u:pw@minio.local" }
    const noPw = { REDIS_HOST_URL: "redis://h:6379", HOMEPAGE: "https://example.com/a:b@c", AWS_ENDPOINT_URL_S3: "https://s3.local" }
    expect(sandboxEnv({ ...withPw, ...noPw, PATH: "/usr/bin" })).toEqual({ ...noPw, PATH: "/usr/bin" })
    for (const k of Object.keys(withPw)) expect(sandboxEnvDenied(k, withPw[k as keyof typeof withPw])).toBe(true)
    // el chequeo del valor es lineal: un valor enorme no cuelga el arranque (antes ~15 s con 128 KB)
    for (const big of ["a".repeat(128 * 1024), "a://".repeat(32 * 1024), "a:".repeat(64 * 1024) + "://"]) {
      const t0 = performance.now()
      sandboxEnvDenied("BIG", big)
      expect(performance.now() - t0).toBeLessThan(50)
    }
    // la URL al inicio de un valor largo sí se ve
    expect(sandboxEnvDenied("X", "redis://u:pw@h/" + "a".repeat(20000))).toBe(true)
    // llaves privadas: el nombre pelón y las variantes con sufijo
    for (const n of ["PRIVATE_KEY", "TLS_PRIVATE_KEY_PEM", "SIGNING_PRIVATE_KEY_BASE64", "private_key"])
      expect([n, credentialEnvName(n)]).toEqual([n, true])
    for (const n of ["PRIVATE_KEYBOARD", "MY_PRIVATE_KEY_FILE_PATH", "PUBLIC_KEY"])
      expect([n, credentialEnvName(n)]).toEqual([n, false])
    // launch(): el entorno de un comando en la jaula sin ellas; sin jaula, como siempre
    const project = realpathSync(tempDir())
    const home = realpathSync(tempDir())
    const tmpBase = realpathSync(tempDir("chimp-sbx-base-"))
    const info: JailInfo = { bin: "/usr/bin/bwrap", project, home, settings: AUTO, tmpDir: join(tmpBase, "chimp-sbx-cred"), configDir: join(home, ".config", "chimp"), runtimeDir: "/run/user/0", cacheHome: join(home, ".cache"), uid: UID, readonly: [] }
    const names = ["GITLAB_TOKEN", "AWS_SECRET_ACCESS_KEY", "AWS_REGION", "DATABASE_URL", "LANG"]
    const saved = Object.fromEntries(names.map((k) => [k, process.env[k]]))
    for (const k of names) process.env[k] = `fake-${k.toLowerCase()}`
    try {
      const l = launch("echo hi", ctxFor(project), undefined, project, info)
      if (l.fd !== undefined) closeSync(l.fd)
      for (const k of ["GITLAB_TOKEN", "AWS_SECRET_ACCESS_KEY", "DATABASE_URL"]) expect(l.env[k]).toBeUndefined()
      expect(l.env.AWS_REGION).toBe("fake-aws_region")
      expect(l.env.LANG).toBe("fake-lang")
      expect(l.env.PATH).toBe(process.env.PATH!)
      expect(launch("echo hi", ctxFor(project), undefined, project).env.GITLAB_TOKEN).toBe("fake-gitlab_token")
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k]
        else process.env[k] = v
      }
    }
  })

  test.skipIf(!existsSync("/proc/self"))("at start, leftover session folders of dead chimps (and their .empty/.seccomp) are removed, never following links; live ones and others' stay", () => {
    const base = realpathSync(tempDir("chimp-sbx-stale-"))
    const outside = realpathSync(tempDir())
    writeFileSync(join(outside, "keep.txt"), "keep")
    const dead = join(base, "chimp-sbx-999999999-0a1b2c")
    mkdirSync(join(dead, "sub"), { recursive: true })
    writeFileSync(join(dead, "sub", "f"), "x")
    symlinkSync(outside, join(dead, "link"))
    writeFileSync(`${dead}.empty`, "")
    writeFileSync(`${dead}.seccomp`, "x")
    // un enlace con el nombre de una sesión muerta: se deja (y su destino también)
    const linked = join(base, "chimp-sbx-999999998-0a1b2c")
    symlinkSync(outside, linked)
    // vivas: la de este proceso y la de un pid que existe (1)
    const mine = join(base, `chimp-sbx-${process.pid}-0a1b2c`)
    const live = join(base, "chimp-sbx-1-0a1b2c")
    const other = join(base, "chimp-sbx-other")
    for (const d of [mine, live, other]) mkdirSync(d)
    const { j } = jailWith({ project: realpathSync(tempDir()), home: tempDir(), tmpBase: base, probe: noBwrap })
    j.start()
    expect(existsSync(dead) || existsSync(`${dead}.empty`) || existsSync(`${dead}.seccomp`)).toBe(false)
    expect(readFileSync(join(outside, "keep.txt"), "utf8")).toBe("keep")
    expect(lstatSync(linked).isSymbolicLink()).toBe(true)
    for (const d of [mine, live, other]) expect(existsSync(d)).toBe(true)
    // a mano: el pid "vivo" según quien pregunta, y nada que borrar la segunda vez
    expect(cleanStaleJailDirs(base, UID, { alive: () => true })).toEqual([])
    expect(cleanStaleJailDirs(base, UID + 1, { alive: () => false, self: -1 })).toEqual([])
  })
})

describe("sandbox: false is a sticky ask", () => {
  function proj(): string {
    const root = realpathSync(tempDir())
    writeFileSync(join(root, "README.md"), "hi\n")
    return root
  }
  test("with the jail configured it asks in ask/edits/auto, over allow rules, session rules and read-only commands; deny rules still deny", async () => {
    const dir = proj()
    const p = new PermissionPolicy({ allow: ["bash", "bash:echo"], deny: ["bash:rm"] }, dir, { protectedDirs: [join(dir, ".cfg")], sandboxed: () => true })
    p.remember("bash=echo hi")
    const out = (command: string) => ({ command, sandbox: false })
    expect(await p.decide(T("bash"), out("echo hi"))).toEqual({ kind: "ask", rule: "bash=echo hi", note: OUTSIDE_SANDBOX_NOTE, once: true })
    expect((await p.decide(T("bash"), { command: "echo hi" })).kind).toBe("allow")
    expect((await p.decide(T("bash"), out("ls"))).kind).toBe("ask")
    expect((await p.decide(T("bash"), out("rm x"))).kind).toBe("deny")
    for (const m of ["edits", "auto"] as const) {
      p.mode = m
      const d = await p.decide(T("bash"), out("npm test"))
      expect(d.kind).toBe("ask")
      // edits no cubre bash (la nota de siempre); auto sí, y dice que igual pregunta
      expect(d.kind === "ask" && d.note).toBe(m === "auto" ? `Still asks in auto mode: ${OUTSIDE_SANDBOX_NOTE}.` : OUTSIDE_SANDBOX_NOTE)
      expect(d.kind === "ask" && d.once).toBe(true)
    }
    expect(p.check(T("bash"), out("ls")).kind).toBe("ask")
    expect(p.describe().join("\n")).toContain("always asked: bash with sandbox: false")
  })

  test("without a jail the parameter changes nothing (as before)", async () => {
    const dir = proj()
    const p = new PermissionPolicy({ allow: [], deny: [] }, dir, { protectedDirs: [join(dir, ".cfg")] })
    expect((await p.decide(T("bash"), { command: "ls", sandbox: false })).kind).toBe("allow")
    expect(await p.decide(T("bash"), { command: "npm test", sandbox: false })).toEqual({ kind: "ask", rule: "bash:npm test" })
    expect(p.describe().join("\n")).not.toContain("sandbox: false")
  })

  test("the dialog of a sandbox: false ask offers only once/deny (\"always this session\" would never cover it); a session answer is not remembered", async () => {
    expect(choicesFor({ once: true }).map((c) => `[${c.key}] ${c.label("bash=git push")}`)).toEqual(["[y] Allow once", "[n] Deny (esc)"])
    expect(choicesFor({}).map((c) => c.key)).toEqual(["y", "a", "n"])
    const dir = proj()
    const { j } = jailWith({ project: dir, home: tempDir(), settings: { ...AUTO, mode: "on" }, probe: noBwrap })
    j.start()
    const config = defaultConfig({ HOME: dir })
    const asks: PermissionRequest[] = []
    let seq = 0
    const policy = new PermissionPolicy(config.permissions, dir, { protectedDirs: [join(dir, ".cfg")], sandboxed: () => true })
    const runner = new ToolRunner({
      cwd: dir,
      config,
      tools: reg,
      policy,
      ask: async (r) => {
        asks.push(r)
        return "session"
      },
      emit: () => {},
      safeEmit: () => {},
      id: (p) => `${p}${++seq}`,
      interrupted: false,
      signal: new AbortController().signal,
      maxOutputChars: () => 20000,
      sandbox: j,
    })
    const call = { ok: true as const, name: "bash", arguments: { command: "echo hi", sandbox: false }, raw: "" }
    const a = await runner.run([call])
    const b = await runner.run([call])
    expect([a[0]!.status, b[0]!.status]).toEqual(["ok", "ok"])
    expect(asks.length).toBe(2)
    expect(asks.every((r) => r.once === true)).toBe(true)
    expect(policy.sessionRules.size).toBe(0)
    // un bash normal no lleva la marca: el diálogo de siempre
    asks.length = 0
    const plain = new PermissionPolicy(config.permissions, dir, { protectedDirs: [join(dir, ".cfg")] })
    expect(await plain.decide(T("bash"), { command: "npm test" })).toEqual({ kind: "ask", rule: "bash:npm test" })
  })

  test("the rendered dialog of a sandbox: false call shows no [a] option", async () => {
    const dir = realpathSync(tempDir())
    writeFileSync(join(dir, "README.md"), "# demo\n")
    const u = await startUi({
      dir,
      sandbox: { home: realpathSync(tempDir()), env: {}, uid: UID, tmpBase: tempDir("chimp-sbx-base-"), configDir: join(dir, ".cfg"), probe: () => ({ ok: true, bin: "/usr/bin/bwrap" }), probePlan: (_p, bin) => ({ ok: true, bin }), version: () => "bubblewrap 0.9.0" },
      responses: [reply({ calls: [{ name: "bash", arguments: { command: "echo out", sandbox: false } }] }), reply({ text: "Done." })],
      height: 50,
    })
    try {
      await u.ready()
      await u.until((x) => x.includes("Ask chimp anything"), "input")
      await u.type("go")
      await u.key("return")
      const f = await u.until((x) => x.includes("[y] Allow once"), "dialog")
      expect(f).toContain("[n] Deny (esc)")
      expect(f).not.toContain("[a]")
      expect(f).not.toContain("Always allow")
      expect(u.store.getState().permission?.once).toBe(true)
    } finally {
      await u.close()
    }
  })

  test('mode "on" with a broken jail and bypass: a sandbox: false command that runs outside leaves the transcript line', async () => {
    const dir = proj()
    const { j, notices } = jailWith({ project: dir, home: tempDir(), settings: { ...AUTO, mode: "on" }, probe: noBwrap, bypass: () => true })
    expect(j.start().kind).toBe("broken")
    const out = await reg.run("bash", { command: "echo hi\nmore", sandbox: false }, ctxFor(dir, { sandbox: j }))
    expect(out).toMatchObject({ ok: true, sandbox: "outside" })
    expect(notices.at(-1)).toEqual(["warn", "ran outside the sandbox: echo hi"])
    // "off": nada
    const off = jailWith({ project: dir, home: tempDir(), settings: { ...AUTO, mode: "off" }, bypass: () => true })
    off.j.start()
    off.j.ranOutside("echo hi")
    expect(off.notices).toEqual([])
  })

  test("bypass answers it like everything else: the card says outside the sandbox and the transcript notes the command; the bypass notice and /permissions say the jail is active", async () => {
    const dir = realpathSync(tempDir())
    writeFileSync(join(dir, "README.md"), "# demo\n")
    const u = await startUi({
      dir,
      skipPermissions: true,
      sandbox: { home: realpathSync(tempDir()), env: {}, uid: UID, tmpBase: tempDir("chimp-sbx-base-"), configDir: join(dir, ".cfg"), probe: () => ({ ok: true, bin: "/usr/bin/bwrap" }), probePlan: (_p, bin) => ({ ok: true, bin }), version: () => "bubblewrap 0.9.0" },
      responses: [reply({ calls: [{ name: "bash", arguments: { command: "echo out > outside.txt\necho second line", sandbox: false } }] }), reply({ text: "Done." })],
      height: 50,
    })
    let dialogs = 0
    const off = u.store.subscribe(() => {
      if (u.store.getState().permission !== null) dialogs++
    })
    try {
      await u.ready()
      let f = await u.until((x) => x.includes("Ask chimp anything"), "input")
      expect(f).toContain("Bypass with the sandbox active")
      expect(JSON.stringify(u.store.getState().items)).toContain("Your own hooks (PostToolUse, Stop, Notification) run outside the sandbox: you wrote them.")
      await u.type("go")
      await u.key("return")
      f = await u.until((x) => x.includes("Done.") && x.includes("Ask chimp anything"), "answer")
      expect(dialogs).toBe(0)
      expect(readFileSync(join(dir, "outside.txt"), "utf8")).toBe("out\n")
      expect(f).toContain("ran outside the sandbox: echo out > outside.txt")
      expect(f).toContain("⚠ outside the sandbox")
      u.controller.submit("/permissions")
      f = await u.until((x) => x.includes("sandbox: active (bubblewrap 0.9.0 · auto · network on)"), "permissions")
      expect(f).toContain("always asked: bash with sandbox: false")
      expect(u.controller.jail?.status().kind).toBe("jailed")
    } finally {
      off()
      await u.close()
    }
  })

  test("a project's .chimp/config.json can not turn the jail off: the user's mode is what counts", async () => {
    const dir = realpathSync(tempDir())
    mkdirSync(join(dir, ".chimp"))
    writeFileSync(join(dir, ".chimp", "config.json"), JSON.stringify({ sandbox: { mode: "off" } }))
    const u = await startUi({
      dir,
      config: { sandbox: { ...AUTO, mode: "on" } },
      sandbox: { home: realpathSync(tempDir()), env: {}, uid: UID, tmpBase: tempDir("chimp-sbx-base-"), configDir: join(dir, ".cfg"), probe: noBwrap },
      responses: [],
    })
    try {
      await u.ready()
      await u.until((x) => x.includes("the sandbox is required"), "on without bwrap")
      expect(u.controller.jail?.status().kind).toBe("broken")
    } finally {
      await u.close()
    }
  })
})

describe("the card and the git notices", () => {
  test("the tool-end mark reaches the card: a discreet ⛉ in the jail, a warning outside it, nothing without a jail", () => {
    let s = initialState({ cwd: "/p", model: "m", theme: "tokyo-night", think: true, expectedLoadMs: 0, now: 0 })
    s = reduce(s, { type: "tool-start", id: "t1", name: "bash", icon: "❯", summary: "ls", args: {} })
    s = reduce(s, { type: "tool-end", id: "t1", ok: true, denied: false, output: "x", durationMs: 1, sandbox: "jailed" })
    const it = s.items.find((x) => x.id === "t1")!
    expect(it.kind === "tool" && it.sandbox).toBe("jailed")
    expect(sandboxTag(it as never)).toEqual({ text: " ⛉", warn: false })
    expect(sandboxTag({ ...(it as object), sandbox: "outside" } as never)).toEqual({ text: " · ⚠ outside the sandbox", warn: true })
    expect(sandboxTag({ ...(it as object), sandbox: undefined } as never)).toBeNull()
  })

  test("key names that can carry secrets in their subsection are redacted; every name is capped", () => {
    expect(shownGitKey("url.https://user:TOKEN@host/.insteadof")).toBe("url.<…>.insteadof")
    expect(shownGitKey("credential.https://tok@h.example.helper")).toBe("credential.<…>.helper")
    expect(shownGitKey("includeif.gitdir:/home/u/secret/.path")).toBe("includeif.<…>.path")
    expect(shownGitKey("remote.origin.vcs")).toBe("remote.<…>.vcs")
    expect(shownGitKey("submodule.x.update")).toBe("submodule.<…>.update")
    expect(shownGitKey("credential.helper")).toBe("credential.helper")
    expect(shownGitKey("core.fsmonitor")).toBe("core.fsmonitor")
    expect(shownGitKey("filter.lfs.clean")).toBe("filter.lfs.clean")
    expect(shownGitKey("alias.a\nb")).toBe("alias.a?b")
    const long = shownGitKey(`alias.${"x".repeat(300)}`)
    expect(long.length).toBe(GIT_KEY_SHOWN_MAX)
    expect(long.endsWith("…")).toBe(true)
  })

  test.skipIf(!GIT)("a new repo with url/credential keys is reported without their subsections (no token in the notice)", async () => {
    const root = realpathSync(tempDir())
    const reg2 = new RepoRegistry()
    await reg2.seed(root, 2000)
    const g = join(root, "dep", ".git")
    mkdirSync(join(g, "hooks"), { recursive: true })
    writeFileSync(join(g, "HEAD"), "ref: refs/heads/main\n")
    writeFileSync(join(g, "config"), '[url "https://user:SECRET-TOKEN@host/"]\n\tinsteadOf = gh:\n[credential "https://tok-123@h.example"]\n\thelper = store\n')
    const r = await reg2.afterCommand(root, 2000)
    const text = r.notices.map((n) => n.text).join("\n")
    expect(text).toContain("credential.<…>.helper")
    expect(text).toContain("url.<…>.insteadof")
    expect(text).not.toContain("SECRET-TOKEN")
    expect(text).not.toContain("tok-123")
    expect(r.level).toBe("error")
  })

  test("afterCommand puts each notice in the transcript with its level and fires the Notification hook (kind git) only for warn/error", async () => {
    const project = realpathSync(tempDir())
    let next = { findings: [], capped: false, notices: [{ level: "info" as const, text: "new git repo x: nothing in it runs commands" }], level: "info" as const } as Awaited<ReturnType<RepoRegistry["afterCommand"]>>
    const fakeReg = { seed: async () => ({ repos: 0, capped: false }), afterCommand: async () => next, markCapped: () => {} } as unknown as RepoRegistry
    const { j, notices, notified } = jailWith({ project, home: realpathSync(tempDir()), probe: () => ({ ok: true, bin: "/usr/bin/bwrap" }), probePlan: (_p, bin) => ({ ok: true, bin }), registry: fakeReg })
    j.start()
    j.afterCommand(Date.now())
    await j.settle()
    expect(notices).toEqual([["info", "git safety net: new git repo x: nothing in it runs commands"]])
    expect(notified).toEqual([])
    // un aviso de los límites de la búsqueda (warn, sin hallazgo): a la transcripción, nunca al hook
    next = { findings: [], capped: true, notices: [{ level: "warn", text: "the search for git repos in . stopped early" }], level: "warn" }
    j.afterCommand(Date.now())
    await j.settle()
    expect(notices.at(-1)).toEqual(["warn", "git safety net: the search for git repos in . stopped early"])
    expect(notified).toEqual([])
    next = { findings: [], capped: true, notices: [{ level: "warn", text: "the search stopped early" }, { level: "error", text: "existing git repo . changed: settings that run commands: core.fsmonitor (new)", finding: true }], level: "error" }
    j.afterCommand(Date.now())
    await j.settle()
    expect(notices.at(-1)).toEqual(["error", "git safety net: existing git repo . changed: settings that run commands: core.fsmonitor (new)"])
    expect(notified).toEqual(["git safety net: existing git repo . changed: settings that run commands: core.fsmonitor (new)"])
    // la marca de un comando que corrió fuera, en bypass, deja su línea; fuera de bypass no (el usuario lo aprobó)
    j.ranOutside("git push\nmore")
    expect(notices.at(-1)![1]).not.toContain("ran outside")
  })

  test("a big tree over 4 commands: the capped search is said at most once and nothing goes to the Notification hook", async () => {
    const project = realpathSync(tempDir())
    for (let i = 0; i < 400; i++) mkdirSync(join(project, `d${i % 20}`, `e${i}`), { recursive: true })
    const { j, notices, notified } = jailWith({
      project,
      home: realpathSync(tempDir()),
      probe: () => ({ ok: true, bin: "/usr/bin/bwrap" }),
      probePlan: (_p, bin) => ({ ok: true, bin }),
      registry: new RepoRegistry({ maxDirs: 5 }),
    })
    j.start()
    await j.ready()
    for (let i = 0; i < 4; i++) {
      j.afterCommand(Date.now())
      await j.settle()
    }
    expect(notices.filter(([, t]) => t.includes("stopped early")).length).toBe(1)
    expect(notified).toEqual([])
  })

  test("the notifier's git alert runs the Notification hooks with kind git (a matcher can pick it)", async () => {
    const d = realpathSync(tempDir())
    const inputs: Record<string, unknown>[] = []
    const hooks: HookSpec[] = [...specsFrom([{ matcher: GIT_NOTIFY_KIND, hooks: [{ type: "command", command: "true" }] }], "config", "Notification"), ...specsFrom([{ matcher: "done", hooks: [{ type: "command", command: "true" }] }], "config", "Notification")]
    const writes: string[] = []
    const n = new Notifier({
      settings: () => ({ bell: true, desktop: false, minTurnSeconds: 20, onWaiting: true }),
      write: (s) => writes.push(s),
      title: "chimp · x",
      hooks: () => hooks,
      runHook: async (h, input) => {
        inputs.push({ ...input, hook: h.matcher })
        return { name: h.name, ok: true, ms: 1 }
      },
      input: (kind, message) => ({ kind, message, cwd: d }),
      notice: () => {},
    })
    n.git("git safety net: new git repo x: settings that run commands: core.fsmonitor")
    await Bun.sleep(10)
    expect(inputs).toEqual([{ kind: "git", message: "git safety net: new git repo x: settings that run commands: core.fsmonitor", cwd: d, hook: "git" }])
    expect(writes).toEqual(["\x07"])
  })
})

// --- con bwrap de verdad ---

const probe = probeBwrap()

/** Un HOME falso en /var/tmp con un proyecto (repositorio de git), una carpeta de fuera y una llave falsa. */
function world() {
  const root = mkdtempSync("/var/tmp/chimp-sbx-bash-")
  scratch.push(root)
  const home = join(root, "home")
  const project = join(home, "work", "proj")
  const other = join(root, "other")
  for (const d of [project, other, `${home}/.ssh`, `${home}/.config/chimp`, `${home}/.cache`]) mkdirSync(d, { recursive: true })
  writeFileSync(`${home}/.ssh/id_test`, "FAKE-KEY")
  writeFileSync(`${home}/.config/chimp/secrets.json`, '{"k":"FAKE-SECRET"}')
  return { root, home, project, other }
}

function realJail(w: ReturnType<typeof world>, s: Partial<SandboxSettings> = {}) {
  return jailWith({ project: w.project, home: w.home, settings: { ...AUTO, ...s }, tmpBase: w.root, configDir: `${w.home}/.config/chimp` })
}

function gitOut(cwd: string, args: string[]) {
  const r = Bun.spawnSync([GIT!, ...args], { cwd, env: { PATH: "/usr/bin:/bin", HOME: cwd, GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" }, stdout: "pipe", stderr: "pipe" })
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr.toString()}`)
}

/** Los pids de fuera de los procesos vivos cuya línea de comandos es exactamente `cmd`. */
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

async function until(f: () => boolean | Promise<boolean>, ms = 5000): Promise<boolean> {
  const end = Date.now() + ms
  while (Date.now() < end) {
    if (await f()) return true
    await Bun.sleep(50)
  }
  return f()
}

describe.skipIf(!probe.ok)("bash in the real jail", () => {
  test("a jailed command writes in the project, fails outside it with the hint, does not see the keys; sandbox: false writes outside", async () => {
    const w = world()
    const { j, notices } = realJail(w)
    expect(j.start().kind).toBe("jailed")
    expect(notices).toEqual([])
    const ctx = ctxFor(w.project, { sandbox: j })
    const r = await reg.run("bash", { command: `echo hi > a.txt && cat "${w.home}/.ssh/id_test" "${w.home}/.config/chimp/secrets.json"; touch "${w.other}/x"` }, ctx)
    expect(r.ok).toBe(false)
    expect(r.sandbox).toBe("jailed")
    expect(r.output).toContain("Read-only file system")
    expect(r.output).not.toContain("FAKE")
    expect(r.output.endsWith(SANDBOX_HINT)).toBe(true)
    expect(readFileSync(join(w.project, "a.txt"), "utf8")).toBe("hi\n")
    expect(existsSync(join(w.other, "x"))).toBe(false)
    // un comando que va bien no lleva la línea
    expect(await reg.run("bash", { command: "echo ok" }, ctx)).toEqual({ ok: true, output: "ok", sandbox: "jailed" })
    const out = await reg.run("bash", { command: `touch "${w.other}/y" && echo done`, sandbox: false }, ctx)
    expect(out).toEqual({ ok: true, output: "done", sandbox: "outside" })
    expect(existsSync(join(w.other, "y"))).toBe(true)
    await j.settle()
  })

  test("Esc stops a jailed command and nothing of it is left", async () => {
    const w = world()
    const { j } = realJail(w)
    j.start()
    const ac = new AbortController()
    const mark = `${Date.now() % 100000}.${process.pid % 1000}`
    const run = reg.run("bash", { command: `sleep 9${mark}` }, ctxFor(w.project, { sandbox: j, signal: ac.signal }))
    expect(await until(() => pidsWith(`sleep 9${mark}`).length === 1)).toBe(true)
    ac.abort()
    const r = await run
    expect(r.output).toContain("[interrupted by the user]")
    expect(await until(() => pidsWith(`sleep 9${mark}`).length === 0)).toBe(true)
  })

  test.skipIf(!PY)("a background job runs jailed: its port is detected, the server answers, job_output reads it and job_kill stops it; the git check runs when it ends", async () => {
    const w = world()
    const { j } = realJail(w)
    j.start()
    const jobs = new JobManager({ baseDir: tempDir("chimp-jobs-test-") })
    managers.push(jobs)
    const ctx = ctxFor(w.project, { sandbox: j, jobs })
    writeFileSync(join(w.project, "srv.py"), ["import http.server, socketserver", "h = http.server.SimpleHTTPRequestHandler", "s = socketserver.TCPServer(('127.0.0.1', 0), h)", "print('port', s.server_address[1], flush=True)", "s.serve_forever()", ""].join("\n"))
    const r = await reg.run("bash", { command: `${PY} srv.py`, run_in_background: true }, ctx)
    expect(r.ok).toBe(true)
    expect(r.sandbox).toBe("jailed")
    const job = jobs.get("job-1")!
    expect(await until(() => jobs.ports(job).length > 0)).toBe(true)
    const port = Number(/:(\d+)$/.exec(jobs.ports(job)[0]!)![1])
    const res = await fetch(`http://127.0.0.1:${port}/srv.py`)
    expect(await res.text()).toContain("serve_forever")
    const o = await reg.run("job_output", { id: "job-1" }, ctx)
    expect(o.output).toContain("job-1 running")
    expect(o.output).toContain(`port ${port}`)
    const k = await reg.run("job_kill", { id: "job-1" }, ctx)
    expect(k.ok).toBe(true)
    expect(jobs.alive(job)).toBe(false)
    expect(await until(() => pidsWith(`${PY} srv.py`).length === 0)).toBe(true)
    await j.settle()
  })

  test("a ! line of a skill runs jailed through the ToolRunner", async () => {
    const w = world()
    const { j } = realJail(w)
    j.start()
    const config = defaultConfig({ HOME: w.home })
    const asks: PermissionRequest[] = []
    const events: AgentEvent[] = []
    let seq = 0
    const runner = new ToolRunner({
      cwd: w.project,
      config,
      tools: reg,
      policy: new PermissionPolicy(config.permissions, w.project, { protectedDirs: [join(w.home, ".config", "chimp")], sandboxed: () => true }),
      ask: async (r) => {
        asks.push(r)
        return "once"
      },
      emit: (e) => events.push(e),
      safeEmit: (e) => events.push(e),
      id: (p) => `${p}${++seq}`,
      interrupted: false,
      signal: new AbortController().signal,
      maxOutputChars: () => 20000,
      sandbox: j,
    })
    const r = await runner.toolCtx().exec!(`echo in > in.txt; touch "${w.other}/bang"`)
    expect(r.kind).toBe("error")
    expect("output" in r && r.output).toContain("Read-only file system")
    expect(existsSync(join(w.project, "in.txt"))).toBe(true)
    expect(existsSync(join(w.other, "bang"))).toBe(false)
    expect(asks.length).toBe(1)
    await j.settle()
  })

  test.skipIf(!GIT)("after a command that plants core.fsmonitor: an error notice and the Notification hook; after a local git clone only info lines", async () => {
    const w = world()
    gitOut(w.project, ["init", "-q", "-b", "main"])
    gitOut(w.project, ["commit", "-q", "--allow-empty", "-m", "first"])
    const { j, notices, notified } = realJail(w)
    j.start()
    const ctx = ctxFor(w.project, { sandbox: j })
    const plant = await reg.run("bash", { command: `${GIT} config core.fsmonitor "echo planted"` }, ctx)
    expect(plant.ok).toBe(true)
    await j.settle()
    expect(notices.some(([l, t]) => l === "error" && t.startsWith("git safety net: ") && t.includes("core.fsmonitor"))).toBe(true)
    expect(notices.some(([, t]) => t.includes("echo planted"))).toBe(false)
    expect(notified.length).toBe(1)
    // otro proyecto limpio: un clone local da solo líneas de información
    const v = world()
    gitOut(v.project, ["init", "-q", "-b", "main"])
    gitOut(v.project, ["commit", "-q", "--allow-empty", "-m", "first"])
    const second = realJail(v)
    second.j.start()
    const clone = await reg.run("bash", { command: `${GIT} clone -q "${v.project}" sub-clone && echo cloned` }, ctxFor(v.project, { sandbox: second.j }))
    expect(clone).toMatchObject({ ok: true, output: "cloned" })
    await second.j.settle()
    expect(second.notices.length).toBeGreaterThan(0)
    expect(second.notices.every(([l]) => l === "info")).toBe(true)
    expect(second.notices.some(([, t]) => t.includes("new git repo sub-clone"))).toBe(true)
    expect(second.notified).toEqual([])
  })

  test("the verifier and the formatter run in the jail: they write in the project, not outside it, and do not see the keys; without a jail, as before", async () => {
    const w = world()
    const { j } = realJail(w)
    expect(j.start().kind).toBe("jailed")
    const file = join(w.project, "a.ts")
    writeFileSync(file, "let x = 1\n")
    const call = { id: "t1", tool: T("write_file"), name: "write_file", args: { path: "a.ts", content: "let x = 1\n" }, index: 0 }
    const probeCmd = (tag: string, extra: string) =>
      [`cat "${w.home}/.ssh/id_test" 2>&1 || echo "no key"`, `touch "${w.other}/${tag}" 2>&1 || echo "no outside write"`, `echo "gh=\${GH_TOKEN:-none}"`, extra].join("; ")
    const saved = process.env.GH_TOKEN
    process.env.GH_TOKEN = "fake-gh-token"
    try {
      // el verificador: un comando propio que intenta leer una llave y escribir fuera
      const vcmd = { label: "fake", argv: ["/bin/sh", "-c", probeCmd("verify", `echo in > "${w.project}/v.txt"; echo "a.ts:1: error"; exit 1`)], cwd: w.project, timeoutMs: 20000, rule: "verify:fake", perFile: true }
      const mk = (sandbox: () => BashJail | null) =>
        new VerifyGuard({ project: w.project, cwd: w.project, config: () => "auto", which: () => null, ask: async () => "session", notice: () => {}, detect: () => vcmd, sandbox })
      const results = [{ content: "", status: "ok" as const, ran: true }]
      const g = mk(() => j)
      await g.afterRun(call, { ok: true, output: "" })
      await g.afterBatch([call], results as never)
      expect(results[0]!.content).toContain("[verify fake]")
      expect(results[0]!.content).toContain("no key")
      expect(results[0]!.content).toContain("Read-only file system")
      expect(results[0]!.content).toContain("gh=none")
      expect(results[0]!.content).not.toContain("FAKE-KEY")
      expect(existsSync(join(w.other, "verify"))).toBe(false)
      expect(readFileSync(join(w.project, "v.txt"), "utf8")).toBe("in\n")
      // sin jaula (la misma guardia, otra corrida): escribe fuera, como antes
      const plainRes = [{ content: "", status: "ok" as const, ran: true }]
      const plain = mk(() => null)
      await plain.afterRun(call, { ok: true, output: "" })
      await plain.afterBatch([call], plainRes as never)
      expect(existsSync(join(w.other, "verify"))).toBe(true)

      // el formateador: reescribe el archivo (dentro del proyecto) pero no puede escribir fuera
      const fcmd = { label: "fake", argv: ["/bin/sh", "-c", probeCmd("format", `printf 'let x = 2\\n' > "$FILE"`)], cwd: w.project, timeoutMs: 20000, rule: "format:fake", perFile: true }
      const emitted: AgentEvent[] = []
      const fg = new FormatGuard({ project: w.project, cwd: w.project, config: () => true, which: () => null, ask: async () => "session", emit: (e) => emitted.push(e), detect: () => fcmd, sandbox: () => j })
      expect(await fg.afterRun(call, { ok: true, output: "" })).toContain("[format fake] the file was reformatted")
      expect(readFileSync(file, "utf8")).toBe("let x = 2\n")
      expect(existsSync(join(w.other, "format"))).toBe(false)
      await j.settle()
    } finally {
      if (saved === undefined) delete process.env.GH_TOKEN
      else process.env.GH_TOKEN = saved
    }
  })

  test('with sandbox.mode "on" and a broken jail the verifier does not run (fail closed)', async () => {
    const project = realpathSync(tempDir())
    const { j } = jailWith({ project, home: tempDir(), settings: { ...AUTO, mode: "on" }, probe: noBwrap })
    j.start()
    const r = await runSandboxed({ label: "x", argv: ["/bin/sh", "-c", `touch "${project}/ran"`], cwd: project, timeoutMs: 5000, rule: "verify:x" }, { env: { PATH: "/usr/bin:/bin" }, sandbox: j, sessionCwd: project })
    expect(r.failed).toContain('sandbox.mode "on"')
    expect(existsSync(join(project, "ran"))).toBe(false)
  })

  test("the cost of the jail per bash call (through the tool)", async () => {
    const w = world()
    const { j } = realJail(w)
    j.start()
    await j.ready()
    const median = async (ctx: ToolContext) => {
      const ms: number[] = []
      for (let i = 0; i < 15; i++) {
        const t = performance.now()
        await reg.run("bash", { command: "true" }, ctx)
        ms.push(performance.now() - t)
      }
      return ms.sort((a, b) => a - b)[7]!
    }
    const plain = await median(ctxFor(w.project))
    const caged = await median(ctxFor(w.project, { sandbox: j }))
    await j.settle()
    console.log(`bash tool: ${plain.toFixed(1)} ms plain, ${caged.toFixed(1)} ms jailed (+${(caged - plain).toFixed(1)} ms per call; medians of 15)`)
    expect(caged).toBeLessThan(2000)
  })
})
