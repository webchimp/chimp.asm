// Argumentos de la línea de comandos de chimp y las comprobaciones de `chimp --doctor`.
import { accessSync, closeSync, constants, fstatSync, openSync, readSync, statSync } from "node:fs"
import { isAbsolute, join, resolve } from "node:path"
import { DEFAULT_API_PORT } from "./api/server"
import { THEME_NAMES, type ChimpConfig, type ThemeName } from "./config"
import { cacheStats, dirProblem } from "./engine/prefix-cache"
import type { PrivacyLevel } from "./providers/types"

export interface CliArgs {
  help: boolean
  /** Muestra las rutas resueltas (configuración, datos, motor, modelo) y sale. */
  doctor: boolean
  /** --doctor --probe [ref…]: una llamada mínima por modelo; vacío = los modelos de las cadenas (spec §6.3). */
  probe?: string[]
  model?: string
  engine?: string
  threads?: number
  ctx?: number
  theme?: ThemeName
  noThink: boolean
  /** --dangerously-skip-permissions: la corrida empieza en el modo bypass (ningún diálogo de permiso). */
  skipPermissions: boolean
  /** --ready-timeout: espera mínima del READY en segundos (0 = sin límite). */
  readyTimeout?: number
  resume?: string
  /** Guion del motor falso ("" = el de demostración, scripts/demo.json). */
  fake?: string
  /** --set-key P [--remove]: guarda (o quita) la llave del proveedor P en secrets.json y sale. */
  setKey?: { provider: string; remove: boolean }
  /** --consent all|P [--remove]: da (o retira) el consentimiento global del proveedor P (o de todos) y sale. */
  consent?: { target: string; remove: boolean }
  /** `chimp serve-api [--port N] [--host H] [--local] [--privacy L]`: el endpoint compatible con OpenAI (spec SP9 §3),
   * sin TUI. `privacy`: solo endurece el nivel (el más estricto de la config; api/backend.ts serveApiPrivacy). */
  serveApi?: { port: number; host: string; local: boolean; privacy?: PrivacyLevel }
  /** `chimp --setup-opencode [--port N]`: registra chimp (serve-api en ese puerto) como proveedor de opencode y sale. */
  setupOpencode?: { port: number }
}

/** Los niveles que acepta `--privacy` de serve-api ("ask" no: el servidor no pregunta). */
const PRIVACY_LEVELS: readonly PrivacyLevel[] = ["local", "no-train", "any"]
/** Los hosts que acepta `--host` de serve-api: solo loopback ("localhost" es 127.0.0.1). */
const SERVE_API_HOSTS: Record<string, string> = { "127.0.0.1": "127.0.0.1", localhost: "127.0.0.1", "::1": "::1" }

export const USAGE = `chimp — a coding agent on chimp.asm (Qwen3-30B-A3B on your CPU) or free cloud models

usage: chimp [options]
       chimp serve-api [--port N] [--host 127.0.0.1] [--local] [--privacy local|no-train|any]
  --model PATH      .asmbin model (default: config modelPath or $ASMBIN)
  --engine PATH     asm-moe binary (default: build/asm-moe of the repo)
  -t, --threads N   engine threads
  --ctx N           context size (default 32768)
  --theme NAME      ${THEME_NAMES.join(" | ")}
  --no-think        start with thinking off
  --dangerously-skip-permissions  this run never asks for permission: every tool call runs, outside the
                    project too (deny rules and plan mode still deny; /permissions to go back)
  --ready-timeout S wait at least S seconds for the engine to load the model (0 = no limit;
                    by default the larger of 120 s, the model read at 40 MB/s and 3 x the last load)
  --resume [ID]     resume the latest session of this folder (or ID)
  --fake [SCRIPT]   use the fake engine with a JSON script (demo script by default)
  --doctor          show the resolved paths and check the engine and the model
  --probe [P:M…]    with --doctor: one minimal request (max_tokens 1) per chain model, or only the named ones;
                    models with fewer than 100 free requests a day only when named
  --set-key P [--remove]  save (or remove) the API key of provider P in ~/.config/chimp/secrets.json, typed without echo
  --consent all|P [--remove]  give (or withdraw) consent to send project data to provider P (or all of them), once
                    for every project (~/.config/chimp/consent.json)
  --setup-opencode [--port N]  register chimp serve-api (127.0.0.1, port ${DEFAULT_API_PORT} by default; not --host ::1) as
                    the "chimp" provider in ~/.config/opencode/opencode.json (backup first; the key goes by reference,
                    never copied); with serve-api running and publishing no models it changes nothing and says why
  -h, --help        this help

serve-api: an OpenAI-compatible endpoint (/v1/models, /v1/chat/completions) on 127.0.0.1 (port ${DEFAULT_API_PORT} by default,
  loopback only) backed by chimp's router: chimp/auto, chimp/fast and chimp/vision (free cloud models with fallback;
  saved consent only), plus chimp/local with --local (loads the local engine). No TUI. Key (Authorization: Bearer):
  ~/.config/chimp/api-key, created on first run (mode 600). It serves clients in any folder, so its privacy level is
  the strictest of privacy.default and every privacy.projects level in ~/.config/chimp/config.json ("ask", the
  default, counts as local: no cloud models; <repo>/.chimp/config.json does not apply); --privacy can only make it
  stricter.

config: ~/.config/chimp/config.json · sessions: ~/.local/share/chimp/sessions/`

export class CliError extends Error {}

/** Tope de --ready-timeout (24 h, el mismo que readyTimeoutMs en config.json). */
export const MAX_READY_TIMEOUT_S = 86_400

export function parseArgs(argv: string[]): CliArgs {
  const a: CliArgs = { help: false, doctor: false, noThink: false, skipPermissions: false }
  let remove = false
  const need = (i: number, flag: string) => {
    const v = argv[i + 1]
    if (v === undefined || v.startsWith("--")) throw new CliError(`${flag} needs a value`)
    return v
  }
  const num = (v: string, flag: string) => {
    const n = Number(v)
    if (!/^\d+$/.test(v) || !Number.isSafeInteger(n) || n <= 0) throw new CliError(`${flag} must be a positive integer`)
    return n
  }
  /** Valor opcional: el siguiente argumento si no parece una opción. */
  const optional = (i: number): string | undefined => {
    const v = argv[i + 1]
    return v !== undefined && !v.startsWith("-") ? v : undefined
  }
  // el subcomando va primero: `chimp serve-api …`
  let start = 0
  const serve: CliArgs["serveApi"] = argv[0] === "serve-api" ? { port: DEFAULT_API_PORT, host: "127.0.0.1", local: false } : undefined
  if (serve) {
    a.serveApi = serve
    start = 1
  }
  const onlyServe = (flag: string) => {
    if (!serve) throw new CliError(`${flag} goes with chimp serve-api`)
    return serve
  }
  // --port vale para serve-api o --setup-opencode, el que venga (en cualquier orden)
  let port: number | undefined
  for (let i = start; i < argv.length; i++) {
    const f = argv[i]!
    switch (f) {
      case "--port": {
        const v = need(i++, f)
        const n = Number(v)
        if (!/^\d+$/.test(v) || n < 1 || n > 65535) throw new CliError(`${f} must be a port from 1 to 65535`)
        port = n
        break
      }
      case "--setup-opencode":
        a.setupOpencode = { port: DEFAULT_API_PORT }
        break
      case "--host": {
        const s = onlyServe(f)
        const v = need(i++, f)
        if (!Object.hasOwn(SERVE_API_HOSTS, v)) throw new CliError(`${f} must be a loopback address (127.0.0.1, localhost or ::1): serve-api never listens on the network`)
        s.host = SERVE_API_HOSTS[v]!
        break
      }
      case "--local":
        onlyServe(f).local = true
        break
      case "--privacy": {
        const s = onlyServe(f)
        const v = need(i++, f) as PrivacyLevel
        if (!PRIVACY_LEVELS.includes(v)) throw new CliError(`${f} must be local, no-train or any (it can only make the configured level stricter)`)
        s.privacy = v
        break
      }
      case "-h":
      case "--help":
        a.help = true
        break
      case "--doctor":
        a.doctor = true
        break
      case "--probe": {
        // los modelos nombrados: cada argumento siguiente que no parece una opción
        const named: string[] = []
        for (let v = optional(i); v !== undefined; v = optional(i)) {
          named.push(v)
          i++
        }
        a.probe = named
        break
      }
      case "--model":
        a.model = need(i++, f)
        break
      case "--engine":
        a.engine = need(i++, f)
        break
      case "-t":
      case "--threads":
        a.threads = num(need(i++, f), f)
        break
      case "--ctx":
        a.ctx = num(need(i++, f), f)
        break
      case "--theme": {
        const v = need(i++, f) as ThemeName
        if (!THEME_NAMES.includes(v)) throw new CliError(`unknown theme "${v}" (${THEME_NAMES.join(", ")})`)
        a.theme = v
        break
      }
      case "--no-think":
        a.noThink = true
        break
      case "--dangerously-skip-permissions":
        a.skipPermissions = true
        break
      case "--ready-timeout": {
        const v = need(i++, f)
        const n = Number(v)
        if (!/^\d+$/.test(v) || !Number.isSafeInteger(n) || n > MAX_READY_TIMEOUT_S)
          throw new CliError(`${f} must be a number of seconds from 0 (no limit) to ${MAX_READY_TIMEOUT_S}`)
        a.readyTimeout = n
        break
      }
      case "--resume": {
        const v = optional(i)
        a.resume = v ?? "latest"
        if (v !== undefined) i++
        break
      }
      case "--fake": {
        const v = optional(i)
        a.fake = v ?? ""
        if (v !== undefined) i++
        break
      }
      case "--set-key":
        a.setKey = { provider: need(i++, f), remove: false }
        break
      case "--consent":
        a.consent = { target: need(i++, f), remove: false }
        break
      case "--remove":
        remove = true
        break
      default:
        throw new CliError(`unknown option ${f} (chimp --help)`)
    }
  }
  if (port !== undefined) {
    if (serve) serve.port = port
    else if (a.setupOpencode) a.setupOpencode.port = port
    else throw new CliError("--port goes with chimp serve-api or chimp --setup-opencode")
  }
  // --setup-opencode es una corrida aparte (solo con --port)
  if (
    a.setupOpencode &&
    (serve || a.doctor || a.probe || a.setKey || a.consent || a.resume !== undefined || a.fake !== undefined || a.skipPermissions || a.theme !== undefined ||
      a.model !== undefined || a.engine !== undefined || a.threads !== undefined || a.ctx !== undefined || a.noThink || a.readyTimeout !== undefined)
  )
    throw new CliError("chimp --setup-opencode takes only --port (the port of chimp serve-api)")
  // --remove vale para --set-key o --consent, el que venga (en cualquier orden)
  if (remove) {
    if (!a.setKey && !a.consent) throw new CliError("--remove goes with --set-key PROVIDER or --consent PROVIDER|all")
    if (a.setKey) a.setKey.remove = true
    if (a.consent) a.consent.remove = true
  }
  // las opciones de la TUI (o de otra corrida) no van con serve-api: no harían nada
  if (serve && (a.doctor || a.probe || a.setKey || a.consent || a.resume !== undefined || a.skipPermissions || a.theme !== undefined))
    throw new CliError("chimp serve-api takes only --port, --host, --local, --privacy and the engine options (--model, --engine, -t, --ctx, --no-think, --ready-timeout, --fake)")
  if (a.setKey && a.consent) throw new CliError("--set-key and --consent go in separate runs")
  if (a.probe && !a.doctor) throw new CliError("--probe goes with --doctor (chimp --doctor --probe [provider:model…])")
  return a
}

/** Una ruta de la línea de comandos, absoluta respecto a la carpeta desde la que se lanzó chimp. */
function abs(p: string, base: string): string {
  return isAbsolute(p) ? p : resolve(base, p)
}

/** La configuración con las opciones de la línea de comandos encima. Solo las rutas relativas de `--model` y
 * `--engine` se resuelven contra `base`, la carpeta desde la que se lanzó chimp (el usuario las escribió ahí);
 * las de config.json ya vienen absolutas de loadConfig (relativas a la carpeta del archivo). */
export function applyArgs(cfg: ChimpConfig, a: CliArgs, base: string = process.cwd()): ChimpConfig {
  return {
    ...cfg,
    modelPath: a.model !== undefined ? abs(a.model, base) : cfg.modelPath,
    enginePath: a.engine !== undefined ? abs(a.engine, base) : cfg.enginePath,
    threads: a.threads ?? cfg.threads,
    ctx: a.ctx ?? cfg.ctx,
    theme: a.theme ?? cfg.theme,
    think: a.noThink ? false : cfg.think,
    readyTimeoutMs: a.readyTimeout !== undefined ? a.readyTimeout * 1000 : cfg.readyTimeoutMs,
  }
}

export function engineCommand(cfg: ChimpConfig): string[] {
  const cmd = [cfg.enginePath, "-m", cfg.modelPath, "--serve"]
  if (cfg.threads > 0) cmd.push("-t", String(cfg.threads))
  if (cfg.ctx > 0) cmd.push("--ctx", String(cfg.ctx))
  return cmd
}

/** Resultado de una comprobación de --doctor: `ok` con un detalle, o el problema. */
export type Check = { ok: true; detail: string } | { ok: false; problem: string }

const code = (e: unknown) => (e as NodeJS.ErrnoException | undefined)?.code ?? String(e)

/** El motor: un archivo regular que se puede ejecutar. */
export function checkEngine(path: string): Check {
  let st
  try {
    st = statSync(path)
  } catch (e) {
    return { ok: false, problem: code(e) === "ENOENT" ? "MISSING" : `cannot read it (${code(e)})` }
  }
  if (!st.isFile()) return { ok: false, problem: "not a regular file" }
  try {
    accessSync(path, constants.X_OK)
  } catch {
    return { ok: false, problem: "not executable (chmod +x, or run \"make moe\" again)" }
  }
  return { ok: true, detail: `ok, ${Math.round(st.size / 1000)} KB` }
}

/** Cabecera de .asmbin v3 (tools/asmbin.py, moe/model.asm): "ASML", versión u32 en 4, file_size u64 en 128,
 * flags u32 en 68 (el motor exige QK-Norm | normalizar el top-k = 3). */
export const ASMBIN_MAGIC = "ASML"
export const ASMBIN_VERSION = 3
export const ASMBIN_HEADER_SIZE = 256
export const ASMBIN_FLAGS = 3

/** El modelo: un archivo regular no vacío con la cabecera de .asmbin v3 que el motor acepta (solo se leen
 * los primeros 256 bytes; nunca se carga el modelo). */
export function checkModel(path: string): Check {
  let fd: number
  try {
    fd = openSync(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0))
  } catch (e) {
    return { ok: false, problem: code(e) === "ENOENT" ? "MISSING" : `cannot read it (${code(e)})` }
  }
  try {
    const st = fstatSync(fd)
    if (!st.isFile()) return { ok: false, problem: "not a regular file" }
    if (st.size === 0) return { ok: false, problem: "empty file" }
    const h = Buffer.alloc(ASMBIN_HEADER_SIZE)
    const n = readSync(fd, h, 0, ASMBIN_HEADER_SIZE, 0)
    // lo que se leyó de la marca debe coincidir con "ASML" (un archivo de 1 a 7 bytes que empieza así está cortado)
    const head = h.toString("latin1", 0, Math.min(n, ASMBIN_MAGIC.length))
    if (n === 0 || head !== ASMBIN_MAGIC.slice(0, head.length))
      return { ok: false, problem: `not an .asmbin model (no "${ASMBIN_MAGIC}" header; convert the GGUF with tools/export_gguf.py)` }
    const truncated = { ok: false, problem: `truncated: ${st.size} bytes, smaller than the ${ASMBIN_HEADER_SIZE}-byte header` } as const
    if (n < 8) return truncated
    const version = h.readUInt32LE(4)
    if (version !== ASMBIN_VERSION) return { ok: false, problem: `.asmbin version ${version}; the engine reads version ${ASMBIN_VERSION} (convert it again)` }
    if (n < ASMBIN_HEADER_SIZE) return truncated
    const declared = h.readBigUInt64LE(128)
    if (declared !== BigInt(st.size))
      return { ok: false, problem: `truncated or damaged: the header says ${declared} bytes, the file has ${st.size}` }
    const flags = h.readUInt32LE(68)
    if (flags !== ASMBIN_FLAGS) return { ok: false, problem: `unsupported model flags ${flags} (the engine needs ${ASMBIN_FLAGS})` }
    return { ok: true, detail: `ok, ${(st.size / 1e9).toFixed(1)} GB, asmbin v${version}` }
  } catch (e) {
    return { ok: false, problem: `cannot read it (${code(e)})` }
  } finally {
    closeSync(fd)
  }
}

/**
 * La línea de las sesiones de terminal (SP10) de `chimp --doctor`: el tmux de confianza y su versión, el tope por proyecto
 * y dónde viven los sockets; apagadas (sessions.enabled false); o sin tmux ≥ 3.3, por qué y cómo instalarlo (sin él las
 * herramientas session_* no se ofrecen). `c` es checkTmux (term/sessions.ts).
 */
export function sessionsDoctorLine(s: { enabled: "auto" | boolean; max: number }, c: { ok: true; bin: string; version: string } | { ok: false; why: string; off?: true }, stateDir: string): string {
  if (c.ok) return `  sessions  ${c.version} ✓ (${c.bin}) · up to ${s.max} per project · sockets in ${stateDir}`
  if (c.off) return "  sessions  off (sessions.enabled)"
  return `  sessions  not available: ${c.why}${s.enabled === true ? " (sessions.enabled is true)" : ""}; the session_* tools are not offered`
}

/**
 * La línea del panel lateral (SP10 §4) de `chimp --doctor`: wt.exe ya resuelto (dentro de Windows Terminal), el tamaño y
 * si se abre solo (sessions.autoSplit); fuera de Windows Terminal o sin wt.exe, por qué y la alternativa (/attach).
 * `c` es checkPane (term/pane.ts); nunca lanza wt.exe.
 */
export function paneDoctorLine(s: { autoSplit: boolean; splitSize: number }, c: { ok: true; wt: string; distro: string; user: string } | { ok: false; why: string; outside?: true }): string {
  if (c.ok)
    return `  pane      Windows Terminal ✓ (${c.wt}) · split-pane on the right at ${s.splitSize} · ${s.autoSplit ? "opens with the first session and /sessions new (autoSplit)" : "/split opens it (autoSplit off)"} · wsl.exe -d ${c.distro} -u ${c.user}`
  return `  pane      ${c.outside ? c.why : `not available: ${c.why}`}; /attach shows the sessions in this terminal`
}

/** La línea de la caché de prefijo de `chimp --doctor`. */
export function prefixLine(cfg: ChimpConfig, dir: string): string {
  if (!cfg.prefixCache) return `  prefix    ${dir} (off)`
  const s = cacheStats(dir)
  const bad = dirProblem(dir)
  if (bad) return `  prefix    ${dir} (DISABLED: ${bad})`
  return `  prefix    ${dir} (${s.entries} entries, ${Math.round(s.bytes / 1048576)} MB of ${cfg.prefixCacheMaxMB} MB)`
}

/** El guion de demostración del motor falso (`chimp --fake`). */
export const DEMO_SCRIPT = join(import.meta.dir, "..", "scripts", "demo.json")

/** Comando del motor falso: el mismo Bun, sin cargar .env ni bunfig.toml de ninguna carpeta. */
export function fakeEngineCommand(script: string, o: { loadMs?: number; tokDelayMs?: number; ctx?: number } = {}): string[] {
  return [
    process.execPath,
    "--no-env-file",
    "--config=/dev/null",
    join(import.meta.dir, "engine", "fake-engine.ts"),
    "--script",
    script,
    "--load-ms",
    String(o.loadMs ?? 1200),
    "--tok-delay-ms",
    String(o.tokDelayMs ?? 12),
    "--ctx",
    String(o.ctx ?? 32768),
  ]
}
