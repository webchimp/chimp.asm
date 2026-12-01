// Detector de impeccable (spec SP5 §11.4): activo si la skill está, su lanzador responde al saludo sin descargar nada
// (IMPECCABLE_LAUNCHER_PROBE=1 <launcher> engine-probe) y el proyecto no lo apagó (.impeccable/config.json hook.enabled
// false). Camino preferido: el mismo verbo `hook` que impeccable instala en Claude Code; si no responde, `detect --json`.
//
// Seguridad:
// - El lanzador es código de la skill: solo corre el de una skill PERSONAL llamada impeccable (la instaló el usuario);
//   una skill del proyecto con ese nombre nunca corre (como skills.allow en la Task 39). Corre sin diálogo (hooks.builtin
//   .impeccable "auto" de la configuración del usuario; /hooks impeccable off lo apaga).
// - <proyecto>/.impeccable/config.json (y config.local.json) son entrada NO confiable: se leen con las guardas de
//   trust.ts (archivo regular, sin enlaces, O_NONBLOCK, tope de tamaño, JSON sin prototipo) y solo pueden APAGAR el
//   detector (hook.enabled false); nunca lo encienden ni cambian el lanzador.
// - Corre como un hook (runner.ts): entorno sin llaves ni CLOUDFLARE_API_TOKEN, PATH sin entradas del proyecto, su propio
//   grupo de procesos (tope de tiempo y Esc lo matan entero), tope de salida, los datos de la herramienta solo por stdin
//   (el verbo hook) o como argumentos posicionales (detect), nunca dentro del texto del comando; cwd = la raíz del proyecto.
// - Lo que ve el modelo va etiquetado "[hook impeccable]", sin caracteres de control y con tope (HOOK_TO_MODEL_MAX).
// - La pasada profunda (Stop) solo informa al usuario: nunca sigue el turno (los hooks Stop del usuario conservan la única
//   continuación del turno) y corre a lo más una vez por turno, solo si el turno editó archivos de interfaz.
import { isAbsolute, extname, join, relative, sep } from "node:path"
import { lstatSync, realpathSync, statSync } from "node:fs"
import type { AgentEvent } from "../agent/events"
import type { GuardCall, ToolGuard } from "../core/tool-runner"
import { autoAllowPath } from "../permissions"
import type { Skill } from "../skills/discover"
import type { ToolOutput } from "../tools/types"
import { cutText, hookInput, toolInput } from "./format"
import { clean, HOOK_TO_MODEL_MAX, hookEnv, runHook, type HookResult, type HookSpec } from "./runner"
import { parseBare, readGuarded } from "./trust"
import { runVerifier } from "./verify"

export const UI_EXTS_FALLBACK = [".html", ".htm", ".css", ".scss", ".jsx", ".tsx", ".vue", ".svelte", ".astro"]

const SAFE_PATH = "/usr/local/bin:/usr/bin:/bin"
const PROBE_TIMEOUT_MS = 5000
const HOOK_TIMEOUT_S = 60
const DETECT_TIMEOUT_MS = 60_000
/** Tope de .impeccable/config.json y config.local.json (no confiables). */
const PROJECT_CONFIG_MAX = 64 << 10
const HOOKS_MD_MAX = 256 << 10
/** Extensiones que se toman de reference/hooks.md (cada una de 1 a 8 caracteres tras el punto). */
const MAX_EXTS = 32
const MAX_FINDINGS = 20
const FINDING_MAX = 300
/** Lo que se muestra al usuario de la pasada profunda (una nota corta). */
const STOP_SHOWN_MAX = 1000

export interface ImpeccableStatus {
  active: boolean
  why: string
  launcher?: string
  exts: string[]
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v)
const own = (o: Record<string, unknown>, k: string): unknown => (Object.hasOwn(o, k) ? o[k] : undefined)
/** Comillas de shell para la ruta del lanzador (viene de la carpeta de la skill personal, no del modelo). */
const shq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`

/** El entorno del lanzador: el de los hooks (sin llaves) con un PATH sin entradas del proyecto. */
function launcherEnv(project: string, o: { file?: string; providers?: Record<string, { keyEnv?: string }> } = {}): Record<string, string> {
  const env = hookEnv({ project, ...(o.file ? { file: o.file } : {}), ...(o.providers ? { providers: o.providers } : {}) })
  env.PATH = autoAllowPath(project) ?? SAFE_PATH
  return env
}

/**
 * ¿El proyecto apagó el detector? `.impeccable/config.json` o `.impeccable/config.local.json` con `hook.enabled: false`.
 * Lo que no se puede leer (enlace, FIFO, enorme, JSON inválido) no apaga nada: estos archivos solo pueden apagar.
 */
export function projectDisabled(project: string): boolean {
  const dir = join(project, ".impeccable")
  try {
    // la carpeta no puede ser un enlace (apuntaría fuera del repositorio)
    if (!lstatSync(dir).isDirectory()) return false
  } catch {
    return false
  }
  for (const f of ["config.json", "config.local.json"]) {
    const r = readGuarded(join(dir, f), PROJECT_CONFIG_MAX, false)
    if (r === null || "problem" in r) continue
    try {
      const v = parseBare(r.text)
      const hook = isObj(v) ? own(v, "hook") : undefined
      if (isObj(hook) && own(hook, "enabled") === false) return true
    } catch {
      // JSON inválido: se ignora (impeccable hace lo mismo)
    }
  }
  return false
}

/** Las extensiones de interfaz que lista `<skill>/reference/hooks.md` (entre comillas invertidas), o la lista de respaldo. */
function skillExts(dir: string): string[] {
  const r = readGuarded(join(dir, "reference", "hooks.md"), HOOKS_MD_MAX, true)
  if (r === null || "problem" in r) return UI_EXTS_FALLBACK
  const found = [...new Set([...r.text.matchAll(/`(\.[a-z0-9]{1,8})`/g)].map((m) => m[1]!))].slice(0, MAX_EXTS)
  return found.length ? found : UI_EXTS_FALLBACK
}

/** El saludo: `IMPECCABLE_LAUNCHER_PROBE=1 sh <launcher> engine-probe` (no descarga nada), con tope de 5 s. */
async function defaultProbe(launcher: string, project: string, providers?: Record<string, { keyEnv?: string }>): Promise<boolean> {
  const env = { ...launcherEnv(project, providers ? { providers } : {}), IMPECCABLE_LAUNCHER_PROBE: "1" }
  const r = await runVerifier({ label: "impeccable engine-probe", argv: ["/bin/sh", launcher, "engine-probe"], cwd: project, timeoutMs: PROBE_TIMEOUT_MS, rule: "impeccable" }, { env })
  return r.failed === undefined && !r.timedOut && r.code === 0
}

export async function impeccableStatus(o: {
  skill: Skill | undefined
  project: string
  setting: "auto" | boolean
  probe?: (launcher: string) => Promise<boolean>
  providers?: Record<string, { keyEnv?: string }>
}): Promise<ImpeccableStatus> {
  const off = (why: string, launcher?: string): ImpeccableStatus => ({ active: false, why, ...(launcher ? { launcher } : {}), exts: [] })
  if (o.setting === false) return off("off (hooks.builtin.impeccable)")
  if (!o.skill) return off("the impeccable skill is not installed")
  // el lanzador es código: solo el de una instalación personal (una skill del repositorio no corre nada)
  if (o.skill.scope !== "personal") return off(`the impeccable skill comes from the project (${o.skill.source}); only a personal install runs`)
  const launcher = join(o.skill.dir, "scripts", "impeccable")
  try {
    if (!statSync(launcher).isFile()) return off("the skill has no scripts/impeccable launcher")
  } catch {
    return off("the skill has no scripts/impeccable launcher")
  }
  if (projectDisabled(o.project)) return off("off in .impeccable/config.json")
  const probe = o.probe ?? ((l: string) => defaultProbe(l, o.project, o.providers))
  let answered = false
  try {
    answered = await probe(launcher)
  } catch {
    answered = false
  }
  if (!answered) return off("its engine is not downloaded yet: run `impeccable context` once (with permission) to enable it", launcher)
  return { active: true, why: "on", launcher, exts: skillExts(o.skill.dir) }
}

const hookSpec = (launcher: string, event: "PostToolUse" | "Stop"): HookSpec => ({
  name: "impeccable",
  command: `/bin/sh ${shq(launcher)} hook`,
  timeoutS: HOOK_TIMEOUT_S,
  source: "builtin",
  event,
})

/** La pasada profunda (Stop): el verbo `hook` con la entrada de Stop de Claude Code. */
export function runImpeccableStop(o: {
  launcher: string
  project: string
  cwd: string
  sessionId: string
  signal?: AbortSignal
  providers?: Record<string, { keyEnv?: string }>
}): Promise<HookResult> {
  return runHook(hookSpec(o.launcher, "Stop"), hookInput({ sessionId: o.sessionId, cwd: o.cwd, event: "Stop", stopActive: false }), {
    cwd: o.project,
    env: launcherEnv(o.project, o.providers ? { providers: o.providers } : {}),
    ...(o.signal ? { signal: o.signal } : {}),
  })
}

/** Lo que ve el modelo de `detect --json`: `- line N regla: mensaje`, hasta MAX_FINDINGS. null si no es una lista. */
export function summarizeFindings(json: string): string | null {
  let v: unknown
  try {
    v = JSON.parse(json)
  } catch {
    return null
  }
  const list = Array.isArray(v) ? v : isObj(v) && Array.isArray(v.findings) ? (v.findings as unknown[]) : null
  if (list === null) return null
  const one = (s: unknown, n: number) => cutText(clean(String(s)).replace(/\s+/g, " ").trim(), n)
  const lines = list
    .filter(isObj)
    .slice(0, MAX_FINDINGS)
    .map((f) => {
      const line = typeof f.line === "number" && Number.isFinite(f.line) ? String(f.line) : "?"
      const rule = one(f.rule ?? f.id ?? "rule", 80) || "rule"
      return `- line ${line} ${rule}: ${one(f.message ?? "", FINDING_MAX)}`
    })
  if (lines.length === 0) return ""
  if (list.length > MAX_FINDINGS) lines.push(`… ${list.length - MAX_FINDINGS} more`)
  const text = `[hook impeccable]\n${lines.join("\n")}`
  return text.length > HOOK_TO_MODEL_MAX ? cutText(text, HOOK_TO_MODEL_MAX) : text
}

export interface ImpeccableGuardOptions {
  /** El lanzador y las extensiones (de impeccableStatus); sin lanzador, la guardia empieza apagada (ImpeccableGuard.set). */
  launcher?: string
  exts?: string[]
  /** La raíz del proyecto (cwd del lanzador, CHIMP_PROJECT_DIR). */
  project: string
  /** La carpeta de trabajo (las rutas de las herramientas son relativas a ella). */
  cwd: string
  sessionId: () => string
  /** La línea en la tarjeta de la edición (hook-start/hook-end, como los hooks del usuario). */
  emit?: (e: AgentEvent) => void
  notice?: (t: string, level: "info" | "warn") => void
  /** Se aborta con Esc. */
  signal?: () => AbortSignal
  /** config.providers: sus `keyEnv` tampoco llegan al entorno. */
  providers?: Record<string, { keyEnv?: string }>
}

type Pass = { kind: "ok"; text: string } | { kind: "failed"; why: string } | { kind: "aborted" }

export class ImpeccableGuard implements ToolGuard {
  readonly name = "impeccable"
  private target: { launcher: string; exts: string[] } | null
  /** El verbo `hook` no respondió una vez: el resto de la sesión, `detect --json`. */
  private hookBroken = false
  /** Ni el verbo hook ni detect respondieron: apagado en la sesión. */
  private off = false
  /** Este turno editó un archivo de interfaz (la pasada profunda solo corre entonces). */
  private uiEdited = false

  constructor(private o: ImpeccableGuardOptions) {
    this.target = o.launcher ? { launcher: o.launcher, exts: o.exts ?? UI_EXTS_FALLBACK } : null
  }

  /** Lo fija el controlador según impeccableStatus (null: apagado); un cambio vuelve a probar el verbo hook. */
  set(t: { launcher: string; exts: string[] } | null): void {
    this.target = t
    this.hookBroken = false
    this.off = false
  }

  get active(): boolean {
    return this.target !== null && !this.off
  }

  private aborted(): boolean {
    return this.o.signal?.().aborted === true
  }

  /** Dentro del proyecto (también por la ruta real) y fuera de .chimp (lo único que edita el modo plan). */
  private inProject(p: string): boolean {
    const inside = (root: string, file: string) => {
      const r = relative(root, file)
      return r !== "" && r !== ".." && !r.startsWith(".." + sep) && !isAbsolute(r) ? r : null
    }
    let r = inside(this.o.project, p)
    if (r !== null) {
      try {
        r = inside(realpathSync(this.o.project), realpathSync(p))
      } catch {
        return false
      }
    }
    return r !== null && !r.split(sep).includes(".chimp")
  }

  private async viaHook(launcher: string, input: Record<string, unknown>, file: string): Promise<Pass> {
    const signal = this.o.signal?.()
    const r = await runHook(hookSpec(launcher, "PostToolUse"), input, {
      cwd: this.o.project,
      env: launcherEnv(this.o.project, { file, ...(this.o.providers ? { providers: this.o.providers } : {}) }),
      ...(signal ? { signal } : {}),
    })
    if (signal?.aborted) return { kind: "aborted" }
    // exit 2 con stderr (lo que el hook le dice al modelo) también es una respuesta
    if (r.toModel) return { kind: "ok", text: r.toModel }
    if (r.block) return { kind: "ok", text: `[hook impeccable]\n${r.block}` }
    if (r.ok) {
      if (r.toUser) this.o.notice?.(r.toUser, "info")
      return { kind: "ok", text: "" }
    }
    return { kind: "failed", why: r.toUser ?? "no answer" }
  }

  private async viaDetect(launcher: string, file: string): Promise<Pass> {
    const signal = this.o.signal?.()
    // el archivo y el lanzador van como argumentos posicionales ($0, $1), nunca dentro del texto del comando; stderr fuera
    const r = await runVerifier(
      { label: "impeccable detect", argv: ["/bin/sh", "-c", 'exec /bin/sh "$0" detect --json "$1" 2>/dev/null', launcher, file], cwd: this.o.project, timeoutMs: DETECT_TIMEOUT_MS, rule: "impeccable" },
      { env: launcherEnv(this.o.project, { file, ...(this.o.providers ? { providers: this.o.providers } : {}) }), ...(signal ? { signal } : {}) },
    )
    if (r.aborted || signal?.aborted) return { kind: "aborted" }
    if (r.failed !== undefined) return { kind: "failed", why: r.failed }
    if (r.timedOut) return { kind: "failed", why: `timed out after ${DETECT_TIMEOUT_MS / 1000} s` }
    // detect puede salir con 1 cuando encuentra algo: cuenta la lista, no el código
    const text = summarizeFindings(r.out.trim())
    if (text !== null) return { kind: "ok", text }
    return r.code === 0 ? { kind: "ok", text: "" } : { kind: "failed", why: `exit code ${r.code}` }
  }

  async afterRun(c: GuardCall, out: ToolOutput): Promise<string | void> {
    if (!out.ok || (c.name !== "write_file" && c.name !== "edit_file")) return
    const t = this.target
    if (!t || this.off) return
    let file: string | undefined
    try {
      file = c.tool.paths(c.args, this.o.cwd)[0]
    } catch {
      return
    }
    if (!file || !t.exts.includes(extname(file).toLowerCase()) || !this.inProject(file)) return
    if (this.aborted() || projectDisabled(this.o.project)) return
    this.uiEdited = true
    this.o.emit?.({ type: "hook-start", toolId: c.id, name: this.name })
    const t0 = performance.now()
    const end = (ok: boolean, text?: string) => this.o.emit?.({ type: "hook-end", toolId: c.id, name: this.name, ok, ms: Math.round(performance.now() - t0), ...(text ? { text } : {}) })
    let r: Pass = { kind: "failed", why: "" }
    if (!this.hookBroken) {
      const input = hookInput({ sessionId: this.o.sessionId(), cwd: this.o.cwd, event: "PostToolUse", tool: { name: c.name, args: toolInput(c.name, c.args, this.o.cwd), ok: true, output: out.output } })
      r = await this.viaHook(t.launcher, input, file)
      if (r.kind === "failed") {
        this.hookBroken = true
        this.o.notice?.(`impeccable: its hook verb did not answer (${r.why.replace(/^hook impeccable /, "")}); detect --json is used for the rest of the session`, "info")
      }
    }
    if (r.kind === "failed") r = await this.viaDetect(t.launcher, file)
    if (r.kind === "aborted") return void end(false)
    if (r.kind === "failed") {
      this.off = true
      end(false)
      this.o.notice?.(`the impeccable detector did not answer and is off for this session (${r.why})`, "warn")
      return
    }
    end(true, r.text || undefined)
    return r.text || undefined
  }

  turnStart(): void {
    this.uiEdited = false
  }

  /**
   * La pasada profunda al terminar la respuesta (Stop): solo si este turno editó archivos de interfaz, a lo más una vez
   * por turno, por el verbo hook. Devuelve la nota corta para el usuario (el núcleo la muestra; no sigue el turno).
   */
  async stopPass(): Promise<string | null> {
    const t = this.target
    const edited = this.uiEdited
    this.uiEdited = false
    if (!t || !edited || this.off || this.hookBroken || this.aborted() || projectDisabled(this.o.project)) return null
    const signal = this.o.signal?.()
    const r = await runImpeccableStop({
      launcher: t.launcher,
      project: this.o.project,
      cwd: this.o.cwd,
      sessionId: this.o.sessionId(),
      ...(signal ? { signal } : {}),
      ...(this.o.providers ? { providers: this.o.providers } : {}),
    })
    if (signal?.aborted) return null
    const text = r.toModel ?? (r.block ? `[hook impeccable]\n${clean(r.block)}` : r.ok ? r.toUser : undefined)
    if (!text) return null
    return text.length > STOP_SHOWN_MAX ? `${cutText(text, STOP_SHOWN_MAX)} …` : text
  }
}
