// PostToolUse y Stop en el ciclo (spec SP5 §11.1): corren en orden, después de que la herramienta terminó bien y antes de
// que su resultado vaya al modelo. Un hook que falla nunca deshace la herramienta: el modelo ve el error y decide.
// El guardián va al final de la lista (después del modo plan, de los archivos sensibles y de los respaldos): una llamada
// negada nunca llega a afterRun, así que un hook no puede deshacer una negación. Lo que un hook le dice al modelo es texto
// NO confiable: va etiquetado ("[hook <nombre>]") y con tope (runner.ts). Esc mata el hook que corre (su grupo de
// procesos) y los que faltan de esa llamada ya no se lanzan.
import type { AgentEvent } from "../agent/events"
import type { GuardCall, ToolGuard } from "../core/tool-runner"
import type { ToolOutput } from "../tools/types"
import { relative } from "node:path"
import { hookInput, toolInput } from "./format"
import { hookEnv, matches, runHook, type HookResult, type HookSpec } from "./runner"

export interface HooksGuardOptions {
  /** Los hooks vigentes (los del usuario y los de fuentes confiadas); se lee en cada llamada. */
  hooks: () => HookSpec[]
  /** La raíz del proyecto (cwd de los hooks, CHIMP_PROJECT_DIR y la base de `paths`). */
  project: string
  /** La carpeta de trabajo (las rutas de las herramientas son relativas a ella). */
  cwd: string
  sessionId: () => string
  emit: (e: AgentEvent) => void
  /** Lo que el hook le dice al usuario (systemMessage, un fallo, un tope de tiempo). */
  notice: (t: string, level: "info" | "warn") => void
  /** Se aborta con Esc (cambia en cada operación del agente). */
  signal: () => AbortSignal
  /** config.providers: sus `keyEnv` tampoco llegan al entorno de los hooks (hookEnv ya deja solo las básicas). */
  providers?: Record<string, { keyEnv?: string }>
}

export class HooksGuard implements ToolGuard {
  readonly name = "hooks"
  constructor(private o: HooksGuardOptions) {}

  private env(file?: string): Record<string, string> {
    return hookEnv({ project: this.o.project, ...(file ? { file } : {}), ...(this.o.providers ? { providers: this.o.providers } : {}) })
  }

  private tell(r: HookResult): void {
    if (r.toUser) this.o.notice(r.toUser, r.ok ? "info" : "warn")
  }

  async afterRun(c: GuardCall, out: ToolOutput): Promise<string | void> {
    if (!out.ok) return
    const list = this.o.hooks().filter((x) => (x.event ?? "PostToolUse") === "PostToolUse")
    if (list.length === 0) return
    let abs: string[] = []
    try {
      abs = c.tool.paths(c.args, this.o.cwd)
    } catch {
      // sin rutas: los hooks con `paths` no casan
    }
    const rel = abs.map((p) => relative(this.o.project, p))
    const texts: string[] = []
    for (const h of list) {
      if (!matches(h, c.name, rel)) continue
      // Esc: el hook que corría ya se mató; los que faltan no se lanzan (ni avisan)
      if (this.o.signal().aborted) break
      this.o.emit({ type: "hook-start", toolId: c.id, name: h.name })
      const r = await runHook(
        h,
        hookInput({ sessionId: this.o.sessionId(), cwd: this.o.cwd, event: "PostToolUse", tool: { name: c.name, args: toolInput(c.name, c.args, this.o.cwd), ok: true, output: out.output } }),
        { cwd: this.o.project, env: this.env(abs[0]), signal: this.o.signal() },
      )
      // lo que vio el modelo de este hook (también un bloqueo sin additionalContext) va plegado en la tarjeta
      const text = r.toModel ?? (r.block ? `[hook ${h.name}]\n${r.block}` : undefined)
      this.o.emit({ type: "hook-end", toolId: c.id, name: h.name, ok: r.ok, ms: r.ms, ...(text ? { text } : {}) })
      this.tell(r)
      if (text) texts.push(text)
    }
    return texts.length ? texts.join("\n\n") : undefined
  }

  /**
   * Los hooks Stop, tras una respuesta sin llamadas. `stopActive`: el turno ya siguió una vez por un Stop (Claude Code
   * manda `stop_hook_active: true` para que el hook no lo pida otra vez). Devuelve el primer bloqueo con motivo (y el
   * nombre del hook); con Esc no se lanza ninguno más.
   */
  async runStop(stopActive: boolean): Promise<{ block?: string; name?: string }> {
    for (const h of this.o.hooks().filter((x) => x.event === "Stop")) {
      if (this.o.signal().aborted) return {}
      const r = await runHook(h, hookInput({ sessionId: this.o.sessionId(), cwd: this.o.cwd, event: "Stop", stopActive }), {
        cwd: this.o.project,
        env: this.env(),
        signal: this.o.signal(),
      })
      this.tell(r)
      if (r.block) return { block: r.block, name: h.name }
    }
    return {}
  }
}
