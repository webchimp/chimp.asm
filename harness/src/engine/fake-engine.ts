#!/usr/bin/env bun
// Motor falso: habla el protocolo de `asm-moe --serve` con respuestas guionizadas.
// Uso: bun src/engine/fake-engine.ts [--script F.json] [--ctx N] [--load-ms N] [--tok-delay-ms N]
//        [--crash-on-gen K] [--log F] [--bad-line-on-gen]
// Guion: {"responses": ["texto", {"text": "...", "stop": "eos" | "limit"}]}. Cada GEN consume una
// respuesta; con "eos" (por omisión) se emite además <|im_end|>. Comando extra solo de prueba: DUMP.
// `--bad-line-on-gen` (solo prueba): el primer GEN termina con una línea END mal formada.
import { appendFileSync, readFileSync } from "node:fs"
import { fakeDetokenize, fakeTokenBytes, fakeTokenize } from "./fake-tokenizer"

type Scripted = { text: string; stop?: "eos" | "limit" }

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name)
  return i >= 0 ? process.argv[i + 1] : undefined
}

const ctx = Number(arg("--ctx") ?? 4096)
const loadMs = Number(arg("--load-ms") ?? 0)
const tokDelay = Number(arg("--tok-delay-ms") ?? 0)
const crashOnGen = Number(arg("--crash-on-gen") ?? 0)
const badLineOnGen = process.argv.includes("--bad-line-on-gen")
const logFile = arg("--log")
const scriptPath = arg("--script")
const responses: Scripted[] = scriptPath
  ? (JSON.parse(readFileSync(scriptPath, "utf8")).responses as (string | Scripted)[]).map((r) =>
      typeof r === "string" ? { text: r } : r,
    )
  : []

const IM_END = 151645
const ENDOFTEXT = 151643
const enc = new TextEncoder()
let kv: number[] = []
let genCount = 0
let generating = false
let interrupted = false

process.on("SIGINT", () => {
  if (generating) interrupted = true
})

function out(s: string | Uint8Array) {
  process.stdout.write(typeof s === "string" ? enc.encode(s) : s)
}
function log(line: string) {
  if (logFile) appendFileSync(logFile, line + "\n")
}

class ByteReader {
  private buf = new Uint8Array(0)
  private done = false
  constructor(private reader: ReadableStreamDefaultReader<Uint8Array>) {}
  private async fill(): Promise<boolean> {
    if (this.done) return false
    const r = await this.reader.read()
    if (r.done) {
      this.done = true
      return false
    }
    const b = new Uint8Array(this.buf.length + r.value.length)
    b.set(this.buf, 0)
    b.set(r.value, this.buf.length)
    this.buf = b
    return true
  }
  async line(): Promise<string | null> {
    for (;;) {
      const i = this.buf.indexOf(10)
      if (i >= 0) {
        const s = new TextDecoder().decode(this.buf.subarray(0, i))
        this.buf = this.buf.subarray(i + 1)
        return s
      }
      if (!(await this.fill())) return null
    }
  }
  async bytes(n: number): Promise<Uint8Array | null> {
    while (this.buf.length < n) if (!(await this.fill())) return null
    const b = this.buf.slice(0, n)
    this.buf = this.buf.subarray(n)
    return b
  }
}

async function gen(max: number, stops: Set<number>) {
  genCount++
  const r = responses.shift() ?? { text: "(no more scripted responses)" }
  const ids = fakeTokenize(r.text)
  if ((r.stop ?? "eos") === "eos") ids.push(IM_END)
  const t0 = Date.now()
  generating = true
  interrupted = false
  let n = 0
  let reason = "limit"
  for (const id of ids) {
    if (interrupted) {
      reason = "int"
      break
    }
    if (max > 0 && n >= max) {
      reason = "limit"
      break
    }
    if (kv.length >= ctx) {
      reason = "ctx"
      break
    }
    if (crashOnGen && genCount === crashOnGen && n === 2) process.exit(3)
    const bytes = fakeTokenBytes(id)
    out(`TOK ${id} ${bytes.length}\n`)
    out(bytes)
    kv.push(id)
    n++
    if (id === IM_END || id === ENDOFTEXT) {
      reason = "eos"
      break
    }
    if (stops.has(id)) {
      reason = "stop"
      break
    }
    await Bun.sleep(tokDelay)
  }
  if (interrupted && reason !== "int") reason = "int"
  generating = false
  if (badLineOnGen && genCount === 1) {
    out(`END ${reason} muchos ${kv.length} 0\n`) // deliberadamente inválida (solo prueba)
    return
  }
  out(`END ${reason} ${n} ${kv.length} ${Date.now() - t0}\n`)
}

async function main() {
  if (loadMs > 0) {
    const steps = 4
    for (let i = 1; i <= steps; i++) {
      await Bun.sleep(loadMs / steps)
      process.stderr.write(`precarga ${Math.round((100 * i) / steps)}%\n`)
    }
  }
  out(`READY ctx=${ctx} vocab=151936 threads=1\n`)
  const rd = new ByteReader(Bun.stdin.stream().getReader())
  for (;;) {
    const line = await rd.line()
    if (line === null) process.exit(0)
    log(line)
    const p = line.trim().split(/\s+/)
    switch (p[0]) {
      case "FEED": {
        const data = await rd.bytes(Number(p[1]))
        if (!data) process.exit(0)
        const ids = fakeTokenize(new TextDecoder().decode(data))
        if (kv.length + ids.length > ctx) {
          out(`ERR CTX ${ids.length} ${ctx - kv.length}\n`)
          break
        }
        kv.push(...ids)
        out(`FED ${ids.length} ${kv.length}\n`)
        break
      }
      case "TOKENIZE": {
        const data = await rd.bytes(Number(p[1]))
        if (!data) process.exit(0)
        const ids = fakeTokenize(new TextDecoder().decode(data))
        out(`TOKS ${ids.length}${ids.map((i) => " " + i).join("")}\n`)
        break
      }
      case "GEN": {
        const nstop = Number(p[5])
        await gen(Number(p[1]), new Set(p.slice(6, 6 + nstop).map(Number)))
        break
      }
      case "TRUNC": {
        const pos = Number(p[1])
        if (!(pos >= 0 && pos <= kv.length)) {
          out(`ERR RANGE ${pos} ${kv.length}\n`)
          break
        }
        kv = kv.slice(0, pos)
        out(`OK ${pos}\n`)
        break
      }
      case "RESET":
        kv = []
        out("OK 0\n")
        break
      case "INFO":
        out(`INFO pos=${kv.length} ctx=${ctx}\n`)
        break
      case "DUMP": {
        const b = enc.encode(fakeDetokenize(kv))
        out(`DUMP ${b.length}\n`)
        out(b)
        break
      }
      case "QUIT":
        process.exit(0)
      default:
        out(`ERR UNKNOWN ${p[0] ?? ""}\n`)
    }
  }
}

main()
