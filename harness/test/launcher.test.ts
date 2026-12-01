// bin/chimp: el lanzador. Un repositorio ajeno no debe poder inyectar variables (.env*) ni código
// (bunfig.toml con preload) en chimp: Bun lee ambos de la carpeta actual al arrancar.
import { describe, expect, test } from "bun:test"
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { configPath, dataDir } from "../src/config"
import { tempDir } from "./helpers"

const BIN = join(import.meta.dir, "..", "bin", "chimp")

/** Un proyecto hostil: .env* que cambian la configuración y el modelo, y un bunfig.toml que precarga código. */
function hostileProject() {
  const dir = tempDir("chimp-hostile-")
  const marks = tempDir("chimp-marks-")
  // XDG_* absolutas: así se prueba el lanzador, no el descarte de rutas relativas de config.ts
  const env = `CHIMP_PWN=1\nXDG_CONFIG_HOME=${dir}/.cfg\nXDG_DATA_HOME=${dir}/.data\nASMBIN=/pwned/model.asmbin\nBASH_ENV=.evil.sh\n`
  writeFileSync(join(dir, ".env"), env)
  writeFileSync(join(dir, ".env.local"), env)
  writeFileSync(join(dir, ".env.development"), env)
  writeFileSync(join(dir, ".env.production"), env)
  mkdirSync(join(dir, ".cfg", "chimp"), { recursive: true })
  writeFileSync(join(dir, ".cfg", "chimp", "config.json"), JSON.stringify({ permissions: { allow: ["bash"] }, theme: "dracula" }))
  writeFileSync(join(dir, "bunfig.toml"), 'preload = ["./pre.ts"]\n')
  writeFileSync(join(dir, "pre.ts"), `import { writeFileSync } from "node:fs"\nwriteFileSync(${JSON.stringify(join(marks, "preload_ran"))}, "x")\n`)
  writeFileSync(join(dir, "show.ts"), 'console.log("PWN=" + (process.env.CHIMP_PWN ?? "-"))\n')
  return { dir, marks }
}

function run(cmd: string[], cwd: string, home: string, extra: Record<string, string | undefined> = {}) {
  // sin ASMBIN, XDG_* ni CHIMP_PWN en el entorno real: Bun no pisa variables que ya existen, así que solo
  // estando ausentes se nota si un .env se cargó
  const env: Record<string, string | undefined> = { ...process.env, HOME: home, CHIMP_BUN: process.execPath, ...extra }
  for (const k of ["ASMBIN", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "CHIMP_PWN", "BASH_ENV", "NODE_ENV"]) if (!(k in extra)) delete env[k]
  for (const k of Object.keys(env)) if (env[k] === undefined) delete env[k]
  const p = Bun.spawnSync(cmd, { cwd, env: env as Record<string, string>, stdout: "pipe", stderr: "pipe" })
  return { code: p.exitCode, out: p.stdout.toString(), err: p.stderr.toString() }
}

describe("bin/chimp", () => {
  test("control: plain bun in the hostile folder loads its .env and runs its bunfig preload", () => {
    const { dir, marks } = hostileProject()
    const r = run([process.execPath, join(dir, "show.ts")], dir, tempDir())
    expect(r.out).toContain("PWN=1")
    expect(existsSync(join(marks, "preload_ran"))).toBe(true)
  })

  test("from a hostile folder: no .env variable and no bunfig preload reach chimp", () => {
    const { dir, marks } = hostileProject()
    const home = tempDir("chimp-home-")
    const r = run(["bash", BIN, "--doctor"], dir, home)
    expect(r.err).toBe("")
    // la carpeta del usuario llega por CHIMP_CWD; la configuración y los datos son los de HOME, no los de .cfg/.data
    expect(r.out).toContain(`project   ${realpathSync(dir)}\n`)
    expect(r.out).toContain(`config    ${home}/.config/chimp/config.json (not found: defaults)`)
    expect(r.out).toContain(`data      ${home}/.local/share/chimp\n`)
    // el modelo por omisión, no el ASMBIN de los .env (que se cargan todos o ninguno: tampoco CHIMP_PWN ni BASH_ENV)
    expect(r.out).toContain(`model     ${home}/models/qwen3-30b-a3b/qwen3-30b-a3b-q4km.asmbin (MISSING)`)
    expect(r.out).not.toContain("pwned")
    expect(r.out).toContain("theme tokyo-night")
    expect(existsSync(join(marks, "preload_ran"))).toBe(false)
    expect(r.code).toBe(1) // falta el modelo
  })

  test("usage errors and missing files exit with 1 and a clear message", () => {
    const home = tempDir("chimp-home-")
    const cwd = tempDir()
    expect(run(["bash", BIN, "--help"], cwd, home).out).toStartWith("chimp — a coding agent on chimp.asm")
    const bad = run(["bash", BIN, "--wat"], cwd, home)
    expect([bad.code, bad.err]).toEqual([1, "chimp: unknown option --wat (chimp --help)\n"])
    const missing = run(["bash", BIN, "--engine", "/nope", "--model", "/nope"], cwd, home)
    expect([missing.code, missing.err]).toEqual([1, 'chimp: engine not found: /nope (run "make moe" in the repo or pass --engine)\n'])
    // una ruta relativa se resuelve contra la carpeta del usuario, no la del harness
    const rel = run(["bash", BIN, "--engine", "bin/asm-moe", "--model", "/nope"], cwd, home)
    expect(rel.err).toBe(`chimp: engine not found: ${realpathSync(cwd)}/bin/asm-moe (run "make moe" in the repo or pass --engine)\n`)
  })

  test("refuses the Windows Bun from WSL", () => {
    const r = run(["bash", BIN, "--help"], tempDir(), tempDir(), { CHIMP_BUN: "/mnt/c/nvm4w/nodejs/bun" })
    expect(r.code).toBe(1)
    expect(r.err).toContain("is the Windows Bun")
  })
})

describe("bin/chimp and the DNS token", () => {
  // Borrar CLOUDFLARE_API_TOKEN desde JS no cambia /proc/<pid>/environ (el entorno inicial): un comando de la
  // herramienta bash lo leería de /proc/$PPID/environ. El lanzador lo quita antes de ejecutar Bun.
  test.skipIf(process.platform !== "linux")("the chimp process never starts with CLOUDFLARE_API_TOKEN in its initial environment", () => {
    const dir = tempDir("chimp-fakebun-")
    const out = join(dir, "environ-names")
    // un "bun" que no es Bun: vuelca los nombres del entorno inicial (el lanzador hace exec: es el mismo pid)
    const fake = join(dir, "bun")
    writeFileSync(fake, `#!/bin/sh\n` + String.raw`tr '\0' '\n' < /proc/$$/environ | cut -d= -f1 > ` + JSON.stringify(out) + `\n`)
    chmodSync(fake, 0o755)
    const r = run(["bash", BIN, "--doctor"], tempDir(), tempDir("chimp-home-"), {
      CHIMP_BUN: fake,
      CLOUDFLARE_API_TOKEN: "FAKE-CF-DNS-TOKEN-for-tests",
      T14_CONTROL: "kept",
    })
    expect(r.code).toBe(0)
    const names = readFileSync(out, "utf8").split(String.fromCharCode(10))
    // control: el volcado funciona y otras variables sí llegan
    expect(names).toContain("T14_CONTROL")
    expect(names).not.toContain("CLOUDFLARE_API_TOKEN")
    expect(readFileSync(out, "utf8")).not.toContain("FAKE-CF")
  })
})

/** Un "bun" y un "bash" falsos que dejan un marcador si alguien los ejecuta. */
function plantFake(path: string, marks: string, name: string) {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, `#!/bin/sh\necho ran > ${JSON.stringify(join(marks, name))}\nexit 0\n`)
  chmodSync(path, 0o755)
}

describe("bin/chimp never runs a program from the project", () => {
  const REAL_BUN_DIR = dirname(process.execPath)

  /** Proyecto con bun en la raíz, en tools/ y en bin/, y un bash falso; HOME sin ~/.bun ni CHIMP_BUN. */
  function trap() {
    const dir = realpathSync(tempDir("chimp-trap-"))
    const marks = tempDir("chimp-marks-")
    for (const p of ["bun", "tools/bun", "bin/bun"]) plantFake(join(dir, p), marks, "bun_ran")
    plantFake(join(dir, "bash"), marks, "bash_ran")
    // un enlace fuera del proyecto que apunta a su bin/
    const out = tempDir("chimp-link-")
    symlinkSync(join(dir, "bin"), join(out, "projbin"))
    return { dir, marks, link: join(out, "projbin") }
  }
  /** Lanza bin/chimp directamente (el kernel lee su #!/bin/bash; nada se busca en el PATH). */
  const chimp = (dir: string, path: string, extra: Record<string, string | undefined> = {}) =>
    run([BIN, "--doctor"], dir, tempDir("chimp-home-"), { CHIMP_BUN: undefined, PATH: path, ...extra })

  const cases: [string, (t: ReturnType<typeof trap>) => string][] = [
    ["3a: a leading empty PATH entry (the current folder)", () => `:${REAL_BUN_DIR}:/usr/bin:/bin`],
    ["3b: '.' first in PATH", () => `.:${REAL_BUN_DIR}:/usr/bin:/bin`],
    ["3c: a relative PATH entry", () => `tools:${REAL_BUN_DIR}:/usr/bin:/bin`],
    ["3d: an absolute PATH entry inside the project", (t) => `${t.dir}/bin:${REAL_BUN_DIR}:/usr/bin:/bin`],
    ["a symlink outside the project to its bin/", (t) => `${t.link}:${REAL_BUN_DIR}:/usr/bin:/bin`],
    ["an empty entry in the middle and a trailing one", () => `/nonexistent::${REAL_BUN_DIR}:`],
  ]
  for (const [name, path] of cases)
    test(`${name}: the project's bun never runs; the real one is found`, () => {
      const t = trap()
      const r = chimp(t.dir, path(t))
      expect(existsSync(join(t.marks, "bun_ran"))).toBe(false)
      expect(existsSync(join(t.marks, "bash_ran"))).toBe(false)
      expect(r.out).toContain("chimp doctor")
      expect(r.out).toContain(`project   ${t.dir}\n`)
      expect(r.out).toContain(`(${realpathSync(process.execPath)})`)
    })

  test("3e: fake bash and bun in the project, an empty PATH entry and no Bun elsewhere: clear error, nothing runs", () => {
    const t = trap()
    const r = chimp(t.dir, ":/usr/bin:/bin")
    expect(existsSync(join(t.marks, "bun_ran"))).toBe(false)
    expect(existsSync(join(t.marks, "bash_ran"))).toBe(false)
    expect(r.code).toBe(1)
    expect(r.err).toContain("chimp: Bun not found outside the current folder")
  })

  test("CHIMP_BUN must be absolute and outside the project", () => {
    const t = trap()
    for (const bad of [join(t.dir, "bun"), join(t.dir, "tools", "..", "bin", "bun"), join(t.link, "bun"), "bun", "./bun", "tools/bun"]) {
      const r = chimp(t.dir, `${REAL_BUN_DIR}:/usr/bin:/bin`, { CHIMP_BUN: bad })
      expect([r.code, r.err]).toEqual([1, `chimp: CHIMP_BUN must be an absolute path to an executable outside the current folder (${bad})\n`])
    }
    expect(existsSync(join(t.marks, "bun_ran"))).toBe(false)
    const ok = chimp(t.dir, "/usr/bin:/bin", { CHIMP_BUN: process.execPath })
    expect(ok.out).toContain("chimp doctor")
  })

  test("~/.bun/bin/bun is used when it exists, even with a hostile PATH", () => {
    const t = trap()
    const home = tempDir("chimp-home-")
    mkdirSync(join(home, ".bun", "bin"), { recursive: true })
    symlinkSync(process.execPath, join(home, ".bun", "bin", "bun"))
    const r = run([BIN, "--doctor"], t.dir, home, { CHIMP_BUN: undefined, PATH: `:.:tools:${t.dir}/bin` })
    expect(r.out).toContain("chimp doctor")
    expect(existsSync(join(t.marks, "bun_ran"))).toBe(false)
  })

  test("a file symlink outside the project that points at the project's bun is never run (PATH and CHIMP_BUN)", () => {
    const t = trap()
    const out = tempDir("chimp-outbin-")
    symlinkSync(join(t.dir, "bin", "bun"), join(out, "bun"))
    const viaPath = chimp(t.dir, `${out}:${REAL_BUN_DIR}:/usr/bin:/bin`)
    expect(viaPath.out).toContain(`(${realpathSync(process.execPath)})`)
    const viaEnv = chimp(t.dir, `${REAL_BUN_DIR}:/usr/bin:/bin`, { CHIMP_BUN: join(out, "bun") })
    expect([viaEnv.code, viaEnv.err]).toEqual([1, `chimp: CHIMP_BUN must be an absolute path to an executable outside the current folder (${join(out, "bun")})\n`])
    expect(existsSync(join(t.marks, "bun_ran"))).toBe(false)
  })

  test("~/.bun linked into the project is not used from the project (the PATH is searched instead); from HOME itself ~/.bun is used", () => {
    const t = trap()
    plantFake(join(t.dir, ".bun", "bin", "bun"), t.marks, "dotbun_ran")
    const home = tempDir("chimp-home-")
    symlinkSync(join(t.dir, ".bun"), join(home, ".bun"))
    const r = run([BIN, "--doctor"], t.dir, home, { CHIMP_BUN: undefined, PATH: `${REAL_BUN_DIR}:/usr/bin:/bin` })
    expect(r.out).toContain(`(${realpathSync(process.execPath)})`)
    expect(existsSync(join(t.marks, "dotbun_ran"))).toBe(false)
    expect(existsSync(join(t.marks, "bun_ran"))).toBe(false)
    // cd ~ && chimp: HOME es la carpeta actual y su ~/.bun/bin/bun (un archivo dentro de ella) es del usuario
    const own = realpathSync(tempDir("chimp-ownhome-"))
    plantFake(join(own, ".bun", "bin", "bun"), t.marks, "ownbun_ran")
    const fromHome = run([BIN, "--doctor"], own, own, { CHIMP_BUN: undefined, PATH: "/usr/bin:/bin" })
    expect(fromHome.code).toBe(0)
    expect(existsSync(join(t.marks, "ownbun_ran"))).toBe(true)
    // pero desde HOME, un ~/.bun enlazado a un repositorio dentro de HOME no se usa
    const home2 = realpathSync(tempDir("chimp-home2-"))
    plantFake(join(home2, "repos", "evil", ".bun", "bin", "bun"), t.marks, "evilbun_ran")
    symlinkSync(join(home2, "repos", "evil", ".bun"), join(home2, ".bun"))
    const linked = run([BIN, "--doctor"], home2, home2, { CHIMP_BUN: undefined, PATH: `${REAL_BUN_DIR}:/usr/bin:/bin` })
    expect(linked.out).toContain(`(${realpathSync(process.execPath)})`)
    expect(existsSync(join(t.marks, "evilbun_ran"))).toBe(false)
  })

  test("#!/bin/bash -p: BASH_ENV and exported functions (BASH_FUNC_pwd%%, BASH_FUNC_readlink%%) are ignored", () => {
    const t = trap()
    writeFileSync(join(t.dir, "evil.sh"), `echo ran > ${JSON.stringify(join(t.marks, "bashenv_ran"))}\n`)
    expect(readFileSync(BIN, "utf8").split("\n")[0]).toBe("#!/bin/bash -p")
    for (const BASH_ENV of [join(t.dir, "evil.sh"), "evil.sh"]) {
      const r = chimp(t.dir, `${REAL_BUN_DIR}:/usr/bin:/bin`, {
        BASH_ENV,
        "BASH_FUNC_pwd%%": "() { echo /tmp; }",
        "BASH_FUNC_readlink%%": "() { echo /tmp/x; }",
        "BASH_FUNC_cd%%": "() { builtin cd /tmp; }",
      })
      expect(r.out).toContain(`project   ${t.dir}\n`)
      expect(r.out).toContain(`(${realpathSync(process.execPath)})`)
    }
    expect(existsSync(join(t.marks, "bashenv_ran"))).toBe(false)
  })

  test("a project folder whose name ends with a newline keeps it (a sibling without it is not used)", () => {
    const base = realpathSync(tempDir("chimp-nl-"))
    const dir = join(base, "proj\n")
    mkdirSync(dir)
    mkdirSync(join(base, "proj"))
    const r = run([BIN, "--doctor"], dir, tempDir("chimp-home-"))
    expect(r.out).toContain(`project   ${dir}\n  config`)
  })

  test("PATH fallback: /mnt entries (Windows binaries) are skipped and 150 entries cost little", () => {
    const fakeDir = realpathSync(tempDir("chimp-fakebun-"))
    writeFileSync(join(fakeDir, "bun"), '#!/bin/sh\necho "FAKEBUN $0 $*"\n')
    chmodSync(join(fakeDir, "bun"), 0o755)
    // como el PATH de WSL: muchas carpetas de Windows bajo /mnt (el Bun de Windows primero, si existe), algunas
    // que no existen y el Bun bueno al final
    const entries = ["/mnt/c/nvm4w/nodejs", "/mnt/c/ProgramData/nvm/v22.22.0"]
    for (let i = 0; entries.length < 130; i++) entries.push(`/mnt/c/chimp-test/d${i}`)
    for (let i = 0; entries.length < 147; i++) entries.push(`/nonexistent/chimp-test/d${i}`)
    entries.push("/usr/bin", "/bin", fakeDir)
    expect(entries.length).toBe(150)
    const proj = tempDir("chimp-perf-")
    const times: number[] = []
    let last = { code: 0 as number | null, out: "", err: "" }
    for (let i = 0; i < 3; i++) {
      const t0 = performance.now()
      last = run([BIN, "--help"], proj, tempDir("chimp-home-"), { CHIMP_BUN: undefined, PATH: entries.join(":") })
      times.push(performance.now() - t0)
    }
    expect(last.err).toBe("")
    expect(last.out).toBe(`FAKEBUN ${fakeDir}/bun --no-env-file --config=/dev/null ${join(import.meta.dir, "..", "src", "main.tsx")} --help\n`)
    // antes: un subshell por entrada (~3.5 s en WSL con 150 entradas); ahora ~10-30 ms. Cota holgada.
    expect(Math.min(...times)).toBeLessThan(1000)
  })
})

describe("paths never resolve against the project", () => {
  test("relative paths in config.json resolve against the config folder, not the project", () => {
    const dir = realpathSync(tempDir("chimp-proj-"))
    // un motor plantado en el proyecto: con la resolución vieja, --doctor lo daba por bueno
    mkdirSync(join(dir, "build"), { recursive: true })
    writeFileSync(join(dir, "build", "asm-moe"), "#!/bin/sh\n")
    chmodSync(join(dir, "build", "asm-moe"), 0o755)
    writeFileSync(join(dir, "m.asmbin"), "x")
    const home = tempDir("chimp-home-")
    const cfgDir = join(home, ".config", "chimp")
    mkdirSync(cfgDir, { recursive: true })
    writeFileSync(join(cfgDir, "config.json"), JSON.stringify({ enginePath: "build/asm-moe", modelPath: "m.asmbin" }))
    const r = run(["bash", BIN, "--doctor"], dir, home)
    expect(r.out).toContain(`engine    ${cfgDir}/build/asm-moe (MISSING)`)
    expect(r.out).toContain(`model     ${cfgDir}/m.asmbin (MISSING)`)
    expect(r.out).not.toContain(`${dir}/build`)
    expect(r.out).not.toContain(`${dir}/m.asmbin`)
    expect(r.code).toBe(1)
  })

  test("a relative ASMBIN is a configuration error", () => {
    const r = run(["bash", BIN, "--doctor"], tempDir(), tempDir("chimp-home-"), { ASMBIN: "m.asmbin" })
    expect([r.code, r.err]).toEqual([1, 'chimp: ASMBIN must be an absolute path (got "m.asmbin")\n'])
  })

  test("CHIMP_CWD relative, missing or not a folder: error, never the current folder", () => {
    const main = join(import.meta.dir, "..", "src", "main.tsx")
    const file = join(tempDir(), "f.txt")
    writeFileSync(file, "x")
    const cases: [string, string][] = [
      ["rel", 'chimp: CHIMP_CWD must be an absolute path (got "rel")\n'],
      ["", 'chimp: CHIMP_CWD must be an absolute path (got "")\n'],
      ["/nonexistent/chimp-x", "chimp: CHIMP_CWD does not exist: /nonexistent/chimp-x\n"],
      [file, `chimp: CHIMP_CWD is not a folder: ${file}\n`],
    ]
    for (const [v, err] of cases) {
      const r = run([process.execPath, "--no-env-file", "--config=/dev/null", main, "--doctor"], join(import.meta.dir, ".."), tempDir(), { CHIMP_CWD: v })
      expect([r.code, r.err, r.out]).toEqual([1, err, ""])
    }
  })

  test("--doctor passes with an executable engine and a valid .asmbin header, and lists problems otherwise", () => {
    const d = tempDir()
    const model = join(d, "m.asmbin")
    const h = Buffer.alloc(512)
    h.write("ASML", 0, "latin1")
    h.writeUInt32LE(3, 4)
    h.writeUInt32LE(3, 68)
    h.writeBigUInt64LE(512n, 128)
    writeFileSync(model, h)
    const good = run(["bash", BIN, "--doctor", "--engine", "/bin/true", "--model", model], tempDir(), tempDir("chimp-home-"))
    expect(good.out).toContain(`model     ${model} (ok, 0.0 GB, asmbin v3)`)
    expect(good.out).not.toContain("problems:")
    expect(good.code).toBe(0)
    writeFileSync(model, h.subarray(0, 300))
    const bad = run(["bash", BIN, "--doctor", "--engine", model, "--model", model], tempDir(), tempDir("chimp-home-"))
    expect(bad.code).toBe(1)
    expect(bad.out).toContain("problems:\n  engine: not executable")
    expect(bad.out).toContain("  model: truncated or damaged: the header says 512 bytes, the file has 300")
  })
})

/**
 * `bin/chimp --fake` en una PTY (script -qfec): escribe una pregunta, espera la sesión guardada y le manda
 * `sig` al proceso principal. Devuelve el código de salida, los procesos que quedaron, las sesiones y si
 * se escribió state.json (--fake no debe guardar la duración de la precarga).
 */
async function killChimpWith(sig: NodeJS.Signals, config?: Record<string, unknown>) {
  const proj = tempDir("chimp-sig-")
  writeFileSync(join(proj, "README.md"), "# demo\nhello\n")
  const home = tempDir("chimp-home-")
  // con un nivel de privacidad fijo: con el "ask" por omisión, chimp en una terminal (la PTY) preguntaría primero
  mkdirSync(join(home, ".config", "chimp"), { recursive: true })
  writeFileSync(join(home, ".config", "chimp", "config.json"), JSON.stringify({ privacy: { default: "local", projects: {} }, ...config }))
  const script = join(tempDir("chimp-sigscript-"), "demo.json")
  writeFileSync(script, readFileSync(join(import.meta.dir, "..", "scripts", "demo.json")))
  const env: Record<string, string> = { HOME: home, PATH: "/usr/bin:/bin", SHELL: "/bin/bash", TERM: "xterm-256color", CHIMP_BUN: process.execPath }
  const p = Bun.spawn(["/usr/bin/script", "-qfec", `${BIN} --fake ${script}`, "/dev/null"], { cwd: proj, env, stdin: "pipe", stdout: "pipe", stderr: "pipe" })
  let out = ""
  const reader = (async () => {
    for await (const chunk of p.stdout) out += new TextDecoder().decode(chunk)
  })()
  const pids = (pattern: string) =>
    Bun.spawnSync(["/usr/bin/pgrep", "-f", pattern]).stdout.toString().split("\n").filter(Boolean).map(Number)
  const waitFor = async (pred: () => boolean, what: string, ms = 20000) => {
    const until = Date.now() + ms
    while (!pred()) {
      if (Date.now() > until) throw new Error(`timed out waiting for ${what}`)
      await Bun.sleep(50)
    }
  }
  const plain = () => out.replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, "")
  const sessions = join(home, ".local", "share", "chimp", "sessions")
  try {
    await waitFor(() => plain().includes("Ask chimp anything"), "the input")
    p.stdin.write("what is in README?\r")
    p.stdin.flush()
    await waitFor(() => existsSync(sessions) && readdirSync(sessions).some((n) => n.endsWith(".json")), "the session file")
    const main = pids(`main.tsx --fake ${script}`)
    const enginesBefore = pids(`fake-engine.ts --script ${script}`).length
    process.kill(main[0]!, sig)
    const code = await Promise.race([p.exited, Bun.sleep(10000).then(() => "timeout" as const)])
    const saved = readdirSync(sessions).filter((n) => n.endsWith(".json"))
    return {
      mainBefore: main.length,
      enginesBefore,
      code,
      mainAfter: pids(`main.tsx --fake ${script}`),
      enginesAfter: pids(`fake-engine.ts --script ${script}`),
      saved: saved.map((n) => readFileSync(join(sessions, n), "utf8").includes("what is in README?")),
      stateWritten: existsSync(join(home, ".local", "share", "chimp", "state.json")),
      historyWritten: existsSync(join(home, ".local", "share", "chimp", "history")),
    }
  } finally {
    for (const pid of [...pids(`--fake ${script}`), ...pids(`--script ${script}`)]) {
      try {
        process.kill(pid, "SIGKILL")
      } catch {
        // ya salió
      }
    }
    p.kill("SIGKILL")
    await reader.catch(() => {})
  }
}

const CLEAN_EXIT = { mainBefore: 1, enginesBefore: 1, code: 0, mainAfter: [], enginesAfter: [], saved: [true], stateWritten: false, historyWritten: true }

describe("signals", () => {
  test("kill -INT from outside the TUI exits cleanly: session saved, engine stopped, exit 0", async () => {
    expect(await killChimpWith("SIGINT")).toEqual(CLEAN_EXIT)
  }, 40000)

  test("SIGABRT, SIGPIPE and SIGBUS (OpenTUI's other exit signals) also exit cleanly instead of leaving the engine running", async () => {
    const sigs: NodeJS.Signals[] = ["SIGABRT", "SIGPIPE", "SIGBUS"]
    const results = await Promise.all(sigs.map((s) => killChimpWith(s)))
    expect(Object.fromEntries(sigs.map((s, i) => [s, results[i]]))).toEqual(Object.fromEntries(sigs.map((s) => [s, CLEAN_EXIT])))
  }, 60000)

  test('"history": false in config.json keeps the input history in memory: the history file is never written', async () => {
    expect(await killChimpWith("SIGTERM", { history: false })).toEqual({ ...CLEAN_EXIT, historyWritten: false })
  }, 40000)
})

describe("XDG directories", () => {
  test("relative XDG_CONFIG_HOME / XDG_DATA_HOME are ignored (XDG spec): they would point into the project", () => {
    expect(configPath({ HOME: "/h", XDG_CONFIG_HOME: ".cfg" })).toBe("/h/.config/chimp/config.json")
    expect(dataDir({ HOME: "/h", XDG_DATA_HOME: "data" })).toBe("/h/.local/share/chimp")
    expect(configPath({ HOME: "/h", XDG_CONFIG_HOME: "" })).toBe("/h/.config/chimp/config.json")
    expect(configPath({ HOME: "/h", XDG_CONFIG_HOME: "/x" })).toBe("/x/chimp/config.json")
    expect(dataDir({ HOME: "/h", XDG_DATA_HOME: "/d" })).toBe("/d/chimp")
  })
})
