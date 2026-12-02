// Configuración de chimp: ~/.config/chimp/config.json (o $XDG_CONFIG_HOME/chimp/config.json).
import { appendFileSync, chmodSync, closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readSync, renameSync, statSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, isAbsolute, join, resolve } from "node:path"
import { ConfigError } from "./config-error"
import { applySection, defaultSections, looksLikeSecretKey, SECTION_NAMES, secretKeyError, type Sections } from "./config-sections"
import { isPermissionMode, PERMISSION_MODES, type PermissionMode } from "./control/permission-modes"
import { ALL_TOOLS } from "./tools/registry"
import { writeAtomic } from "./tools/util"
import { chimpConfigDir, xdgBase } from "./xdg"

export const THEME_NAMES = ["tokyo-night", "dracula", "catppuccin-mocha", "gruvbox-dark"] as const
export type ThemeName = (typeof THEME_NAMES)[number]

/** Los campos de siempre más las secciones del sub-proyecto 5 (config-sections.ts). */
export interface ChimpConfig extends Sections {
  /** Ruta del binario asm-moe (por omisión build/asm-moe del repo). */
  enginePath: string
  /** Modelo .asmbin (por omisión $ASMBIN o ~/models/qwen3-30b-a3b/qwen3-30b-a3b-q4km.asmbin). */
  modelPath: string
  /** Hilos del motor (0 = lo que decida el motor). */
  threads: number
  /** Contexto (0 = el de --serve, 32768). */
  ctx: number
  theme: ThemeName
  think: boolean
  maxTokensPerTurn: number
  maxToolSteps: number
  toolOutputMaxChars: number
  bashTimeoutMs: number
  /** Al llegar una pregunta nueva se quita el razonamiento del ciclo anterior si re-leer cuesta a lo más esto (tokens). La
   * misma cota vale para igualar a la plantilla la cola de una respuesta cortada (Esc, límite) en el motor local. */
  stripThinkingMaxRefeed: number
  /** /resume y el reinicio del motor vuelven a leer la conversación; si pasa de esto (tokens) se resume. */
  maxRefeedTokens: number
  /** Espera mínima del READY del motor (ms). La espera real es la mayor entre esta, el tamaño del modelo leído
   * a 40 MB/s y 3 × la última precarga: un disco lento nunca impide arrancar. 0 = sin límite. */
  readyTimeoutMs: number
  /** Caché de prefijo en disco (spec del prefill §11): el prompt de sistema se lee una vez y después se carga con LOAD. */
  prefixCache: boolean
  /** Tope de la carpeta de la caché de prefijo, en MB: después de cada SAVE se borran las entradas más viejas. */
  prefixCacheMaxMB: number
  /** Guardar lo que se escribe en la entrada (↑/↓ entre sesiones) en ~/.local/share/chimp/history. false: el
   * historial queda solo en memoria durante la sesión (el archivo no se lee ni se escribe). */
  history: boolean
  /**
   * `mode` (control/permission-modes.ts): el modo de permiso con el que empieza cada sesión ("ask" si falta). Solo se lee
   * de este archivo (la configuración del usuario): <proyecto>/.chimp/config.json nunca lo fija ni lo afloja.
   */
  permissions: { allow: string[]; deny: string[]; mode?: PermissionMode }
}

export const REPO_ROOT = resolve(import.meta.dir, "..", "..")

/** Claves de config.json que son rutas: una relativa se resuelve contra la carpeta de config.json. */
export const PATH_KEYS = ["enginePath", "modelPath"] as const

/**
 * Valores por omisión. `$ASMBIN` debe ser absoluta (ConfigError si no): una relativa dependería de la carpeta
 * desde la que se lanza chimp, que puede ser un repositorio ajeno.
 */
export function defaultConfig(env: Record<string, string | undefined> = process.env): ChimpConfig {
  const home = env.HOME ?? homedir()
  if (env.ASMBIN && !isAbsolute(env.ASMBIN))
    throw new ConfigError(`ASMBIN must be an absolute path (got ${JSON.stringify(env.ASMBIN)})`)
  return {
    enginePath: join(REPO_ROOT, "build", "asm-moe"),
    modelPath: env.ASMBIN || join(home, "models", "qwen3-30b-a3b", "qwen3-30b-a3b-q4km.asmbin"),
    threads: 0,
    ctx: 0,
    theme: "tokyo-night",
    think: true,
    maxTokensPerTurn: 8192,
    maxToolSteps: 50,
    toolOutputMaxChars: 12000,
    bashTimeoutMs: 120000,
    stripThinkingMaxRefeed: 256,
    maxRefeedTokens: 8192,
    readyTimeoutMs: 120_000,
    prefixCache: true,
    prefixCacheMaxMB: 2048,
    history: true,
    permissions: { allow: [], deny: [] },
    ...defaultSections(),
  }
}

/** $XDG_CONFIG_HOME/chimp/config.json (solo si la variable es absoluta) o ~/.config/chimp/config.json; la carpeta
 * sale de xdg.ts, la misma que usa secretsPath(). */
export function configPath(env: Record<string, string | undefined> = process.env): string {
  return join(chimpConfigDir(env), "config.json")
}

export function dataDir(env: Record<string, string | undefined> = process.env): string {
  const base = xdgBase(env.XDG_DATA_HOME) ?? join(env.HOME ?? homedir(), ".local", "share")
  return join(base, "chimp")
}

/**
 * Una línea al log de depuración (0600 también si el archivo ya existía). Al pasar de `cap` bytes el archivo pasa a
 * `<path>.1` (se sobrescribe) y se empieza otro; así el log no se detiene para siempre.
 */
export function appendDebug(path: string, line: string, cap = 1 << 20): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  try {
    if (statSync(path).size > cap) renameSync(path, path + ".1")
  } catch {
    // sin archivo todavía
  }
  appendFileSync(path, `${line}\n`, { mode: 0o600 })
  try {
    chmodSync(path, 0o600)
    chmodSync(path + ".1", 0o600)
  } catch {
    // sin rotación todavía
  }
}

/** La carpeta de la caché de prefijo: $XDG_CACHE_HOME/chimp/prefix (solo si es absoluta) o ~/.cache/chimp/prefix. */
export function cacheDir(env: Record<string, string | undefined> = process.env): string {
  const base = xdgBase(env.XDG_CACHE_HOME) ?? join(env.HOME ?? homedir(), ".cache")
  return join(base, "chimp", "prefix")
}

export { ConfigError } from "./config-error"

/** Rango de cada número de la configuración (enteros finitos). */
const NUMBER_RANGES: Record<string, [number, number]> = {
  threads: [0, 256],
  ctx: [0, 1 << 24],
  maxTokensPerTurn: [1, 1 << 24],
  maxToolSteps: [1, 100000],
  toolOutputMaxChars: [1, 1 << 26],
  bashTimeoutMs: [1, 600000],
  stripThinkingMaxRefeed: [0, 1 << 24],
  maxRefeedTokens: [1, 1 << 24],
  // hasta 24 h; 0 = sin límite
  readyTimeoutMs: [0, 86_400_000],
  prefixCacheMaxMB: [256, 65536],
}

const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"])

/** Tope de config.json. */
export const MAX_CONFIG_BYTES = 1 << 20

const errCode = (e: unknown): string => (e as NodeJS.ErrnoException | undefined)?.code ?? "unknown error"

/**
 * Lee config.json sin colgarse: debe ser un archivo regular (o un enlace a uno) de a lo más 1 MiB. Se abre
 * sin bloquear (un FIFO puesto en su lugar no detiene el arranque) y se vuelve a comprobar con fstat.
 * null si no existe; ConfigError con un mensaje claro en cualquier otro caso (carpeta, EACCES…).
 */
function readConfigText(path: string): string | null {
  let st
  try {
    st = statSync(path)
  } catch (e) {
    if (errCode(e) === "ENOENT") {
      let dangling = false
      try {
        dangling = lstatSync(path).isSymbolicLink()
      } catch {
        // no existe
      }
      if (!dangling) return null
      throw new ConfigError(`${path}: is a symbolic link to a file that does not exist`)
    }
    throw new ConfigError(`${path}: cannot read the configuration (${errCode(e)})`)
  }
  const kind = (s: { isFile(): boolean; isDirectory(): boolean; size: number }) => {
    if (s.isDirectory()) throw new ConfigError(`${path}: is a directory; expected a JSON file`)
    if (!s.isFile()) throw new ConfigError(`${path}: is not a regular file`)
    if (s.size > MAX_CONFIG_BYTES) throw new ConfigError(`${path}: too large (${s.size} bytes; the limit is ${MAX_CONFIG_BYTES})`)
  }
  kind(st)
  let fd: number
  try {
    fd = openSync(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0))
  } catch (e) {
    throw new ConfigError(`${path}: cannot read the configuration (${errCode(e)})`)
  }
  try {
    kind(fstatSync(fd))
    const buf = Buffer.alloc(MAX_CONFIG_BYTES + 1)
    let n = 0
    for (;;) {
      const r = readSync(fd, buf, n, buf.length - n, null)
      if (r <= 0) break
      n += r
      if (n > MAX_CONFIG_BYTES) throw new ConfigError(`${path}: too large (the limit is ${MAX_CONFIG_BYTES} bytes)`)
    }
    return buf.subarray(0, n).toString("utf8")
  } catch (e) {
    if (e instanceof ConfigError) throw e
    throw new ConfigError(`${path}: cannot read the configuration (${errCode(e)})`)
  } finally {
    closeSync(fd)
  }
}

/** Lee JSON quitando un BOM inicial; lanza ConfigError si no es JSON o no es un objeto. */
function parseObject(text: string, path: string): Record<string, unknown> {
  let raw: unknown
  try {
    raw = JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text)
  } catch (e) {
    throw new ConfigError(`${path}: invalid JSON (${(e as Error).message})`)
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new ConfigError(`${path}: expected a JSON object`)
  return raw as Record<string, unknown>
}

/** Nombres de las herramientas (los de las reglas sin sufijo). */
const TOOL_NAMES = new Set(ALL_TOOLS.map((t) => t.spec.name))

/** Prefijo de una regla `bash:<prefijo>`: palabras simples, sin sintaxis de shell ni comillas. */
const BASH_PREFIX = /^[^\s;&|<>()`$'"\\#][^\s;&|<>()`$'"\\]*(?:[ \t]+[^\s;&|<>()`$'"\\#][^\s;&|<>()`$'"\\]*)*$/

/** `web_fetch` o `web_fetch:<host>[:puerto]` (nombre o IPv4; IPv6 entre corchetes). */
const WEB_RULE = /^web_fetch(:([A-Za-z0-9.-]+|\[[0-9A-Fa-f:.]+\])(:\d+)?)?$/

/** Comodines, llaves y tilde: en un prefijo `bash:` se compararían literalmente, nunca como patrón. */
const PREFIX_GLOB = /[*?[\]{}~]/

/**
 * Qué tiene de malo una regla, o null si es válida: una herramienta (`read_file`, `bash`…), `bash:<prefijo>`
 * (palabras simples, sin comodines) o `bash=<comando exacto>` (sin espacios al inicio o al final, sin
 * caracteres de control).
 */
export function ruleProblem(r: string): string | null {
  const generic = `expected a tool name — ${[...TOOL_NAMES, "web_fetch", "web_search"].join(", ")} —, "bash:<command prefix>", "bash=<exact command>" or "web_fetch:<host>"`
  if (TOOL_NAMES.has(r)) return null
  // web_search (tarea WS): solo la herramienta (la consulta no tiene host)
  if (r === "web_search") return null
  // screenshot (Task 49): solo la herramienta (corre el JavaScript de la página en el navegador sin ventana)
  if (r === "screenshot") return null
  if (r.startsWith("web_search")) return `"web_search" rules have no host or query form: use "web_search"`
  // web_fetch (Task 42): la herramienta (todos los dominios salvo localhost) o un dominio, con puerto opcional
  if (r.startsWith("web_fetch")) return WEB_RULE.test(r) ? null : `"web_fetch" rules are "web_fetch" or "web_fetch:<host>" with an optional port, such as "web_fetch:docs.example.com" or "web_fetch:localhost:3000"`
  // verificación y formato después de editar (Tasks 44 y 45): "verify:<comando>" / "format:<comando>", el comando tal
  // como lo muestra el diálogo ("verify:ruff check", "verify:/ruta/node_modules/.bin/tsc --noEmit", un comando propio)
  const ext = /^(verify|format):([^]*)$/.exec(r)
  if (ext) {
    const body = ext[2]!
    return body !== "" && body === body.trim() && !/[\x00-\x08\x0a-\x1f\x7f]/.test(body)
      ? null
      : `"${ext[1]}" rules are "${ext[1]}:<command>" with the command shown in the permission dialog, such as "${ext[1]}:${ext[1] === "verify" ? "ruff check" : "prettier --write"}"`
  }
  const m = /^bash([:=])([^]*)$/.exec(r)
  if (!m) return generic
  const body = m[2]!
  if (body === "" || body !== body.trim() || /[\x00-\x08\x0a-\x1f\x7f]/.test(body)) return generic
  if (m[1] === "=") return null
  // M1: "bash:*" o "bash:git *" no son patrones; como prefijo literal no coincidirían con nada (un deny inútil).
  if (PREFIX_GLOB.test(body))
    return `"bash:" rules are literal command prefixes, so * ? [ ] { } ~ are not supported; use "bash" to match every command, or "bash:<command prefix>" such as "bash:git push"`
  return BASH_PREFIX.test(body) ? null : generic
}

/** ¿Regla válida? (ver ruleProblem) */
export function validRule(r: string): boolean {
  return ruleProblem(r) === null
}

function ruleList(x: unknown, path: string, key: string): string[] {
  if (x === undefined) return []
  if (!Array.isArray(x) || !x.every((s) => typeof s === "string"))
    throw new ConfigError(`${path}: "permissions.${key}" must be an array of strings`)
  for (const r of x) {
    const problem = ruleProblem(r)
    if (problem) throw new ConfigError(`${path}: invalid rule ${JSON.stringify(r)} in "permissions.${key}" (${problem})`)
  }
  return [...x]
}

/** Valida un objeto de configuración y lo aplica sobre `cfg` (que se modifica y se devuelve). */
function applyConfig(cfg: ChimpConfig, o: Record<string, unknown>, path: string): ChimpConfig {
  const target = cfg as unknown as Record<string, unknown>
  for (const k of Object.keys(o)) {
    if ((SECTION_NAMES as readonly string[]).includes(k)) {
      applySection(cfg, k as (typeof SECTION_NAMES)[number], o[k], path)
      continue
    }
    if (FORBIDDEN_KEYS.has(k) || !Object.hasOwn(cfg, k)) throw looksLikeSecretKey(k) ? secretKeyError(path, k) : new ConfigError(`${path}: unknown key "${k}"`)
    const v = o[k]
    if (k === "permissions") {
      if (typeof v !== "object" || v === null || Array.isArray(v))
        throw new ConfigError(`${path}: "permissions" must be {"allow": [...], "deny": [...], "mode": "ask"}`)
      const p = v as Record<string, unknown>
      for (const pk of Object.keys(p))
        if (pk !== "allow" && pk !== "deny" && pk !== "mode") throw new ConfigError(`${path}: unknown key "permissions.${pk}" (expected "allow", "deny" and "mode")`)
      if (Object.hasOwn(p, "mode") && !isPermissionMode(p.mode))
        throw new ConfigError(`${path}: "permissions.mode" must be ${PERMISSION_MODES.map((m) => `"${m}"`).join(", ")}`)
      cfg.permissions = {
        allow: ruleList(Object.hasOwn(p, "allow") ? p.allow : undefined, path, "allow"),
        deny: ruleList(Object.hasOwn(p, "deny") ? p.deny : undefined, path, "deny"),
        ...(Object.hasOwn(p, "mode") ? { mode: p.mode as PermissionMode } : {}),
      }
      continue
    }
    const cur = target[k]
    if (typeof v !== typeof cur) throw new ConfigError(`${path}: "${k}" must be a ${typeof cur}`)
    if (typeof v === "number") {
      const [lo, hi] = NUMBER_RANGES[k]!
      if (!Number.isFinite(v) || !Number.isInteger(v) || v < lo || v > hi)
        throw new ConfigError(`${path}: "${k}" must be an integer from ${lo} to ${hi}`)
    }
    if (typeof v === "string" && v === "") throw new ConfigError(`${path}: "${k}" must not be empty`)
    if (k === "theme" && !THEME_NAMES.includes(v as ThemeName))
      throw new ConfigError(`${path}: unknown theme "${v}" (${THEME_NAMES.join(", ")})`)
    target[k] = v
  }
  return cfg
}

/**
 * La configuración efectiva: los valores por omisión con config.json encima. Las rutas relativas de config.json
 * (`enginePath`, `modelPath`) se resuelven contra la carpeta del archivo, nunca contra la carpeta actual (que
 * puede ser un repositorio ajeno); así el resultado siempre tiene rutas absolutas.
 */
export function loadConfig(path = configPath(), env: Record<string, string | undefined> = process.env): ChimpConfig {
  const cfg = defaultConfig(env)
  const text = readConfigText(path)
  if (text === null) return cfg
  const out = applyConfig(cfg, parseObject(text, path), path)
  for (const k of PATH_KEYS) if (!isAbsolute(out[k])) out[k] = resolve(dirname(resolve(path)), out[k])
  return out
}

const isPlainObject = (x: unknown): x is Record<string, unknown> => typeof x === "object" && x !== null && !Array.isArray(x)

/** Mezcla objetos en profundidad; listas y valores simples se reemplazan. */
function deepMerge(a: Record<string, unknown>, b: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...a }
  for (const k of Object.keys(b)) {
    if (FORBIDDEN_KEYS.has(k)) throw new ConfigError(`unknown key "${k}"`)
    out[k] = isPlainObject(a[k]) && isPlainObject(b[k]) ? deepMerge(a[k] as Record<string, unknown>, b[k] as Record<string, unknown>) : b[k]
  }
  return out
}

/**
 * Guarda solo las claves dadas, conservando el resto del archivo. `permissions` se fusiona por lista: las
 * reglas de `allow`/`deny` del parche se AGREGAN a las que ya hay (sin duplicados); nunca se quita una regla
 * (para eso se edita el archivo). Las demás claves con objetos (las secciones) se mezclan en profundidad con lo que
 * ya hay; las listas y los valores simples se reemplazan. Si el archivo actual no es JSON válido (o el resultado no sería una
 * configuración válida) lanza ConfigError y no lo toca. Escribe con un temporal en la misma carpeta y
 * rename, conservando los permisos del archivo.
 */
export function saveConfigPatch(patch: Partial<ChimpConfig>, path = configPath()): void {
  const text = readConfigText(path)
  const cur: Record<string, unknown> = text === null ? {} : parseObject(text, path)
  const next: Record<string, unknown> = { ...cur }
  for (const k of Object.keys(patch)) {
    if (FORBIDDEN_KEYS.has(k)) throw new ConfigError(`${path}: unknown key "${k}"`)
    const v = (patch as Record<string, unknown>)[k]
    if (k === "permissions" && isPlainObject(v)) {
      const old = isPlainObject(cur.permissions) ? cur.permissions : {}
      const merged: Record<string, unknown> = { ...old }
      for (const pk of Object.keys(v)) {
        if (FORBIDDEN_KEYS.has(pk)) throw new ConfigError(`${path}: unknown key "permissions.${pk}"`)
        const a = old[pk]
        const b = v[pk]
        merged[pk] = Array.isArray(a) && Array.isArray(b) ? [...a, ...b.filter((r) => !a.includes(r))] : b
      }
      next[k] = merged
      continue
    }
    next[k] = isPlainObject(v) && isPlainObject(cur[k]) ? deepMerge(cur[k] as Record<string, unknown>, v) : v
  }
  applyConfig(defaultConfig({ HOME: "/" }), next, path)
  // M2: un fallo al escribir (EACCES, EROFS, ENOSPC, o el ToolError de writeAtomic) también es ConfigError.
  try {
    mkdirSync(dirname(path), { recursive: true })
    writeAtomic(path, JSON.stringify(next, null, 2) + "\n")
  } catch (e) {
    const code = (e as NodeJS.ErrnoException | undefined)?.code
    const msg = (e as Error | undefined)?.message ?? String(e)
    throw new ConfigError(`${path}: cannot save the configuration (${code && !msg.includes(code) ? `${code}: ` : ""}${msg})`)
  }
}
