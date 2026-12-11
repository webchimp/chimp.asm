import { afterEach, describe, expect, test } from "bun:test"
import { testRender } from "@opentui/react/test-utils"
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import { act } from "react"
import { Catalog } from "../src/catalog/models-dev"
import { defaultConfig, type ChimpConfig } from "../src/config"
import { createEgress } from "../src/net/egress"
import { ProviderSet } from "../src/providers/registry"
import { Limiter } from "../src/router/limiter"
import { pickerItems, quotaLine } from "../src/router/usage"
import { RouterState } from "../src/router/state"
import { Secrets } from "../src/secrets"
import { App, type AppActions } from "../src/ui/App"
import { initialState, UiStore } from "../src/ui/state"
import { chunk, DONE, startFakeOpenAI, usageChunk, type FakeServer } from "./fixtures/fake-openai"
import { pickerScene } from "./fixtures/picker-scene"
import { tempDir } from "./helpers"
import { fakeClipboard, startUi } from "./ui-helpers"

test("picker states", () => {
  const dir = tempDir()
  const now = Date.UTC(2026, 10, 30, 12)
  const { secrets } = Secrets.load({ env: { NVIDIA_API_KEY: "n".repeat(20), GROQ_API_KEY: "g".repeat(20) }, path: join(dir, "x"), providers: {} })
  const egress = createEgress({ level: () => "no-train", consent: async () => true, secretValues: () => [], webInLocal: false })
  const set = new ProviderSet({ secrets, egress, level: () => "no-train", catalog: new Catalog({ bundledPath: join(dir, "b"), cachePath: join(dir, "c"), level: () => "no-train" }), config: defaultConfig({ HOME: dir }) })
  const state = new RouterState({ path: null, now: () => now })
  state.applyError("groq:qwen/qwen3.8-27b", "groq", { kind: "minute", retryAfterMs: 23000 })
  const items = pickerItems({ set, state, level: "no-train", consent: () => true, refs: ["nvidia:x", "groq:qwen/qwen3.8-27b", "groq:openai/gpt-oss-20b", "gemini:y", "local"], localReady: false, now })
  expect(items.map((i) => [i.ref, i.status, i.selectable])).toEqual([
    ["local", "not loaded (loads on select)", true],
    ["nvidia:x", "not allowed by privacy", false],
    ["groq:qwen/qwen3.8-27b", "cooldown 23 s", true],
    ["groq:openai/gpt-oss-20b", "not tried yet", true],
    ["gemini:y", "no key", false],
  ])
})

const KIMI = "nvidia:moonshotai/kimi-k3.1-pro"
const GLM = "nvidia:z-ai/glm-5.3-flash"
const GEMINI = "gemini:gemini-4-hydrogen"

let server: FakeServer | null = null
afterEach(() => {
  server?.stop()
  server = null
})

/**
 * La app completa con dos proveedores: nvidia (llave sintética, servidor falso, consentimiento dado; GLM en cooldown hasta
 * ahora + 23,000 en router.json) y gemini (sin llave). Nivel any; las cadenas de todas las clases son esos tres modelos.
 */
async function cloudUi(o: { answers?: number; width?: number; height?: number } = {}) {
  const ok = { kind: "sse" as const, events: [chunk({ content: "Cloud answer." }, "stop"), usageChunk(120, 30), DONE] }
  server = startFakeOpenAI(Array(o.answers ?? 0).fill(ok), { models: { data: [{ id: "moonshotai/kimi-k3.1-pro" }, { id: "z-ai/glm-5.3-flash" }] } })
  const dir = tempDir()
  const base = defaultConfig({ HOME: dir })
  const list = [KIMI, GLM, GEMINI]
  const config: Partial<ChimpConfig> = {
    privacy: { default: "any", projects: {} } as never,
    routing: { ...base.routing, chains: { heavy: { any: list, "no-train": ["local"] }, fast: { any: ["@heavy"], "no-train": ["local"] }, aux: { any: list, "no-train": ["local"] }, vision: { any: [GEMINI], "no-train": ["local"] } } },
  }
  const { secrets } = Secrets.load({ env: { NVIDIA_API_KEY: "nvapi-" + "q7".repeat(30) }, path: join(dir, "none.json"), providers: {} })
  const egress = createEgress({ level: () => "any", consent: async () => true, secretValues: () => secrets.values(), webInLocal: false })
  const catalog = new Catalog({ bundledPath: join(dir, "b"), cachePath: join(dir, "c"), level: () => "any" })
  const providers = new ProviderSet({ secrets, egress, level: () => "any", catalog, config: { ...base, ...config }, baseUrls: { nvidia: server.url } })
  const u = await startUi({
    responses: [],
    width: o.width ?? 120,
    height: o.height ?? 40,
    config,
    providers,
    beforeStart: ({ consent, dataDir }) => {
      consent.set("nvidia", true)
      writeFileSync(join(dataDir, "router.json"), JSON.stringify({ version: 1, states: { [GLM]: { kind: "cooldown", until: Date.now() + 23_000 } }, telemetry: {}, caps: {} }))
    },
  })
  await u.ready()
  return u
}

describe("model picker, /usage and the status row (Task 32)", () => {
  test("/model opens the picker; ↑↓ move, Enter pins (router.pin and a route event), a goes back to auto, Esc closes without a change", async () => {
    const u = await cloudUi()
    u.controller.submit("/model")
    let f = await u.until((s) => s.includes("Choose a model") && s.includes("kimi-k3.1-pro"), "picker")
    const p = u.store.getState().picker!
    expect(p.items.map((i) => [i.ref, i.selectable])).toEqual([
      ["auto", true],
      ["local", true],
      [KIMI, true],
      [GLM, true],
      [GEMINI, false],
    ])
    expect(p.current).toBe("auto")
    expect(p.items[p.selected]!.ref).toBe("auto")
    expect(p.items.find((i) => i.ref === GLM)!.status).toMatch(/^cooldown 2[23] s$/)
    expect(f).toMatch(/◐ cooldown 2[23] s/)
    expect(f).toContain("– no key")
    expect(f).toContain("no key · chimp --set-key gemini")
    expect(f).toContain("not loaded (loads on select)")
    expect(f).toContain("❯ auto")
    // la lista /models de nvidia llegó al arrancar (GET, no una petición de chat)
    expect(server!.requests.some((r) => r.method === "GET" && r.path.endsWith("/models"))).toBe(true)
    // ↑↓ mueven (de auto a local a kimi); Enter fija
    await u.key("down")
    await u.key("down")
    f = await u.until((s) => s.includes("❯ moonshotai/kimi-k3.1-pro"), "cursor on kimi")
    await u.key("return")
    await u.until(() => u.controller.router?.pin === KIMI, "pin")
    expect(u.store.getState().picker).toBeNull()
    expect(u.store.getState().route).toMatchObject({ provider: "nvidia", model: "moonshotai/kimi-k3.1-pro", reason: "pinned with /model" })
    // de nuevo: el activo lleva ◆ y el cursor empieza en él; `a` vuelve al ruteo automático
    u.controller.submit("/model")
    f = await u.until((s) => s.includes("Choose a model") && s.includes("(pinned)"), "picker again")
    expect(f).toContain("❯ moonshotai/kimi-k3.1-pro ◆")
    await u.key("a")
    await u.until(() => u.controller.router?.pin === null && u.store.getState().picker === null, "auto")
    // Esc cierra sin cambiar nada
    u.controller.submit("/model")
    await u.until((s) => s.includes("Choose a model"), "picker a third time")
    await u.key("down")
    await u.key("escape")
    await u.until(() => u.store.getState().picker === null, "closed")
    expect(u.controller.router?.pin).toBeNull()
    await u.stop()
  })

  test("/usage lists the session's and today's requests and tokens per provider, the router telemetry and the quota left", async () => {
    const u = await cloudUi({ answers: 1 })
    u.controller.submit("what does ENOENT mean?")
    await u.until((s) => s.includes("Cloud answer."), "cloud answer")
    await u.until(() => u.store.getState().status === "idle", "idle")
    u.controller.submit("/usage")
    const n = await (async () => {
      for (let i = 0; i < 200; i++) {
        const x = u.store.getState().items.find((it) => it.kind === "notice" && it.text.startsWith("Usage"))
        if (x && x.kind === "notice") return x.text
        await act(async () => void (await Bun.sleep(10)))
      }
      throw new Error("no /usage notice")
    })()
    expect(n).toContain("Usage (this session · today, UTC day):")
    expect(n).toMatch(/nvidia\s+1 req · 150 tokens \(120 in, 30 out\)\s+1 req\s+39\/40 this minute/)
    expect(n).toMatch(new RegExp(`${KIMI.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")}\\s+TTFT \\d+ ms · [\\d.]+ tok/s · 1 ok · session 1 req, 150 tokens`))
    // la línea de cuotas quedó en la fila de estado tras el turno
    expect(u.store.getState().quotas["*"]).toBe("nvidia 39/40 rpm")
    const f = await u.until((s) => s.includes("quota left nvidia 39/40 rpm"), "quota line")
    expect(f).toContain("quota left nvidia 39/40 rpm")
    // el único POST fue el de chat (el GET /models del arranque no cuenta como petición del modelo)
    expect(server!.requests.filter((r) => r.path.endsWith("/chat/completions")).length).toBe(1)
    await u.stop()
  })

  test("the status row shows the provider-wait countdown and the quota line; the footer says when the local engine loads", async () => {
    // la línea de cuotas con valores concretos
    let now = Date.UTC(2026, 11, 1, 12)
    const limiter = new Limiter(() => now)
    limiter.seed("nvidia:a", { rpm: 40 })
    for (let i = 0; i < 9; i++) limiter.take("nvidia:a")
    const state = new RouterState({ path: null, now: () => now })
    const reset = now + 4 * 3_600_000
    state.applyError("gemini:g", "gemini", { kind: "daily", resetAt: reset })
    const hhmm = new Date(reset).toTimeString().slice(0, 5)
    expect(quotaLine({ limiter, refs: ["nvidia:a", "openrouter:x:free", "gemini:g", "local"], state, keyInfo: { openrouter: { rpdLimit: 50, rpdRemaining: 37 } }, now })).toBe(
      `nvidia 31/40 rpm · openrouter 37/50 today · gemini exhausted until ${hhmm}`,
    )
    // sin "remaining" en /key: el tope menos las peticiones de hoy (estimado)
    state.recordSuccess("openrouter:x:free", { ttftMs: 100, ms: 500, completion: 10, prompt: 10 })
    expect(quotaLine({ limiter, refs: ["openrouter:x:free"], state, keyInfo: { openrouter: { rpdLimit: 50 } }, now })).toBe("openrouter ~49/50 today")
    now += 60_000

    const u = await startUi({ responses: [], width: 140, height: 30 })
    await act(async () => {
      u.store.dispatch({ type: "status", status: "generating" })
      u.store.dispatch({ type: "provider-wait", provider: "nvidia", model: "moonshotai/kimi-k3.1-pro", untilMs: Date.now() + 12_000 })
      u.store.dispatch({ type: "quota", provider: "*", text: `nvidia 31/40 rpm · gemini exhausted until ${hhmm}` })
    })
    let f = await u.until((s) => /waiting for nvidia: 1[12] s/.test(s), "countdown")
    expect(f).toContain("moonshotai/kimi-k3.1-pro · esc to interrupt")
    expect(f).toContain(`quota left nvidia 31/40 rpm · gemini exhausted until ${hhmm}`)
    // la espera termina: vuelve la fila de siempre; en reposo queda solo la línea de cuotas
    await act(async () => {
      u.store.dispatch({ type: "provider-wait", provider: "nvidia", model: "moonshotai/kimi-k3.1-pro", untilMs: 0 })
    })
    f = await u.until((s) => s.includes("generating") && !s.includes("waiting for nvidia"), "generating again")
    await act(async () => {
      u.store.dispatch({ type: "status", status: "idle" })
      u.store.dispatch({ type: "engine", loaded: false, loading: true, startedAt: Date.now() })
    })
    f = await u.until((s) => s.includes("loading the local engine…"), "footer while loading")
    expect(f).not.toMatch(/ready\s*$/m)
    await act(async () => {
      u.store.dispatch({ type: "engine", loaded: true, loading: false })
    })
    f = await u.until((s) => s.includes("ready") && s.includes("quota left nvidia 31/40 rpm"), "idle with the quota line")
    await u.stop()
  })

  test("snapshot of the picker: grouped by provider, aligned columns, the active model marked, scrolling at 80×24", async () => {
    const noop: AppActions = { submit() {}, interrupt() {}, answerPermission() {}, answerChoice() {}, pickModel() {}, exit: async () => {}, searchFiles: async () => ({ paths: [], partial: false }) }
    for (const [width, height] of [
      [120, 40],
      [80, 24],
    ] as const) {
      const s0 = initialState({ cwd: "/home/chimp/proj", model: "qwen3-30b-a3b-q4km", theme: "tokyo-night", think: true, expectedLoadMs: 1000 })
      const store = new UiStore({ ...s0, phase: "ready", picker: pickerScene(), privacy: { level: "any", seenBy: "nvidia" } })
      const t = await testRender(<App clipboard={fakeClipboard()} store={store} actions={noop} animate={false} permissionArmMs={0} />, { width, height, exitOnCtrlC: false })
      await act(async () => {
        await t.renderOnce()
      })
      const f = t.captureCharFrame()
      const lines = f.split("\n")
      expect(f).toContain("Choose a model")
      expect(f).toContain("active nvidia:moonshotai/kimi-k3.1-pro (pinned)")
      expect(f).toContain("❯ moonshotai/kimi-k3.1-pro ◆")
      // un encabezado por proveedor con su nota
      expect(f).toMatch(/─ nvidia ─+ 31\/40 rpm left/)
      // el marco: cada fila del selector cierra en la misma columna
      const top = lines.findIndex((l) => l.includes("Choose a model"))
      const bottom = lines.findIndex((l, i) => i > top && l.trimStart().startsWith("╰"))
      expect(top).toBeGreaterThanOrEqual(0)
      expect(bottom).toBeGreaterThan(top)
      const right = lines[top]!.lastIndexOf("╮")
      for (let i = top + 1; i < bottom; i++) expect(lines[i]!.lastIndexOf("│")).toBe(right)
      // las columnas: el estado de cada modelo empieza en la misma columna
      const col = (s: string) => lines.find((l) => l.includes(s))!.indexOf(s)
      expect(col("● ok")).toBe(col("◐ cooldown 23 s"))
      if (width === 120) {
        expect(f).toContain("usable/max")
        expect(f).toContain("84K / 256K")
        expect(f).toContain("tools vision")
        expect(f).toContain("─ gemini ")
        expect(f).toContain("no key · chimp --set-key gemini")
      } else {
        // 80×24: la lista se recorta alrededor del cursor y dice cuántos quedan
        expect(f).toMatch(/↓\d+ more/)
        expect(lines.every((l) => l.length <= 80)).toBe(true)
      }
      await t.dispose()
    }
  })
})
