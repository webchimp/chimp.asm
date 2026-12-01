import { describe, expect, test } from "bun:test"
import { chmodSync, mkdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { openrouterProfile, nextUtcMidnight as orMidnight } from "../src/providers/profiles/openrouter"
import { Limiter } from "../src/router/limiter"
import { dailyResetAt, nextPacificMidnight, nextUtcMidnight } from "../src/router/resets"
import { ROUTER_STATE_MAX_BYTES, RouterState, routerStatePath } from "../src/router/state"
import { tempDir } from "./helpers"

describe("router state", () => {
  test("error classes become states; cooldown and exhausted expire", () => {
    let now = Date.UTC(2026, 10, 30, 12, 0, 0)
    const st = new RouterState({ path: null, now: () => now })
    expect(st.get("nvidia:a")).toEqual({ kind: "unknown" })
    expect(st.applyError("nvidia:a", "nvidia", { kind: "minute", retryAfterMs: 30000 })).toEqual({ kind: "cooldown", until: now + 30000 })
    expect(st.applyError("gemini:b", "gemini", { kind: "daily" })).toEqual({ kind: "exhausted", until: nextPacificMidnight(now) })
    expect(st.applyError("groq:c", "groq", { kind: "auth" })).toEqual({ kind: "disabled", reason: "auth" })
    expect(st.applyError("or:d", "openrouter", { kind: "catalog" })).toEqual({ kind: "disabled", reason: "catalog" })
    expect(st.applyError("or:e", "openrouter", { kind: "transient" })).toEqual({ kind: "unknown" })
    now += 31000
    expect(st.get("nvidia:a")).toEqual({ kind: "ok" })
    st.recordSuccess("nvidia:a", { ttftMs: 800, ms: 4000, completion: 200, prompt: 1000 })
    expect(st.get("nvidia:a")).toEqual({ kind: "ok" })
    expect(st.telemetry("nvidia:a")).toMatchObject({ ok: 1, fail: 0, dayRequests: 1 })
  })

  test("a daily exhaustion survives a restart; session-only disables do not", () => {
    const path = join(tempDir(), "router.json")
    const now = Date.UTC(2026, 10, 30, 12, 0, 0)
    const a = new RouterState({ path, now: () => now })
    a.applyError("gemini:hydrogen", "gemini", { kind: "daily" })
    a.applyError("groq:x", "groq", { kind: "auth" })
    a.save()
    expect(statSync(path).mode & 0o777).toBe(0o600)
    const b = new RouterState({ path, now: () => now + 1000 })
    expect(b.get("gemini:hydrogen").kind).toBe("exhausted")
    expect(b.get("groq:x").kind).toBe("unknown")
    expect(JSON.parse(readFileSync(path, "utf8")).version).toBe(1)
  })

  test("daily resets: Pacific midnight for Gemini, UTC for Cloudflare", () => {
    const now = Date.UTC(2026, 10, 30, 7, 30, 0) // 23:30 PST del 29
    expect(nextPacificMidnight(now)).toBe(Date.UTC(2026, 10, 30, 8, 0, 0))
    expect(nextUtcMidnight(now)).toBe(Date.UTC(2026, 11, 1, 0, 0, 0))
    expect(dailyResetAt("cloudflare", now)).toBe(Date.UTC(2026, 11, 1, 0, 0, 0))
    expect(dailyResetAt("nvidia", now)).toBe(now + 86_400_000)
    expect(nextPacificMidnight(Date.UTC(2026, 6, 1, 6, 59, 0))).toBe(Date.UTC(2026, 6, 1, 7, 0, 0)) // verano: PDT
  })

  test("Pacific midnight is right on both sides of the daylight-saving changes", () => {
    // fin del horario de verano: 1 nov 2026 09:00 UTC (2:00 PDT -> 1:00 PST); la medianoche del 2 ya es PST
    expect(nextPacificMidnight(Date.UTC(2026, 10, 1, 12, 0, 0))).toBe(Date.UTC(2026, 10, 2, 8, 0, 0))
    // la noche del cambio: la medianoche del 1 aún es PDT (07:00 UTC)
    expect(nextPacificMidnight(Date.UTC(2026, 9, 31, 20, 0, 0))).toBe(Date.UTC(2026, 10, 1, 7, 0, 0))
    // inicio del horario de verano: 8 mar 2026 10:00 UTC; la medianoche del 9 ya es PDT (07:00 UTC)
    expect(nextPacificMidnight(Date.UTC(2026, 2, 8, 12, 0, 0))).toBe(Date.UTC(2026, 2, 9, 7, 0, 0))
    // la noche anterior: la medianoche del 8 es PST (08:00 UTC)
    expect(nextPacificMidnight(Date.UTC(2026, 2, 8, 3, 0, 0))).toBe(Date.UTC(2026, 2, 8, 8, 0, 0))
    // justo en la medianoche cuenta la siguiente
    expect(nextPacificMidnight(Date.UTC(2026, 10, 30, 8, 0, 0))).toBe(Date.UTC(2026, 11, 1, 8, 0, 0))
  })

  test("OpenRouter and the router share one UTC midnight", () => {
    const now = Date.UTC(2026, 11, 31, 23, 59, 0)
    expect(orMidnight).toBe(nextUtcMidnight)
    expect(openrouterProfile.dailyResetAt?.(now)).toBe(Date.UTC(2027, 0, 1))
    expect(dailyResetAt("openrouter", now)).toBe(Date.UTC(2027, 0, 1))
    const st = new RouterState({ path: null, now: () => now })
    expect(st.applyError("openrouter:m:free", "openrouter", { kind: "daily" })).toEqual({ kind: "exhausted", until: Date.UTC(2027, 0, 1) })
  })

  test("a reset time from the provider wins over the provider's default", () => {
    const now = Date.UTC(2026, 10, 30, 12, 0, 0)
    const st = new RouterState({ path: null, now: () => now })
    expect(st.applyError("gemini:x", "gemini", { kind: "daily", resetAt: now + 5000 })).toEqual({ kind: "exhausted", until: now + 5000 })
    expect(st.applyError("g:y", "groq", { kind: "minute" })).toEqual({ kind: "cooldown", until: now + 60_000 })
  })

  test("window caps shrink only, persist, and bad numbers are ignored", () => {
    const path = join(tempDir(), "router.json")
    const st = new RouterState({ path, now: () => 1 })
    st.capWindow("a:m", 100_000)
    st.capWindow("a:m", 200_000)
    st.capWindow("a:m", Number.NaN)
    expect(st.windowCap("a:m")).toBe(90_000)
    st.capWindow("a:tiny", 10)
    expect(st.windowCap("a:tiny")).toBe(1024)
    st.save()
    expect(new RouterState({ path, now: () => 1 }).windowCap("a:m")).toBe(90_000)
  })

  test("telemetry decays, rolls its day, and survives a restart", () => {
    const path = join(tempDir(), "router.json")
    let now = Date.UTC(2026, 10, 30, 23, 0, 0)
    const st = new RouterState({ path, now: () => now })
    st.recordSuccess("a:m", { ttftMs: 1000, ms: 3000, completion: 100, prompt: 10 })
    st.recordSuccess("a:m", { ttftMs: 2000, ms: 4000, completion: 100, prompt: 10 })
    const t = st.telemetry("a:m")!
    expect(t.ttftMs).toBeCloseTo(1300) // 0.7 * 1000 + 0.3 * 2000
    expect(t).toMatchObject({ ok: 2, dayRequests: 2, prompt: 20, completion: 200, day: "2026-11-30" })
    now += 2 * 3_600_000
    st.recordFailure("a:m")
    expect(st.telemetry("a:m")).toMatchObject({ fail: 1, dayRequests: 1, day: "2026-12-01" })
    st.save()
    expect(new RouterState({ path, now: () => now }).telemetry("a:m")).toEqual(st.telemetry("a:m"))
  })

  test("garbage in recordSuccess does not poison the averages", () => {
    const st = new RouterState({ path: null, now: () => 5 })
    st.recordSuccess("a:m", { ttftMs: Number.NaN, ms: Number.POSITIVE_INFINITY, completion: -5, prompt: Number.NaN })
    const t = st.telemetry("a:m")!
    for (const v of [t.ttftMs, t.tokPerSec, t.prompt, t.completion]) expect(Number.isFinite(v)).toBe(true)
  })

  test("router.json is untrusted: hostile or corrupt content is dropped field by field", () => {
    const dir = tempDir()
    const path = join(dir, "router.json")
    const now = Date.UTC(2026, 10, 30, 12, 0, 0)
    const good = { ok: 1, fail: 0, ttftMs: 5, tokPerSec: 6, prompt: 7, completion: 8, day: "2026-11-30", dayRequests: 1, lastAt: 9 }
    writeFileSync(
      path,
      `{"version":1,"states":{"__proto__":{"kind":"exhausted","until":${now + 1e6}},"constructor":{"kind":"exhausted","until":${now + 1e6}},` +
        `"ok:keep":{"kind":"exhausted","until":${now + 1e6}},"nan:until":{"kind":"cooldown","until":"soon"},"neg:until":{"kind":"cooldown","until":-5},` +
        `"auth:x":{"kind":"disabled","reason":"auth"},"cat:x":{"kind":"disabled","reason":"catalog"},"evil:x":{"kind":"wat"},"str:x":"exhausted"},` +
        `"telemetry":{"__proto__":${JSON.stringify(good)},"t:good":${JSON.stringify(good)},"t:badday":${JSON.stringify({ ...good, day: "tomorrow" })},"t:neg":${JSON.stringify({ ...good, ok: -1 })},"t:str":${JSON.stringify({ ...good, prompt: "7" })}},` +
        `"caps":{"c:good":50000,"c:neg":-1,"c:huge":1e30,"c:str":"9","prototype":50000}}`,
    )
    const st = new RouterState({ path, now: () => now })
    expect(st.get("ok:keep").kind).toBe("exhausted")
    expect(st.get("cat:x")).toEqual({ kind: "disabled", reason: "catalog" })
    for (const k of ["__proto__", "constructor", "nan:until", "neg:until", "auth:x", "evil:x", "str:x"]) expect(st.get(k)).toEqual({ kind: "unknown" })
    expect(st.telemetry("t:good")).toEqual(good)
    for (const k of ["__proto__", "t:badday", "t:neg", "t:str"]) expect(st.telemetry(k)).toBeUndefined()
    expect(st.windowCap("c:good")).toBe(50000)
    for (const k of ["c:neg", "c:huge", "c:str", "prototype"]) expect(st.windowCap(k)).toBeUndefined()
    expect(({} as Record<string, unknown>).kind).toBeUndefined() // nada contaminó Object.prototype
    expect(Object.keys(Object.prototype)).toEqual([])
  })

  test("router.json that is not a plain small regular file is ignored", () => {
    const dir = tempDir()
    const now = Date.UTC(2026, 10, 30, 12, 0, 0)
    const body = JSON.stringify({ version: 1, states: { "a:m": { kind: "exhausted", until: now + 1e6 } } })
    // demasiado grande
    const big = join(dir, "big.json")
    writeFileSync(big, body + " ".repeat(ROUTER_STATE_MAX_BYTES))
    expect(new RouterState({ path: big, now: () => now }).get("a:m").kind).toBe("unknown")
    // enlace simbólico
    const real = join(dir, "real.json")
    writeFileSync(real, body)
    const link = join(dir, "link.json")
    symlinkSync(real, link)
    expect(new RouterState({ path: link, now: () => now }).get("a:m").kind).toBe("unknown")
    expect(new RouterState({ path: real, now: () => now }).get("a:m").kind).toBe("exhausted")
    // carpeta, JSON roto, versión desconocida, arreglo
    mkdirSync(join(dir, "adir.json"))
    expect(new RouterState({ path: join(dir, "adir.json"), now: () => now }).get("a:m").kind).toBe("unknown")
    for (const [i, txt] of ["{not json", `{"version":2,"states":{"a:m":{"kind":"exhausted","until":${now + 1e6}}}}`, "[1,2]", "null", "7"].entries()) {
      const p = join(dir, `bad${i}.json`)
      writeFileSync(p, txt)
      expect(new RouterState({ path: p, now: () => now }).get("a:m").kind).toBe("unknown")
    }
    expect(new RouterState({ path: join(dir, "missing.json"), now: () => now }).get("a:m").kind).toBe("unknown")
  })

  test("save creates a private directory and replaces the file atomically", () => {
    const dir = join(tempDir(), "data", "chimp")
    const path = join(dir, "router.json")
    const st = new RouterState({ path, now: () => 1000 })
    st.set("a:m", { kind: "cooldown", until: 5000 })
    st.save()
    expect(statSync(dir).mode & 0o777).toBe(0o700)
    expect(statSync(path).mode & 0o777).toBe(0o600)
    chmodSync(path, 0o644)
    st.set("a:n", { kind: "cooldown", until: 6000 })
    st.save()
    expect(statSync(path).mode & 0o777).toBe(0o600)
    expect(new RouterState({ path, now: () => 1000 }).get("a:n")).toEqual({ kind: "cooldown", until: 6000 })
  })

  test("the state path follows XDG_DATA_HOME only when absolute", () => {
    expect(routerStatePath({ XDG_DATA_HOME: "/x/data", HOME: "/h" })).toBe("/x/data/chimp/router.json")
    expect(routerStatePath({ XDG_DATA_HOME: "rel", HOME: "/h" })).toBe("/h/.local/share/chimp/router.json")
    expect(routerStatePath({ HOME: "/h" })).toBe("/h/.local/share/chimp/router.json")
  })
})

describe("limiter", () => {
  test("the limiter waits on the client instead of spending a 429", () => {
    let now = 0
    const l = new Limiter(() => now)
    l.seed("or:m", { rpm: 2 })
    expect(l.waitMs("or:m")).toBe(0)
    l.take("or:m")
    l.take("or:m")
    expect(l.waitMs("or:m")).toBe(30000)
    now += 30000
    expect(l.waitMs("or:m")).toBe(0)
    l.adjust("or:m", { "x-ratelimit-remaining-requests": "0", "x-ratelimit-reset-requests": "12s" })
    expect(l.waitMs("or:m")).toBe(12000)
    expect(l.waitMs("unknown:x")).toBe(0)
  })

  test("adjust understands every reset form providers send", () => {
    const wait = (reset: string, extra: Record<string, string> = {}, now = 1_800_000_000_000) => {
      const l = new Limiter(() => now)
      l.adjust("p:m", { "x-ratelimit-remaining-requests": "0", "x-ratelimit-reset-requests": reset, ...extra })
      return l.waitMs("p:m")
    }
    expect(wait("2m59.56s")).toBe(179_560)
    expect(wait("500ms")).toBe(500)
    expect(wait("1h2m3s")).toBe(3_723_000)
    expect(wait("45")).toBe(45_000)
    expect(wait("1.5")).toBe(1500)
    expect(wait(String(1_800_000_007_000))).toBe(7000) // ms epoch
    expect(wait(String(1_800_000_009))).toBe(9000) // s epoch
    // sin forma entendible: el balde de arranque (1 por minuto) y nada más
    expect(wait("soon")).toBe(60_000)
    // el reinicio de peticiones gana al genérico
    expect(wait("3s", { "x-ratelimit-reset": "30s" })).toBe(3000)
    // se usa el genérico si es el único
    const l = new Limiter(() => 0)
    l.adjust("p:m", { "X-RateLimit-Remaining": "0", "X-RateLimit-Reset": "4s" })
    expect(l.waitMs("p:m")).toBe(4000)
  })

  test("adjust ignores headers that do not say the window is empty", () => {
    const l = new Limiter(() => 0)
    l.adjust("a:m", { "x-ratelimit-remaining-requests": "5", "x-ratelimit-reset-requests": "10s" })
    l.adjust("b:m", { "x-ratelimit-remaining-requests": "abc", "x-ratelimit-reset-requests": "10s" })
    l.adjust("c:m", { "x-ratelimit-reset-requests": "10s" })
    l.adjust("d:m", { "x-ratelimit-remaining-requests": "0", "x-ratelimit-reset-requests": "10s\u0000" })
    for (const r of ["a:m", "b:m", "c:m"]) expect(l.waitMs(r)).toBe(0)
    expect(l.waitMs("d:m")).toBe(60_000)
  })

  test("a header cannot block a pair for more than a day; seed ignores bad rpm", () => {
    const l = new Limiter(() => 0)
    l.adjust("a:m", { "x-ratelimit-remaining-requests": "0", "x-ratelimit-reset-requests": "9999999" })
    expect(l.waitMs("a:m")).toBe(86_400_000)
    for (const rpm of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) l.seed(`bad:${rpm}`, { rpm })
    expect(l.describe("bad:0")).toBeUndefined()
    expect(l.describe("bad:Infinity")).toBeUndefined()
  })

  test("describe reports used slots", () => {
    let now = 0
    const l = new Limiter(() => now)
    l.seed("a:m", { rpm: 20 })
    l.take("a:m")
    l.take("a:m")
    expect(l.describe("a:m")).toBe("2/20 rpm")
    expect(l.describe("zz")).toBeUndefined()
    now += 60_000
    expect(l.describe("a:m")).toBe("0/20 rpm")
  })
})
