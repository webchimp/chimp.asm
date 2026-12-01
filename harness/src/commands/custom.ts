// Comandos propios del usuario (spec SP5 §14.4): solo el tipo; la Task 39 los descubre y los corre. Hasta entonces la lista
// del registro de comandos viene vacía.

export interface CustomCommand {
  name: string
  file: string
  scope: "personal" | "project"
  description?: string
  argumentHint?: string
  model?: string
  agent?: "plan" | "build"
  allowedTools: string[]
  body: string
}
