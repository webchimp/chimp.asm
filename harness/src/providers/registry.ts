// Los proveedores configurados con llave (spec SP5 §5.4, §6). Un OpenAICompatProvider por perfil habilitado y con llave.
import type { Catalog } from "../catalog/models-dev"
import type { ChimpConfig } from "../config"
import type { Egress } from "../net/egress"
import type { Secrets } from "../secrets"
import { OpenAICompatProvider } from "./openai-compat"
import { groqProfile } from "./profiles/groq"
import { nvidiaProfile } from "./profiles/nvidia"
import { openrouterProfile } from "./profiles/openrouter"
import type { ProviderProfile } from "./profiles/types"
import type { PrivacyLevel } from "./types"

/** Los perfiles conocidos (OpenRouter, NVIDIA y Groq; la Task 27 agrega los demás). Sin prototipo: un id como
 * "constructor" o "__proto__" no encuentra nada. */
export const PROFILES: Record<string, ProviderProfile> = Object.assign(Object.create(null) as Record<string, ProviderProfile>, { openrouter: openrouterProfile, nvidia: nvidiaProfile, groq: groqProfile })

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
    },
  ) {}
  private profiles() {
    return this.o.profiles ?? PROFILES
  }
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
    })
    this.made.set(id, p)
    return p
  }
}
