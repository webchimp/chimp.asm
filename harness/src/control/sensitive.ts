// En una sesión que va a la nube, leer rutas sensibles pregunta aunque estén dentro de la carpeta (spec SP5 §7.5): el
// contenido viajaría al proveedor.
import { basename } from "node:path"
import type { GuardCall, GuardCheck, ToolGuard } from "../core/tool-runner"

const SENSITIVE = [/^\.env/i, /\.pem$/i, /\.key$/i, /^id_/i, /secret/i, /^credentials/i, /^\.npmrc$/i, /^\.netrc$/i]
export const isSensitivePath = (p: string) => SENSITIVE.some((re) => re.test(basename(p)))

export class SensitiveReadGuard implements ToolGuard {
  readonly name = "sensitive-read"
  /** `target()`: "<proveedor> · <modelo>" cuando la sesión activa es la de la nube; null con el motor local. */
  constructor(private o: { cwd: string; target: () => string | null }) {}
  async check(c: GuardCall): Promise<GuardCheck | void> {
    if (c.name !== "read_file") return
    const t = this.o.target()
    if (!t) return
    const p = c.tool.paths(c.args, this.o.cwd)[0]
    if (p && isSensitivePath(p)) return { kind: "ask", note: `the content will be sent to ${t}`, rule: `read_file=${p}` }
  }
}
