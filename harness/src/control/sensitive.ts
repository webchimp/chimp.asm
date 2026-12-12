// En una sesión que va a la nube, leer rutas sensibles pregunta aunque estén dentro de la carpeta (spec SP5 §7.5): el
// contenido viajaría al proveedor. Cuenta el nombre de la ruta y el del destino final de sus enlaces (notes.txt -> .env
// es tan sensible como .env), y también grep cuando busca dentro de un solo archivo sensible. Un bash de solo lectura que
// mostraría un archivo sensible o leería toda una carpeta también pregunta (cloudReadRisk). En el modo de permiso auto, un
// bash que el modo permitió puede ser cualquier comando: se revisan todas sus palabras (autoCloudRisk, también tras
// tuberías, $(…) y sh -c).
import { statSync } from "node:fs"
import type { GuardCall, GuardCheck, ToolGuard } from "../core/tool-runner"
import { cloudReadRisk, type Decision } from "../permissions"
import { autoCloudRisk, isModeAllow } from "./permission-modes"
import { isSensitivePath } from "./sensitive-names"

// la lista y sus pruebas viven en un módulo hoja (grep y el servidor estático lo importan sin el ciclo
// permissions → config → tools → grep); aquí se reexportan para los que ya las tomaban de este módulo
export { isSensitivePath, SENSITIVE_GLOBS, sensitiveName } from "./sensitive-names"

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
  /** También revisa los comandos `!` de skills y comandos: su salida va en el prompt que viaja a la nube. */
  readonly exec = true
  /** `target()`: "<proveedor> · <modelo>" cuando la sesión activa es la de la nube; null con el motor local.
   * `sessionLine`: la línea que un session_send hace correr (lo escrito antes sin Enter más el texto: PermissionPolicy). */
  constructor(private o: { cwd: string; target: () => string | null; sessionLine?: (args: Record<string, unknown>) => string }) {}

  /**
   * bash con la nube activa (I1): un comando de solo lectura que mostraría un archivo sensible (`cat .env`) o leería
   * recursivamente una carpeta (`grep -r`, `rg`) pregunta, aunque la política lo auto-permita: su salida viaja al proveedor.
   * Con el motor local no cambia nada.
   */
  private checkBash(c: GuardCall, t: string, d?: Decision): GuardCheck | void {
    // las sesiones de terminal (SP10): el comando de session_start y la línea que corre session_send (no solo su texto:
    // `cat .e` sin Enter y luego `nv` es `cat .env`), como bash (su pantalla vuelve al modelo con session_start,
    // session_send y session_read)
    const cmd = c.name === "session_send" ? (this.o.sessionLine?.(c.args) ?? String(c.args.text ?? "")) : String(c.args.command ?? "")
    const dir = c.tool.paths(c.args, this.o.cwd)[0] ?? this.o.cwd
    // un comando que permitió el modo auto puede ser cualquiera (tuberías, $(…), sh -c): se revisan todas sus palabras
    const r = cloudReadRisk(cmd, dir, isSensitivePath) ?? (d && isModeAllow(d) ? autoCloudRisk(cmd, dir, isSensitivePath) : null)
    if (!r) return
    const note =
      r.kind === "sensitive"
        ? `${r.path} looks like a sensitive file: its content would be sent to ${t}`
        : `${r.prog} reads every file under the folder: it may send sensitive files such as .env to ${t}`
    return { kind: "ask", note, rule: `bash=${cmd.trim()}` }
  }
  /** Con la nube activa, grep sobre una carpeta (o sin ruta) salta los archivos sensibles sin preguntar. */
  runCtx(c: GuardCall): { skipSensitive: true } | void {
    if (c.name !== "grep" || !this.o.target()) return
    const p = c.tool.paths(c.args, this.o.cwd)[0]
    if (p && isFile(p)) return
    return { skipSensitive: true }
  }
  async check(c: GuardCall, d?: Decision): Promise<GuardCheck | void> {
    if (c.name === "bash" || c.name === "session_start" || c.name === "session_send") {
      const t = this.o.target()
      return t ? this.checkBash(c, t, d) : undefined
    }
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
