// Cadenas por omisión (spec SP5 §8.3, investigación del 30 nov; ids comprobados el 1 dic contra assets/models.json y las
// tablas NVIDIA_KNOWN, GROQ_KNOWN y las de Gemini y Cloudflare). Son datos: config.routing.chains las reemplaza por clase y
// nivel; el catálogo y /models filtran los ids que ya no existan. "@heavy" = la cadena heavy del mismo nivel; "openrouter:*"
// = los :free de OpenRouter con herramientas, en el orden de /models; "<proveedor>:*vision" = los de ese proveedor que ven;
// "local" = el motor NASM. openrouter:particle-ai/particle-1:free salió de heavy el 2 dic (404: ya no existe).
import type { PrivacyLevel, TaskClass } from "../providers/types"

export const DEFAULT_CHAINS: Record<TaskClass, Record<PrivacyLevel, string[]>> = {
  heavy: {
    any: [
      "nvidia:moonshotai/kimi-k3.1-pro",
      "nvidia:nvidia/nemotron-3-ultra-550b-a55b",
      "openrouter:nvidia/nemotron-3-ultra-550b-a55b:free",
      "nvidia:z-ai/glm-5.3-flash",
      "gemini:gemini-4-hydrogen",
      "local",
    ],
    "no-train": ["openrouter:*", "cloudflare:@cf/openai/gpt-oss-120b", "groq:qwen/qwen3.8-27b", "local"],
    local: ["local"],
  },
  fast: {
    any: ["groq:qwen/qwen3.8-27b", "groq:openai/gpt-oss-120b", "gemini:gemini-3.5-flash-lite", "@heavy"],
    "no-train": ["groq:qwen/qwen3.8-27b", "groq:openai/gpt-oss-120b", "cloudflare:@cf/qwen/qwen3.8-27b", "local"],
    local: ["local"],
  },
  aux: {
    any: ["gemini:gemini-3.5-flash-lite", "groq:openai/gpt-oss-20b", "openrouter:nvidia/nemotron-3.5-lightning:free", "local"],
    "no-train": ["groq:openai/gpt-oss-20b", "cloudflare:@cf/openai/gpt-oss-120b", "local"],
    local: ["local"],
  },
  vision: {
    any: ["gemini:gemini-3.5-flash-lite", "nvidia:nvidia/nemotron-3.5-super-vl-120b-a12b", "openrouter:nvidia/nemotron-3.5-super-vl:free"],
    "no-train": ["groq:*vision", "cloudflare:*vision"],
    local: [],
  },
}
