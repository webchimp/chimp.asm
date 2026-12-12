import type { ToolSpec } from "../agent/template"
import type { ContentPart } from "../core/conversation"
import type { SandboxSettings } from "../sandbox/bwrap"
import type { SessionView } from "../term/sessions"
import type { JobManager } from "./jobs"

export interface ToolContext {
  cwd: string
  signal: AbortSignal
  maxOutputChars: number
  bashTimeoutMs: number
  /** Variables que la herramienta bash nunca pasa al comando (las de llaves de config.providers, con sus keyEnv). */
  childEnvDeny?: string[]
  /** grep sobre una carpeta salta los archivos de nombre sensible (control/sensitive.ts): la sesión activa es la nube. */
  skipSensitive?: boolean
  /** La sesión activa es la nube: los argumentos se validan contra la definición completa (con `cloudParams`); sin él,
   * contra la que ve el motor local (tarea B3). */
  cloud?: boolean
  /** Corre un comando por el flujo de permisos de bash (para los `!` de skills y comandos). */
  exec?: (command: string) => Promise<{ kind: "ok" | "error"; output: string } | { kind: "denied"; reason: string }>
  /** Una skill pesada con el motor local: cargarla, pasar la tarea a la nube o cancelar (spec §10.7). */
  confirmHeavy?: (skill: string, tokens: number) => Promise<"load" | "cloud" | "cancel">
  /** Los trabajos en segundo plano de esta corrida (bash con run_in_background, job_output, job_kill). Sin él, no hay. */
  jobs?: JobManager
  /** El id de la tarjeta de esta llamada (tool-start): el subagente de la herramienta task lo usa para sus eventos. */
  toolId?: string
  /** El id de la llamada del proveedor (la nube): la transcripción del subagente se guarda con él (spec SP6 §4.5). */
  callId?: string
  /** Lanza un subagente (spec SP6 §4); sin ella, la herramienta task no corre. */
  subagent?: SubagentRun
  /** subagents.resultMaxChars de la configuración (subagents.maxParallel lo lee el ToolRunner). */
  subagentLimits?: { resultMaxChars: number }
  /** La jaula de bash de esta corrida (sandbox/runtime.ts, la arma el controlador). Sin ella, bash corre sin jaula. */
  sandbox?: BashSandbox
}

/** El estado de la jaula: "jailed" (bash corre en ella), "off" (sin jaula: `sandbox.mode` off, o auto sin bwrap: `why`)
 * o "broken" (`mode` on y la jaula no sirve: cada comando de bash falla con `why`). */
export type SandboxStatus = { kind: "jailed"; version: string | null } | { kind: "off"; why: string | null } | { kind: "broken"; why: string }

/** Lo que launch() (tools/bash.ts) necesita para armar el plan de un comando en la jaula (ver SandboxPlan). */
export interface JailInfo {
  /** bwrap (ruta absoluta, fuera del proyecto). */
  bin: string
  project: string
  home: string
  settings: SandboxSettings
  tmpDir: string
  configDir: string
  runtimeDir: string
  cacheHome: string
  uid: number
  readonly: string[]
  /** Más rutas absolutas que se tapan siempre (la carpeta de estado de chimp, con los sockets de tmux, si
   * XDG_STATE_HOME la mueve fuera de ~/.local/state). */
  hidden?: string[]
}

/** La jaula de bash de una corrida, vista desde las herramientas (sandbox/runtime.ts BashJail). */
export interface BashSandbox {
  status(): SandboxStatus
  /** Solo con status "jailed". */
  jail(): JailInfo
  /** Espera la siembra del registro de git (el primer comando en la jaula la espera). Nunca falla. */
  ready(): Promise<void>
  /** Terminó un comando en la jaula (también un trabajo en segundo plano): la red de seguridad de git, en segundo plano y
   * con presupuesto. `since`: Date.now() cuando empezó. Nunca lanza. */
  afterCommand(since: number): void
  /** Corrió un comando FUERA de la jaula (sandbox: false) con la jaula configurada, activa o rota (el aviso de bypass). */
  ranOutside(command: string): void
}

/** Lo que pide la herramienta task (spec SP6 §4.1; `opencode`: el trabajador opencode, SP9 A2). */
export interface SubagentRequest {
  description: string
  prompt: string
  type: "explore" | "general" | "opencode"
}

/** Cómo terminó un subagente: su último texto, sus llamadas a herramientas, el modelo y el tiempo. */
export interface SubagentResult {
  text: string
  toolUses: number
  model: string
  ms: number
  reason: "done" | "limit" | "interrupted" | "error"
}

/** La capacidad de lanzar un subagente (la arma el controlador; `tools/` nunca importa `core/loop`). */
export type SubagentRun = (req: SubagentRequest, o: { toolId: string; callId?: string; signal: AbortSignal }) => Promise<SubagentResult>

/** session_send: lo que se escribe, en campos aparte (el texto del modelo nunca comparte cadena con las marcas del diálogo:
 * "then Enter"/"without Enter" y las teclas las dibuja el diálogo fuera del texto, que es `command`). */
export interface SendPreview {
  /** Se pulsa Enter al final (con texto o sin él). */
  enter: boolean
  keys: string[]
}

/** Lo que se muestra en el diálogo de permisos y en la tarjeta de la herramienta. `screen` (session_send): las últimas
 * líneas reales del panel, sin llaves, para ver dónde cae lo que se va a escribir. */
export type Preview =
  | { kind: "diff"; path: string; diff: string; filetype?: string; note?: string; baseHash?: string }
  | { kind: "command"; command: string; cwd: string; screen?: string; send?: SendPreview }
  | { kind: "path"; path: string }
  | { kind: "error"; message: string }

export interface ToolOutput {
  ok: boolean
  /** Texto que recibe el modelo dentro de <tool_response>. */
  output: string
  display?: Preview
  /** Imágenes del resultado (screenshot, view_image; images.ts): van por referencia, nunca en base64. La herramienta escribe
   * además su marcador (imageMarker) en `output`, que es lo que lee un modelo que no ve. */
  parts?: ContentPart[]
  /** bash: corrió en la jaula ("jailed") o fuera de ella estando activa ("outside", con sandbox: false). La tarjeta lo
   * marca; sin jaula activa no viene. */
  sandbox?: "jailed" | "outside"
}

export type Args = Record<string, unknown>

export interface Tool {
  spec: ToolSpec
  /** Versión corta para el motor local y la clase fast (spec SP5 §15.1): descripción y una línea por parámetro. */
  short?: { description: string; params?: Record<string, string> }
  /** Parámetros opcionales que solo ven las sesiones de la nube (fuera del preámbulo local; web_search: source y lang). */
  cloudParams?: string[]
  kind: "read" | "write" | "exec"
  /** Un carácter de ancho 1 para la tarjeta. */
  icon: string
  /** Resumen de una línea de los argumentos (ruta, patrón o comando). */
  summary(args: Args): string
  /** Rutas absolutas que la herramienta va a tocar (para los permisos; usar isInside para saber si salen del cwd). */
  paths(args: Args, cwd: string): string[]
  preview?(args: Args, ctx: ToolContext): Promise<Preview>
  run(args: Args, ctx: ToolContext, opts?: RunOptions): Promise<ToolOutput>
}

export class ToolError extends Error {}

/**
 * Opciones de ejecución. `expectedHash`: el `baseHash` de la vista previa aprobada; write_file y edit_file
 * fallan si el archivo ya no tiene ese contenido (ver contentHash en util.ts).
 * `env`: variables extra para bash (las que valen `undefined` se quitan del entorno). La política de
 * permisos la manda en sus decisiones "allow" (p. ej. el endurecimiento de git); el agente la pasa tal cual.
 * `timeoutMs`: tope de tiempo de bash que el modelo no puede subir (se usa min(timeout_ms, timeoutMs)); la
 * política lo manda para los comandos auto-permitidos.
 * `session`: session_send y session_stop, lo que la política supo de la ventana al decidir (también en una pregunta
 * aprobada); la herramienta no hace nada si la ventana cambió desde entonces (term/sessions.ts, staleView).
 */
export interface RunOptions {
  expectedHash?: string
  env?: Record<string, string | undefined>
  timeoutMs?: number
  session?: SessionView
}
