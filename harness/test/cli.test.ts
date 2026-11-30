import { describe, expect, test } from "bun:test"
import { applyArgs, CliError, DEMO_SCRIPT, engineCommand, fakeEngineCommand, parseArgs } from "../src/cli"
import { defaultConfig } from "../src/config"
import { existsSync } from "node:fs"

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
  test("relative paths resolve against the user's folder (the engine runs elsewhere)", () => {
    const cfg = applyArgs({ ...defaultConfig({ HOME: "/h" }), modelPath: "models/m.asmbin" }, parseArgs(["--engine", "../bin/asm-moe"]), "/work/proj")
    expect(cfg.enginePath).toBe("/work/bin/asm-moe")
    expect(cfg.modelPath).toBe("/work/proj/models/m.asmbin")
    expect(applyArgs(defaultConfig({ HOME: "/h" }), parseArgs(["--no-think", "--theme", "gruvbox-dark"]), "/w")).toMatchObject({ think: false, theme: "gruvbox-dark" })
  })
  test("the fake engine runs without .env files or a bunfig.toml", () => {
    const cmd = fakeEngineCommand("/s.json")
    expect(cmd[0]).toBe(process.execPath)
    expect(cmd.slice(1, 3)).toEqual(["--no-env-file", "--config=/dev/null"])
    expect(cmd).toContain("/s.json")
  })
})
