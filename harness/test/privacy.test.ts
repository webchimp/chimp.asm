import { describe, expect, test } from "bun:test"
import { mkdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { ConsentStore, consentPath, globToRegExp, harden, matchProject, providersAllowed, readRepoLevel, resolvePrivacy } from "../src/privacy"
import { tempDir } from "./helpers"

describe("privacy levels", () => {
  test("globs and the longest matching pattern", () => {
    expect(globToRegExp("/mnt/d/Work/**").test("/mnt/d/Work/cliente/app")).toBe(true)
    expect(globToRegExp("/mnt/d/Work/**").test("/mnt/d/Work")).toBe(true)
    expect(globToRegExp("/mnt/d/Work/*").test("/mnt/d/Work/a/b")).toBe(false)
    const projects = { "/mnt/d/Work/**": "local" as const, "/mnt/d/Work/llm-asm-moe": "any" as const }
    expect(matchProject(projects, "/mnt/d/Work/llm-asm-moe")).toEqual({ pattern: "/mnt/d/Work/llm-asm-moe", level: "any" })
    expect(matchProject(projects, "/mnt/d/Work/client-site")).toEqual({ pattern: "/mnt/d/Work/**", level: "local" })
    expect(matchProject(projects, "/home/x")).toBeNull()
  })

  test("a repository file can only harden the level", () => {
    const p = tempDir()
    mkdirSync(join(p, ".chimp"))
    writeFileSync(join(p, ".chimp", "config.json"), JSON.stringify({ privacy: "any" }))
    expect(readRepoLevel(p)).toBe("any")
    expect(resolvePrivacy({ default: "ask", projects: { [p]: "no-train" } }, p)).toMatchObject({ level: "no-train" })
    writeFileSync(join(p, ".chimp", "config.json"), JSON.stringify({ privacy: "local" }))
    expect(resolvePrivacy({ default: "ask", projects: { [p]: "any" } }, p)).toMatchObject({ level: "local", source: expect.stringContaining(".chimp/config.json") })
    expect(resolvePrivacy({ default: "ask", projects: {} }, p)).toMatchObject({ level: "local" })
    writeFileSync(join(p, ".chimp", "config.json"), "{ broken")
    expect(readRepoLevel(p)).toBeNull()
    expect(resolvePrivacy({ default: "ask", projects: {} }, p)).toEqual({ level: "ask", source: "privacy.default" })
    expect(resolvePrivacy({ default: "no-train", projects: {} }, tempDir())).toEqual({ level: "no-train", source: "privacy.default" })
    expect(harden("any", "no-train")).toBe("no-train")
    expect(harden("local", "any")).toBe("local")
  })

  test("the untrusted repository file is never followed through links or read when oversized", () => {
    const outside = tempDir()
    writeFileSync(join(outside, "real.json"), JSON.stringify({ privacy: "local" }))
    const p = tempDir()
    mkdirSync(join(p, ".chimp"))
    symlinkSync(join(outside, "real.json"), join(p, ".chimp", "config.json"))
    expect(readRepoLevel(p)).toBeNull()
    const q = tempDir()
    symlinkSync(outside, join(q, ".chimp"))
    writeFileSync(join(outside, "config.json"), JSON.stringify({ privacy: "local" }))
    expect(readRepoLevel(q)).toBeNull()
    const r = tempDir()
    mkdirSync(join(r, ".chimp"))
    writeFileSync(join(r, ".chimp", "config.json"), JSON.stringify({ privacy: "local", pad: "x".repeat(70000) }))
    expect(readRepoLevel(r)).toBeNull()
    writeFileSync(join(r, ".chimp", "config.json"), JSON.stringify({ privacy: "bogus" }))
    expect(readRepoLevel(r)).toBeNull()
    expect(readRepoLevel(join(r, "missing"))).toBeNull()
  })

  test("who can see the data at each level", () => {
    expect(providersAllowed("local")).toEqual([])
    expect(providersAllowed("no-train")).toEqual(["groq", "cloudflare", "openrouter (data_collection: deny)"])
    expect(providersAllowed("any")).toEqual(["groq", "cloudflare", "openrouter", "nvidia", "gemini"])
  })

  test("consent is stored privately and read back", () => {
    const path = join(tempDir(), "chimp", "consent.json")
    const c = new ConsentStore(path)
    expect(c.get("nvidia")).toBeUndefined()
    c.set("nvidia", true)
    c.set("gemini", false)
    expect(new ConsentStore(path).all()).toEqual({ nvidia: true, gemini: false })
    expect(statSync(path).mode & 0o777).toBe(0o600)
    expect(JSON.parse(readFileSync(path, "utf8")).nvidia.consent).toBe(true)
  })

  test("the consent path follows XDG (absolute only)", () => {
    expect(consentPath({ HOME: "/h" })).toBe("/h/.config/chimp/consent.json")
    expect(consentPath({ HOME: "/h", XDG_CONFIG_HOME: "/x" })).toBe("/x/chimp/consent.json")
    expect(consentPath({ HOME: "/h", XDG_CONFIG_HOME: "rel" })).toBe("/h/.config/chimp/consent.json")
  })
})
