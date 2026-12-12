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
  { name: "permissions", args: "[ask|edits|auto]", help: "Show the permission mode and rules, or set the mode (Shift+Tab cycles)" },
  {
    name: "sessions",
    args: "[new <name> <command> | kill <name>|all]",
    help: "List the terminal sessions of this project (tmux; without tmux, the saved conversations); new starts one, kill stops one or all",
  },
  { name: "resume", args: "[id]", help: "Resume a session (the latest one of this folder by default); /resume list shows the saved ones" },
  { name: "undo", args: "[list]", help: "Undo the file changes of the last turn and remove it from the conversation (list: show the checkpoints)" },
  { name: "redo", help: "Redo what /undo undid" },
  { name: "memory", help: "Show the project memory files (AGENTS.md / CLAUDE.md) and who receives them" },
  { name: "init", help: "Ask the model to write an AGENTS.md for this repository" },
  { name: "model", args: "[provider:model | local | auto]", help: "Choose the model (no argument: the picker with each model's state)" },
  { name: "usage", help: "Requests and tokens per provider (session and today) and the quota left" },
  { name: "privacy", args: "[local|no-train|any | consent <provider|all> [on|off]]", help: "Show or change who can see this project's data; give provider consent once for all projects" },
  { name: "plan", help: "Plan mode: read and investigate; only plans in .chimp/plans/ are written (Tab switches)" },
  { name: "build", help: "Build mode: change files and run commands (the default)" },
  { name: "skills", args: "[reload]", help: "List the skills (scope, license, warnings, name collisions); reload looks for new ones" },
  { name: "jobs", args: "[kill <id>]", help: "List the background jobs (id, status, uptime, ports, command); kill stops one" },
  { name: "split", help: "Open the terminal sessions in a pane on the right (Windows Terminal); closing the pane only detaches" },
  { name: "attach", args: "[name]", help: "Show the terminal sessions in this terminal (tmux attach; C-b d comes back to chimp)" },
  { name: "hooks", args: "[trust | impeccable on|off]", help: "List the hooks (source, state, built-ins); trust runs the project and Claude Code ones after review; impeccable turns its detector on or off" },
  { name: "exit", help: "Quit chimp" },
]

export const KEYS: [string, string][] = [
  ["Enter", "send"],
  ["Shift+Enter / Ctrl+J", "new line"],
  ["Esc", "interrupt the model or a command"],
  ["Tab", "switch build / plan (when no list is open)"],
  ["Shift+Tab", "permissions: ask → edits → auto (when no list is open)"],
  ["Ctrl+C twice", "quit (with a selection, Ctrl+C copies it)"],
  ["Mouse", "select with the mouse to copy · Shift+drag uses the terminal's own selection"],
  ["Right-click", "copy the selection, or paste (an image or text) when nothing is selected"],
  ["Alt+V", "attach the image in the clipboard"],
  ["Drag a file", "drop an image (or paste its path) to attach it"],
  ["PgUp / PgDn", "scroll the conversation"],
  ["Ctrl+O", "expand thinking, tool output and subagent transcripts"],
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
 * Con `registry` (Task 38: los de chimp, las skills y los comandos propios), `known` es lo que el registro resuelve.
 */
export function parseCommand(text: string, registry?: { resolve(name: string): unknown }): { name: string; arg: string; known: boolean } | null {
  const m = /^\/(\S+)(?:\s+([\s\S]*))?$/.exec(text.trim())
  if (!m) return null
  const name = m[1]!.toLowerCase()
  return { name, arg: (m[2] ?? "").trim(), known: registry ? registry.resolve(name) !== null : COMMANDS.some((c) => c.name === name) }
}

/** Ancho máximo de la columna de comandos de /help: uno más largo (/privacy con sus argumentos) lleva la ayuda en la
 * fila siguiente, alineada con las demás, en vez de empujar toda la columna. */
const HELP_COL = 32

export function helpText(): string {
  const label = (c: CommandDef) => c.name + (c.args ? " " + c.args : "")
  const w = Math.max(...COMMANDS.map((c) => label(c).length).filter((n) => n <= HELP_COL))
  const cmds = COMMANDS.map((c) => (label(c).length > w ? `  /${label(c)}\n   ${" ".repeat(w)}  ${c.help}` : `  /${label(c).padEnd(w)}  ${c.help}`))
  const kw = Math.max(...KEYS.map(([k]) => k.length))
  const keys = KEYS.map(([k, v]) => `  ${k.padEnd(kw)}  ${v}`)
  return ["Commands", ...cmds, "", "Keys", ...keys].join("\n")
}
