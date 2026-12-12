// El servidor de `chimp serve-api` (spec SP9 §3): un endpoint compatible con OpenAI en 127.0.0.1 con el ruteo de chimp
// detrás, para que opencode (u otra herramienta) use a chimp como proveedor. Solo es un modelo: nunca corre el agente de
// chimp, ni herramientas, ni subagentes (las herramientas las ejecuta el cliente).
//
// Invariantes:
// - Escucha solo en loopback (127.0.0.1 o ::1). Es el segundo archivo de src/ que puede usar Bun.serve
//   (test/architecture.test.ts).
// - `Authorization: Bearer <llave>` obligatorio en todo; la llave vive en ~/.config/chimp/api-key (0600, generada la
//   primera vez) y se compara en tiempo constante. Nunca se imprime ni va a un log.
// - `X-Chimp-Depth` ≥ 1 se rechaza (508): una petición que viene de un opencode lanzado por chimp no vuelve a entrar.
// - Fallback entre modelos solo antes del primer token: la respuesta (status y encabezados) no sale hasta el primer
//   chunk, así que un fallo antes de él es un error HTTP (429 con Retry-After o 503; opencode reintenta); después, el
//   stream se corta con un evento de error y sin [DONE] (nunca se pegan dos respuestas).
// - Si el cliente se va (cierra la conexión o cancela el stream), la petición al proveedor se aborta.
import { createHash, randomBytes, timingSafeEqual } from "node:crypto"
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, writeSync } from "node:fs"
import { dirname } from "node:path"
import type { ImageRef, Usage } from "../core/conversation"
import type { GenFinish, StreamEvent } from "../providers/types"
import { BadRequest, parseChatRequest, ResponseBuilder, type ChatRequest } from "./translate"

/** Puerto por omisión de `chimp serve-api`. */
export const DEFAULT_API_PORT = 4141
/** Los únicos hosts en los que escucha (spec §3: solo loopback). */
export const LOOPBACK_HOSTS = ["127.0.0.1", "::1"]
/** Tope del cuerpo de una petición (imágenes en base64 incluidas). */
export const MAX_BODY_BYTES = 64 * 1024 * 1024

/** Un modelo que publica un backend (`id` sin el prefijo "chimp/"). */
export interface ApiModel {
  id: string
  /** Ventana real del modelo con el que empieza (tokens). */
  context: number
  maxOutput: number
  tools: boolean
  vision: boolean
}

export interface ApiOutcome {
  finish: GenFinish
  usage?: Usage
  /** "proveedor:modelo" que contestó (encabezado x-chimp-route). */
  route?: string
}

/** Un fallo para el cliente: status HTTP, mensaje (sin llaves) y, para 429, en cuántos segundos reintentar. */
export class ApiFailure extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly o: { code?: string; type?: string; retryAfterS?: number } = {},
  ) {
    super(message)
  }
}

export interface ApiBackend {
  models(): ApiModel[]
  /** Genera la respuesta: cada evento del modelo a `onEvent`; `onRoute` con cada modelo que se prueba. Un fallo, como
   * ApiFailure (los demás errores son 500). */
  complete(req: ChatRequest, onEvent: (e: StreamEvent) => void, signal: AbortSignal, onRoute?: (ref: string) => void): Promise<ApiOutcome>
}

export interface ApiServerOptions {
  host: string
  /** 0 = uno libre (pruebas). */
  port: number
  key: string
  backends: ApiBackend[]
  /** Guarda una imagen `data:` de una petición (images.ts storeImage). */
  saveImage: (bytes: Uint8Array) => ImageRef
  /** Una línea por petición o error (sin contenido de la conversación ni la llave). */
  log?: (line: string) => void
}

export interface ApiServer {
  url: string
  port: number
  stop(): void
}

/** La llave de la API: ~/.config/chimp/api-key. */
export interface LoadedKey {
  key: string
  created: boolean
}

const KEY_RE = /^[A-Za-z0-9_-]{32,256}$/

/**
 * La llave de la API: la de `path` si existe (archivo regular propio, sin enlace, 0600 o más cerrado y con una llave
 * válida) o una nueva ("chimp-" + 32 bytes aleatorios) escrita con O_EXCL y 0600. Un archivo que no cumple es un error
 * (nunca se reescribe solo: puede ser de otro).
 */
export function loadOrCreateApiKey(path: string): LoadedKey {
  let st
  try {
    st = lstatSync(path)
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw new Error(`cannot read ${path}: ${(e as NodeJS.ErrnoException).code}`)
  }
  if (st) {
    if (st.isSymbolicLink() || !st.isFile()) throw new Error(`${path} must be a regular file (not a link)`)
    if (typeof process.getuid === "function" && st.uid !== process.getuid()) throw new Error(`${path} belongs to another user`)
    if ((st.mode & 0o077) !== 0) throw new Error(`${path} is readable by others (mode ${(st.mode & 0o777).toString(8)}); run chmod 600 ${path}`)
    const key = readFileSync(path, "utf8").trim()
    if (!KEY_RE.test(key)) throw new Error(`${path} does not hold a valid key (32 to 256 letters, digits, "-" or "_"); delete it to get a new one`)
    return { key, created: false }
  }
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  const key = `chimp-${randomBytes(32).toString("base64url")}`
  const fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0), 0o600)
  try {
    if ((fstatSync(fd).mode & 0o077) !== 0) throw new Error(`${path}: could not create it with mode 600`)
    writeSync(fd, `${key}\n`)
  } finally {
    closeSync(fd)
  }
  return { key, created: true }
}

/** ¿El encabezado Authorization trae la llave? En tiempo constante (se comparan los sha256). */
export function authorized(header: string | null, key: string): boolean {
  const m = header ? /^Bearer\s+(\S+)\s*$/i.exec(header) : null
  if (!m) return false
  const h = (s: string) => createHash("sha256").update(s).digest()
  return timingSafeEqual(h(m[1]!), h(key))
}

/** Un error en la forma de OpenAI. */
function errorResponse(status: number, message: string, o: { code?: string; type?: string; retryAfterS?: number } = {}): Response {
  const type = o.type ?? (status === 401 ? "authentication_error" : status === 429 ? "rate_limit_error" : status < 500 ? "invalid_request_error" : "server_error")
  const headers: Record<string, string> = {}
  if (o.retryAfterS !== undefined) headers["retry-after"] = String(o.retryAfterS)
  return Response.json({ error: { message, type, code: o.code ?? null } }, { status, headers })
}

/** Uso estimado cuando el proveedor no lo dio (≈ 3 caracteres por token). */
const estimateUsage = (req: ChatRequest, outChars: number): Usage => ({
  prompt: Math.ceil((req.system.length + JSON.stringify(req.messages).length + JSON.stringify(req.tools).length) / 3),
  completion: Math.ceil(outChars / 3),
})

/** Cómo terminó un backend. */
type Settled = { ok: true; v: ApiOutcome } | { ok: false; e: unknown }

const enc = new TextEncoder()
const sse = (o: unknown) => enc.encode(`data: ${JSON.stringify(o)}\n\n`)

/** El id publicado de un modelo. */
const published = (id: string) => `chimp/${id}`

export function startApiServer(o: ApiServerOptions): ApiServer {
  if (!LOOPBACK_HOSTS.includes(o.host)) throw new Error(`serve-api listens only on loopback (${LOOPBACK_HOSTS.join(" or ")}), not ${o.host}`)
  const log = (line: string) => {
    try {
      o.log?.(line)
    } catch {
      // sin log
    }
  }
  const backendFor = (id: string) => o.backends.find((b) => b.models().some((m) => m.id === id))

  const models = () => {
    const created = Math.floor(Date.now() / 1000)
    const data = o.backends.flatMap((b) =>
      b.models().map((m) => ({
        id: published(m.id),
        object: "model",
        created,
        owned_by: "chimp",
        context_length: m.context,
        max_output_tokens: m.maxOutput,
        capabilities: { tools: m.tools, vision: m.vision },
      })),
    )
    return Response.json({ object: "list", data })
  }

  async function chat(r: Request): Promise<Response> {
    let body: unknown
    try {
      body = await r.json()
    } catch {
      return errorResponse(400, "the body is not valid JSON")
    }
    let req: ChatRequest
    try {
      req = parseChatRequest(body, { saveImage: o.saveImage })
    } catch (e) {
      if (e instanceof BadRequest) return errorResponse(400, e.message, e.param ? { code: "invalid_request" } : {})
      throw e
    }
    const backend = backendFor(req.model)
    if (!backend) return errorResponse(404, `unknown model "${req.model}" (GET /v1/models lists them)`, { code: "model_not_found" })
    const t0 = Date.now()
    const ac = new AbortController()
    const onGone = () => ac.abort(new Error("client gone"))
    r.signal.addEventListener("abort", onGone, { once: true })
    const b = new ResponseBuilder(published(req.model))
    const queue: Uint8Array[] = []
    let wake: (() => void) | null = null
    const poke = () => {
      const w = wake
      wake = null
      w?.()
    }
    let firstDone!: () => void
    const first = new Promise<void>((res) => (firstDone = res))
    let route: string | undefined
    // cómo terminó el backend (en un objeto: una asignación dentro de un callback no estrecha el tipo)
    const end: { s: Settled | null } = { s: null }
    const run = backend
      .complete(
        req,
        (e) => {
          const chunks = b.push(e)
          if (!chunks.length) return
          for (const c of chunks) queue.push(sse(c))
          firstDone()
          poke()
        },
        ac.signal,
        (ref) => (route = ref),
      )
      .then(
        (v) => {
          end.s = { ok: true, v }
        },
        (e: unknown) => {
          end.s = { ok: false, e }
        },
      )
      .finally(() => {
        firstDone()
        poke()
      })
    const failure = (e: unknown): { status: number; message: string; o: ApiFailure["o"] } => {
      if (e instanceof ApiFailure) return { status: e.status, message: e.message, o: e.o }
      log(`serve-api: internal error: ${e instanceof Error ? e.message : String(e)}`)
      return { status: 500, message: "internal error in chimp serve-api", o: {} }
    }
    const done = (status: string) => log(`serve-api: ${published(req.model)} ${route ?? "-"} ${status} ${Date.now() - t0} ms`)
    const headers = () => ({ ...(route ? { "x-chimp-route": route } : {}) })

    if (!req.stream) {
      await run
      r.signal.removeEventListener("abort", onGone)
      const s = end.s!
      if (!s.ok) {
        const f = failure(s.e)
        done(String(f.status))
        return errorResponse(f.status, f.message, f.o)
      }
      done("200")
      return Response.json(b.message(s.v.finish, s.v.usage ?? estimateUsage(req, b.outputChars)), { headers: headers() })
    }
    // stream: nada sale hasta el primer chunk (o el fin); un fallo antes de él es un error HTTP
    await first
    const early = end.s
    if (queue.length === 0 && early && !early.ok) {
      r.signal.removeEventListener("abort", onGone)
      const f = failure(early.e)
      done(String(f.status))
      return errorResponse(f.status, f.message, f.o)
    }
    const stream = new ReadableStream<Uint8Array>({
      async pull(ctrl) {
        for (;;) {
          if (queue.length) {
            ctrl.enqueue(queue.shift()!)
            return
          }
          const s = end.s
          if (s) {
            r.signal.removeEventListener("abort", onGone)
            if (s.ok) {
              for (const c of b.end(s.v.finish, s.v.usage ?? estimateUsage(req, b.outputChars), req.includeUsage)) ctrl.enqueue(sse(c))
              ctrl.enqueue(enc.encode("data: [DONE]\n\n"))
              done("200")
            } else {
              // a media respuesta: un evento de error y sin [DONE] (el cliente lo toma como respuesta incompleta)
              const f = failure(s.e)
              ctrl.enqueue(sse({ error: { message: f.message, type: f.status === 429 ? "rate_limit_error" : "server_error", code: f.status } }))
              done(`${f.status} mid-stream`)
            }
            ctrl.close()
            return
          }
          await new Promise<void>((res) => (wake = res))
        }
      },
      cancel() {
        ac.abort(new Error("client gone"))
      },
    })
    return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream", "cache-control": "no-cache", ...headers() } })
  }

  const server = Bun.serve({
    hostname: o.host,
    port: o.port,
    maxRequestBodySize: MAX_BODY_BYTES,
    // una respuesta larga puede tardar en empezar (cola del proveedor, razonamiento): sin tope de inactividad
    idleTimeout: 0,
    async fetch(r) {
      const url = new URL(r.url)
      if (!authorized(r.headers.get("authorization"), o.key)) return errorResponse(401, "missing or wrong API key (Authorization: Bearer <key from ~/.config/chimp/api-key>)")
      const depth = Number(r.headers.get("x-chimp-depth") ?? "0")
      if (!Number.isFinite(depth) || depth >= 1) return errorResponse(508, "loop detected: this request comes from an agent that chimp launched (X-Chimp-Depth)", { code: "loop_detected" })
      try {
        if (r.method === "GET" && url.pathname === "/v1/models") return models()
        if (r.method === "POST" && url.pathname === "/v1/chat/completions") return await chat(r)
        return errorResponse(404, `no route ${r.method} ${url.pathname} (GET /v1/models, POST /v1/chat/completions)`)
      } catch (e) {
        log(`serve-api: internal error: ${e instanceof Error ? e.message : String(e)}`)
        return errorResponse(500, "internal error in chimp serve-api")
      }
    },
  })
  const host = o.host.includes(":") ? `[${o.host}]` : o.host
  return { url: `http://${host}:${server.port}/v1`, port: server.port!, stop: () => server.stop(true) }
}
