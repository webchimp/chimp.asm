// Cliente del motor: lanza `asm-moe --serve` (o el motor falso), espera READY y serializa los
// comandos. Un comando a la vez: así SIGINT siempre interrumpe el GEN/FEED en curso.
//
// Política de errores:
// - Una línea mal formada del motor (`protocolError` del parser), un READY sin ctx/vocab, un evento
//   que llega sin comando en curso (desincronía), una falla del lector de stdout o un error de
//   escritura en stdin son FATALES: se rechaza el comando en curso, se mata el proceso, el cliente
//   queda muerto (`alive` = false) y se avisa a los `onCrash`.
// - Un callback de usuario que lanza (`onToken`) NO es fatal: el motor sigue sano, así que se pide
//   SIGINT para acabar el GEN pronto, se siguen leyendo eventos hasta el END (la caché y `pos` quedan
//   consistentes) y entonces el GEN rechaza con el error del usuario. Los comandos siguientes funcionan.
// - `interrupt()` sobre un GEN/FEED en curso (antes o después de escribirse) manda SIGINT y lo reintenta
//   cada 25 ms: el motor real solo levanta una bandera y FEED/GEN la limpian al arrancar, así que un
//   SIGINT que llega antes se pierde. GEN deja de reenviar al primer TOK posterior a la petición (la
//   bandera ya se limpió); FEED reenvía hasta FED/ERR. Si la petición llega antes de escribir el
//   comando, se anota y el SIGINT sale en cuanto va en camino.
import type { Subprocess } from "bun"
import { childScrubNames, inheritEnv } from "../secrets"
import {
  EventParser,
  encodeDump,
  encodeDumpIds,
  encodeFeed,
  encodeGen,
  encodeInfo,
  encodeLoad,
  encodeMFeed,
  encodeMTokenize,
  encodeQuit,
  encodeReset,
  encodeSave,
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
  /** Si el motor no manda READY en este tiempo se mata y `start()` rechaza. */
  timeoutMs?: number
  /** Al abortar antes de READY se mata el proceso y `start()` rechaza. */
  signal?: AbortSignal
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
  /** true: bytes UTF-8 pendientes que el decodificador soltó al END (id = el último token). */
  flush?: boolean
}

export interface GenResult {
  reason: EndReason
  tokens: number
  pos: number
  ms: number
  ids: number[]
  /** El texto de cada id (mismo largo que `ids`; un especial conocido da su texto de `specialText`). Un
   * carácter UTF-8 partido entre tokens queda en la pieza del token que lo completa; el vaciado final del
   * decodificador se suma a la última pieza. `pieces.join("") === text`. */
  pieces: string[]
  text: string
  /** ends[i]: tras el id i el decodificador no guarda bytes de un carácter partido (cortar ahí no parte un carácter UTF-8).
   * Opcional: quien arma un GenResult sin él (pruebas) deja que el agente lo deduzca de las piezas. */
  ends?: boolean[]
  /** Lo que soltó el decodificador al END (un carácter partido, como U+FFFD), ya sumado a la última pieza. */
  flush?: string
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
    /** La señal que terminó el proceso (p. ej. "SIGKILL"), si la hubo. */
    readonly signal: string | null = null,
  ) {
    const how = signal ? ` (signal ${signal})` : exitCode !== null ? ` (code ${exitCode})` : ""
    super(message ?? `engine exited${how}${stderrTail.length ? ": " + stderrTail.at(-1) : ""}`)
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

interface Slot {
  kind: string
  sent: boolean
  intr: boolean
  timer: ReturnType<typeof setInterval> | null
}

interface Pending {
  slot: Slot
  handler: Handler
  reject: (e: Error) => void
}

const RESEND_MS = 25

/** Bytes UTF-8 de una unidad UTF-16 de código `c` (cada mitad de un par sustituto: 2). */
export const utf8UnitBytes = (c: number): number => (c < 0x80 ? 1 : c < 0x800 ? 2 : c >= 0xd800 && c <= 0xdfff ? 2 : 3)

/** Bytes UTF-8 de un texto (un par sustituto: 4). */
function utf8Len(s: string): number {
  let n = 0
  for (let i = 0; i < s.length; i++) n += utf8UnitBytes(s.charCodeAt(i))
  return n
}

function asError(e: unknown): Error {
  return e instanceof Error ? e : new Error(String(e))
}

export class EngineClient {
  readonly specialText = new Map<number, string>()
  pos = 0
  private current: Pending | null = null
  private outstanding: Slot[] = [] // comandos pedidos y no terminados, en orden (el 0 es el que corre)
  private chain: Promise<unknown> = Promise.resolve()
  private stderrTail: string[] = []
  private exitListeners: ((e: EngineCrashed) => void)[] = []
  private _alive = true
  private quitting = false
  private fatal: EngineCrashed | null = null
  /** Cómo salió el proceso: los comandos pedidos después reciben este error (con su código o señal). */
  private exitErr: EngineCrashed | null = null

  private constructor(
    private proc: Subprocess<"pipe", "pipe", "pipe">,
    readonly ready: ReadyInfo,
  ) {}

  get alive() {
    return this._alive
  }
  get busyKind(): string | null {
    return this.current?.slot.kind ?? null
  }

  static async start(opts: EngineOptions): Promise<EngineClient> {
    // Entorno explícito: con el de omisión, Bun (1.4.5) le pasa al hijo una variable del entorno ORIGINAL aunque se haya
    // borrado de process.env (main.tsx borra las llaves y CLOUDFLARE_API_TOKEN); inheritEnv copia process.env sin ellas.
    const env = inheritEnv(childScrubNames({}))
    const proc = Bun.spawn(opts.command, { cwd: opts.cwd, env: env, stdin: "pipe", stdout: "pipe", stderr: "pipe" }) // ENOENT -> rechazo
    const tail: string[] = []
    let client: EngineClient | null = null
    return new Promise<EngineClient>((resolve, reject) => {
      let settled = false
      let timer: ReturnType<typeof setTimeout> | null = null
      const onAbort = () => abort(new EngineCrashed(null, [...tail], "engine start aborted"))
      const cleanup = () => {
        if (timer) clearTimeout(timer)
        opts.signal?.removeEventListener("abort", onAbort)
      }
      const abort = (err: EngineCrashed) => {
        if (settled) return
        settled = true
        cleanup()
        proc.kill("SIGKILL")
        reject(err)
      }
      if (opts.signal?.aborted) return onAbort()
      opts.signal?.addEventListener("abort", onAbort, { once: true })
      if (opts.timeoutMs && opts.timeoutMs > 0)
        timer = setTimeout(
          () => abort(new EngineCrashed(null, [...tail], `engine not ready after ${opts.timeoutMs} ms`)),
          opts.timeoutMs,
        )

      const parser = new EventParser()
      const stderrDone = readLines(proc.stderr, (line) => {
        tail.push(line)
        if (tail.length > 20) tail.shift()
        try {
          opts.onStderr?.(line)
        } catch {
          // el callback de diagnóstico no debe tumbar al lector
        }
      }).catch(() => {})
      const stdoutDone = (async () => {
        const reader = proc.stdout.getReader()
        for (;;) {
          const r = await reader.read()
          if (r.done) break
          for (const ev of parser.push(r.value)) {
            if (ev.type === "protocolError") {
              const err = new EngineProtocolError(ev.reason, ev.line, [...tail])
              if (client) client.fail(err)
              else abort(err)
              return
            }
            if (!client) {
              if (ev.type === "ready") {
                const f = ev.fields
                const ctx = Number(f.ctx)
                const vocab = Number(f.vocab)
                if (!Number.isSafeInteger(ctx) || ctx <= 0 || !Number.isSafeInteger(vocab) || vocab <= 0) {
                  abort(new EngineProtocolError("READY without valid ctx and vocab", JSON.stringify(f).slice(0, 200), [...tail]))
                  return
                }
                if (settled) return
                client = new EngineClient(proc, { ctx, vocab, threads: Number(f.threads ?? 0), fields: f })
                client.stderrTail = tail
                settled = true
                cleanup()
                resolve(client)
              }
              continue
            }
            client.dispatch(ev)
          }
        }
      })().catch((e) => {
        const err = new EngineCrashed(null, [...tail], `engine stdout reader failed: ${asError(e).message}`)
        if (client) client.fail(err)
        else abort(err)
      })
      proc.exited.then(async (code) => {
        // dejar drenar las tuberías: el END/ERR final y el stderr pueden llegar después del exit
        await Promise.race([Promise.all([stdoutDone, stderrDone]), Bun.sleep(300)])
        const sig = proc.signalCode
        const err = new EngineCrashed(code, [...tail], undefined, sig === null || sig === undefined ? null : String(sig))
        if (!settled) {
          settled = true
          cleanup()
          reject(err)
        }
        client?.onExit(err)
      })
    })
  }

  onCrash(cb: (e: EngineCrashed) => void): void {
    this.exitListeners.push(cb)
  }

  private notifyCrash(err: EngineCrashed) {
    if (this.quitting) return
    for (const cb of this.exitListeners) {
      try {
        cb(err)
      } catch {
        // un listener roto no debe impedir avisar a los demás
      }
    }
  }

  private onExit(err: EngineCrashed) {
    if (this.fatal) return // ya se declaró muerto por un error fatal
    this.exitErr = err
    this._alive = false
    const cur = this.current
    this.current = null
    cur?.reject(err)
    this.notifyCrash(err)
  }

  /** Error fatal: rechaza lo pendiente, mata el proceso y avisa. */
  private fail(err: EngineCrashed) {
    if (this.fatal) return
    this.fatal = err
    this._alive = false
    const cur = this.current
    this.current = null
    cur?.reject(err)
    this.proc.kill("SIGKILL")
    this.notifyCrash(err)
  }

  private dispatch(ev: EngineEvent) {
    if (this.fatal || this.quitting) return
    const cur = this.current
    if (!cur) {
      if (!this._alive) return
      this.fail(new EngineProtocolError(`unexpected "${ev.type}" event with no command in flight`, "", [...this.stderrTail]))
      return
    }
    let finished: boolean
    try {
      finished = cur.handler(ev)
    } catch (e) {
      this.fail(new EngineCrashed(null, [...this.stderrTail], `engine event handler failed: ${asError(e).message}`))
      return
    }
    if (finished && this.current === cur) this.current = null
  }

  private release(slot: Slot) {
    if (slot.timer) clearInterval(slot.timer)
    slot.timer = null
    const i = this.outstanding.indexOf(slot)
    if (i >= 0) this.outstanding.splice(i, 1)
  }

  private startResend(slot: Slot) {
    this.sigint()
    if (!slot.timer) slot.timer = setInterval(() => this.sigint(), RESEND_MS)
  }

  private stopResend(slot: Slot) {
    if (slot.timer) clearInterval(slot.timer)
    slot.timer = null
  }

  private sigint() {
    if (this._alive) this.proc.kill("SIGINT")
  }

  /** Escribe el comando; los errores (EPIPE, promesas rechazadas) vuelven como excepción. */
  private async send(bytes: Uint8Array) {
    await this.proc.stdin.write(bytes)
    await this.proc.stdin.flush()
  }

  private run<T>(
    kind: string,
    encode: () => Uint8Array,
    make: (resolve: (v: T) => void, reject: (e: Error) => void) => Handler,
  ): Promise<T> {
    const slot: Slot = { kind, sent: false, intr: false, timer: null }
    this.outstanding.push(slot)
    const p = this.chain.then(
      () =>
        new Promise<T>((resolve, reject) => {
          const res = (v: T) => {
            this.release(slot)
            resolve(v)
          }
          const rej = (e: Error) => {
            this.release(slot)
            reject(e)
          }
          if (!this._alive) return rej(this.fatal ?? this.exitErr ?? new EngineCrashed(null, [...this.stderrTail]))
          let bytes: Uint8Array
          try {
            bytes = encode() // los encoders lanzan con parámetros inválidos
          } catch (e) {
            return rej(asError(e))
          }
          const inner = make(res, rej)
          const handler: Handler = (ev) => {
            // GEN: el primer TOK tras pedir la interrupción prueba que el motor ya limpió su bandera;
            // un último SIGINT (posterior a ese TOK, así que no se pierde) basta y se deja de reenviar
            if (ev.type === "tok" && slot.kind === "gen" && slot.intr && slot.timer) {
              this.sigint()
              this.stopResend(slot)
            }
            return inner(ev)
          }
          const cur: Pending = { slot, handler, reject: rej }
          this.current = cur
          this.send(bytes).then(
            () => {
              slot.sent = true
              if (slot.intr && this.current === cur) this.startResend(slot)
            },
            async (e) => {
              // el proceso probablemente murió: darle un momento para dar su código de salida
              const code = await Promise.race([this.proc.exited, Bun.sleep(250).then(() => null)])
              if (this.current !== cur) return // onExit/fail ya rechazó el comando
              this.fail(new EngineCrashed(code, [...this.stderrTail], `engine stdin closed: ${asError(e).message}`))
            },
          )
        }),
    )
    this.chain = p.catch(() => undefined)
    return p
  }

  feed(text: string): Promise<{ tokens: number; pos: number }> {
    return this.feedWith(() => encodeFeed(text))
  }

  /** MFEED: como feed(), pero un especial solo cuenta si va justo después de un byte 0x00 (marcado). */
  mfeed(text: string): Promise<{ tokens: number; pos: number }> {
    return this.feedWith(() => encodeMFeed(text))
  }

  private feedWith(encode: () => Uint8Array): Promise<{ tokens: number; pos: number }> {
    // mismo `kind` que FEED: interrupt() le manda SIGINT igual
    return this.run("feed", encode, (resolve, reject) => (ev) => {
      if (ev.type === "fed") {
        this.pos = ev.pos
        resolve({ tokens: ev.tokens, pos: ev.pos })
      } else if (ev.type === "err") reject(new EngineError(ev.code, ev.args))
      else return false
      return true
    })
  }

  /**
   * Si `onToken` lanza, el GEN se interrumpe (SIGINT), se lee hasta el END y rechaza con ese error;
   * la caché del motor conserva lo generado y `pos` se actualiza. El cliente sigue usable.
   */
  gen(params: GenParams, onToken?: (t: GenToken) => void): Promise<GenResult> {
    const decoder = new TextDecoder()
    const ids: number[] = []
    const pieces: string[] = []
    const ends: boolean[] = []
    // bytes de texto común recibidos y bytes UTF-8 de lo ya decodificado: iguales = el decodificador no guarda nada
    let rawBytes = 0
    let textBytes = 0
    let badUtf8 = false
    let text = ""
    let userErr: Error | null = null
    const deliver = (t: GenToken) => {
      if (!onToken || userErr) return
      try {
        onToken(t)
      } catch (e) {
        userErr = asError(e)
        if (!t.flush) this.interrupt() // en el vaciado tras END el motor ya terminó: un SIGINT llegaría tarde
      }
    }
    return this.run("gen", () => encodeGen(params), (resolve, reject) => (ev) => {
      if (ev.type === "tok") {
        ids.push(ev.id)
        const special = this.specialText.get(ev.id)
        const piece = special !== undefined ? special : decoder.decode(ev.bytes, { stream: true })
        if (special === undefined) {
          rawBytes += ev.bytes.length
          textBytes += utf8Len(piece)
          // UTF-8 inválido (el decodificador puso U+FFFD): las cuentas ya no dicen dónde termina un carácter
          if (piece.includes("\uFFFD") || textBytes > rawBytes) badUtf8 = true
        }
        text += piece
        pieces.push(piece)
        ends.push(!badUtf8 && rawBytes === textBytes)
        deliver({ id: ev.id, text: piece })
        return false
      }
      if (ev.type === "end") {
        const rest = decoder.decode()
        if (rest) {
          text += rest
          if (pieces.length > 0) pieces[pieces.length - 1] += rest
          deliver({ id: ids.at(-1) ?? -1, text: rest, flush: true })
        }
        this.pos = ev.pos
        if (userErr) reject(userErr)
        else resolve({ reason: ev.reason, tokens: ev.tokens, pos: ev.pos, ms: ev.ms, ids, pieces, text, ends, ...(rest ? { flush: rest } : {}) })
        return true
      }
      if (ev.type === "err") {
        reject(userErr ?? new EngineError(ev.code, ev.args))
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
    return this.tokenizeWith(() => encodeTokenize(text))
  }

  /** MTOKENIZE: como tokenize(), con los especiales marcados como en MFEED. */
  mtokenize(text: string): Promise<number[]> {
    return this.tokenizeWith(() => encodeMTokenize(text))
  }

  private tokenizeWith(encode: () => Uint8Array): Promise<number[]> {
    return this.run("tokenize", encode, (resolve, reject) => (ev) => {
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

  /** SAVE: las posiciones [0, count) de la caché y sus ids al archivo `path` (el motor escribe un temporal y lo
   * renombra). Kind propio: interrupt() (Esc) no le manda SIGINT. */
  save(count: number, path: string): Promise<{ count: number; bytes: number; hash: string }> {
    return this.run("save", () => encodeSave(count, path), (resolve, reject) => (ev) => {
      if (ev.type === "saved") resolve({ count: ev.count, bytes: ev.bytes, hash: ev.hash })
      else if (ev.type === "err") reject(new EngineError(ev.code, ev.args))
      else return false
      return true
    })
  }

  /** LOAD: la caché pasa a ser la del archivo (pos = count, sin logits: hay que alimentar algo antes de GEN). Tras un
   * error la posición puede ser la de antes o 0 (ERR IO a la mitad): quien llama hace reset(). */
  load(path: string): Promise<{ count: number; hash: string }> {
    return this.run("load", () => encodeLoad(path), (resolve, reject) => (ev) => {
      if (ev.type === "loaded") {
        this.pos = ev.count
        resolve({ count: ev.count, hash: ev.hash })
      } else if (ev.type === "err") reject(new EngineError(ev.code, ev.args))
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

  /** Solo el motor falso: los ids de toda la caché (para ver qué es especial y qué es texto). */
  dumpIds(): Promise<number[]> {
    return this.run("dump", encodeDumpIds, (resolve, reject) => (ev) => {
      if (ev.type === "dump") resolve(ev.text === "" ? [] : ev.text.split(" ").map(Number))
      else if (ev.type === "err") reject(new EngineError(ev.code, ev.args))
      else return false
      return true
    })
  }

  /**
   * SIGINT al GEN o FEED más antiguo sin terminar (fuera de ellos el motor lo ignora). Si el comando
   * aún no se escribió, la petición queda anotada y el SIGINT sale en cuanto va en camino.
   */
  interrupt(): boolean {
    if (!this._alive) return false
    const s = this.outstanding[0]
    if (!s || (s.kind !== "gen" && s.kind !== "feed")) return false
    s.intr = true
    if (s.sent) this.startResend(s) // se reenvía hasta TOK (GEN) o FED/ERR (FEED): el motor limpia su bandera al arrancar
    return true
  }

  async quit(): Promise<void> {
    if (!this._alive) return
    this.quitting = true
    try {
      await this.proc.stdin.write(encodeQuit())
      await this.proc.stdin.flush()
      await this.proc.stdin.end()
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
