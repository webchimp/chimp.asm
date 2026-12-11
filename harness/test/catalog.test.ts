import { describe, expect, spyOn, test } from "bun:test"
import { mkdirSync, symlinkSync, utimesSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { cachedJson, Catalog, mergeInfo, parseModelsDev } from "../src/catalog/models-dev"
import { createEgress } from "../src/net/egress"
import { tempDir } from "./helpers"

const sample = {
  google: { id: "google", models: { "gemini-3.5-flash-lite": { id: "gemini-3.5-flash-lite", tool_call: true, reasoning: true, modalities: { input: ["text", "image"] }, limit: { context: 1048576, output: 65536 } } } },
  groq: { id: "groq", models: { "openai/gpt-oss-120b": { id: "openai/gpt-oss-120b", tool_call: true, limit: { context: 131072, output: 32768 }, status: "deprecated" } } },
  other: { id: "other", models: { x: { id: "x" } } },
}

describe("catalog", () => {
  test("parse: only the chimp providers, capabilities and deprecation", () => {
    const c = parseModelsDev(sample)
    expect(Object.keys(c).sort()).toEqual(["gemini", "groq"])
    expect(c.gemini!["gemini-3.5-flash-lite"]).toEqual({ id: "gemini-3.5-flash-lite", tools: true, reasoning: true, vision: true, context: 1048576, maxOutput: 65536 })
    expect(c.groq!["openai/gpt-oss-120b"]).toMatchObject({ vision: false, deprecated: true })
  })

  test("the bundled copy works without network; in local nothing is downloaded", async () => {
    const dir = tempDir()
    const bundled = join(dir, "models.json")
    writeFileSync(bundled, JSON.stringify({ source: "https://models.dev/api.json", providers: parseModelsDev(sample) }))
    const spy = spyOn(globalThis, "fetch")
    const cat = new Catalog({ bundledPath: bundled, cachePath: join(dir, "cache.json"), level: () => "local", egress: createEgress({ level: () => "local", consent: async () => true, secretValues: () => [], webInLocal: false }) })
    expect(cat.load()).toBe("bundled")
    expect(await cat.refresh()).toBe("skipped-local")
    expect(spy).toHaveBeenCalledTimes(0)
    expect(cat.info("gemini", "gemini-3.5-flash-lite")?.vision).toBe(true)
    spy.mockRestore()
  })

  test("the bundled copy has none of the dead free models (gone from OpenRouter's /models on 10 Dec)", async () => {
    const bundled = JSON.parse(await Bun.file(join(import.meta.dir, "..", "assets", "models.json")).text())
    const ids = Object.keys(bundled.providers.openrouter)
    for (const dead of ["particle-ai/particle-1:free", "baidu/ernie-5.5-flash-preview:free", "recursive/flint-v1.0:free"]) expect(ids).not.toContain(dead)
    // los de pago del mismo nombre siguen en /models
    expect(ids).toContain("particle-ai/particle-1")
  })

  test("the cache expires after 24 h", async () => {
    const dir = tempDir()
    const cachePath = join(dir, "cache.json")
    writeFileSync(join(dir, "b.json"), JSON.stringify({ providers: {} }))
    writeFileSync(cachePath, JSON.stringify(sample))
    const now = Date.now()
    const old = new Date(now - 25 * 3600_000)
    utimesSync(cachePath, old, old)
    let fetched = 0
    const egress = (async () => {
      fetched++
      return Response.json(sample)
    }) as never
    const cat = new Catalog({ bundledPath: join(dir, "b.json"), cachePath, level: () => "any", egress, now: () => now })
    expect(await cat.refresh()).toBe("network")
    expect(fetched).toBe(1)
    expect(await cat.refresh()).toBe("fresh-cache")
  })

  test("merge: the provider's own context wins; no vision data means no vision", () => {
    expect(mergeInfo({ id: "m", context: 200000 }, { context: 1000000, vision: true, tools: true }, "m")).toMatchObject({ context: 200000, vision: true, tools: true })
    expect(mergeInfo(undefined, { context: 5 }, "m")).toMatchObject({ vision: false, tools: false, context: 5 })
  })

  test("cachedJson keeps /models for 6 hours", async () => {
    const p = join(tempDir(), "or.json")
    let n = 0
    const f = async () => ({ n: ++n })
    const t = Date.now()
    expect(await cachedJson(p, 6 * 3600_000, t, f)).toEqual({ n: 1 })
    expect(await cachedJson(p, 6 * 3600_000, t + 3600_000, f)).toEqual({ n: 1 })
    expect(await cachedJson(p, 6 * 3600_000, t + 7 * 3600_000, f)).toEqual({ n: 2 })
  })

  test("merge: no context anywhere stays undefined", () => {
    expect("context" in mergeInfo(undefined, undefined, "m")).toBe(false)
    expect(mergeInfo({ id: "m" }, { maxOutput: 100 }, "m").maxOutput).toBe(100)
  })

  test("untrusted JSON: poisoned keys, junk, oversize and symlinked caches are ignored", async () => {
    const poisoned = JSON.parse('{"google":{"models":{"__proto__":{"id":"p","tool_call":true},"ok":{"tool_call":true,"limit":{"context":-5,"output":"x"}}}}}')
    const c = parseModelsDev(poisoned)
    expect(Object.keys(c.gemini!)).toEqual(["ok"])
    expect(c.gemini!.ok).toEqual({ id: "ok", tools: true, reasoning: false, vision: false })
    expect(({} as Record<string, unknown>).tools).toBeUndefined()
    expect(Object.keys(parseModelsDev("junk"))).toEqual([])
    const dir = tempDir()
    const real = join(dir, "real.json")
    writeFileSync(real, JSON.stringify(sample))
    const link = join(dir, "link.json")
    symlinkSync(real, link)
    writeFileSync(join(dir, "b.json"), JSON.stringify({ providers: { groq: { m: { tools: true, context: 7 } } } }))
    const cat = new Catalog({ bundledPath: join(dir, "b.json"), cachePath: link, level: () => "any" })
    expect(cat.load()).toBe("bundled")
    expect(cat.info("groq", "m")).toMatchObject({ tools: true, context: 7 })
    expect(cat.info("groq", "__proto__")).toBeUndefined()
    const big = join(dir, "big.json")
    writeFileSync(big, "x".repeat(9 * 1024 * 1024))
    expect(new Catalog({ bundledPath: join(dir, "b.json"), cachePath: big, level: () => "any" }).load()).toBe("bundled")
    // cachedJson: una caché corrupta se vuelve a bajar
    mkdirSync(join(dir, "sub"))
    const bad = join(dir, "sub", "bad.json")
    writeFileSync(bad, "{not json")
    expect(await cachedJson(bad, 3600_000, Date.now(), async () => ({ a: 1 }))).toEqual({ a: 1 })
  })
})
