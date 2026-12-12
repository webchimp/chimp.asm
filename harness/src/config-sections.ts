// Secciones nuevas de config.json (spec SP5 §6.1). Validación estricta: clave desconocida, tipo o valor equivocado, o una
// clave que parezca una llave = ConfigError. Cada sección se mezcla campo por campo sobre los valores por omisión; los
// mapas (privacy.projects, providers, skills.allow) se mezclan por clave.
import { isAbsolute } from "node:path"
import { ConfigError } from "./config-error"
import { KEY_ENVS } from "./secrets"
import type { PrivacyLevel, TaskClass } from "./providers/types"

export type DataPolicyDecl = "no-train" | "trains"
export interface ProviderEntry {
  enabled?: boolean
  accountId?: string
  kind?: "openai-compatible"
  baseUrl?: string
  /** Nombre de la variable de entorno con la llave (nunca la llave). */
  keyEnv?: string
  dataPolicy?: DataPolicyDecl
  models?: string[]
  /** Los modelos de `models` que ven imágenes (solo proveedores propios). */
  vision?: string[]
}
export interface HookCommand {
  type: "command"
  command: string
  /** Segundos (1–120; por omisión 30). */
  timeout?: number
}
export interface HookGroup {
  matcher?: string
  paths?: string[]
  hooks: HookCommand[]
}
export interface ExtCommand {
  ext: string[]
  command: string
}
/** El buscador de web_search: "auto" = la cadena SearXNG (si hay) → Brave (si hay llave) → DuckDuckGo → Mojeek; otro = solo ese. */
export type SearchProvider = "auto" | "duckduckgo" | "mojeek" | "brave" | "searxng"
export const SEARCH_PROVIDERS: readonly SearchProvider[] = ["auto", "duckduckgo", "mojeek", "brave", "searxng"]
export type ModeSpec ={ class: "heavy" | "fast" | "auto" } | { model: string }
export type Chains = Record<TaskClass, Partial<Record<PrivacyLevel, string[]>>>

export interface Sections {
  providers: Record<string, ProviderEntry>
  privacy: { default: "ask" | PrivacyLevel; projects: Record<string, PrivacyLevel> }
  routing: { pin: string | null; chains: Chains; maxAttempts: number; maxWaitMs: number; cloudCompactAtTokens: number; cloudMaxTokens: number }
  engine: { start: "auto" | "eager" | "never" }
  skills: { extraDirs: string[]; disabled: string[]; localMaxTokens: number; allow: Record<string, string[]> }
  hooks: {
    PostToolUse: HookGroup[]
    Stop: HookGroup[]
    /** Avisos para chat o push (app/notify.ts): corren en segundo plano cuando un turno largo termina o espera al usuario. */
    Notification: HookGroup[]
    builtin: { linkCheck: boolean; impeccable: "auto" | boolean; verify: "auto" | false | ExtCommand[]; format: boolean | ExtCommand[] }
    importClaude: boolean
  }
  /** search.searxng: URL base http(s) de la instancia SearXNG del usuario ("" = sin SearXNG). */
  web: { inLocal: boolean; search: { provider: SearchProvider; maxResults: number; searxng: string } }
  browser: { path: string | null; allowWindows: boolean; noSandbox: boolean }
  modes: { plan: ModeSpec; build: ModeSpec }
  memory: { localMaxTokens: number; cloudMaxBytes: number; followImports: boolean }
  snapshots: { enabled: boolean; maxFileMB: number; maxTreeFiles: number; maxTreeMB: number; keepTurns: number; keepDays: number; maxStoreMB: number }
  loopDetect: { warnAt: number; askAt: number }
  subagents: { enabled: boolean; maxParallel: number; maxSteps: number; resultMaxChars: number }
  /** Avisos al terminar un turno largo o al esperar al usuario (app/notify.ts); solo de la configuración del usuario. */
  notify: { bell: boolean; desktop: boolean; minTurnSeconds: number; onWaiting: boolean }
  /** La jaula de bubblewrap de bash (sandbox/, SP8): "auto" (si bwrap sirve), "on" (sin bwrap, bash falla) u "off"; la
   * red y las rutas que también se escriben o se tapan (absolutas o `~/…`). Solo de la configuración del usuario: un
   * <proyecto>/.chimp/config.json nunca la fija ni la afloja (de ese archivo solo se leen privacy y hooks). */
  sandbox: { mode: "auto" | "on" | "off"; network: boolean; writable: string[]; hidden: string[] }
  /** opencode como trabajador (SP9 A2, la herramienta task de tipo "opencode"): "auto" = si `bin` existe y su --version
   * es `version`; el binario (absoluto o `~/…`), la versión fija, el modelo (`opencode/<modelo>` de Zen) y si corre en la
   * jaula de bash. Solo de la configuración del usuario (como sandbox). */
  opencode: { enabled: "auto" | boolean; bin: string; version: string; model: string; jail: boolean }
  /** Las sesiones de terminal (SP10, term/): "auto" = si hay tmux ≥ 3.3; el panel lateral se abre solo al crear una si no
   * hay ningún cliente adjunto (autoSplit, tarea 3); a lo más `max` vivas por proyecto; el ancho del panel (splitSize,
   * fracción de la ventana). Solo de la configuración del usuario (como sandbox). */
  sessions: { enabled: "auto" | boolean; autoSplit: boolean; max: number; splitSize: number }
}

export const KNOWN_PROVIDERS = ["openrouter", "nvidia", "gemini", "groq", "cloudflare"] as const
export const SECTION_NAMES = ["providers", "privacy", "routing", "engine", "skills", "hooks", "web", "browser", "modes", "memory", "snapshots", "loopDetect", "subagents", "notify", "sandbox", "opencode", "sessions"] as const

export function defaultSections(): Sections {
  return {
    providers: { openrouter: { enabled: true }, nvidia: { enabled: true }, gemini: { enabled: true }, groq: { enabled: true }, cloudflare: { enabled: false } },
    privacy: { default: "ask", projects: {} },
    routing: { pin: null, chains: { heavy: {}, fast: {}, aux: {}, vision: {} }, maxAttempts: 6, maxWaitMs: 60000, cloudCompactAtTokens: 96000, cloudMaxTokens: 32768 },
    engine: { start: "auto" },
    skills: { extraDirs: [], disabled: [], localMaxTokens: 1500, allow: {} },
    hooks: { PostToolUse: [], Stop: [], Notification: [], builtin: { linkCheck: true, impeccable: "auto", verify: "auto", format: false }, importClaude: false },
    web: { inLocal: false, search: { provider: "auto", maxResults: 8, searxng: "" } },
    browser: { path: null, allowWindows: false, noSandbox: false },
    modes: { plan: { class: "heavy" }, build: { class: "auto" } },
    memory: { localMaxTokens: 1000, cloudMaxBytes: 32768, followImports: false },
    snapshots: { enabled: true, maxFileMB: 10, maxTreeFiles: 20000, maxTreeMB: 200, keepTurns: 50, keepDays: 14, maxStoreMB: 1024 },
    loopDetect: { warnAt: 3, askAt: 5 },
    subagents: { enabled: true, maxParallel: 3, maxSteps: 200, resultMaxChars: 12000 },
    notify: { bell: true, desktop: true, minTurnSeconds: 20, onWaiting: true },
    sandbox: { mode: "auto", network: true, writable: [], hidden: [] },
    opencode: { enabled: "auto", bin: "~/.opencode/bin/opencode", version: "2.5.1", model: "opencode/deepseek-v4.1-flash-free", jail: true },
    sessions: { enabled: "auto", autoSplit: true, max: 8, splitSize: 0.45 },
  }
}

const SECRET_RE = /^(api[-_]?key|key|token|secret|password|passwd|bearer)$|(api[-_]?key|token|secret|password)$/i
/** ¿El nombre de un campo parece una llave? (solo para campos desconocidos: los conocidos como keyEnv pasan antes). */
export const looksLikeSecretKey = (k: string): boolean => SECRET_RE.test(k)
export const secretKeyError = (file: string, at: string) =>
  new ConfigError(
    `${file}: "${at}" looks like an API key; keys never go in config.json: use the provider's environment variable (e.g. OPENROUTER_API_KEY) or run chimp --set-key <provider>`,
  )

/** Variables del sistema, de bun/node/git/ssh y de chimp que no pueden ser el keyEnv de un proveedor propio: se
 * leerían como llave (y se mandarían al proveedor) y se quitarían del entorno de los procesos hijos. Tampoco
 * CLOUDFLARE_API_TOKEN (chimp nunca lo lee). De CHIMP_* solo vale la forma CHIMP_<NOMBRE>_API_KEY. */
const RESERVED_ENV = new Set(["PATH", "HOME", "USER", "LOGNAME", "SHELL", "TERM", "LANG", "LANGUAGE", "PWD", "OLDPWD", "TMPDIR", "IFS", "CLOUDFLARE_API_TOKEN", "BASH_ENV", "ENV", "PROMPT_COMMAND"])
const RESERVED_ENV_PREFIX = /^(?:LC_|XDG_|LD_|BUN_|NODE_|GIT_|SSH_|DYLD_|CHIMP_)/
/** Las variables de llave de los proveedores integrados (estándar y CHIMP_<P>_API_KEY): son de ellos, no de un proveedor propio. */
const BUILTIN_KEY_ENVS = new Set([...Object.values(KEY_ENVS).flat(), ...Object.keys(KEY_ENVS).map((p) => `CHIMP_${p.toUpperCase().replace(/[^A-Z0-9]/g, "_")}_API_KEY`)])
export function reservedKeyEnv(name: string): boolean {
  if (RESERVED_ENV.has(name) || BUILTIN_KEY_ENVS.has(name)) return true
  // HTTP_PROXY, https_proxy, ALL_PROXY…: redirigirían el tráfico de los hijos (y la llave) a otro host
  if (/_proxy$/i.test(name)) return true
  if (/^CHIMP_[A-Z0-9_]+_API_KEY$/.test(name)) return false
  return RESERVED_ENV_PREFIX.test(name)
}

type S =
  | { k: "bool" }
  | { k: "int"; min: number; max: number }
  // un número (con decimales) en el rango
  | { k: "num"; min: number; max: number }
  // home: una ruta absoluta o que empieza con `~/` (se resuelve contra HOME al usarla)
  | { k: "str"; one?: readonly string[]; abs?: boolean; home?: boolean; re?: boolean; env?: boolean; emptyOk?: boolean }
  | { k: "list"; of: S }
  // req: campos obligatorios (un objeto de una lista o una alternativa no tiene valores por omisión que lo completen)
  | { k: "obj"; f: Record<string, S>; req?: readonly string[]; no?: Record<string, string> }
  | { k: "map"; of: S; absKey?: boolean }
  | { k: "or"; of: S[]; what: string }
  | { k: "null" }
  | { k: "lit"; v: string | boolean }

const bool: S = { k: "bool" }
const int = (min: number, max: number): S => ({ k: "int", min, max })
const one = (...v: string[]): S => ({ k: "str", one: v })
const strs: S = { k: "list", of: { k: "str" } }
const absStrs: S = { k: "list", of: { k: "str", abs: true } }
const homeStrs: S = { k: "list", of: { k: "str", home: true } }
const level = one("local", "no-train", "any")
const extCmds: S = { k: "list", of: { k: "obj", f: { ext: strs, command: { k: "str" } }, req: ["ext", "command"] } }
const NOTIFICATION_NO_PATHS = "Notification hooks have no paths; use matcher on done|error|limit|waiting"
const hookGroup: S & { k: "obj" } = {
  k: "obj",
  f: {
    matcher: { k: "str", re: true },
    paths: strs,
    hooks: { k: "list", of: { k: "obj", f: { type: one("command"), command: { k: "str" }, timeout: int(1, 120) }, req: ["type", "command"] } },
  },
  req: ["hooks"],
}
const hookGroups: S = { k: "list", of: hookGroup }
const modeSpec: S = {
  k: "or",
  what: '{"class": "heavy" | "fast" | "auto"} or {"model": "<provider>:<model>"}',
  of: [
    { k: "obj", f: { class: one("heavy", "fast", "auto") }, req: ["class"] },
    { k: "obj", f: { model: { k: "str" } }, req: ["model"] },
  ],
}
const chainByLevel: S = { k: "obj", f: { local: strs, "no-train": strs, any: strs } }

const SPECS: Record<(typeof SECTION_NAMES)[number], S> = {
  providers: {
    k: "map",
    of: {
      k: "obj",
      f: { enabled: bool, accountId: { k: "str" }, kind: one("openai-compatible"), baseUrl: { k: "str" }, keyEnv: { k: "str", env: true }, dataPolicy: one("no-train", "trains"), models: strs, vision: strs },
    },
  },
  privacy: { k: "obj", f: { default: one("ask", "local", "no-train", "any"), projects: { k: "map", of: level, absKey: true } } },
  routing: {
    k: "obj",
    f: {
      pin: { k: "or", what: "a string or null", of: [{ k: "str" }, { k: "null" }] },
      chains: { k: "obj", f: { heavy: chainByLevel, fast: chainByLevel, aux: chainByLevel, vision: chainByLevel } },
      maxAttempts: int(1, 20),
      maxWaitMs: int(0, 600000),
      cloudCompactAtTokens: int(4096, 2000000),
      cloudMaxTokens: int(1024, 1000000),
    },
  },
  engine: { k: "obj", f: { start: one("auto", "eager", "never") } },
  skills: { k: "obj", f: { extraDirs: absStrs, disabled: strs, localMaxTokens: int(0, 100000), allow: { k: "map", of: strs } } },
  hooks: {
    k: "obj",
    f: {
      PostToolUse: hookGroups,
      Stop: hookGroups,
      // los avisos no tocan archivos: sin paths (un grupo con paths nunca coincidiría)
      Notification: { k: "list", of: { ...hookGroup, no: { paths: NOTIFICATION_NO_PATHS } } },
      builtin: {
        k: "obj",
        f: {
          linkCheck: bool,
          impeccable: { k: "or", what: '"auto", true or false', of: [{ k: "lit", v: "auto" }, bool] },
          verify: { k: "or", what: '"auto", false or a list of {"ext": [...], "command": "..."}', of: [{ k: "lit", v: "auto" }, { k: "lit", v: false }, extCmds] },
          format: { k: "or", what: 'true, false or a list of {"ext": [...], "command": "..."}', of: [bool, extCmds] },
        },
      },
      importClaude: bool,
    },
  },
  web: { k: "obj", f: { inLocal: bool, search: { k: "obj", f: { provider: one(...SEARCH_PROVIDERS), maxResults: int(1, 20), searxng: { k: "str", emptyOk: true } } } } },
  browser: { k: "obj", f: { path: { k: "or", what: "an absolute path or null", of: [{ k: "str", abs: true }, { k: "null" }] }, allowWindows: bool, noSandbox: bool } },
  modes: { k: "obj", f: { plan: modeSpec, build: modeSpec } },
  memory: { k: "obj", f: { localMaxTokens: int(0, 100000), cloudMaxBytes: int(0, 1 << 20), followImports: bool } },
  snapshots: {
    k: "obj",
    f: { enabled: bool, maxFileMB: int(1, 1024), maxTreeFiles: int(100, 10_000_000), maxTreeMB: int(1, 100000), keepTurns: int(1, 10000), keepDays: int(1, 3650), maxStoreMB: int(16, 1 << 20) },
  },
  loopDetect: { k: "obj", f: { warnAt: int(2, 100), askAt: int(3, 1000) } },
  subagents: { k: "obj", f: { enabled: bool, maxParallel: int(1, 8), maxSteps: int(1, 100000), resultMaxChars: int(1000, 200000) } },
  notify: { k: "obj", f: { bell: bool, desktop: bool, minTurnSeconds: int(0, 86400), onWaiting: bool } },
  sandbox: { k: "obj", f: { mode: one("auto", "on", "off"), network: bool, writable: homeStrs, hidden: homeStrs } },
  opencode: {
    k: "obj",
    f: { enabled: { k: "or", what: '"auto", true or false', of: [{ k: "lit", v: "auto" }, bool] }, bin: { k: "str", home: true }, version: { k: "str" }, model: { k: "str" }, jail: bool },
  },
  sessions: {
    k: "obj",
    f: { enabled: { k: "or", what: '"auto", true or false', of: [{ k: "lit", v: "auto" }, bool] }, autoSplit: bool, max: int(1, 32), splitSize: { k: "num", min: 0.1, max: 0.9 } },
  },
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v)
const FORBIDDEN = new Set(["__proto__", "constructor", "prototype"])

/** Valida `v` contra `s`; devuelve una copia. `at` es la ruta con puntos para los mensajes. */
function check(s: S, v: unknown, at: string, file: string): unknown {
  const bad = (what: string) => new ConfigError(`${file}: "${at}" must be ${what}`)
  switch (s.k) {
    case "bool":
      if (typeof v !== "boolean") throw bad("true or false")
      return v
    case "int":
      if (typeof v !== "number" || !Number.isInteger(v) || v < s.min || v > s.max) throw bad(`an integer from ${s.min} to ${s.max}`)
      return v
    case "num":
      if (typeof v !== "number" || !Number.isFinite(v) || v < s.min || v > s.max) throw bad(`a number from ${s.min} to ${s.max}`)
      return v
    case "null":
      if (v !== null) throw bad("null")
      return v
    case "lit":
      if (v !== s.v) throw bad(JSON.stringify(s.v))
      return v
    case "str": {
      if (typeof v !== "string" || (v === "" && !s.emptyOk)) throw bad(s.one ? `one of ${s.one.join(", ")}` : s.emptyOk ? "a string" : "a non-empty string")
      if (s.one && !s.one.includes(v)) throw bad(`one of ${s.one.join(", ")}`)
      if (s.abs && !isAbsolute(v)) throw bad("an absolute path")
      if (s.home && !isAbsolute(v) && !v.startsWith("~/")) throw bad("an absolute path or one that starts with ~/")
      if (s.env && (!/^[A-Z_][A-Z0-9_]*$/.test(v) || reservedKeyEnv(v)))
        throw bad(
          "the name of an environment variable that is not a system or chimp variable (PATH, HOME, USER, SHELL, TERM, LANG, LC_*, PWD, TMPDIR, BASH_ENV, ENV, PROMPT_COMMAND, *_PROXY, XDG_*, LD_*, DYLD_*, BUN_*, NODE_*, GIT_*, SSH_*, CHIMP_* other than CHIMP_<NAME>_API_KEY of a custom provider) nor a built-in provider's key variable (OPENROUTER_API_KEY, GROQ_API_KEY…) nor CLOUDFLARE_API_TOKEN, which chimp never reads",
        )
      if (s.re)
        try {
          new RegExp(v)
        } catch {
          throw bad("a valid regular expression")
        }
      return v
    }
    case "list":
      if (!Array.isArray(v)) throw bad("a list")
      return v.map((x, i) => check(s.of, x, `${at}[${i}]`, file))
    case "obj": {
      if (!isObj(v)) throw bad("an object")
      const out: Record<string, unknown> = {}
      for (const key of Object.keys(v)) {
        if (FORBIDDEN.has(key)) throw new ConfigError(`${file}: unknown key "${at}.${key}"`)
        // una clave que existe en otros contextos pero aquí no tiene sentido: error con su explicación
        if (s.no && Object.hasOwn(s.no, key)) throw new ConfigError(`${file}: "${at}.${key}": ${s.no[key]}`)
        if (!Object.hasOwn(s.f, key)) {
          if (looksLikeSecretKey(key)) throw secretKeyError(file, `${at}.${key}`)
          throw new ConfigError(`${file}: unknown key "${at}.${key}"`)
        }
        out[key] = check(s.f[key]!, v[key], `${at}.${key}`, file)
      }
      for (const key of s.req ?? []) if (!Object.hasOwn(v, key)) throw new ConfigError(`${file}: "${at}" needs "${key}"`)
      return out
    }
    case "map": {
      if (!isObj(v)) throw bad("an object")
      const out: Record<string, unknown> = {}
      for (const key of Object.keys(v)) {
        if (FORBIDDEN.has(key)) throw new ConfigError(`${file}: unknown key "${at}.${key}"`)
        if (s.absKey && !key.startsWith("/")) throw new ConfigError(`${file}: "${at}" keys must be absolute paths or globs (got "${key}")`)
        out[key] = check(s.of, v[key], `${at}.${key}`, file)
      }
      return out
    }
    case "or": {
      for (const o of s.of)
        try {
          return check(o, v, at, file)
        } catch (e) {
          // una clave con forma de llave se informa como tal aunque haya alternativas
          if (e instanceof ConfigError && e.message.includes("looks like an API key")) throw e
        }
      throw bad(s.what)
    }
  }
}

/** Mezcla `user` (ya validado) sobre `base` según `s`: objetos campo por campo, mapas por clave; lo demás se reemplaza. */
function merge(s: S, base: unknown, user: unknown): unknown {
  if (s.k === "obj" && isObj(base) && isObj(user)) {
    const out: Record<string, unknown> = { ...base }
    for (const k of Object.keys(user)) out[k] = merge(s.f[k]!, base[k], user[k])
    return out
  }
  if (s.k === "map" && isObj(base) && isObj(user)) {
    const out: Record<string, unknown> = { ...base }
    for (const k of Object.keys(user)) out[k] = isObj(base[k]) && isObj(user[k]) ? { ...(base[k] as object), ...(user[k] as object) } : user[k]
    return out
  }
  return user
}

/** ¿Una URL base válida para SearXNG? Absoluta, http(s), con host, sin credenciales, consulta ni fragmento. */
export function searxngBaseOk(v: string): boolean {
  let u: URL
  try {
    u = new URL(v)
  } catch {
    return false
  }
  return (u.protocol === "http:" || u.protocol === "https:") && u.hostname !== "" && !u.username && !u.password && !/[?#\s]/.test(v)
}

/** Reglas que dependen de varios campos (después de mezclar). */
function crossCheck(name: string, sec: Sections, file: string) {
  if (name === "opencode") {
    const o = sec.opencode
    if (!/^\d+\.\d+\.\d+$/.test(o.version)) throw new ConfigError(`${file}: "opencode.version" must be a version such as "2.5.1"`)
    // solo los modelos del gateway de opencode (Zen): nunca chimp/* (chimp como proveedor de opencode sería un bucle)
    if (!/^opencode\/[^/\s]+$/.test(o.model)) throw new ConfigError(`${file}: "opencode.model" must be an OpenCode Zen model such as "opencode/deepseek-v4.1-flash-free" (never chimp/*)`)
    return
  }
  if (name === "loopDetect" && sec.loopDetect.askAt <= sec.loopDetect.warnAt)
    throw new ConfigError(`${file}: "loopDetect.askAt" must be greater than "loopDetect.warnAt"`)
  if (name === "web") {
    const s = sec.web.search
    if (s.searxng !== "" && !searxngBaseOk(s.searxng))
      throw new ConfigError(`${file}: "web.search.searxng" must be "" (off) or an http(s) base URL without credentials, query or fragment, such as "http://127.0.0.1:8888"`)
    if (s.provider === "searxng" && s.searxng === "") throw new ConfigError(`${file}: "web.search.provider" is "searxng" but "web.search.searxng" is empty (set its base URL)`)
    return
  }
  if (name !== "providers") return
  for (const [id, p] of Object.entries(sec.providers)) {
    const known = (KNOWN_PROVIDERS as readonly string[]).includes(id)
    const at = `providers.${id}`
    if (known) {
      for (const k of ["kind", "baseUrl", "keyEnv", "dataPolicy", "models", "vision"] as const)
        if (p[k] !== undefined) throw new ConfigError(`${file}: unknown key "${at}.${k}" (only custom providers set it)`)
      if (p.accountId !== undefined && id !== "cloudflare") throw new ConfigError(`${file}: unknown key "${at}.accountId"`)
      continue
    }
    // "opencode" es el consentimiento (consent.json) del trabajador opencode: un proveedor con ese nombre lo heredaría
    if (id === "opencode") throw new ConfigError(`${file}: provider name "opencode" is reserved for the opencode worker (pick another name for "${at}")`)
    if (!/^[a-z0-9][a-z0-9-]{0,39}$/.test(id)) throw new ConfigError(`${file}: provider name "${id}" must be lowercase letters, digits and dashes`)
    for (const k of ["kind", "baseUrl", "keyEnv", "dataPolicy", "models"] as const)
      if (p[k] === undefined) throw new ConfigError(`${file}: custom provider "${id}" needs "${k}" (kind, baseUrl, keyEnv, dataPolicy, models)`)
    const u = (() => {
      try {
        return new URL(p.baseUrl!)
      } catch {
        return null
      }
    })()
    const loop = u !== null && ["127.0.0.1", "[::1]", "localhost"].includes(u.hostname)
    if (u === null || (u.protocol !== "https:" && !(u.protocol === "http:" && loop)) || u.username || u.password)
      throw new ConfigError(`${file}: "${at}.baseUrl" must be an https:// URL without credentials (http:// only for 127.0.0.1, ::1 or localhost)`)
    if (p.models!.length === 0) throw new ConfigError(`${file}: "${at}.models" must list at least one model`)
    for (const v of p.vision ?? [])
      if (!p.models!.includes(v)) throw new ConfigError(`${file}: "${at}.vision" must only list models of "${at}.models" (not "${v}")`)
  }
}

/** Valida una sección leída de config.json y la mezcla sobre la que ya tiene `cfg`. */
export function applySection(cfg: Sections, name: (typeof SECTION_NAMES)[number], raw: unknown, file: string): void {
  const spec = SPECS[name]
  const v = check(spec, raw, name, file)
  ;(cfg as unknown as Record<string, unknown>)[name] = merge(spec, cfg[name], v)
  crossCheck(name, cfg, file)
}
