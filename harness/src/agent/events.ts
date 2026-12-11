import type { ImageRef, Origin } from "../core/conversation"
import type { EndReason } from "../engine/protocol"
import type { PermissionAnswer } from "../permissions"
import type { PrivacyLevel, TaskClass } from "../providers/types"
import type { Args, Preview } from "../tools/types"
import type { ParsedAssistant } from "./parse"

export type AgentStatus = "idle" | "generating" | "tool" | "asking" | "compacting" | "reading"

export type TurnEndReason = "done" | "interrupted" | "error" | "limit"

export type AgentEvent =
  | { type: "status"; status: AgentStatus }
  | { type: "user"; id: string; text: string; images?: number }
  /**
   * El send() terminó sin que su pregunta quedara contestada en la conversación (Esc o error antes de que el
   * modelo empezara a responder, mensaje demasiado largo, sin espacio para responder): la pregunta no está en
   * `messages` (ni en la caché). `text`: el texto tal como llegó a send(), para regresarlo a la entrada.
   * `id`: el del evento `user` si ya se había mostrado (la UI debe quitar esa burbuja). Llega antes de turn-end.
   */
  | { type: "user-returned"; id?: string; text: string }
  | { type: "assistant-start"; id: string; think: boolean; origin?: Origin }
  /** `raw`: todo el texto generado hasta ahora en este turno (acumulado, no solo el token nuevo; local). La nube
   * manda además los campos estructurados; si `content` viene, la UI usa `reasoning`/`content`/`callOpen` y no
   * parsea `raw`. */
  | { type: "assistant-delta"; id: string; raw: string; tokens: number; tokPerSec: number; reasoning?: string; content?: string; callOpen?: boolean }
  /** `reason` "ctx": la respuesta se cortó porque se llenó el contexto (se guardó cerrada; hay un aviso). */
  | { type: "assistant-end"; id: string; parsed: ParsedAssistant; reason: EndReason; tokens: number; ms: number; origin?: Origin }
  /** La respuesta `id` (ya empezada en pantalla) se quitó de la conversación: el GEN falló, o se llenó el
   * contexto y se va a compactar y generar de nuevo. La UI debe borrarla o marcarla como descartada. */
  | { type: "assistant-discard"; id: string }
  | { type: "tool-start"; id: string; name: string; icon: string; summary: string; args: Args }
  | { type: "tool-status"; id: string; status: "asking" | "running" }
  /**
   * `durationMs`: solo la ejecución de la herramienta (0 si no corrió); `waitMs`: lo que tardó la respuesta
   * del permiso, si se preguntó. `skipped`: la llamada no corrió por Esc, porque el usuario negó una
   * llamada anterior de la misma respuesta o porque su diálogo (o el de una anterior) se canceló sin
   * respuesta (ok y denied en false): mostrarla como "omitida", no como error.
   */
  | {
      type: "tool-end"
      id: string
      ok: boolean
      denied: boolean
      skipped?: boolean
      output: string
      display?: Preview
      durationMs: number
      waitMs?: number
      /** bash: corrió en la jaula o fuera de ella estando activa (ToolOutput.sandbox); la tarjeta lo marca. */
      sandbox?: "jailed" | "outside"
    }
  | { type: "context"; pos: number; ctx: number }
  /**
   * Avance de una lectura larga (prefill token por token): el prompt de sistema al arrancar, una
   * reconstrucción de la caché, o un mensaje o resultados de herramientas que se mandan en varios pedazos.
   * `done` tokens ya en la caché de `total`. Llega con done 0 al empezar, tras cada pedazo y con
   * done === total al terminar; si la lectura se interrumpe no llega el final (la UI lo limpia con el
   * siguiente status "idle" o turn-end).
   */
  | {
      type: "prefill-progress"
      done: number
      total: number
      /** El prompt de sistema se está cargando de la caché de prefijo (LOAD), no leyendo con MFEED. */
      cached?: boolean
      /** Con `cached`: los tokens del prompt de sistema (`total` es toda la lectura, que en /resume o tras una caída
       * incluye la conversación). */
      cachedTokens?: number
    }
  /** `engineStopped`: el aviso de que el turno falló porque el motor se cayó (el controlador, que ya avisa de
   * la caída y reinicia el motor, no lo repite). */
  | { type: "notice"; level: "info" | "warn" | "error"; text: string; engineStopped?: boolean }
  | { type: "compacted"; before: number; after: number; summary: string }
  /**
   * La caché del motor dejó de reflejar la conversación (`valid: false`, p. ej. Esc a media compactación o a
   * media re-lectura) o se reconstruyó (`valid: true`). Los mensajes nunca se pierden: la reconstrucción
   * ocurre sola al empezar el siguiente send()/compact().
   */
  | { type: "cache"; valid: boolean }
  /** Qué modelo atiende el siguiente paso y por qué (spec §8.5). */
  | { type: "route"; provider: string; model: string; reason: string; class: TaskClass }
  /** Espera de cuota con cuenta regresiva; `untilMs` 0 = terminó. */
  | { type: "provider-wait"; provider: string; model: string; untilMs: number }
  /** Estado de cuota de un proveedor en una línea ("nvidia 31/40 rpm"). */
  | { type: "quota"; provider: string; text: string }
  | { type: "hook-start"; toolId: string; name: string }
  | { type: "hook-end"; toolId: string; name: string; ok: boolean; ms: number; text?: string }
  /** Una imagen agregada a la conversación (captura o view_image). */
  | { type: "image"; toolId?: string; ref: ImageRef; label: string }
  /** Nivel de privacidad activo y quién ve los datos ahora ("local", "groq"…). */
  | { type: "privacy"; level: PrivacyLevel; seenBy: string }
  | { type: "turn-end"; reason: TurnEndReason }
  /**
   * Un evento de un subagente (spec SP6 §4.5): el controlador envuelve TODO evento del hijo de la llamada task `toolId`
   * (la tarjeta del padre); nunca llega crudo al store (los ids del hijo chocarían y su turn-end, status, context, route,
   * privacy o compacted pisarían los del padre).
   */
  | { type: "subagent"; toolId: string; event: AgentEvent }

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
  /** Esc solo salta esta vez (no es un "no"): el permiso de un verificador o formateador, donde "n" lo apaga para la sesión. */
  escSkips?: boolean
  /** Solo "esta vez" o "no": "siempre en esta sesión" no cubriría la llamada (un bash con `sandbox: false`, que pregunta
   * siempre); el diálogo no lo ofrece. */
  once?: boolean
}

/** Lo que contesta el diálogo: una respuesta, o "esc" (el controlador decide si vale "no" o solo salta esta vez). */
export type DialogAnswer = PermissionAnswer | "esc"

/** Lo que devuelve `ask`: la respuesta del usuario, o "cancelled" si el diálogo se cerró sin que contestara
 * (el motor se cayó o chimp está saliendo). Una cancelación no cuenta como negación del usuario. */
export type PermissionReply = PermissionAnswer | "cancelled"
