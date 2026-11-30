import type { EndReason } from "../engine/protocol"
import type { Args, Preview } from "../tools/types"
import type { ParsedAssistant } from "./parse"

export type AgentStatus = "idle" | "generating" | "tool" | "asking" | "compacting" | "reading"

export type TurnEndReason = "done" | "interrupted" | "error" | "limit"

export type AgentEvent =
  | { type: "status"; status: AgentStatus }
  | { type: "user"; id: string; text: string }
  | { type: "assistant-start"; id: string; think: boolean }
  /** `raw`: todo el texto generado hasta ahora en este turno (acumulado, no solo el token nuevo). */
  | { type: "assistant-delta"; id: string; raw: string; tokens: number; tokPerSec: number }
  | { type: "assistant-end"; id: string; parsed: ParsedAssistant; reason: EndReason; tokens: number; ms: number }
  | { type: "tool-start"; id: string; name: string; icon: string; summary: string; args: Args }
  | { type: "tool-status"; id: string; status: "asking" | "running" }
  | { type: "tool-end"; id: string; ok: boolean; denied: boolean; output: string; display?: Preview; durationMs: number }
  | { type: "context"; pos: number; ctx: number }
  | { type: "notice"; level: "info" | "warn" | "error"; text: string }
  | { type: "compacted"; before: number; after: number; summary: string }
  | { type: "turn-end"; reason: TurnEndReason }

export interface PermissionRequest {
  /** El mismo id que el `tool-start` de la llamada. */
  id: string
  tool: string
  icon: string
  summary: string
  preview: Preview
  /** Aviso de bytes que el diff no muestra, p. ej. "(line endings CRLF→LF)" (copia de preview.note). */
  note?: string
  /** La regla que guardaría "permitir siempre en esta sesión": "edit_file", "bash:npm test" o, para
   * comandos que un prefijo no limitaría, el comando exacto "bash=<comando>". Mostrarla tal cual. */
  rule: string
}
