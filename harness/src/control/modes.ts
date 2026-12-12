// Modos build y plan (spec SP5 §14.2). En plan: herramientas de lectura, bash solo con los comandos de solo lectura que hoy
// no preguntan, write_file solo dentro de .chimp/plans/; lo demás se niega por política, sin diálogo. La línea del modo va
// en un bloque <mode> de cada mensaje del usuario (Decisión 4: nunca en el prompt de sistema).
//
// Rutas de los planes (write_file en plan): la carpeta de planes es `<raíz>/.chimp/plans` de la raíz del proyecto o de la
// carpeta de trabajo (las instrucciones del modelo dicen ".chimp/plans/<name>.md", relativo a la carpeta de trabajo). Se
// compara el DESTINO REAL de la escritura (targetIdentity: sigue los enlaces de las carpetas y el del último componente; un
// enlace colgante nunca cuenta como dentro) contra la ruta real de la carpeta de planes; si `.chimp` o `.chimp/plans` es un
// enlace (o no es una carpeta), ninguna escritura vale: un `.chimp/plans -> ..` haría pasar cualquier archivo del proyecto.
// Un archivo existente con más de un enlace duro (podría ser otro archivo del proyecto) tampoco. La comparación es exacta:
// en drvfs (sin distinción de mayúsculas) ".chimp/Plans" se niega, del lado seguro.
import { lstatSync, readdirSync, realpathSync } from "node:fs"
import { isAbsolute, join, relative, resolve, sep } from "node:path"
import type { ModeSpec } from "../config-sections"
import type { GuardCall, GuardCheck, ToolGuard } from "../core/tool-runner"
import type { Decision } from "../permissions"
import { levelAllows, type DataPolicy, type PrivacyLevel, type TaskClass } from "../providers/types"
import { targetIdentity } from "../tools/util"

export type Mode = "build" | "plan"
export const PLAN_DIR = ".chimp/plans"
export const PLAN_DENIED = "plan mode: not allowed; describe the change in the plan instead"
// session_read (SP10) lee las sesiones de terminal; session_start, session_send y session_stop se niegan en plan
const READ_TOOLS = new Set(["read_file", "list_dir", "glob", "grep", "skill", "view_image", "web_fetch", "web_search", "job_output", "session_read"])
/** Los motivos de permissions.ts de un bash auto-permitido (el clasificador de solo lectura de siempre). */
const READ_ONLY_BASH = new Set(["read-only command", "read-only git command"])
/** Holgura de las fechas de los archivos: el reloj del sistema de archivos puede ir unos milisegundos detrás de Date.now(). */
export const PLAN_MTIME_SLACK_MS = 2000

/** `p` está dentro de `dir` (los dos ya resueltos), sin ser la carpeta misma. */
function strictlyInside(p: string, dir: string): boolean {
  const r = relative(dir, p)
  return r !== "" && r !== ".." && !r.startsWith(".." + sep) && !isAbsolute(r)
}

/** La ruta real de la carpeta de planes de `base`, o null si `.chimp` o `.chimp/plans` existe y no es una carpeta de verdad. */
function planDirOf(base: string): string | null {
  let root: string
  try {
    root = realpathSync(base)
  } catch {
    root = resolve(base)
  }
  let cur = root
  for (const part of PLAN_DIR.split("/")) {
    cur = join(cur, part)
    try {
      const st = lstatSync(cur)
      if (st.isSymbolicLink() || !st.isDirectory()) return null
    } catch {
      // todavía no existe: write_file la crea
      break
    }
  }
  return join(root, ...PLAN_DIR.split("/"))
}

export class PlanModeGuard implements ToolGuard {
  readonly name = "plan-mode"
  /** Los comandos `!` de skills y comandos también pasan por aquí (Task 37): en plan, solo los de solo lectura. */
  readonly exec = true
  constructor(private o: { mode: () => Mode; cwd: string; project: string }) {}

  /** ¿Escribir en `p` deja el archivo dentro de una carpeta de planes? */
  private inPlans(p: string): boolean {
    const target = targetIdentity(p)
    if (target.startsWith("dangling ")) return false
    for (const base of new Set([this.o.project, this.o.cwd])) {
      const dir = planDirOf(base)
      if (dir === null || !strictlyInside(target, dir)) continue
      try {
        const st = lstatSync(target)
        if (!st.isFile() || st.nlink > 1) return false
      } catch {
        // archivo nuevo
      }
      return true
    }
    return false
  }

  async check(c: GuardCall, d: Decision): Promise<GuardCheck | void> {
    if (this.o.mode() !== "plan" || READ_TOOLS.has(c.name)) return
    // un subagente explore es de solo lectura (sus herramientas son las de lectura); uno general puede escribir: se niega
    if (c.name === "task" && c.args.type === "explore") return
    // un trabajo en segundo plano no es de solo lectura aunque el comando lo sea: en plan se niega
    if (c.name === "bash" && d.kind === "allow" && READ_ONLY_BASH.has(d.reason) && c.args.run_in_background !== true) return
    if (c.name === "write_file") {
      let paths: string[] = []
      try {
        paths = c.tool.paths(c.args, this.o.cwd)
      } catch {
        // ruta inválida: se niega
      }
      if (paths.length > 0 && paths.every((p) => this.inPlans(p))) return
    }
    return { kind: "deny", output: `Error: ${PLAN_DENIED}.` }
  }
}

/** El plan .md más nuevo de `<base>/.chimp/plans` escrito entre `since` y `until` (ms, con holgura), con su fecha; o null. */
function newestPlan(base: string, since: number, until = Infinity): { name: string; t: number } | null {
  const dir = planDirOf(base)
  if (dir === null) return null
  let best: { name: string; t: number } | null = null
  let names: string[]
  try {
    names = readdirSync(dir)
  } catch {
    return null
  }
  for (const f of names) {
    // el nombre va en el mensaje al modelo: sin saltos de línea ni otros caracteres de control
    if (!f.endsWith(".md") || /[\u0000-\u001f\u007f]/.test(f)) continue
    try {
      const st = lstatSync(join(dir, f))
      const inWindow = st.mtimeMs >= since - PLAN_MTIME_SLACK_MS && st.mtimeMs <= until + PLAN_MTIME_SLACK_MS
      if (st.isFile() && inWindow && (!best || st.mtimeMs > best.t)) best = { name: f, t: st.mtimeMs }
    } catch {
      // desapareció mientras se leía
    }
  }
  return best
}

/** El plan más reciente escrito desde `since` (ms), relativo al proyecto, o null. */
export function latestPlan(project: string, since: number): string | null {
  const b = newestPlan(project, since)
  return b ? `${PLAN_DIR}/${b.name}` : null
}

/** El plan más reciente de la carpeta de trabajo o del proyecto, como ruta relativa a la carpeta de trabajo. `until`: el
 * límite superior de la ventana (una sesión retomada: lo escrito después lo escribió otra sesión). */
export function latestPlanFrom(cwd: string, project: string, since: number, until = Infinity): string | null {
  let best: { path: string; t: number } | null = null
  for (const base of new Set([cwd, project])) {
    const b = newestPlan(base, since, until)
    if (!b || (best && b.t <= best.t)) continue
    const rel = relative(cwd, join(base, PLAN_DIR, b.name)).split(sep).join("/")
    best = { path: rel, t: b.t }
  }
  return best?.path ?? null
}

/**
 * El modelo de un modo (config `modes`) dentro del nivel de privacidad: el nivel manda (en `local`, siempre el motor
 * local); `{ model }` vale solo si su proveedor está disponible y el nivel permite su política (si no, null: ruteo normal,
 * con un aviso del controlador); `{ class: "auto" }` = null (la clasificación de siempre). `policyOf` devuelve null para
 * un modelo cuyo proveedor no está (sin llave, apagado o desconocido).
 */
export function modelForMode(
  mode: Mode,
  modes: { plan: ModeSpec; build: ModeSpec },
  level: PrivacyLevel,
  policyOf: (ref: string) => DataPolicy | null,
): { class: TaskClass } | { ref: string } | null {
  const spec = modes[mode]
  if (level === "local") return { ref: "local" }
  if ("model" in spec) {
    const p = policyOf(spec.model)
    return p !== null && levelAllows(level, p) ? { ref: spec.model } : null
  }
  return spec.class === "auto" ? null : { class: spec.class }
}
