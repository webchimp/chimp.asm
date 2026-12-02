import { describe, expect, test } from "bun:test"
import { defaultSections } from "../src/config-sections"
import { classify } from "../src/router/classify"
import { DEFAULT_CHAINS } from "../src/router/default-chains"
import { candidates, expandChain, type SelectContext } from "../src/router/select"
import { RouterState } from "../src/router/state"

const now = Date.UTC(2026, 10, 30, 12)
const base = (o: Partial<SelectContext> = {}): SelectContext => ({
  cls: "heavy",
  level: "any",
  chains: defaultSections().routing.chains,
  state: new RouterState({ path: null, now: () => now }),
  hasKey: () => true,
  available: () => null,
  dataPolicy: (p) => (p === "groq" || p === "cloudflare" ? "no-train" : "trains"),
  consent: () => true,
  window: () => 1_000_000,
  need: 10_000,
  localReady: true,
  startOfTask: true,
  ...o,
})

describe("classification and chains", () => {
  test("fast only when short, no mentions, no skill and small", () => {
    expect(classify({ text: "what does this error mean?", mentions: false, skill: false, estimate: 3000 })).toBe("fast")
    expect(classify({ text: "x".repeat(301), mentions: false, skill: false, estimate: 100 })).toBe("heavy")
    expect(classify({ text: "fix @a.ts", mentions: true, skill: false, estimate: 100 })).toBe("heavy")
    expect(classify({ text: "go", mentions: false, skill: true, estimate: 100 })).toBe("heavy")
    expect(classify({ text: "go", mentions: false, skill: false, estimate: 7001 })).toBe("heavy")
    // un pedido de trabajo corto no es una pregunta rápida (caso real: el sitio se cortaba a 2,048 tokens)
    expect(classify({ text: "haz un sitio web de perros salchicha, inventa todo y ponle fotos de unsplash", mentions: false, skill: false, estimate: 3000 })).toBe("heavy")
    expect(classify({ text: "Añade un botón de contacto", mentions: false, skill: false, estimate: 3000 })).toBe("heavy")
    expect(classify({ text: "please refactor utils", mentions: false, skill: false, estimate: 3000 })).toBe("heavy")
    expect(classify({ text: "hola", mentions: false, skill: false, estimate: 3000 })).toBe("fast")
    expect(classify({ text: "¿qué hace este proyecto?", mentions: false, skill: false, estimate: 3000 })).toBe("fast")
  })

  test("default chains follow the spec order; @heavy expands; config overrides one class and level", () => {
    expect(DEFAULT_CHAINS.heavy.any[0]).toBe("nvidia:moonshotai/kimi-k3.1-pro")
    expect(DEFAULT_CHAINS.heavy.any.at(-1)).toBe("local")
    // particle-1:free salió el 2 dic (404: ya no existe en OpenRouter)
    expect(Object.values(DEFAULT_CHAINS).flatMap((c) => Object.values(c).flat())).not.toContain("openrouter:particle-ai/particle-1:free")
    expect(DEFAULT_CHAINS.heavy.local).toEqual(["local"])
    expect(DEFAULT_CHAINS.vision.local).toEqual([])
    const fast = expandChain("fast", "any", defaultSections().routing.chains)
    expect(fast.slice(0, 3)).toEqual(["groq:qwen/qwen3.8-27b", "groq:openai/gpt-oss-120b", "gemini:gemini-3.5-flash-lite"])
    expect(fast).toContain("nvidia:nvidia/nemotron-3-ultra-550b-a55b")
    const custom = { ...defaultSections().routing.chains, heavy: { any: ["groq:qwen/qwen3.8-27b", "local"] } }
    expect(expandChain("heavy", "any", custom)).toEqual(["groq:qwen/qwen3.8-27b", "local"])
  })
})

describe("candidate filters", () => {
  test("privacy filters before anything else; local level is only the engine", () => {
    const r = candidates(base({ level: "no-train", chains: { ...defaultSections().routing.chains, heavy: { "no-train": ["nvidia:x", "groq:qwen/qwen3.8-27b", "local"] } } }))
    expect(r.ok.map((c) => c.ref)).toEqual(["groq:qwen/qwen3.8-27b", "local"])
    expect(r.skipped).toEqual([{ ref: "nvidia:x", why: "not allowed at the no-train level" }])
    expect(candidates(base({ level: "local" })).ok.map((c) => c.ref)).toEqual(["local"])
  })

  test("no key, no consent, disabled, exhausted, cooldown at the start of a task, window, catalog, engine not loaded", () => {
    const state = new RouterState({ path: null, now: () => now })
    state.applyError("nvidia:moonshotai/kimi-k3.1-pro", "nvidia", { kind: "minute", retryAfterMs: 10000 })
    state.applyError("nvidia:nvidia/nemotron-3-ultra-550b-a55b", "nvidia", { kind: "daily" })
    state.applyError("nvidia:z-ai/glm-5.3-flash", "nvidia", { kind: "auth" })
    const r = candidates(
      base({
        state,
        hasKey: (p) => p !== "gemini",
        consent: (p) => (p === "openrouter" ? false : true),
        window: (ref) => (ref.startsWith("openrouter") ? 1000 : 1_000_000),
        localReady: false,
      }),
    )
    const why = Object.fromEntries(r.skipped.map((s) => [s.ref, s.why]))
    expect(why["nvidia:moonshotai/kimi-k3.1-pro"]).toBe("cooling down")
    expect(why["nvidia:nvidia/nemotron-3-ultra-550b-a55b"]).toMatch(/^daily quota used up until/)
    expect(why["nvidia:z-ai/glm-5.3-flash"]).toBe("disabled (auth)")
    expect(why["gemini:gemini-4-hydrogen"]).toBe("no key")
    expect(why["openrouter:nvidia/nemotron-3-ultra-550b-a55b:free"]).toBe("no consent")
    expect(why.local).toBe("the local engine is not loaded")
    const mid = candidates(base({ state, startOfTask: false, consent: () => undefined }))
    expect(mid.ok.map((c) => c.ref)).toContain("nvidia:moonshotai/kimi-k3.1-pro")
    const tooSmall = candidates(base({ window: () => 8000, need: 10000 }))
    expect(tooSmall.ok.map((c) => c.ref)).toEqual(["local"])
    const cat = candidates(base({ available: (p) => (p === "nvidia" ? ["z-ai/glm-5.3-flash"] : null) }))
    expect(cat.skipped.find((s) => s.ref === "nvidia:moonshotai/kimi-k3.1-pro")?.why).toBe("not in the provider's model list")
  })

  test("openrouter:* expands to the free models with tools that the provider lists", () => {
    const r = candidates(base({ chains: { ...defaultSections().routing.chains, heavy: { any: ["openrouter:*"] } }, available: (p) => (p === "openrouter" ? ["a:free", "b:free"] : null) }))
    expect(r.ok.map((c) => c.ref)).toEqual(["openrouter:a:free", "openrouter:b:free"])
    // "*vision" solo deja los que ven; sin saber cuáles ven, ninguno (mejor "sin revisión visual" que mandar imágenes a un ciego)
    const groq = (p: string) => (p === "groq" ? ["qwen/qwen3.8-27b", "openai/gpt-oss-20b"] : null)
    const vis = candidates(base({ cls: "vision", level: "no-train", available: groq, vision: (_p, m) => m === "qwen/qwen3.8-27b" }))
    expect(vis.ok.map((c) => c.ref)).toEqual(["groq:qwen/qwen3.8-27b"])
    expect(vis.skipped).toEqual([{ ref: "cloudflare:*vision", why: "the provider's model list is not known yet" }])
    expect(candidates(base({ cls: "vision", level: "no-train", available: groq })).ok).toEqual([])
    // una referencia sin "proveedor:" se salta con su motivo
    const bad = candidates(base({ chains: { ...defaultSections().routing.chains, heavy: { any: ["typo", "local"] } } }))
    expect(bad.skipped).toEqual([{ ref: "typo", why: "not a provider:model reference" }])
  })
})
