// Ejecución de un hook (spec SP5 §11.1). stdin: la entrada de Claude Code; entorno mínimo sin llaves (§6.2) con
// CHIMP_PROJECT_DIR, CLAUDE_PROJECT_DIR y FILE. Salida: exit 0 → solo cuenta un JSON (additionalContext al modelo,
// systemMessage a la UI, decision "block" + reason); exit 2 → stderr al modelo; otro código → aviso al usuario.
// Lo que va al modelo es texto NO confiable (el hook puede venir de la configuración del proyecto; la confianza la decide
// la Task 41): lleva "[hook <nombre>]", un tope de 4,000 caracteres y sin caracteres de control.
// El comando corre con `/bin/sh -c` como en Claude Code, pero los datos de la herramienta solo viajan por stdin y por el
// entorno, nunca dentro del comando. El hook va en su propio grupo de procesos: al vencer el tope o al cancelarse se
// mata el grupo entero (también los nietos que se quedan con la salida abierta).
import type { HookGroup } from "../config-sections"
import { childScrubNames, inheritEnv } from "../secrets"
import { CC_TOOL_NAMES, cutText, pathGlob } from "./format"

export interface HookSpec {
  name: string
  command: string
  timeoutS: number
  matcher?: string
  paths?: string[]
  source: string
  /** El evento del hook (por omisión PostToolUse). Notification: los avisos de app/notify.ts (su matcher filtra el tipo). */
  event?: HookEvent
}
export type HookEvent = "PostToolUse" | "Stop" | "Notification"
export interface HookResult {
  name: string
  ok: boolean
  ms: number
  toModel?: string
  toUser?: string
  block?: string
}
export const HOOK_TO_MODEL_MAX = 4000
/** Tope de lo que se muestra al usuario de un hook (systemMessage, stderr de un fallo). */
const HOOK_TO_USER_MAX = 1000
/** Lo que se guarda de la salida estándar (un JSON) y del error estándar; el resto se lee y se tira. */
const STDOUT_KEEP = 1 << 20
const STDERR_KEEP = 64 << 10
const DEFAULT_TIMEOUT_S = 30
const MAX_TIMEOUT_S = 600

const KEEP_ENV = /^(PATH|HOME|USER|LOGNAME|SHELL|TERM|TMPDIR|LANG|LANGUAGE|LC_[A-Z_]+|TZ|NODE_PATH|BUN_INSTALL)$/

/**
 * El entorno de un hook: parte de inheritEnv(childScrubNames(providers)) (sin variables de llaves y sin
 * CLOUDFLARE_API_TOKEN, cuyo valor nunca se lee) y de ahí solo conserva las variables básicas de KEEP_ENV; más
 * CHIMP_PROJECT_DIR, CLAUDE_PROJECT_DIR y FILE.
 */
export function hookEnv(o: { project: string; file?: string; base?: Record<string, string | undefined>; providers?: Record<string, { keyEnv?: string }> }): Record<string, string> {
  const inherited = inheritEnv(childScrubNames(o.providers ?? {}), o.base ?? process.env)
  const env: Record<string, string> = {}
  for (const [k, v] of Object.entries(inherited)) if (KEEP_ENV.test(k)) env[k] = v
  env.CHIMP_PROJECT_DIR = o.project
  env.CLAUDE_PROJECT_DIR = o.project
  if (o.file) env.FILE = o.file
  return env
}

/**
 * ¿El matcher (formato de Claude Code) acepta la herramienta? "" o "*" = todas; una lista "A|B" de nombres se compara
 * exacta (sin RegExp); otra cosa es una expresión regular anclada. Se compara con el nombre de chimp y con el de Claude
 * Code. Una expresión inválida (o de más de MATCHER_MAX caracteres) solo casa con su texto exacto.
 * ReDoS: la expresión viene de una fuente confiada (la configuración del usuario o una fuente aceptada con /hooks trust)
 * y solo se prueba contra nombres de herramientas (unas decenas de caracteres, nunca datos del modelo ni de archivos):
 * el retroceso de una expresión patológica está acotado por ese largo.
 */
export const MATCHER_MAX = 256
/** El nombre de herramienta más largo contra el que se prueba un matcher (los de chimp y MCP son mucho más cortos). */
const TOOL_NAME_MAX = 128
function toolMatches(matcher: string, toolName: string): boolean {
  const names = [toolName]
  if (Object.hasOwn(CC_TOOL_NAMES, toolName)) names.push(CC_TOOL_NAMES[toolName]!)
  const m = matcher.trim()
  if (m === "" || m === "*") return true
  if (/^[\w.-]+(?:\|[\w.-]+)*$/.test(m)) {
    const alts = m.split("|")
    return names.some((n) => alts.includes(n))
  }
  if (m.length > MATCHER_MAX || toolName.length > TOOL_NAME_MAX) return names.includes(m)
  let re: RegExp
  try {
    re = new RegExp(`^(?:${m})$`)
  } catch {
    return names.includes(m)
  }
  return names.some((n) => re.test(n))
}

export function matches(h: HookSpec, toolName: string, relPaths: string[]): boolean {
  if (h.matcher !== undefined && !toolMatches(h.matcher, toolName)) return false
  if (h.paths?.length) {
    const globs = h.paths.map(pathGlob)
    return relPaths.some((p) => globs.some((g) => g.test(p)))
  }
  return true
}

export function specsFrom(groups: HookGroup[], source: string, event: HookEvent = "PostToolUse"): HookSpec[] {
  const out: HookSpec[] = []
  // los de Stop y Notification llevan el evento en el nombre: "config#1.1" y "config Stop#1.1" no se confunden en /hooks
  // ni en avisos
  const base = event === "PostToolUse" ? source : `${source} ${event}`
  groups.forEach((g, gi) =>
    g.hooks.forEach((h, hi) =>
      out.push({
        name: `${base}#${gi + 1}.${hi + 1}`,
        command: h.command,
        timeoutS: Math.min(120, h.timeout ?? DEFAULT_TIMEOUT_S),
        ...(g.matcher !== undefined ? { matcher: g.matcher } : {}),
        ...(g.paths ? { paths: g.paths } : {}),
        source,
        event,
      }),
    ),
  )
  return out
}

/** Sin caracteres de control (salvo salto de línea y tabulador): ni secuencias de escape de terminal ni NUL. */
export const clean = (s: string) => s.replace(/\r\n?/g, "\n").replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "")
const capModel = (s: string) => (s.length > HOOK_TO_MODEL_MAX ? cutText(s, HOOK_TO_MODEL_MAX) + "\n… [hook output cut]" : s)
const capUser = (s: string) => (s.length > HOOK_TO_USER_MAX ? cutText(s, HOOK_TO_USER_MAX) + " …" : s)

/** Lee `stream` entero guardando hasta `keep` bytes (el resto se descarta, para que el proceso no se trabe). */
export async function readCapped(stream: ReadableStream<Uint8Array>, keep: number, readers: ReadableStreamDefaultReader<Uint8Array>[]): Promise<string> {
  const reader = stream.getReader()
  readers.push(reader)
  const chunks: Uint8Array[] = []
  let kept = 0
  try {
    for (;;) {
      const r = await reader.read()
      if (r.done) break
      if (kept < keep) {
        const part = r.value.subarray(0, keep - kept)
        chunks.push(part)
        kept += part.length
      }
    }
  } catch {
    // cancelado (tope de tiempo o cancelación)
  }
  return Buffer.concat(chunks).toString("utf8")
}

export async function runHook(h: HookSpec, input: Record<string, unknown>, o: { cwd: string; env: Record<string, string>; signal?: AbortSignal }): Promise<HookResult> {
  const t0 = performance.now()
  // toModel siempre presente (undefined si el hook no le dice nada al modelo): el llamador lo distingue de un olvido
  const done = (ok: boolean, rest: Omit<HookResult, "name" | "ok" | "ms"> = {}): HookResult => ({ name: h.name, ok, ms: Math.round(performance.now() - t0), toModel: undefined, ...rest })
  const timeoutS = Number.isFinite(h.timeoutS) && h.timeoutS > 0 ? Math.min(h.timeoutS, MAX_TIMEOUT_S) : DEFAULT_TIMEOUT_S
  if (o.signal?.aborted) return done(false, { toUser: `hook ${h.name} was cancelled` })
  const start = () =>
    Bun.spawn(["/bin/sh", "-c", h.command], {
      cwd: o.cwd,
      env: o.env,
      stdin: new TextEncoder().encode(JSON.stringify(input)),
      stdout: "pipe",
      stderr: "pipe",
      detached: true,
    })
  let proc: ReturnType<typeof start>
  try {
    proc = start()
  } catch (e) {
    return done(false, { toUser: capUser(clean(`hook ${h.name} could not start: ${(e as Error).message}`)) })
  }
  const readers: ReadableStreamDefaultReader<Uint8Array>[] = []
  let stopped: "timeout" | "abort" | null = null
  const stop = (why: "timeout" | "abort") => {
    if (stopped) return
    stopped = why
    try {
      process.kill(-proc.pid, "SIGKILL")
    } catch {
      // el grupo ya no existe
    }
    proc.kill("SIGKILL")
    for (const r of readers) r.cancel().catch(() => {})
  }
  const timer = setTimeout(() => stop("timeout"), timeoutS * 1000)
  const onAbort = () => stop("abort")
  o.signal?.addEventListener("abort", onAbort, { once: true })
  let stdout: string, stderr: string, code: number
  try {
    ;[stdout, stderr, code] = await Promise.all([readCapped(proc.stdout, STDOUT_KEEP, readers), readCapped(proc.stderr, STDERR_KEEP, readers), proc.exited])
  } finally {
    // Tras una salida normal no se mata el grupo: si ya no queda nadie en él, su número podría ser ya de otro proceso.
    clearTimeout(timer)
    o.signal?.removeEventListener("abort", onAbort)
  }
  const tag = (s: string) => `[hook ${h.name}]\n${capModel(clean(s).trim())}`
  if (stopped === "timeout") return done(false, { toUser: `hook ${h.name} timed out after ${timeoutS} s` })
  if (stopped === "abort") return done(false, { toUser: `hook ${h.name} was cancelled` })
  const err = clean(stderr).trim()
  if (code === 2) return done(false, err ? { toModel: tag(err) } : {})
  if (code !== 0) return done(false, { toUser: capUser(`hook ${h.name} failed with exit code ${code}${err ? `: ${cutText(err, 300)}` : ""}`) })
  const t = stdout.trim()
  if (!t.startsWith("{")) return done(true)
  let j: { hookSpecificOutput?: { additionalContext?: unknown }; systemMessage?: unknown; decision?: unknown; reason?: unknown }
  try {
    j = JSON.parse(t)
  } catch {
    return done(true)
  }
  if (!j || typeof j !== "object") return done(true)
  const ctx = typeof j.hookSpecificOutput?.additionalContext === "string" ? clean(j.hookSpecificOutput.additionalContext).trim() : ""
  const msg = typeof j.systemMessage === "string" ? clean(j.systemMessage).trim() : ""
  return done(true, {
    ...(ctx ? { toModel: tag(ctx) } : {}),
    ...(msg ? { toUser: capUser(msg) } : {}),
    ...(j.decision === "block" && typeof j.reason === "string" ? { block: capModel(clean(j.reason).trim()) } : {}),
  })
}
