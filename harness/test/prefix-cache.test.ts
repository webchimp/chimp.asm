import { execFileSync } from "node:child_process"
import { afterEach, describe, expect, test } from "bun:test"
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import type { PrefixStore } from "../src/agent/agent"
import { envNote, systemPrompt } from "../src/agent/prompt"
import { prefixLine } from "../src/cli"
import { cacheDir, ConfigError, defaultConfig, loadConfig } from "../src/config"
import { cacheStats, engineHasher, evictDir, PrefixCache } from "../src/engine/prefix-cache"
import { prefillBar } from "../src/ui/components/Splash"
import { statusLabel } from "../src/ui/components/StatusRow"
import { initialState, reduce } from "../src/ui/state"
import { checkKv, makeAgent, reply, type AgentRig } from "./agent-helpers"
import { tempDir } from "./helpers"

let rigs: AgentRig[] = []
async function rig(o: Parameters<typeof makeAgent>[0]) {
  const r = await makeAgent(o)
  rigs.push(r)
  return r
}
afterEach(async () => {
  for (const r of rigs) await r.engine.quit()
  rigs = []
})

const sys = systemPrompt()
const cache = (dir: string) => new PrefixCache({ dir, maxBytes: 1 << 30, engineId: "fake-engine" })
const lines = (r: AgentRig) => readFileSync(r.log, "utf8").split("\n")
const kvcs = (dir: string) => readdirSync(dir).filter((f) => f.endsWith(".kvc"))
const notices = (r: AgentRig) => r.events.flatMap((e) => (e.type === "notice" ? [e.text] : []))

describe("prefix cache with the fake engine", () => {
  test("miss: MFEED + SAVE + file; hit: LOAD, no MFEED of the preamble, cache == template", async () => {
    const dir = join(tempDir(), "prefix")
    const a = await rig({ responses: [], system: sys, modelId: "5", prefixCache: cache(dir) })
    expect(a.feeds[0]!.startsWith("<|im_start|>system\n")).toBe(true)
    expect(lines(a).some((l) => /^SAVE \d+ \d+$/.test(l))).toBe(true)
    expect(kvcs(dir).length).toBe(1)
    expect(statSync(dir).mode & 0o777).toBe(0o700)
    expect(notices(a).some((t) => /^System prompt read in .*saved to the prefix cache\.$/.test(t))).toBe(true)
    const b = await rig({ responses: [reply({ think: "Greet.", text: "Hi." })], system: sys, modelId: "5", prefixCache: cache(dir) })
    expect(b.feeds).toEqual([])
    expect(lines(b).some((l) => /^LOAD \d+$/.test(l))).toBe(true)
    expect(b.engine.pos).toBe(a.engine.pos)
    expect(await b.dump()).toBe(b.templateForNext())
    await checkKv(b.agent)
    expect(notices(b).some((t) => /^System prompt loaded from the prefix cache \(\d+ tokens in \d+\.\d s\)\.$/.test(t))).toBe(true)
    expect(await b.agent.send("hello")).toBe("done")
    expect(await b.dump()).toBe(b.template())
  })

  test("the same entry serves another project and day (the note is in the first question)", async () => {
    const dir = join(tempDir(), "prefix")
    const env = (cwd: string) => envNote({ cwd, date: "2026-11-30", platform: "linux (x64)", gitRepo: true })
    await rig({ responses: [], system: sys, modelId: "5", prefixCache: cache(dir), envNote: env("/a") })
    const b = await rig({ responses: [], system: sys, modelId: "5", prefixCache: cache(dir), envNote: env("/b") })
    expect(b.feeds).toEqual([])
    expect(kvcs(dir).length).toBe(1)
  })

  for (const [name, body] of [
    ["other ids", JSON.stringify({ fake: "chimp-kvc", version: 1, model: "5", kvfmt: "1", ids: [1, 2, 3] })],
    ["ERR MODEL", JSON.stringify({ fake: "chimp-kvc", version: 1, model: "999", kvfmt: "1", ids: [1] })],
    ["ERR FORMAT", "garbage"],
  ] as const) {
    test(`${name}: RESET, MFEED and a fresh file`, async () => {
      const dir = join(tempDir(), "prefix")
      const a = await rig({ responses: [], system: sys, modelId: "5", prefixCache: cache(dir) })
      const file = join(dir, kvcs(dir)[0]!)
      const good = readFileSync(file, "utf8")
      writeFileSync(file, body)
      const b = await rig({ responses: [], system: sys, modelId: "5", prefixCache: cache(dir) })
      const log = lines(b)
      const iLoad = log.findIndex((l) => l.startsWith("LOAD "))
      expect(iLoad).toBeGreaterThanOrEqual(0)
      expect(log.slice(iLoad).some((l) => l === "RESET")).toBe(true)
      expect(b.feeds[0]!.startsWith("<|im_start|>system\n")).toBe(true)
      expect(readFileSync(file, "utf8")).toBe(good)
      expect(await b.dump()).toBe(b.templateForNext())
      expect(a.engine.pos).toBe(b.engine.pos)
    })
  }

  test("ERR IO (the entry is a directory): read normally, SAVE fails quietly", async () => {
    const dir = join(tempDir(), "prefix")
    const a = await rig({ responses: [], system: sys, modelId: "5", prefixCache: cache(dir) })
    const file = join(dir, kvcs(dir)[0]!)
    rmSync(file, { force: true })
    mkdirSync(file)
    const b = await rig({ responses: ["Ok."], system: sys, modelId: "5", prefixCache: cache(dir) })
    expect(b.feeds[0]!.startsWith("<|im_start|>system\n")).toBe(true)
    expect(notices(b).some((t) => /^System prompt read in [^;]*\.$/.test(t))).toBe(true)
    expect(await b.agent.send("hi")).toBe("done")
    expect(a.engine.pos).toBeGreaterThan(0)
  })

  test("an engine without model= in INFO: no cache at all", async () => {
    const dir = join(tempDir(), "prefix")
    const a = await rig({ responses: [], system: sys, prefixCache: cache(dir) })
    expect(lines(a).some((l) => l.startsWith("SAVE") || l.startsWith("LOAD"))).toBe(false)
    expect(existsSync(dir) ? kvcs(dir).length : 0).toBe(0)
  })

  test("/compact reads the system prompt from the cache", async () => {
    const dir = join(tempDir(), "prefix")
    const a = await rig({ responses: ["One.", "Summary."], system: sys, modelId: "5", prefixCache: cache(dir) })
    expect(await a.agent.send("q")).toBe("done")
    await a.agent.compact()
    expect(lines(a).some((l) => /^LOAD \d+$/.test(l))).toBe(true)
    expect(await a.dump()).toBe(a.templateForNext())
    await checkKv(a.agent)
    // el aviso del tiempo es solo del arranque y /clear, no de una compactación
    expect(notices(a).filter((t) => t.startsWith("System prompt ")).length).toBe(1)
  })

  test("two agents saving the same key at once leave one valid file", async () => {
    const dir = join(tempDir(), "prefix")
    const [a, b] = await Promise.all([
      rig({ responses: [], system: sys, modelId: "5", prefixCache: cache(dir) }),
      rig({ responses: [], system: sys, modelId: "5", prefixCache: cache(dir) }),
    ])
    expect(readdirSync(dir)).toEqual(kvcs(dir))
    expect(kvcs(dir).length).toBe(1)
    expect(JSON.parse(readFileSync(join(dir, kvcs(dir)[0]!), "utf8")).ids.length).toBe(a.engine.pos)
    expect(b.engine.pos).toBe(a.engine.pos)
  })

  test("a binary .kvc for another model is never sent to LOAD; a looser directory is closed to 0700", async () => {
    const dir = join(tempDir(), "prefix")
    await rig({ responses: [], system: sys, modelId: "5", prefixCache: cache(dir) })
    const file = join(dir, kvcs(dir)[0]!)
    const good = readFileSync(file, "utf8")
    // encabezado del .kvc real (spec del prefill §10.3): CKVC, versión 1, modelo 6 (el motor es el 5), kvfmt 1
    const h = Buffer.alloc(4096)
    h.write("CKVC", 0, "latin1")
    h.writeUInt32LE(1, 4)
    h.writeBigUInt64LE(6n, 8)
    h.writeUInt32LE(1, 24)
    writeFileSync(file, h)
    chmodSync(dir, 0o755)
    const b = await rig({ responses: [], system: sys, modelId: "5", prefixCache: cache(dir) })
    expect(lines(b).some((l) => l.startsWith("LOAD "))).toBe(false)
    expect(b.feeds[0]!.startsWith("<|im_start|>system\n")).toBe(true)
    expect(notices(b).some((t) => /^The prefix cache entry could not be used \(.*another model.*\); reading the system prompt instead\.$/.test(t))).toBe(true)
    expect(readFileSync(file, "utf8")).toBe(good)
    expect(statSync(dir).mode & 0o777).toBe(0o700)
    expect(await b.dump()).toBe(b.templateForNext())
  })

  test("a store that throws never breaks startup: notice, MFEED, cache == template", async () => {
    const broken: PrefixStore = {
      load: async () => {
        throw new Error("disk on fire")
      },
      save: async () => {
        throw new Error("still on fire")
      },
    }
    const a = await rig({ responses: [reply({ think: "Greet.", text: "Ok." })], system: sys, modelId: "5", prefixCache: broken })
    expect(a.feeds[0]!.startsWith("<|im_start|>system\n")).toBe(true)
    expect(notices(a)).toContain("The prefix cache failed (disk on fire); reading the system prompt instead.")
    expect(notices(a).some((t) => /^System prompt read in [^;]*\.$/.test(t))).toBe(true)
    expect(await a.dump()).toBe(a.templateForNext())
    expect(await a.agent.send("hi")).toBe("done")
    expect(await a.dump()).toBe(a.template())
  })

  test("a hit marks the reading as cached (the splash says it loads from the cache); a miss does not", async () => {
    const dir = join(tempDir(), "prefix")
    const progress = (r: AgentRig) => r.events.flatMap((e) => (e.type === "prefill-progress" ? [e] : []))
    const a = await rig({ responses: [], system: sys, modelId: "5", prefixCache: cache(dir) })
    expect(progress(a).some((e) => e.cached)).toBe(false)
    const b = await rig({ responses: [], system: sys, modelId: "5", prefixCache: cache(dir) })
    const p = progress(b)
    expect(p.some((e) => e.cached && e.done === 0)).toBe(true)
    expect(p.at(-1)).toEqual({ type: "prefill-progress", done: b.engine.pos, total: b.engine.pos, cached: true, cachedTokens: b.engine.pos })
    // la UI: el splash y la fila de estado
    let s = reduce(initialState({ cwd: "/", model: "m", theme: "tokyo-night", think: true, expectedLoadMs: 0 }), { type: "loaded", ms: 1 })
    s = reduce(s, p.find((e) => e.cached)!)
    expect(s.loading.prefill?.cached).toBe(true)
    expect(prefillBar(s.loading.prefill, Date.now()).caption).toBe(`loading the system prompt from cache · ${b.engine.pos.toLocaleString("en-US")} tokens`)
    expect(statusLabel("reading", true, { done: 0, total: 1361, startedAt: 0, at: 0, cached: true, cachedTokens: 1361 })).toBe("loading the system prompt from cache · 1,361 tokens")
  })

  test("after /resume the cached event carries the system prompt's tokens, not the whole re-read", async () => {
    const dir = join(tempDir(), "prefix")
    await rig({ responses: [], system: sys, modelId: "5", prefixCache: cache(dir) })
    const b = await rig({ responses: [reply({ think: "Greet.", text: "Hi." })], system: sys, modelId: "5", prefixCache: cache(dir) })
    const preamble = b.engine.pos
    expect(await b.agent.send("hello")).toBe("done")
    b.events.length = 0
    await b.agent.restore(b.agent.messages)
    const cached = b.events.flatMap((e) => (e.type === "prefill-progress" && e.cached ? [e] : []))
    expect(cached.length).toBeGreaterThan(0)
    for (const e of cached) {
      expect(e.cachedTokens).toBe(preamble)
      expect(e.total).toBeGreaterThan(preamble)
    }
    let s = reduce(initialState({ cwd: "/", model: "m", theme: "tokyo-night", think: true, expectedLoadMs: 0 }), { type: "loaded", ms: 1 })
    s = reduce(s, cached[0]!)
    expect(prefillBar(s.loading.prefill, Date.now()).caption).toBe(`loading the system prompt from cache · ${preamble.toLocaleString("en-US")} tokens`)
    expect(statusLabel("reading", true, { done: 0, total: 9000, startedAt: 0, at: 0, cached: true })).toBe("loading the system prompt from cache")
  })

  test("a FIFO named like the entry does not freeze startup", async () => {
    const dir = join(tempDir(), "prefix")
    await rig({ responses: [], system: sys, modelId: "5", prefixCache: cache(dir) })
    const file = join(dir, kvcs(dir)[0]!)
    rmSync(file)
    execFileSync("mkfifo", [file])
    const b = await Promise.race([
      rig({ responses: [], system: sys, modelId: "5", prefixCache: cache(dir) }),
      new Promise<never>((_, no) => setTimeout(() => no(new Error("startup froze on the FIFO")), 8000)),
    ])
    expect(b.feeds[0]!.startsWith("<|im_start|>system\n")).toBe(true)
    expect(notices(b).some((t) => /could not be used \(it is not a regular file\)/.test(t))).toBe(true)
    expect(statSync(file).isFile()).toBe(true)
  })

  test("an entry larger than the limit is not kept and the notice does not say saved", async () => {
    const dir = join(tempDir(), "prefix")
    const old = `${"0".repeat(64)}.kvc`
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    writeFileSync(join(dir, old), "x")
    const small = () => new PrefixCache({ dir, maxBytes: 1, engineId: "fake-engine" })
    const a = await rig({ responses: [], system: sys, modelId: "5", prefixCache: small() })
    expect(kvcs(dir)).toEqual([old])
    expect(notices(a).some((t) => /^System prompt read in [^;]*\.$/.test(t))).toBe(true)
    expect(notices(a).some((t) => /^prefix cache disabled: the entry is \d+ bytes, over the 1 byte limit/.test(t))).toBe(true)
    expect(await small().save(a.engine, sys)).toBe(false)
  })

  test("the engine hash is taken per launched engine: a rebuilt binary gives another key", async () => {
    const bin = join(tempDir(), "engine")
    writeFileSync(bin, "one")
    const h = engineHasher(bin)
    const first = h()
    expect(h()).toBe(first)
    writeFileSync(bin, "three")
    expect(h()).not.toBe(first)
    let n = 0
    const dir = join(tempDir(), "prefix")
    const pc = new PrefixCache({ dir, maxBytes: 1 << 30, engineId: () => `engine-${++n}` })
    const a = await rig({ responses: [], system: sys, modelId: "5", prefixCache: pc })
    const b = await rig({ responses: [], system: sys, modelId: "5", prefixCache: pc })
    // dos motores lanzados, dos hashes: no comparten entrada
    expect(n).toBe(2)
    expect(kvcs(dir).length).toBe(2)
    expect(b.feeds[0]!.startsWith("<|im_start|>system\n")).toBe(true)
    expect(a.engine.pos).toBe(b.engine.pos)
  })

  test("a cache directory that is a file: one 'prefix cache disabled' notice, the log, and chimp --doctor says so", async () => {
    const dir = join(tempDir(), "prefix")
    writeFileSync(dir, "not a directory")
    const logged: string[] = []
    const pc = new PrefixCache({ dir, maxBytes: 1 << 30, engineId: "fake-engine", log: (l) => logged.push(l) })
    const a = await rig({ responses: [reply({ think: "Greet.", text: "Hi." })], system: sys, modelId: "5", prefixCache: pc })
    expect(notices(a).filter((t) => /^prefix cache disabled: .* is not a directory$/.test(t)).length).toBe(1)
    expect(logged.some((l) => /is not a directory/.test(l))).toBe(true)
    expect(await a.agent.send("hi")).toBe("done")
    expect(notices(a).filter((t) => t.startsWith("prefix cache disabled")).length).toBe(1)
    expect(prefixLine(defaultConfig({ HOME: dir }), dir)).toBe(`  prefix    ${dir} (DISABLED: ${dir} is not a directory)`)
  })
})

describe("prefix cache pieces", () => {
  test("key depends on the engine, model, kvfmt and text only", () => {
    const p = new PrefixCache({ dir: "/c", maxBytes: 1, engineId: "e1" })
    const q = new PrefixCache({ dir: "/d", maxBytes: 9, engineId: "e1" })
    const id = { model: "7", kvfmt: "1" }
    expect(p.key(id, "x")).toBe(q.key(id, "x"))
    expect(p.key(id, "x")).toMatch(/^[0-9a-f]{64}$/)
    expect(p.key(id, "y")).not.toBe(p.key(id, "x"))
    expect(p.key({ model: "8", kvfmt: "1" }, "x")).not.toBe(p.key(id, "x"))
    expect(p.key({ model: "7", kvfmt: "2" }, "x")).not.toBe(p.key(id, "x"))
    expect(new PrefixCache({ dir: "/c", maxBytes: 1, engineId: "e2" }).key(id, "x")).not.toBe(p.key(id, "x"))
    expect(p.pathFor("ab")).toBe("/c/ab.kvc")
  })

  test("evictDir: oldest entries first until under the limit; temporaries older than an hour", () => {
    const dir = tempDir()
    const now = Date.now()
    const put = (name: string, bytes: number, ageS: number) => {
      writeFileSync(join(dir, name), Buffer.alloc(bytes))
      const t = new Date(now - ageS * 1000)
      utimesSync(join(dir, name), t, t)
    }
    put("a.kvc", 400, 30)
    put("b.kvc", 400, 20)
    put("c.kvc", 400, 10)
    put("d.kvc.tmp123", 50, 7200)
    put("e.kvc.tmp124", 50, 60)
    put("notes.txt", 999, 99999)
    const gone = evictDir(dir, 900, now).map((p) => p.slice(dir.length + 1)).sort()
    expect(gone).toEqual(["a.kvc", "d.kvc.tmp123"])
    expect(readdirSync(dir).sort()).toEqual(["b.kvc", "c.kvc", "e.kvc.tmp124", "notes.txt"])
    expect(cacheStats(dir)).toEqual({ entries: 2, bytes: 800 })
  })

  test("configuration keys and the cache directory", () => {
    const dir = tempDir()
    const cfg = join(dir, "config.json")
    for (const bad of [{ prefixCacheMaxMB: 100 }, { prefixCacheMaxMB: 70000 }, { prefixCacheMaxMB: 1.5 }, { prefixCache: "yes" }]) {
      writeFileSync(cfg, JSON.stringify(bad))
      expect(() => loadConfig(cfg, { HOME: dir })).toThrow(ConfigError)
    }
    writeFileSync(cfg, JSON.stringify({ prefixCache: false, prefixCacheMaxMB: 512 }))
    expect(loadConfig(cfg, { HOME: dir })).toMatchObject({ prefixCache: false, prefixCacheMaxMB: 512 })
    expect(defaultConfig({ HOME: dir })).toMatchObject({ prefixCache: true, prefixCacheMaxMB: 2048 })
    expect(cacheDir({ HOME: "/h" })).toBe("/h/.cache/chimp/prefix")
    expect(cacheDir({ HOME: "/h", XDG_CACHE_HOME: "rel" })).toBe("/h/.cache/chimp/prefix")
    expect(cacheDir({ HOME: "/h", XDG_CACHE_HOME: "/x" })).toBe("/x/chimp/prefix")
    expect(prefixLine({ ...defaultConfig({ HOME: dir }), prefixCache: false }, "/x")).toBe("  prefix    /x (off)")
    expect(prefixLine(defaultConfig({ HOME: dir }), join(dir, "none"))).toBe(`  prefix    ${join(dir, "none")} (0 entries, 0 MB of 2048 MB)`)
  })
})
