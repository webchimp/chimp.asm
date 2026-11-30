// Codec del protocolo de `asm-moe --serve` (spec §3.3).
// Entrada: líneas ASCII terminadas en "\n"; FEED y TOKENIZE llevan "<n>\n" y luego n bytes exactos.
// Salida: eventos de una línea; TOK (y DUMP, solo del motor falso) llevan "<n>\n" y luego n bytes.

export type EndReason = "eos" | "stop" | "limit" | "ctx" | "int"

export type EngineEvent =
  | { type: "ready"; fields: Record<string, string> }
  | { type: "fed"; tokens: number; pos: number }
  | { type: "tok"; id: number; bytes: Uint8Array }
  | { type: "end"; reason: EndReason; tokens: number; pos: number; ms: number }
  | { type: "ok"; pos: number }
  | { type: "toks"; ids: number[] }
  | { type: "info"; fields: Record<string, string> }
  | { type: "err"; code: string; args: string[] }
  | { type: "dump"; text: string }
  | { type: "unknown"; line: string }

export interface GenParams {
  max: number
  temp: number
  topP: number
  seed: number
  stop: number[]
}

const enc = new TextEncoder()
const dec = new TextDecoder()

function withPayload(name: string, payload: string | Uint8Array): Uint8Array {
  const body = typeof payload === "string" ? enc.encode(payload) : payload
  const head = enc.encode(`${name} ${body.length}\n`)
  const out = new Uint8Array(head.length + body.length)
  out.set(head, 0)
  out.set(body, head.length)
  return out
}

/** Número sin notación exponencial y con a lo más 4 decimales ("0.6", "0.95", "0"). */
export function fmtFloat(x: number): string {
  if (!Number.isFinite(x) || x < 0) throw new Error(`valor inválido: ${x}`)
  return String(Number(x.toFixed(4)))
}

export const encodeFeed = (text: string | Uint8Array) => withPayload("FEED", text)
export const encodeTokenize = (text: string | Uint8Array) => withPayload("TOKENIZE", text)
export const encodeTrunc = (pos: number) => enc.encode(`TRUNC ${pos}\n`)
export const encodeReset = () => enc.encode("RESET\n")
export const encodeInfo = () => enc.encode("INFO\n")
export const encodeQuit = () => enc.encode("QUIT\n")
export const encodeDump = () => enc.encode("DUMP\n")

export function encodeGen(p: GenParams): Uint8Array {
  const stops = p.stop.map((s) => ` ${s}`).join("")
  return enc.encode(`GEN ${p.max} ${fmtFloat(p.temp)} ${fmtFloat(p.topP)} ${p.seed} ${p.stop.length}${stops}\n`)
}

function kv(parts: string[]): Record<string, string> {
  const out: Record<string, string> = {}
  for (const p of parts) {
    const i = p.indexOf("=")
    if (i > 0) out[p.slice(0, i)] = p.slice(i + 1)
  }
  return out
}

const REASONS = new Set(["eos", "stop", "limit", "ctx", "int"])

/** Parser incremental: recibe pedazos de stdout y devuelve los eventos completos. */
export class EventParser {
  private buf = new Uint8Array(0)
  private pending: { kind: "tok"; id: number; n: number } | { kind: "dump"; n: number } | null = null

  push(chunk: Uint8Array): EngineEvent[] {
    if (chunk.length) {
      const b = new Uint8Array(this.buf.length + chunk.length)
      b.set(this.buf, 0)
      b.set(chunk, this.buf.length)
      this.buf = b
    }
    const out: EngineEvent[] = []
    for (;;) {
      if (this.pending) {
        if (this.buf.length < this.pending.n) break
        const bytes = this.buf.slice(0, this.pending.n)
        this.buf = this.buf.subarray(this.pending.n)
        if (this.pending.kind === "tok") out.push({ type: "tok", id: this.pending.id, bytes })
        else out.push({ type: "dump", text: dec.decode(bytes) })
        this.pending = null
        continue
      }
      const nl = this.buf.indexOf(10)
      if (nl < 0) break
      let line = dec.decode(this.buf.subarray(0, nl))
      this.buf = this.buf.subarray(nl + 1)
      if (line.endsWith("\r")) line = line.slice(0, -1)
      if (line === "") continue
      const ev = this.parseLine(line)
      if (ev) out.push(ev)
    }
    return out
  }

  private parseLine(line: string): EngineEvent | null {
    const parts = line.split(" ").filter((p) => p !== "")
    const head = parts[0]
    const num = (i: number) => Number.parseInt(parts[i] ?? "", 10)
    switch (head) {
      case "READY":
        return { type: "ready", fields: kv(parts.slice(1)) }
      case "INFO":
        return { type: "info", fields: kv(parts.slice(1)) }
      case "FED":
        return { type: "fed", tokens: num(1), pos: num(2) }
      case "OK":
        return { type: "ok", pos: num(1) }
      case "TOKS": {
        const k = num(1)
        const ids = parts.slice(2, 2 + k).map((s) => Number.parseInt(s, 10))
        return { type: "toks", ids }
      }
      case "TOK": {
        const id = num(1)
        const n = num(2)
        if (n === 0) return { type: "tok", id, bytes: new Uint8Array(0) }
        this.pending = { kind: "tok", id, n }
        return null
      }
      case "DUMP": {
        const n = num(1)
        if (n === 0) return { type: "dump", text: "" }
        this.pending = { kind: "dump", n }
        return null
      }
      case "END": {
        const reason = parts[1] ?? ""
        if (!REASONS.has(reason)) return { type: "unknown", line }
        return { type: "end", reason: reason as EndReason, tokens: num(2), pos: num(3), ms: num(4) }
      }
      case "ERR":
        return { type: "err", code: parts[1] ?? "", args: parts.slice(2) }
      default:
        return { type: "unknown", line }
    }
  }
}
