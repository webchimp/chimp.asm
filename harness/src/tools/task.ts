// La herramienta task (spec SP6 §4.1): pasa una tarea completa a un subagente y devuelve su respuesta final. Solo valida
// y delega en la capacidad inyectada `ctx.subagent` (la arma el controlador con el Agent hijo: `tools/` nunca importa
// `core/loop`); solo desde un turno en la nube (`ctx.cloud`). Es de lectura: lo que haga el hijo pasa por sus propios
// permisos. Las llamadas `explore` consecutivas de una respuesta corren a la vez en el ToolRunner; una `general` (o una
// `opencode`) corre sola.
//
// `type: "opencode"` (SP9 A2): el trabajador opencode con un modelo gratis de OpenCode Zen (taskTool({ opencode: true });
// el controlador solo lo ofrece si opencode está disponible). Sin él, el tipo no existe para el modelo.
import { ToolError, type SubagentRequest, type Tool } from "./types"
import { str } from "./util"

/** Tope de la descripción (la tarjeta la muestra en una línea). */
const DESCRIPTION_MAX = 80
/** Tope del resultado sin `ctx.subagentLimits` (el de subagents.resultMaxChars por omisión). */
const RESULT_MAX_CHARS = 12000
const BASE_TYPES = ["explore", "general"] as const
/** Líneas del prompt que muestra el diálogo de permiso de una llamada task. */
const PREVIEW_LINES = 6

/** La primera línea del resultado cuando el subagente no terminó normalmente. */
const HEADS: Record<"limit" | "interrupted", string> = {
  limit: "The subagent stopped at its step limit; its last answer:",
  interrupted: "The subagent was interrupted; its last answer:",
}

/** La línea de la descripción del tipo opencode. */
const OPENCODE_LINE =
  "type opencode: hand the task to an opencode worker (a free OpenCode Zen model with its own tools, in the same sandbox as bash): it edits files and runs commands in the project, and each edit or command asks the user. Use it for self-contained coding work when the user asks for opencode or a free worker."

/** La herramienta task; con `opencode`, también el tipo opencode. */
export function taskTool(o: { opencode?: boolean } = {}): Tool {
  const types: readonly string[] = o.opencode ? [...BASE_TYPES, "opencode"] : BASE_TYPES
  return {
    spec: {
      name: "task",
      description: [
        "Hand a self-contained task to a subagent that works on its own and returns a final report.",
        "Use it to research or search in parallel, for long self-contained work, and to keep your own context small.",
        "The subagent does not see this conversation: write a complete prompt with every detail it needs (goal, files, what to report back).",
        "The subagent cannot see images from this conversation (pasted [Image #n] or screenshots): describe what matters in the prompt, or give it a file path for view_image.",
        "type explore: read-only (read, list, glob, grep, web); it never writes or runs commands. type general: the usual tools (it can edit files and run commands).",
        ...(o.opencode ? [OPENCODE_LINE] : []),
        "The user does not see the subagent's result: tell them what matters from it.",
        `Several task calls in one reply run in parallel (explore ones at once; a general${o.opencode ? " or opencode" : ""} one runs alone).`,
      ].join("\n"),
      parameters: {
        type: "object",
        properties: {
          description: { type: "string", description: "A short label for the task (3-6 words)." },
          prompt: { type: "string", description: "The complete task for the subagent, with all the context it needs." },
          type: { type: "string", enum: [...types], description: o.opencode ? "explore (read-only), general (can write and run commands) or opencode (an opencode worker)." : "explore (read-only) or general (can write and run commands)." },
        },
        required: ["description", "prompt", "type"],
      },
    },
    kind: "read",
    icon: "⑂",
    summary: (a) => `${str(a, "type")} · ${str(a, "description")}`,
    paths: () => [],
    // si una regla hace preguntar por task, el diálogo muestra la tarea (no la carpeta de trabajo)
    async preview(a, ctx) {
      const lines = str(a, "prompt").trim().split("\n")
      const head = lines.slice(0, PREVIEW_LINES).join("\n") + (lines.length > PREVIEW_LINES ? "\n…" : "")
      return { kind: "command", command: `⑂ ${str(a, "type")} · ${str(a, "description")}\n${head}`, cwd: ctx.cwd }
    },
    async run(a, ctx) {
      const description = str(a, "description").trim()
      const prompt = str(a, "prompt").trim()
      const type = str(a, "type")
      if (!description) throw new ToolError("description must be a short non-empty text")
      if (description.length > DESCRIPTION_MAX) throw new ToolError(`description must be at most ${DESCRIPTION_MAX} characters`)
      if (!prompt) throw new ToolError("prompt must not be empty: write the complete task for the subagent")
      if (!types.includes(type)) throw new ToolError(`type must be one of: ${types.join(", ")}`)
      if (!ctx.subagent) throw new ToolError("subagents are not available here (they need a cloud model)")
      // privacidad: un turno que corre en el motor local (un comando con model: local, el respaldo del ruteo) nunca manda
      // una tarea a la nube por medio de un hijo
      if (ctx.cloud !== true) throw new ToolError("subagents need a cloud model; this turn runs on the local engine")
      const req: SubagentRequest = { description, prompt, type: type as SubagentRequest["type"] }
      const r = await ctx.subagent(req, { toolId: ctx.toolId ?? "", ...(ctx.callId ? { callId: ctx.callId } : {}), signal: ctx.signal })
      const max = ctx.subagentLimits?.resultMaxChars ?? RESULT_MAX_CHARS
      const raw = r.text.length > max ? `${r.text.slice(0, max)}\n[cut at ${max} chars]` : r.text
      const text = raw.trim() === "" ? "(no answer)" : raw
      const body = r.reason === "error" ? `The subagent failed: ${text}` : r.reason === "done" ? text : `${HEADS[r.reason]}\n${text}`
      const line = `(subagent: ${r.toolUses} ${r.toolUses === 1 ? "tool use" : "tool uses"}, ${r.model}, ${(r.ms / 1000).toFixed(1)} s)`
      return { ok: r.reason !== "error", output: `${body}\n\n${line}` }
    },
  }
}

/** La herramienta task sin el tipo opencode. */
export const task: Tool = taskTool()
