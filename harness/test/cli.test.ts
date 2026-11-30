import { describe, expect, test } from "bun:test"
import { applyArgs, checkEngine, checkModel, CliError, DEMO_SCRIPT, engineCommand, fakeEngineCommand, parseArgs } from "../src/cli"
import { ConfigError, defaultConfig, loadConfig } from "../src/config"
import { chmodSync, existsSync, mkdirSync, writeFileSync } from "node:fs"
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
      resume: "latest",
    })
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
