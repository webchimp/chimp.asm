// Cliente HTTP del servidor de opencode 2.5.1 (SP9 A1; API 2.x, rutas /api/…; formas reales del spike). Todo va por egress
// con el propósito `loopback` (solo a la dirección loopback literal del servidor que chimp arrancó, sin redirecciones) y
// Basic `opencode:<contraseña>` en cada petición, también en el SSE. La contraseña vive en un campo privado: no sale al
// inspeccionar el objeto, ni en JSON, ni en los errores (que solo dicen el método, la ruta y el estado).
import { randomBytes } from "node:crypto"
import type { Egress } from "../net/egress"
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

/** Las reglas de las sesiones de chimp (spec SP9 §2.4): preguntar antes de shell, escribir, salir del proyecto o ir a la web. */
export const OPENCODE_ASK_RULES: readonly PermissionRule[] = Object.freeze([
  { action: "shell", resource: "*", effect: "ask" },
  { action: "edit", resource: "*", effect: "ask" },
  { action: "external_directory", resource: "*", effect: "ask" },
  { action: "webfetch", resource: "*", effect: "ask" },
] as const satisfies readonly PermissionRule[])

export type PermissionDecision = "once" | "always" | "reject"

export interface OpencodeClientOptions {
  /** `http://127.0.0.1:<puerto>` (la línea `{"url":…}` del servidor). */
  url: string
  password: string
  egress: Egress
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
  readonly #egress: Egress

  constructor(o: OpencodeClientOptions) {
    this.url = o.url.replace(/\/+$/, "")
    this.#auth = "Basic " + Buffer.from(`opencode:${o.password}`).toString("base64")
    this.#egress = o.egress
  }

  /** Una petición; lanza OpencodeError si no es 2xx (401: la contraseña). `path` ya codificado. */
  async #req(method: string, path: string, body?: unknown, o: { signal?: AbortSignal; accept?: string } = {}): Promise<Response> {
    const headers: Record<string, string> = { authorization: this.#auth, accept: o.accept ?? "application/json" }
    if (body !== undefined) headers["content-type"] = "application/json"
    const init: RequestInit = { method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}), ...(o.signal ? { signal: o.signal } : {}) }
    const res = await this.#egress({ url: this.url + path, init }, "loopback")
    if (res.ok) return res
    const route = path.split("?")[0]
    const text = await res.text().catch(() => "")
    if (res.status === 401) throw new OpencodeError(`opencode refused the request (401): wrong password for ${method} ${route}`, 401)
    const msg = text.replace(/\s+/g, " ").trim()
    throw new OpencodeError(`opencode ${method} ${route} failed: ${res.status}${msg ? ` ${msg.length > MAX_ERROR_BODY ? `${msg.slice(0, MAX_ERROR_BODY)}…` : msg}` : ""}`, res.status)
  }

  async #json(method: string, path: string, body?: unknown): Promise<unknown> {
    const res = await this.#req(method, path, body)
    if (res.status === 204) return null
    const text = await res.text()
    if (!text) return null
    try {
      return JSON.parse(text)
    } catch {
      throw new OpencodeError(`opencode ${method} ${path.split("?")[0]} answered something that is not JSON`, res.status)
    }
  }

  /** `GET /api/info`: la versión (chimp fija 2.5.1). */
  async info(): Promise<OpencodeInfo> {
    const j = (await this.#json("GET", "/api/info")) as OpencodeInfo | null
    if (!j || typeof j.version !== "string") throw new OpencodeError("opencode /api/info has no version")
    return j
  }

  /** `GET /api/model?location[directory]=…`: vacío los primeros ~1–1.5 s (hasta models-dev.refreshed). */
  async models(directory: string): Promise<OpencodeModel[]> {
    const j = (await this.#json("GET", `/api/model?${encodeURIComponent("location[directory]")}=${encodeURIComponent(directory)}`)) as { data?: unknown } | null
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
   * pase después del prompt llega); después se itera. Abortar `signal` termina la iteración sin error. Los eventos que no
   * son JSON con `type` se saltan.
   */
  async events(signal?: AbortSignal): Promise<AsyncGenerator<OpencodeEvent>> {
    const res = await this.#req("GET", "/api/event", undefined, { accept: "text/event-stream", ...(signal ? { signal } : {}) })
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
        throw err
      }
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
