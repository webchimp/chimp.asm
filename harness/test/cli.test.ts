import { describe, expect, test } from "bun:test"
import { applyArgs, checkEngine, checkModel, CliError, DEMO_SCRIPT, engineCommand, fakeEngineCommand, parseArgs, USAGE, type Check } from "../src/cli"
import { appendDebug, ConfigError, defaultConfig, loadConfig } from "../src/config"
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { tempDir } from "./helpers"

describe("cli", () => {
  test("parses options", () => {
    expect(parseArgs(["--model", "/m.asmbin", "-t", "6", "--ctx", "8192", "--theme", "dracula", "--no-think", "--resume"])).toEqual({
      help: false,
      doctor: false,
      model: "/m.asmbin",
      threads: 6,
      ctx: 8192,
      theme: "dracula",
      noThink: true,
      skipPermissions: false,
      resume: "latest",
    })
    expect(parseArgs([]).skipPermissions).toBe(false)
    expect(parseArgs(["--dangerously-skip-permissions", "--resume"])).toMatchObject({ skipPermissions: true, resume: "latest" })
    expect(USAGE).toContain("--dangerously-skip-permissions")
    expect(parseArgs(["--resume", "abc"]).resume).toBe("abc")
    expect(parseArgs(["--resume", "--no-think"])).toMatchObject({ resume: "latest", noThink: true })
    expect(parseArgs(["-h"]).help).toBe(true)
    expect(parseArgs(["--doctor"]).doctor).toBe(true)
    // --fake sin valor usa el guion de demostración
    expect(parseArgs(["--fake"]).fake).toBe("")
    expect(parseArgs(["--fake", "s.json"]).fake).toBe("s.json")
    expect(existsSync(DEMO_SCRIPT)).toBe(true)
  })
  test("rejects bad options", () => {
    expect(() => parseArgs(["--threads", "0"])).toThrow(CliError)
    expect(() => parseArgs(["-t", "1.5"])).toThrow("-t must be a positive integer")
    expect(() => parseArgs(["--ctx", "1e3"])).toThrow("--ctx must be a positive integer")
    expect(() => parseArgs(["--theme", "solarized"])).toThrow("unknown theme")
    expect(() => parseArgs(["--model"])).toThrow("--model needs a value")
    expect(() => parseArgs(["--engine", "--model", "x"])).toThrow("--engine needs a value")
    expect(() => parseArgs(["--wat"])).toThrow("unknown option --wat")
  })
  test("--ready-timeout takes seconds (0 = no limit) and sets readyTimeoutMs; config.json validates readyTimeoutMs", () => {
    expect(parseArgs(["--ready-timeout", "600"]).readyTimeout).toBe(600)
    expect(parseArgs(["--ready-timeout", "0"]).readyTimeout).toBe(0)
    for (const bad of ["-1", "1.5", "1e3", "86401", "x"])
      expect(() => parseArgs(["--ready-timeout", bad])).toThrow("--ready-timeout must be a number of seconds from 0 (no limit) to 86400")
    expect(() => parseArgs(["--ready-timeout"])).toThrow("--ready-timeout needs a value")
    const base = defaultConfig({ HOME: "/h" })
    expect(base.readyTimeoutMs).toBe(120_000)
    expect(applyArgs(base, parseArgs(["--ready-timeout", "900"])).readyTimeoutMs).toBe(900_000)
    expect(applyArgs(base, parseArgs(["--ready-timeout", "0"])).readyTimeoutMs).toBe(0)
    expect(applyArgs(base, parseArgs([])).readyTimeoutMs).toBe(120_000)
    const path = join(tempDir(), "config.json")
    writeFileSync(path, JSON.stringify({ readyTimeoutMs: 0 }))
    expect(loadConfig(path, { HOME: "/h" }).readyTimeoutMs).toBe(0)
    writeFileSync(path, JSON.stringify({ readyTimeoutMs: 1_800_000 }))
    expect(loadConfig(path, { HOME: "/h" }).readyTimeoutMs).toBe(1_800_000)
    for (const bad of [-1, 1.5, 86_400_001, "600"]) {
      writeFileSync(path, JSON.stringify({ readyTimeoutMs: bad }))
      expect(() => loadConfig(path, { HOME: "/h" })).toThrow(ConfigError)
    }
  })
  test('config "history": a boolean, true by default', () => {
    expect(defaultConfig({ HOME: "/h" }).history).toBe(true)
    const path = join(tempDir(), "config.json")
    writeFileSync(path, JSON.stringify({ history: false }))
    expect(loadConfig(path, { HOME: "/h" }).history).toBe(false)
    writeFileSync(path, JSON.stringify({ history: true }))
    expect(loadConfig(path, { HOME: "/h" }).history).toBe(true)
    for (const bad of ["false", 0, null, []]) {
      writeFileSync(path, JSON.stringify({ history: bad }))
      expect(() => loadConfig(path, { HOME: "/h" })).toThrow(`${path}: "history" must be a boolean`)
    }
  })
  test("engine command", () => {
    const cfg = applyArgs(defaultConfig({ HOME: "/h" }), parseArgs(["--engine", "/e/asm-moe", "--model", "/m.asmbin", "-t", "8"]))
    expect(engineCommand(cfg)).toEqual(["/e/asm-moe", "-m", "/m.asmbin", "--serve", "-t", "8"])
    expect(engineCommand({ ...cfg, threads: 0, ctx: 4096 })).toEqual(["/e/asm-moe", "-m", "/m.asmbin", "--serve", "--ctx", "4096"])
  })
  test("only --model / --engine resolve against the invocation folder; config paths are left alone", () => {
    const cfg = applyArgs(defaultConfig({ HOME: "/h" }), parseArgs(["--engine", "../bin/asm-moe", "--model", "m.asmbin"]), "/work/proj")
    expect(cfg.enginePath).toBe("/work/bin/asm-moe")
    expect(cfg.modelPath).toBe("/work/proj/m.asmbin")
    // una ruta de config.json nunca se resuelve contra la carpeta del usuario (loadConfig ya la dejó absoluta)
    const fromConfig = applyArgs({ ...defaultConfig({ HOME: "/h" }), modelPath: "/cfg/m.asmbin", enginePath: "/cfg/asm-moe" }, parseArgs([]), "/work/proj")
    expect([fromConfig.modelPath, fromConfig.enginePath]).toEqual(["/cfg/m.asmbin", "/cfg/asm-moe"])
    expect(applyArgs(defaultConfig({ HOME: "/h" }), parseArgs(["--no-think", "--theme", "gruvbox-dark"]), "/w")).toMatchObject({ think: false, theme: "gruvbox-dark" })
  })

  test("relative paths in config.json resolve against the config file's folder; ASMBIN must be absolute", () => {
    const home = tempDir()
    const dir = join(home, ".config", "chimp")
    mkdirSync(dir, { recursive: true })
    const path = join(dir, "config.json")
    writeFileSync(path, JSON.stringify({ enginePath: "build/asm-moe", modelPath: "../models/m.asmbin" }))
    const cfg = loadConfig(path, { HOME: home })
    expect(cfg.enginePath).toBe(join(dir, "build", "asm-moe"))
    expect(cfg.modelPath).toBe(join(home, ".config", "models", "m.asmbin"))
    writeFileSync(path, JSON.stringify({ modelPath: "/abs/m.asmbin" }))
    expect(loadConfig(path, { HOME: home }).modelPath).toBe("/abs/m.asmbin")
    expect(() => loadConfig(path, { HOME: home, ASMBIN: "m.asmbin" })).toThrow(ConfigError)
    expect(() => defaultConfig({ HOME: home, ASMBIN: "./m.asmbin" })).toThrow("ASMBIN must be an absolute path")
    expect(defaultConfig({ HOME: home, ASMBIN: "/m/x.asmbin" }).modelPath).toBe("/m/x.asmbin")
  })
})

/** Una cabecera .asmbin v3 de 256 bytes (tools/asmbin.py) para un archivo de `size` bytes. */
function asmbin(size: number, o: { magic?: string; version?: number; declared?: number; flags?: number } = {}): Buffer {
  const b = Buffer.alloc(size)
  b.write(o.magic ?? "ASML", 0, "latin1")
  b.writeUInt32LE(o.version ?? 3, 4)
  if (size >= 256) {
    b.writeUInt32LE(o.flags ?? 3, 68)
    b.writeBigUInt64LE(BigInt(o.declared ?? size), 128)
  }
  return b
}

describe("doctor checks", () => {
  test("checkModel validates the .asmbin header without loading the model", () => {
    const d = tempDir()
    const f = (name: string, data: Buffer | string) => {
      const p = join(d, name)
      writeFileSync(p, data)
      return p
    }
    expect(checkModel(join(d, "nope.asmbin"))).toEqual({ ok: false, problem: "MISSING" })
    expect(checkModel(d)).toEqual({ ok: false, problem: "not a regular file" })
    expect(checkModel(f("empty.asmbin", ""))).toEqual({ ok: false, problem: "empty file" })
    expect(checkModel(f("gguf.asmbin", "GGUF\x03\x00\x00\x00 and more bytes"))).toMatchObject({ ok: false, problem: expect.stringContaining("not an .asmbin model") })
    expect(checkModel(f("v2.asmbin", asmbin(512, { version: 2 })))).toMatchObject({ ok: false, problem: expect.stringContaining("version 2") })
    expect(checkModel(f("short.asmbin", asmbin(100)))).toMatchObject({ ok: false, problem: expect.stringContaining("truncated") })
    expect(checkModel(f("cut.asmbin", asmbin(1024, { declared: 4096 })))).toMatchObject({ ok: false, problem: expect.stringContaining("the header says 4096 bytes, the file has 1024") })
    expect(checkModel(f("flags.asmbin", asmbin(512, { flags: 1 })))).toMatchObject({ ok: false, problem: expect.stringContaining("flags 1") })
    expect(checkModel(f("good.asmbin", asmbin(1024)))).toEqual({ ok: true, detail: "ok, 0.0 GB, asmbin v3" })
  })

  test("checkModel: a file cut inside the first 8 bytes that starts like the header is truncated, not a foreign file", () => {
    const d = tempDir()
    const f = (name: string, data: Buffer | string) => {
      const p = join(d, name)
      writeFileSync(p, data)
      return p
    }
    const truncated = (size: number): Check => ({ ok: false, problem: `truncated: ${size} bytes, smaller than the 256-byte header` })
    expect(checkModel(f("t4.asmbin", "ASML"))).toEqual(truncated(4))
    expect(checkModel(f("t3.asmbin", "ASM"))).toEqual(truncated(3))
    expect(checkModel(f("t1.asmbin", "A"))).toEqual(truncated(1))
    expect(checkModel(f("t6.asmbin", asmbin(256).subarray(0, 6)))).toEqual(truncated(6))
    expect(checkModel(f("t100.asmbin", asmbin(100)))).toEqual(truncated(100))
    for (const other of ["GGUF", "XY", "ASMX\x03\x00\x00\x00"])
      expect(checkModel(f("o.asmbin", other))).toMatchObject({ ok: false, problem: expect.stringContaining("not an .asmbin model") })
  })

  test("checkEngine needs an executable regular file", () => {
    const d = tempDir()
    const plain = join(d, "asm-moe")
    writeFileSync(plain, "\x7fELF")
    chmodSync(plain, 0o644)
    expect(checkEngine(join(d, "missing"))).toEqual({ ok: false, problem: "MISSING" })
    expect(checkEngine(d)).toEqual({ ok: false, problem: "not a regular file" })
    expect(checkEngine(plain)).toMatchObject({ ok: false, problem: expect.stringContaining("not executable") })
    chmodSync(plain, 0o755)
    expect(checkEngine(plain)).toMatchObject({ ok: true })
  })
})

describe("fake engine command", () => {
  test("the fake engine runs without .env files or a bunfig.toml", () => {
    const cmd = fakeEngineCommand("/s.json")
    expect(cmd[0]).toBe(process.execPath)
    expect(cmd.slice(1, 3)).toEqual(["--no-env-file", "--config=/dev/null"])
    expect(cmd).toContain("/s.json")
  })
})

describe("appendDebug", () => {
  test("hardens an existing file to 0600 and rotates once to .1 past the cap", () => {
    const dir = tempDir()
    const f = join(dir, "debug.log")
    writeFileSync(f, "old\n", { mode: 0o644 })
    chmodSync(f, 0o644)
    appendDebug(f, "one", 100)
    expect(statSync(f).mode & 0o777).toBe(0o600)
    expect(readFileSync(f, "utf8")).toBe("old\none\n")
    appendDebug(f, "x".repeat(200), 100)
    appendDebug(f, "after", 100)
    expect(readFileSync(f + ".1", "utf8")).toContain("x".repeat(200))
    expect(readFileSync(f, "utf8")).toBe("after\n")
    expect(statSync(f + ".1").mode & 0o777).toBe(0o600)
    appendDebug(f, "y".repeat(200), 100)
    appendDebug(f, "z", 100)
    expect(readFileSync(f + ".1", "utf8")).toContain("y".repeat(200))
    expect(readFileSync(f + ".1", "utf8")).not.toContain("x".repeat(200))
  })
})
