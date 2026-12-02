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
  /** Herramientas que solo ven las sesiones de la nube (web_fetch sin web.inLocal): fuera del preámbulo local. */
  private cloudOnly: Set<string>
  constructor(tools: Tool[] = ALL_TOOLS, o: { variant?: "full" | "short"; cloudOnly?: string[] } = {}) {
    for (const t of tools) this.byName.set(t.spec.name, t)
    this.variant = o.variant ?? "full"
    this.cloudOnly = new Set(o.cloudOnly ?? [])
  }
  get(name: string): Tool | undefined {
    return this.byName.get(name)
  }
  /**
   * Las definiciones en la variante del registro (o la pedida): la corta cambia descripciones, nunca nombres ni tipos.
   * Sin `cloud` (la sesión local y su prompt) no van las de `cloudOnly` ni los parámetros `cloudParams` (tarea B3).
   */
  specs(variant: "full" | "short" = this.variant, o: { cloud?: boolean } = {}): ToolSpec[] {
    return [...this.byName.values()]
      .filter((t) => o.cloud === true || !this.cloudOnly.has(t.spec.name))
      .map((t) => {
        const s = variant === "short" && t.short ? shortSpec(t) : t.spec
        return o.cloud === true || !t.cloudParams?.length ? s : withoutParams(s, t.cloudParams)
      })
  }
  /** Ejecuta con validación; cualquier error se vuelve una salida con ok=false para el modelo. */
  async run(name: string, args: Args, ctx: ToolContext, opts?: RunOptions): Promise<ToolOutput> {
    const t = this.byName.get(name)
    if (!t) return { ok: false, output: `Error: unknown tool "${name}". Available: ${[...this.byName.keys()].join(", ")}` }
    try {
      if (typeof args !== "object" || args === null || Array.isArray(args)) throw new ToolError("arguments must be a JSON object")
      validateArgs(sessionSpec(t, ctx.cloud === true), args)
      const r = await t.run(args, ctx, opts)
      return { ...r, output: truncateMiddle(r.output, ctx.maxOutputChars) }
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      return { ok: false, output: `Error: ${msg}` }
    }
  }
}

/**
 * La definición contra la que se validan los argumentos (tarea B3): la completa en la nube; con el motor local, la que
 * vio (sin `cloudParams`). Un `source` o `lang` de un modelo local es entonces un argumento desconocido, el mismo error
 * claro que cualquier argumento fuera de su definición, y la llamada no corre. (Una herramienta cloudOnly entera no se
 * filtra aquí: si el local la nombra, corre con sus propios límites, p. ej. egress niega la web en el nivel local.)
 */
export function sessionSpec(t: Tool, cloud: boolean): ToolSpec {
  return cloud || !t.cloudParams?.length ? t.spec : withoutParams(t.spec, t.cloudParams)
}

/** La definición sin esos parámetros (opcionales: si alguno fuera obligatorio, también sale de required). */
function withoutParams(s: ToolSpec, drop: string[]): ToolSpec {
  const props = Object.fromEntries(Object.entries(s.parameters.properties).filter(([k]) => !drop.includes(k)))
  const required = s.parameters.required?.filter((k) => !drop.includes(k))
  return { ...s, parameters: { ...s.parameters, properties: props, ...(required ? { required } : {}) } }
}

function shortSpec(t: Tool): ToolSpec {
  const props: ToolSpec["parameters"]["properties"] = {}
  for (const [k, v] of Object.entries(t.spec.parameters.properties)) {
    const d = t.short!.params?.[k]
    // "" = sin descripción (el nombre basta; ahorra lugar en el preámbulo local)
    if (d === "") {
      const { description: _drop, ...rest } = v
      props[k] = rest
    } else props[k] = d === undefined ? v : { ...v, description: d }
  }
  return { ...t.spec, description: t.short!.description, parameters: { ...t.spec.parameters, properties: props } }
}
