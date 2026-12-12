// Una tarea del trabajador opencode (SP9 A2, spec §2.2 y §2.4): la rama `opencode` de la herramienta task.
//
// - Se niega sin correr nada (ToolError): en el modo plan (escribe en el proyecto), sin opencode disponible, en el nivel
//   local o con el modelo fijado en local (/model local), con un modelo que no es `opencode/*` (nunca `chimp/*`) o, en
//   no-train, con uno que no es de retención cero (zenRefusal). Después, el consentimiento de OpenCode Zen (`opencode` en
//   consent.json; el diálogo de consentimiento la primera vez, también en any y no-train): sin él, ToolError y nada se
//   arranca. zenRefusal se vuelve a mirar antes de crear la sesión y antes de mandar el prompt (el servidor tarda ~2 s en
//   arrancar la primera vez), con cada evento y cada WATCH_MS: si cambia a media tarea, se interrumpe (nada más va a Zen).
// - El servidor es el de la sesión (OpencodeWorker: perezoso, reutilizado). Por tarea: la suscripción al SSE global, la
//   sesión de opencode (el proyecto, el modelo, `metadata.chimpToolId` y las reglas `ask` de OPENCODE_ASK_RULES) y el
//   prompt con OPENCODE_NOTE (trabaja solo y termina con un informe).
// - Eventos: OpencodeMapper los filtra (la sesión y sus hijas) y los traduce; cada uno sale envuelto en
//   `{ type: "subagent", toolId, event }` (la tarjeta del subagente, tipo `opencode`, con el modelo); al final, un
//   `turn-end` envuelto con el motivo.
// - Permisos: cada `permission.asked` pasa primero por la política de chimp (opencodePolicy: shell como bash, edit como
//   edit_file y write_file, read de un archivo sensible como read_file): un deny se contesta reject con el motivo, sin
//   diálogo, también en bypass; un allow (una regla allow, los modos edits/auto, un comando de solo lectura que no muestra
//   un archivo sensible) se contesta once sin diálogo. Lo demás va a la cola de diálogos de chimp (`⑂ opencode ·
//   <resumen>` y la vista previa: el diff de edit, el comando de shell) sin detener la lectura de eventos; la respuesta
//   vuelve a opencode con SU id (`requestID`, per_…: el id del diálogo de chimp es `<callID>:<acción>`, otro) como
//   once/reject (opencodeDecision; un reject lleva un mensaje para el modelo). En bypass el controlador contesta "once" sin
//   diálogo, como a todo. Los permisos de opencode NO son una barrera de seguridad (un comando de su shell puede leer la
//   contraseña del servidor en /proc y contestarse solo, ver opencode/server.ts): la barrera es la jaula.
// - Fin: `session.execution.succeeded|failed|interrupted` de la sesión; el texto final con lastAssistantText. Esc (la
//   señal de la llamada) → POST …/interrupt (cierra también los diálogos abiertos) y motivo `interrupted`; si el fin no
//   llega en INTERRUPT_GRACE_MS, se deja de esperar. Tope de la tarea: OPENCODE_TASK_MS (30 min, también el tiempo en
//   diálogos; subagents.maxSteps no aplica): se interrumpe y es un error. Si la tarea termina sin el fin de opencode (el
//   prompt o el SSE fallaron), también se manda el interrupt: la ejecución no sigue sola en el servidor.
// - /undo: el árbol del proyecto se respalda antes del prompt y después del fin con el mismo mecanismo que bash (el git
//   aparte, JoinedSnapshotGuard), dentro del punto de control ABIERTO del turno del padre. Después, la red de seguridad de
//   git (afterCommand de la jaula de bash, si está activa).
// - La transcripción (la tarea y el informe final) se guarda junto a la sesión como la de un subagente (tipo opencode).
import { resolve } from "node:path"
import type { AgentEvent, PermissionReply, PermissionRequest } from "../agent/events"
import { JoinedSnapshotGuard, type Snapshots } from "../control/checkpoints"
import type { Mode } from "../control/modes"
import { autoCloudRisk } from "../control/permission-modes"
import { isSensitivePath } from "../control/sensitive-names"
import type { GuardCall } from "../core/tool-runner"
import { OPENCODE_ASK_RULES, OpencodeError } from "../opencode/client"
import { OpencodeMapper, opencodeDecision, toPermissionRequest, type OpencodeEnd, type OpencodePermission } from "../opencode/events"
import type { OpencodeServer } from "../opencode/server"
import { opencodeRefusal } from "../opencode/worker"
import { cloudReadRisk, type Decision } from "../permissions"
import { OPENCODE_CONSENT } from "../privacy"
import type { PrivacyLevel } from "../providers/types"
import type { SubagentTranscript } from "../sessions"
import { bash } from "../tools/bash"
import { editFile, readFile, writeFile } from "../tools/fs"
import { task } from "../tools/task"
import { makeWebFetchTool } from "../tools/web-fetch"
import { ToolError, type Args, type BashSandbox, type SubagentRequest, type SubagentResult, type Tool } from "../tools/types"

/** Lo que lee opencode al final del prompt de la tarea. */
export const OPENCODE_NOTE =
  "\n\n(You are working on your own for another agent, chimp: never ask the user anything. When you finish, end with a concise report for chimp: what you did, the exact files you changed, and anything left undone.)"

/** Tope de una tarea (spec §2.4: subagents.maxSteps no aplica). */
export const OPENCODE_TASK_MS = 30 * 60_000
/** Tras el interrupt, cuánto se espera el fin de opencode antes de dejar de leer. */
export const INTERRUPT_GRACE_MS = 5000
/** Cada cuánto se revisa a media tarea si todavía se puede mandar algo a Zen (el nivel, el pin local). */
export const WATCH_MS = 1000

/** El mensaje que recibe el modelo de opencode con un reject. */
function rejectMessage(a: PermissionReply): string {
  return a === "cancelled" ? "chimp closed this request without an answer (the task is being stopped)." : "The user denied this in chimp. Do not retry it; continue without it or finish with a report of what is left."
}

/** "30 min" o "2 s" (el tope de la tarea en el resultado). */
const shownMs = (ms: number) => (ms >= 60_000 ? `${Math.round(ms / 60_000)} min` : `${Math.max(1, Math.round(ms / 1000))} s`)

/** web_fetch solo para la política (decide mira su nombre y la URL): opencode hace su propia petición, esta no se corre. */
const webFetch: Tool = makeWebFetchTool({
  egress: async () => {
    throw new ToolError("web_fetch is only a policy stand-in for opencode's webfetch")
  },
})

/** Lo que dice la política de chimp de un permiso de opencode: contestarlo sin diálogo (allow, deny) o preguntar. */
export type OpencodePolicyVerdict = { kind: "allow"; reason: string } | { kind: "deny"; reason: string } | { kind: "ask" }

/**
 * La política de chimp (permissions.deny/allow, los modos edits/auto) sobre un permiso de opencode, con las herramientas
 * de chimp equivalentes: `shell` → bash con el comando completo y cada subcomando (cwd: el proyecto); `edit` → edit_file y
 * write_file de cada archivo (relativo al proyecto); `read` (un archivo sensible, secretReadRules) → read_file, pero
 * solo para negar: si no hay deny, siempre pregunta; `webfetch` → web_fetch con la URL (`web_fetch:<host>`), también solo para
 * negar. Un deny de cualquiera de ellas niega; allow solo si TODAS lo
 * permiten. Un shell permitido que mostraría un archivo sensible o leería toda una carpeta (su salida va a Zen, como con
 * la guarda de archivos sensibles) pregunta. Lo demás (external_directory, otras acciones) pregunta.
 */
export async function opencodePolicy(p: OpencodePermission, project: string, decide: (tool: Tool, args: Args) => Promise<Decision>): Promise<OpencodePolicyVerdict> {
  const all = async (calls: [Tool, Args][]): Promise<OpencodePolicyVerdict> => {
    if (!calls.length) return { kind: "ask" }
    let allow: string | null = null
    let ask = false
    for (const [t, a] of calls) {
      let d: Decision
      try {
        d = await decide(t, a)
      } catch {
        ask = true
        continue
      }
      if (d.kind === "deny") return { kind: "deny", reason: d.reason }
      if (d.kind === "allow") allow ??= d.reason
      else ask = true
    }
    return ask || allow === null ? { kind: "ask" } : { kind: "allow", reason: allow }
  }
  const inProject = (f: string) => resolve(project, f)
  if (p.action === "shell" || p.action === "bash") {
    const full = p.preview.kind === "command" ? [p.preview.command] : []
    const cmds = [...new Set([...full, ...p.resources].map((c) => c.trim()).filter(Boolean))]
    const v = await all(cmds.map((command): [Tool, Args] => [bash, { command, cwd: project }]))
    if (v.kind === "allow" && cmds.some((c) => (cloudReadRisk(c, project, isSensitivePath) ?? autoCloudRisk(c, project, isSensitivePath)) !== null)) return { kind: "ask" }
    return v
  }
  if (p.action === "edit") return all(p.resources.flatMap((f): [Tool, Args][] => [[editFile, { path: inProject(f) }], [writeFile, { path: inProject(f) }]]))
  if (p.action === "read") {
    const v = await all(p.resources.map((f): [Tool, Args] => [readFile, { path: inProject(f) }]))
    return v.kind === "deny" ? v : { kind: "ask" }
  }
  if (p.action === "webfetch") {
    const v = await all(p.resources.map((url): [Tool, Args] => [webFetch, { url }]))
    return v.kind === "deny" ? v : { kind: "ask" }
  }
  return { kind: "ask" }
}

export interface OpencodeTaskHost {
  /** El modelo de opencode (config opencode.model). */
  model: string
  /** El proyecto (location.directory y la raíz de los respaldos). */
  project: string
  level: () => PrivacyLevel
  /** El pin del padre ("local", "proveedor:modelo" o null): con "local" nada va a Zen. */
  pin?: () => string | null
  /** El modo del turno del padre: en plan no se permite. */
  mode: () => Mode
  /** Por qué no hay opencode (no instalado, otra versión, apagado), o null si está. */
  unavailable: () => string | null
  /** ¿Hay consentimiento para OpenCode Zen (`opencode` en consent.json)? El guardado, o el diálogo de consentimiento si no
   * hay respuesta guardada (false: "no" o Esc). */
  consent: () => Promise<boolean>
  /** El consentimiento guardado ahora (sin diálogo): false si ya no es "sí" (se retiró a media tarea), true o undefined si sigue o no se sabe. */
  consentNow?: () => boolean | undefined
  /** El servidor de la sesión con el modelo listo (OpencodeWorker.ensure). */
  server: (model: string, signal: AbortSignal) => Promise<OpencodeServer>
  ask: (r: PermissionRequest, signal: AbortSignal) => Promise<PermissionReply>
  /** La política de permisos de chimp (PermissionPolicy.decide), para opencodePolicy; sin ella, todo va al diálogo. */
  decide?: (tool: Tool, args: Args) => Promise<Decision>
  emit: (e: AgentEvent) => void
  /** Los respaldos del padre (/undo): el antes y después de la tarea van a su punto de control abierto. */
  snapshots?: Snapshots
  /** La carpeta de trabajo (las rutas de las herramientas son relativas a ella). */
  cwd: string
  /** La jaula de bash (la red de seguridad de git al terminar). */
  sandbox?: BashSandbox
  saveTranscript?: (callId: string, t: SubagentTranscript) => void
  /** Pruebas: el tope de la tarea, la espera tras el interrupt y cada cuánto se revisa zenRefusal a media tarea. */
  taskMs?: number
  graceMs?: number
  watchMs?: number
}

const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e))

/** Por qué no se puede mandar nada a Zen ahora (el nivel, el modelo, el pin local), o null. */
export function zenRefusal(h: Pick<OpencodeTaskHost, "level" | "model" | "pin">): string | null {
  const why = opencodeRefusal(h.level(), h.model)
  if (why) return why
  if (h.pin?.() === "local") return "opencode sends the task to an OpenCode Zen model, and the model is pinned to local (/model auto routes again)"
  return null
}

/** Por qué no se puede correr la tarea ahora (antes de arrancar nada), o null. */
export function opencodeTaskRefusal(h: Pick<OpencodeTaskHost, "mode" | "unavailable" | "level" | "model" | "pin">): string | null {
  if (h.mode() === "plan") return "plan mode allows only explore subagents (an opencode worker writes files and runs commands)"
  const why = h.unavailable()
  if (why) return `opencode is not available: ${why}`
  return zenRefusal(h)
}

/** Corre una tarea en el trabajador opencode y devuelve su resultado como el de un subagente. */
export async function runOpencodeTask(h: OpencodeTaskHost, req: SubagentRequest, o: { toolId: string; callId?: string; signal: AbortSignal }): Promise<SubagentResult> {
  const why = opencodeTaskRefusal(h)
  if (why) throw new ToolError(why)
  // OpenCode Zen recibe la tarea y el proyecto: su consentimiento (el diálogo la primera vez) antes de arrancar nada
  if (!(await h.consent())) throw new ToolError(`no consent for opencode (/privacy consent ${OPENCODE_CONSENT} on)`)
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
  /** El nivel o el pin pueden cambiar mientras tanto: se mira otra vez antes de mandar algo a Zen. */
  const recheck = () => {
    const w = zenRefusal(h)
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
  /** Por qué ya no se puede mandar nada a Zen (cambió a media tarea), o null. */
  let stopWhy: string | null = null
  let graceTimer: ReturnType<typeof setTimeout> | undefined
  let limitTimer: ReturnType<typeof setTimeout> | undefined
  let watchTimer: ReturnType<typeof setInterval> | undefined
  const interrupt = () => {
    if (interrupted || sid === null) return
    interrupted = true
    const id = sid
    void c.interrupt(id).catch(() => {})
    // los diálogos abiertos de esta tarea se cierran ya (no esperan al fin de opencode)
    dialogs.abort()
    // si el fin no llega, se deja de esperar
    graceTimer = setTimeout(() => sse.abort(), h.graceMs ?? INTERRUPT_GRACE_MS)
  }
  const onAbort = () => interrupt()
  /** A media tarea: si el nivel pasó a local, el pin a local, el modelo ya no vale o se retiró el consentimiento, se interrumpe (nada más va a Zen). */
  const watch = () => {
    if (interrupted) return
    const w = zenRefusal(h) ?? (h.consentNow?.() === false ? `the consent for OpenCode Zen was withdrawn (/privacy consent ${OPENCODE_CONSENT} on)` : null)
    if (!w) return
    stopWhy = w
    interrupt()
  }

  /** Un permiso de opencode → la política de chimp → el diálogo de chimp → la respuesta, con el id de opencode (requestID). */
  const answer = async (p: OpencodePermission) => {
    const r = toPermissionRequest(p)
    const v: OpencodePolicyVerdict = interrupted || !h.decide ? { kind: "ask" } : await opencodePolicy(p, h.project, h.decide)
    let a: PermissionReply
    let message: string | undefined
    if (interrupted) a = "cancelled"
    else if (v.kind === "deny") {
      // un deny de config.json: sin diálogo, también en bypass
      a = "deny"
      message = `chimp's permission rules deny this: ${v.reason}. Do not retry it; continue without it or finish with a report of what is left.`
      wrap({ type: "notice", level: "warn", text: `opencode: ${p.summary} — ${v.reason}` })
    } else if (v.kind === "allow") a = "once"
    else a = await h.ask({ ...r, summary: `⑂ opencode · ${r.summary}` }, AbortSignal.any([o.signal, dialogs.signal]))
    const d = opencodeDecision(a)
    try {
      await c.replyPermission(p.sessionID, p.requestID, d, d === "reject" ? (message ?? rejectMessage(a)) : undefined)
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
    // el nivel y el pin se revisan también sin eventos (un paso largo del modelo no manda nada por un rato)
    watchTimer = setInterval(watch, h.watchMs ?? WATCH_MS)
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
      watch()
    }
  } catch (e) {
    if (e instanceof ToolError) throw e
    failure = e instanceof OpencodeError ? e.message : `opencode failed: ${errMsg(e)}`
  } finally {
    o.signal.removeEventListener("abort", onAbort)
    clearTimeout(graceTimer)
    clearTimeout(limitTimer)
    clearInterval(watchTimer)
    // sin el fin de opencode (el prompt pasó su tope, el SSE falló, un ToolError): la ejecución no sigue sola en el servidor
    if (sid !== null && !end && !interrupted) void c.interrupt(sid).catch(() => {})
    sse.abort()
    dialogs.abort()
    await Promise.allSettled([...asks])
    // /undo: el árbol después (lo que opencode cambió va al punto de control del padre); la red de seguridad de git
    if (guard) await guard.afterRun(call, { ok: true, output: "" }).catch(() => {})
    if (since > 0) h.sandbox?.afterCommand(since)
  }

  const text = sid ? await c.lastAssistantText(sid).catch(() => "") : ""
  if (stopWhy) return finish("error", `stopped: ${stopWhy} (it changed while opencode worked).${text ? `\n${text}` : ""}`)
  if (timedOut) return finish("error", `stopped after ${shownMs(h.taskMs ?? OPENCODE_TASK_MS)} (the time limit of an opencode task).${text ? `\n${text}` : ""}`)
  if (end?.reason === "done") return finish("done", text)
  if (end?.reason === "interrupted" || interrupted || o.signal.aborted) return finish("interrupted", text)
  if (end?.reason === "error") return finish("error", `${end.error}${text ? `\n${text}` : ""}`)
  return finish("error", failure ?? "the opencode event stream ended before the task did")
}
