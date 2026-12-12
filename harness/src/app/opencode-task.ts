// Una tarea del trabajador opencode (SP9 A2, spec §2.2 y §2.4): la rama `opencode` de la herramienta task.
//
// - Se niega sin correr nada (ToolError): en el modo plan (escribe en el proyecto), sin opencode disponible, en el nivel
//   local, con un modelo que no es `opencode/*` (nunca `chimp/*`) o, en no-train, con uno que no es de retención cero
//   (opencodeRefusal). El nivel se vuelve a mirar antes de crear la sesión y antes de mandar el prompt (el servidor tarda
//   ~2 s en arrancar la primera vez) y con cada evento: si pasa a local a media tarea, se interrumpe (nada más va a Zen).
// - El servidor es el de la sesión (OpencodeWorker: perezoso, reutilizado). Por tarea: la suscripción al SSE global, la
//   sesión de opencode (el proyecto, el modelo, `metadata.chimpToolId` y las reglas `ask` de OPENCODE_ASK_RULES) y el
//   prompt con OPENCODE_NOTE (trabaja solo y termina con un informe).
// - Eventos: OpencodeMapper los filtra (la sesión y sus hijas) y los traduce; cada uno sale envuelto en
//   `{ type: "subagent", toolId, event }` (la tarjeta del subagente, tipo `opencode`, con el modelo); al final, un
//   `turn-end` envuelto con el motivo.
// - Permisos: cada `permission.asked` va a la cola de diálogos de chimp (`⑂ opencode · <resumen>` y la vista previa: el
//   diff de edit, el comando de shell) sin detener la lectura de eventos; la respuesta vuelve a opencode con SU id
//   (`requestID`, per_…: el id del diálogo de chimp es `<callID>:<acción>`, otro) como once/reject (opencodeDecision; un
//   reject lleva un mensaje para el modelo). En bypass el controlador contesta "once" sin diálogo, como a todo. Los
//   permisos de opencode NO son una barrera de seguridad (un comando de su shell puede leer la contraseña del servidor en
//   /proc y contestarse solo, ver opencode/server.ts): la barrera es la jaula.
// - Fin: `session.execution.succeeded|failed|interrupted` de la sesión; el texto final con lastAssistantText. Esc (la
//   señal de la llamada) → POST …/interrupt y motivo `interrupted`; si el fin no llega en INTERRUPT_GRACE_MS, se deja de
//   esperar. Tope de la tarea: OPENCODE_TASK_MS (30 min; subagents.maxSteps no aplica): se interrumpe y es un error.
// - /undo: el árbol del proyecto se respalda antes del prompt y después del fin con el mismo mecanismo que bash (el git
//   aparte, JoinedSnapshotGuard), dentro del punto de control ABIERTO del turno del padre. Después, la red de seguridad de
//   git (afterCommand de la jaula de bash, si está activa).
// - La transcripción (la tarea y el informe final) se guarda junto a la sesión como la de un subagente (tipo opencode).
import type { AgentEvent, PermissionReply, PermissionRequest } from "../agent/events"
import { JoinedSnapshotGuard, type Snapshots } from "../control/checkpoints"
import type { Mode } from "../control/modes"
import type { GuardCall } from "../core/tool-runner"
import { OPENCODE_ASK_RULES, OpencodeError } from "../opencode/client"
import { OpencodeMapper, opencodeDecision, toPermissionRequest, type OpencodeEnd, type OpencodePermission } from "../opencode/events"
import type { OpencodeServer } from "../opencode/server"
import { opencodeRefusal } from "../opencode/worker"
import type { PrivacyLevel } from "../providers/types"
import type { SubagentTranscript } from "../sessions"
import { task } from "../tools/task"
import { ToolError, type BashSandbox, type SubagentRequest, type SubagentResult } from "../tools/types"

/** Lo que lee opencode al final del prompt de la tarea. */
export const OPENCODE_NOTE =
  "\n\n(You are working on your own for another agent, chimp: never ask the user anything. When you finish, end with a concise report for chimp: what you did, the exact files you changed, and anything left undone.)"

/** Tope de una tarea (spec §2.4: subagents.maxSteps no aplica). */
export const OPENCODE_TASK_MS = 30 * 60_000
/** Tras el interrupt, cuánto se espera el fin de opencode antes de dejar de leer. */
export const INTERRUPT_GRACE_MS = 5000

/** El mensaje que recibe el modelo de opencode con un reject. */
function rejectMessage(a: PermissionReply): string {
  return a === "cancelled" ? "chimp closed this request without an answer (the task is being stopped)." : "The user denied this in chimp. Do not retry it; continue without it or finish with a report of what is left."
}

export interface OpencodeTaskHost {
  /** El modelo de opencode (config opencode.model). */
  model: string
  /** El proyecto (location.directory y la raíz de los respaldos). */
  project: string
  level: () => PrivacyLevel
  /** El modo del turno del padre: en plan no se permite. */
  mode: () => Mode
  /** Por qué no hay opencode (no instalado, otra versión, apagado), o null si está. */
  unavailable: () => string | null
  /** El servidor de la sesión con el modelo listo (OpencodeWorker.ensure). */
  server: (model: string, signal: AbortSignal) => Promise<OpencodeServer>
  ask: (r: PermissionRequest, signal: AbortSignal) => Promise<PermissionReply>
  emit: (e: AgentEvent) => void
  /** Los respaldos del padre (/undo): el antes y después de la tarea van a su punto de control abierto. */
  snapshots?: Snapshots
  /** La carpeta de trabajo (las rutas de las herramientas son relativas a ella). */
  cwd: string
  /** La jaula de bash (la red de seguridad de git al terminar). */
  sandbox?: BashSandbox
  saveTranscript?: (callId: string, t: SubagentTranscript) => void
  /** Pruebas: el tope de la tarea y la espera tras el interrupt. */
  taskMs?: number
  graceMs?: number
}

const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e))

/** Por qué no se puede correr la tarea ahora (antes de arrancar nada), o null. */
export function opencodeTaskRefusal(h: Pick<OpencodeTaskHost, "mode" | "unavailable" | "level" | "model">): string | null {
  if (h.mode() === "plan") return "plan mode allows only explore subagents (an opencode worker writes files and runs commands)"
  const why = h.unavailable()
  if (why) return `opencode is not available: ${why}`
  return opencodeRefusal(h.level(), h.model)
}

/** Corre una tarea en el trabajador opencode y devuelve su resultado como el de un subagente. */
export async function runOpencodeTask(h: OpencodeTaskHost, req: SubagentRequest, o: { toolId: string; callId?: string; signal: AbortSignal }): Promise<SubagentResult> {
  const why = opencodeTaskRefusal(h)
  if (why) throw new ToolError(why)
  const t0 = performance.now()
  const wrap = (e: AgentEvent) => h.emit({ type: "subagent", toolId: o.toolId, event: e })
  let mapper: OpencodeMapper | null = null
  const finish = (reason: SubagentResult["reason"], text: string): SubagentResult => {
    wrap({ type: "turn-end", reason })
    const model = mapper?.model ?? `opencode · ${h.model.slice("opencode/".length)}`
    if (o.callId && h.saveTranscript)
      try {
        h.saveTranscript(o.callId, { type: "opencode", description: req.description, model, toolUses: mapper?.toolUses ?? 0, messages: [{ role: "user", content: req.prompt }, ...(text ? [{ role: "assistant" as const, content: text }] : [])] })
      } catch {
        // sin la transcripción: el controlador ya avisa de sus propios fallos
      }
    return { text, toolUses: mapper?.toolUses ?? 0, model, ms: Math.round(performance.now() - t0), reason }
  }
  if (o.signal.aborted) return finish("interrupted", "")

  // el servidor de la sesión (la primera vez ~2 s: la url, la versión y el catálogo de modelos)
  let server: OpencodeServer
  try {
    server = await h.server(h.model, o.signal)
  } catch (e) {
    if (o.signal.aborted) return finish("interrupted", "")
    return finish("error", `opencode could not start: ${errMsg(e)}`)
  }
  const c = server.client
  /** El nivel puede cambiar mientras tanto: se mira otra vez antes de mandar algo a Zen. */
  const recheck = () => {
    const w = opencodeRefusal(h.level(), h.model)
    if (w) throw new ToolError(`${w} (it changed while opencode was starting)`)
  }
  recheck()
  if (o.signal.aborted) return finish("interrupted", "")

  const sse = new AbortController()
  /** Cierra los diálogos que sigan abiertos cuando la tarea termina sin contestarlos. */
  const dialogs = new AbortController()
  const asks = new Set<Promise<void>>()
  let sid: string | null = null
  let guard: JoinedSnapshotGuard | null = null
  const call: GuardCall = { id: o.toolId, tool: task, name: "bash", args: { command: `opencode: ${req.description}` }, index: 0 }
  let since = 0
  let interrupted = false
  let timedOut = false
  let wentLocal = false
  let graceTimer: ReturnType<typeof setTimeout> | undefined
  let limitTimer: ReturnType<typeof setTimeout> | undefined
  const interrupt = () => {
    if (interrupted || sid === null) return
    interrupted = true
    const id = sid
    void c.interrupt(id).catch(() => {})
    // si el fin no llega, se deja de esperar
    graceTimer = setTimeout(() => sse.abort(), h.graceMs ?? INTERRUPT_GRACE_MS)
  }
  const onAbort = () => interrupt()

  /** Un permiso de opencode → el diálogo de chimp → la respuesta, con el id de opencode (requestID). */
  const answer = async (p: OpencodePermission) => {
    const r = toPermissionRequest(p)
    const a: PermissionReply = interrupted ? "cancelled" : await h.ask({ ...r, summary: `⑂ opencode · ${r.summary}` }, AbortSignal.any([o.signal, dialogs.signal]))
    const d = opencodeDecision(a)
    try {
      await c.replyPermission(p.sessionID, p.requestID, d, d === "reject" ? rejectMessage(a) : undefined)
    } catch {
      // la ejecución ya terminó o se interrumpió: el permiso ya no existe
    }
  }

  let end: OpencodeEnd | undefined
  let failure: string | null = null
  try {
    const events = await c.events(sse.signal)
    recheck()
    sid = await c.createSession({ model: h.model, directory: h.project, title: `chimp · ${req.description}`, metadata: { chimpToolId: o.toolId }, permissions: OPENCODE_ASK_RULES })
    mapper = new OpencodeMapper({ sessionID: sid, directory: h.project })
    // /undo: el árbol antes de la tarea, en el punto de control abierto del padre
    if (h.snapshots) {
      const sn = h.snapshots
      guard = new JoinedSnapshotGuard({ recorder: sn.recorder, store: sn.store, tree: sn.tree, project: sn.project, cwd: h.cwd, confirm: async () => "cancelled" })
      await guard.beforeRun(call)
    }
    recheck()
    if (o.signal.aborted) return finish("interrupted", "")
    since = Date.now()
    o.signal.addEventListener("abort", onAbort, { once: true })
    limitTimer = setTimeout(() => {
      timedOut = true
      interrupt()
    }, h.taskMs ?? OPENCODE_TASK_MS)
    await c.prompt(sid, req.prompt + OPENCODE_NOTE)
    for await (const e of events) {
      const m = mapper.map(e)
      for (const ev of m.events) wrap(ev)
      if (m.permission) {
        const p = answer(m.permission)
        asks.add(p)
        void p.finally(() => asks.delete(p))
      }
      if (m.end) {
        end = m.end
        break
      }
      // el nivel pasó a local a media tarea: nada más va a Zen
      if (!interrupted && h.level() === "local") {
        wentLocal = true
        interrupt()
      }
    }
  } catch (e) {
    if (e instanceof ToolError) throw e
    failure = e instanceof OpencodeError ? e.message : `opencode failed: ${errMsg(e)}`
  } finally {
    o.signal.removeEventListener("abort", onAbort)
    clearTimeout(graceTimer)
    clearTimeout(limitTimer)
    sse.abort()
    dialogs.abort()
    await Promise.allSettled([...asks])
    // /undo: el árbol después (lo que opencode cambió va al punto de control del padre); la red de seguridad de git
    if (guard) await guard.afterRun(call, { ok: true, output: "" }).catch(() => {})
    if (since > 0) h.sandbox?.afterCommand(since)
  }

  const text = sid ? await c.lastAssistantText(sid).catch(() => "") : ""
  if (wentLocal) return finish("error", `stopped: the privacy level changed to local while opencode worked.${text ? `\n${text}` : ""}`)
  if (timedOut) return finish("error", `stopped after ${Math.round((h.taskMs ?? OPENCODE_TASK_MS) / 60_000)} min (the time limit of an opencode task).${text ? `\n${text}` : ""}`)
  if (end?.reason === "done") return finish("done", text)
  if (end?.reason === "interrupted" || interrupted || o.signal.aborted) return finish("interrupted", text)
  if (end?.reason === "error") return finish("error", `${end.error}${text ? `\n${text}` : ""}`)
  return finish("error", failure ?? "the opencode event stream ended before the task did")
}
