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

export function parseCommand(text: string): { name: string; arg: string } | null {
  const m = /^\/(\S+)(?:\s+([\s\S]*))?$/.exec(text.trim())
  if (!m) return null
  return { name: m[1]!.toLowerCase(), arg: (m[2] ?? "").trim() }
}

export function helpText(): string {
  const w = Math.max(...COMMANDS.map((c) => c.name.length + (c.args ? c.args.length + 1 : 0)))
  const cmds = COMMANDS.map((c) => `  /${(c.name + (c.args ? " " + c.args : "")).padEnd(w)}  ${c.help}`)
  const kw = Math.max(...KEYS.map(([k]) => k.length))
  const keys = KEYS.map(([k, v]) => `  ${k.padEnd(kw)}  ${v}`)
  return ["Commands", ...cmds, "", "Keys", ...keys].join("\n")
}
