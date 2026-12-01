// Cliente mínimo del Chrome DevTools Protocol por WebSocket (spec SP5 §13.2). Es el único archivo de chimp que puede usar
// WebSocket, y solo hacia 127.0.0.1 / ::1 / localhost (lo comprueba antes de conectar, sin DNS propio); la prueba de
// arquitectura lo exige.

/** Tope por mensaje (las capturas de pantalla llegan en base64 y son grandes), en recibir y en enviar. */
export const MAX_MESSAGE_BYTES = 64 * 1024 * 1024

export class CdpError extends Error {
  constructor(
    readonly code: number,
    message: string,
  ) {
    super(message)
    this.name = "CdpError"
  }
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "[::1]", "localhost"])

/**
 * Solo ws:// hacia un literal de loopback (127.0.0.1, [::1] o localhost), sin usuario ni contraseña. Sin resolver nombres:
 * cualquier otro host (incluidos ::ffff:127.0.0.1, 127.0.0.1. o un nombre que resuelva a loopback) se rechaza.
 */
export function assertLoopbackWs(url: string): URL {
  let u: URL
  try {
    u = new URL(url)
  } catch {
    throw new Error("the DevTools endpoint is not a valid URL")
  }
  if (u.protocol !== "ws:" || !LOOPBACK_HOSTS.has(u.hostname)) throw new Error(`the DevTools endpoint must be ws:// on a loopback address (got ${u.protocol}//${u.host})`)
  if (u.username !== "" || u.password !== "") throw new Error("the DevTools endpoint must not carry credentials (loopback only, no userinfo)")
  return u
}

type Pending = { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }
type Listener = (params: any, sessionId?: string) => void

export class CdpClient {
  private next = 0
  private pending = new Map<number, Pending>()
  private listeners = new Map<string, Set<Listener>>()
  closed = false

  private constructor(
    private ws: WebSocket,
    private timeoutMs: number,
  ) {
    ws.onmessage = (ev) => this.onMessage(ev.data)
    ws.onclose = () => this.shutdown(new Error("the browser connection closed"))
    ws.onerror = () => this.shutdown(new Error("the browser connection failed"))
  }

  static async connect(wsUrl: string, o: { timeoutMs?: number } = {}): Promise<CdpClient> {
    const u = assertLoopbackWs(wsUrl)
    return await new Promise<CdpClient>((resolve, reject) => {
      const ws = new WebSocket(u.toString())
      let settled = false
      const fail = (msg: string) => {
        if (settled) return
        settled = true
        clearTimeout(t)
        try {
          ws.close()
        } catch {
          // ya cerrado
        }
        reject(new Error(msg))
      }
      const t = setTimeout(() => fail("the browser did not accept the DevTools connection"), o.timeoutMs ?? 10_000)
      ws.onopen = () => {
        if (settled) return
        settled = true
        clearTimeout(t)
        resolve(new CdpClient(ws, o.timeoutMs ?? 30_000))
      }
      ws.onerror = () => fail("cannot connect to the browser")
      ws.onclose = () => fail("cannot connect to the browser")
    })
  }

  private onMessage(data: unknown) {
    if (typeof data !== "string") return // CDP habla texto; lo binario se ignora
    if (data.length > MAX_MESSAGE_BYTES) {
      this.close()
      return
    }
    let m: { id?: number; result?: unknown; error?: { code: number; message: string }; method?: string; params?: unknown; sessionId?: string }
    try {
      m = JSON.parse(data)
    } catch {
      return
    }
    if (m === null || typeof m !== "object") return
    if (typeof m.id === "number") {
      const p = this.pending.get(m.id)
      if (!p) return
      this.pending.delete(m.id)
      clearTimeout(p.timer)
      if (m.error) p.reject(new CdpError(Number(m.error.code), String(m.error.message)))
      else p.resolve(m.result ?? {})
      return
    }
    if (typeof m.method === "string")
      for (const cb of [...(this.listeners.get(m.method) ?? [])]) {
        try {
          cb(m.params ?? {}, m.sessionId)
        } catch {
          // un oyente que falla no debe tumbar a los demás ni la conexión
        }
      }
  }

  send<T = unknown>(method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<T> {
    if (this.closed) return Promise.reject(new Error("the browser connection is closed"))
    const id = ++this.next
    let payload: string
    try {
      payload = JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) })
    } catch (e) {
      return Promise.reject(new Error(`${method}: cannot serialize the parameters (${(e as Error).message})`))
    }
    if (payload.length > MAX_MESSAGE_BYTES) return Promise.reject(new Error(`${method}: the message is larger than ${MAX_MESSAGE_BYTES} bytes`))
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`${method} timed out`))
      }, this.timeoutMs)
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject, timer })
      try {
        this.ws.send(payload)
      } catch (e) {
        clearTimeout(timer)
        this.pending.delete(id)
        reject(e instanceof Error ? e : new Error(String(e)))
      }
    })
  }

  on(event: string, cb: Listener): () => void {
    let set = this.listeners.get(event)
    if (!set) this.listeners.set(event, (set = new Set()))
    const mine = set
    mine.add(cb)
    return () => {
      mine.delete(cb)
      if (mine.size === 0 && this.listeners.get(event) === mine) this.listeners.delete(event)
    }
  }

  private shutdown(e: Error) {
    if (this.closed) return
    this.closed = true
    const pending = [...this.pending.values()]
    this.pending.clear()
    this.listeners.clear()
    for (const p of pending) {
      clearTimeout(p.timer)
      p.reject(e)
    }
  }

  close(): void {
    this.shutdown(new Error("closed"))
    try {
      this.ws.close()
    } catch {
      // ya cerrado
    }
  }
}
