// El servidor de opencode 2.5.1 que chimp arranca (SP9 A1, spec §2.3): `opencode serve --stdio --port 0` con un lanzador
// inyectable (A2 da el de la jaula: jailedCommand + el filtro seccomp; aquí `directLauncher`, un spawn directo).
//
// - Entorno: `env` es el base (explícito; sin OPENCODE_PASSWORD aunque viniera) y `after` lo que el lanzador agrega
//   DESPUÉS de su filtro de entorno (el de la jaula quita OPENCODE_PASSWORD): la contraseña aleatoria (48 hex) y
//   XDG_{DATA,CONFIG,CACHE,STATE}_HOME en una carpeta dada (opencode no ve ~/.config/opencode del usuario). `xdgDir` es la
//   carpeta en este sistema (se vacía en cada arranque y se crean las cuatro con 0700: nada plantado ahí sobrevive); `xdgInside`, la ruta que ve el proceso (en la jaula,
//   /tmp/opencode-xdg). También en `after`: OPENCODE_LOCKDOWN_ENV (sin la configuración del proyecto, sin la
//   compatibilidad con Claude Code, sin actualizarse solo).
// - Arranque: la primera línea de stdout es `{"url":"http://127.0.0.1:PUERTO"}` (tope `startTimeoutMs`, 10 s); después
//   stdout se sigue drenando y stderr se guarda (solo el final, sin la contraseña). `GET /api/info` tiene que dar la versión
//   fija (la API cambió en 2.0 y 2.4.4): si no, se apaga y se lanza un error claro.
// - Red: este módulo es el ÚNICO que crea la capacidad loopback (createLoopbackEgress, test/architecture.test.ts), atada al
//   origen exacto de esa línea `{"url":…}`; el cliente solo habla por ella (nunca por el Egress general, que no abre
//   loopback). Cada petición que no es el SSE tiene `requestTimeoutMs` (15 s).
// - waitModel: sondea `/api/model` hasta que liste el modelo (tope 10 s: models.dev tarda ~1–1.5 s); su `signal` corta
//   también la petición en curso.
// - Apagado: cerrar stdin (el arriendo: opencode sale con 0 en <1 s); si no sale en `killAfterMs` (3 s), SIGKILL al grupo
//   (el lanzador directo lo arranca como líder de su grupo) y al proceso.
// La contraseña nunca sale de aquí hacia chimp: la tienen el cliente (campo privado) y el entorno del proceso; stderrTail
// quita la contraseña y su Basic en base64.
//
// LÍMITE CONOCIDO (la contraseña frente a lo que opencode corre): OPENCODE_PASSWORD está en el entorno del proceso de
// opencode. En 2.5.1 no pasa al `env` de los comandos de shell que corre el modelo (medido en vivo: `env | grep -c` da 0),
// pero cualquier proceso del mismo usuario en la misma jaula puede leer /proc/<pid>/environ del servidor (medido en vivo:
// desde un comando de shell de opencode, 1 proceso con la variable). Un comando que la lea puede llamar a la API del
// servidor con ella y contestarse sus propios permisos o cambiar las reglas de la sesión: los permisos de opencode (las
// reglas `ask` de chimp) son una ayuda para el usuario, NO una barrera de seguridad contra el modelo. La barrera real es
// la jaula de chimp (A2: jailedCommand + seccomp: qué archivos ve, a dónde puede conectarse, sin salir del proyecto). La
// prueba en vivo (test/live/opencode.test.ts) registra las dos cuentas (nunca el valor).
import { randomBytes } from "node:crypto"
import { chmodSync, lstatSync, mkdirSync } from "node:fs"
import { join } from "node:path"
import { createLoopbackEgress, type LoopbackContext } from "../net/egress"
import { isIpLiteral, isLoopbackHost, normalizeHost } from "../net/url-safety"
import { workerPath } from "../permissions"
import { removeTree } from "../sandbox/runtime"
import { OpencodeClient, OpencodeError, parseModelRef } from "./client"

export { parseModelRef }

/** La única versión con la que chimp habla (spec SP9 §2.1). */
export const OPENCODE_VERSION = "2.5.1"

/** El proceso que devuelve un lanzador (la forma de un Subprocess de Bun con stdin/stdout/stderr en "pipe"). */
export interface OpencodeProcess {
  pid: number
  stdin: { end(): unknown }
  stdout: ReadableStream<Uint8Array>
  stderr?: ReadableStream<Uint8Array> | null
  exited: Promise<number>
  kill(signal?: number | NodeJS.Signals): void
}

/**
 * Arranca `argv` en `cwd` con `env` (ya explícito) + `after` (agregado DESPUÉS de cualquier filtro de entorno del lanzador).
 * stdin, stdout y stderr en pipe. Puede lanzar (binario que no existe, jaula que no se pudo preparar).
 */
export type OpencodeLauncher = (argv: string[], o: { cwd: string; env: Record<string, string>; after: Record<string, string> }) => OpencodeProcess

/** El lanzador sin jaula (pruebas, `jail: false`): líder de su propio grupo, para poder matar el grupo al apagar. */
export const directLauncher: OpencodeLauncher = (argv, o) => Bun.spawn(argv, { cwd: o.cwd, env: { ...o.env, ...o.after }, stdin: "pipe", stdout: "pipe", stderr: "pipe", detached: true })

/**
 * Lo que opencode NO lee (van en `after`: el filtro de entorno de la jaula no las ve): la configuración del proyecto
 * (`opencode.json`, `.opencode/` desde cwd hacia arriba: plugins que corren al arrancar, MCP, permisos, un baseURL que
 * desviaría la tarea; 2.5.1 lee `OPENCODE_CONFIG_PROJECT_DISABLE ?? OPENCODE_DISABLE_PROJECT_CONFIG`, por eso las dos), la
 * compatibilidad con Claude Code (`~/.claude/CLAUDE.md` y sus skills irían a Zen) y la actualización sola (versión fija).
 * Nombres verificados en el binario 2.5.1 (`strings`); "1" es verdadero para opencode.
 */
export const OPENCODE_LOCKDOWN_ENV: Readonly<Record<string, string>> = Object.freeze({
  OPENCODE_DISABLE_PROJECT_CONFIG: "1",
  OPENCODE_CONFIG_PROJECT_DISABLE: "1",
  OPENCODE_DISABLE_CLAUDE_CODE: "1",
  OPENCODE_DISABLE_AUTOUPDATE: "1",
})

/**
 * Las variables base de opencode desde un entorno: solo PATH, HOME, LANG, USER, LOGNAME, SHELL y TERM ("dumb"). Con
 * `project`, el PATH pierde las entradas vacías, relativas y las de dentro del proyecto (workerPath, la misma regla con
 * la que la política auto-permite comandos de solo lectura): el programa que opencode corre es el que se verificó.
 */
export function opencodeBaseEnv(env: Record<string, string | undefined>, project?: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const k of ["PATH", "HOME", "LANG", "USER", "LOGNAME", "SHELL"]) {
    const v = env[k]
    if (typeof v === "string" && v !== "") out[k] = v
  }
  if (project !== undefined && out.PATH !== undefined) {
    const safe = workerPath(out.PATH, project)
    if (safe) out.PATH = safe
    else delete out.PATH
  }
  out.PATH ??= "/usr/local/bin:/usr/bin:/bin"
  out.TERM = "dumb"
  return out
}

export interface StartOpencodeOptions {
  /** El binario (`~/.opencode/bin/opencode`). */
  bin: string
  /** El proyecto: cwd del proceso y location.directory de las peticiones. */
  project: string
  /** El entorno base (explícito). */
  env: Record<string, string>
  /** La carpeta XDG en este sistema: se vacía al arrancar y data/config/cache/state se crean con 0700. */
  xdgDir: string
  /** La misma carpeta como la ve el proceso (dentro de la jaula); por omisión `xdgDir`. */
  xdgInside?: string
  launch?: OpencodeLauncher
  /** Lo que necesita la capacidad loopback que se crea aquí (los valores cargados, para redactar los cuerpos; el log). */
  loopback: LoopbackContext
  /** Por omisión OPENCODE_VERSION. */
  version?: string
  /** Tope para la línea `{"url":…}` (10 s). */
  startTimeoutMs?: number
  /** Tope de cada petición que no es el SSE (OPENCODE_REQUEST_TIMEOUT_MS, 15 s). */
  requestTimeoutMs?: number
  /** Espera tras cerrar stdin antes de matar el grupo (3 s). */
  killAfterMs?: number
}

export interface OpencodeServer {
  url: string
  pid: number
  version: string
  client: OpencodeClient
  /** El código de salida (o la señal como número negativo de Bun) cuando el proceso termina. */
  exited: Promise<number>
  /** Sondea /api/model hasta que liste `model` ("proveedor/modelo"); tope `timeoutMs` (10 s). */
  waitModel(model: string, o?: { timeoutMs?: number; signal?: AbortSignal }): Promise<void>
  /** El final de stderr (sin la contraseña). */
  stderrTail(): string
  /** Cierra stdin; mata el grupo si no sale a tiempo. Idempotente. */
  stop(): Promise<void>
}

const START_TIMEOUT_MS = 10_000
const MODEL_TIMEOUT_MS = 10_000
const KILL_AFTER_MS = 3_000
const MODEL_POLL_MS = 200
/** Tope de lo que se guarda de stderr y de una línea de stdout antes de la url. */
const MAX_STDERR = 4096
const MAX_LINE = 64 * 1024

/** La url de una línea `{"url":…}` si es http(s) a una dirección loopback literal; si no, null. */
function urlOf(line: string): string | null {
  let j: unknown
  try {
    j = JSON.parse(line)
  } catch {
    return null
  }
  const u = j !== null && typeof j === "object" ? (j as { url?: unknown }).url : undefined
  if (typeof u !== "string") return null
  try {
    const p = new URL(u)
    const h = normalizeHost(p.hostname)
    if ((p.protocol === "http:" || p.protocol === "https:") && isIpLiteral(h) && isLoopbackHost(h) && !p.username && !p.password) return p.origin
  } catch {}
  return null
}

function killGroup(pid: number) {
  for (const target of [-pid, pid]) {
    try {
      process.kill(target, "SIGKILL")
    } catch {
      // ya no existe
    }
  }
}

/** Arranca el servidor, lee su url y comprueba la versión. Lanza OpencodeError (y deja el proceso apagado) si algo falla. */
export async function startOpencode(o: StartOpencodeOptions): Promise<OpencodeServer> {
  const want = o.version ?? OPENCODE_VERSION
  const password = randomBytes(24).toString("hex")
  const inside = o.xdgInside ?? o.xdgDir
  const after: Record<string, string> = {}
  // La carpeta XDG se vacía y se crea otra vez en cada arranque: en la jaula vive en la carpeta /tmp de la sesión, que
  // los comandos de bash de chimp (y los del propio opencode) también escriben. Un plugin o una config plantados ahí
  // (config/opencode/plugin/*, config/opencode/opencode.json, data/opencode/bin/*, cache/opencode/node_modules/*)
  // correrían con red en el siguiente arranque del servidor. Cada arranque queda como el primero de la sesión.
  // removeTree no sigue enlaces: si la carpeta misma es un enlace plantado, se borra el enlace, nunca su destino.
  removeTree(o.xdgDir)
  mkdirSync(o.xdgDir, { recursive: true, mode: 0o700 })
  const top = lstatSync(o.xdgDir)
  if (!top.isDirectory() || top.isSymbolicLink()) throw new OpencodeError(`could not prepare opencode's XDG folder ${o.xdgDir}: it is not a plain folder`)
  chmodSync(o.xdgDir, 0o700)
  for (const d of ["data", "config", "cache", "state"]) {
    const dir = join(o.xdgDir, d)
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    chmodSync(dir, 0o700)
    after[`XDG_${d.toUpperCase()}_HOME`] = join(inside, d)
  }
  Object.assign(after, OPENCODE_LOCKDOWN_ENV)
  after.OPENCODE_PASSWORD = password
  const env = { ...o.env }
  delete env.OPENCODE_PASSWORD

  let proc: OpencodeProcess
  try {
    proc = (o.launch ?? directLauncher)([o.bin, "serve", "--stdio", "--port", "0"], { cwd: o.project, env, after })
  } catch (e) {
    throw new OpencodeError(`could not start opencode (${o.bin}): ${(e as Error).message}`)
  }
  const basic = Buffer.from(`opencode:${password}`).toString("base64")
  const scrub = (s: string) => s.split(password).join("[REDACTED]").split(basic).join("[REDACTED]")
  let stderr = ""
  if (proc.stderr) {
    const err = proc.stderr
    void (async () => {
      const dec = new TextDecoder()
      try {
        for await (const c of err) {
          stderr = (stderr + dec.decode(c, { stream: true })).slice(-2 * MAX_STDERR)
        }
      } catch {
        // el proceso se fue
      }
    })()
  }
  const stderrTail = () => scrub(stderr).slice(-MAX_STDERR)

  let stopping: Promise<void> | null = null
  const killAfter = o.killAfterMs ?? KILL_AFTER_MS
  const stop = (): Promise<void> => {
    stopping ??= (async () => {
      try {
        proc.stdin.end()
      } catch {
        // stdin ya cerrado
      }
      let timer: ReturnType<typeof setTimeout> | undefined
      const out = await Promise.race([proc.exited.then(() => true), new Promise<boolean>((r) => (timer = setTimeout(() => r(false), killAfter)))])
      clearTimeout(timer)
      if (!out) {
        killGroup(proc.pid)
        await Promise.race([proc.exited, new Promise((r) => setTimeout(r, 2000))])
      }
    })()
    return stopping
  }

  // la línea {"url":…}
  const reader = proc.stdout.getReader()
  let url: string | null = null
  try {
    url = await readUrl(reader, o.startTimeoutMs ?? START_TIMEOUT_MS, proc.exited)
  } catch (e) {
    await stop()
    const tail = stderrTail().trim()
    throw new OpencodeError(`opencode did not start: ${(e as Error).message}${tail ? ` (stderr: ${tail.slice(-500)})` : ""}`)
  }
  // seguir drenando stdout (si se llena el pipe, el servidor se traba)
  void (async () => {
    try {
      for (;;) if ((await reader.read()).done) break
    } catch {
      // el proceso se fue
    }
  })()

  let client: OpencodeClient
  let version: string
  try {
    // la capacidad loopback, atada al origen exacto que el servidor anunció
    client = new OpencodeClient({ url, password, egress: createLoopbackEgress(url, o.loopback), ...(o.requestTimeoutMs !== undefined ? { timeoutMs: o.requestTimeoutMs } : {}) })
    version = (await client.info()).version
  } catch (e) {
    await stop()
    throw e instanceof OpencodeError ? e : new OpencodeError(`opencode did not answer /api/info: ${(e as Error).message}`)
  }
  if (version !== want) {
    await stop()
    throw new OpencodeError(`opencode ${version} is running, but chimp needs opencode ${want} (its server API changes between versions); install it with: curl -fsSL https://opencode.ai/v2/install | bash -s -- --version ${want}`)
  }

  const waitModel = async (model: string, w: { timeoutMs?: number; signal?: AbortSignal } = {}): Promise<void> => {
    const ref = parseModelRef(model)
    const deadline = Date.now() + (w.timeoutMs ?? MODEL_TIMEOUT_MS)
    let listed: string[] = []
    const cancelled = () => new OpencodeError("cancelled while waiting for the opencode models")
    for (;;) {
      if (w.signal?.aborted) throw cancelled()
      // la petición en curso tampoco pasa del tope de waitModel ni de la señal de quien espera
      const dl = AbortSignal.timeout(Math.max(1, deadline - Date.now()))
      try {
        listed = (await client.models(o.project, { signal: w.signal ? AbortSignal.any([w.signal, dl]) : dl })).map((m) => `${m.providerID}/${m.id}`)
      } catch (e) {
        if (w.signal?.aborted) throw cancelled()
        if (dl.aborted) break
        throw e
      }
      if (listed.includes(`${ref.providerID}/${ref.id}`)) return
      if (Date.now() + MODEL_POLL_MS > deadline) break
      await Bun.sleep(MODEL_POLL_MS)
    }
    const shown = listed.length ? listed.slice(0, 20).join(", ") : "none yet"
    throw new OpencodeError(`the model ${model} is not available in opencode (listed: ${shown})`)
  }

  const server: OpencodeServer = { url, pid: proc.pid, version, client, exited: proc.exited, waitModel, stderrTail, stop }
  return server
}

/** Lee líneas de stdout hasta una `{"url":…}` válida; lanza si se acaba el tiempo, se cierra stdout o el proceso sale. */
async function readUrl(reader: ReadableStreamDefaultReader<Uint8Array>, timeoutMs: number, exited: Promise<number>): Promise<string> {
  const dec = new TextDecoder()
  let buf = ""
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<"timeout">((r) => (timer = setTimeout(() => r("timeout"), timeoutMs)))
  try {
    for (;;) {
      const r = await Promise.race([reader.read(), timeout])
      if (r === "timeout") throw new Error(`no {"url":…} line within ${Math.round(timeoutMs / 100) / 10} s`)
      if (r.done) {
        const code = await Promise.race([exited, new Promise<null>((ok) => setTimeout(() => ok(null), 500))])
        throw new Error(`stdout closed before the {"url":…} line${code !== null ? ` (exit ${code})` : ""}`)
      }
      buf += dec.decode(r.value, { stream: true })
      let nl: number
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl).trim()
        buf = buf.slice(nl + 1)
        const u = urlOf(line)
        if (u) return u
      }
      if (buf.length > MAX_LINE) throw new Error("stdout sent a line too long before the url")
    }
  } finally {
    clearTimeout(timer)
  }
}
