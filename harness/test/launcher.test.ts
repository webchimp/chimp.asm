// bin/chimp: el lanzador. Un repositorio ajeno no debe poder inyectar variables (.env*) ni código
// (bunfig.toml con preload) en chimp: Bun lee ambos de la carpeta actual al arrancar.
import { describe, expect, test } from "bun:test"
import { existsSync, mkdirSync, realpathSync, writeFileSync } from "node:fs"
import { join } from "node:path"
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

describe("XDG directories", () => {
  test("relative XDG_CONFIG_HOME / XDG_DATA_HOME are ignored (XDG spec): they would point into the project", () => {
    expect(configPath({ HOME: "/h", XDG_CONFIG_HOME: ".cfg" })).toBe("/h/.config/chimp/config.json")
    expect(dataDir({ HOME: "/h", XDG_DATA_HOME: "data" })).toBe("/h/.local/share/chimp")
    expect(configPath({ HOME: "/h", XDG_CONFIG_HOME: "" })).toBe("/h/.config/chimp/config.json")
    expect(configPath({ HOME: "/h", XDG_CONFIG_HOME: "/x" })).toBe("/x/chimp/config.json")
    expect(dataDir({ HOME: "/h", XDG_DATA_HOME: "/d" })).toBe("/d/chimp")
  })
})
