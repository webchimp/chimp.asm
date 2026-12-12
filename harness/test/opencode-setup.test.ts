// chimp --setup-opencode (spec SP9 §3, plan B2): el proveedor `chimp` en ~/.config/opencode/opencode.json (formato 2.x)
// con la llave por referencia ({file:…}, nunca copiada), respaldo antes de cambiar, idempotente, sin tocar lo demás y
// en modo 0600; los modelos, los que publica un chimp serve-api corriendo (o unos por omisión si no está).
import { afterEach, describe, expect, test } from "bun:test"
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { startApiServer, type ApiBackend, type ApiModel } from "../src/api/server"
import { CliError, parseArgs } from "../src/cli"
import {
  chimpProviderEntry,
  DEFAULT_OPENCODE_MODELS,
  fetchServedModels,
  modelsFromApi,
  OPENCODE_PROVIDER_PACKAGE,
  opencodeConfigPath,
  runSetupOpencode,
  setupOpencode,
} from "../src/opencode/setup"
import { tempDir } from "./helpers"

const KEY = "chimp-" + "s".repeat(43)
const stops: (() => void)[] = []
afterEach(() => {
  for (const s of stops.splice(0)) s()
})

const MODELS: ApiModel[] = [
  { id: "auto", context: 131072, maxOutput: 16384, tools: true, vision: false },
  { id: "fast", context: 32768, maxOutput: 4096, tools: true, vision: false },
  { id: "vision", context: 65536, maxOutput: 8192, tools: false, vision: true },
]
const NOW = new Date("2026-12-11T15:30:45Z")

/** Una carpeta con la ruta del config de opencode (sin crear) y la del archivo de la llave. */
function setup() {
  const dir = tempDir()
  const path = join(dir, "home", ".config", "opencode", "opencode.json")
  const keyPath = join(dir, "home", ".config", "chimp", "api-key")
  return { dir, path, keyPath }
}
const read = (p: string) => JSON.parse(readFileSync(p, "utf8"))
const mode = (p: string) => statSync(p).mode & 0o777
const backups = (path: string) => readdirSync(join(path, "..")).filter((f) => f.startsWith("opencode.json.bak-"))

describe("opencode setup: the chimp provider entry (opencode 2.x)", () => {
  test("baseURL on loopback, the key by {file:} reference, models without the chimp/ prefix and their real limits", () => {
    const e = chimpProviderEntry({ port: 4141, keyPath: "/k/api-key", models: MODELS })
    expect(e).toMatchObject({
      name: "chimp",
      package: OPENCODE_PROVIDER_PACKAGE,
      settings: { baseURL: "http://127.0.0.1:4141/v1", apiKey: "{file:/k/api-key}" },
      compatibility: { streamUsage: true, reasoningField: "reasoning_content" },
    })
    expect(OPENCODE_PROVIDER_PACKAGE).toBe("@opencode/ai/providers/openai-compatible")
    expect(Object.keys(e.models)).toEqual(["auto", "fast", "vision"])
    expect(e.models.auto).toMatchObject({ capabilities: { tools: true, input: ["text"], output: ["text"] }, limit: { context: 131072, output: 16384 } })
    expect(e.models.vision!.capabilities).toEqual({ tools: false, input: ["text", "image"], output: ["text"] })
    // la llave nunca va en el valor: solo la referencia al archivo
    expect(JSON.stringify(e)).not.toContain(KEY)
  })

  test("/v1/models → models (prefix stripped; malformed entries skipped)", () => {
    const body = {
      object: "list",
      data: [
        { id: "chimp/auto", context_length: 131072, max_output_tokens: 16384, capabilities: { tools: true, vision: true } },
        { id: "chimp/local", context_length: 32768, max_output_tokens: 8192, capabilities: { tools: true, vision: false } },
        { id: "other/x", context_length: 1, max_output_tokens: 1 },
        { id: "chimp/bad" },
        "junk",
      ],
    }
    expect(modelsFromApi(body)).toEqual([
      { id: "auto", context: 131072, maxOutput: 16384, tools: true, vision: true },
      { id: "local", context: 32768, maxOutput: 8192, tools: true, vision: false },
    ])
    expect(modelsFromApi({ data: "x" })).toEqual([])
    expect(modelsFromApi(null)).toEqual([])
  })

  test("the config path follows XDG_CONFIG_HOME (absolute only) or ~/.config", () => {
    expect(opencodeConfigPath({ HOME: "/h" })).toBe("/h/.config/opencode/opencode.json")
    expect(opencodeConfigPath({ HOME: "/h", XDG_CONFIG_HOME: "/x" })).toBe("/x/opencode/opencode.json")
    expect(opencodeConfigPath({ HOME: "/h", XDG_CONFIG_HOME: "rel" })).toBe("/h/.config/opencode/opencode.json")
  })
})

describe("opencode setup: editing opencode.json", () => {
  test("missing file: created (with its folder) holding only the chimp provider, mode 0600, no backup", () => {
    const { path, keyPath } = setup()
    const r = setupOpencode({ path, port: 4141, keyPath, models: MODELS, now: NOW })
    expect(r).toMatchObject({ path, created: true, changed: true })
    expect(r.backup).toBeUndefined()
    expect(read(path)).toEqual({ providers: { chimp: chimpProviderEntry({ port: 4141, keyPath, models: MODELS }) } })
    expect(mode(path)).toBe(0o600)
    expect(backups(path)).toEqual([])
    expect(readFileSync(path, "utf8").endsWith("}\n")).toBe(true)
  })

  test("existing file with other providers and settings: everything else kept, a 0600 backup of the old bytes", () => {
    const { path, keyPath } = setup()
    mkdirSync(join(path, ".."), { recursive: true })
    const old = {
      $schema: "https://opencode.ai/config.json",
      model: "opencode/deepseek-v4.1-flash-free",
      providers: { other: { name: "other", settings: { baseURL: "https://example.test/v1", apiKey: "{env:OTHER_KEY}" } } },
      permissions: [{ action: "shell", resource: "*", effect: "ask" }],
    }
    const oldText = JSON.stringify(old, null, 4)
    writeFileSync(path, oldText, { mode: 0o644 })
    const r = setupOpencode({ path, port: 5000, keyPath, models: MODELS, now: NOW })
    expect(r).toMatchObject({ created: false, changed: true })
    expect(r.backup).toBe(`${path}.bak-20261211-153045`)
    expect(readFileSync(r.backup!, "utf8")).toBe(oldText)
    expect(mode(r.backup!)).toBe(0o600)
    const now = read(path)
    expect(now).toEqual({ ...old, providers: { other: old.providers.other, chimp: chimpProviderEntry({ port: 5000, keyPath, models: MODELS }) } })
    // el orden de las llaves de arriba se conserva
    expect(Object.keys(now)).toEqual(["$schema", "model", "providers", "permissions"])
    // el archivo puede tener llaves de otros proveedores: queda en 0600 aunque antes no
    expect(mode(path)).toBe(0o600)
  })

  test("idempotent: a second run with the same port and models changes nothing and makes no backup", () => {
    const { path, keyPath } = setup()
    setupOpencode({ path, port: 4141, keyPath, models: MODELS, now: NOW })
    const before = readFileSync(path, "utf8")
    const r = setupOpencode({ path, port: 4141, keyPath, models: MODELS, now: new Date(NOW.getTime() + 60_000) })
    expect(r).toMatchObject({ created: false, changed: false })
    expect(r.backup).toBeUndefined()
    expect(readFileSync(path, "utf8")).toBe(before)
    expect(backups(path)).toEqual([])
  })

  test("a run with another port or other models replaces only the chimp entry (and backs up first; same second = new name)", () => {
    const { path, keyPath } = setup()
    setupOpencode({ path, port: 4141, keyPath, models: MODELS, now: NOW })
    const r1 = setupOpencode({ path, port: 4242, keyPath, models: MODELS, now: NOW })
    expect(r1.changed).toBe(true)
    expect(read(path).providers.chimp.settings.baseURL).toBe("http://127.0.0.1:4242/v1")
    const r2 = setupOpencode({ path, port: 4242, keyPath, models: MODELS.slice(0, 1), now: NOW })
    expect(r2.backup).not.toBe(r1.backup)
    expect(Object.keys(read(path).providers.chimp.models)).toEqual(["auto"])
    expect(backups(path)).toHaveLength(2)
  })

  test("a file that is not plain JSON (comments) or has a non-object providers is refused and left untouched", () => {
    const { path, keyPath } = setup()
    mkdirSync(join(path, ".."), { recursive: true })
    const jsonc = '{\n  // mine\n  "model": "x"\n}\n'
    writeFileSync(path, jsonc)
    expect(() => setupOpencode({ path, port: 4141, keyPath, models: MODELS, now: NOW })).toThrow("not plain JSON")
    expect(readFileSync(path, "utf8")).toBe(jsonc)
    writeFileSync(path, '{"providers": []}')
    expect(() => setupOpencode({ path, port: 4141, keyPath, models: MODELS, now: NOW })).toThrow('"providers" is not an object')
    writeFileSync(path, "[1]")
    expect(() => setupOpencode({ path, port: 4141, keyPath, models: MODELS, now: NOW })).toThrow("not a JSON object")
    expect(backups(path)).toEqual([])
  })

  test("a UTF-8 BOM (Windows editors) or an empty file is still accepted; the old bytes go to the backup", () => {
    const { path, keyPath } = setup()
    mkdirSync(join(path, ".."), { recursive: true })
    const withBom = String.fromCharCode(0xfeff) + '{"model": "x"}\n'
    writeFileSync(path, withBom)
    const r = setupOpencode({ path, port: 4141, keyPath, models: MODELS, now: NOW })
    expect(read(path)).toMatchObject({ model: "x", providers: { chimp: { name: "chimp" } } })
    expect(readFileSync(r.backup!, "utf8")).toBe(withBom)
    const empty = setup()
    mkdirSync(join(empty.path, ".."), { recursive: true })
    writeFileSync(empty.path, "\n")
    const r2 = setupOpencode({ path: empty.path, port: 4141, keyPath: empty.keyPath, models: MODELS, now: NOW })
    expect(r2).toMatchObject({ created: false, changed: true })
    expect(Object.keys(read(empty.path))).toEqual(["providers"])
  })

  test("a symlinked opencode.json (dotfiles) is updated through the link, which stays a link", () => {
    const { dir, path, keyPath } = setup()
    mkdirSync(join(path, ".."), { recursive: true })
    const real = join(dir, "dotfiles-opencode.json")
    writeFileSync(real, '{"model": "x"}', { mode: 0o600 })
    symlinkSync(real, path)
    setupOpencode({ path, port: 4141, keyPath, models: MODELS, now: NOW })
    expect(read(real)).toMatchObject({ model: "x", providers: { chimp: { name: "chimp" } } })
    expect(readFileSync(path, "utf8")).toBe(readFileSync(real, "utf8"))
    expect(lstatSync(path).isSymbolicLink()).toBe(true)
    expect(existsSync(`${real}.bak-20261211-153045`)).toBe(true)
  })
})

/** Un backend de prueba que publica `models` (no genera nada). */
const listing = (models: ApiModel[]): ApiBackend => ({ models: () => models, complete: async () => ({ finish: "stop" }) })

describe("opencode setup: the models of a running chimp serve-api", () => {
  test("GET /v1/models with the key on 127.0.0.1:<port>; a wrong key or nothing listening → null", async () => {
    const server = startApiServer({ host: "127.0.0.1", port: 0, key: KEY, backends: [listing(MODELS)], saveImage: () => ({ path: "/x", mime: "image/png", bytes: 0 }) as never })
    stops.push(() => server.stop())
    expect(await fetchServedModels(server.port, KEY)).toEqual(MODELS)
    expect(await fetchServedModels(server.port, "chimp-" + "w".repeat(43))).toBeNull()
    server.stop()
    expect(await fetchServedModels(server.port, KEY, { timeoutMs: 2000 })).toBeNull()
  })

  test("runSetupOpencode: creates chimp's key if missing, uses the served models and prints no secret", async () => {
    const dir = tempDir()
    const env = { HOME: join(dir, "home") }
    const keyPath = join(dir, "home", ".config", "chimp", "api-key")
    // nada escucha en el puerto 1: se usan los modelos por omisión
    const lines: string[] = []
    const r = await runSetupOpencode({ port: 1, env, say: (l) => lines.push(l), now: NOW, timeoutMs: 1000 })
    expect(existsSync(keyPath)).toBe(true)
    expect(mode(keyPath)).toBe(0o600)
    const key = readFileSync(keyPath, "utf8").trim()
    expect(r.served).toBe(false)
    expect(Object.keys(read(r.path).providers.chimp.models)).toEqual(DEFAULT_OPENCODE_MODELS.map((m) => m.id))
    expect(read(r.path).providers.chimp.settings.apiKey).toBe(`{file:${keyPath}}`)
    const text = lines.join("\n")
    expect(text).toContain("chimp serve-api --port 1")
    expect(text).toContain("not running")
    expect(text).not.toContain(key)
    // con el servidor corriendo (con esa llave): sus modelos
    const server = startApiServer({ host: "127.0.0.1", port: 0, key, backends: [listing(MODELS)], saveImage: () => ({ path: "/x", mime: "image/png", bytes: 0 }) as never })
    stops.push(() => server.stop())
    const lines2: string[] = []
    const r2 = await runSetupOpencode({ port: server.port, env, say: (l) => lines2.push(l), now: NOW })
    expect(r2.served).toBe(true)
    expect(r2.changed).toBe(true)
    expect(read(r2.path).providers.chimp.models.vision.limit).toEqual({ context: 65536, output: 8192 })
    expect(lines2.join("\n")).toContain("chimp/auto")
    expect(lines2.join("\n")).not.toContain(key)
    // un archivo de llave inválido es un error (como en serve-api), no una llave nueva
    chmodSync(keyPath, 0o644)
    await expect(runSetupOpencode({ port: server.port, env, say: () => {}, now: NOW })).rejects.toThrow("chmod 600")
  })

  test("runSetupOpencode: serve-api answers with no models → nothing is written and the error says why and how to fix it", async () => {
    const dir = tempDir()
    const env = { HOME: join(dir, "home") }
    const keyPath = join(dir, "home", ".config", "chimp", "api-key")
    const path = opencodeConfigPath(env)
    // la llave primero (la de serve-api), luego un servidor que contesta con la lista vacía (nivel local)
    await runSetupOpencode({ port: 1, env, say: () => {}, now: NOW, timeoutMs: 1000 })
    const before = readFileSync(path, "utf8")
    const key = readFileSync(keyPath, "utf8").trim()
    const server = startApiServer({ host: "127.0.0.1", port: 0, key, backends: [listing([])], saveImage: () => ({ path: "/x", mime: "image/png", bytes: 0 }) as never })
    stops.push(() => server.stop())
    const lines: string[] = []
    const e = await runSetupOpencode({ port: server.port, env, say: (l) => lines.push(l), now: NOW }).catch((x: Error) => x)
    expect(e).toBeInstanceOf(Error)
    const msg = (e as Error).message
    expect(msg).toContain("publishes no models")
    expect(msg).toContain("privacy.default")
    expect(msg).toContain('"local"')
    expect(msg).toContain(".chimp/config.json does not apply")
    expect(msg).not.toContain(key)
    expect(lines).toEqual([])
    // ni el archivo ni un respaldo nuevo
    expect(readFileSync(path, "utf8")).toBe(before)
    expect(readdirSync(join(path, "..")).filter((f) => f.includes(".bak-"))).toEqual([])
  })

  test("runSetupOpencode: one warning line for opencode.jsonc next to it and one for OPENCODE_CONFIG", async () => {
    const dir = tempDir()
    const home = join(dir, "home")
    mkdirSync(join(home, ".config", "opencode"), { recursive: true })
    writeFileSync(join(home, ".config", "opencode", "opencode.jsonc"), "{}\n")
    const lines: string[] = []
    await runSetupOpencode({ port: 1, env: { HOME: home, OPENCODE_CONFIG: "/etc/oc.json" }, say: (l) => lines.push(l), now: NOW, timeoutMs: 1000 })
    expect(lines.filter((l) => l.includes("opencode.jsonc also exists")).length).toBe(1)
    expect(lines.filter((l) => l.includes("OPENCODE_CONFIG is set")).length).toBe(1)
    const quiet: string[] = []
    await runSetupOpencode({ port: 1, env: { HOME: join(dir, "other") }, say: (l) => quiet.push(l), now: NOW, timeoutMs: 1000 })
    expect(quiet.some((l) => l.includes("warning"))).toBe(false)
  })

  test("chimp --setup-opencode [--port N]", () => {
    expect(parseArgs(["--setup-opencode"]).setupOpencode).toEqual({ port: 4141 })
    expect(parseArgs(["--setup-opencode", "--port", "5000"]).setupOpencode).toEqual({ port: 5000 })
    expect(parseArgs(["--port", "5001", "--setup-opencode"]).setupOpencode).toEqual({ port: 5001 })
    expect(parseArgs([]).setupOpencode).toBeUndefined()
    expect(() => parseArgs(["--port", "5000"])).toThrow("goes with chimp serve-api")
    expect(() => parseArgs(["--setup-opencode", "--doctor"])).toThrow(CliError)
    expect(() => parseArgs(["serve-api", "--setup-opencode"])).toThrow(CliError)
    expect(() => parseArgs(["--setup-opencode", "--local"])).toThrow(CliError)
  })
})
