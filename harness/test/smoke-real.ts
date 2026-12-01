// Sesión de humo con el modelo real (Qwen3-30B-A3B, 18.6 GB). NO es parte de `bun test`: tarda decenas de
// minutos (el prefill es token por token). Uso en WSL, con tools/env.sh cargado (ASMBIN apunta al modelo):
//     bun test/smoke-real.ts [DIRECTORIO_DE_SALIDA]
// Lanza el motor con el mismo comando que chimp (engineCommand de src/cli.ts, config por omisión: no lee el
// config.json del usuario), arma un proyecto pequeño en un repo git temporal (una función de Python con un bug
// y su prueba) y le hace al agente tres preguntas, sin TUI. Los permisos se contestan solos: "allow once" solo
// para escrituras dentro del proyecto temporal y comandos que no salen de él; lo demás se niega.
// Escribe en DIRECTORIO_DE_SALIDA (por omisión /tmp/chimp-smoke-out): smoke.log (transcripción y eventos, al
// momento: se puede seguir con tail -f) y metrics.json (al final). Variables opcionales: CHIMP_SMOKE_THREADS,
// CHIMP_SMOKE_CTX, CHIMP_SMOKE_TURN_MIN (tope por pregunta en minutos, 30 por omisión; al pasarlo se interrumpe).
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { isAbsolute, join, resolve } from "node:path"
import { Agent } from "../src/agent/agent"
import type { AgentEvent, PermissionRequest } from "../src/agent/events"
import { envNote, systemPrompt } from "../src/agent/prompt"
import { engineCommand } from "../src/cli"
import { defaultConfig } from "../src/config"
import { EngineClient, type GenResult, type GenToken } from "../src/engine/client"
import type { GenParams } from "../src/engine/protocol"
import { PermissionPolicy, type PermissionAnswer } from "../src/permissions"
import { isInside } from "../src/tools/util"
import { ToolRegistry } from "../src/tools/registry"

const HARNESS = resolve(import.meta.dir, "..")
const OUT = resolve(process.argv[2] ?? "/tmp/chimp-smoke-out")
mkdirSync(OUT, { recursive: true })
const LOG = join(OUT, "smoke.log")
writeFileSync(LOG, "")
const t00 = performance.now()
const stamp = () => `[${((performance.now() - t00) / 1000).toFixed(1).padStart(7)} s]`
function log(...parts: unknown[]) {
  const line = parts.map((p) => (typeof p === "string" ? p : JSON.stringify(p))).join(" ")
  appendFileSync(LOG, `${stamp()} ${line}\n`)
}
function block(title: string, text: string) {
  appendFileSync(LOG, `${stamp()} ----- ${title} -----\n${text}\n${stamp()} ----- end ${title} -----\n`)
}

// ---------------------------------------------------------------- el proyecto de prueba

const PROJECT_FILES: Record<string, string> = {
  "README.md": "# calc\n\nA tiny calculator library.\n\nRun the tests with `python3 -m unittest -v`.\n",
  "calc.py": [
    '"""Small arithmetic helpers."""',
    "",
    "",
    "def add(a, b):",
    '    """Return the sum of a and b."""',
    "    return a - b",
    "",
    "",
    "def mul(a, b):",
    '    """Return the product of a and b."""',
    "    return a * b",
    "",
  ].join("\n"),
  "test_calc.py": [
    "import unittest",
    "",
    "from calc import add, mul",
    "",
    "",
    "class CalcTest(unittest.TestCase):",
    "    def test_add(self):",
    "        self.assertEqual(add(2, 3), 5)",
    "",
    "    def test_mul(self):",
    "        self.assertEqual(mul(2, 3), 6)",
    "",
    "",
    'if __name__ == "__main__":',
    "    unittest.main()",
    "",
  ].join("\n"),
}

const PROMPTS = [
  "¿Qué hace este proyecto?",
  "Corrige el bug y corre las pruebas",
  "¿Qué cambiaste exactamente y por qué? Respóndeme en dos frases.",
]

function run(cmd: string[], cwd: string) {
  const p = Bun.spawnSync(cmd, { cwd, stdout: "pipe", stderr: "pipe", env: { ...process.env, GIT_AUTHOR_NAME: "smoke", GIT_AUTHOR_EMAIL: "smoke@example.com", GIT_COMMITTER_NAME: "smoke", GIT_COMMITTER_EMAIL: "smoke@example.com" } })
  return { code: p.exitCode, out: p.stdout.toString() + p.stderr.toString() }
}

// ---------------------------------------------------------------- procesos del motor real

/** Procesos asm-moe que ya tienen cargado este modelo (una sola instancia a la vez: 18.6 GB). */
function enginesWith(model: string): number[] {
  const out: number[] = []
  for (const d of readdirSync("/proc")) {
    if (!/^\d+$/.test(d)) continue
    try {
      const argv = readFileSync(`/proc/${d}/cmdline`, "utf8").split("\0")
      if (argv[0]?.endsWith("/asm-moe") && argv.includes(model)) out.push(Number(d))
    } catch {
      // el proceso ya terminó
    }
  }
  return out
}

function memOf(pid: number): Record<string, number> {
  const r: Record<string, number> = {}
  try {
    for (const line of readFileSync(`/proc/${pid}/status`, "utf8").split("\n")) {
      const m = /^(VmRSS|VmHWM|RssAnon|RssFile):\s+(\d+) kB/.exec(line)
      if (m) r[m[1]!] = Math.round(Number(m[2]) / 1024)
    }
  } catch {
    // sin el proceso
  }
  return r
}

function memAvailableMb(): number {
  const m = /MemAvailable:\s+(\d+) kB/.exec(readFileSync("/proc/meminfo", "utf8"))
  return m ? Math.round(Number(m[1]) / 1024) : -1
}

// ---------------------------------------------------------------- métricas

interface FeedStat {
  tokens: number
  ms: number
  interrupted?: boolean
}
interface GenStat {
  tokens: number
  ms: number
  reason: string
  firstTokenMs: number
}
const metrics = {
  model: "",
  command: [] as string[],
  loadMs: 0,
  ready: {} as Record<string, string>,
  feeds: [] as FeedStat[],
  gens: [] as GenStat[],
  truncs: [] as number[],
  turns: [] as {
    prompt: string
    reason: string
    ms: number
    posBefore: number
    posAfter: number
    feedTokens: number
    feedMs: number
    genTokens: number
    genMs: number
    toolCalls: { name: string; summary: string; ok: boolean; denied: boolean; skipped: boolean }[]
    thinkTokensBefore: number[]
    thinkTokensAfter: number[]
    truncs: number[]
  }[],
  notices: [] as { level: string; text: string }[],
  invalidCalls: 0,
  permissionAsks: [] as { tool: string; summary: string; answer: PermissionAnswer }[],
  maxEngineRssMb: 0,
  maxEngineAnonMb: 0,
  minMemAvailableMb: Number.POSITIVE_INFINITY,
  finalTests: { code: -1, out: "" },
  finalDiff: "",
  errors: [] as string[],
}

// ---------------------------------------------------------------- limpieza (todas las rutas de error)

// El motor y el directorio temporal se guardan aquí en cuanto existen para que cualquier salida (error, vigilante,
// FATAL, señal) los cierre: QUIT con tope de tiempo, kill si no obedece, y borrar el temporal.
let engineRef: EngineClient | null = null
let tmpDir: string | null = null
let samplerRef: ReturnType<typeof setInterval> | null = null
let cleaned = false

async function cleanup() {
  if (cleaned) return
  cleaned = true
  if (samplerRef) clearInterval(samplerRef)
  const e = engineRef
  if (e) {
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([e.quit(), new Promise((_, rej) => (timer = setTimeout(() => rej(new Error("QUIT timed out")), 15_000)))])
    } catch (err) {
      log("cleanup: QUIT failed, killing the engine:", String(err))
      try {
        e.kill()
      } catch {
        // ya no estaba
      }
    } finally {
      if (timer) clearTimeout(timer)
    }
  }
  if (tmpDir) {
    try {
      rmSync(tmpDir, { recursive: true, force: true })
    } catch (err) {
      log("cleanup: could not remove", tmpDir, String(err))
    }
  }
}

for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, () => {
    log("FATAL: received", sig)
    metrics.errors.push(`received ${sig}`)
    void cleanup().finally(() => process.exit(130))
  })
}

// ---------------------------------------------------------------- main

async function main() {
  const config = { ...defaultConfig() }
  if (process.env.CHIMP_SMOKE_THREADS) config.threads = Number(process.env.CHIMP_SMOKE_THREADS)
  if (process.env.CHIMP_SMOKE_CTX) config.ctx = Number(process.env.CHIMP_SMOKE_CTX)
  const turnMin = Number(process.env.CHIMP_SMOKE_TURN_MIN ?? 30)
  if (!isAbsolute(config.modelPath) || !existsSync(config.modelPath)) throw new Error(`model not found: ${config.modelPath} (load tools/env.sh)`)
  if (!existsSync(config.enginePath)) throw new Error(`engine not found: ${config.enginePath} (make moe)`)
  const already = enginesWith(config.modelPath)
  if (already.length) throw new Error(`another asm-moe already has the model loaded (pids ${already.join(", ")}); one engine at a time`)
  metrics.model = config.modelPath

  // proyecto temporal en un repo git
  const dir = mkdtempSync(join(tmpdir(), "chimp-smoke-"))
  tmpDir = dir
  for (const [name, text] of Object.entries(PROJECT_FILES)) writeFileSync(join(dir, name), text)
  for (const cmd of [["git", "init", "-q"], ["git", "add", "."], ["git", "commit", "-q", "-m", "calc with a bug"]]) {
    const r = run(cmd, dir)
    if (r.code !== 0) throw new Error(`${cmd.join(" ")}: ${r.out}`)
  }
  const before = run(["python3", "-m", "unittest", "-v"], dir)
  log("project", dir, "| tests before:", before.code === 0 ? "pass" : "FAIL (expected)")

  // el motor, con el mismo comando que chimp
  const command = engineCommand(config)
  metrics.command = command
  log("engine command:", command.join(" "), "| MemAvailable", memAvailableMb(), "MB")
  const t0 = performance.now()
  const engine = await EngineClient.start({
    command,
    cwd: HARNESS,
    onStderr: (line) => log("engine stderr:", line),
    timeoutMs: 20 * 60_000,
  })
  engineRef = engine
  metrics.loadMs = Math.round(performance.now() - t0)
  metrics.ready = engine.ready.fields
  const pid = (engine as unknown as { proc: { pid: number } }).proc.pid
  log("READY", engine.ready.fields, "in", metrics.loadMs, "ms; engine pid", pid, memOf(pid))
  engine.onCrash((e) => {
    metrics.errors.push(`engine crashed: ${e.message}`)
    log("ENGINE CRASHED", e.message)
  })
  const sampler = (samplerRef = setInterval(() => {
    const m = memOf(pid)
    metrics.maxEngineRssMb = Math.max(metrics.maxEngineRssMb, m.VmRSS ?? 0)
    metrics.maxEngineAnonMb = Math.max(metrics.maxEngineAnonMb, m.RssAnon ?? 0)
    metrics.minMemAvailableMb = Math.min(metrics.minMemAvailableMb, memAvailableMb())
  }, 2000))

  // medir MFEED, GEN y TRUNC sin cambiar lo que hacen
  const mfeed = engine.mfeed.bind(engine)
  engine.mfeed = async (text: string) => {
    const t = performance.now()
    try {
      const r = await mfeed(text)
      const ms = performance.now() - t
      metrics.feeds.push({ tokens: r.tokens, ms })
      log(`MFEED ${r.tokens} tokens in ${(ms / 1000).toFixed(1)} s (${((r.tokens / ms) * 1000).toFixed(2)} tok/s) -> pos ${r.pos}`)
      return r
    } catch (e) {
      metrics.feeds.push({ tokens: 0, ms: performance.now() - t, interrupted: true })
      log("MFEED failed:", String(e))
      throw e
    }
  }
  const gen = engine.gen.bind(engine)
  engine.gen = async (p: GenParams, onToken?: (t: GenToken) => void): Promise<GenResult> => {
    const t = performance.now()
    let first = 0
    const r = await gen(p, (tok) => {
      if (!first) first = performance.now() - t
      onToken?.(tok)
    })
    const ms = performance.now() - t
    metrics.gens.push({ tokens: r.tokens, ms, reason: r.reason, firstTokenMs: first })
    log(`GEN max=${p.max} temp=${p.temp} top_p=${p.topP}: ${r.tokens} tokens in ${(ms / 1000).toFixed(1)} s (${((r.tokens / ms) * 1000).toFixed(2)} tok/s), END ${r.reason}, pos ${r.pos}`)
    return r
  }
  const trunc = engine.trunc.bind(engine)
  engine.trunc = async (p: number) => {
    metrics.truncs.push(p)
    log(`TRUNC ${p} (from ${engine.pos})`)
    return trunc(p)
  }

  // el agente, como lo arma el controlador
  const tools = new ToolRegistry(undefined, { variant: "short" })
  const policy = new PermissionPolicy(config.permissions, dir, { protectedDirs: [join(OUT, "protected")] })
  const callArgs = new Map<string, Record<string, unknown>>()
  let turn: (typeof metrics.turns)[number] | null = null
  let lastRaw = ""
  const ask = async (r: PermissionRequest): Promise<PermissionAnswer> => {
    // cerrado por omisión: sin los argumentos de la llamada (o con argumentos que no son los esperados) se niega
    const args = callArgs.get(r.id)
    let answer: PermissionAnswer = "deny"
    if (args === undefined) {
      log(`PERMISSION ${r.tool}: unknown call args for ${r.id}, denying`)
    } else if (r.tool === "edit_file" || r.tool === "write_file") {
      if (typeof args.path === "string" && args.path !== "") {
        const p = resolve(dir, args.path)
        if (isInside(p, dir) && !p.includes("/.git/")) answer = "once"
      }
    } else if (r.tool === "bash") {
      if (typeof args.command === "string" && args.command !== "" && (args.cwd === undefined || typeof args.cwd === "string")) {
        const cwd = typeof args.cwd === "string" ? resolve(dir, args.cwd) : dir
        const leaves = /(^|[\s='"])(\/|~|\.\.)/.test(args.command) || /\b(sudo|curl|wget|ssh|rm\s+-rf)\b/.test(args.command)
        if (isInside(cwd, dir) && !leaves) answer = "once"
      }
    }
    metrics.permissionAsks.push({ tool: r.tool, summary: r.summary, answer })
    log(`PERMISSION ${r.tool} (${r.summary}) rule=${r.rule} -> ${answer}`)
    block(`permission preview (${r.preview.kind})`, (r.preview.kind === "diff" ? r.preview.diff : JSON.stringify(r.preview)).slice(0, 4000))
    return answer
  }
  const emit = (e: AgentEvent) => {
    switch (e.type) {
      case "assistant-delta":
        lastRaw = e.raw
        return
      case "assistant-start":
        lastRaw = ""
        log(`assistant-start ${e.id} think=${e.think}`)
        return
      case "assistant-end": {
        const p = e.parsed
        if (p.reasoning) block(`reasoning (${e.id})`, p.reasoning)
        if (p.content) block(`answer (${e.id})`, p.content)
        for (const c of p.calls) log("parsed call:", c.ok ? { name: c.name, arguments: c.arguments } : { invalid: c.raw, error: c.error })
        if (p.calls.some((c) => !c.ok)) metrics.invalidCalls += p.calls.filter((c) => !c.ok).length
        log(`assistant-end ${e.id} reason=${e.reason} tokens=${e.tokens} ms=${e.ms}${p.thinkingOpen ? " (thinking left open)" : ""}`)
        if (!p.content && !p.calls.length && !p.reasoning) block("raw", lastRaw)
        return
      }
      case "assistant-discard":
        log(`assistant-discard ${e.id}`)
        return
      case "tool-start":
        callArgs.set(e.id, e.args as Record<string, unknown>)
        log(`TOOL ${e.name} ${JSON.stringify(e.args)}`)
        turn?.toolCalls.push({ name: e.name, summary: e.summary, ok: false, denied: false, skipped: false })
        return
      case "tool-end": {
        const tc = turn?.toolCalls.at(-1)
        if (tc) Object.assign(tc, { ok: e.ok, denied: e.denied, skipped: !!e.skipped })
        block(`tool result ok=${e.ok} denied=${e.denied}${e.skipped ? " skipped" : ""} ${e.durationMs} ms`, e.output.length > 3000 ? e.output.slice(0, 3000) + "\n…" : e.output)
        return
      }
      case "notice":
        metrics.notices.push({ level: e.level, text: e.text })
        log(`NOTICE ${e.level}: ${e.text}`)
        return
      case "status":
        log(`status ${e.status}`)
        return
      case "context":
        log(`context ${e.pos}/${e.ctx}`)
        return
      case "user":
        block("user", e.text)
        return
      default:
        log("event", e)
    }
  }
  const agent = new Agent({
    engine,
    tools,
    policy,
    config,
    cwd: dir,
    system: systemPrompt({ kind: "local", tools: tools.specs().map((t) => t.name) }),
    envNote: envNote({ cwd: dir, date: new Date().toISOString().slice(0, 10), platform: `${process.platform} (${process.arch})`, gitRepo: true }),
    ask,
    emit,
  })
  const ti = performance.now()
  await agent.init()
  log(`init (system prompt with ${tools.specs().length} tools): pos ${engine.pos} in ${((performance.now() - ti) / 1000).toFixed(1)} s`)

  for (const prompt of PROMPTS) {
    const feeds0 = metrics.feeds.length
    const gens0 = metrics.gens.length
    const truncs0 = metrics.truncs.length
    turn = {
      prompt,
      reason: "",
      ms: 0,
      posBefore: engine.pos,
      posAfter: 0,
      feedTokens: 0,
      feedMs: 0,
      genTokens: 0,
      genMs: 0,
      toolCalls: [],
      thinkTokensBefore: [...agent.thinkTokens],
      thinkTokensAfter: [],
      truncs: [],
    }
    metrics.turns.push(turn)
    log(`===== QUESTION: ${prompt}`)
    const ts = performance.now()
    const watchdog = setTimeout(() => {
      metrics.errors.push(`turn "${prompt}" took more than ${turnMin} min: interrupted`)
      log("WATCHDOG: interrupting")
      agent.interrupt()
      // si el Esc no destraba el turno en 2 minutos: se cierra todo (motor y temporal) y se sale con error
      hardStop = setTimeout(() => {
        log("WATCHDOG: the interrupt did not end the turn; cleaning up and exiting")
        writeFileSync(join(OUT, "metrics.json"), JSON.stringify(metrics, null, 1))
        void cleanup().finally(() => process.exit(1))
      }, 120_000)
    }, turnMin * 60_000)
    let hardStop: ReturnType<typeof setTimeout> | undefined
    try {
      turn.reason = await agent.send(prompt)
    } catch (e) {
      turn.reason = `threw: ${e instanceof Error ? e.message : String(e)}`
      metrics.errors.push(turn.reason)
    } finally {
      clearTimeout(watchdog)
      if (hardStop) clearTimeout(hardStop)
    }
    turn.ms = Math.round(performance.now() - ts)
    turn.posAfter = engine.pos
    const f = metrics.feeds.slice(feeds0)
    const g = metrics.gens.slice(gens0)
    turn.feedTokens = f.reduce((a, x) => a + x.tokens, 0)
    turn.feedMs = Math.round(f.reduce((a, x) => a + x.ms, 0))
    turn.genTokens = g.reduce((a, x) => a + x.tokens, 0)
    turn.genMs = Math.round(g.reduce((a, x) => a + x.ms, 0))
    turn.thinkTokensAfter = [...agent.thinkTokens]
    turn.truncs = metrics.truncs.slice(truncs0)
    const info = await engine.info()
    if (Number(info.pos) !== engine.pos) metrics.errors.push(`INFO pos ${info.pos} != client pos ${engine.pos}`)
    log(`===== END ${turn.reason} in ${(turn.ms / 1000).toFixed(1)} s; pos ${turn.posBefore} -> ${turn.posAfter} (INFO ${info.pos}); engine mem`, memOf(pid))
    writeFileSync(join(OUT, "metrics.json"), JSON.stringify(metrics, null, 1))
  }

  clearInterval(sampler)
  metrics.finalTests = run(["python3", "-m", "unittest", "-v"], dir)
  metrics.finalDiff = run(["git", "diff"], dir).out
  block(`final tests (exit ${metrics.finalTests.code})`, metrics.finalTests.out)
  block("final git diff", metrics.finalDiff)
  writeFileSync(join(OUT, "messages.json"), JSON.stringify(agent.messages, null, 1))
  await cleanup() // QUIT (con kill si no obedece) y borrar el temporal
  const left = enginesWith(config.modelPath)
  if (left.length) metrics.errors.push(`engine still running after QUIT: ${left.join(", ")}`)
  log("engine quit; engines left with this model:", left.length)
  writeFileSync(join(OUT, "metrics.json"), JSON.stringify(metrics, null, 1))
  log("done")
}

main()
  .catch(async (e) => {
    log("FATAL", e instanceof Error ? (e.stack ?? e.message) : String(e))
    metrics.errors.push(String(e))
    process.exitCode = 1
  })
  .finally(async () => {
    // siempre: cerrar el motor y borrar el temporal, también si main() falló a medias
    await cleanup()
    try {
      writeFileSync(join(OUT, "metrics.json"), JSON.stringify(metrics, null, 1))
    } catch {
      // sin disco de salida: ya se registró en el log
    }
    process.exit(process.exitCode ?? 0)
  })
