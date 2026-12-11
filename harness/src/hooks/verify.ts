// Verificación después de editar en lugar de LSP (spec SP5 §11.5): el comando de verificación del proyecto según la
// extensión; corre una vez por respuesta del modelo después de la última edición, con permiso la primera vez por proyecto
// (regla verify:<comando>), entorno mínimo y tope de tiempo. Solo informa si falla; nunca deshace la edición.
//
// Seguridad:
// - Los programas se buscan con trustedProgram (PATH de solo entradas absolutas; el archivo encontrado, por su ruta
//   real, fuera del proyecto). La única excepción es el tsc del propio proyecto (node_modules/.bin/tsc): es código del
//   repositorio, así que corre solo tras el diálogo, que muestra el argv exacto (o con una regla verify:<ruta absoluta>
//   del usuario).
// - Los verificadores propios salen solo de la configuración del usuario (ChimpConfig se lee de
//   ~/.config/chimp/config.json; <proyecto>/.chimp/config.json no aporta hooks.builtin ni permissions) y también piden
//   permiso la primera vez; las reglas que los dejan correr sin diálogo (permissions.allow) son también del usuario.
// - Corre con argv (sin shell salvo el `/bin/sh -c` de un comando propio, como un hook), con el entorno de los hooks
//   (hookEnv: sin llaves ni CLOUDFLARE_API_TOKEN) y un PATH sin entradas del proyecto, en su propio grupo de procesos
//   (el tope de tiempo y Esc matan el grupo entero), con tope de salida y cwd en la raíz del proyecto.
// - Con la jaula de bash activa corre DENTRO de ella (runSandboxed), como bash: el tsc del proyecto o los build.rs de
//   `cargo check` no escriben fuera del proyecto ni ven las llaves. Los hooks del usuario (PostToolUse, Stop,
//   Notification) no: los escribió él y corren fuera de la jaula.
// - Lo que ve el modelo va etiquetado ("[hook verify]"), sin caracteres de control y con tope; solo si la verificación
//   falla y algo toca los archivos editados (o es una línea nueva con ubicación desde la corrida anterior).
// - El modo plan no edita (solo .chimp/plans/*.md): lo de .chimp nunca se verifica.
import { closeSync, existsSync, realpathSync } from "node:fs"
import { dirname, extname, isAbsolute, join, relative, sep } from "node:path"
import type { AgentEvent } from "../agent/events"
import type { ExtCommand } from "../config-sections"
import type { GuardCall, ToolGuard } from "../core/tool-runner"
import { autoAllowPath } from "../permissions"
import type { CallResult } from "../providers/types"
import { SECCOMP_FD } from "../sandbox/bwrap"
import { jailedCommand, type JailedCommand } from "../sandbox/runtime"
import type { BashSandbox, ToolOutput } from "../tools/types"
import { cutText } from "./format"
import { clean, hookEnv, HOOK_TO_MODEL_MAX, readCapped } from "./runner"

export interface VerifyCmd {
  label: string
  argv: string[]
  cwd: string
  timeoutMs: number
  rule: string
  /** Revisa un solo archivo (ruff, un comando propio con $FILE): toda su salida es de ese archivo. */
  perFile?: boolean
}

export interface VerifyRun {
  code: number
  out: string
  timedOut: boolean
  /** No arrancó (el programa no existe, no es ejecutable…). */
  failed?: string
  /** Esc: se mató a media corrida (no cuenta). */
  aborted?: boolean
}

/** El tope de tiempo de una verificación (cargo check compila: más). */
export const VERIFY_TIMEOUT_MS = 30_000
export const CARGO_TIMEOUT_MS = 120_000
/** Lo que se guarda de la salida estándar y del error estándar de un verificador (el resto se lee y se tira). */
const OUT_KEEP = 1 << 20
const ERR_KEEP = 256 << 10
/** El PATH de un verificador si el del proceso no sirve (una entrada relativa o vacía). */
const SAFE_PATH = "/usr/local/bin:/usr/bin:/bin"
/** Corridas por respuesta (los comandos propios corren una vez por archivo). */
const MAX_RUNS_PER_REPLY = 8
/** Una línea con ubicación: "x.ts(3,5)", "src/m.rs:1:2", "./a.go:3". */
const LOCATED = /[\w.\/-]+(?:\(\d+,\d+\)|:\d+)/

function upFind(start: string, stop: string, name: string): string | null {
  let d = start
  for (;;) {
    const p = join(d, name)
    if (existsSync(p)) return p
    if (d === stop || d === dirname(d)) return null
    d = dirname(d)
  }
}

export function detectVerifier(file: string, project: string, o: { which: (bin: string) => string | null; custom: false | "auto" | ExtCommand[] }): VerifyCmd | null {
  if (o.custom === false) return null
  const ext = extname(file).toLowerCase()
  if (Array.isArray(o.custom)) {
    const c = o.custom.find((x) => x.ext.some((e) => e.toLowerCase() === ext))
    return c ? { label: c.command.trim().split(/\s+/)[0]!, argv: ["/bin/sh", "-c", c.command], cwd: project, timeoutMs: VERIFY_TIMEOUT_MS, rule: `verify:${c.command}`, perFile: true } : null
  }
  if (ext === ".ts" || ext === ".tsx") {
    const tsconfig = upFind(dirname(file), project, "tsconfig.json")
    if (!tsconfig) return null
    // el tsc del proyecto (código del repositorio: el diálogo muestra su ruta); si no hay, uno del PATH confiable. No se
    // usa `bunx tsc`: sin tsc instalado bajaría de npm el paquete "tsc" (que no es TypeScript), por fuera de egress
    const local = join(project, "node_modules", ".bin", "tsc")
    if (existsSync(local)) return { label: "tsc", argv: [local, "--noEmit", "-p", tsconfig], cwd: project, timeoutMs: VERIFY_TIMEOUT_MS, rule: `verify:${local} --noEmit` }
    const tsc = o.which("tsc")
    return tsc ? { label: "tsc", argv: [tsc, "--noEmit", "-p", tsconfig], cwd: project, timeoutMs: VERIFY_TIMEOUT_MS, rule: "verify:tsc --noEmit" } : null
  }
  if (ext === ".py") {
    const ruff = o.which("ruff")
    return ruff ? { label: "ruff", argv: [ruff, "check", file], cwd: project, timeoutMs: VERIFY_TIMEOUT_MS, rule: "verify:ruff check", perFile: true } : null
  }
  if (ext === ".rs") {
    const cargo = upFind(dirname(file), project, "Cargo.toml") ? o.which("cargo") : null
    return cargo ? { label: "cargo check", argv: [cargo, "check", "--message-format", "short"], cwd: project, timeoutMs: CARGO_TIMEOUT_MS, rule: "verify:cargo check" } : null
  }
  if (ext === ".go") {
    const go = o.which("go")
    const rel = relative(project, dirname(file))
    return go ? { label: "go vet", argv: [go, "vet", rel ? `./${rel.split(sep).join("/")}` : "."], cwd: project, timeoutMs: VERIFY_TIMEOUT_MS, rule: "verify:go vet" } : null
  }
  return null
}

/** ¿La línea nombra `f` (no como parte de otro nombre: "a.ts" no casa con "data.ts" ni con "a.tsx")? */
function mentions(line: string, f: string): boolean {
  if (!f) return false
  for (let i = line.indexOf(f); i >= 0; i = line.indexOf(f, i + 1)) {
    const before = i === 0 ? "" : line[i - 1]!
    const after = line[i + f.length] ?? ""
    if (!/[\w.-]/.test(before) && !/\w/.test(after)) return true
  }
  return false
}

/** Las líneas de la salida: las que nombran los archivos editados primero; con tope (2,000 caracteres por omisión). */
export function summarizeVerify(output: string, file: string | string[], max = 2000): string {
  const files = (Array.isArray(file) ? file : [file]).filter((f) => f !== "")
  const lines = clean(output)
    .split("\n")
    .filter((l) => l.trim() !== "")
  const isMine = (l: string) => files.some((f) => mentions(l, f))
  const s = [...lines.filter(isMine), ...lines.filter((l) => !isMine(l))].join("\n")
  return s.length > max ? cutText(s, max) + "\n… [cut]" : s
}

/** El argv como se mostraría en una terminal (para el diálogo: el comando exacto que corre). */
export function shownArgv(argv: string[]): string {
  return argv.map((a) => (/^[\w@%+=:,./-]+$/.test(a) ? a : `'${a.replace(/'/g, `'\\''`)}'`)).join(" ")
}

/** Corre un verificador: grupo de procesos propio, tope de tiempo, Esc, tope de salida. `fd`: el filtro seccomp de la
 * jaula (va en stdio[SECCOMP_FD]; quien llama lo cierra). */
export async function runVerifier(v: VerifyCmd, o: { env: Record<string, string>; signal?: AbortSignal; fd?: number }): Promise<VerifyRun> {
  if (o.signal?.aborted) return { code: -1, out: "", timedOut: false, aborted: true }
  const stdio: ("ignore" | "pipe" | number)[] = ["ignore", "pipe", "pipe"]
  if (o.fd !== undefined) stdio[SECCOMP_FD] = o.fd
  const start = () => Bun.spawn(v.argv, { cwd: v.cwd, env: o.env, stdio: stdio as ["ignore", "pipe", "pipe"], detached: true })
  let proc: ReturnType<typeof start>
  try {
    proc = start()
  } catch (e) {
    return { code: -1, out: "", timedOut: false, failed: clean((e as Error).message ?? String(e)).slice(0, 200) }
  }
  const readers: ReadableStreamDefaultReader<Uint8Array>[] = []
  let stopped: "timeout" | "abort" | null = null
  const stop = (why: "timeout" | "abort") => {
    if (stopped) return
    stopped = why
    try {
      process.kill(-proc.pid, "SIGKILL")
    } catch {
      // el grupo ya no existe
    }
    proc.kill("SIGKILL")
    for (const r of readers) r.cancel().catch(() => {})
  }
  const timer = setTimeout(() => stop("timeout"), v.timeoutMs)
  const onAbort = () => stop("abort")
  o.signal?.addEventListener("abort", onAbort, { once: true })
  let a: string, b: string, code: number
  try {
    ;[a, b, code] = await Promise.all([readCapped(proc.stdout, OUT_KEEP, readers), readCapped(proc.stderr, ERR_KEEP, readers), proc.exited])
  } finally {
    clearTimeout(timer)
    o.signal?.removeEventListener("abort", onAbort)
  }
  return { code, out: `${a}\n${b}`, timedOut: stopped === "timeout", ...(stopped === "abort" ? { aborted: true } : {}) }
}

/**
 * Corre un verificador o un formateador como corre bash: con la jaula activa (`sandbox`), DENTRO de ella (jailedCommand:
 * el mismo plan, escribibles el proyecto y la carpeta de la sesión `sessionCwd`, la red según `sandbox.network`, el
 * entorno mínimo de `env` sin credenciales y con las cachés de la jaula) y después la red de seguridad de git (un
 * `cargo check` corre los build.rs del proyecto, un tsc del proyecto es código del repositorio). Con `sandbox.mode` "on"
 * y la jaula sin servir no corre (`failed`: la guardia lo apaga en la sesión y lo avisa). Sin jaula, como siempre.
 * Lo que no funciona dentro (p. ej. un `cargo check` que tiene que bajar crates nuevos con la red apagada, o escribir en
 * ~/.cargo) falla como fallaría en bash, con su salida.
 */
export async function runSandboxed(v: VerifyCmd, o: { env: Record<string, string>; signal?: AbortSignal; sandbox?: BashSandbox | null; sessionCwd: string }): Promise<VerifyRun> {
  const sb = o.sandbox
  const st = sb?.status()
  const base = { env: o.env, ...(o.signal ? { signal: o.signal } : {}) }
  if (!sb || !st || st.kind === "off") return runVerifier(v, base)
  if (st.kind === "broken") return { code: -1, out: "", timedOut: false, failed: `the sandbox is required (sandbox.mode "on") but it does not work: ${st.why}` }
  await sb.ready()
  let c: JailedCommand
  try {
    c = jailedCommand(sb.jail(), o.sessionCwd, v.cwd, v.argv, o.env)
  } catch (e) {
    return { code: -1, out: "", timedOut: false, failed: clean((e as Error).message).slice(0, 200) }
  }
  const since = Date.now()
  try {
    return await runVerifier({ ...v, argv: c.argv }, { ...base, env: c.env, fd: c.fd })
  } finally {
    closeSync(c.fd)
    sb.afterCommand(since)
  }
}

/**
 * Las respuestas de la sesión por regla: "a" (ya no se pregunta) y "n" o un fallo al arrancar/colgarse (apagado). El
 * controlador pasa el MISMO objeto a las guardias del agente principal y a las de cada subagente: lo que se contestó en
 * uno vale para todos.
 */
export interface SessionAnswers {
  allowed: Set<string>
  off: Set<string>
}

export interface VerifyGuardOptions {
  /** La raíz del proyecto (cwd del verificador y base de los nombres que ve el modelo). */
  project: string
  /** La carpeta de trabajo (las rutas de las herramientas son relativas a ella). */
  cwd: string
  /** hooks.builtin.verify de la configuración del usuario; se lee en cada respuesta. */
  config: () => "auto" | false | ExtCommand[]
  /** Un programa del PATH confiable (trustedProgram), o null. */
  which: (bin: string) => string | null
  /** El permiso de una regla hasta que se permite en la sesión: "session" sí y ya no se pregunta (también una regla
   * de permissions.allow), true solo esta vez, false no (queda apagado en la sesión), null sin respuesta (Esc, el
   * diálogo se canceló: no corre esta vez). `v` y `toolId` (la tarjeta de la última edición) para el diálogo. */
  ask: (label: string, rule: string, v: VerifyCmd, toolId: string) => Promise<boolean | "session" | null>
  notice: (t: string) => void
  /** La línea en la tarjeta de la edición (hook-start/hook-end, como los hooks del usuario). */
  emit?: (e: AgentEvent) => void
  /** Se aborta con Esc. */
  signal?: () => AbortSignal
  /** config.providers: sus `keyEnv` tampoco llegan al entorno. */
  providers?: Record<string, { keyEnv?: string }>
  /** Las respuestas de la sesión compartidas con otras guardias (las del padre y sus hijos); sin ellas, unas propias. */
  session?: SessionAnswers
  /** La jaula de bash de la corrida: activa, el verificador corre dentro (runSandboxed). */
  sandbox?: () => BashSandbox | null | undefined
  /** Solo pruebas: en lugar de correr el proceso. */
  run?: (v: VerifyCmd) => Promise<VerifyRun>
  /** Solo pruebas: en lugar de detectVerifier. */
  detect?: (file: string) => VerifyCmd | null
}

interface Job {
  v: VerifyCmd
  files: string[]
  /** El archivo de la última edición (FILE de un comando propio). */
  file: string
  index: number
  id: string
}

export class VerifyGuard implements ToolGuard {
  readonly name = "verify"
  /** archivo → la última llamada que lo editó en esta respuesta */
  private edited = new Map<string, { index: number; id: string }>()
  private allowed: Set<string>
  private off: Set<string>
  /** Las líneas de la corrida anterior de cada verificador (lo nuevo en otros archivos sí cuenta). */
  private seen = new Map<string, Set<string>>()
  constructor(private o: VerifyGuardOptions) {
    this.allowed = o.session?.allowed ?? new Set()
    this.off = o.session?.off ?? new Set()
  }

  /** La ruta relativa al proyecto, o null si queda fuera (o en .chimp, lo único que edita el modo plan). */
  private rel(p: string): string | null {
    const inside = (root: string, file: string) => {
      const r = relative(root, file)
      return r !== "" && r !== ".." && !r.startsWith(".." + sep) && !isAbsolute(r) ? r : null
    }
    let r = inside(this.o.project, p)
    if (r === null) {
      try {
        r = inside(realpathSync(this.o.project), realpathSync(p))
      } catch {
        return null
      }
    }
    if (r === null || r.split(sep).includes(".chimp")) return null
    return r
  }

  async afterRun(c: GuardCall, out: ToolOutput): Promise<string | void> {
    if (!out.ok || (c.name !== "write_file" && c.name !== "edit_file")) return
    let paths: string[] = []
    try {
      paths = c.tool.paths(c.args, this.o.cwd)
    } catch {
      return
    }
    for (const p of paths) {
      if (this.rel(p) === null) continue
      this.edited.delete(p) // al final del orden: la última edición manda
      this.edited.set(p, { index: c.index, id: c.id })
    }
  }

  private detect(file: string): VerifyCmd | null {
    if (this.o.detect) return this.o.detect(file)
    return detectVerifier(file, this.o.project, { which: this.o.which, custom: this.o.config() })
  }

  private runOne(v: VerifyCmd, file: string): Promise<VerifyRun> {
    if (this.o.run) return this.o.run(v)
    const env = hookEnv({ project: this.o.project, file, ...(this.o.providers ? { providers: this.o.providers } : {}) })
    // sin entradas del proyecto en el PATH (node_modules/.bin, ./bin…): un comando propio no encuentra ahí sus programas
    env.PATH = autoAllowPath(this.o.project) ?? SAFE_PATH
    const signal = this.o.signal?.()
    return runSandboxed(v, { env, sandbox: this.o.sandbox?.(), sessionCwd: this.o.cwd, ...(signal ? { signal } : {}) })
  }

  async afterBatch(_calls: GuardCall[], results: CallResult[]): Promise<void> {
    const edited = [...this.edited]
    this.edited.clear()
    if (edited.length === 0 || this.o.signal?.().aborted) return
    // antirrebote: una corrida por verificador (por archivo si revisa un solo archivo), después de la última edición
    const jobs = new Map<string, Job>()
    for (const [file, at] of edited) {
      let v: VerifyCmd | null
      try {
        v = this.detect(file)
      } catch {
        continue
      }
      if (!v || this.off.has(v.rule)) continue
      const key = v.perFile ? `${v.rule}\0${file}` : v.rule
      const prev = jobs.get(key)
      if (!prev) jobs.set(key, { v, files: [file], file, index: at.index, id: at.id })
      else {
        prev.files.push(file)
        if (at.index >= prev.index) Object.assign(prev, { v, file, index: at.index, id: at.id })
      }
    }
    let runs = 0
    for (const job of jobs.values()) {
      const { v } = job
      if (this.o.signal?.().aborted || runs >= MAX_RUNS_PER_REPLY) break
      if (this.off.has(v.rule)) continue
      if (!this.allowed.has(v.rule)) {
        const a = await this.o.ask(v.label, v.rule, v, job.id)
        if (a === null) continue
        if (!a) {
          this.off.add(v.rule)
          this.o.notice(`the ${v.label} check is off for this session`)
          continue
        }
        if (a === "session") this.allowed.add(v.rule)
      }
      runs++
      this.o.emit?.({ type: "hook-start", toolId: job.id, name: this.name })
      const t0 = performance.now()
      const r = await this.runOne(v, job.file)
      const ms = performance.now() - t0
      const end = (ok: boolean, text?: string) => this.o.emit?.({ type: "hook-end", toolId: job.id, name: this.name, ok, ms, ...(text ? { text } : {}) })
      if (r.aborted || this.o.signal?.().aborted) {
        end(false)
        break
      }
      if (r.failed !== undefined) {
        this.off.add(v.rule)
        end(false)
        this.o.notice(`the ${v.label} check could not start and is off for this session (${r.failed})`)
        continue
      }
      if (r.timedOut) {
        this.off.add(v.rule)
        end(false)
        this.o.notice(`the ${v.label} check hung and is off for this session`)
        continue
      }
      const text = this.report(v, job, r)
      end(text === null, text ?? undefined)
      const res = results[job.index]
      if (text && res) res.content += `\n\n${text}`
    }
  }

  /** Lo que ve el modelo de una corrida, o null si no hay nada que decirle. */
  private report(v: VerifyCmd, job: Job, r: VerifyRun): string | null {
    const lines = clean(r.out)
      .split("\n")
      .map((l) => l.trimEnd())
      .filter((l) => l.trim() !== "")
    const key = v.perFile ? `${v.rule}\0${job.file}` : v.rule
    const before = this.seen.get(key)
    this.seen.set(key, new Set(lines))
    if (r.code === 0) return null
    const names = job.files.flatMap((f) => [this.rel(f) ?? f, f])
    const mine = lines.filter((l) => names.some((n) => mentions(l, n)))
    // en otros archivos: solo lo nuevo desde la corrida anterior (la primera vez, todo); un error viejo de otro archivo
    // no se repite en cada edición
    const others = lines.filter((l) => !names.some((n) => mentions(l, n)) && !before?.has(l))
    if (!v.perFile && mine.length === 0 && !others.some((l) => LOCATED.test(l))) return null
    const rel = this.rel(job.file) ?? job.file
    const body = summarizeVerify([...mine, ...others].join("\n"), [rel, ...names])
    if (!body) return null
    const text = `[hook verify]\n[verify ${v.label}] ${body}`
    return text.length > HOOK_TO_MODEL_MAX ? cutText(text, HOOK_TO_MODEL_MAX) : text
  }
}
