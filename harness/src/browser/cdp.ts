// Cliente mínimo del Chrome DevTools Protocol por pipe (spec SP5 §13.2, SP8 §94): el navegador se lanza con
// --remote-debugging-pipe y habla por dos descriptores heredados, el 3 (lee los comandos) y el 4 (escribe respuestas y
// eventos), con mensajes JSON terminados en NUL. Sin puerto de DevTools: ningún otro proceso local (un bash del sandbox
// con red, por ejemplo) puede conectarse al navegador para leer file:// o descargar donde quiera.
import { closeSync } from "node:fs"
import type { FileSink } from "bun"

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

type Pending = { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }
type Listener = (params: any, sessionId?: string) => void

/** Cierra un descriptor propio una sola vez (cerrar dos veces podría cerrar otro que reusó el número). */
const closeFd = (fd: number) => {
  try {
    closeSync(fd)
  } catch {
    // ya cerrado
  }
}

export class CdpClient {
  private next = 0
  private pending = new Map<number, Pending>()
  private listeners = new Map<string, Set<Listener>>()
  private readonly sink: FileSink
  private readonly reader: ReadableStreamDefaultReader<Uint8Array>
  private fdsOpen = true
  closed = false

  private constructor(
    private readonly writeFd: number,
    private readonly readFd: number,
    private timeoutMs: number,
  ) {
    this.sink = Bun.file(writeFd).writer()
    this.reader = (Bun.file(readFd).stream() as ReadableStream<Uint8Array>).getReader()
    void this.readLoop()
  }

  /**
   * El cliente sobre los extremos del padre de los descriptores 3 y 4 del navegador (Bun.spawn con
   * `stdio: [..., "pipe", "pipe"]`, `proc.stdio[3]` y `proc.stdio[4]`): escribe en `write` y lee de `read`. Los dos pasan a
   * ser de este cliente, que los cierra en close() o cuando el navegador cierra su lado.
   */
  static overPipe(fds: { write: number; read: number }, o: { timeoutMs?: number } = {}): CdpClient {
    if (!Number.isInteger(fds.write) || !Number.isInteger(fds.read) || fds.write < 0 || fds.read < 0) throw new Error("the browser pipe is missing")
    return new CdpClient(fds.write, fds.read, o.timeoutMs ?? 30_000)
  }

  /** Lee mensajes terminados en NUL hasta que el navegador cierra su lado (o close()). */
  private async readLoop() {
    const dec = new TextDecoder()
    // lo que llegó sin NUL todavía, en trozos (una captura de 5 MB llega en muchos; no se vuelve a recorrer lo ya visto)
    let parts: string[] = []
    let size = 0
    try {
      for (;;) {
        const { value, done } = await this.reader.read()
        if (done || this.closed) break
        let text = dec.decode(value, { stream: true })
        for (let i = text.indexOf("\0"); i >= 0; i = text.indexOf("\0")) {
          parts.push(text.slice(0, i))
          const msg = parts.join("")
          parts = []
          size = 0
          text = text.slice(i + 1)
          this.onMessage(msg)
          if (this.closed) return
        }
        parts.push(text)
        size += text.length
        if (size > MAX_MESSAGE_BYTES) {
          this.close()
          return
        }
      }
    } catch {
      // el pipe se rompió
    }
    this.shutdown(new Error("the browser connection closed"))
    this.closeFds()
  }

  private onMessage(data: string) {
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
    // JSON.stringify escapa los caracteres de control: un NUL nunca aparece dentro de un mensaje
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`${method} timed out`))
      }, this.timeoutMs)
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject, timer })
      const broken = () => this.close(new Error("the browser connection closed"))
      try {
        const w = this.sink.write(payload + "\0")
        if (w instanceof Promise) w.catch(broken)
        const f = this.sink.flush()
        if (f instanceof Promise) f.catch(broken)
      } catch {
        broken()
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

  private closeFds() {
    if (!this.fdsOpen) return
    this.fdsOpen = false
    // cerrar el lado de escritura le da EOF al navegador en su descriptor 3; el FileSink tiene su propia copia del
    // descriptor, que solo suelta con end()
    try {
      const r = this.sink.end()
      if (r instanceof Promise) r.catch(() => {})
    } catch {
      // el pipe ya estaba roto
    }
    closeFd(this.writeFd)
    closeFd(this.readFd)
  }

  close(e: Error = new Error("closed")): void {
    this.shutdown(e)
    // la lectura pendiente termina (done) antes de cerrar su descriptor
    this.reader.cancel().then(
      () => this.closeFds(),
      () => this.closeFds(),
    )
  }
}
