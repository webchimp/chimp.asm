import { describe, expect, test } from "bun:test"
import { chmodSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { parseArgs } from "../src/cli"
import { allKeyEnvNames, readSecretInput, readSecretsFile, redactSecrets, removeKey, scrubEnv, Secrets, setKey } from "../src/secrets"
import { tempDir } from "./helpers"

const fakeKey = (prefix: string, n = 48) => prefix + Array.from({ length: n }, (_, i) => "abcdef0123456789"[(i * 7) % 16]).join("")
const providers = { openrouter: {}, nvidia: {}, gemini: {}, groq: {}, cloudflare: {}, "mi-gw": { keyEnv: "MI_GW_KEY" } }

/** Un entorno que lanza si alguien lee CLOUDFLARE_API_TOKEN (el token de DNS del usuario). */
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

  test("scrubEnv removes every key variable but never CLOUDFLARE_API_TOKEN", () => {
    const env: Record<string, string | undefined> = { OPENROUTER_API_KEY: "a", CHIMP_GROQ_API_KEY: "b", MI_GW_KEY: "c", CLOUDFLARE_API_TOKEN: "dns", PATH: "/bin" }
    const names = allKeyEnvNames(providers)
    expect(names).not.toContain("CLOUDFLARE_API_TOKEN")
    scrubEnv(env, names)
    expect(env).toEqual({ CLOUDFLARE_API_TOKEN: "dns", PATH: "/bin" })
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
})
