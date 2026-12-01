// Los proveedores configurados con llave (spec SP5 §5.4, §6). Un OpenAICompatProvider por perfil habilitado y con llave.
import { join } from "node:path"
import type { Catalog } from "../catalog/models-dev"
import type { ChimpConfig } from "../config"
import type { Egress } from "../net/egress"
import type { Secrets } from "../secrets"
import { OpenAICompatProvider } from "./openai-compat"
import { cloudflareProfile } from "./profiles/cloudflare"
import { customProfile } from "./profiles/custom"
import { geminiProfile } from "./profiles/gemini"
import { groqProfile } from "./profiles/groq"
import { nvidiaProfile } from "./profiles/nvidia"
import { openrouterProfile } from "./profiles/openrouter"
import type { ProviderProfile } from "./profiles/types"
import type { PrivacyLevel } from "./types"

/** Los perfiles fijos (OpenRouter, NVIDIA, Gemini y Groq); Cloudflare y los custom salen de la configuración
 * (profilesFor). Sin prototipo: un id como "constructor" o "__proto__" no encuentra nada. */
export const PROFILES: Record<string, ProviderProfile> = Object.assign(Object.create(null) as Record<string, ProviderProfile>, { openrouter: openrouterProfile, nvidia: nvidiaProfile, gemini: geminiProfile, groq: groqProfile })

/** Los perfiles de esta configuración: los fijos, cloudflare si tiene accountId y no está apagado, y los custom (sin
 * pisar a un fijo ni a cloudflare). Sin prototipo, como PROFILES. */
export function profilesFor(config: ChimpConfig): Record<string, ProviderProfile> {
  const out: Record<string, ProviderProfile> = Object.assign(Object.create(null) as Record<string, ProviderProfile>, PROFILES)
  const cf = Object.hasOwn(config.providers, "cloudflare") ? config.providers.cloudflare : undefined
  if (cf?.enabled !== false && cf?.accountId) out.cloudflare = cloudflareProfile(cf.accountId)
  for (const [id, e] of Object.entries(config.providers)) if (e.kind === "openai-compatible" && !Object.hasOwn(out, id)) out[id] = customProfile(id, e)
  return out
}

/** "openrouter:nvidia/x:free" → { provider: "openrouter", model: "nvidia/x:free" } (el proveedor llega hasta el primer
 * ":"); "local", "nocolon", ":x" o "x:" → null. */
export function parseModelRef(ref: string): { provider: string; model: string } | null {
  const i = ref.indexOf(":")
  if (i <= 0 || i === ref.length - 1) return null
  return { provider: ref.slice(0, i), model: ref.slice(i + 1) }
}

export class ProviderSet {
  private made = new Map<string, OpenAICompatProvider>()
  constructor(
    private o: {
      secrets: Secrets
      egress: Egress
      level: () => PrivacyLevel
      catalog: Catalog
      config: ChimpConfig
      /** Solo pruebas: otros perfiles (p. ej. con baseUrl del servidor falso). */
      profiles?: Record<string, ProviderProfile>
      /** Solo pruebas: la URL base de cada proveedor (el servidor falso en 127.0.0.1). */
      baseUrls?: Record<string, string>
      /** Log de depuración de los errores de los proveedores. */
      log?: (line: string) => void
      /** Carpeta de la caché de /models (6 h) de los proveedores fijos: `models-<id>.json`. Sin ella, sin caché. */
      modelsCacheDir?: string
    },
  ) {}
  private profiles() {
    return (this.o.profiles ?? (this.cached ??= profilesFor(this.o.config)))
  }
  private cached: Record<string, ProviderProfile> | undefined
  private profile(id: string): ProviderProfile | undefined {
    const all = this.profiles()
    return Object.hasOwn(all, id) ? all[id] : undefined
  }
  private enabled(id: string): boolean {
    const p = this.o.config.providers
    return !(Object.hasOwn(p, id) && p[id]?.enabled === false)
  }
  /** Los proveedores conocidos que la configuración no apaga (tengan llave o no). */
  enabledIds(): string[] {
    return Object.keys(this.profiles()).filter((id) => this.enabled(id))
  }
  /** El proveedor listo para usarse; null si no se conoce, está apagado o no tiene llave. */
  get(id: string): OpenAICompatProvider | null {
    const hit = this.made.get(id)
    if (hit) return hit
    const profile = this.profile(id)
    const key = profile ? this.o.secrets.get(id) : undefined
    if (!profile || !key || !this.enabled(id)) return null
    const baseUrl = this.o.baseUrls && Object.hasOwn(this.o.baseUrls, id) ? this.o.baseUrls[id] : undefined
    const p = new OpenAICompatProvider({
      profile,
      key,
      egress: this.o.egress,
      level: this.o.level,
      info: (m) => this.o.catalog.info(id, m),
      ...(baseUrl !== undefined ? { baseUrl } : {}),
      ...(this.o.log ? { log: this.o.log } : {}),
      // solo los fijos: la lista de cloudflare y de los custom sale de la configuración (sin red, y cambia al editarla)
      ...(this.o.modelsCacheDir && Object.hasOwn(PROFILES, id) ? { modelsCachePath: join(this.o.modelsCacheDir, `models-${id}.json`) } : {}),
    })
    this.made.set(id, p)
    return p
  }
}
