#!/usr/bin/env bun
// Motor falso: habla el protocolo de `asm-moe --serve` con respuestas guionizadas.
// Uso: bun src/engine/fake-engine.ts [--script F.json] [--ctx N] [--load-ms N] [--tok-delay-ms N]
//        [--feed-delay-ms N] [--crash-on-gen K] [--log F] [--bad-line-on-gen] [--model-id ID] [--kvfmt K]
// `--feed-delay-ms N`: el FEED "procesa" un token cada N ms y revisa SIGINT entre tokens (ERR INT).
// Errores como el plan serve: ERR CMD (sintaxis, línea > 4096 o con NUL), ERR ARG (rango, TRUNC más
// allá de pos), ERR BIG 1048576, ERR STATE (GEN sin logits: antes del primer FEED, tras RESET o tras
// un TRUNC hacia atrás, o tras un LOAD), ERR CTX, ERR INT.
// SAVE <count> <n> / LOAD <n> + la ruta, como el motor real (moe/serve.asm, moe/kvfile.asm), pero el archivo es un
// JSON {"fake":"chimp-kvc","version":1,"model":…,"kvfmt":…,"ids":[…]} escrito en "<ruta>.tmp<pid>" (modo 0600) y
// renombrado; mismos errores (ERR IO <errno>, ERR FORMAT, ERR MODEL, ERR CTX <count> <ctx>, ERR BIG 4096, ERR ARG)
// y en el mismo orden. Ignoran SIGINT. `--model-id ID` es la identidad del "modelo": activa
// `batch=256 kvfmt=<K> model=<ID>` en INFO; sin él, INFO es el de antes y todo LOAD responde ERR MODEL.
// `--kvfmt K` (1 por omisión): la versión del formato de la caché (un archivo con otro kvfmt es ERR MODEL).
// Guion: {"responses": ["texto", {"text": "...", "stop": "eos" | "limit"}]}. Cada GEN consume una
// respuesta; con "eos" (por omisión) se emite además <|im_end|>; con "marked": true el texto se tokeniza
// en modo marcado. MFEED/MTOKENIZE como el motor real (especiales solo tras un byte 0x00). Comandos extra
// solo de prueba: DUMP (el texto de la caché) y DUMPIDS (sus ids, "id id …", en una carga DUMP).
// `--bad-line-on-gen` (solo prueba): el primer GEN termina con una línea END mal formada.
// `--without-specials T1,T2,…` (solo prueba): esos textos no son especiales en este "modelo" (como el modelo
// sintético, que no tiene <tool_call>, <tool_response>…): FEED, MFEED, TOKENIZE y MTOKENIZE los leen como texto.
import { appendFileSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs"
import { constants } from "node:os"
import { QWEN3_SPECIALS, fakeDetokenize, fakeTokenBytes, fakeTokenize as fakeTokenizeAll, fakeTokenizeMarked as fakeTokenizeMarkedAll } from "./fake-tokenizer"
import { idsHash } from "./fnv"

/** `marked`: el texto de la respuesta se tokeniza en modo marcado (solo "\0<especial>" da el id especial;
 * así una respuesta puede traer, p. ej., un "<tool_call>" escrito como texto común). */
type Scripted = { text: string; stop?: "eos" | "limit"; marked?: boolean }

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name)
  return i >= 0 ? process.argv[i + 1] : undefined
}

const ctx = Number(arg("--ctx") ?? 4096)
const loadMs = Number(arg("--load-ms") ?? 0)
const tokDelay = Number(arg("--tok-delay-ms") ?? 0)
const feedDelay = Number(arg("--feed-delay-ms") ?? 0)
const crashOnGen = Number(arg("--crash-on-gen") ?? 0)
const badLineOnGen = process.argv.includes("--bad-line-on-gen")
const logFile = arg("--log")
const scriptPath = arg("--script")
const without = new Set((arg("--without-specials") ?? "").split(",").filter((s) => s !== ""))
const SPECIALS = QWEN3_SPECIALS.filter(([t]) => !without.has(t))
const fakeTokenize = (text: string) => fakeTokenizeAll(text, SPECIALS)
const fakeTokenizeMarked = (text: string) => fakeTokenizeMarkedAll(text, SPECIALS)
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
let interrupted = false // como el motor real: el handler solo levanta la bandera; FEED/GEN la limpian al arrancar
let hasLogits = false // como el motor real: sin logits no hay GEN (ERR STATE)
const MAX_TEXT = 1048576
const VOCAB = 151936
const modelId = arg("--model-id")
const kvfmt = arg("--kvfmt") ?? "1"
const MAX_PATH = 4096
const MAX_KVC_COUNT = 1048576 // como el motor real: count de 1 a 1,048,576 (ERR FORMAT fuera de eso)

process.on("SIGINT", () => {
  interrupted = true
})

/** Cede al loop (setImmediate) para que un SIGINT ya enviado se procese ANTES de limpiar la bandera.
 *  Bun puede entregar la señal después de resolver la lectura de stdin del comando siguiente. */
const yieldLoop = () => new Promise<void>((r) => setImmediate(r))

/** Entero decimal de 1 a 18 dígitos (como el motor real) o null. */
function num(s: string | undefined): number | null {
  return s !== undefined && /^\d{1,18}$/.test(s) ? Number(s) : null
}
/** dígitos[.dígitos] o null. */
function dec(s: string | undefined): number | null {
  return s !== undefined && /^\d+(\.\d+)?$/.test(s) ? Number(s) : null
}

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

/** errno de un error de node:fs (5 = EIO si no se conoce). */
function errno(e: unknown): number {
  const code = (e as NodeJS.ErrnoException | undefined)?.code
  const n = code ? (constants.errno as Record<string, number>)[code] : undefined
  return n ?? 5
}

interface FakeKvc {
  fake: string
  version: number
  model: string
  kvfmt: string
  ids: number[]
}

/** La ruta de SAVE/LOAD: el texto, "\0eof" (stdin terminó) o "\0answered" (ya se contestó ERR BIG / ERR ARG).
 * Como el motor real: los n bytes se leen (y se tiran) aunque pasen de 4,096. */
async function readPath(rd: ByteReader, n: number): Promise<string> {
  const data = await rd.bytes(n)
  if (!data) return "\0eof"
  if (n > MAX_PATH) {
    out(`ERR BIG ${MAX_PATH}\n`)
    return "\0answered"
  }
  if (n === 0 || data.includes(0)) {
    out("ERR ARG\n")
    return "\0answered"
  }
  return new TextDecoder().decode(data)
}

/** FEED/TOKENIZE reconocen el texto de los especiales donde sea; MFEED/MTOKENIZE solo tras un "\0". */
function tokenizeFor(cmd: string | undefined, data: Uint8Array): number[] {
  const text = new TextDecoder().decode(data)
  return cmd === "MFEED" || cmd === "MTOKENIZE" ? fakeTokenizeMarked(text) : fakeTokenize(text)
}

async function gen(max: number, stops: Set<number>) {
  genCount++
  const r = responses.shift() ?? { text: "(no more scripted responses)" }
  const ids = r.marked ? fakeTokenizeMarked(r.text) : fakeTokenize(r.text)
  if ((r.stop ?? "eos") === "eos") ids.push(IM_END)
  // reloj monotónico: Date.now() puede retroceder (WSL ajusta la hora) y un END con ms negativo rompe el protocolo
  const t0 = performance.now()
  await yieldLoop()
  interrupted = false
  let n = 0
  let reason = "limit"
  for (const id of ids) {
    // orden por token como el motor real: limit -> ctx -> SIGINT
    if (max > 0 && n >= max) {
      reason = "limit"
      break
    }
    if (kv.length >= ctx) {
      reason = "ctx"
      break
    }
    if (interrupted) {
      reason = "int"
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
  if (badLineOnGen && genCount === 1) {
    out(`END ${reason} muchos ${kv.length} 0\n`) // deliberadamente inválida (solo prueba)
    return
  }
  out(`END ${reason} ${n} ${kv.length} ${Math.round(performance.now() - t0)}\n`)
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
    const raw = await rd.line()
    if (raw === null) process.exit(0)
    log(raw)
    const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw
    if (line.length > 4096 || line.includes("\0")) {
      out("ERR CMD\n")
      continue
    }
    const p = line.split(" ")
    switch (p[0]) {
      case "FEED":
      case "MFEED": {
        const n = p.length === 2 ? num(p[1]) : null
        if (n === null) {
          out("ERR CMD\n")
          break
        }
        const data = await rd.bytes(n)
        if (!data) process.exit(0)
        if (n > MAX_TEXT) {
          out(`ERR BIG ${MAX_TEXT}\n`)
          break
        }
        const ids = tokenizeFor(p[0], data)
        if (kv.length + ids.length > ctx) {
          out(`ERR CTX ${ids.length} ${ctx - kv.length}\n`)
          break
        }
        // prefill token por token: SIGINT entre tokens -> se deshace todo (la caché no cambió aún)
        await yieldLoop()
        interrupted = false
        let aborted = false
        for (let i = 0; i < ids.length; i++) {
          if (interrupted) {
            aborted = true
            break
          }
          if (feedDelay > 0) await Bun.sleep(feedDelay)
        }
        if (interrupted) aborted = true
        if (aborted) {
          out("ERR INT\n")
          break
        }
        kv.push(...ids)
        if (ids.length > 0) hasLogits = true
        out(`FED ${ids.length} ${kv.length}\n`)
        break
      }
      case "TOKENIZE":
      case "MTOKENIZE": {
        const n = p.length === 2 ? num(p[1]) : null
        if (n === null) {
          out("ERR CMD\n")
          break
        }
        const data = await rd.bytes(n)
        if (!data) process.exit(0)
        if (n > MAX_TEXT) {
          out(`ERR BIG ${MAX_TEXT}\n`)
          break
        }
        const ids = tokenizeFor(p[0], data)
        out(`TOKS ${ids.length}${ids.map((i) => " " + i).join("")}\n`)
        break
      }
      case "GEN": {
        // sintaxis primero (ERR CMD), luego rango (ERR ARG), luego estado (ERR STATE)
        const max = p.length >= 6 ? num(p[1]) : null
        const seed = p.length >= 6 ? num(p[4]) : null
        const nstop = p.length >= 6 ? num(p[5]) : null
        const ok = max !== null && seed !== null && nstop !== null && p.length === 6 + nstop && dec(p[2]) !== null && dec(p[3]) !== null
        const stopIds = ok ? p.slice(6).map(num) : []
        if (!ok || stopIds.some((x) => x === null)) {
          out("ERR CMD\n")
          break
        }
        const temp = dec(p[2])!
        const topP = dec(p[3])!
        if (temp > 10 || topP <= 0 || topP > 1 || nstop! > 16 || (stopIds as number[]).some((x) => x >= VOCAB)) {
          out("ERR ARG\n")
          break
        }
        if (!hasLogits) {
          out("ERR STATE\n")
          break
        }
        await gen(max!, new Set(stopIds as number[]))
        break
      }
      case "TRUNC": {
        const pos = p.length === 2 ? num(p[1]) : null
        if (pos === null) {
          out("ERR CMD\n")
          break
        }
        if (pos > kv.length) {
          out("ERR ARG\n")
          break
        }
        if (pos < kv.length) hasLogits = false // un TRUNC hacia atrás deja sin logits
        kv = kv.slice(0, pos)
        out(`OK ${pos}\n`)
        break
      }
      case "RESET":
        kv = []
        hasLogits = false
        out("OK 0\n")
        break
      case "INFO":
        out(`INFO pos=${kv.length} ctx=${ctx} vocab=${VOCAB} threads=1 gen=0${modelId !== undefined ? ` batch=256 kvfmt=${kvfmt} model=${modelId}` : ""}\n`)
        break
      case "DUMP": {
        const b = enc.encode(fakeDetokenize(kv))
        out(`DUMP ${b.length}\n`)
        out(b)
        break
      }
      case "DUMPIDS": {
        const b = enc.encode(kv.join(" "))
        out(`DUMP ${b.length}\n`)
        out(b)
        break
      }
      case "SAVE": {
        // sintaxis (ERR CMD) -> ruta (ERR BIG / ERR ARG) -> count (ERR ARG) -> archivo (ERR IO)
        const count = p.length === 3 ? num(p[1]) : null
        const n = p.length === 3 ? num(p[2]) : null
        if (count === null || n === null) {
          out("ERR CMD\n")
          break
        }
        const path = await readPath(rd, n)
        if (path === "\0eof") process.exit(0)
        if (path === "\0answered") break
        if (count < 1 || count > kv.length) {
          out("ERR ARG\n")
          break
        }
        const ids = kv.slice(0, count)
        const tmp = `${path}.tmp${process.pid}`
        try {
          writeFileSync(tmp, JSON.stringify({ fake: "chimp-kvc", version: 1, model: modelId ?? "", kvfmt, ids }), { mode: 0o600, flag: "wx" })
          renameSync(tmp, path)
        } catch (e) {
          try {
            unlinkSync(tmp)
          } catch {
            // no se llegó a crear
          }
          out(`ERR IO ${errno(e)}\n`)
          break
        }
        out(`SAVED ${count} ${statSync(path).size} ${idsHash(ids)}\n`)
        break
      }
      case "LOAD": {
        // orden del motor real (moe/kvfile.asm): leer (ERR IO) -> formato y versión (ERR FORMAT) -> modelo y kvfmt
        // (ERR MODEL) -> count y estructura (ERR FORMAT) -> count <= ctx (ERR CTX) -> ids < vocab (ERR FORMAT);
        // solo entonces cambia la caché. Sin logits después: GEN pide un FEED antes (ERR STATE).
        const n = p.length === 2 ? num(p[1]) : null
        if (n === null) {
          out("ERR CMD\n")
          break
        }
        const path = await readPath(rd, n)
        if (path === "\0eof") process.exit(0)
        if (path === "\0answered") break
        let text: string
        try {
          text = readFileSync(path, "utf8")
        } catch (e) {
          out(`ERR IO ${errno(e)}\n`)
          break
        }
        let f: FakeKvc | null = null
        try {
          f = JSON.parse(text) as FakeKvc
        } catch {
          f = null
        }
        if (!f || typeof f !== "object" || f.fake !== "chimp-kvc" || f.version !== 1) {
          out("ERR FORMAT\n")
          break
        }
        if (modelId === undefined || f.model !== modelId || f.kvfmt !== kvfmt) {
          out("ERR MODEL\n")
          break
        }
        if (!Array.isArray(f.ids) || f.ids.length === 0 || f.ids.length > MAX_KVC_COUNT) {
          out("ERR FORMAT\n")
          break
        }
        if (f.ids.length > ctx) {
          out(`ERR CTX ${f.ids.length} ${ctx}\n`)
          break
        }
        if (!f.ids.every((x) => Number.isInteger(x) && x >= 0 && x < VOCAB)) {
          out("ERR FORMAT\n")
          break
        }
        kv = [...f.ids]
        hasLogits = false
        out(`LOADED ${kv.length} ${idsHash(kv)}\n`)
        break
      }
      case "QUIT":
        process.exit(0)
      default:
        out("ERR CMD\n")
    }
  }
}

main()
