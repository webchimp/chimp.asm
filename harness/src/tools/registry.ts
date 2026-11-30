import type { ToolSpec } from "../agent/template"
import { bash } from "./bash"
import { editFile, glob, listDir, readFile, writeFile } from "./fs"
import { grep } from "./grep"
import { ToolError, type Args, type Tool, type ToolContext, type ToolOutput } from "./types"
import { truncateMiddle, validateArgs } from "./util"

export const ALL_TOOLS: Tool[] = [readFile, writeFile, editFile, listDir, glob, grep, bash]

export class ToolRegistry {
  private byName = new Map<string, Tool>()
  constructor(tools: Tool[] = ALL_TOOLS) {
    for (const t of tools) this.byName.set(t.spec.name, t)
  }
  get(name: string): Tool | undefined {
    return this.byName.get(name)
  }
  specs(): ToolSpec[] {
    return [...this.byName.values()].map((t) => t.spec)
  }
  /** Ejecuta con validación; cualquier error se vuelve una salida con ok=false para el modelo. */
  async run(name: string, args: Args, ctx: ToolContext): Promise<ToolOutput> {
    const t = this.byName.get(name)
    if (!t) return { ok: false, output: `Error: unknown tool "${name}". Available: ${[...this.byName.keys()].join(", ")}` }
    try {
      validateArgs(t.spec, args)
      const r = await t.run(args, ctx)
      return { ...r, output: truncateMiddle(r.output, ctx.maxOutputChars) }
    } catch (e) {
      const msg = e instanceof ToolError ? e.message : `${(e as Error).name}: ${(e as Error).message}`
      return { ok: false, output: `Error: ${msg}` }
    }
  }
}
