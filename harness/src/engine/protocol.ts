// Codec del protocolo de `asm-moe --serve` (spec §3.3).
// Entrada: líneas ASCII terminadas en "\n"; FEED, TOKENIZE, MFEED y MTOKENIZE llevan "<n>\n" y luego n
// bytes exactos; SAVE (`SAVE <count> <n>`) y LOAD (`LOAD <n>`), lo mismo con la ruta del archivo.
// Salida: eventos de una línea; TOK (y DUMP, solo del motor falso) llevan "<n>\n" y luego n bytes.
//
// Política de errores del parser: una línea de cabecera mal formada NUNCA se pierde en silencio ni
// produce NaN; se emite `{ type: "protocolError", reason, line }` y se descarta solo esa línea.
// Si la cabecera de un TOK/DUMP es inválida, no se espera payload (el parser no puede saber
// cuántos bytes seguirían), así que el resto del flujo se interpreta como líneas normales.

export type EndReason = "eos" | "stop" | "limit" | "ctx" | "int"

export type EngineEvent =
  | { type: "ready"; fields: Record<string, string> }
  | { type: "fed"; tokens: number; pos: number }
  | { type: "tok"; id: number; bytes: Uint8Array }
  | { type: "end"; reason: EndReason; tokens: number; pos: number; ms: number }
  | { type: "ok"; pos: number }
  | { type: "toks"; ids: number[] }
  | { type: "info"; fields: Record<string, string> }
  /** SAVE: posiciones guardadas, bytes del archivo y FNV-1a 64 de sus ids (u64 decimal, como texto). */
  | { type: "saved"; count: number; bytes: number; hash: string }
  /** LOAD: posiciones cargadas (la nueva `pos`) y el hash de sus ids. */
  | { type: "loaded"; count: number; hash: string }
  | { type: "err"; code: string; args: string[] }
  | { type: "dump"; text: string }
  | { type: "unknown"; line: string }
  /** Línea conocida pero mal formada (o demasiado larga). `line` va truncada a 200 caracteres. */
  | { type: "protocolError"; reason: string; line: string }

export interface GenParams {
  max: number
  temp: number
  topP: number
  seed: number
  stop: number[]
}

/** Máximo de bytes de una línea de cabecera (sin contar el "\n"). */
export const MAX_LINE_BYTES = 64 * 1024
/** Máximo de bytes de un payload TOK/DUMP. */
export const MAX_PAYLOAD_BYTES = 64 * 1024 * 1024

const enc = new TextEncoder()
const dec = new TextDecoder()

// ---------- encoders ----------

function uint(name: string, v: number): number {
  if (!Number.isSafeInteger(v) || v < 0) throw new Error(`${name} debe ser un entero no negativo seguro: ${v}`)
  return v
}

function withPayload(name: string, payload: string | Uint8Array): Uint8Array {
  const body = typeof payload === "string" ? enc.encode(payload) : payload
  const head = enc.encode(`${name} ${body.length}\n`)
  const out = new Uint8Array(head.length + body.length)
  out.set(head, 0)
  out.set(body, head.length)
  return out
}

/**
 * Número decimal fijo (nunca exponente), hasta 6 decimales sin ceros sobrantes ("0.6", "0.95", "0").
 * Lanza si x no es finito, es negativo, es demasiado grande, o es positivo pero se imprimiría como 0.
 */
export function fmtFloat(x: number): string {
  if (!Number.isFinite(x) || x < 0 || x > 1e15) throw new Error(`valor inválido: ${x}`)
  let s = x.toFixed(6)
  s = s.includes(".") ? s.replace(/0+$/, "").replace(/\.$/, "") : s
  if (x > 0 && s === "0") throw new Error(`valor demasiado pequeño para el protocolo: ${x}`)
  return s
}

export const encodeFeed = (text: string | Uint8Array) => withPayload("FEED", text)
export const encodeTokenize = (text: string | Uint8Array) => withPayload("TOKENIZE", text)
/** MFEED / MTOKENIZE: un especial solo es su id justo después de un byte 0x00 (el marcador cuenta en n). */
export const encodeMFeed = (text: string | Uint8Array) => withPayload("MFEED", text)
export const encodeMTokenize = (text: string | Uint8Array) => withPayload("MTOKENIZE", text)
/** Solo el motor falso: los ids de toda la caché, como texto "id id …" en una carga DUMP. */
export const encodeDumpIds = () => enc.encode("DUMPIDS\n")
export const encodeTrunc = (pos: number) => enc.encode(`TRUNC ${uint("pos", pos)}\n`)
export const encodeReset = () => enc.encode("RESET\n")
export const encodeInfo = () => enc.encode("INFO\n")
export const encodeQuit = () => enc.encode("QUIT\n")
export const encodeDump = () => enc.encode("DUMP\n")

/** Bytes máximos de la ruta de SAVE / LOAD (el motor contesta ERR BIG 4096 si es más larga). */
export const MAX_PATH_BYTES = 4096

function pathBytes(path: string): Uint8Array {
  const b = enc.encode(path)
  if (b.length === 0 || b.length > MAX_PATH_BYTES || b.includes(0)) throw new Error(`ruta inválida para SAVE/LOAD (${b.length} bytes)`)
  return b
}

/** SAVE <count> <n> + n bytes (la ruta): guarda las posiciones [0, count) de la caché. */
export const encodeSave = (count: number, path: string) => withPayload(`SAVE ${uint("count", count)}`, pathBytes(path))
/** LOAD <n> + n bytes (la ruta): reemplaza la caché por la del archivo. */
export const encodeLoad = (path: string) => withPayload("LOAD", pathBytes(path))

export function encodeGen(p: GenParams): Uint8Array {
  const max = uint("max", p.max)
  const seed = uint("seed", p.seed)
  const stop = p.stop.map((s, i) => uint(`stop[${i}]`, s))
  if (!Number.isFinite(p.temp) || p.temp < 0) throw new Error(`temp debe ser finito y >= 0: ${p.temp}`)
  if (!Number.isFinite(p.topP) || p.topP <= 0 || p.topP > 1) throw new Error(`topP debe estar en (0, 1]: ${p.topP}`)
  const stops = stop.map((s) => ` ${s}`).join("")
  return enc.encode(`GEN ${max} ${fmtFloat(p.temp)} ${fmtFloat(p.topP)} ${seed} ${stop.length}${stops}\n`)
}

// ---------- parser ----------

/** Entero decimal no negativo y seguro, estricto ("12" sí; "-2", "1e3", "0x1", "1.5", "" no). */
function parseUint(s: string | undefined): number | null {
  if (s === undefined || !/^[0-9]+$/.test(s)) return null
  const n = Number(s)
  return Number.isSafeInteger(n) ? n : null
}

/** Decimal no negativo estricto, sin exponente ni signo ("130", "12.5"). */
function parseUFloat(s: string | undefined): number | null {
  if (s === undefined || !/^[0-9]+(\.[0-9]+)?$/.test(s)) return null
  const n = Number(s)
  return Number.isFinite(n) ? n : null
}

/** u64 decimal estricto (el hash de SAVED / LOADED), como texto; null si no lo es. */
function parseU64(s: string | undefined): string | null {
  if (s === undefined || !/^[0-9]{1,20}$/.test(s)) return null
  return BigInt(s) <= 0xffffffffffffffffn ? s : null
}

/** Pares clave=valor; null si algún token no tiene forma `clave=valor` o una clave numérica conocida no es entera.
 * `model` (u64 del motor) se queda como texto: no cabe en un `number`. */
const NUMERIC_KEYS = new Set(["ctx", "vocab", "threads", "pos", "batch", "kvfmt"])
function kv(parts: string[]): Record<string, string> | null {
  const out: Record<string, string> = {}
  for (const p of parts) {
    const i = p.indexOf("=")
    if (i <= 0) return null
    const k = p.slice(0, i)
    const v = p.slice(i + 1)
    if (NUMERIC_KEYS.has(k) && parseUint(v) === null) return null
    out[k] = v
  }
  return out
}

const REASONS = new Set(["eos", "stop", "limit", "ctx", "int"])

/** Parser incremental: recibe pedazos de stdout y devuelve los eventos completos. */
export class EventParser {
  // Buffer creciente con offsets de lectura/escritura: push es O(chunk) amortizado.
  private buf = new Uint8Array(4096)
  private rd = 0
  private wr = 0
  private scanned = 0 // bytes de la línea actual ya revisados buscando "\n"
  private discarding = false // descartando una línea demasiado larga hasta su "\n"
  private pending: { kind: "tok"; id: number; n: number } | { kind: "dump"; n: number } | null = null

  private append(chunk: Uint8Array): void {
    if (this.rd === this.wr) this.rd = this.wr = 0
    if (this.wr + chunk.length > this.buf.length) {
      const live = this.wr - this.rd
      const need = live + chunk.length
      // Crece al doble si hace falta; si no, solo compacta (mueve lo vivo al inicio).
      const nb = need > this.buf.length / 2 ? new Uint8Array(Math.max(need, this.buf.length * 2)) : this.buf
      nb.set(this.buf.subarray(this.rd, this.wr), 0) // set maneja el solape (mismo buffer) correctamente
      this.buf = nb
      this.rd = 0
      this.wr = live
    }
    this.buf.set(chunk, this.wr)
    this.wr += chunk.length
  }

  push(chunk: Uint8Array): EngineEvent[] {
    if (chunk.length) this.append(chunk)
    const out: EngineEvent[] = []
    for (;;) {
      if (this.pending) {
        if (this.wr - this.rd < this.pending.n) break
        const bytes = this.buf.slice(this.rd, this.rd + this.pending.n)
        this.rd += this.pending.n
        if (this.pending.kind === "tok") out.push({ type: "tok", id: this.pending.id, bytes })
        else out.push({ type: "dump", text: dec.decode(bytes) })
        this.pending = null
        continue
      }
      const view = this.buf.subarray(this.rd, this.wr)
      const nl = view.indexOf(10, this.scanned)
      if (nl < 0) {
        if (this.discarding) {
          this.rd = this.wr
          this.scanned = 0
        } else if (view.length > MAX_LINE_BYTES) {
          out.push({ type: "protocolError", reason: "línea demasiado larga", line: "" })
          this.discarding = true
          this.rd = this.wr
          this.scanned = 0
        } else {
          this.scanned = view.length
        }
        break
      }
      this.scanned = 0
      const raw = view.subarray(0, nl)
      this.rd += nl + 1
      if (this.discarding) {
        this.discarding = false
        continue
      }
      if (nl > MAX_LINE_BYTES) {
        out.push({ type: "protocolError", reason: "línea demasiado larga", line: "" })
        continue
      }
      let line = dec.decode(raw)
      if (line.endsWith("\r")) line = line.slice(0, -1) // CRLF: el \r final no es parte de la línea
      if (line === "") continue
      const ev = this.parseLine(line)
      if (ev) out.push(ev)
    }
    if (this.rd === this.wr) this.rd = this.wr = 0
    return out
  }

  private parseLine(line: string): EngineEvent | null {
    const parts = line.split(" ").filter((p) => p !== "")
    const bad = (reason: string): EngineEvent => ({ type: "protocolError", reason, line: line.slice(0, 200) })
    switch (parts[0]) {
      case "READY":
      case "INFO": {
        const fields = kv(parts.slice(1))
        if (!fields) return bad(`${parts[0]}: campo inválido`)
        return { type: parts[0] === "READY" ? "ready" : "info", fields }
      }
      case "FED": {
        const tokens = parseUint(parts[1])
        const pos = parseUint(parts[2])
        if (parts.length !== 3 || tokens === null || pos === null) return bad("FED mal formado")
        return { type: "fed", tokens, pos }
      }
      case "OK": {
        const pos = parseUint(parts[1])
        if (parts.length !== 2 || pos === null) return bad("OK mal formado")
        return { type: "ok", pos }
      }
      case "TOKS": {
        const k = parseUint(parts[1])
        if (k === null || parts.length !== 2 + k) return bad("TOKS mal formado")
        const ids: number[] = []
        for (const s of parts.slice(2)) {
          const id = parseUint(s)
          if (id === null) return bad("TOKS: id inválido")
          ids.push(id)
        }
        return { type: "toks", ids }
      }
      case "TOK": {
        const id = parseUint(parts[1])
        const n = parseUint(parts[2])
        if (parts.length !== 3 || id === null || n === null) return bad("TOK mal formado")
        if (n > MAX_PAYLOAD_BYTES) return bad("TOK: longitud excede el máximo")
        if (n === 0) return { type: "tok", id, bytes: new Uint8Array(0) }
        this.pending = { kind: "tok", id, n }
        return null
      }
      case "DUMP": {
        const n = parseUint(parts[1])
        if (parts.length !== 2 || n === null) return bad("DUMP mal formado")
        if (n > MAX_PAYLOAD_BYTES) return bad("DUMP: longitud excede el máximo")
        if (n === 0) return { type: "dump", text: "" }
        this.pending = { kind: "dump", n }
        return null
      }
      case "END": {
        const reason = parts[1] ?? ""
        if (!REASONS.has(reason)) return bad("END: razón inválida")
        const tokens = parseUint(parts[2])
        const pos = parseUint(parts[3])
        const ms = parseUFloat(parts[4])
        if (parts.length !== 5 || tokens === null || pos === null || ms === null) return bad("END mal formado")
        return { type: "end", reason: reason as EndReason, tokens, pos, ms }
      }
      case "SAVED": {
        const count = parseUint(parts[1])
        const bytes = parseUint(parts[2])
        const hash = parseU64(parts[3])
        if (parts.length !== 4 || count === null || bytes === null || hash === null) return bad("SAVED mal formado")
        return { type: "saved", count, bytes, hash }
      }
      case "LOADED": {
        const count = parseUint(parts[1])
        const hash = parseU64(parts[2])
        if (parts.length !== 3 || count === null || hash === null) return bad("LOADED mal formado")
        return { type: "loaded", count, hash }
      }
      case "ERR":
        if (parts.length < 2) return bad("ERR sin código")
        return { type: "err", code: parts[1], args: parts.slice(2) }
      default:
        return { type: "unknown", line }
    }
  }
}
