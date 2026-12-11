// Ejecución de las llamadas de una respuesta (movido de agent/agent.ts sin cambios de comportamiento): permisos, diálogo,
// "omitidas" tras una negación o una cancelación, y los ganchos de guardias (ToolGuard) que agregan los hitos M1–M5
// (respaldos, llamadas repetidas, modo plan, hooks…). Sin guardias registradas se comporta exactamente como antes.
//
// Invariantes (endurecidas en varias revisiones; no cambiarlas sin pruebas):
// - `policy.decide()` se espera justo antes de cada llamada (nunca se decide por adelantado para toda la respuesta: una
//   regla de sesión aprobada en un diálogo vale para las llamadas que siguen).
// - Lo aprobado obliga: el diff aprobado lleva su `baseHash` como `expectedHash` y la herramienta falla si el archivo
//   cambió desde la vista previa.
// - Una negación del usuario en el diálogo omite el resto de la respuesta (DENIED_SKIP_NOTE); una regla `deny` de la
//   configuración y un Esc durante el diálogo no omiten las demás.
// - Un diálogo cancelado sin respuesta (motor caído, chimp saliendo) se registra como omitido (CANCELLED_NOTE), nunca
//   como negación del usuario, y omite el resto de la respuesta con la misma nota.
// - El diálogo propio de una guardia (`beforeRun`, p. ej. "¿seguir sin respaldo?") sigue las mismas reglas: negarlo omite
//   el resto de la respuesta, cancelarlo es omitida (no negación) y un Esc solo la omite.
// - La espera del diálogo no cuenta en `durationMs` (va aparte en `waitMs`).
// - Las guardias nunca pierden resultados ni amplían permisos: una que lanza en `afterRun`/`afterBatch` deja el
//   resultado real con una nota; `afterBatch` solo cambia `content` (sin 0x00); un Esc durante `beforeRun` impide la
//   llamada; lo aprobado tras subir allow → ask corre con las opciones de la decisión original; y sus reglas de sesión
//   llevan el prefijo `guard:` (nunca coinciden con una regla de la política).
import type { AgentEvent, AgentStatus, PermissionReply, PermissionRequest } from "../agent/events"
import { noNul } from "../agent/template"
import type { ChimpConfig } from "../config"
import { imageLabel } from "../images"
import type { ContentPart } from "./conversation"
import { runOptionsFor, type Decision, type PermissionPolicy } from "../permissions"
import { childScrubNames } from "../secrets"
import type { CallResult, RunCall } from "../providers/types"
import { bash } from "../tools/bash"
import { sessionSpec, type ToolRegistry } from "../tools/registry"
import type { JobManager } from "../tools/jobs"
import type { Args, BashSandbox, Preview, SubagentRun, Tool, ToolContext, ToolOutput } from "../tools/types"
import { displayPath, truncateMiddle, validateArgs } from "../tools/util"

/** Tope de la salida de cada comando `!` de una skill (va dentro del cuerpo de la skill). */
const BANG_OUTPUT_CHARS = 8000

/** Resultado de una llamada que no corrió por Esc. */
export const SKIPPED_NOTE = "Error: interrupted by the user before this call ran."
/** Resultado de las llamadas que siguen, en la misma respuesta, a una que el usuario negó (p. ej. "editar y
 * luego correr las pruebas": si se niega la edición, las pruebas no corren). */
export const DENIED_SKIP_NOTE = "Error: not run: an earlier call in this turn was denied by the user."
/** Resultado de una llamada cuyo diálogo de permiso se canceló sin respuesta (el motor se cayó o chimp salió)
 * y de las que la siguen en la misma respuesta: no es una negación del usuario. */
export const CANCELLED_NOTE = "Error: did not run: the engine stopped or chimp exited before the user answered."

export interface ToolRunnerHost {
  readonly cwd: string
  readonly config: ChimpConfig
  readonly tools: ToolRegistry
  readonly policy: PermissionPolicy
  /** `signal` se aborta con un Esc: la UI debe cerrar el diálogo; la respuesta tardía se ignora.
   * "cancelled": el diálogo se cerró sin respuesta del usuario (motor caído, chimp saliendo). */
  ask(req: PermissionRequest, signal: AbortSignal): Promise<PermissionReply>
  emit(e: AgentEvent): void
  /** Para limpiar tras un error: un callback roto de la UI no debe tapar el error original. */
  safeEmit(e: AgentEvent): void
  id(prefix: string): string
  /** El usuario pidió interrumpir (Esc); se lee en cada llamada. */
  readonly interrupted: boolean
  /** Se aborta con el Esc; se lee en cada llamada (cambia en cada operación del agente). */
  readonly signal: AbortSignal
  /** Tope de la salida de cada herramienta para la siguiente petición (local: config.toolOutputMaxChars). */
  maxOutputChars(): number
  /** La sesión activa es la nube (se lee en cada llamada): solo entonces valen los parámetros `cloudParams` (tarea B3). */
  readonly cloud?: boolean
  /** Una skill pesada con el motor local (spec §10.7): el diálogo de opciones del controlador. Sin él, se cancela. */
  confirmHeavy?: (skill: string, tokens: number, signal: AbortSignal) => Promise<"load" | "cloud" | "cancel">
  /** Los trabajos en segundo plano de la corrida (bash con run_in_background, job_output, job_kill). */
  readonly jobs?: JobManager
  /** Lanza un subagente (la herramienta task, spec SP6 §4). Sin ella, task no corre. */
  readonly subagent?: SubagentRun
  /** La jaula de bash de la corrida (también para los `!` de skills y comandos). Sin ella, bash corre sin jaula. */
  readonly sandbox?: BashSandbox
}

/** Una llamada `task` de tipo explore: las consecutivas corren a la vez (spec SP6 §4.3). Una `general` corre sola (escribe
 * en el punto de control abierto del padre, cuyo respaldo no es seguro con escritores en paralelo). */
const isExploreTask = (c: RunCall | undefined): boolean => c?.ok === true && c.name === "task" && c.arguments.type === "explore"

export interface GuardCall {
  /** El id de la tarjeta (tool-start). */
  id: string
  tool: Tool
  name: string
  args: Args
  callId?: string
  /** La posición de la llamada en la respuesta (results[index] en afterBatch). */
  index: number
}

export type GuardCheck = { kind: "deny"; output: string } | { kind: "skip"; output: string } | { kind: "ask"; note: string; rule: string } | { kind: "note"; note: string }
/**
 * Lo que `beforeRun` puede pedir: no correr la llamada (`abort`, un error); o, cuando la guardia abrió su propio diálogo,
 * lo mismo que ese diálogo valdría en el del permiso: `deny` = el usuario dijo que no (omite el resto de la respuesta
 * con DENIED_SKIP_NOTE), `cancelled` = se cerró sin respuesta (motor caído, chimp saliendo: omitida, y el resto con
 * CANCELLED_NOTE) y `skip` = Esc (omitida, con SKIPPED_NOTE).
 */
export type GuardBefore = { kind: "abort"; output: string } | { kind: "deny"; output: string } | { kind: "cancelled" } | { kind: "skip" }

/**
 * Un guardián de las llamadas. Etapas: `check` (antes del permiso: negar o saltar sin diálogo, forzar el diálogo con una
 * nota, o solo agregar una nota al diálogo), `beforeRun` (aprobada, justo antes de correr: abortar), `afterRun` (corrió,
 * bien o mal según `out.ok`: texto que se agrega al resultado) y `afterBatch` (todas las llamadas de la respuesta: puede
 * cambiar `content`).
 */
export interface ToolGuard {
  readonly name: string
  /** La guardia también revisa (con `check`, como una llamada de bash) los comandos `!` de skills y comandos (Task 37), y
   * envuelve los aprobados con `beforeRun`/`afterRun` (los respaldos de /undo). */
  readonly exec?: boolean
  check?(c: GuardCall, d: Decision): Promise<GuardCheck | void>
  beforeRun?(c: GuardCall): Promise<GuardBefore | void>
  /** Campos extra del contexto con el que corre esta llamada (p. ej. `skipSensitive`). */
  runCtx?(c: GuardCall): Partial<ToolContext> | void
  afterRun?(c: GuardCall, out: ToolOutput): Promise<string | void>
  afterBatch?(calls: GuardCall[], results: CallResult[]): Promise<void>
  /** Empieza un turno del usuario (la pregunta y su índice en messages). */
  turnStart?(question: string, msgIndex: number): void
  /** El mensaje del turno ya empezado (antes de armar su texto: `/skill`, `/comando`) quedó en messages en `msgIndex`. */
  turnIndex?(msgIndex: number): void
  /** Termina el turno del usuario. */
  turnEnd?(): void
  /** Al terminar la respuesta (sin llamadas, y sin que un hook Stop siga el turno): una nota que solo se muestra al
   * usuario (p. ej. la pasada profunda de impeccable); null si no hay nada. Nunca sigue el turno. */
  stopPass?(): Promise<string | null>
}

type Finish = (ok: boolean, output: string, extra?: { denied?: boolean; skipped?: boolean; display?: Preview; parts?: ContentPart[]; sandbox?: ToolOutput["sandbox"] }) => void

const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e))

/** Prefijo de las reglas de sesión que vienen de una guardia (`check` → ask): así una guardia nunca agrega una regla
 * de la política ("bash", "write_file"…) que ampliaría los permisos al contestar "esta sesión". */
export const GUARD_RULE_PREFIX = "guard:"
const guardRule = (rule: string) => (rule.startsWith(GUARD_RULE_PREFIX) ? rule : GUARD_RULE_PREFIX + rule)

/** Nota corta para el resultado cuando una guardia lanza (afterRun, afterBatch): el resultado real se conserva. */
const guardFailedNote = (g: ToolGuard, e: unknown) => `[guard ${g.name} failed: ${errMsg(e).slice(0, 200)}]`

export class ToolRunner {
  readonly guards: ToolGuard[] = []
  constructor(private h: ToolRunnerHost) {}

  private status(s: AgentStatus) {
    this.h.emit({ type: "status", status: s })
  }

  /** Avisa a las guardias que empieza un turno del usuario. Una guardia que lanza no detiene el turno ni a las demás. */
  turnStart(question: string, msgIndex: number): void {
    for (const g of this.guards) {
      try {
        g.turnStart?.(question, msgIndex)
      } catch {
        // la guardia se queda sin su inicio de turno; el turno sigue
      }
    }
  }

  /** Avisa a las guardias en qué índice de messages quedó el mensaje de un turno que empezó antes de tenerlo. */
  turnIndex(msgIndex: number): void {
    for (const g of this.guards) {
      try {
        g.turnIndex?.(msgIndex)
      } catch {
        // la guardia se queda con el índice que tenía; el turno sigue
      }
    }
  }

  /** Avisa a las guardias que terminó el turno del usuario (siempre, también tras un error o un Esc). */
  turnEnd(): void {
    for (const g of this.guards) {
      try {
        g.turnEnd?.()
      } catch {
        // ignorado a propósito: el cierre del turno no falla por una guardia
      }
    }
  }

  /** Las pasadas de Stop de las guardias (stopPass), en orden; con Esc no se lanza ninguna más. Una guardia que lanza no
   * detiene a las demás ni el final del turno. */
  async stopPasses(notice: (text: string) => void): Promise<void> {
    for (const g of this.guards) {
      if (!g.stopPass || this.h.interrupted) continue
      try {
        const t = await g.stopPass()
        if (t && !this.h.interrupted) notice(t)
      } catch {
        // la pasada solo informa: su fallo no cambia el turno
      }
    }
  }

  /** El contexto de las herramientas; `toolId`: el id de la tarjeta de la llamada que va a correr y `callId` el del
   * proveedor (la herramienta task). */
  toolCtx(toolId?: string, callId?: string): ToolContext {
    const heavy = this.h.confirmHeavy
    const sub = this.h.subagent
    const limits = this.h.config.subagents
    return {
      cwd: this.h.cwd,
      signal: this.h.signal,
      maxOutputChars: this.h.maxOutputChars(),
      bashTimeoutMs: this.h.config.bashTimeoutMs,
      cloud: this.h.cloud === true,
      childEnvDeny: childScrubNames(this.h.config.providers ?? {}),
      exec: (cmd) => this.execBash(cmd),
      ...(this.h.jobs ? { jobs: this.h.jobs } : {}),
      ...(this.h.sandbox ? { sandbox: this.h.sandbox } : {}),
      ...(heavy ? { confirmHeavy: (skill: string, tokens: number) => this.confirmHeavy(heavy, skill, tokens) } : {}),
      ...(toolId !== undefined ? { toolId } : {}),
      ...(callId !== undefined ? { callId } : {}),
      ...(sub ? { subagent: sub, subagentLimits: { resultMaxChars: limits.resultMaxChars } } : {}),
    }
  }

  /** El diálogo de una skill pesada; un Esc (la señal) o un diálogo que falla cuentan como cancelar. */
  private confirmHeavy(
    heavy: NonNullable<ToolRunnerHost["confirmHeavy"]>,
    skill: string,
    tokens: number,
  ): Promise<"load" | "cloud" | "cancel"> {
    const signal = this.h.signal
    if (signal.aborted || this.h.interrupted) return Promise.resolve("cancel")
    return new Promise((resolve) => {
      const onAbort = () => resolve("cancel")
      signal.addEventListener("abort", onAbort, { once: true })
      const done = (a: "load" | "cloud" | "cancel") => {
        signal.removeEventListener("abort", onAbort)
        resolve(signal.aborted ? "cancel" : a)
      }
      Promise.resolve()
        .then(() => heavy(skill, tokens, signal))
        .then(
          (a) => done(a === "load" || a === "cloud" ? a : "cancel"),
          () => done("cancel"),
        )
    })
  }

  /**
   * Un bash pedido por una skill o un comando (`!`): misma política, mismo diálogo, mismo entorno (el de lista blanca de un
   * comando auto-permitido; sin llaves) y las mismas guardias que revisan bash antes del permiso (`exec`: el modo plan, los
   * archivos sensibles) y lo respaldan para /undo (`exec`: snapshots). Nunca corre sin pasar por `policy.decide()`; "esta
   * sesión" en el diálogo guarda la misma regla que en una llamada del modelo.
   */
  private async execBash(command: string): Promise<{ kind: "ok" | "error"; output: string } | { kind: "denied"; reason: string }> {
    const tool = this.h.tools.get("bash") ?? bash
    const args = { command }
    if (this.h.interrupted) return { kind: "denied", reason: "interrupted by the user" }
    let d: Decision
    try {
      d = await this.h.policy.decide(tool, args)
    } catch (e) {
      return { kind: "denied", reason: errMsg(e) }
    }
    let upgraded: Decision | undefined
    let shownRule: string | undefined
    let note = "requested by a skill or command"
    const gc: GuardCall = { id: this.h.id("t"), tool, name: "bash", args, index: 0 }
    for (const g of this.guards) {
      if (!g.exec || !g.check) continue
      const v = await g.check(gc, d)
      if (!v) continue
      if (v.kind === "deny" || v.kind === "skip") return { kind: "denied", reason: v.output.replace(/^Error:\s*/, "").replace(/\.$/, "") }
      if (v.kind === "ask") {
        const rule = guardRule(v.rule)
        if (d.kind === "allow" && !this.h.policy.sessionRules.has(rule)) {
          upgraded = d
          d = { kind: "ask", rule }
          shownRule = v.rule
        }
        note = `${note}\n${v.note}`
      }
      if (v.kind === "note") note = `${note}\n${v.note}`
    }
    if (d.kind === "deny") return { kind: "denied", reason: d.reason }
    if (d.kind === "ask") {
      if (d.note) note = `${note}\n${d.note}`
      this.status("asking")
      let a: PermissionReply | null
      try {
        a = await this.askUser({ id: gc.id, tool: "bash", icon: tool.icon, summary: command.split("\n")[0]!, preview: { kind: "command", command, cwd: this.h.cwd }, note, rule: shownRule ?? d.rule, ...(d.once ? { once: true } : {}) })
      } finally {
        this.status("tool")
      }
      if (a === null || this.h.interrupted) return { kind: "denied", reason: "interrupted by the user" }
      if (a !== "once" && a !== "session") return { kind: "denied", reason: a === "deny" ? "the user denied it" : "the dialog was closed without an answer" }
      if (a === "session" && !d.once) this.h.policy.remember(d.rule)
    }
    // aprobado: las guardias `exec` lo envuelven como a un bash del modelo (el respaldo de /undo antes y después); lo que
    // contestó el usuario en el diálogo de una guardia vale como en el del permiso. Una guardia que lanza aquí impide que
    // corra (como en runCall), con el motivo
    for (const g of this.guards) {
      if (!g.exec || !g.beforeRun) continue
      let v: GuardBefore | void
      try {
        v = await g.beforeRun(gc)
      } catch (e) {
        return { kind: "denied", reason: `guard ${g.name} failed: ${errMsg(e).slice(0, 200)}` }
      }
      if (!v) continue
      if (v.kind === "deny") return { kind: "denied", reason: "the user chose not to run it" }
      if (v.kind === "cancelled") return { kind: "denied", reason: "the dialog was closed without an answer" }
      if (v.kind === "skip") return { kind: "denied", reason: "interrupted by the user" }
      return { kind: "denied", reason: v.output.replace(/^Error:\s*/, "").replace(/\.$/, "") }
    }
    if (this.h.interrupted) return { kind: "denied", reason: "interrupted by the user" }
    const ctx: ToolContext = {
      cwd: this.h.cwd,
      signal: this.h.signal,
      maxOutputChars: Math.min(BANG_OUTPUT_CHARS, this.h.maxOutputChars()),
      bashTimeoutMs: this.h.config.bashTimeoutMs,
      childEnvDeny: childScrubNames(this.h.config.providers ?? {}),
      // en la jaula como un bash del modelo
      ...(this.h.sandbox ? { sandbox: this.h.sandbox } : {}),
    }
    let r: ToolOutput
    try {
      r = await tool.run(args, ctx, runOptionsFor(upgraded ?? d))
    } catch (e) {
      r = { ok: false, output: `Error: ${errMsg(e)}` }
    }
    // corrió (bien o mal): lo que cambió queda en el punto de control del turno. El texto de una guardia va con la salida
    // (dentro del tope); una guardia que lanza no entra al texto de la skill o el comando: es un aviso aparte
    let output = noNul(r.output)
    for (const g of this.guards) {
      if (!g.exec || !g.afterRun) continue
      let extra: string | void
      try {
        extra = await g.afterRun(gc, { ...r })
      } catch (e) {
        this.h.safeEmit({ type: "notice", level: "warn", text: `The ! command \`${command.split("\n")[0]!.slice(0, 200)}\`: ${guardFailedNote(g, e)}` })
        continue
      }
      if (typeof extra === "string" && extra) output += "\n\n" + noNul(extra)
    }
    return { kind: r.ok ? "ok" : "error", output: truncateMiddle(output, ctx.maxOutputChars) }
  }

  /** Pregunta al usuario; null si llega un Esc antes de la respuesta (la señal se aborta para la UI). */
  private askUser(req: PermissionRequest): Promise<PermissionReply | null> {
    const signal = this.h.signal
    if (signal.aborted) return Promise.resolve(null)
    return new Promise((resolve, reject) => {
      const onAbort = () => resolve(null)
      signal.addEventListener("abort", onAbort, { once: true })
      const done = () => signal.removeEventListener("abort", onAbort)
      let p: Promise<PermissionReply>
      try {
        p = Promise.resolve(this.h.ask(req, signal))
      } catch (e) {
        done()
        reject(e)
        return
      }
      p.then(
        (a) => {
          done()
          resolve(a)
        },
        (e) => {
          done()
          reject(e)
        },
      )
    })
  }

  /**
   * Las llamadas de una respuesta, en orden; cada resultado lleva además callId y name, y al final corren los afterBatch.
   * Las `task` explore consecutivas (spec SP6 §4.3) corren a la vez, hasta subagents.maxParallel en vuelo, cada una por
   * su camino normal (guardias, permiso, eventos); sus resultados quedan en su lugar (results[index]). Una negación o un
   * diálogo cancelado de una de ellas no omite las demás del grupo, sí las llamadas que vienen después.
   */
  async run(calls: RunCall[]): Promise<CallResult[]> {
    const results: CallResult[] = []
    const ran: GuardCall[] = [] // guardias: las llamadas que llegaron a decide()
    /** Por qué las llamadas que quedan de esta respuesta no corren: el usuario negó una (pueden depender de
     * ella) o un diálogo se canceló sin respuesta (el motor se cayó o chimp sale; no es una negación). */
    let skipRest: string | null = null
    /** Una llamada; devuelve la nota con la que se omiten las que siguen (o null). */
    const one = (index: number, skip: string | null) => this.runOne(calls[index]!, index, skip, results, ran)
    for (let index = 0; index < calls.length; ) {
      if (skipRest === null && !this.h.interrupted && isExploreTask(calls[index])) {
        let end = index
        while (isExploreTask(calls[end])) end++
        const from = index
        const outcomes: (string | null)[] = []
        let next = from
        // si una llamada rechaza, el trabajador anota el error y sigue con las demás: ninguna hermana queda sin observar
        // y el grupo termina completo; el error se relanza al final
        let failure: { e: unknown } | null = null
        const worker = async () => {
          while (next < end) {
            const i = next++
            try {
              outcomes[i - from] = await one(i, null)
            } catch (e) {
              failure ??= { e }
            }
          }
        }
        await Promise.all(Array.from({ length: Math.min(Math.max(1, this.h.config.subagents.maxParallel), end - from) }, worker))
        if (failure) throw (failure as { e: unknown }).e
        skipRest = outcomes.find((o) => o !== null) ?? null
        index = end
        continue
      }
      skipRest = (await one(index, skipRest)) ?? skipRest
      index++
    }
    // guardias: todas las llamadas de la respuesta, en el orden de la respuesta (las de un grupo pudieron llegar a
    // decide() en otro orden). Solo cambian `content` (sin 0x00); los estados y el resto de cada resultado son los
    // reales. Una guardia que lanza no pierde resultados: se quedan como estaban antes de ella, con una nota en los de las
    // llamadas que recibió.
    ran.sort((a, b) => a.index - b.index)
    for (const g of this.guards) {
      if (!g.afterBatch) continue
      const before = results.map((r) => ({ ...r }))
      let failed: string | null = null
      try {
        await g.afterBatch(ran, results)
      } catch (e) {
        failed = guardFailedNote(g, e)
      }
      const now = results.slice()
      results.length = 0
      for (let i = 0; i < before.length; i++) {
        const b = before[i]!
        const c = failed === null ? now[i]?.content : undefined
        results.push({ ...b, content: noNul(typeof c === "string" ? c : b.content) })
      }
      if (failed !== null) for (const c of ran) if (results[c.index]) results[c.index]!.content += "\n\n" + noNul(failed)
    }
    return results
  }

  /** Una llamada de la respuesta (o su nota de omitida); su resultado queda en results[index]. Devuelve la nota con la que
   * se omiten las llamadas que siguen (el usuario negó esta o su diálogo se canceló), o null. */
  private async runOne(c: RunCall, index: number, skipRest: string | null, results: CallResult[], ran: GuardCall[]): Promise<string | null> {
    const id = this.h.id("t")
    let tRun: number | undefined
    let waitMs: number | undefined
    /** Cuándo terminó la herramienta (antes de los afterRun: el tiempo de los hooks va en su propia línea). */
    let tEnd: number | undefined
    let finished = false
    const finish: Finish = (ok, output0, extra = {}) => {
      if (finished) return
      finished = true
      const output = noNul(output0) // el resultado no trae 0x00 (sería un marcador falso)
      this.h.safeEmit({
        type: "tool-end",
        id,
        ok,
        denied: extra.denied ?? false,
        ...(extra.skipped ? { skipped: true } : {}),
        output,
        display: extra.display,
        durationMs: tRun === undefined ? 0 : (tEnd ?? performance.now()) - tRun,
        ...(waitMs !== undefined ? { waitMs } : {}),
        ...(extra.sandbox ? { sandbox: extra.sandbox } : {}),
      })
      // imágenes del resultado (Task 47): van por referencia al resultado y una línea ▣ por cada una en la tarjeta
      const parts = extra.parts?.filter((p) => p.type === "text" || p.type === "image")
      const images = parts?.filter((p) => p.type === "image") ?? []
      for (const p of images) this.h.safeEmit({ type: "image", toolId: id, ref: p.ref, label: noNul(imageLabel(output, p)) })
      // por índice: las de un grupo de task terminan en cualquier orden
      results[index] = {
        content: output,
        status: ok ? "ok" : extra.skipped ? "skipped" : extra.denied ? "denied" : "error",
        ran: tRun !== undefined,
        ...(c.callId ? { callId: c.callId } : {}),
        ...(c.ok ? { name: c.name } : {}),
        ...(parts && images.length ? { parts } : {}),
      }
    }
    if (this.h.interrupted) {
      this.h.safeEmit({ type: "tool-start", id, name: c.ok ? c.name : "invalid", icon: "!", summary: "", args: c.ok ? c.arguments : {} })
      finish(false, SKIPPED_NOTE, { skipped: true })
      return null
    }
    if (skipRest !== null) {
      const tool = c.ok ? this.h.tools.get(c.name) : undefined
      let summary = ""
      try {
        summary = c.ok && tool ? tool.summary(c.arguments) : ""
      } catch {
        // un resumen roto no importa aquí
      }
      this.h.safeEmit({ type: "tool-start", id, name: c.ok ? c.name : "invalid", icon: tool?.icon ?? "!", summary, args: c.ok ? c.arguments : {} })
      finish(false, skipRest, { skipped: true })
      return null
    }
    try {
      const outcome = await this.runCall(
        c,
        id,
        finish,
        {
          started: () => {
            tRun = performance.now()
          },
          waited: (ms) => {
            waitMs = ms
          },
          ended: () => {
            tEnd = performance.now()
          },
        },
        ran,
        index,
      )
      if (outcome === "user-denied") return DENIED_SKIP_NOTE
      if (outcome === "cancelled") return CANCELLED_NOTE
    } catch (e) {
      finish(false, `Error: ${errMsg(e)}`)
    }
    return null
  }

  private async runCall(
    c: RunCall,
    id: string,
    finish: Finish,
    timing: { started: () => void; waited: (ms: number) => void; ended: () => void },
    ran: GuardCall[],
    index: number,
  ): Promise<"user-denied" | "cancelled" | void> {
    if (!c.ok) {
      this.h.emit({ type: "tool-start", id, name: "invalid", icon: "!", summary: c.raw.slice(0, 80), args: {} })
      // de la nube (trae el id del proveedor): llamadas nativas; del motor local: el formato <tool_call> de Qwen3
      finish(
        false,
        c.callId !== undefined
          ? `Error: ${c.error}. Call the tool again with valid JSON arguments.`
          : `Error: ${c.error}. Write the call again as <tool_call>\n{"name": "<tool>", "arguments": {...}}\n</tool_call> with valid JSON.`,
      )
      return
    }
    const tool = this.h.tools.get(c.name)
    const args = c.arguments
    let summary = ""
    try {
      summary = tool ? tool.summary(args) : ""
    } catch {
      // un resumen roto no detiene la llamada
    }
    this.h.emit({ type: "tool-start", id, name: c.name, icon: tool?.icon ?? "?", summary, args })
    if (!tool) {
      const r = await this.h.tools.run(c.name, args, this.toolCtx())
      finish(false, r.output)
      return
    }
    // Argumentos inválidos: el error va al modelo sin preguntarle al usuario por una llamada que fallaría.
    // decide() es asíncrona (verifica el repositorio para un git de solo lectura).
    let d: Decision
    try {
      // con el motor local, contra la definición que vio (sin los parámetros de la nube: tarea B3)
      validateArgs(sessionSpec(tool, this.h.cloud === true), args)
      d = await this.h.policy.decide(tool, args)
    } catch (e) {
      finish(false, `Error: ${errMsg(e)}`)
      return
    }
    // guardias: antes del permiso (negar o saltar sin diálogo, forzar el diálogo, agregar una nota al diálogo)
    const gc: GuardCall = { id, tool, name: c.name, args, index, ...(c.callId ? { callId: c.callId } : {}) }
    ran.push(gc)
    let guardNote: string | undefined
    /** La decisión "allow" original cuando una guardia la sube a "ask": lo aprobado corre con sus opciones (entorno
     * saneado, tope de 30 s, git endurecido), no con el entorno completo de una regla del usuario. */
    let upgraded: Decision | undefined
    /** La regla que ve el usuario en el diálogo cuando la puso una guardia (sin el prefijo). */
    let shownRule: string | undefined
    for (const g of this.guards) {
      const v = g.check ? await g.check(gc, d) : undefined
      if (!v) continue
      if (v.kind === "deny") {
        finish(false, v.output, { denied: true })
        return
      }
      if (v.kind === "skip") {
        finish(false, v.output, { skipped: true })
        return
      }
      if (v.kind === "ask") {
        const rule = guardRule(v.rule)
        if (d.kind === "allow" && !this.h.policy.sessionRules.has(rule)) {
          upgraded = d
          d = { kind: "ask", rule }
          shownRule = v.rule
        }
        guardNote = v.note
      }
      if (v.kind === "note") guardNote = guardNote ? `${guardNote}\n${v.note}` : v.note
    }
    if (this.h.interrupted) {
      finish(false, SKIPPED_NOTE, { skipped: true })
      return
    }
    if (d.kind === "deny") {
      finish(false, `Error: permission denied (${d.reason}).`, { denied: true })
      return
    }
    let expectedHash: string | undefined
    if (d.kind === "ask") {
      this.status("asking")
      this.h.emit({ type: "tool-status", id, status: "asking" })
      let preview: Preview
      try {
        preview = tool.preview
          ? await tool.preview(args, this.toolCtx())
          : { kind: "path", path: displayPath(tool.paths(args, this.h.cwd)[0] ?? this.h.cwd, this.h.cwd) }
      } catch (e) {
        preview = { kind: "error", message: errMsg(e) }
      }
      // La vista previa falla con lo mismo que fallaría la ejecución (old_string no está, ruta con ~…).
      if (preview.kind === "error") {
        finish(false, `Error: ${preview.message}`)
        return
      }
      // la nota del modo de permiso (por qué pregunta aunque el modo permitiría), antes de las de las guardias
      const note = [preview.kind === "diff" ? preview.note : undefined, d.note, guardNote].filter(Boolean).join("\n") || undefined
      const t0 = performance.now()
      let ans: PermissionReply | null
      try {
        ans = await this.askUser({ id, tool: c.name, icon: tool.icon, summary, preview, ...(note ? { note } : {}), rule: shownRule ?? d.rule, ...(d.once ? { once: true } : {}) })
      } finally {
        timing.waited(performance.now() - t0)
      }
      if (ans === null || this.h.interrupted) {
        finish(false, "Error: interrupted by the user; this call did not run.", { denied: true })
        return
      }
      if (ans === "cancelled") {
        finish(false, CANCELLED_NOTE, { skipped: true })
        return "cancelled"
      }
      if (ans === "deny") {
        finish(false, "Error: the user denied this tool call. Do not retry it; ask the user how to continue.", { denied: true })
        return "user-denied"
      }
      // `once`: el diálogo no ofrece "esta sesión" (la llamada pregunta siempre); si llega, vale como "esta vez"
      if (ans === "session" && !d.once) this.h.policy.remember(d.rule)
      // lo aprobado obliga: si el archivo cambió desde la vista previa, la herramienta falla
      if (preview.kind === "diff") expectedHash = preview.baseHash
    }
    this.status("tool")
    this.h.emit({ type: "tool-status", id, status: "running" })
    // guardias: aprobada, justo antes de correr (p. ej. sin respaldo no se escribe); su tiempo no cuenta en durationMs.
    // Lo que el usuario contestó en el diálogo de una guardia vale como en el del permiso.
    for (const g of this.guards) {
      const v = g.beforeRun ? await g.beforeRun(gc) : undefined
      if (!v) continue
      if (v.kind === "deny") {
        finish(false, v.output, { denied: true })
        return "user-denied"
      }
      if (v.kind === "cancelled") {
        finish(false, CANCELLED_NOTE, { skipped: true })
        return "cancelled"
      }
      if (v.kind === "skip") {
        finish(false, SKIPPED_NOTE, { skipped: true })
        return
      }
      finish(false, v.output)
      return
    }
    // un Esc mientras esperaban las guardias: la llamada no corre
    if (this.h.interrupted) {
      finish(false, SKIPPED_NOTE, { skipped: true })
      return
    }
    timing.started()
    const rctx = this.toolCtx(id, c.callId)
    for (const g of this.guards) Object.assign(rctx, g.runCtx?.(gc) ?? {})
    const r = await this.h.tools.run(c.name, args, rctx, {
      ...runOptionsFor(upgraded ?? d),
      ...(expectedHash !== undefined ? { expectedHash } : {}),
    })
    // guardias: corrió, bien o mal (cada guardia decide con `out.ok`); su texto se agrega al resultado. Una guardia que
    // lanza no cambia el resultado real (salida, ok, display): solo agrega una nota.
    timing.ended()
    const { ok, display, parts, sandbox } = r
    let output = r.output
    for (const g of this.guards) {
      if (!g.afterRun) continue
      let extra: string | void
      try {
        extra = await g.afterRun(gc, { ...r })
      } catch (e) {
        extra = guardFailedNote(g, e)
      }
      if (typeof extra === "string" && extra) output += "\n\n" + extra
    }
    finish(ok, output, { display, ...(parts ? { parts } : {}), ...(sandbox ? { sandbox } : {}) })
  }
}
