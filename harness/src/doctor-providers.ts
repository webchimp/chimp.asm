// Líneas de `chimp --doctor` para los proveedores (spec SP5 §6.3). /models y /key no gastan cuota; --probe hace una
// llamada mínima por modelo (gasta una petición) y nunca prueba modelos con menos de 100 RPD salvo que se nombren.
// Ninguna línea incluye una llave.
import type { ChimpConfig } from "./config"
import { KNOWN_PROVIDERS } from "./config-sections"
import type { ConsentStore, PrivacyResolution } from "./privacy"
import { profilesFor, type ProviderSet } from "./providers/registry"
import type { PrivacyLevel } from "./providers/types"
import { redactSecrets, type Secrets } from "./secrets"

export async function providerLines(o: { set: ProviderSet; secrets: Secrets; consent: ConsentStore; config: ChimpConfig; level: PrivacyLevel; probe: boolean | string[] }): Promise<string[]> {
  const out = ["providers"]
  const ids = [...new Set([...KNOWN_PROVIDERS, ...Object.keys(o.config.providers)])]
  for (const id of ids) {
    const name = id.padEnd(11)
    if (Object.hasOwn(o.config.providers, id) && o.config.providers[id]?.enabled === false) {
      out.push(`  ${name} disabled`)
      continue
    }
    if (!o.secrets.get(id)) {
      out.push(`  ${name} ${o.secrets.describe(id)}`)
      continue
    }
    const parts = [o.secrets.describe(id)]
    const p = Object.hasOwn(profilesFor(o.config), id) ? o.set.get(id) : null
    if (!p) parts.push("profile not available yet")
    else if (o.level === "local") parts.push("not contacted (this project is local)")
    else {
      // /models y /key tienen su propio tope de 15 s (CATALOG_MS): --doctor no se queda colgado
      try {
        parts.push(`/models ok (${(await p.refreshModels()).length})`)
      } catch (e) {
        // el mensaje puede citar la respuesta del proveedor: se redacta por si trae una llave
        parts.push(`/models failed (${redactSecrets((e as Error).message, o.secrets.values()).text})`)
      }
      try {
        const k = await p.keyInfo()
        if (k.rpdRemaining !== undefined && k.rpdLimit !== undefined) parts.push(`today: ${k.rpdRemaining}/${k.rpdLimit} free requests left`)
        else if (k.rpdLimit !== undefined) parts.push(`free requests: ${k.rpdLimit}/day`)
      } catch {
        // sin /key
      }
    }
    const c = o.consent.get(id)
    parts.push(`consent: ${c === undefined ? "not asked yet" : c ? "yes" : "no"}`)
    out.push(`  ${name} ${parts.join(" · ")}`)
  }
  return out
}

export const privacyLine = (r: PrivacyResolution, project: string) => `privacy      this project (${project}): ${r.level} (${r.source})`

/**
 * El buscador de web_search (tarea WS): Brave con la llave (de dónde viene, nunca la llave) o DuckDuckGo sin llave. Sin
 * contactar a nadie; en un proyecto local (sin web.inLocal) se dice que no se usa.
 */
export function searchLine(o: { secrets: Secrets; config: ChimpConfig; level: PrivacyLevel }): string {
  const s = o.config.web.search
  const key = o.secrets.get("brave") !== undefined
  const what =
    s.provider === "duckduckgo"
      ? "duckduckgo (web.search.provider)"
      : key
        ? `brave ${o.secrets.describe("brave")}`
        : s.provider === "brave"
          ? `brave: ${o.secrets.describe("brave")}`
          : "duckduckgo (no key; set a Brave key for reliability: chimp --set-key brave)"
  const local = o.level === "local" && !o.config.web.inLocal ? " · not used (this project is local)" : ""
  return `search       ${what}${local}`
}
