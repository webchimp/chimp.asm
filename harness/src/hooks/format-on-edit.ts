// Formateador al editar (spec SP5 §11.6), apagado por omisión. Mismo permiso que la verificación (regla format:<comando>).
// Si cambió el archivo, el modelo lo sabe (si no, su siguiente edit_file con old_string exacto fallaría).
//
// Seguridad (igual que verify.ts):
// - Los programas se buscan con trustedProgram (PATH de solo entradas absolutas, fuera del proyecto). La única excepción
//   son prettier/biome del propio proyecto (node_modules/.bin): es código del repositorio, así que corren solo tras el
//   diálogo (que muestra el argv exacto) o con una regla format:<ruta absoluta ...> del usuario.
// - Los formateadores propios salen solo de la configuración del usuario (<proyecto>/.chimp/config.json no habilita
//   ni permite ninguno) y piden permiso la primera vez.
// - Corre con argv (sin shell salvo el `/bin/sh -c` de un comando propio), con hookEnv (sin llaves), un PATH sin entradas
//   del proyecto, su propio grupo de procesos (tope de tiempo y Esc lo matan) y tope de salida. Con la jaula de bash
//   activa, dentro de ella (runSandboxed): el prettier/biome del proyecto solo escribe en el proyecto.
// - El respaldo de /undo (SnapshotGuard.check) se toma antes de la herramienta, así que /undo deja el archivo como antes
//   de la edición y del formateo. El modo plan no edita (solo .chimp/plans): lo de .chimp nunca se formatea.
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs"
import { extname, isAbsolute, join, relative, sep } from "node:path"
import type { AgentEvent } from "../agent/events"
import type { ExtCommand } from "../config-sections"
import type { GuardCall, ToolGuard } from "../core/tool-runner"
import { autoAllowPath } from "../permissions"
import type { BashSandbox, ToolOutput } from "../tools/types"
import { diffStats, unifiedDiff } from "../tools/util"
import { hookEnv } from "./runner"
import { runSandboxed, type SessionAnswers, type VerifyCmd } from "./verify"

const FORMAT_TIMEOUT_MS = 30_000
/** Un archivo más grande no se formatea ni se compara. */
const MAX_BYTES = 2 << 20
const SAFE_PATH = "/usr/local/bin:/usr/bin:/bin"
const PRETTIER_EXTS = [".js", ".jsx", ".mjs", ".cjs", ".ts", ".tsx", ".css", ".scss", ".html", ".md", ".json", ".vue", ".svelte"]

export function detectFormatter(file: string, project: string, o: { which: (b: string) => string | null; custom: boolean | ExtCommand[] }): VerifyCmd | null {
  if (o.custom === false) return null
  const ext = extname(file).toLowerCase()
  const mk = (label: string, argv: string[], rule = `format:${label}`): VerifyCmd => ({ label, argv, cwd: project, timeoutMs: FORMAT_TIMEOUT_MS, rule, perFile: true })
  if (Array.isArray(o.custom)) {
    const c = o.custom.find((x) => x.ext.some((e) => e.toLowerCase() === ext))
    return c ? mk(c.command.trim().split(/\s+/)[0]!, ["/bin/sh", "-c", c.command], `format:${c.command}`) : null
  }
  const pkg = join(project, "package.json")
  const bin = (n: string) => (existsSync(join(project, "node_modules", ".bin", n)) ? join(project, "node_modules", ".bin", n) : null)
  if (PRETTIER_EXTS.includes(ext)) {
    let declared = false
    try {
      declared = existsSync(pkg) && /"prettier"/.test(readFileSync(pkg, "utf8"))
    } catch {
      // package.json ilegible
    }
    const prettier = bin("prettier")
    // código del proyecto: la regla lleva la ruta exacta (un `format:prettier` del usuario no lo deja correr sin diálogo)
    if (declared && prettier) return mk("prettier", [prettier, "--write", file], `format:${prettier} --write`)
    const biome = bin("biome")
    if (biome && (existsSync(join(project, "biome.json")) || existsSync(join(project, "biome.jsonc")))) return mk("biome", [biome, "format", "--write", file], `format:${biome} format --write`)
  }
  const w = (b: string) => o.which(b)
  if (ext === ".py" && w("ruff")) return mk("ruff format", [w("ruff")!, "format", file])
  if (ext === ".go" && w("gofmt")) return mk("gofmt", [w("gofmt")!, "-w", file])
  if (ext === ".rs" && w("rustfmt")) return mk("rustfmt", [w("rustfmt")!, file])
  return null
}

export interface FormatGuardOptions {
  project: string
  cwd: string
  /** hooks.builtin.format de la configuración del usuario; se lee en cada edición. */
  config: () => boolean | ExtCommand[]
  which: (b: string) => string | null
  /** true/"session" sí (solo esta vez / ya no se pregunta), false no (apagado en la sesión), null sin respuesta. */
  ask: (label: string, rule: string, v: VerifyCmd, toolId: string) => Promise<boolean | "session" | null>
  emit: (e: AgentEvent) => void
  notice?: (t: string) => void
  signal?: () => AbortSignal
  providers?: Record<string, { keyEnv?: string }>
  /** Las respuestas de la sesión compartidas con otras guardias (las del padre y sus hijos); sin ellas, unas propias. */
  session?: SessionAnswers
  /** La jaula de bash de la corrida: activa, el formateador corre dentro (runSandboxed, como el verificador). */
  sandbox?: () => BashSandbox | null | undefined
  /** Solo pruebas: en lugar de detectFormatter. */
  detect?: (file: string) => VerifyCmd | null
}

export class FormatGuard implements ToolGuard {
  readonly name = "format"
  private allowed: Set<string>
  private off: Set<string>
  constructor(private o: FormatGuardOptions) {
    this.allowed = o.session?.allowed ?? new Set()
    this.off = o.session?.off ?? new Set()
  }

  private inProject(p: string): boolean {
    const inside = (root: string, file: string) => {
      const r = relative(root, file)
      return r !== "" && r !== ".." && !r.startsWith(".." + sep) && !isAbsolute(r) ? r : null
    }
    let r = inside(this.o.project, p)
    if (r !== null) {
      // un enlace simbólico que sale del proyecto tampoco
      try {
        r = inside(realpathSync(this.o.project), realpathSync(p))
      } catch {
        return false
      }
    }
    return r !== null && !r.split(sep).includes(".chimp")
  }

  async afterRun(c: GuardCall, out: ToolOutput): Promise<string | void> {
    if (!out.ok || (c.name !== "write_file" && c.name !== "edit_file")) return
    const cfg = this.o.config()
    if (cfg === false && !this.o.detect) return
    let file: string | undefined
    try {
      file = c.tool.paths(c.args, this.o.cwd)[0]
    } catch {
      return
    }
    if (!file || !this.inProject(file)) return
    const f = this.o.detect ? this.o.detect(file) : detectFormatter(file, this.o.project, { which: this.o.which, custom: cfg })
    if (!f || this.off.has(f.rule)) return
    let before: string
    try {
      if (statSync(file).size > MAX_BYTES) return
      before = readFileSync(file, "utf8")
    } catch {
      return
    }
    if (!this.allowed.has(f.rule)) {
      const a = await this.o.ask(f.label, f.rule, f, c.id)
      if (a === null) return
      if (!a) {
        this.off.add(f.rule)
        this.o.notice?.(`the ${f.label} formatter is off for this session`)
        return
      }
      if (a === "session") this.allowed.add(f.rule)
    }
    const signal = this.o.signal?.()
    const name = `format ${f.label}`
    this.o.emit({ type: "hook-start", toolId: c.id, name })
    const t0 = performance.now()
    const env = hookEnv({ project: this.o.project, file, ...(this.o.providers ? { providers: this.o.providers } : {}) })
    env.PATH = autoAllowPath(this.o.project) ?? SAFE_PATH
    const r = await runSandboxed(f, { env, sandbox: this.o.sandbox?.(), sessionCwd: this.o.cwd, ...(signal ? { signal } : {}) })
    const ms = Math.round(performance.now() - t0)
    const end = (ok: boolean, text?: string) => this.o.emit({ type: "hook-end", toolId: c.id, name, ok, ms, ...(text ? { text } : {}) })
    if (r.aborted || signal?.aborted) return void end(false)
    if (r.failed !== undefined) {
      this.off.add(f.rule)
      end(false)
      this.o.notice?.(`the ${f.label} formatter could not start and is off for this session (${r.failed})`)
      return
    }
    if (r.timedOut) {
      this.off.add(f.rule)
      end(false)
      this.o.notice?.(`the ${f.label} formatter hung and is off for this session`)
      return
    }
    let after = before
    try {
      after = readFileSync(file, "utf8")
    } catch {
      // el formateador borró el archivo: nada que comparar
    }
    const diff = before === after ? "" : unifiedDiff(this.o.project ? relative(this.o.project, file) || file : file, before, after)
    end(r.code === 0, diff || undefined)
    if (!diff) return
    const { added, removed } = diffStats(diff)
    return `[format ${f.label}] the file was reformatted (${Math.max(added, removed)} lines changed); read it again before editing it.`
  }
}
