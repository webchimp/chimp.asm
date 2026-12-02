// Un selector de modelo con de todo (para la prueba de su dibujo y las capturas de scripts/snapshot.tsx): auto y local,
// NVIDIA con uno listo, uno en cooldown y uno sin probar; OpenRouter con varios :free (uno agotado); Groq sin
// consentimiento y Gemini sin llave. Nivel any; el activo es kimi (fijado).
import type { PickerItem } from "../../src/router/usage"
import type { PickerState } from "../../src/ui/state"

const it = (ref: string, status: string, o: Partial<PickerItem> = {}): PickerItem => {
  const i = ref.indexOf(":")
  return {
    ref,
    provider: i > 0 ? ref.slice(0, i) : ref,
    model: i > 0 ? ref.slice(i + 1) : ref,
    status,
    context: 131072,
    window: 117964,
    vision: false,
    tools: true,
    selectable: !/no key|no consent|privacy|disabled/.test(status),
    ...o,
  }
}

export function pickerScene(): PickerState {
  const items: PickerItem[] = [
    { ...it("auto", "on"), provider: "auto", model: "first available model for each task", context: 0 },
    { ...it("local", "not loaded (loads on select)"), provider: "local", model: "qwen3-30b-a3b", context: 32768, window: 32768 },
    it("nvidia:moonshotai/kimi-k3.1-pro", "ok", { context: 262144, window: 86400 }),
    it("nvidia:nvidia/nemotron-3-ultra-550b-a55b", "not tried yet", { context: 1_000_000, window: 108000 }),
    it("nvidia:z-ai/glm-5.3-flash", "cooldown 23 s", { context: 200_000, window: 108000 }),
    it("nvidia:nvidia/nemotron-3.5-super-vl-120b-a12b", "ok", { context: 1_000_000, window: 108000, vision: true }),
    it("openrouter:nvidia/nemotron-3-ultra-550b-a55b:free", "exhausted until 18:00", { context: 262144, window: 108000 }),
    it("openrouter:google/gemma-4-31b-it:free", "ok", { context: 262144, window: 108000, vision: true }),
    it("openrouter:nvidia/nemotron-3.5-lightning:free", "not tried yet", { context: 131072, window: 108000 }),
    it("openrouter:nvidia/nemotron-3.5-super-vl:free", "not tried yet", { context: 131072, window: 108000, vision: true }),
    it("openrouter:qwen/qwen3.8-coder:free", "not tried yet", { context: 262144, window: 108000 }),
    it("groq:qwen/qwen3.8-27b", "no consent", { context: 131072, window: 7200 }),
    it("groq:openai/gpt-oss-120b", "no consent", { context: 131072, window: 7200 }),
    it("gemini:gemini-4-hydrogen", "no key", { context: 1_048_576, window: 108000, vision: true }),
    it("gemini:gemini-3.5-flash-lite", "no key", { context: 1_048_576, window: 108000, vision: true }),
  ]
  return {
    items,
    selected: 2,
    current: "nvidia:moonshotai/kimi-k3.1-pro",
    active: "nvidia:moonshotai/kimi-k3.1-pro (pinned)",
    level: "any",
    notes: { nvidia: "31/40 rpm left", openrouter: "37/50 left today", groq: "no consent · /privacy consent groq on", gemini: "no key · chimp --set-key gemini" },
  }
}
