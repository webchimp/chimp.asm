// La entrada de los hooks en el formato de Claude Code (spec SP5 §11.1): así los hooks escritos para Claude Code
// funcionan en chimp sin cambios. Nombres de herramientas de Claude Code, rutas absolutas y los nombres de parámetros de
// Claude Code (file_path, old_string, timeout…). Los datos solo viajan por stdin (JSON) y variables de entorno; nunca se
// interpolan en el comando del hook.
import { isAbsolute, resolve } from "node:path"
import { globMatch } from "../privacy"

export const CC_TOOL_NAMES: Record<string, string> = {
  read_file: "Read",
  write_file: "Write",
  edit_file: "Edit",
  bash: "Bash",
  glob: "Glob",
  grep: "Grep",
  list_dir: "LS",
  web_fetch: "WebFetch",
  web_search: "WebSearch",
  skill: "Skill",
}
/** Tope de tool_response.output (8 KiB, en unidades UTF-16; sin partir un par sustituto). */
export const HOOK_INPUT_OUTPUT_MAX = 8192

/** Los primeros `max` caracteres sin dejar media pareja sustituta al final (JSON.stringify la escaparía como "\ud83d"). */
export function cutText(s: string, max: number): string {
  if (s.length <= max) return s
  const c = s.charCodeAt(max - 1)
  return s.slice(0, c >= 0xd800 && c <= 0xdbff ? max - 1 : max)
}

const abs = (p: string, cwd: string) => (isAbsolute(p) ? p : resolve(cwd, p))

/** Copia de las claves `keys` de `a` que estén definidas, con el nombre de Claude Code (`[de, a]`). */
function pick(a: Record<string, unknown>, keys: (string | [string, string])[]): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const k of keys) {
    const [from, to] = typeof k === "string" ? [k, k] : k
    if (a[from] !== undefined) out[to] = a[from]
  }
  return out
}

/** tool_input con los nombres de parámetros de Claude Code; las rutas, absolutas (relativas a `cwd`). */
export function toolInput(name: string, a: Record<string, unknown>, cwd: string): Record<string, unknown> {
  const path = typeof a.path === "string" && a.path !== "" ? abs(a.path, cwd) : undefined
  switch (name) {
    case "read_file":
      return { ...(path ? { file_path: path } : {}), ...pick(a, ["offset", "limit"]) }
    case "write_file":
      return { ...(path ? { file_path: path } : {}), ...pick(a, ["content"]) }
    case "edit_file":
      return { ...(path ? { file_path: path } : {}), ...pick(a, ["old_string", "new_string", "replace_all"]) }
    case "bash":
      return pick(a, ["command", ["timeout_ms", "timeout"]])
    case "glob":
      return { ...pick(a, ["pattern"]), ...(path ? { path } : {}) }
    case "grep":
      return { ...pick(a, ["pattern"]), ...(path ? { path } : {}), ...pick(a, ["glob", ["ignore_case", "-i"], ["max_results", "head_limit"]]) }
    case "list_dir":
      return { path: path ?? resolve(cwd) }
    case "web_fetch":
      return pick(a, ["url"])
    case "web_search":
      return pick(a, ["query"])
    case "skill":
      return pick(a, [["name", "skill"], "args"])
    default: {
      // herramientas sin equivalente en Claude Code: los argumentos tal cual, con la ruta absoluta en file_path
      const out: Record<string, unknown> = {}
      for (const [k, v] of Object.entries(a)) if (k !== "path" && v !== undefined) out[k] = v
      if (path) out.file_path = path
      return out
    }
  }
}

export function hookInput(o: {
  sessionId: string
  cwd: string
  event: "PostToolUse" | "Stop"
  tool?: { name: string; args: Record<string, unknown>; ok: boolean; output: string }
  stopActive?: boolean
}): Record<string, unknown> {
  const base: Record<string, unknown> = { session_id: o.sessionId, cwd: o.cwd, hook_event_name: o.event }
  if (o.event === "Stop" || !o.tool) return { ...base, stop_hook_active: o.stopActive === true }
  const t = o.tool
  return {
    ...base,
    tool_name: Object.hasOwn(CC_TOOL_NAMES, t.name) ? CC_TOOL_NAMES[t.name] : t.name,
    tool_input: t.args,
    tool_response: { success: t.ok, output: cutText(t.output, HOOK_INPUT_OUTPUT_MAX) },
  }
}

/**
 * La entrada de un hook Notification (app/notify.ts): la de Claude Code (`session_id`, `cwd`, `hook_event_name`,
 * `message`) más `kind` ("done" | "error" | "limit" | "waiting") y `sessionId`.
 */
export function notificationInput(o: { sessionId: string; cwd: string; kind: string; message: string }): Record<string, unknown> {
  return { session_id: o.sessionId, sessionId: o.sessionId, cwd: o.cwd, hook_event_name: "Notification", kind: o.kind, message: o.message }
}

/** Un glob compilado: `test(ruta relativa)`. */
export interface PathGlob {
  readonly source: string
  test(path: string): boolean
}

const dropDot = (s: string) => (s.startsWith("./") ? s.slice(2) : s)

// Glob relativo al proyecto, p. ej. "**" + "/*.html" o "src/*.ts" (comentario de línea: un "*" seguido de "/" cerraría
// un bloque). Usa globMatch de privacy.ts (por segmentos, programación dinámica): nunca se arma una RegExp con el patrón
// del usuario, así que un patrón patológico no provoca retroceso exponencial (ReDoS). Un "./" inicial no cuenta.
export function pathGlob(pattern: string): PathGlob {
  const p = dropDot(pattern)
  return { source: pattern, test: (path: string) => globMatch(p, dropDot(path)) }
}
