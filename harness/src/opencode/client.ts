// Cliente HTTP del servidor de opencode 2.5.1 (SP9 A1; API 2.x, rutas /api/…; formas reales del spike). Todo va por la
// capacidad loopback que le da startOpencode (createLoopbackEgress: atada al origen exacto del servidor que chimp arrancó,
// sin redirecciones) y con Basic `opencode:<contraseña>` en cada petición, también en el SSE. La contraseña vive en un campo
// privado: no sale al inspeccionar el objeto, ni en JSON, ni en los errores (que solo dicen el método, la ruta y el estado).
//
// Topes: cada petición que no es el SSE tiene `timeoutMs` (15 s) hasta el final del cuerpo (un servidor que acepta y no
// contesta da un OpencodeError, no una espera eterna); la `signal` de quien llama también la corta. El SSE no tiene tope (es
// largo por diseño) pero no termina en silencio: si el servidor lo cierra sin que quien lee lo haya abortado, o manda un
// evento demasiado grande, la iteración lanza OpencodeError.
import { randomBytes } from "node:crypto"
import { SENSITIVE_GLOBS } from "../control/sensitive-names"
import type { LoopbackEgress } from "../net/egress"
import { sseData } from "../providers/sse"
import type { OpencodeEvent } from "./events"

/** Un error de la API de opencode (o del cliente): `status` HTTP si hubo respuesta. */
export class OpencodeError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message)
    this.name = "OpencodeError"
  }
}

/** `GET /api/info`. */
export interface OpencodeInfo {
  version: string
  pid?: number
  [k: string]: unknown
}

/** Un modelo de `GET /api/model` (id sin el proveedor: "deepseek-v4.1-flash-free", providerID "opencode"). */
export interface OpencodeModel {
  id: string
  providerID: string
  [k: string]: unknown
}

/** Una regla de permiso de la sesión (la acción de shell se llama `shell` en 2.5.1: con `bash` no aplica). */
export interface PermissionRule {
  action: string
  resource: string
  effect: "allow" | "ask" | "deny"
}

/**
 * Las reglas `read` de los archivos sensibles (SENSITIVE_GLOBS de chimp, spec SP5 §7.5): leerlos pregunta (su contenido iría
 * a Zen). En 2.5.1 un patrón de regla es una expresión anclada en la que `*` es `.*` (cruza `/`) y distingue mayúsculas
 * en Linux; el recurso puede ser relativo al proyecto o absoluto. Un glob que empieza con `*` ya cubre cualquier carpeta;
 * los demás van también como `*\/<glob>` (`id_*` → `*\/id_*`). Puede preguntar de más (`*secret*` también cuenta el
 * nombre de una carpeta), nunca de menos por la ruta. Lo predeterminado de opencode solo pregunta por `*.env` y `*.env.*`.
 */
export function secretReadRules(globs: readonly string[] = SENSITIVE_GLOBS): PermissionRule[] {
  return globs.flatMap((g) => (g.startsWith("*") ? [g] : [g, `*/${g}`])).map((resource) => ({ action: "read", resource, effect: "ask" as const }))
}

/**
 * Las reglas de las sesiones de chimp (spec SP9 §2.4): preguntar antes de shell, escribir, salir del proyecto, ir a la web
 * o leer un archivo sensible (secretReadRules). Van después de las de opencode (la última que coincide manda).
 */
export const OPENCODE_ASK_RULES: readonly PermissionRule[] = Object.freeze([
  { action: "shell", resource: "*", effect: "ask" },
  { action: "edit", resource: "*", effect: "ask" },
  { action: "external_directory", resource: "*", effect: "ask" },
  { action: "webfetch", resource: "*", effect: "ask" },
  ...secretReadRules(),
] satisfies readonly PermissionRule[])

/** chimp nunca manda `always` (opencodeDecision): la API lo acepta, pero guardaría una regla en el trabajador. */
export type PermissionDecision = "once" | "always" | "reject"

/** El tope de cada petición que no es el SSE. */
export const OPENCODE_REQUEST_TIMEOUT_MS = 15_000

export interface OpencodeClientOptions {
  /** `http://127.0.0.1:<puerto>` (la línea `{"url":…}` del servidor). */
  url: string
  password: string
  /** La capacidad loopback atada al origen de `url` (createLoopbackEgress; la crea startOpencode). */
  egress: LoopbackEgress
  /** Tope de cada petición que no es el SSE (OPENCODE_REQUEST_TIMEOUT_MS). */
  timeoutMs?: number
}

/** Una petición que se puede cancelar. */
export interface RequestOptions {
  signal?: AbortSignal
}

export interface CreateSessionOptions {
  /** "proveedor/modelo", p. ej. "opencode/deepseek-v4.1-flash-free". */
  model: string
  /** El proyecto (location.directory). */
  directory: string
  title?: string
  metadata?: Record<string, unknown>
  permissions?: readonly PermissionRule[]
}

/** "opencode/deepseek-v4.1-flash-free" → { providerID: "opencode", id: "deepseek-v4.1-flash-free" } (el id puede tener "/"). */
export function parseModelRef(ref: string): { providerID: string; id: string } {
  const i = ref.indexOf("/")
  if (i <= 0 || i === ref.length - 1) throw new OpencodeError(`the opencode model must be provider/model (got "${ref}")`)
  return { providerID: ref.slice(0, i), id: ref.slice(i + 1) }
}

/** Tope del cuerpo de error que se cita en un OpencodeError. */
const MAX_ERROR_BODY = 300

export class OpencodeClient {
  readonly url: string
  readonly #auth: string
  readonly #egress: LoopbackEgress
  readonly #timeoutMs: number

  constructor(o: OpencodeClientOptions) {
    this.url = o.url.replace(/\/+$/, "")
    this.#auth = "Basic " + Buffer.from(`opencode:${o.password}`).toString("base64")
    this.#egress = o.egress
    this.#timeoutMs = o.timeoutMs ?? OPENCODE_REQUEST_TIMEOUT_MS
  }

  /**
   * Una petición; lanza OpencodeError si no es 2xx (401: la contraseña), si se acaba `timeout` (ms, si lo hay) o si
   * `signal` la cancela. `path` ya codificado. `read` lee el cuerpo bajo el mismo tope.
   */
  async #req<T>(method: string, path: string, body: unknown, o: { signal?: AbortSignal; accept?: string; timeout?: number }, read: (res: Response) => Promise<T>): Promise<T> {
    const route = path.split("?")[0]
    const headers: Record<string, string> = { authorization: this.#auth, accept: o.accept ?? "application/json" }
    if (body !== undefined) headers["content-type"] = "application/json"
    const timer = o.timeout !== undefined ? AbortSignal.timeout(o.timeout) : undefined
    const signals = [o.signal, timer].filter((s): s is AbortSignal => s !== undefined)
    const signal = signals.length > 1 ? AbortSignal.any(signals) : signals[0]
    const init: RequestInit = { method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}), ...(signal ? { signal } : {}) }
    try {
      const res = await this.#egress(this.url + path, init)
      if (res.ok) return await read(res)
      const text = await res.text().catch(() => "")
      if (res.status === 401) throw new OpencodeError(`opencode refused the request (401): wrong password for ${method} ${route}`, 401)
      const msg = text.replace(/\s+/g, " ").trim()
      throw new OpencodeError(`opencode ${method} ${route} failed: ${res.status}${msg ? ` ${msg.length > MAX_ERROR_BODY ? `${msg.slice(0, MAX_ERROR_BODY)}…` : msg}` : ""}`, res.status)
    } catch (e) {
      if (e instanceof OpencodeError) throw e
      if (o.signal?.aborted) throw new OpencodeError(`opencode ${method} ${route} was cancelled`)
      if (timer?.aborted) throw new OpencodeError(`opencode ${method} ${route} did not answer within ${Math.round(o.timeout! / 100) / 10} s`)
      throw e
    }
  }

  async #json(method: string, path: string, body?: unknown, o: RequestOptions = {}): Promise<unknown> {
    return this.#req(method, path, body, { ...o, timeout: this.#timeoutMs }, async (res) => {
      if (res.status === 204) return null
      const text = await res.text()
      if (!text) return null
      try {
        return JSON.parse(text)
      } catch {
        throw new OpencodeError(`opencode ${method} ${path.split("?")[0]} answered something that is not JSON`, res.status)
      }
    })
  }

  /** `GET /api/info`: la versión (chimp fija 2.5.1). */
  async info(o: RequestOptions = {}): Promise<OpencodeInfo> {
    const j = (await this.#json("GET", "/api/info", undefined, o)) as OpencodeInfo | null
    if (!j || typeof j.version !== "string") throw new OpencodeError("opencode /api/info has no version")
    return j
  }

  /** `GET /api/model?location[directory]=…`: vacío los primeros ~1–1.5 s (hasta models-dev.refreshed). */
  async models(directory: string, o: RequestOptions = {}): Promise<OpencodeModel[]> {
    const j = (await this.#json("GET", `/api/model?${encodeURIComponent("location[directory]")}=${encodeURIComponent(directory)}`, undefined, o)) as { data?: unknown } | null
    const data = Array.isArray(j?.data) ? j.data : []
    return data.filter((m): m is OpencodeModel => m !== null && typeof m === "object" && typeof (m as OpencodeModel).id === "string" && typeof (m as OpencodeModel).providerID === "string")
  }

  /** `POST /api/session`: el id de la sesión nueva (ses_…). */
  async createSession(o: CreateSessionOptions): Promise<string> {
    const body = {
      title: o.title ?? "chimp",
      model: parseModelRef(o.model),
      location: { directory: o.directory },
      ...(o.metadata ? { metadata: o.metadata } : {}),
      ...(o.permissions ? { permissions: o.permissions.map((r) => ({ action: r.action, resource: r.resource, effect: r.effect })) } : {}),
    }
    const j = rec(await this.#json("POST", "/api/session", body))
    const id = j.id ?? rec(j.data).id
    if (typeof id !== "string") throw new OpencodeError("opencode created a session without an id")
    return id
  }

  /** `POST /api/session/{id}/prompt` con `{id: "msg_…", text}`: contesta al ADMITIRLO (~140 ms); devuelve el id del mensaje. */
  async prompt(sessionID: string, text: string): Promise<string> {
    const id = `msg_${randomBytes(12).toString("hex")}`
    await this.#json("POST", `/api/session/${encodeURIComponent(sessionID)}/prompt`, { id, text })
    return id
  }

  /**
   * El SSE global `GET /api/event`. La promesa se cumple cuando el servidor ya contestó (la suscripción está viva: lo que
   * pase después del prompt llega); después se itera. Abortar `signal` termina la iteración sin error; si el servidor
   * cierra el stream (o manda un evento de más de MAX_SSE_EVENT) sin ese aborto, la iteración lanza OpencodeError: quien
   * espera el fin de una tarea nunca lo toma por un fin normal. Los eventos que no son JSON con `type` se saltan.
   */
  async events(signal?: AbortSignal): Promise<AsyncGenerator<OpencodeEvent>> {
    const res = await this.#req("GET", "/api/event", undefined, { accept: "text/event-stream", ...(signal ? { signal } : {}) }, async (r) => r)
    if (!res.body) throw new OpencodeError("opencode /api/event has no body")
    const body = res.body
    return (async function* () {
      try {
        // sseData: CRLF/CR, comentarios, varias líneas data: y un tope por evento (MAX_SSE_EVENT)
        for await (const d of sseData(body)) {
          let e: unknown
          try {
            e = JSON.parse(d)
          } catch {
            continue
          }
          if (e !== null && typeof e === "object" && !Array.isArray(e) && typeof (e as OpencodeEvent).type === "string") yield e as OpencodeEvent
        }
      } catch (err) {
        if (signal?.aborted) return
        throw err instanceof OpencodeError ? err : new OpencodeError(`the opencode event stream failed: ${(err as Error).message}`)
      }
      if (signal?.aborted) return
      throw new OpencodeError("the opencode event stream closed before the task ended")
    })()
  }

  /** `POST /api/session/{sid}/permission/{per}/reply` (204). `message` va con reject (el modelo lo recibe). */
  async replyPermission(sessionID: string, requestID: string, decision: PermissionDecision, message?: string): Promise<void> {
    await this.#json("POST", `/api/session/${encodeURIComponent(sessionID)}/permission/${encodeURIComponent(requestID)}/reply`, { decision, ...(message !== undefined ? { message } : {}) })
  }

  /** `POST /api/session/{id}/interrupt`: true si había una ejecución corriendo. */
  async interrupt(sessionID: string): Promise<boolean> {
    const j = rec(await this.#json("POST", `/api/session/${encodeURIComponent(sessionID)}/interrupt`))
    return j.interrupted === true
  }

  /** El texto del último mensaje del asistente que tenga texto (`GET …/message?order=desc&limit=20`), o "". */
  async lastAssistantText(sessionID: string): Promise<string> {
    const j = rec(await this.#json("GET", `/api/session/${encodeURIComponent(sessionID)}/message?order=desc&limit=20`))
    for (const m of Array.isArray(j.data) ? j.data : []) {
      const r = rec(m)
      if (r.type !== "assistant") continue
      const text = (Array.isArray(r.content) ? r.content : [])
        .map((p) => rec(p))
        .filter((p) => p.type === "text" && typeof p.text === "string")
        .map((p) => p.text as string)
        .join("\n")
        .trim()
      if (text) return text
    }
    return ""
  }

  /** Sin la contraseña (JSON.stringify). */
  toJSON(): { url: string } {
    return { url: this.url }
  }
}

const rec = (x: unknown): Record<string, unknown> => (x !== null && typeof x === "object" && !Array.isArray(x) ? (x as Record<string, unknown>) : {})
