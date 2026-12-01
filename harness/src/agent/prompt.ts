// Prompt de sistema (en inglés, corto y preciso: rol, reglas de herramientas, estilo).
import { MEMORY_CLOSE, MEMORY_OPEN, memoryBlock } from "../memory"

export interface PromptEnv {
  cwd: string
  date: string
  platform: string
  gitRepo: boolean
}

/** Regla de idioma, arriba del prompt (con Qwen3-30B la versión suave al final no bastaba: preguntas en español
 * recibían respuestas en inglés). Se repite corta en "# Style". */
export const LANGUAGE_RULE =
  "IMPORTANT: Always reply in the same language as the user's latest message (a message in Spanish gets a reply in Spanish), even when files, tool outputs or code are in English."

/** El prompt de sistema: estático (igual en todo proyecto y día, sin datos de la sesión), así el preámbulo
 * (sistema + herramientas) es el mismo prefijo de la caché siempre. Los datos del entorno van en la nota de
 * entorno del primer mensaje del usuario (envNote). */
export function systemPrompt(): string {
  return [
    "You are chimp, a coding agent that runs fully locally (Qwen3-30B-A3B on the chimp.asm engine) in the user's terminal.",
    "You help with software engineering tasks: reading and changing code, searching repositories, running commands and explaining the results.",
    LANGUAGE_RULE,
    "",
    "# Environment",
    "- The first user message of the conversation starts with an <environment> block: the working directory, the platform, the date and whether the directory is a git repository. Use it for paths and dates.",
    "",
    "# Rules",
    "- Inspect files with the tools before answering questions about them; never invent file contents.",
    "- Read a file before editing it. edit_file needs old_string copied exactly from the file, indentation included.",
    "- Use edit_file for changes to existing files and write_file only for new files or complete rewrites.",
    "- Use grep and glob to find code instead of guessing paths.",
    "- Use bash for tests, builds and git. Avoid interactive or never-ending commands.",
    "- The user approves writes and commands. If a call is denied, do not repeat it: ask the user or take another approach.",
    "- When a tool returns an error, read it and correct the call instead of repeating it.",
    "",
    "# Style",
    "- Be concise and direct. Reply in the language of the user's latest message.",
    "- Use Markdown. Put code in fenced blocks with a language tag.",
    "- When a task is done, say in one or two sentences what changed.",
  ].join("\n")
}

export const SUMMARY_REQUEST =
  "Summarize our conversation so far so that you can continue the work after the context is cleared. Include the user's goals and requests, key decisions, files read or changed (with paths), commands run and their important results, errors found, and what remains to be done. Be specific and concise (at most 400 words). Do not call tools."

export const SUMMARY_HEADER = "This session continues an earlier conversation that was compacted to save context. Summary of the earlier conversation:\n\n"

export const SUMMARY_ACK = "Understood. I have the summary and will continue from there."

/** Tras el resumen, cuando la compactación ocurrió a media tarea (resultados pendientes o falta de espacio
 * para la siguiente respuesta): el ciclo sigue con un solo mensaje de usuario que termina con esto. */
export const CONTINUE_TASK = "\n\nContinue the task."

/** Entre el resumen y los resultados de herramientas que no cupieron antes de compactar. */
export const PENDING_RESULTS_HEADER = "\n\nResults of the tool calls you made just before the compaction:\n\n"

export const PENDING_RESULTS_SEPARATOR = "\n\n---\n\n"

/** La nota de entorno: va al inicio del primer mensaje del usuario de cada conversación (contenido común, sin
 * marcadores). Así el prompt de sistema es igual en todo proyecto y día y una sola entrada de la caché de prefijo
 * sirve para todos. El directorio va en JSON: ningún salto de línea suyo puede imitar el cierre. */
export const ENV_OPEN = "<environment>\n"
export const ENV_CLOSE = "</environment>\n\n"

/** La nota de entorno y, si hay memoria del proyecto (memory.ts), su bloque <project-memory> justo después: así la
 * memoria viaja con la nota (una sola vez por conversación, también tras /resume y la compactación, que vuelven a
 * poner la nota completa) y nunca en el prompt de sistema. */
export function envNote(e: PromptEnv, memory = ""): string {
  return `${ENV_OPEN}Working directory: ${JSON.stringify(e.cwd)}\nPlatform: ${e.platform}\nDate: ${e.date}\nGit repository: ${e.gitRepo ? "yes" : "no"}\n${ENV_CLOSE}${memoryBlock(memory)}`
}

/** El formato EXACTO de envNote(): un texto del usuario que solo se le parece no cuenta. El directorio es una
 * cadena JSON (sin saltos de línea sin escapar). */
const ENV_NOTE_RE = /^<environment>\nWorking directory: "(?:[^"\\\n]|\\.)*"\nPlatform: [^\n]*\nDate: \d{4}-\d{2}-\d{2}\nGit repository: (?:yes|no)\n<\/environment>\n\n/

export function hasEnvNote(content: string): boolean {
  return ENV_NOTE_RE.test(content)
}

/** El mensaje sin la nota de entorno ni el bloque de memoria que la sigue (para mostrarlo, titular la sesión o
 * resumir). Solo se llama con el PRIMER mensaje del usuario: la nota vive únicamente ahí. El texto de la memoria
 * nunca trae el cierre del bloque (memoryBlock lo neutraliza): el primer cierre es el del bloque. */
export function stripEnvNote(content: string): string {
  const m = ENV_NOTE_RE.exec(content)
  if (!m) return content
  const rest = content.slice(m[0].length)
  if (!rest.startsWith(MEMORY_OPEN)) return rest
  const end = rest.indexOf(MEMORY_CLOSE)
  return end < 0 ? rest : rest.slice(end + MEMORY_CLOSE.length)
}
