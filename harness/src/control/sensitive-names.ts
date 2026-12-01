// Los nombres de archivo sensibles (spec SP5 §7.5): la única lista. Módulo hoja (solo node:fs y node:path): lo usan grep,
// el servidor estático de las capturas y la guarda de control/sensitive.ts sin formar un ciclo con permissions.ts.
import { realpathSync } from "node:fs"
import { basename } from "node:path"

/** Nombres sensibles como globs de nombre (sin mayúsculas/minúsculas): la única lista; rg los recibe como --iglob. */
export const SENSITIVE_GLOBS = [".env*", "*.pem", "*.key", "id_*", "*secret*", "credentials*", ".npmrc", ".netrc", ".git-credentials", ".pgpass"]

const globToRe = (g: string) => new RegExp("^" + g.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*") + "$", "i")
const SENSITIVE = SENSITIVE_GLOBS.map(globToRe)

/** El nombre (último componente) de la ruta es sensible. */
export const sensitiveName = (p: string) => SENSITIVE.some((re) => re.test(basename(p)))

/** La ruta o, si existe, el destino final de sus enlaces tiene nombre sensible. */
export function isSensitivePath(p: string): boolean {
  if (sensitiveName(p)) return true
  try {
    return sensitiveName(realpathSync(p))
  } catch {
    // no existe (o no se puede resolver): solo cuenta su nombre
    return false
  }
}
