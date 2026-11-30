// Cliente del motor: lanza `asm-moe --serve` (o el motor falso), espera READY y serializa los
// comandos. Un comando a la vez: así SIGINT siempre interrumpe el GEN/FEED en curso.
//
// Una línea mal formada del motor (`protocolError` del parser) es un fallo fatal: el flujo ya no es
// confiable, así que se rechaza el comando en curso con `EngineProtocolError`, se mata el proceso,
// el cliente queda muerto (`alive` = false) y se avisa a los `onCrash`.
import type { Subprocess } from "bun"
import {
  EventParser,
  encodeDump,
  encodeFeed,
  encodeGen,
  encodeInfo,
  encodeQuit,
  encodeReset,
  encodeTokenize,
  encodeTrunc,
  type EndReason,
  type EngineEvent,
  type GenParams,
} from "./protocol"

export interface EngineOptions {
  command: string[]
  cwd?: string
  onStderr?: (line: string) => void
}

export interface ReadyInfo {
  ctx: number
  vocab: number
  threads: number
  fields: Record<string, string>
}

export interface GenToken {
  id: number
  text: string
}

export interface GenResult {
  reason: EndReason
  tokens: number
  pos: number
  ms: number
  ids: number[]
  text: string
}

export class EngineError extends Error {
  constructor(
    readonly code: string,
    readonly args: string[],
  ) {
    super(`ERR ${code}${args.length ? " " + args.join(" ") : ""}`)
  }
}

export class EngineCrashed extends Error {
  constructor(
    readonly exitCode: number | null,
    readonly stderrTail: string[],
    message?: string,
  ) {
    super(message ?? `engine exited (code ${exitCode ?? "?"})${stderrTail.length ? ": " + stderrTail.at(-1) : ""}`)
  }
}

/** El motor mandó una línea que rompe el protocolo; el cliente se declara muerto. */
export class EngineProtocolError extends EngineCrashed {
  constructor(
    readonly reason: string,
    readonly line: string,
    stderrTail: string[],
  ) {
    super(null, stderrTail, `engine protocol error: ${reason}${line ? ` (line: ${line})` : ""}`)
  }
}

type Handler = (ev: EngineEvent) => boolean // true = el comando terminó

interface Pending {
  kind: string
  handler: Handler
  reject: (e: Error) => void
}

export class EngineClient {
  readonly specialText = new Map<number, string>()
  pos = 0
  private current: Pending | null = null
  private chain: Promise<unknown> = Promise.resolve()
  private stderrTail: string[] = []
  private exitListeners: ((e: EngineCrashed) => void)[] = []
  private _alive = true
  private quitting = false
  private fatal: EngineCrashed | null = null

  private constructor(
    private proc: Subprocess<"pipe", "pipe", "pipe">,
    readonly ready: ReadyInfo,
  ) {}

  get alive() {
    return this._alive
  }
  get busyKind(): string | null {
    return this.current?.kind ?? null
  }

  static start(opts: EngineOptions): Promise<EngineClient> {
    const proc = Bun.spawn(opts.command, { cwd: opts.cwd, stdin: "pipe", stdout: "pipe", stderr: "pipe" })
    const tail: string[] = []
    let client: EngineClient | null = null
    return new Promise<EngineClient>((resolve, reject) => {
      let settled = false
      const parser = new EventParser()
      readLines(proc.stderr, (line) => {
        tail.push(line)
        if (tail.length > 20) tail.shift()
        opts.onStderr?.(line)
      })
      ;(async () => {
        const reader = proc.stdout.getReader()
        for (;;) {
          const r = await reader.read()
          if (r.done) break
          for (const ev of parser.push(r.value)) {
            if (ev.type === "protocolError") {
              const err = new EngineProtocolError(ev.reason, ev.line, [...tail])
              if (client) client.fail(err)
              else if (!settled) {
                settled = true
                proc.kill("SIGKILL")
                reject(err)
              }
              return
            }
            if (!client) {
              if (ev.type === "ready") {
                const f = ev.fields
                client = new EngineClient(proc, {
                  ctx: Number(f.ctx ?? 0),
                  vocab: Number(f.vocab ?? 0),
                  threads: Number(f.threads ?? 0),
                  fields: f,
                })
                client.stderrTail = tail
                settled = true
                resolve(client)
              }
              continue
            }
            client.dispatch(ev)
          }
        }
      })().catch(() => {
        // un fallo al leer stdout se reporta por la salida del proceso
      })
      proc.exited.then((code) => {
        const err = new EngineCrashed(code, [...tail])
        if (!settled) {
          settled = true
          reject(err)
        }
        client?.onExit(err)
      })
    })
  }

  onCrash(cb: (e: EngineCrashed) => void): void {
    this.exitListeners.push(cb)
  }

  private onExit(err: EngineCrashed) {
    if (this.fatal) return // ya se declaró muerto por un error de protocolo
    this._alive = false
    this.current?.reject(err)
    this.current = null
    if (!this.quitting) for (const cb of this.exitListeners) cb(err)
  }

  /** Error fatal de protocolo: rechaza lo pendiente, mata el proceso y avisa. */
  private fail(err: EngineCrashed) {
    if (this.fatal) return
    this.fatal = err
    this._alive = false
    const cur = this.current
    this.current = null
    cur?.reject(err)
    this.proc.kill("SIGKILL")
    if (!this.quitting) for (const cb of this.exitListeners) cb(err)
  }

  private dispatch(ev: EngineEvent) {
    const cur = this.current
    if (!cur) return
    if (cur.handler(ev)) this.current = null
  }

  private run<T>(
    kind: string,
    encode: () => Uint8Array,
    make: (resolve: (v: T) => void, reject: (e: Error) => void) => Handler,
  ): Promise<T> {
    const p = this.chain.then(
      () =>
        new Promise<T>((resolve, reject) => {
          if (!this._alive) return reject(this.fatal ?? new EngineCrashed(null, this.stderrTail))
          let bytes: Uint8Array
          try {
            bytes = encode() // los encoders lanzan con parámetros inválidos
          } catch (e) {
            return reject(e as Error)
          }
          this.current = { kind, handler: make(resolve, reject), reject }
          try {
            this.proc.stdin.write(bytes)
            this.proc.stdin.flush()
          } catch (e) {
            this.current = null
            reject(new EngineCrashed(null, this.stderrTail, `engine stdin closed: ${(e as Error).message}`))
          }
        }),
    )
    this.chain = p.catch(() => undefined)
    return p
  }

  feed(text: string): Promise<{ tokens: number; pos: number }> {
    return this.run("feed", () => encodeFeed(text), (resolve, reject) => (ev) => {
      if (ev.type === "fed") {
        this.pos = ev.pos
        resolve({ tokens: ev.tokens, pos: ev.pos })
      } else if (ev.type === "err") reject(new EngineError(ev.code, ev.args))
      else return false
      return true
    })
  }

  gen(params: GenParams, onToken?: (t: GenToken) => void): Promise<GenResult> {
    const decoder = new TextDecoder()
    const ids: number[] = []
    let text = ""
    return this.run("gen", () => encodeGen(params), (resolve, reject) => (ev) => {
      if (ev.type === "tok") {
        ids.push(ev.id)
        const special = this.specialText.get(ev.id)
        const piece = special !== undefined ? special : decoder.decode(ev.bytes, { stream: true })
        text += piece
        onToken?.({ id: ev.id, text: piece })
        return false
      }
      if (ev.type === "end") {
        text += decoder.decode()
        this.pos = ev.pos
        resolve({ reason: ev.reason, tokens: ev.tokens, pos: ev.pos, ms: ev.ms, ids, text })
        return true
      }
      if (ev.type === "err") {
        reject(new EngineError(ev.code, ev.args))
        return true
      }
      return false
    })
  }

  trunc(pos: number): Promise<number> {
    return this.run("trunc", () => encodeTrunc(pos), this.okHandler())
  }

  reset(): Promise<number> {
    return this.run("reset", encodeReset, this.okHandler())
  }

  private okHandler() {
    return (resolve: (v: number) => void, reject: (e: Error) => void): Handler =>
      (ev) => {
        if (ev.type === "ok") {
          this.pos = ev.pos
          resolve(ev.pos)
        } else if (ev.type === "err") reject(new EngineError(ev.code, ev.args))
        else return false
        return true
      }
  }

  tokenize(text: string): Promise<number[]> {
    return this.run("tokenize", () => encodeTokenize(text), (resolve, reject) => (ev) => {
      if (ev.type === "toks") resolve(ev.ids)
      else if (ev.type === "err") reject(new EngineError(ev.code, ev.args))
      else return false
      return true
    })
  }

  info(): Promise<Record<string, string>> {
    return this.run("info", encodeInfo, (resolve, reject) => (ev) => {
      if (ev.type === "info") resolve(ev.fields)
      else if (ev.type === "err") reject(new EngineError(ev.code, ev.args))
      else return false
      return true
    })
  }

  /** Solo el motor falso: el texto de toda la caché. */
  dump(): Promise<string> {
    return this.run("dump", encodeDump, (resolve, reject) => (ev) => {
      if (ev.type === "dump") resolve(ev.text)
      else if (ev.type === "err") reject(new EngineError(ev.code, ev.args))
      else return false
      return true
    })
  }

  /** SIGINT solo si hay un GEN o FEED en curso (fuera de ellos el motor lo ignora). */
  interrupt(): boolean {
    const k = this.current?.kind
    if (k !== "gen" && k !== "feed") return false
    this.proc.kill("SIGINT")
    return true
  }

  async quit(): Promise<void> {
    if (!this._alive) return
    this.quitting = true
    try {
      this.proc.stdin.write(encodeQuit())
      this.proc.stdin.flush()
      this.proc.stdin.end()
    } catch {
      // el proceso ya cerró su entrada
    }
    const t = setTimeout(() => this.proc.kill("SIGKILL"), 3000)
    await this.proc.exited
    clearTimeout(t)
  }

  kill(): void {
    this.quitting = true
    this.proc.kill("SIGKILL")
  }
}

async function readLines(stream: ReadableStream<Uint8Array>, cb: (line: string) => void) {
  const dec = new TextDecoder()
  let buf = ""
  for await (const chunk of stream) {
    buf += dec.decode(chunk, { stream: true })
    let i: number
    while ((i = buf.search(/[\r\n]/)) >= 0) {
      const line = buf.slice(0, i)
      buf = buf.slice(i + 1)
      if (line.trim()) cb(line)
    }
  }
  if (buf.trim()) cb(buf)
}
