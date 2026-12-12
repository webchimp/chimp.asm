import { describe, expect, test } from "bun:test"
import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { ConfigError, defaultConfig, loadConfig, saveConfigPatch } from "../src/config"
import { defaultSections, looksLikeSecretKey, reservedKeyEnv } from "../src/config-sections"
import { tempDir } from "./helpers"

const load = (o: unknown) => {
  const dir = tempDir()
  const p = join(dir, "config.json")
  writeFileSync(p, JSON.stringify(o))
  return loadConfig(p, { HOME: dir })
}

describe("config sections", () => {
  test("defaults are the spec values", () => {
    const d = defaultSections()
    expect(d.privacy).toEqual({ default: "ask", projects: {} })
    expect(d.routing).toMatchObject({ pin: null, maxAttempts: 6, maxWaitMs: 60000, cloudCompactAtTokens: 96000 })
    expect(d.engine).toEqual({ start: "auto" })
    expect(d.hooks.builtin).toEqual({ linkCheck: true, impeccable: "auto", verify: "auto", format: false })
    expect(d.memory).toEqual({ localMaxTokens: 1000, cloudMaxBytes: 32768, followImports: false })
    expect(d.snapshots).toEqual({ enabled: true, maxFileMB: 10, maxTreeFiles: 20000, maxTreeMB: 200, keepTurns: 50, keepDays: 14, maxStoreMB: 1024 })
    expect(d.loopDetect).toEqual({ warnAt: 3, askAt: 5 })
    expect(d.providers.cloudflare).toEqual({ enabled: false })
    expect(defaultConfig({ HOME: "/h" }).modes).toEqual({ plan: { class: "heavy" }, build: { class: "auto" } })
  })

  test("a partial section merges over the defaults", () => {
    const c = load({ memory: { followImports: true }, privacy: { projects: { "/mnt/d/Work/**": "local" } }, providers: { cloudflare: { enabled: true, accountId: "abc" } } })
    expect(c.memory).toEqual({ localMaxTokens: 1000, cloudMaxBytes: 32768, followImports: true })
    expect(c.privacy).toEqual({ default: "ask", projects: { "/mnt/d/Work/**": "local" } })
    expect(c.providers.cloudflare).toEqual({ enabled: true, accountId: "abc" })
    expect(c.providers.openrouter).toEqual({ enabled: true })
    // una configuración que manda todo a la nube sin preguntar por proyecto
    expect(load({ privacy: { default: "any" } }).privacy).toEqual({ default: "any", projects: {} })
  })

  test("subagents: defaults, partial merge, ranges and unknown keys", () => {
    const d = { enabled: true, maxParallel: 3, maxSteps: 200, resultMaxChars: 12000 }
    expect(defaultSections().subagents).toEqual(d)
    expect(load({}).subagents).toEqual(d)
    expect(load({ subagents: { maxParallel: 2 } }).subagents).toEqual({ ...d, maxParallel: 2 })
    for (const n of [0, 9]) expect(() => load({ subagents: { maxParallel: n } })).toThrow('"subagents.maxParallel" must be an integer from 1 to 8')
    expect(() => load({ subagents: { maxSteps: 0 } })).toThrow('"subagents.maxSteps" must be an integer from 1 to 100000')
    expect(() => load({ subagents: { resultMaxChars: 999 } })).toThrow('"subagents.resultMaxChars" must be an integer from 1000 to 200000')
    expect(() => load({ subagents: { enabled: "yes" } })).toThrow("subagents.enabled")
    expect(() => load({ subagents: { x: 1 } })).toThrow('unknown key "subagents.x"')
  })

  test("notify: defaults, partial merge, ranges and unknown keys; hooks.Notification is validated like Stop", () => {
    const d = { bell: true, desktop: true, minTurnSeconds: 20, onWaiting: true }
    expect(defaultSections().notify).toEqual(d)
    expect(load({}).notify).toEqual(d)
    expect(load({ notify: { bell: false, minTurnSeconds: 0 } }).notify).toEqual({ ...d, bell: false, minTurnSeconds: 0 })
    for (const n of [-1, 86401, 1.5]) expect(() => load({ notify: { minTurnSeconds: n } })).toThrow('"notify.minTurnSeconds" must be an integer from 0 to 86400')
    expect(() => load({ notify: { desktop: "yes" } })).toThrow("notify.desktop")
    expect(() => load({ notify: { x: 1 } })).toThrow('unknown key "notify.x"')
    expect(defaultSections().hooks.Notification).toEqual([])
    const n = load({ hooks: { Notification: [{ matcher: "waiting", hooks: [{ type: "command", command: "curl -d hi ntfy.sh/x", timeout: 10 }] }] } })
    expect(n.hooks.Notification).toEqual([{ matcher: "waiting", hooks: [{ type: "command", command: "curl -d hi ntfy.sh/x", timeout: 10 }] }])
    expect(n.hooks.Stop).toEqual([])
    expect(() => load({ hooks: { Notification: [{ hooks: [{ type: "command", command: "x", timeout: 0 }] }] } })).toThrow("hooks.Notification[0].hooks[0].timeout")
    // un grupo Notification con paths nunca coincidiría: se rechaza con un error claro (Stop sigue aceptándolos)
    expect(() => load({ hooks: { Notification: [{ paths: ["src/**"], hooks: [{ type: "command", command: "x" }] }] } })).toThrow(
      "Notification hooks have no paths; use matcher on done|error|limit|waiting",
    )
    expect(load({ hooks: { Stop: [{ paths: ["src/**"], hooks: [{ type: "command", command: "x" }] }] } }).hooks.Stop).toHaveLength(1)
  })

  test("custom providers need kind, baseUrl, keyEnv, dataPolicy and models", () => {
    const ok = load({ providers: { "mi-gateway": { kind: "openai-compatible", baseUrl: "https://gw.example/v1", keyEnv: "MI_GATEWAY_KEY", dataPolicy: "no-train", models: ["m"] } } })
    expect(ok.providers["mi-gateway"]!.dataPolicy).toBe("no-train")
    expect(() => load({ providers: { "mi-gateway": { kind: "openai-compatible", baseUrl: "https://gw/v1", keyEnv: "K", models: ["m"] } } })).toThrow("dataPolicy")
    expect(() => load({ providers: { x: { kind: "openai-compatible", baseUrl: "http://gw.example/v1", keyEnv: "K", dataPolicy: "trains", models: ["m"] } } })).toThrow("https")
    expect(() => load({ providers: { x: { kind: "openai-compatible", baseUrl: "https://gw/v1", keyEnv: "CLOUDFLARE_API_TOKEN", dataPolicy: "trains", models: ["m"] } } })).toThrow("CLOUDFLARE_API_TOKEN")
    expect(() => load({ providers: { nvidia: { baseUrl: "https://x" } } })).toThrow("unknown key")
  })

  test("a custom provider cannot be named opencode (the name is the worker's consent)", () => {
    expect(() => load({ providers: { opencode: { kind: "openai-compatible", baseUrl: "https://gw.example/v1", keyEnv: "GW_KEY", dataPolicy: "no-train", models: ["m"] } } })).toThrow('provider name "opencode" is reserved for the opencode worker')
  })

  test("a custom provider's keyEnv cannot be a system, bun/node/git/ssh or chimp variable", () => {
    const withEnv = (keyEnv: string) => load({ providers: { gw: { kind: "openai-compatible", baseUrl: "https://gw.example/v1", keyEnv, dataPolicy: "no-train", models: ["m"] } } })
    for (const bad of ["PATH", "HOME", "USER", "SHELL", "TERM", "LANG", "LC_ALL", "PWD", "TMPDIR", "XDG_CONFIG_HOME", "LD_PRELOAD", "BUN_INSTALL", "NODE_OPTIONS", "GIT_DIR", "SSH_AUTH_SOCK", "CHIMP_CWD", "CHIMP_CLOUDFLARE_AI_TOKEN", "CLOUDFLARE_API_TOKEN"])
      expect(() => withEnv(bad)).toThrow("not a system or chimp variable")
    for (const good of ["GW_KEY", "MY_GATEWAY_TOKEN", "CHIMP_GW_API_KEY", "PATHFINDER_KEY", "HOMEBREW_GW_KEY"]) expect(withEnv(good).providers.gw!.keyEnv).toBe(good)
    expect(reservedKeyEnv("LANGUAGE")).toBe(true)
    expect(reservedKeyEnv("LANGCHAIN_API_KEY")).toBe(false)
  })

  test("a custom keyEnv also cannot be another provider's key variable, a CHIMP_<BUILTIN>_API_KEY, a shell-startup or a proxy variable", () => {
    const withEnv = (keyEnv: string) => load({ providers: { gw: { kind: "openai-compatible", baseUrl: "https://gw.example/v1", keyEnv, dataPolicy: "no-train", models: ["m"] } } })
    const bad = [
      "OPENROUTER_API_KEY", "NVIDIA_API_KEY", "GEMINI_API_KEY", "GROQ_API_KEY", // variables estándar de los integrados
      "CHIMP_OPENROUTER_API_KEY", "CHIMP_NVIDIA_API_KEY", "CHIMP_GEMINI_API_KEY", "CHIMP_GROQ_API_KEY", "CHIMP_CLOUDFLARE_API_KEY",
      "BASH_ENV", "ENV", "PROMPT_COMMAND",
      "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "MY_PROXY", "http_proxy", "https_proxy",
      "DYLD_INSERT_LIBRARIES", "DYLD_LIBRARY_PATH",
    ]
    for (const name of bad) expect([name, reservedKeyEnv(name)]).toEqual([name, true])
    for (const name of bad.filter((n) => /^[A-Z_][A-Z0-9_]*$/.test(n))) expect(() => withEnv(name)).toThrow("not a system or chimp variable")
    // lo que sigue valiendo
    for (const good of ["GW_KEY", "CHIMP_GW_API_KEY", "PROXYMAN_TOKEN", "ENVOY_KEY", "ENVIRON_KEY", "BASH_KEY"]) expect([good, reservedKeyEnv(good)]).toEqual([good, false])
  })

  test("wrong types, unknown keys and bad values fail", () => {
    expect(() => load({ memory: { followImports: "yes" } })).toThrow(ConfigError)
    expect(() => load({ routing: { maxAttempts: 0 } })).toThrow("maxAttempts")
    expect(() => load({ loopDetect: { warnAt: 5, askAt: 4 } })).toThrow("askAt")
    expect(() => load({ hooks: { PostToolUse: [{ matcher: "(", hooks: [{ type: "command", command: "x" }] }] } })).toThrow("matcher")
    expect(() => load({ hooks: { PostToolUse: [{ hooks: [{ type: "command", command: "x", timeout: 500 }] }] } })).toThrow("timeout")
    expect(() => load({ privacy: { projects: { "relative/path": "any" } } })).toThrow("absolute")
    expect(() => load({ skills: { extraDirs: ["skills"] } })).toThrow("absolute")
    expect(() => load({ engine: { start: "sometimes" } })).toThrow("engine.start")
    expect(() => load({ modes: { plan: { model: "" } } })).toThrow("modes.plan")
  })

  test("anything that looks like a key is refused with where to put it, at any depth", () => {
    for (const bad of [{ apiKey: "x" }, { providers: { openrouter: { apiKey: "sk-or-x" } } }, { providers: { groq: { token: "x" } } }, { routing: { secret: "x" } }]) {
      let msg = ""
      try {
        load(bad)
      } catch (e) {
        msg = (e as Error).message
      }
      expect(msg).toContain("looks like an API key")
      expect(msg).toContain("chimp --set-key")
      expect(msg).not.toContain("sk-or-x")
    }
    expect(looksLikeSecretKey("keyEnv")).toBe(false)
    expect(looksLikeSecretKey("localMaxTokens")).toBe(false)
    expect(looksLikeSecretKey("OPENROUTER_API_KEY")).toBe(true)
    expect(looksLikeSecretKey("clientSecret")).toBe(true)
  })

  test("saveConfigPatch merges nested objects and keeps the rest", () => {
    const dir = tempDir()
    const p = join(dir, "config.json")
    writeFileSync(p, JSON.stringify({ theme: "dracula", privacy: { default: "local", projects: { "/a": "any" } } }))
    saveConfigPatch({ privacy: { projects: { "/b": "no-train" } } } as never, p)
    const back = JSON.parse(readFileSync(p, "utf8"))
    expect(back).toEqual({ theme: "dracula", privacy: { default: "local", projects: { "/a": "any", "/b": "no-train" } } })
  })
})
