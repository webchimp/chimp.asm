// En una sesión que va a la nube, leer rutas sensibles pregunta aunque estén dentro de la carpeta (spec SP5 §7.5): el
// contenido viajaría al proveedor. Cuenta el nombre de la ruta y el del destino final de sus enlaces (notes.txt -> .env
// es tan sensible como .env), y también grep cuando busca dentro de un solo archivo sensible.
import { realpathSync, statSync } from "node:fs"
import { basename } from "node:path"
import type { GuardCall, GuardCheck, ToolGuard } from "../core/tool-runner"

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

/** Un archivo regular (siguiendo enlaces): grep sobre una carpeta no pregunta. */
function isFile(p: string): boolean {
  try {
    return statSync(p).isFile()
  } catch {
    return false
  }
}

export class SensitiveReadGuard implements ToolGuard {
  readonly name = "sensitive-read"
  /** `target()`: "<proveedor> · <modelo>" cuando la sesión activa es la de la nube; null con el motor local. */
  constructor(private o: { cwd: string; target: () => string | null }) {}
  /** Con la nube activa, grep sobre una carpeta (o sin ruta) salta los archivos sensibles sin preguntar. */
  runCtx(c: GuardCall): { skipSensitive: true } | void {
    if (c.name !== "grep" || !this.o.target()) return
    const p = c.tool.paths(c.args, this.o.cwd)[0]
    if (p && isFile(p)) return
    return { skipSensitive: true }
  }
  async check(c: GuardCall): Promise<GuardCheck | void> {
    // view_image (Task 50): la imagen también viaja al proveedor
    if (c.name !== "read_file" && c.name !== "grep" && c.name !== "view_image") return
    // grep sin "path" busca en la carpeta de trabajo: no es un archivo
    if (c.name === "grep" && typeof c.args.path !== "string") return
    const t = this.o.target()
    if (!t) return
    const p = c.tool.paths(c.args, this.o.cwd)[0]
    if (!p || !isSensitivePath(p)) return
    if (c.name === "grep" && !isFile(p)) return
    return { kind: "ask", note: `the content will be sent to ${t}`, rule: `${c.name}=${p}` }
  }
}
