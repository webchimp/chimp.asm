// Comandos "/" (spec §4.2).

export interface CommandDef {
  name: string
  args?: string
  help: string
}

export const COMMANDS: CommandDef[] = [
  { name: "help", help: "Show the commands and keys" },
  { name: "clear", help: "Start a new conversation (empties the context)" },
  { name: "compact", help: "Summarize the conversation to free context" },
  { name: "think", help: "Thinking on (temp 0.6, top-p 0.95)" },
  { name: "no_think", help: "Thinking off (temp 0.7, top-p 0.8)" },
  { name: "theme", args: "[name]", help: "Switch theme (tokyo-night, dracula, catppuccin-mocha, gruvbox-dark)" },
  { name: "permissions", help: "Show the permission rules" },
  { name: "sessions", help: "List saved sessions" },
  { name: "resume", args: "[id]", help: "Resume a session (the latest one of this folder by default)" },
  { name: "undo", args: "[list]", help: "Undo the file changes of the last turn and remove it from the conversation (list: show the checkpoints)" },
  { name: "redo", help: "Redo what /undo undid" },
  { name: "memory", help: "Show the project memory files (AGENTS.md / CLAUDE.md) and who receives them" },
  { name: "init", help: "Ask the model to write an AGENTS.md for this repository" },
  { name: "model", args: "[provider:model | local]", help: "Show or pin the model (local engine or a cloud provider)" },
  { name: "exit", help: "Quit chimp" },
]

export const KEYS: [string, string][] = [
  ["Enter", "send"],
  ["Shift+Enter / Ctrl+J", "new line"],
  ["Esc", "interrupt the model or a command"],
  ["Ctrl+C twice", "quit"],
  ["PgUp / PgDn", "scroll the conversation"],
  ["Ctrl+O", "expand thinking and tool output"],
  ["↑ / ↓", "input history"],
  ["/", "commands"],
  ["@", "attach a file"],
]

/** Comandos cuyo nombre empieza con el prefijo (sin la "/"). */
export function matchCommands(prefix: string): CommandDef[] {
  const p = prefix.toLowerCase()
  return COMMANDS.filter((c) => c.name.startsWith(p))
}

/**
 * Interpreta una línea que empieza con "/". Devuelve null si no empieza con "/" (es un mensaje normal).
 * CONTRATO (Task 10): el llamador ejecuta el comando SOLO si `known` es true. Si `known` es false (nombre que no está
 * en COMMANDS: "/foo", o una ruta como "/etc/passwd explícame") NO debe enviarse al modelo ni ejecutarse: se muestra
 * un aviso "unknown command" (con matchCommands(name) como sugerencia). Para mandar un texto que empieza con "/" al
 * modelo, el usuario lo escribe con un espacio o un carácter antes.
 */
export function parseCommand(text: string): { name: string; arg: string; known: boolean } | null {
  const m = /^\/(\S+)(?:\s+([\s\S]*))?$/.exec(text.trim())
  if (!m) return null
  const name = m[1]!.toLowerCase()
  return { name, arg: (m[2] ?? "").trim(), known: COMMANDS.some((c) => c.name === name) }
}

export function helpText(): string {
  const w = Math.max(...COMMANDS.map((c) => c.name.length + (c.args ? c.args.length + 1 : 0)))
  const cmds = COMMANDS.map((c) => `  /${(c.name + (c.args ? " " + c.args : "")).padEnd(w)}  ${c.help}`)
  const kw = Math.max(...KEYS.map(([k]) => k.length))
  const keys = KEYS.map(([k, v]) => `  ${k.padEnd(kw)}  ${v}`)
  return ["Commands", ...cmds, "", "Keys", ...keys].join("\n")
}
