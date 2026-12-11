// Trabajos en segundo plano (bash con run_in_background): un comando que sigue corriendo después de que la herramienta
// devuelve (un servidor, un watcher). Los lleva un JobManager por corrida de chimp (el controlador), con ids job-1, job-2…
//
// Invariantes:
// - Cada trabajo corre en su propia sesión (setsid, como bash.ts) con el MISMO entorno que un bash aprobado (sin llaves ni
//   CLOUDFLARE_API_TOKEN): lo arma bash.ts y llega aquí ya filtrado y explícito.
// - Su salida (stdout y stderr juntos) va a un registro privado: archivo 0600 dentro de una carpeta de la sesión 0700
//   (mkdtemp), abierto con O_EXCL (nunca sigue un enlace plantado). El registro tiene tope: al pasar de `logCap` bytes se
//   queda con los últimos `logKeep` (desde un salto de línea) y una línea que avisa del corte.
// - A lo más `max` trabajos vivos a la vez (8 por omisión).
// - Mueren con chimp: exit() y fatal() del controlador llaman a dispose() (las señales de salida pasan por exit()), y un
//   manejador de "exit" del proceso mata lo que quede. Matar = SIGTERM (luego SIGKILL) al grupo y a cada miembro de la
//   sesión: también los nietos.
// - Un trabajo que ya se vio terminado no se vuelve a señalar (su número de grupo podría ser ya de otro).
// - En la jaula de bash (SP8) el argv es `setsid bwrap … -- bash -c -- <comando>`: el líder de la sesión es bwrap, así que
//   job_output, job_kill, Esc y los puertos funcionan igual (desde el /proc de fuera). Con `--unshare-pid` ningún nieto
//   sobrevive a su bwrap, y con `--die-with-parent` el trabajo muere con chimp también si chimp muere de golpe (kill -9),
//   cuando ni dispose() ni el manejador de "exit" alcanzan a correr.
import { closeSync, ftruncateSync, mkdtempSync, openSync, readSync, rmSync, statSync, writeSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { groupAlive, sessionAlive, sessionPorts, signalSession } from "./procs"
import { ToolError } from "./types"

export const MAX_JOBS = 8
/** Tope del registro de un trabajo: al pasarlo se conservan los últimos LOG_KEEP bytes. */
export const LOG_CAP = 2 << 20
export const LOG_KEEP = 1 << 20
/** Línea que reemplaza lo que se cortó del principio del registro. */
export const LOG_CUT_NOTE = "[… older output dropped to keep the log small …]\n"
/** Cada cuánto se revisa si los trabajos siguen vivos (para el indicador de la fila de estado). */
const POLL_MS = 2000

export type JobState = "running" | "exited" | "killed"

export interface Job {
  id: string
  pid: number
  command: string
  cwd: string
  startedAt: number
  logPath: string
  /** Código de salida del proceso principal (null mientras corre o si murió por señal). */
  exitCode: number | null
  signal: string | null
  /** Cuándo se vio que ya no quedaba nadie (Date.now()), o 0. */
  endedAt: number
  /** Lo mató chimp (job_kill, /jobs kill, el tope de tiempo o la salida). */
  killed: boolean
  /** El proceso principal terminó (los que lanzó pueden seguir). */
  mainDone: boolean
}

interface Live {
  job: Job
  proc: { pid: number; exited: Promise<number>; signalCode: NodeJS.Signals | number | null }
  fd: number | null
  /** Bytes escritos en el registro (la posición de la siguiente escritura). */
  size: number
  timer?: ReturnType<typeof setTimeout>
}

const managers = new Set<JobManager>()
let exitHooked = false

/** Al salir el proceso (cualquier camino que llegue a "exit"), se matan los trabajos de todos los administradores. */
function hookExit() {
  if (exitHooked) return
  exitHooked = true
  process.on("exit", () => {
    for (const m of managers) m.dispose()
  })
}

export interface StartOptions {
  /** [setsid, bash, "-c", "--", comando] con rutas absolutas (bash.ts las fija); en la jaula, con bwrap y sus opciones
   * entre setsid y bash. */
  argv: string[]
  command: string
  cwd: string
  /** El entorno explícito (sin llaves; bash.ts lo arma como el de un bash aprobado). */
  env: Record<string, string>
  /** Tope de vida (ms): el trabajo se mata al cumplirlo (un comando auto-permitido trae el tope de la política). */
  lifetimeMs?: number
  /** Descriptores extra para el hijo, desde stdio[3] (el filtro seccomp de la jaula); quien llama los cierra después. */
  fds?: number[]
  /** Al terminar el proceso principal (la red de seguridad de git de la jaula). Nunca detiene al administrador. */
  onExit?: () => void
}

export class JobManager {
  private jobs = new Map<string, Live>()
  private seq = 0
  private dir: string | null = null
  private poll: ReturnType<typeof setInterval> | null = null
  private lastRunning = -1
  readonly max: number
  private logCap: number
  private logKeep: number
  private disposed = false

  constructor(private o: { baseDir?: string; max?: number; logCap?: number; logKeep?: number; onChange?: (running: number) => void } = {}) {
    this.max = o.max ?? MAX_JOBS
    this.logCap = o.logCap ?? LOG_CAP
    this.logKeep = Math.min(o.logKeep ?? LOG_KEEP, this.logCap)
    managers.add(this)
    hookExit()
  }

  /** La carpeta de los registros de esta corrida (0700, se crea con el primer trabajo). */
  private logDir(): string {
    if (!this.dir) this.dir = mkdtempSync(join(this.o.baseDir ?? tmpdir(), "chimp-jobs-"))
    return this.dir
  }

  /** ¿Sigue vivo? Un trabajo que ya se vio terminado no se vuelve a mirar. */
  alive(job: Job): boolean {
    if (job.endedAt) return false
    const l = this.jobs.get(job.id)
    if (l && !job.mainDone) return true
    if (sessionAlive(job.pid)) return true
    job.endedAt = Date.now()
    return false
  }

  state(job: Job): JobState {
    return this.alive(job) ? "running" : job.killed ? "killed" : "exited"
  }

  /** Los trabajos vivos. */
  running(): number {
    return [...this.jobs.values()].filter((l) => this.alive(l.job)).length
  }

  list(): Job[] {
    return [...this.jobs.values()].map((l) => l.job)
  }

  /** Un trabajo por id: "job-3", "3" o "#3". */
  get(id: string): Job | undefined {
    const s = id.trim().replace(/^#/, "")
    const key = /^\d+$/.test(s) ? `job-${s}` : s
    return this.jobs.get(key)?.job
  }

  start(o: StartOptions): Job {
    if (this.disposed) throw new ToolError("chimp is exiting; no new background jobs")
    const n = this.running()
    if (n >= this.max) throw new ToolError(`too many background jobs (${n} running, at most ${this.max}); stop one with job_kill first`)
    const id = `job-${++this.seq}`
    const logPath = join(this.logDir(), `${id}.log`)
    // O_EXCL: nunca abre un enlace ni un archivo que ya estaba; 0600; lectura y escritura (el corte relee el final)
    const fd = openSync(logPath, "wx+", 0o600)
    let proc
    try {
      const stdio = ["ignore", "pipe", "pipe", ...(o.fds ?? [])] as ["ignore", "pipe", "pipe"]
      proc = Bun.spawn(o.argv, { cwd: o.cwd, env: o.env, stdio })
    } catch (e) {
      closeSync(fd)
      throw new ToolError(`could not start the job: ${e instanceof Error ? e.message : String(e)}`)
    }
    const job: Job = { id, pid: proc.pid, command: o.command, cwd: o.cwd, startedAt: Date.now(), logPath, exitCode: null, signal: null, endedAt: 0, killed: false, mainDone: false }
    const live: Live = { job, proc, fd, size: 0 }
    this.jobs.set(id, live)
    const pumps = [this.pump(live, proc.stdout), this.pump(live, proc.stderr)]
    void Promise.all(pumps).then(() => {
      if (live.fd !== null) {
        try {
          closeSync(live.fd)
        } catch {
          // ya cerrado
        }
        live.fd = null
      }
    })
    void proc.exited.then((code) => {
      job.mainDone = true
      job.exitCode = proc.signalCode ? null : code
      job.signal = proc.signalCode === null ? null : String(proc.signalCode)
      this.changed()
      try {
        o.onExit?.()
      } catch {
        // solo informa
      }
    })
    if (o.lifetimeMs && o.lifetimeMs > 0) {
      live.timer = setTimeout(() => void this.kill(id), o.lifetimeMs)
      live.timer.unref?.()
    }
    this.startPoll()
    this.changed()
    return job
  }

  /** Copia un flujo al registro, con tope. */
  private async pump(live: Live, stream: ReadableStream<Uint8Array>): Promise<void> {
    const reader = stream.getReader()
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        this.append(live, value)
      }
    } catch {
      // el flujo se cerró de golpe
    }
  }

  private append(live: Live, chunk: Uint8Array) {
    const fd = live.fd
    if (fd === null || chunk.length === 0) return
    try {
      writeSync(fd, chunk, 0, chunk.length, live.size)
      live.size += chunk.length
      if (live.size > this.logCap) this.compact(live, fd)
    } catch {
      // disco lleno o carpeta borrada: el trabajo sigue, sin registro
    }
  }

  /** Deja en el registro los últimos logKeep bytes (desde un salto de línea) con la nota del corte al principio. */
  private compact(live: Live, fd: number) {
    const keep = Buffer.alloc(this.logKeep)
    const got = readSync(fd, keep, 0, this.logKeep, live.size - this.logKeep)
    let tail = keep.subarray(0, got)
    const nl = tail.indexOf(10)
    if (nl >= 0 && nl < tail.length - 1) tail = tail.subarray(nl + 1)
    const out = Buffer.concat([Buffer.from(LOG_CUT_NOTE), tail])
    writeSync(fd, out, 0, out.length, 0)
    ftruncateSync(fd, out.length)
    live.size = out.length
  }

  /** Lee el registro: las primeras o las últimas `lines` líneas, con un tope de caracteres. */
  read(job: Job, o: { lines: number; from: "head" | "tail"; maxChars: number }): string {
    let text: string
    let partial = false
    try {
      const size = statSync(job.logPath).size
      const want = Math.min(size, Math.max(o.maxChars * 4, 64 << 10))
      partial = o.from === "tail" && want < size
      const buf = Buffer.alloc(want)
      const fd = openSync(job.logPath, "r")
      try {
        readSync(fd, buf, 0, want, o.from === "head" ? 0 : size - want)
      } finally {
        closeSync(fd)
      }
      text = buf.toString("utf8")
    } catch {
      return ""
    }
    let lines = text.split("\n")
    if (lines.at(-1) === "") lines.pop()
    if (partial && lines.length > 1) lines = lines.slice(1) // la primera viene partida
    lines = o.from === "head" ? lines.slice(0, o.lines) : lines.slice(-o.lines)
    let s = lines.join("\n")
    if (s.length > o.maxChars) s = o.from === "head" ? s.slice(0, o.maxChars) + " …" : "… " + s.slice(s.length - o.maxChars)
    return s
  }

  /** Las direcciones en las que escucha el trabajo (de mejor esfuerzo; vacía si ya terminó). */
  ports(job: Job): string[] {
    return this.alive(job) ? sessionPorts(job.pid) : []
  }

  /**
   * Mata un trabajo: SIGTERM al grupo y a la sesión, hasta `graceMs` de espera y luego SIGKILL. Devuelve lo que pasó y
   * los puertos en los que escuchaba (para decir que ya no).
   */
  async kill(id: string, graceMs = 1500): Promise<{ job: Job; was: "running" | "not running"; ports: string[] } | null> {
    const job = this.get(id)
    if (!job) return null
    const live = this.jobs.get(job.id)
    if (live?.timer) clearTimeout(live.timer)
    if (!this.alive(job)) return { job, was: "not running", ports: [] }
    const ports = sessionPorts(job.pid)
    job.killed = true
    signalSession(job.pid, "SIGTERM")
    const until = Date.now() + graceMs
    while (Date.now() < until && (sessionAlive(job.pid) || !job.mainDone)) await Bun.sleep(50)
    if (sessionAlive(job.pid) || !job.mainDone) signalSession(job.pid, "SIGKILL")
    const until2 = Date.now() + 1000
    while (Date.now() < until2 && !job.mainDone) await Bun.sleep(20)
    this.alive(job)
    this.changed()
    return { job, was: "running", ports }
  }

  /** Mata todo lo vivo (SIGKILL, sin esperar), borra los registros y deja de aceptar trabajos. Idempotente. */
  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    for (const l of this.jobs.values()) {
      if (l.timer) clearTimeout(l.timer)
      const j = l.job
      if (j.endedAt) continue
      j.killed = true
      signalSession(j.pid, "SIGKILL")
      // el grupo del proceso principal también (por si /proc no está)
      if (groupAlive(j.pid)) {
        try {
          process.kill(-j.pid, "SIGKILL")
        } catch {
          // ya no existe
        }
      }
      j.endedAt = Date.now()
    }
    if (this.poll) clearInterval(this.poll)
    this.poll = null
    for (const l of this.jobs.values()) {
      if (l.fd !== null) {
        try {
          closeSync(l.fd)
        } catch {
          // ya cerrado
        }
        l.fd = null
      }
    }
    if (this.dir) {
      try {
        rmSync(this.dir, { recursive: true, force: true })
      } catch {
        // se queda en /tmp
      }
    }
    managers.delete(this)
  }

  private startPoll() {
    if (this.poll) return
    this.poll = setInterval(() => {
      const n = this.changed()
      if (n === 0 && this.poll) {
        clearInterval(this.poll)
        this.poll = null
      }
    }, POLL_MS)
    this.poll.unref?.()
  }

  /** Avisa (onChange) si cambió el número de trabajos vivos; devuelve ese número. */
  private changed(): number {
    const n = this.running()
    if (n !== this.lastRunning) {
      this.lastRunning = n
      try {
        this.o.onChange?.(n)
      } catch {
        // la interfaz no detiene a los trabajos
      }
    }
    return n
  }
}

/** "2m13s", "45s", "1h02m". */
export function fmtUptime(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000))
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m}m${String(s % 60).padStart(2, "0")}s`
  return `${Math.floor(m / 60)}h${String(m % 60).padStart(2, "0")}m`
}

/** "port 3002 is" / "ports 3002 and 5173 are" (sin repetir puertos de IPv4 e IPv6). */
export function portsPhrase(addrs: string[]): string {
  const ports = [...new Set(addrs.map((a) => a.slice(a.lastIndexOf(":") + 1)))]
  if (ports.length === 1) return `port ${ports[0]} is`
  return `ports ${ports.slice(0, -1).join(", ")} and ${ports.at(-1)} are`
}

/** La línea de estado de un trabajo: "job-1 running (pid 1234) · up 12s · listening on 127.0.0.1:3002 · log: …". */
export function jobStatusLine(m: JobManager, job: Job): string {
  const st = m.state(job)
  const parts = [`${job.id} ${st} (pid ${job.pid})`]
  if (st === "running") {
    parts.push(`up ${fmtUptime(Date.now() - job.startedAt)}`)
    const ports = m.ports(job)
    parts.push(ports.length ? `listening on ${ports.join(", ")}` : "no listening TCP port")
  } else {
    const how = job.signal ? `killed by ${job.signal}` : job.exitCode !== null ? `exit code ${job.exitCode}` : "stopped"
    parts.push(`${how} after ${fmtUptime((job.endedAt || Date.now()) - job.startedAt)}; nothing from it is running`)
  }
  parts.push(`log: ${job.logPath}`)
  return parts.join(" · ")
}
