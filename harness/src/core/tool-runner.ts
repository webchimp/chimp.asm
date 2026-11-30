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
// - La espera del diálogo no cuenta en `durationMs` (va aparte en `waitMs`).
import type { AgentEvent, AgentStatus, PermissionReply, PermissionRequest } from "../agent/events"
import { noNul } from "../agent/template"
import type { ChimpConfig } from "../config"
import { runOptionsFor, type Decision, type PermissionPolicy } from "../permissions"
import type { CallResult, RunCall } from "../providers/types"
import type { ToolRegistry } from "../tools/registry"
import type { Args, Preview, Tool, ToolContext, ToolOutput } from "../tools/types"
import { displayPath, validateArgs } from "../tools/util"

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
}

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
export type GuardBefore = { kind: "abort"; output: string }

/**
 * Un guardián de las llamadas. Etapas: `check` (antes del permiso: negar o saltar sin diálogo, forzar el diálogo con una
 * nota, o solo agregar una nota al diálogo), `beforeRun` (aprobada, justo antes de correr: abortar), `afterRun` (corrió,
 * bien o mal según `out.ok`: texto que se agrega al resultado) y `afterBatch` (todas las llamadas de la respuesta: puede
 * cambiar `content`).
 */
export interface ToolGuard {
  readonly name: string
  check?(c: GuardCall, d: Decision): Promise<GuardCheck | void>
  beforeRun?(c: GuardCall): Promise<GuardBefore | void>
  afterRun?(c: GuardCall, out: ToolOutput): Promise<string | void>
  afterBatch?(calls: GuardCall[], results: CallResult[]): Promise<void>
}

type Finish = (ok: boolean, output: string, extra?: { denied?: boolean; skipped?: boolean; display?: Preview }) => void

const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e))

export class ToolRunner {
  readonly guards: ToolGuard[] = []
  constructor(private h: ToolRunnerHost) {}

  private status(s: AgentStatus) {
    this.h.emit({ type: "status", status: s })
  }

  toolCtx(): ToolContext {
    return {
      cwd: this.h.cwd,
      signal: this.h.signal,
      maxOutputChars: this.h.maxOutputChars(),
      bashTimeoutMs: this.h.config.bashTimeoutMs,
    }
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

  /** Las llamadas de una respuesta, en orden; cada resultado lleva además callId y name, y al final corren los afterBatch. */
  async run(calls: RunCall[]): Promise<CallResult[]> {
    const results: CallResult[] = []
    const ran: GuardCall[] = [] // guardias: las llamadas que llegaron a decide()
    /** Por qué las llamadas que quedan de esta respuesta no corren: el usuario negó una (pueden depender de
     * ella) o un diálogo se canceló sin respuesta (el motor se cayó o chimp sale; no es una negación). */
    let skipRest: string | null = null
    for (let index = 0; index < calls.length; index++) {
      const c = calls[index]!
      const id = this.h.id("t")
      let tRun: number | undefined
      let waitMs: number | undefined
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
          durationMs: tRun === undefined ? 0 : performance.now() - tRun,
          ...(waitMs !== undefined ? { waitMs } : {}),
        })
        results.push({
          content: output,
          status: ok ? "ok" : extra.skipped ? "skipped" : extra.denied ? "denied" : "error",
          ran: tRun !== undefined,
          ...(c.callId ? { callId: c.callId } : {}),
          ...(c.ok ? { name: c.name } : {}),
        })
      }
      if (this.h.interrupted) {
        this.h.safeEmit({ type: "tool-start", id, name: c.ok ? c.name : "invalid", icon: "!", summary: "", args: c.ok ? c.arguments : {} })
        finish(false, SKIPPED_NOTE, { skipped: true })
        continue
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
        continue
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
          },
          ran,
          index,
        )
        if (outcome === "user-denied") skipRest = DENIED_SKIP_NOTE
        else if (outcome === "cancelled") skipRest = CANCELLED_NOTE
      } catch (e) {
        finish(false, `Error: ${errMsg(e)}`)
      }
    }
    for (const g of this.guards) if (g.afterBatch) await g.afterBatch(ran, results) // guardias
    return results
  }

  private async runCall(
    c: RunCall,
    id: string,
    finish: Finish,
    timing: { started: () => void; waited: (ms: number) => void },
    ran: GuardCall[],
    index: number,
  ): Promise<"user-denied" | "cancelled" | void> {
    if (!c.ok) {
      this.h.emit({ type: "tool-start", id, name: "invalid", icon: "!", summary: c.raw.slice(0, 80), args: {} })
      finish(false, `Error: ${c.error}. Write the call again as <tool_call>\n{"name": "<tool>", "arguments": {...}}\n</tool_call> with valid JSON.`)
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
      validateArgs(tool.spec, args)
      d = await this.h.policy.decide(tool, args)
    } catch (e) {
      finish(false, `Error: ${errMsg(e)}`)
      return
    }
    // guardias: antes del permiso (negar o saltar sin diálogo, forzar el diálogo, agregar una nota al diálogo)
    const gc: GuardCall = { id, tool, name: c.name, args, index, ...(c.callId ? { callId: c.callId } : {}) }
    ran.push(gc)
    let guardNote: string | undefined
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
        if (d.kind === "allow" && !this.h.policy.sessionRules.has(v.rule)) d = { kind: "ask", rule: v.rule }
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
      const note = [preview.kind === "diff" ? preview.note : undefined, guardNote].filter(Boolean).join("\n") || undefined
      const t0 = performance.now()
      let ans: PermissionReply | null
      try {
        ans = await this.askUser({ id, tool: c.name, icon: tool.icon, summary, preview, ...(note ? { note } : {}), rule: d.rule })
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
      if (ans === "session") this.h.policy.remember(d.rule)
      // lo aprobado obliga: si el archivo cambió desde la vista previa, la herramienta falla
      if (preview.kind === "diff") expectedHash = preview.baseHash
    }
    this.status("tool")
    this.h.emit({ type: "tool-status", id, status: "running" })
    // guardias: aprobada, justo antes de correr (p. ej. sin respaldo no se escribe); su tiempo no cuenta en durationMs
    for (const g of this.guards) {
      const v = g.beforeRun ? await g.beforeRun(gc) : undefined
      if (v?.kind === "abort") {
        finish(false, v.output)
        return
      }
    }
    timing.started()
    const r = await this.h.tools.run(c.name, args, this.toolCtx(), {
      ...runOptionsFor(d),
      ...(expectedHash !== undefined ? { expectedHash } : {}),
    })
    // guardias: corrió, bien o mal (cada guardia decide con `out.ok`); su texto se agrega al resultado
    let output = r.output
    for (const g of this.guards) {
      const extra = g.afterRun ? await g.afterRun(gc, r) : undefined
      if (extra) output += "\n\n" + extra
    }
    finish(r.ok, output, { display: r.display })
  }
}
