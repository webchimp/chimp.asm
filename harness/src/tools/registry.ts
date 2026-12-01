import type { ToolSpec } from "../agent/template"
import { bash } from "./bash"
import { editFile, glob, listDir, readFile, writeFile } from "./fs"
import { grep } from "./grep"
import { ToolError, type Args, type RunOptions, type Tool, type ToolContext, type ToolOutput } from "./types"
import { truncateMiddle, validateArgs } from "./util"

export const ALL_TOOLS: Tool[] = [readFile, writeFile, editFile, listDir, glob, grep, bash]

export class ToolRegistry {
  private byName = new Map<string, Tool>()
  private variant: "full" | "short"
  constructor(tools: Tool[] = ALL_TOOLS, o: { variant?: "full" | "short" } = {}) {
    for (const t of tools) this.byName.set(t.spec.name, t)
    this.variant = o.variant ?? "full"
  }
  get(name: string): Tool | undefined {
    return this.byName.get(name)
  }
  /** Las definiciones en la variante del registro (o la pedida): la corta cambia descripciones, nunca nombres ni tipos. */
  specs(variant: "full" | "short" = this.variant): ToolSpec[] {
    return [...this.byName.values()].map((t) => (variant === "short" && t.short ? shortSpec(t) : t.spec))
  }
  /** Ejecuta con validación; cualquier error se vuelve una salida con ok=false para el modelo. */
  async run(name: string, args: Args, ctx: ToolContext, opts?: RunOptions): Promise<ToolOutput> {
    const t = this.byName.get(name)
    if (!t) return { ok: false, output: `Error: unknown tool "${name}". Available: ${[...this.byName.keys()].join(", ")}` }
    try {
      if (typeof args !== "object" || args === null || Array.isArray(args)) throw new ToolError("arguments must be a JSON object")
      validateArgs(t.spec, args)
      const r = await t.run(args, ctx, opts)
      return { ...r, output: truncateMiddle(r.output, ctx.maxOutputChars) }
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      return { ok: false, output: `Error: ${msg}` }
    }
  }
}

function shortSpec(t: Tool): ToolSpec {
  const props: ToolSpec["parameters"]["properties"] = {}
  for (const [k, v] of Object.entries(t.spec.parameters.properties)) {
    const d = t.short!.params?.[k]
    props[k] = d === undefined ? v : { ...v, description: d }
  }
  return { ...t.spec, description: t.short!.description, parameters: { ...t.spec.parameters, properties: props } }
}
