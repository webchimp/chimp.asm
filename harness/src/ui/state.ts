// Estado de la TUI: un reductor puro (fácil de probar) y un store para useSyncExternalStore.
import { useSyncExternalStore } from "react"
import type { AgentEvent, AgentStatus, PermissionRequest } from "../agent/events"
import { parseAssistant } from "../agent/parse"
import type { ThemeName } from "../config"
import type { Mode } from "../control/modes"
import type { PermissionMode } from "../control/permission-modes"
import type { ImageRef } from "../core/conversation"
import type { EndReason } from "../engine/protocol"
import type { PrivacyLevel, TaskClass } from "../providers/types"
import type { PickerItem } from "../router/usage"
import type { Preview } from "../tools/types"

/** "skipped": la llamada no corrió porque el usuario interrumpió con Esc (distinto de un error). */
export type ToolStatus = "pending" | "asking" | "running" | "ok" | "error" | "denied" | "skipped"

export type Item =
  | { kind: "user"; id: string; text: string; images?: number }
  | {
      kind: "assistant"
      id: string
      think: boolean
      raw: string
      reasoning: string
      thinkingOpen: boolean
      content: string
      callOpen: boolean
      streaming: boolean
      interrupted: boolean
      tokens: number
      ms: number
      /** Por qué terminó la generación ("limit", "ctx"…); solo al terminar. */
      endReason?: EndReason
      /** Cuándo empezó (Date.now()); para medir cuánto pensó. */
      startedAt?: number
      /** Tokens y milisegundos hasta `</think>` (se fijan al cerrarse el razonamiento en streaming). */
      thinkTokens?: number
      thinkMs?: number
    }
  | {
      kind: "tool"
      id: string
      name: string
      icon: string
      summary: string
      status: ToolStatus
      startedAt: number
      /** Cuándo pasó a "running" (después del permiso): la duración en vivo se mide desde aquí. */
      runningAt?: number
      /** Lo que tardó la herramienta (sin contar la espera del permiso, si el agente la manda aparte). */
      durationMs: number
      /** Lo que se esperó la respuesta del permiso, si el agente la manda. */
      waitMs?: number
      output: string
      display?: Preview
      /** Hooks que corrieron tras la herramienta (`ok` sin definir: todavía corre). Se dibujan desde la Task 41. */
      hooks?: { name: string; ok?: boolean; ms?: number; text?: string }[]
      /** Imágenes que la herramienta agregó a la conversación: una línea ▣ por cada una (Task 47). `missing`: el archivo
       * ya no está (una sesión retomada con /resume cuya imagen se borró). */
      images?: { label: string; ref: ImageRef; missing?: boolean }[]
      /** La llamada task: el avance del subagente y su transcripción (spec SP6 §4.5). */
      sub?: SubagentView
      /** bash: corrió en la jaula ("jailed") o fuera de ella estando activa ("outside"); sin jaula, nada. */
      sandbox?: "jailed" | "outside"
    }
  | { kind: "notice"; id: string; level: "info" | "warn" | "error"; text: string }
  | { kind: "compacted"; id: string; before: number; after: number; summary: string }

/**
 * Lo que la tarjeta de una llamada task sabe de su subagente (spec SP6 §4.5), armado con los eventos envueltos
 * `{ type: "subagent", toolId, event }`. `type`: "explore" o "general" (del resumen "explore · …"); `model`: "proveedor ·
 * modelo" del último route del hijo; `toolUses`: las llamadas a herramientas que empezó; `current`: la que corre ahora ("read_file
 * README.md"); `items`: la transcripción del hijo (sus ids pueden repetir los del padre: nunca van a `s.items`);
 * `done`: llegó el turn-end del hijo.
 */
export interface SubagentView {
  type: string
  model?: string
  toolUses: number
  current?: string
  items: Item[]
  done: boolean
}

/** Una lectura larga en curso (evento prefill-progress): tokens leídos de `total`; `startedAt` (Date.now()) del
 * primer evento de esta lectura y `at` del último, para estimar la velocidad y lo que falta. */
export interface Prefill {
  done: number
  total: number
  startedAt: number
  at: number
  /** El prompt de sistema se carga de la caché de prefijo (LOAD): sin velocidad ni tiempo restante. */
  cached?: boolean
  /** Los tokens del prompt de sistema que se cargan de la caché (total puede incluir la conversación). */
  cachedTokens?: number
}

/** La petición de permiso del diálogo. `dialogId`: la clave de ESTE diálogo, única en el controlador (el `id` es el de la
 * llamada, enlaza la tarjeta y puede repetirse entre agentes): la interfaz monta el diálogo con ella y contesta con
 * ella, así una tecla en búfer del diálogo contestado nunca contesta la petición siguiente. Sin ella (pruebas que
 * despachan a mano) vale el `id`. */
export type PermissionDialogRequest = PermissionRequest & { dialogId?: string }

/** Un diálogo de opciones (nivel de privacidad, consentimiento, aflojar el nivel): cada opción se contesta con su tecla. */
export interface ChoiceRequest {
  id: string
  title: string
  lines: string[]
  /** `highlight`: la opción recomendada (acento y negrita); Enter la elige mientras el cursor no se mueva. `alias`: otras
   * teclas que la eligen sin mostrarse (la respuesta es siempre `key`; p. ej. "s" de "sí" para "y"). */
  options: { key: string; label: string; highlight?: boolean; alias?: string[] }[]
}

/** El selector de modelo (/model sin argumento). `items` ya agrupados por proveedor ("auto" y "local" primero);
 * `selected`: el índice con el cursor; `current`: la referencia activa ("auto", "local" o "proveedor:modelo");
 * `active`: cómo se describe ("auto (last: groq:qwen/qwen3.8-27b)"); `notes`: una nota por proveedor para su encabezado
 * (cuota que queda, "no key · chimp --set-key gemini"). */
export interface PickerState {
  items: PickerItem[]
  selected: number
  current: string
  active?: string
  level?: PrivacyLevel
  notes?: Record<string, string>
}

export interface UiState {
  phase: "loading" | "ready" | "failed"
  /**
   * `modelBytes`: tamaño del archivo del modelo (0 si no se sabe); el splash estima cuánto lleva leído.
   * `loadedMs`: el motor ya dijo READY (tardó eso); falta leer el prompt de sistema (`prefill`, su avance).
   */
  loading: {
    startedAt: number
    expectedMs: number
    engine: string
    modelBytes: number
    lines: string[]
    error: string
    loadedMs?: number
    prefill: Prefill | null
  }
  cwd: string
  model: string
  items: Item[]
  status: AgentStatus
  /** Desde cuándo (Date.now()) el agente está ocupado; 0 en reposo. */
  busySince: number
  /** Una lectura larga en curso (un mensaje, resultados o la caché reconstruida), o null. */
  prefill: Prefill | null
  /** false: la caché del motor ya no refleja la conversación y se reconstruye al enviar el siguiente mensaje. */
  cacheValid: boolean
  pos: number
  ctx: number
  tokPerSec: number
  think: boolean
  /** El modo de los mensajes (spec §14.2): en plan, la insignia de la cabecera y el borde de la entrada en ámbar. */
  mode: Mode
  /** El modo de permiso (control/permission-modes.ts): edits y auto llevan insignia y color en el borde de la entrada. */
  permissionMode: PermissionMode
  theme: ThemeName
  /** La petición abierta (con su `note`, p. ej. "(line endings CRLF→LF)"), o null. */
  permission: PermissionDialogRequest | null
  /** El diálogo de opciones abierto, o null (el de permisos tiene prioridad si están los dos). */
  choice: ChoiceRequest | null
  /** El selector de modelo abierto, o null (los diálogos de permiso y de opciones tienen prioridad). */
  picker: PickerState | null
  expanded: boolean
  exitArmed: boolean
  /** Un aviso breve del pie ("copied 12 chars"); `id` cambia con cada uno (para su temporizador). */
  flash: { text: string; id: number } | null
  queued: string[]
  /** Texto que la entrada debe recuperar (una pregunta que el agente devolvió sin contestar, `user-returned`).
   * `seq` cambia en cada devolución: la entrada lo aplica una vez por valor. */
  inputRestore: { seq: number; text: string } | null
  /** Último evento route (Task 23 lo muestra en la cabecera). */
  route: { provider: string; model: string; reason: string; class: TaskClass } | null
  privacy: { level: PrivacyLevel; seenBy: string } | null
  /** Cuotas conocidas por proveedor (fila de estado, Task 32). */
  quotas: Record<string, string>
  wait: { provider: string; model: string; untilMs: number } | null
  /**
   * El motor local (motor perezoso, spec §8.8). Al arrancar se supone parte del arranque (el splash lo carga): `loaded`
   * true. El controlador manda `loaded: false` cuando no lo carga al inicio (la cabecera dice "local engine: not loaded")
   * y `loading: true` (con `startedAt`, Date.now()) mientras lo carga después (la fila de estado muestra la precarga).
   */
  engine: { loaded: boolean; loading: boolean; startedAt: number }
  /** Los trabajos en segundo plano vivos (bash con run_in_background): la fila de estado muestra "⚙ 1 job". */
  jobs: number
  /** Las sesiones de terminal vivas del proyecto (SP10) y sus puertos: la fila de estado muestra "⧉ 2 sessions · :5173". */
  sessions: { count: number; ports: number[] }
}

export type UiAction =
  | AgentEvent
  | { type: "loading-line"; line: string }
  /** El motor dijo READY (en `ms`): el splash pasa a "leyendo el prompt de sistema". */
  | { type: "loaded"; ms: number }
  | { type: "ready"; ctx: number }
  | { type: "failed"; error: string }
  | { type: "permission"; request: PermissionDialogRequest | null }
  | { type: "choice"; request: ChoiceRequest | null }
  | { type: "picker"; picker: PickerState | null }
  | { type: "set-theme"; theme: ThemeName }
  | { type: "set-think"; think: boolean }
  | { type: "mode"; mode: Mode }
  | { type: "permission-mode"; mode: PermissionMode }
  | { type: "toggle-expanded" }
  | { type: "exit-armed"; on: boolean }
  | { type: "flash"; text: string | null }
  | { type: "clear-items" }
  | { type: "info"; level: "info" | "warn" | "error"; text: string }
  | { type: "queue"; queued: string[] }
  | { type: "set-items"; items: Item[] }
  /** El estado del motor local (motor perezoso): sin cargar, cargándose (desde `startedAt`) o cargado. */
  | { type: "engine"; loaded: boolean; loading: boolean; startedAt?: number }
  /** Cuántos trabajos en segundo plano siguen vivos. */
  | { type: "jobs"; running: number }
  /** Cuántas sesiones de terminal del proyecto siguen vivas y en qué puertos escuchan. */
  | { type: "sessions"; count: number; ports: number[] }
  /** La cabecera vuelve a un modelo y una insignia anteriores (o a ninguno): un /resume que falló deshace su pin. */
  | { type: "set-header"; route: UiState["route"]; privacy: UiState["privacy"] }

export function initialState(o: {
  cwd: string
  model: string
  theme: ThemeName
  think: boolean
  expectedLoadMs: number
  /** Datos del motor para el arranque, p. ej. "engine 34 KB · 8 threads · ctx 32,768". */
  engine?: string
  /** Tamaño del modelo en bytes (p. ej. statSync(modelPath).size), para "42% · ~7.8 / 18.6 GB". */
  modelBytes?: number
  now?: number
}): UiState {
  return {
    phase: "loading",
    loading: { startedAt: o.now ?? Date.now(), expectedMs: o.expectedLoadMs, engine: o.engine ?? "", modelBytes: o.modelBytes ?? 0, lines: [], error: "", prefill: null },
    cwd: o.cwd,
    model: o.model,
    items: [],
    status: "idle",
    busySince: 0,
    prefill: null,
    cacheValid: true,
    pos: 0,
    ctx: 0,
    tokPerSec: 0,
    think: o.think,
    mode: "build",
    permissionMode: "ask",
    theme: o.theme,
    permission: null,
    choice: null,
    picker: null,
    expanded: false,
    exitArmed: false,
    flash: null,
    queued: [],
    inputRestore: null,
    route: null,
    privacy: null,
    quotas: {},
    wait: null,
    engine: { loaded: true, loading: false, startedAt: 0 },
    jobs: 0,
    sessions: { count: 0, ports: [] },
  }
}

let noticeSeq = 0

/** Cambia un item por id; si no existe o `f` lo deja igual, devuelve el mismo arreglo. */
function updateItem(items: Item[], id: string, f: (it: Item) => Item): Item[] {
  const i = items.findIndex((x) => x.id === id)
  if (i < 0) return items
  const next = f(items[i]!)
  if (next === items[i]) return items
  const copy = items.slice()
  copy[i] = next
  return copy
}

/** El estado con otros items, o el mismo estado si no cambiaron (así el store no redibuja de más). */
function withItems(s: UiState, items: Item[]): UiState {
  return items === s.items ? s : { ...s, items }
}

const ACTIVE_TOOL: ReadonlySet<ToolStatus> = new Set(["pending", "asking", "running"])

const THINK_OPEN = "<think>"
const THINK_CLOSE = "</think>"

/** El texto parcial de un turno: en modo razonamiento, todo lo anterior a `</think>` es razonamiento
 * (la plantilla de generación permite que el modelo no escriba el `<think>`). */
function streamingView(raw: string, think: boolean): { reasoning: string; thinkingOpen: boolean; content: string; callOpen: boolean } {
  if (think && !raw.includes(THINK_CLOSE)) {
    const t = raw.trimStart()
    const body = t.startsWith(THINK_OPEN) ? t.slice(THINK_OPEN.length) : t
    return { reasoning: body.replace(/^\n+/, ""), thinkingOpen: true, content: "", callOpen: false }
  }
  const p = parseAssistant(raw, think)
  return { reasoning: p.reasoning, thinkingOpen: p.thinkingOpen, content: p.content, callOpen: p.callOpen }
}

/** Cierra el razonamiento: fija cuántos tokens y milisegundos llevó (una sola vez). */
function closeThinking(it: Extract<Item, { kind: "assistant" }>, tokens: number): { thinkTokens?: number; thinkMs?: number } {
  if (!it.thinkingOpen || it.thinkTokens !== undefined) return {}
  return { thinkTokens: tokens, thinkMs: Math.max(0, Date.now() - (it.startedAt ?? Date.now())) }
}

/** El avance tras un prefill-progress: una lectura nueva (done 0, otro total o ninguna antes) reinicia el reloj. */
function nextPrefill(prev: Prefill | null, done: number, total: number, now: number, cached = false, cachedTokens?: number): Prefill {
  const fresh = !prev || done === 0 || prev.total !== total || done < prev.done || (prev.cached ?? false) !== cached
  return { done, total, startedAt: fresh ? now : prev.startedAt, at: now, ...(cached ? { cached: true, ...(cachedTokens !== undefined ? { cachedTokens } : {}) } : {}) }
}

/**
 * Lo que falta de una lectura, en ms, con la velocidad medida hasta el último evento (done / (at - startedAt))
 * menos lo que pasó desde él; undefined sin velocidad todavía (done 0).
 */
export function prefillEtaMs(p: Prefill, now: number): number | undefined {
  const ms = p.at - p.startedAt
  if (p.done <= 0 || ms <= 0) return undefined
  const left = ((p.total - p.done) * ms) / p.done
  return Math.max(0, left - Math.max(0, now - p.at))
}

/**
 * Lo que un evento le hace a una lista de items (respuestas, tarjetas, sus hooks e imágenes, avisos, compactaciones y el
 * cierre del turno): la transcripción del padre (`s.items`) y la de cada subagente (`sub.items`) se reducen igual. Devuelve
 * el mismo arreglo si nada cambió; los eventos que no son de la lista lo devuelven tal cual.
 */
export function reduceItems(items: Item[], a: UiAction): Item[] {
  switch (a.type) {
    case "assistant-start":
      return [
        ...items,
        {
          kind: "assistant",
          id: a.id,
          think: a.think,
          raw: "",
          reasoning: "",
          thinkingOpen: a.think,
          content: "",
          callOpen: false,
          streaming: true,
          interrupted: false,
          tokens: 0,
          ms: 0,
          startedAt: Date.now(),
        },
      ]
    case "assistant-delta":
      return updateItem(items, a.id, (it) => {
        if (it.kind !== "assistant") return it
        // la nube manda los campos estructurados: se usan tal cual, sin parsear `raw`
        const view =
          a.content !== undefined
            ? {
                reasoning: a.reasoning ?? "",
                content: a.content,
                thinkingOpen: a.content === "" && !a.callOpen && (a.reasoning ?? "") !== "",
                callOpen: a.callOpen ?? false,
              }
            : streamingView(a.raw, it.think)
        return { ...it, raw: a.raw, ...view, tokens: a.tokens, ...(view.thinkingOpen ? {} : closeThinking(it, a.tokens)) }
      })
    case "assistant-end":
      return updateItem(items, a.id, (it) =>
        it.kind === "assistant"
          ? {
              ...it,
              ...closeThinking(it, a.tokens),
              reasoning: a.parsed.reasoning,
              thinkingOpen: false,
              content: a.parsed.content,
              callOpen: false,
              streaming: false,
              interrupted: a.reason === "int",
              tokens: a.tokens,
              ms: a.ms,
              endReason: a.reason,
            }
          : it,
      )
    case "assistant-discard":
      return items.some((it) => it.id === a.id) ? items.filter((it) => it.id !== a.id) : items
    case "tool-start":
      return [...items, { kind: "tool", id: a.id, name: a.name, icon: a.icon, summary: a.summary, status: "pending", startedAt: Date.now(), durationMs: 0, output: "" }]
    case "tool-status":
      // Solo mueve tarjetas que siguen activas: un tool-status tardío no regresa una tarjeta terminada.
      return updateItem(items, a.id, (it) =>
        it.kind === "tool" && ACTIVE_TOOL.has(it.status) && it.status !== a.status
          ? { ...it, status: a.status as ToolStatus, ...(a.status === "running" ? { runningAt: Date.now() } : {}) }
          : it,
      )
    case "tool-end": {
      // `status: "skipped"` se acepta por compatibilidad con la forma que suponía la tarea 7.
      const status: ToolStatus = a.skipped || (a as { status?: string }).status === "skipped" ? "skipped" : a.denied ? "denied" : a.ok ? "ok" : "error"
      return updateItem(items, a.id, (it) =>
        it.kind === "tool"
          ? {
              ...it,
              status,
              output: a.output,
              display: a.display,
              durationMs: a.durationMs,
              ...(typeof a.waitMs === "number" ? { waitMs: a.waitMs } : {}),
              ...(a.sandbox ? { sandbox: a.sandbox } : {}),
            }
          : it,
      )
    }
    case "hook-start":
      return updateItem(items, a.toolId, (it) => (it.kind === "tool" ? { ...it, hooks: [...(it.hooks ?? []), { name: a.name }] } : it))
    case "hook-end":
      return updateItem(items, a.toolId, (it) => {
        if (it.kind !== "tool") return it
        // cierra el último hook abierto con ese nombre; si no hay (llegó sin hook-start), lo agrega ya terminado
        const hooks = [...(it.hooks ?? [])]
        const i = hooks.findLastIndex((h) => h.name === a.name && h.ok === undefined)
        const done = { name: a.name, ok: a.ok, ms: a.ms, ...(a.text !== undefined ? { text: a.text } : {}) }
        if (i >= 0) hooks[i] = done
        else hooks.push(done)
        return { ...it, hooks }
      })
    case "image":
      return a.toolId === undefined
        ? items
        : updateItem(items, a.toolId, (it) => (it.kind === "tool" ? { ...it, images: [...(it.images ?? []), { label: a.label, ref: a.ref }] } : it))
    case "notice":
    case "info":
      return [...items, { kind: "notice", id: `n${++noticeSeq}`, level: a.level, text: a.text }]
    case "compacted":
      return [...items, { kind: "compacted", id: `c${++noticeSeq}`, before: a.before, after: a.after, summary: a.summary }]
    case "turn-end": {
      // Nada queda girando al terminar el turno (p. ej. si el agente falló a media respuesta o a media herramienta).
      let changed = false
      const next = items.map((it): Item => {
        if (it.kind === "assistant" && (it.streaming || it.thinkingOpen || it.callOpen)) {
          changed = true
          return { ...it, ...closeThinking(it, it.tokens), streaming: false, thinkingOpen: false, callOpen: false }
        }
        if (it.kind === "tool" && ACTIVE_TOOL.has(it.status)) {
          changed = true
          return { ...it, status: "skipped" }
        }
        return it
      })
      return changed ? next : items
    }
    default:
      return items
  }
}

/** La tarjeta de un subagente recién creada: el tipo sale del resumen de la llamada task ("explore · <descripción>"). */
function newSub(summary: string): SubagentView {
  return { type: summary.split(" · ")[0] ?? "", toolUses: 0, items: [], done: false }
}

/**
 * Un evento del hijo sobre su tarjeta: route da el modelo; tool-start cuenta una llamada y dice qué corre; provider-wait (espera por límite de tasa) pone "waiting · <proveedor>" hasta el siguiente tool-start/assistant-start; tool-end lo borra;
 * turn-end la marca terminada. Su transcripción se reduce con reduceItems. Lo que solo es del estado global (status,
 * context, privacy, quota, cache, la cola…) y las compactaciones del hijo se ignoran. Devuelve el mismo objeto si nada
 * cambió.
 */
function reduceSub(sub: SubagentView, e: AgentEvent): SubagentView {
  switch (e.type) {
    case "route": {
      if (e.provider === "local") return sub
      const model = `${e.provider} · ${e.model}`
      return model === sub.model ? sub : { ...sub, model }
    }
    case "tool-start":
      return { ...sub, toolUses: sub.toolUses + 1, current: `${e.name} ${e.summary}`.trim(), items: reduceItems(sub.items, e) }
    case "tool-end": {
      const { current: _, ...rest } = sub
      return { ...rest, items: reduceItems(sub.items, e) }
    }
    case "turn-end": {
      const { current: _, ...rest } = sub
      return { ...rest, items: reduceItems(sub.items, e), done: true }
    }
    case "provider-wait": {
      // untilMs 0 = la espera terminó
      if (e.untilMs === 0) {
        if (!sub.current?.startsWith("waiting · ")) return sub
        const { current: _, ...rest } = sub
        return rest
      }
      return { ...sub, current: `waiting · ${e.provider}` }
    }
    case "assistant-start": {
      // la espera ya pasó: el hijo empieza a contestar
      const { current: _, ...rest } = sub
      return { ...(sub.current?.startsWith("waiting · ") ? rest : sub), items: reduceItems(sub.items, e) }
    }
    case "assistant-delta":
    case "assistant-end":
    case "assistant-discard":
    case "tool-status":
    case "hook-start":
    case "hook-end":
    case "image":
    case "notice": {
      const items = reduceItems(sub.items, e)
      return items === sub.items ? sub : { ...sub, items }
    }
    default:
      return sub
  }
}

export function reduce(s: UiState, a: UiAction): UiState {
  switch (a.type) {
    case "loading-line":
      return { ...s, loading: { ...s.loading, lines: [...s.loading.lines, a.line].slice(-6) } }
    case "loaded":
      return { ...s, loading: { ...s.loading, loadedMs: a.ms } }
    case "ready":
      return { ...s, phase: "ready", ctx: a.ctx, prefill: null }
    case "failed":
      return { ...s, phase: "failed", loading: { ...s.loading, error: a.error } }
    case "prefill-progress": {
      const now = Date.now()
      // en el arranque es la lectura del prompt de sistema (el splash); después, la fila de estado
      const cached = a.cached === true
      if (s.phase === "loading") return { ...s, loading: { ...s.loading, prefill: nextPrefill(s.loading.prefill, a.done, a.total, now, cached, a.cachedTokens) } }
      return { ...s, prefill: a.done >= a.total ? null : nextPrefill(s.prefill, a.done, a.total, now, cached, a.cachedTokens) }
    }
    case "status": {
      const busySince = a.status === "idle" ? 0 : s.busySince || Date.now()
      const prefill = a.status === "idle" ? null : s.prefill
      return a.status === s.status && busySince === s.busySince && prefill === s.prefill ? s : { ...s, status: a.status, busySince, prefill }
    }
    case "user":
      return { ...s, items: [...s.items, { kind: "user", id: a.id, text: a.text, ...(a.images ? { images: a.images } : {}) }] }
    case "user-returned": {
      // la pregunta no quedó en la conversación: se quita su burbuja (si se mostró) y el texto vuelve a la entrada
      const items = a.id === undefined ? s.items : s.items.filter((it) => !(it.kind === "user" && it.id === a.id))
      return { ...s, items, inputRestore: { seq: (s.inputRestore?.seq ?? 0) + 1, text: a.text } }
    }
    case "assistant-start":
    case "assistant-discard":
    case "tool-start":
    case "tool-status":
    case "tool-end":
    case "hook-start":
    case "hook-end":
    case "image":
    case "notice":
    case "info":
    case "compacted":
      return withItems(s, reduceItems(s.items, a))
    case "assistant-delta":
      return { ...s, tokPerSec: a.tokPerSec, items: reduceItems(s.items, a) }
    case "assistant-end":
      return { ...s, tokPerSec: a.ms > 0 && a.tokens > 0 ? (1000 * a.tokens) / a.ms : s.tokPerSec, items: reduceItems(s.items, a) }
    case "cache":
      return a.valid === s.cacheValid ? s : { ...s, cacheValid: a.valid }
    // multi-modelo: route y privacy los dibuja la cabecera (insignia y modelo); el resto, las Tasks 32, 41 y 47
    case "route":
      return { ...s, route: { provider: a.provider, model: a.model, reason: a.reason, class: a.class } }
    case "privacy":
      return { ...s, privacy: { level: a.level, seenBy: a.seenBy } }
    case "set-header":
      return { ...s, route: a.route, privacy: a.privacy }
    case "quota":
      return { ...s, quotas: { ...s.quotas, [a.provider]: a.text } }
    case "provider-wait":
      return { ...s, wait: a.untilMs > 0 ? { provider: a.provider, model: a.model, untilMs: a.untilMs } : null }
    case "context":
      return { ...s, pos: a.pos, ctx: a.ctx }
    case "turn-end": {
      const items = reduceItems(s.items, a)
      if (s.prefill !== null) return { ...s, prefill: null, items }
      return withItems(s, items)
    }
    case "permission":
      return { ...s, permission: a.request }
    case "choice":
      return { ...s, choice: a.request }
    case "picker":
      return a.picker === s.picker ? s : { ...s, picker: a.picker }
    case "set-theme":
      return { ...s, theme: a.theme }
    case "set-think":
      return { ...s, think: a.think }
    case "mode":
      return a.mode === s.mode ? s : { ...s, mode: a.mode }
    case "permission-mode":
      return a.mode === s.permissionMode ? s : { ...s, permissionMode: a.mode }
    case "jobs":
      return a.running === s.jobs ? s : { ...s, jobs: a.running }
    case "sessions":
      return a.count === s.sessions.count && a.ports.join(",") === s.sessions.ports.join(",") ? s : { ...s, sessions: { count: a.count, ports: [...a.ports] } }
    case "toggle-expanded":
      return { ...s, expanded: !s.expanded }
    case "exit-armed":
      return { ...s, exitArmed: a.on }
    case "flash":
      return { ...s, flash: a.text === null ? null : { text: a.text, id: (s.flash?.id ?? 0) + 1 } }
    case "clear-items":
      return { ...s, items: [] }
    case "queue":
      return { ...s, queued: a.queued }
    case "set-items":
      return { ...s, items: a.items }
    case "engine":
      return {
        ...s,
        engine: { loaded: a.loaded, loading: a.loading, startedAt: a.loading ? (a.startedAt ?? (s.engine.loading ? s.engine.startedAt : Date.now())) : 0 },
      }
    case "subagent":
      // un evento del hijo (envuelto por el controlador) solo cambia la tarjeta de su llamada task: nunca los items, la
      // cabecera, el contexto ni el estado del padre (los ids del hijo pueden repetir los del padre)
      return withItems(
        s,
        updateItem(s.items, a.toolId, (it) => {
          if (it.kind !== "tool") return it
          const sub = reduceSub(it.sub ?? newSub(it.summary), a.event)
          return sub === it.sub ? it : { ...it, sub }
        }),
      )
    default:
      // Eventos que esta versión no conoce (el agente puede agregar más): se ignoran sin romper.
      return s
  }
}

export class UiStore {
  private listeners = new Set<() => void>()
  constructor(private state: UiState) {}
  getState = (): UiState => this.state
  subscribe = (l: () => void): (() => void) => {
    this.listeners.add(l)
    return () => {
      this.listeners.delete(l)
    }
  }
  dispatch = (a: UiAction): void => {
    const next = reduce(this.state, a)
    if (next === this.state) return
    this.state = next
    for (const l of this.listeners) l()
  }
}

export function useUiState(store: UiStore): UiState {
  return useSyncExternalStore(store.subscribe, store.getState, store.getState)
}
