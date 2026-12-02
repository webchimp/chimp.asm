import { describe, expect, test } from "bun:test"
import { EventEmitter } from "node:events"
import { chmodSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { parseArgs } from "../src/cli"
import { configPath, defaultConfig } from "../src/config"
import { ToolRunner } from "../src/core/tool-runner"
import {
  allKeyEnvNames,
  checkKnownProvider,
  childScrubNames,
  CHILD_ENV_DENY,
  inheritEnv,
  readSecretInput,
  readSecretsFile,
  redactProviderKeys,
  redactSecrets,
  removeKey,
  scrubEnv,
  Secrets,
  secretsPath,
  setKey,
} from "../src/secrets"
import { bash } from "../src/tools/bash"
import type { ToolContext } from "../src/tools/types"
import { tempDir } from "./helpers"

const fakeKey = (prefix: string, n = 48) => prefix + Array.from({ length: n }, (_, i) => "abcdef0123456789"[(i * 7) % 16]).join("")
const providers = { openrouter: {}, nvidia: {}, gemini: {}, groq: {}, cloudflare: {}, "mi-gw": { keyEnv: "MI_GW_KEY" } }

/** Un entorno que lanza si alguien lee CLOUDFLARE_API_TOKEN (un token de DNS de otra herramienta). */
function guardedEnv(vars: Record<string, string>) {
  return new Proxy(vars as Record<string, string | undefined>, {
    get(t, k) {
      if (k === "CLOUDFLARE_API_TOKEN") throw new Error("CLOUDFLARE_API_TOKEN was read")
      return t[k as string]
    },
    has(t, k) {
      if (k === "CLOUDFLARE_API_TOKEN") throw new Error("CLOUDFLARE_API_TOKEN was probed")
      return k in t
    },
    getOwnPropertyDescriptor(t, k) {
      if (k === "CLOUDFLARE_API_TOKEN") throw new Error("CLOUDFLARE_API_TOKEN was read")
      return Object.getOwnPropertyDescriptor(t, k)
    },
  })
}

/** Quita comentarios de bloque y de l\ínea (esta \última solo al inicio o tras un espacio: no toca "https://"). */
function stripComments(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/(^|\s)\/\/.*$/gm, "$1")
}

/**
 * Prueba de arquitectura: todo spawn del c\ódigo pasa un env expl\ícito (el predeterminado de Bun puede llevar variables
 * ya borradas de process.env). Cuenta las llamadas a [Bun.]spawn/spawnSync, exige "env:" con un valor distinto de
 * undefined en sus opciones y proh\íbe lo que las esconde: importar spawn de "bun" y usar Bun.spawn sin llamarlo.
 */
export function checkSpawnSource(source: string): { calls: number; problems: string[] } {
  const text = stripComments(source)
  const problems: string[] = []
  if (/import\s*(?:type\s*)?\{[^}]*\bspawn(?:Sync)?\b[^}]*\}\s*from\s*["']bun["']/.test(text)) problems.push("imports spawn from bun")
  if (/\bBun\s*\.\s*spawn(?:Sync)?(?![\w$])(?!\s*\()/.test(text)) problems.push("Bun.spawn used without calling it (alias)")
  if (/\{[^}]*\bspawn(?:Sync)?\b[^}]*\}\s*=\s*Bun\b/.test(text)) problems.push("spawn destructured from Bun")
  let calls = 0
  for (const m of text.matchAll(/(?<![\w$.])(?:Bun\s*\.\s*)?spawn(?:Sync)?\s*\(|\bBun\s*\.\s*spawn(?:Sync)?\s*\(/g)) {
    let depth = 0
    let i = m.index! + m[0].length - 1
    for (; i < text.length; i++) {
      if (text[i] === "(") depth++
      else if (text[i] === ")" && --depth === 0) break
    }
    calls++
    if (!/\benv\s*:\s*(?!\s|undefined\b)/.test(text.slice(m.index!, i + 1))) problems.push("spawn without an explicit env: " + text.slice(m.index!, m.index! + 40).replace(/\s+/g, " "))
  }
  return { calls, problems }
}

describe("secrets", () => {
  test("order: CHIMP_<P>_API_KEY, then the standard variable, then secrets.json; CLOUDFLARE_API_TOKEN is never read", () => {
    const dir = tempDir()
    const path = join(dir, "secrets.json")
    writeFileSync(path, JSON.stringify({ gemini: fakeKey("AIza", 35), cloudflare: "cf-file-token" }), { mode: 0o600 })
    const env = guardedEnv({ CHIMP_OPENROUTER_API_KEY: fakeKey("sk-or-v1-"), OPENROUTER_API_KEY: "loses", NVIDIA_API_KEY: fakeKey("nvapi-"), CLOUDFLARE_API_TOKEN: "DNS-TOKEN-NEVER", MI_GW_KEY: "gw" })
    const { secrets, problems } = Secrets.load({ env, path, providers })
    expect(problems).toEqual([])
    expect(secrets.get("openrouter")).toStartWith("sk-or-v1-")
    expect(secrets.source("openrouter")).toEqual({ kind: "env", name: "CHIMP_OPENROUTER_API_KEY" })
    expect(secrets.source("nvidia")).toEqual({ kind: "env", name: "NVIDIA_API_KEY" })
    expect(secrets.source("gemini")).toEqual({ kind: "file" })
    expect(secrets.get("cloudflare")).toBe("cf-file-token")
    expect(secrets.get("mi-gw")).toBe("gw")
    expect(secrets.get("groq")).toBeUndefined()
    expect(secrets.describe("openrouter")).toBe("key: env CHIMP_OPENROUTER_API_KEY")
    expect(secrets.describe("gemini")).toBe("key: secrets.json")
    expect(secrets.describe("groq")).toBe("no key (GROQ_API_KEY or chimp --set-key groq)")
    expect(secrets.describe("cloudflare")).toBe("key: secrets.json")
    for (const p of Object.keys(providers)) expect(secrets.describe(p)).not.toContain(secrets.get(p) ?? "\u0000none")
  })

  test("secrets.json must be a private regular file of the user, up to 64 KiB", () => {
    const dir = tempDir()
    const path = join(dir, "secrets.json")
    writeFileSync(path, JSON.stringify({ groq: "g" }), { mode: 0o644 })
    chmodSync(path, 0o644)
    expect(readSecretsFile(path)).toMatchObject({ kind: "refused", problem: expect.stringContaining("chmod 600") })
    chmodSync(path, 0o600)
    expect(readSecretsFile(path)).toEqual({ kind: "ok", data: { groq: "g" } })
    const link = join(dir, "link.json")
    symlinkSync(path, link)
    expect(readSecretsFile(link)).toMatchObject({ kind: "refused", problem: expect.stringContaining("symbolic link") })
    expect(readSecretsFile(path, (process.getuid?.() ?? 0) + 1)).toMatchObject({ kind: "refused", problem: expect.stringContaining("owned by") })
    writeFileSync(path, "x".repeat(70000), { mode: 0o600 })
    expect(readSecretsFile(path)).toMatchObject({ kind: "refused", problem: expect.stringContaining("64 KiB") })
    expect(readSecretsFile(join(dir, "nope.json"))).toEqual({ kind: "missing" })
  })

  test("setKey and removeKey write atomically with 0600 and keep other providers", () => {
    const path = join(tempDir(), "chimp", "secrets.json")
    setKey(path, "openrouter", "k1")
    setKey(path, "groq", "k2")
    expect(statSync(path).mode & 0o777).toBe(0o600)
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ openrouter: "k1", groq: "k2" })
    expect(removeKey(path, "openrouter")).toBe(true)
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ groq: "k2" })
    expect(removeKey(path, "openrouter")).toBe(false)
  })

  test("scrubEnv deletes every key variable and CLOUDFLARE_API_TOKEN without reading the token", () => {
    // chimp LEE llaves de allKeyEnvNames (nunca del token); a los hijos les quita childScrubNames (llaves + token)
    expect(allKeyEnvNames(providers)).not.toContain("CLOUDFLARE_API_TOKEN")
    const names = childScrubNames(providers)
    expect(names).toContain("CLOUDFLARE_API_TOKEN")
    expect(names).toContain("MI_GW_KEY")
    expect(CHILD_ENV_DENY).toEqual(["CLOUDFLARE_API_TOKEN"])
    const target: Record<string, string> = { OPENROUTER_API_KEY: "a", CHIMP_GROQ_API_KEY: "b", MI_GW_KEY: "c", CLOUDFLARE_API_TOKEN: "FAKE-DNS-TOKEN", PATH: "/bin" }
    // get/has/getOwnPropertyDescriptor del token lanzan; deleteProperty y la lista de nombres (ownKeys) se permiten
    const env = guardedEnv(target)
    scrubEnv(env, names)
    expect(Reflect.ownKeys(target)).toEqual(["PATH"])
    // inheritEnv (bash.ts, project.ts) lista los nombres y nunca lee el valor que omite
    target.CLOUDFLARE_API_TOKEN = "FAKE-DNS-TOKEN"
    target.GROQ_API_KEY = "g"
    expect(inheritEnv(childScrubNames({}), guardedEnv(target))).toEqual({ PATH: "/bin" })
  })

  test("after main's scrub, the engine never inherits a key or CLOUDFLARE_API_TOKEN from the ORIGINAL environment", async () => {
    // Un proceso bun aparte cuyo entorno de arranque trae las variables (falsas): con el entorno de omisión, Bun.spawn
    // le pasaría al hijo las del entorno original aunque se borren de process.env; EngineClient pasa uno explícito.
    const dir = tempDir()
    const src = join(import.meta.dir, "..", "src")
    const script = join(dir, "engine-env.ts")
    writeFileSync(
      script,
      [
        `import { childScrubNames, scrubEnv } from ${JSON.stringify(join(src, "secrets.ts"))}`,
        `import { EngineClient } from ${JSON.stringify(join(src, "engine", "client.ts"))}`,
        `scrubEnv(process.env, childScrubNames({ "mi-gw": { keyEnv: "MI_GW_KEY" } }))`,
        `const lines: string[] = []`,
        `const cmd = "echo CF=$" + "{CLOUDFLARE_API_TOKEN:+LEAKED} GROQ=$" + "{GROQ_API_KEY:+LEAKED} GW=$" + "{MI_GW_KEY:+LEAKED} KEEP=$" + "{T14_KEEP} >&2; sleep 0.2"`,
        `await EngineClient.start({ command: ["sh", "-c", cmd], onStderr: (l) => lines.push(l), timeoutMs: 5000 }).catch(() => {})`,
        `console.log(lines.join("\\n"))`,
      ].join("\n"),
    )
    const env = { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: dir, CLOUDFLARE_API_TOKEN: "FAKE-CF-DNS-TOKEN-for-tests", GROQ_API_KEY: "fake-groq-key-123456", MI_GW_KEY: "fake-gw-key-123456", T14_KEEP: "kept" }
    const r = Bun.spawnSync([process.execPath, script], { cwd: dir, env })
    expect(r.stdout.toString().trim()).toBe("CF= GROQ= GW= KEEP=kept")
  })

  test("every spawn in src passes an explicit env (the default one can carry deleted variables)", () => {
    const srcDir = join(import.meta.dir, "..", "src")
    let calls = 0
    for (const f of new Bun.Glob("**/*.{ts,tsx}").scanSync(srcDir)) {
      const r = checkSpawnSource(readFileSync(join(srcDir, f), "utf8"))
      calls += r.calls
      expect({ f, problems: r.problems }).toEqual({ f, problems: [] })
    }
    expect(calls).toBeGreaterThanOrEqual(4)
  })

  test("the spawn checker flags undefined env, imported or aliased spawn and an env that is only in a comment", () => {
    const flagged = (src: string) => checkSpawnSource(src).problems.length
    expect(flagged('Bun.spawn(["true"], { env: undefined })')).toBe(1)
    expect(flagged('Bun.spawnSync(["true"], { cwd: "/", env : undefined })')).toBe(1)
    expect(flagged('import { spawn } from "bun"\nspawn(["true"], { env })')).toBeGreaterThanOrEqual(1)
    expect(flagged('import { spawnSync as run, file } from "bun"')).toBe(1)
    expect(flagged("const sp = Bun.spawn\nsp([\"true\"])")).toBe(1)
    expect(flagged("const { spawn } = Bun\nBun . spawnSync\n")).toBeGreaterThanOrEqual(1)
    expect(flagged('Bun.spawn(["true"], { cwd /* env */ })')).toBe(1)
    expect(flagged('Bun.spawn(["true"], { cwd: "/" }) // env: process.env')).toBe(1)
    expect(flagged('spawn(["true"], { cwd: "/" })')).toBe(1)
    expect(flagged('Bun.spawn(["true"])')).toBe(1)
    // los correctos pasan, tambi\én con par\éntesis anidados y varias l\íneas
    expect(checkSpawnSource('Bun.spawn(["true"], { env: inheritEnv(deny) })')).toEqual({ calls: 1, problems: [] })
    expect(checkSpawnSource('const p = Bun.spawnSync(\n  ["git", "rev-parse"],\n  { cwd, env: { ...e, A: "1" } },\n)')).toEqual({ calls: 1, problems: [] })
  })

  test("the bash tool never passes CLOUDFLARE_API_TOKEN or key variables (custom keyEnv via ctx.childEnvDeny) to the command", async () => {
    process.env.CLOUDFLARE_API_TOKEN = "FAKE-CF-DNS-TOKEN-for-tests"
    process.env.GROQ_API_KEY = "fake-groq-key-123456"
    process.env.MI_GW_KEY = "fake-gw-key-123456"
    process.env.T14_KEEP = "kept"
    try {
      const dir = tempDir()
      const base: ToolContext = { cwd: dir, signal: new AbortController().signal, maxOutputChars: 10000, bashTimeoutMs: 10000 }
      const cmd = "echo CF=${CLOUDFLARE_API_TOKEN:+LEAKED} GROQ=${GROQ_API_KEY:+LEAKED} GW=${MI_GW_KEY:+LEAKED} KEEP=$T14_KEEP"
      // sin ctx.childEnvDeny: el token y las llaves conocidas no pasan; la keyEnv propia sí (no se conoce)
      const r0 = await bash.run({ command: cmd }, base)
      expect(r0.output).toContain("CF= GROQ= GW=LEAKED KEEP=kept")
      // con la lista de la configuración (la que pone ToolRunner.toolCtx), tampoco la keyEnv propia
      const ctx = { ...base, childEnvDeny: childScrubNames(providers) }
      const r1 = await bash.run({ command: cmd }, ctx)
      expect(r1.output).toContain("CF= GROQ= GW= KEEP=kept")
      // opts.env no puede volver a ponerlas
      const r2 = await bash.run({ command: cmd }, ctx, { env: { CLOUDFLARE_API_TOKEN: "FAKE-CF-DNS-TOKEN-for-tests", GROQ_API_KEY: "x" } })
      expect(r2.output).not.toContain("LEAKED")
      // ToolRunner.toolCtx() lleva las keyEnv de config.providers
      const config = defaultConfig({ HOME: dir })
      config.providers["mi-gw"] = { kind: "openai-compatible", baseUrl: "https://gw.example/v1", keyEnv: "MI_GW_KEY", dataPolicy: "no-train", models: ["m"] }
      const runner = new ToolRunner({ cwd: dir, config, signal: new AbortController().signal, maxOutputChars: () => 1000 } as never)
      expect(runner.toolCtx().childEnvDeny).toEqual(expect.arrayContaining(["MI_GW_KEY", "CHIMP_MI_GW_API_KEY", "GROQ_API_KEY", "CLOUDFLARE_API_TOKEN"]))
    } finally {
      for (const n of ["CLOUDFLARE_API_TOKEN", "GROQ_API_KEY", "MI_GW_KEY", "T14_KEEP"]) delete process.env[n]
    }
  })

  test("redaction: known patterns and exact loaded values", () => {
    const k = fakeKey("sk-or-v1-", 64)
    const pem = "-----BEGIN OPENSSH PRIVATE KEY-----\nAAAA\n-----END OPENSSH PRIVATE KEY-----"
    const text = `a ${k} b ${fakeKey("nvapi-")} c ${fakeKey("ghp_", 36)} d AKIAABCDEFGHIJKLMNOP e ${pem} f my-own-secret-value g`
    const r = redactSecrets(text, ["my-own-secret-value"])
    expect(r.text).not.toContain(k)
    expect(r.text).toContain("[REDACTED:openrouter]")
    expect(r.text).toContain("[REDACTED:nvidia]")
    expect(r.text).toContain("[REDACTED:github]")
    expect(r.text).toContain("[REDACTED:aws]")
    expect(r.text).toContain("[REDACTED:private-key]")
    expect(r.text).toContain("[REDACTED:loaded-key]")
    expect(r.count).toBe(6)
    expect(redactSecrets("nothing here", []).count).toBe(0)
  })

  test("--set-key parses; the key is read without echo from a TTY", async () => {
    expect(parseArgs(["--set-key", "groq"]).setKey).toEqual({ provider: "groq", remove: false })
    expect(parseArgs(["--set-key", "groq", "--remove"]).setKey).toEqual({ provider: "groq", remove: true })
    expect(() => parseArgs(["--set-key"])).toThrow()
    const raw: boolean[] = []
    const out: string[] = []
    const input = Object.assign(
      (async function* () {
        yield new TextEncoder().encode("sk-")
        yield new TextEncoder().encode("abc\r")
      })(),
      { isTTY: true, setRawMode: (b: boolean) => raw.push(b) },
    )
    expect(await readSecretInput(input, (s) => out.push(s))).toBe("sk-abc")
    expect(raw).toEqual([true, false])
    expect(out.join("")).not.toContain("abc")
  })

  test("removeKey and setKey treat Object.prototype names as plain names (no prototype pollution)", () => {
    const path = join(tempDir(), "chimp", "secrets.json")
    setKey(path, "groq", "fake-groq-123456789")
    for (const n of ["__proto__", "toString", "hasOwnProperty"]) expect(() => removeKey(path, n)).toThrow("invalid provider name")
    // "constructor" es un nombre válido: solo cuenta si está en el archivo
    expect(removeKey(path, "constructor")).toBe(false)
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ groq: "fake-groq-123456789" })
    setKey(path, "constructor", "fake-ctor-123456")
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ groq: "fake-groq-123456789", constructor: "fake-ctor-123456" })
    expect(removeKey(path, "constructor")).toBe(true)
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ groq: "fake-groq-123456789" })
    // un "__proto__" en el archivo es una entrada más: no cambia el prototipo de nada ni se lee como llave
    writeFileSync(path, '{"__proto__": {"polluted": "yes"}, "groq": "g"}', { mode: 0o600 })
    const r = readSecretsFile(path)
    expect(r.kind === "ok" && Object.keys(r.data)).toEqual(["groq"])
    expect(({} as Record<string, unknown>).polluted).toBeUndefined()
    const loaded = Secrets.load({ env: {}, path, providers: { constructor: { keyEnv: "CTOR_KEY" } } as never })
    expect(loaded.secrets.get("constructor")).toBeUndefined()
    setKey(path, "nvidia", "fake-nv-123456789")
    expect(readFileSync(path, "utf8")).toContain('"__proto__"')
    expect(({} as Record<string, unknown>).polluted).toBeUndefined()
  })

  test("setKey and removeKey keep the entries they do not use (other types, multi-line values) verbatim", () => {
    const path = join(tempDir(), "secrets.json")
    writeFileSync(path, JSON.stringify({ groq: "fake-groq-123456789", note: 42, multi: "a\nb", nested: { x: [1, 2] } }), { mode: 0o600 })
    expect(readSecretsFile(path)).toEqual({ kind: "ok", data: { groq: "fake-groq-123456789" } })
    setKey(path, "nvidia", "fake-nv-123456789")
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ groq: "fake-groq-123456789", note: 42, multi: "a\nb", nested: { x: [1, 2] }, nvidia: "fake-nv-123456789" })
    expect(removeKey(path, "groq")).toBe(true)
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ note: 42, multi: "a\nb", nested: { x: [1, 2] }, nvidia: "fake-nv-123456789" })
    // una entrada inválida de un proveedor también se puede quitar
    expect(removeKey(path, "multi")).toBe(true)
    expect(Object.keys(JSON.parse(readFileSync(path, "utf8")))).toEqual(["note", "nested", "nvidia"])
  })

  test("secrets.json with group-write is refused as accessible by group/others", () => {
    const path = join(tempDir(), "secrets.json")
    writeFileSync(path, JSON.stringify({ groq: "g" }), { mode: 0o600 })
    chmodSync(path, 0o620)
    const r = readSecretsFile(path)
    const problem = r.kind === "refused" ? r.problem : ""
    expect(problem).toContain("accessible by group/others (mode 620)")
    expect(problem).not.toContain("readable by others")
  })

  test("secretsPath and configPath share the same folder under any HOME/XDG setting", () => {
    const envs: Record<string, string | undefined>[] = [
      { HOME: "/h" },
      { HOME: "/h", XDG_CONFIG_HOME: "/x" },
      { HOME: "/h", XDG_CONFIG_HOME: ".cfg" },
      { HOME: "/h", XDG_CONFIG_HOME: "" },
      { HOME: "/other/home", XDG_CONFIG_HOME: "/x/y/" },
      { HOME: "/h", XDG_DATA_HOME: "/d", XDG_CACHE_HOME: "/c" },
    ]
    for (const env of envs) {
      expect(dirname(secretsPath(env))).toBe(dirname(configPath(env)))
      expect(secretsPath(env)).toEndWith("/chimp/secrets.json")
    }
    expect(secretsPath({ HOME: "/h" })).toBe("/h/.config/chimp/secrets.json")
    expect(secretsPath({ HOME: "/h", XDG_CONFIG_HOME: "/x" })).toBe("/x/chimp/secrets.json")
    expect(secretsPath({ HOME: "/h", XDG_CONFIG_HOME: ".cfg" })).toBe("/h/.config/chimp/secrets.json")
  })

  test("--set-key refuses an unknown provider (a typo) and lists the known ones", () => {
    const cfg = defaultConfig({ HOME: tempDir() })
    expect(() => checkKnownProvider("groq", cfg.providers)).not.toThrow()
    expect(() => checkKnownProvider("grok", cfg.providers)).toThrow('unknown provider "grok" (known: openrouter, nvidia, gemini, groq, cloudflare, brave)')
    expect(() => checkKnownProvider("grok", cfg.providers)).toThrow('declared under "providers" in config.json first')
    expect(() => checkKnownProvider("constructor", cfg.providers)).toThrow("unknown provider")
    expect(() => checkKnownProvider("Bad Name", cfg.providers)).toThrow("invalid provider name")
    cfg.providers["mi-gw"] = { kind: "openai-compatible", baseUrl: "https://gw.example/v1", keyEnv: "MI_GW_KEY", dataPolicy: "no-train", models: ["m"] }
    expect(() => checkKnownProvider("mi-gw", cfg.providers)).not.toThrow()
  })

  test("readSecretInput: Ctrl+D ends input like EOF; an external SIGINT/SIGTERM/SIGHUP restores the terminal", async () => {
    const tty = (chunks: string[], raw: boolean[]) =>
      Object.assign(
        (async function* () {
          for (const c of chunks) yield new TextEncoder().encode(c)
        })(),
        { isTTY: true, setRawMode: (b: boolean) => raw.push(b) },
      )
    let raw: boolean[] = []
    expect(await readSecretInput(tty(["sk-ab", "c\u0004", "ignored\r"], raw), () => {})).toBe("sk-abc")
    expect(raw).toEqual([true, false])
    raw = []
    expect(await readSecretInput(tty(["\u0004"], raw), () => {})).toBe("")
    expect(raw).toEqual([true, false])
    for (const [sig, code] of [["SIGINT", 130], ["SIGTERM", 143], ["SIGHUP", 129]] as const) {
      const signals = new EventEmitter()
      const exits: number[] = []
      const r: boolean[] = []
      let release!: () => void
      const gate = new Promise<void>((res) => (release = res))
      const input = Object.assign(
        (async function* () {
          yield new TextEncoder().encode("sk-")
          await gate
          yield new TextEncoder().encode("abc\r")
        })(),
        { isTTY: true, setRawMode: (b: boolean) => r.push(b) },
      )
      const p = readSecretInput(input, () => {}, { signals, exit: (c) => exits.push(c) })
      await new Promise((res) => setTimeout(res, 10))
      expect(signals.listenerCount(sig)).toBe(1)
      signals.emit(sig)
      expect(r).toEqual([true, false])
      expect(exits).toEqual([code])
      release()
      await p
      expect(r).toEqual([true, false])
      expect(signals.listenerCount("SIGINT") + signals.listenerCount("SIGTERM") + signals.listenerCount("SIGHUP")).toBe(0)
    }
  })

  test("redaction: headers, query parameters, more key formats, short loaded values and truncated fragments", () => {
    const red = (t: string, v: string[] = []) => redactSecrets(t, v)
    // Authorization y x-api-key genéricos
    expect(red("Authorization: Bearer abcdefghijklmnop1234567890XYZ").text).toBe("Authorization: Bearer [REDACTED:authorization]")
    expect(red('-H "authorization: token abcd1234efgh5678"').text).toBe('-H "authorization: token [REDACTED:authorization]"')
    expect(red("Authorization: Bearer $OPENROUTER_API_KEY").count).toBe(0)
    expect(red("Authorization: required").count).toBe(0)
    expect(red("got Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.abc").text).toBe("got Bearer [REDACTED:bearer]")
    expect(red("x-api-key: zzzzzzzzzzzzzzzzzzzzzzzz").text).toBe("x-api-key: [REDACTED:api-key]")
    expect(red('{"apiKey": "k9k9k9k9k9k9k9k9k9"}').text).toBe('{"apiKey": "[REDACTED:api-key]"}')
    expect(red("GROQ_API_KEY=whatever1234567890abc").text).toBe("GROQ_API_KEY=[REDACTED:api-key]")
    // código: ni una variable de entorno ni una llamada
    expect(red("const apiKey = process.env.OPENROUTER_API_KEY").count).toBe(0)
    expect(red("api_key = get_api_key_from_environment()").count).toBe(0)
    // parámetros de una URL
    expect(red("https://x.example/v1/models?key=abcdefgh123&alt=json").text).toBe("https://x.example/v1/models?key=[REDACTED:url-key]&alt=json")
    expect(red("https://x.example/q?a=1&api_key=zzzzzzzzzz").text).toBe("https://x.example/q?a=1&api_key=[REDACTED:url-key]")
    expect(red("https://x.example/q?access_token=ya29.a0AfH6SMB").text).toBe("https://x.example/q?access_token=[REDACTED:url-key]")
    // formatos de llaves
    expect(red("sk-proj-" + "x".repeat(40)).text).toBe("[REDACTED:openai]")
    expect(red("sk-ant-api03-" + "x".repeat(40)).text).toBe("[REDACTED:anthropic]")
    expect(red("sk-" + "A1".repeat(24)).text).toBe("[REDACTED:openai]")
    for (const p of ["ghp_", "gho_", "ghu_", "ghs_", "ghr_"]) expect(red(`t ${p}${"x".repeat(36)} t`).text).toBe("t [REDACTED:github] t")
    expect(red("github_pat_" + "A".repeat(30)).text).toBe("[REDACTED:github]")
    expect(red("AIza" + "C".repeat(34) + "-").text).toBe("[REDACTED:google]")
    expect(red("AIza" + "C".repeat(34) + "_ end").text).toBe("[REDACTED:google] end")
    // valores cargados: completos desde 6 caracteres; más cortos no (palabras comunes)
    expect(red("https://x/y?key=short1", ["short1"]).text).toBe("https://x/y?key=[REDACTED:loaded-key]")
    expect(red("the cat sat", ["cat"]).count).toBe(0)
    expect(red("abcde abcdef", ["abcdef"]).text).toBe("abcde [REDACTED:loaded-key]")
    // pedazos truncados (12+ caracteres) del principio o del final de un valor cargado
    const key = "Q7" + "a1b2c3d4".repeat(8)
    expect(red("...output " + key.slice(0, 30) + "<cut>", [key]).text).toBe("...output [REDACTED:loaded-key]<cut>")
    expect(red("<cut>" + key.slice(-20) + " done", [key]).text).toBe("<cut>[REDACTED:loaded-key] done")
    expect(red("x " + key.slice(0, 11) + " y", [key]).count).toBe(0)
    const full = red(`a ${key} b ${key}`, [key])
    expect(full.text).toBe("a [REDACTED:loaded-key] b [REDACTED:loaded-key]")
    expect(full.count).toBe(2)
    // eficiencia: un texto grande con muchos valores no tarda
    const big = "lorem ipsum ".repeat(50000) + key
    const t0 = performance.now()
    expect(red(big, [key, ...Array.from({ length: 20 }, (_, i) => `value-${i}-` + "z".repeat(30))]).count).toBe(1)
    expect(performance.now() - t0).toBeLessThan(2000)
  })

  test("redaction: the newer Google key format AQ. + 40 or more characters, with a boundary before it", () => {
    const key = "AQ." + "Ab3_-x9Z".repeat(6) + "Qw"
    expect(key.length).toBe(53)
    // como llave suelta, entre comillas, en una URL y en lo que va al proveedor
    expect(redactSecrets(key, []).text).toBe("[REDACTED:google]")
    expect(redactSecrets(`{"gemini": "${key}"}`, []).text).toBe('{"gemini": "[REDACTED:google]"}')
    expect(redactSecrets(`GET /v1beta/models?key=${key}&alt=sse`, []).text).toContain("[REDACTED:")
    expect(redactSecrets(`GET /v1beta/models?key=${key}&alt=sse`, []).text).not.toContain(key.slice(3, 20))
    expect(redactSecrets(`token ${key}. next`, []).text).toBe("token [REDACTED:google]. next")
    expect(redactProviderKeys(`the key is ${key}`, []).text).toBe("the key is [REDACTED:google]")
    expect(redactSecrets("AQ." + "C".repeat(40), []).text).toBe("[REDACTED:google]")
    // texto normal: "FAQ.", un "AQ." corto, con espacio, o pegado a un identificador o a un punto anterior
    expect(redactSecrets("FAQ." + "x".repeat(60), []).count).toBe(0)
    expect(redactSecrets("See the FAQ. It answers this.", []).count).toBe(0)
    expect(redactSecrets("AQ." + "C".repeat(39), []).count).toBe(0)
    expect(redactSecrets("AQ. " + "C".repeat(60), []).count).toBe(0)
    expect(redactSecrets("_AQ." + "C".repeat(60), []).count).toBe(0)
    expect(redactSecrets("x.AQ." + "C".repeat(60), []).count).toBe(0)
    expect(redactProviderKeys("SAQ." + "z".repeat(50), []).count).toBe(0)
  })
})
