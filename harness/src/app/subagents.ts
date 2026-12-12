// La fábrica de subagentes del controlador (spec SP6 §4.2): la herramienta task corre aquí un Agent hijo en la nube.
//
// - El hijo: `engine: null` (nunca el motor local), su propio Router sobre las MISMAS RouteDeps del padre (estado de salud,
//   limitador, consentimiento y uso compartidos; pin, modelo pegado y clase propios, siempre heavy) con `localReady` en
//   false, y su propia CloudSession con el prompt de la nube más SUBAGENT_NOTE. Hereda el pin de la nube del padre.
// - Misma PermissionPolicy (con `child: true`: no borra las reglas del turno del padre), el nivel de privacidad del padre,
//   y guardias NUEVAS por hijo (archivos sensibles, formateador, link-check, impeccable, verificación) desde la fábrica del
//   controlador (sus respuestas "a"/"n" de la sesión a un verificador o formateador son las del padre: se comparten). Sus
//   diálogos de permiso llevan `⑂ <description>` delante del resumen. Un `general` corre los hooks PostToolUse del usuario
//   como el padre (los Stop no: como en Claude Code, el fin de un hijo no es el fin del turno); `explore`, ninguno. Piensa
//   como el agente del padre ahora (/think), no config.think.
// - Herramientas: `explore` solo las de lectura (la protección real en el modo plan: nunca escribe ni corre comandos);
//   `general` las base del padre menos task (sin recursión). Un `general` escribe en el punto de control ABIERTO del turno
//   del padre (/undo del padre lo revierte); `explore` no respalda nada.
// - TODO evento del hijo sale envuelto en `{ type: "subagent", toolId, event }`: nunca llega crudo al store (sus ids
//   chocarían con los del padre y su turn-end, status, route o privacy pisarían los del padre).
// - Esc del padre (la señal de la llamada) → interrupt() del hijo.
// - `opencode` (SP9 A2) no es un Agent de chimp: va a app/opencode-task.ts (el servidor de opencode de la sesión, sus
//   permisos por la política y los diálogos de chimp, la misma tarjeta y el mismo /undo que un `general`; el pin local
//   y el nivel local lo niegan, como a los demás).
// - Al terminar (como sea), sus mensajes se guardan junto a la sesión con el id de la llamada del proveedor (saveTranscript;
//   /resume rehace la tarjeta con ellos). Una escritura que falla nunca cambia el resultado.
import { Agent } from "../agent/agent"
import type { AgentEvent, PermissionReply, PermissionRequest } from "../agent/events"
import type { ChimpConfig } from "../config"
import type { Snapshots } from "../control/checkpoints"
import type { Mode } from "../control/modes"
import type { ToolGuard } from "../core/tool-runner"
import { routerVision } from "../core/vision"
import type { HookSpec } from "../hooks/runner"
import type { PermissionPolicy } from "../permissions"
import { CloudSession } from "../providers/cloud"
import type { PrivacyLevel } from "../providers/types"
import type { SubagentTranscript } from "../sessions"
import { label, Router, type RouteDeps } from "../router/router"
import type { JobManager } from "../tools/jobs"
import type { BashSandbox } from "../tools/types"
import { ToolRegistry } from "../tools/registry"
import { ToolError, type SubagentRequest, type SubagentResult, type Tool } from "../tools/types"
import { runOpencodeTask, type OpencodeTaskHost } from "./opencode-task"

/** Lo que el hijo lee al final de su prompt de sistema (el de la nube). */
export const SUBAGENT_NOTE =
  "\n\n# Subagent\nYou are a subagent started by another agent for one task. Work on your own: never ask the user anything. Use your tools, then end with a concise final report for the parent agent: what you found or did, the exact files and lines involved, and anything left undone. The parent only sees that final report."

/** Las herramientas de un hijo `explore`: solo lectura (spec SP6 §4.1; de las sesiones de terminal, solo session_read). */
export const EXPLORE_TOOLS = ["read_file", "list_dir", "glob", "grep", "web_search", "web_fetch", "view_image", "session_read"]

/** Lo que la fábrica de guardias del controlador recibe para un hijo. */
export interface ChildGuardOptions {
  /** La señal de la operación en curso del hijo (se aborta con su interrupt()). */
  signal: () => AbortSignal
  /** Los eventos de las guardias (hook-start/hook-end, status): ya envueltos para el padre. */
  emit: (e: AgentEvent) => void
  /** Los diálogos de las guardias (formateador, verificación), ya con `⑂ <description>`. */
  ask: (r: PermissionRequest, signal: AbortSignal) => Promise<PermissionReply>
  /** Quién vería un archivo sensible ("proveedor · modelo" del hijo o "a cloud model"). */
  target: () => string | null
}

export interface SubagentHost {
  config: ChimpConfig
  cwd: string
  /** La raíz del proyecto (carpeta de planes del modo plan); por omisión `cwd`. */
  project?: string
  policy: PermissionPolicy
  level: () => PrivacyLevel
  /** El pin del padre ("local", "proveedor:modelo" o null). */
  pin: () => string | null
  /** El modo del TURNO del agente del padre (plan/build; el de `agent: plan` de un comando): en plan solo `explore`. */
  mode: () => Mode
  /** El /think del agente del padre ahora (no config.think). */
  think: () => boolean
  /** Los hooks del usuario que recibe el agente del padre (PostToolUse/Stop): los hijos `general` corren solo los PostToolUse. */
  hooks?: () => HookSpec[]
  /** El id de la sesión del padre (session_id de la entrada de los hooks). */
  sessionId?: () => string
  /** Las dependencias de ruteo del padre (estado, limitador, consentimiento, uso: compartidos). */
  routeDeps: RouteDeps
  hasCloud: () => boolean
  /** Las herramientas base del padre (task se quita aquí). */
  baseTools: () => Tool[]
  /** Guardias nuevas para un hijo (sensibles, formateador, link-check, impeccable, verificación). */
  guards: (o: ChildGuardOptions) => ToolGuard[]
  /** Los respaldos del padre (solo `general`: sus escrituras van al punto de control abierto del padre). */
  snapshots?: Snapshots
  ask: (r: PermissionRequest, signal: AbortSignal) => Promise<PermissionReply>
  emit: (e: AgentEvent) => void
  /** El prompt de sistema de la nube para ese modelo con esas herramientas (sin la nota del subagente). */
  systemFor: (c: { provider: string; model: string }, toolNames: string[]) => string
  /** La nota de entorno del primer mensaje (la de la nube). */
  envNote: () => string
  jobs?: JobManager
  /** La jaula de bash del padre (los `general` corren bash en la misma). */
  sandbox?: BashSandbox
  /** Guarda la transcripción de un hijo que terminó (la llamada task `callId` del proveedor); avisa si no puede. */
  saveTranscript?: (callId: string, t: SubagentTranscript) => void
  /** El trabajador opencode (SP9 A2, app/opencode-task.ts): el modelo, si está disponible, el consentimiento de OpenCode
   * Zen y el servidor de la sesión. Sin él, una llamada task de tipo opencode es un error. */
  opencode?: Pick<OpencodeTaskHost, "model" | "unavailable" | "consent" | "consentNow" | "server" | "taskMs" | "graceMs" | "watchMs">
}

/** Por qué no puede correr un subagente ahora, o null. */
function refusal(h: SubagentHost, req: SubagentRequest): string | null {
  if (h.level() === "local") return "subagents need a cloud model, and the privacy level is local"
  if (h.pin() === "local") return "subagents need a cloud model, and the model is pinned to local (/model auto routes again)"
  if (!h.hasCloud()) return "subagents need a cloud model, and no cloud provider with a key can be used at this privacy level"
  if (req.type === "general" && h.mode() === "plan") return "plan mode allows only explore subagents (a general one can write files and run commands)"
  return null
}

/** El fin del turno del hijo como lo ve la herramienta task. */
function reasonOf(r: string | null): SubagentResult["reason"] {
  return r === "done" || r === "limit" || r === "interrupted" ? r : "error"
}

/** Los hooks de un hijo `general`: solo los PostToolUse del usuario (sin evento son PostToolUse). */
function postToolUse(hooks: () => HookSpec[]): () => HookSpec[] {
  return () => hooks().filter((x) => (x.event ?? "PostToolUse") === "PostToolUse")
}

/** La transcripción del hijo junto a la sesión (sin su prompt de sistema); nada si no hay id de llamada o mensajes. Nunca
 * lanza: la herramienta task devuelve su resultado aunque no se pueda guardar. */
function saveTranscript(h: SubagentHost, req: SubagentRequest, callId: string | undefined, child: Agent, model: string | null) {
  if (!callId || !h.saveTranscript) return
  try {
    const messages = child.messages.filter((m) => m.role !== "system")
    if (!messages.length) return
    h.saveTranscript(callId, { type: req.type, description: req.description, ...(model !== null ? { model } : {}), toolUses: child.lastAnswer().toolUses, messages })
  } catch {
    // sin la transcripción: el controlador ya avisa de sus propios fallos
  }
}

/** La función que la herramienta task recibe como ToolContext.subagent. */
export function makeSubagentRunner(h: SubagentHost): (req: SubagentRequest, o: { toolId: string; callId?: string; signal: AbortSignal }) => Promise<SubagentResult> {
  return async (req, o) => {
    // el trabajador opencode no es un Agent de chimp: su propio servidor, sus permisos por los diálogos de chimp
    if (req.type === "opencode") {
      if (!h.opencode) throw new ToolError("opencode is not available in this session")
      return runOpencodeTask(
        {
          ...h.opencode,
          project: h.project ?? h.cwd,
          cwd: h.cwd,
          level: h.level,
          // el pin local del padre también lo niega (nada va a Zen), como a un subagente de la nube
          pin: h.pin,
          mode: h.mode,
          ask: h.ask,
          // la política de chimp (deny/allow, modos) sobre lo que pide opencode, antes del diálogo
          decide: (tool, args) => h.policy.decide(tool, args),
          emit: h.emit,
          ...(h.snapshots ? { snapshots: h.snapshots } : {}),
          ...(h.sandbox ? { sandbox: h.sandbox } : {}),
          ...(h.saveTranscript ? { saveTranscript: h.saveTranscript } : {}),
        },
        req,
        o,
      )
    }
    const why = refusal(h, req)
    if (why) throw new ToolError(why)
    const t0 = performance.now()
    /** El modelo que atendió el último paso del hijo ("proveedor · modelo"). */
    let model: string | null = null
    const wrap = (e: AgentEvent) => {
      if (e.type === "route" && e.provider !== "local") model = label(e)
      h.emit({ type: "subagent", toolId: o.toolId, event: e })
    }
    const base = h.baseTools().filter((t) => t.spec.name !== "task")
    const tools = req.type === "explore" ? base.filter((t) => EXPLORE_TOOLS.includes(t.spec.name)) : base
    const registry = new ToolRegistry(tools, { variant: "short" })
    const names = registry.specs("full", { cloud: true }).map((s) => s.name)
    const router = new Router({ ...h.routeDeps, localReady: () => false, emit: wrap })
    const pin = h.pin()
    if (pin !== null && pin !== "local") router.pin = pin
    const ask = (r: PermissionRequest, s: AbortSignal) => h.ask({ ...r, summary: `⑂ ${req.description} · ${r.summary}` }, s)
    const child: Agent = new Agent({
      engine: null,
      tools: registry,
      policy: h.policy,
      config: h.config,
      cwd: h.cwd,
      ...(h.project !== undefined ? { project: h.project } : {}),
      system: "",
      envNote: h.envNote,
      ask,
      emit: wrap,
      guards: h.guards({ signal: () => child.signal, emit: wrap, ask, target: () => model ?? "a cloud model" }),
      level: h.level,
      router,
      // siempre heavy (sin pin): una tarea de subagente nunca es una pregunta rápida
      modeRoute: () => ({ class: "heavy" }),
      child: true,
      maxSteps: h.config.subagents.maxSteps,
      ...(req.type === "general" && h.snapshots ? { snapshots: h.snapshots, joinSnapshots: true } : {}),
      ...(h.jobs ? { jobs: h.jobs } : {}),
      ...(h.sandbox ? { sandbox: h.sandbox } : {}),
      // los hooks del usuario ven las escrituras y el bash de un `general` como los del padre; `explore` no corre ninguno
      ...(req.type === "general" && h.hooks ? { hooks: postToolUse(h.hooks), ...(h.sessionId ? { sessionId: h.sessionId } : {}) } : {}),
      vision: routerVision(router, () => child.signal),
      cloud: (host) => new CloudSession(host, { router, system: (c) => h.systemFor(c, names) + SUBAGENT_NOTE, maxTokens: h.config.maxTokensPerTurn }),
    })
    child.think = h.think()
    const result = (reason: SubagentResult["reason"], text?: string): SubagentResult => {
      const a = child.lastAnswer()
      return { text: text ?? a.text, toolUses: a.toolUses, model: model ?? "cloud", ms: Math.round(performance.now() - t0), reason }
    }
    // Esc del padre: el hijo se interrumpe (si ya está ocupado; si no, se mira la señal antes de mandar)
    const onAbort = () => child.interrupt()
    o.signal.addEventListener("abort", onAbort, { once: true })
    try {
      // como el controlador sin motor: la sesión de la nube activa y leída (la elige de nuevo el ruteo en send)
      const cloud = child.cloudSession()
      if (cloud) child.setSession(cloud)
      await child.init()
      if (o.signal.aborted) return result("interrupted")
      const reason = await child.send(req.prompt)
      return result(reasonOf(reason))
    } catch (e) {
      return result("error", e instanceof Error ? e.message : String(e))
    } finally {
      o.signal.removeEventListener("abort", onAbort)
      saveTranscript(h, req, o.callId, child, model)
    }
  }
}
