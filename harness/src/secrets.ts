// Llaves de los proveedores (spec SP5 §6.2). Orden: CHIMP_<PROVEEDOR>_API_KEY → la variable estándar del proveedor →
// ~/.config/chimp/secrets.json (archivo regular del usuario, 0600 o más estricto, ≤ 64 KiB). Cloudflare solo con
// CHIMP_CLOUDFLARE_AI_TOKEN o secrets.json: CLOUDFLARE_API_TOKEN suele ser un token de DNS de otra herramienta; este módulo nunca lo lee
// (solo consulta los nombres de su lista) y ningún proceso hijo de chimp lo hereda (CHILD_ENV_DENY: se BORRA del
// entorno sin leer su valor). Las llaves nunca se muestran: describe() dice de dónde vienen.
// Preferir secrets.json a exportar variables de llaves: cualquier proceso del mismo usuario puede leer el
// /proc/<pid>/environ de la shell padre donde se exportaron (bin/chimp solo quita CLOUDFLARE_API_TOKEN).
// La carpeta de secrets.json es la de config.json: las dos salen de chimpConfigDir() de xdg.ts (módulo hoja; importar
// config.ts desde aquí sería un ciclo: config.ts → tools/registry → tools/bash.ts → este módulo).
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from "node:fs"
import { dirname, join } from "node:path"
import { ensurePrivateDir, writeBytesAtomic } from "./control/snapshots"
import { chimpConfigDir } from "./xdg"

export const KEY_ENVS: Record<string, string[]> = {
  openrouter: ["CHIMP_OPENROUTER_API_KEY", "OPENROUTER_API_KEY"],
  nvidia: ["CHIMP_NVIDIA_API_KEY", "NVIDIA_API_KEY"],
  gemini: ["CHIMP_GEMINI_API_KEY", "GEMINI_API_KEY"],
  groq: ["CHIMP_GROQ_API_KEY", "GROQ_API_KEY"],
  cloudflare: ["CHIMP_CLOUDFLARE_AI_TOKEN"],
  // no es un proveedor de modelos: la llave del buscador de web_search (solo viaja a api.search.brave.com, net/egress.ts)
  brave: ["CHIMP_BRAVE_API_KEY", "BRAVE_API_KEY"],
}
export const SECRETS_MAX_BYTES = 64 * 1024

/** Variables que chimp nunca lee y que ningún proceso hijo hereda (se borran del entorno sin leer su valor). */
export const CHILD_ENV_DENY: readonly string[] = ["CLOUDFLARE_API_TOKEN"]

export function keyEnvNames(provider: string, keyEnv?: string): string[] {
  if (Object.hasOwn(KEY_ENVS, provider)) return KEY_ENVS[provider]!
  const own = `CHIMP_${provider.toUpperCase().replace(/[^A-Z0-9]/g, "_")}_API_KEY`
  return keyEnv && keyEnv !== own ? [own, keyEnv] : [own]
}

/** Las variables de las que chimp LEE llaves (nunca CLOUDFLARE_API_TOKEN). */
export function allKeyEnvNames(providers: Record<string, { keyEnv?: string }>): string[] {
  const out = new Set<string>()
  for (const p of new Set([...Object.keys(KEY_ENVS), ...Object.keys(providers)])) for (const n of keyEnvNames(p, providers[p]?.keyEnv)) out.add(n)
  for (const n of CHILD_ENV_DENY) out.delete(n)
  return [...out]
}

/** Lo que se quita del entorno de los procesos hijos: las variables de llaves y CHILD_ENV_DENY. */
export function childScrubNames(providers: Record<string, { keyEnv?: string }>): string[] {
  return [...new Set([...allKeyEnvNames(providers), ...CHILD_ENV_DENY])]
}

/**
 * Copia de `env` para un proceso hijo sin las variables `deny` ni CHILD_ENV_DENY. Las claves se listan con
 * Reflect.ownKeys (sin leer descriptores) y solo se lee el valor de las que se copian.
 */
export function inheritEnv(deny: Iterable<string>, env: Record<string, string | undefined> = process.env): Record<string, string> {
  const skip = new Set([...deny, ...CHILD_ENV_DENY])
  const out: Record<string, string> = {}
  for (const k of Reflect.ownKeys(env))
    if (typeof k === "string" && !skip.has(k)) {
      const v = env[k]
      if (typeof v === "string") out[k] = v
    }
  return out
}

export function secretsPath(env: Record<string, string | undefined> = process.env): string {
  return join(chimpConfigDir(env), "secrets.json")
}

type Raw = { kind: "missing" } | { kind: "ok"; raw: Record<string, unknown> } | { kind: "refused"; problem: string }

/** Un objeto sin prototipo: una clave "__proto__", "constructor" o "toString" es una clave más. */
const bare = <T>(): Record<string, T> => Object.create(null) as Record<string, T>
const usableKey = (x: unknown): x is string => typeof x === "string" && x.length > 0 && x.length <= 4096 && !/[\x00-\x1f]/.test(x)

/** secrets.json tal cual (todas sus entradas, válidas o no), con las comprobaciones de archivo privado. */
function readSecretsRaw(path: string, uid = process.getuid?.()): Raw {
  let st
  try {
    st = lstatSync(path)
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return { kind: "missing" }
    return { kind: "refused", problem: `${path}: cannot read it (${(e as NodeJS.ErrnoException).code})` }
  }
  if (st.isSymbolicLink()) return { kind: "refused", problem: `${path} is a symbolic link; it must be a regular file (keys are not read from it)` }
  if (!st.isFile()) return { kind: "refused", problem: `${path} is not a regular file` }
  if (uid !== undefined && st.uid !== uid) return { kind: "refused", problem: `${path} is owned by uid ${st.uid}, not by you; keys are not read from it` }
  if (st.mode & 0o077) return { kind: "refused", problem: `${path} is accessible by group/others (mode ${(st.mode & 0o777).toString(8)}); run chmod 600 "${path}"` }
  if (st.size > SECRETS_MAX_BYTES) return { kind: "refused", problem: `${path} is larger than 64 KiB` }
  let fd: number
  try {
    fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
  } catch (e) {
    // cambió entre lstat y open (p. ej. por un enlace: ELOOP)
    return { kind: "refused", problem: `${path}: cannot read it (${(e as NodeJS.ErrnoException).code})` }
  }
  let text: string
  try {
    const f = fstatSync(fd)
    if (!f.isFile() || f.size > SECRETS_MAX_BYTES || (uid !== undefined && f.uid !== uid) || f.mode & 0o077)
      return { kind: "refused", problem: `${path} changed while reading it` }
    const buf = Buffer.alloc(f.size)
    let n = 0
    while (n < f.size) {
      const r = readSync(fd, buf, n, f.size - n, n)
      if (r <= 0) break
      n += r
    }
    text = buf.subarray(0, n).toString("utf8")
  } finally {
    closeSync(fd)
  }
  let v: unknown
  try {
    v = JSON.parse(text)
  } catch {
    return { kind: "refused", problem: `${path} is not valid JSON ({"openrouter": "…", "nvidia": "…"})` }
  }
  if (typeof v !== "object" || v === null || Array.isArray(v)) return { kind: "refused", problem: `${path} must be a JSON object of provider → key` }
  // JSON.parse deja "__proto__" como propiedad propia; se copia a un objeto sin prototipo (nada se contamina)
  const raw = bare<unknown>()
  for (const [k, x] of Object.entries(v)) raw[k] = x
  return { kind: "ok", raw }
}

export function readSecretsFile(path: string, uid = process.getuid?.()): { kind: "missing" } | { kind: "ok"; data: Record<string, string> } | { kind: "refused"; problem: string } {
  const r = readSecretsRaw(path, uid)
  if (r.kind !== "ok") return r
  // solo las entradas utilizables (texto de una línea, 1–4096 caracteres); las demás se ignoran al leer y se conservan al reescribir
  const data = bare<string>()
  for (const [k, x] of Object.entries(r.raw)) if (usableKey(x)) data[k] = x
  return { kind: "ok", data }
}

type Source = { kind: "env"; name: string } | { kind: "file" }

export class Secrets {
  private keys = new Map<string, { value: string; source: Source }>()
  private names = new Map<string, string[]>()

  static load(o: { env: Record<string, string | undefined>; path: string; providers: Record<string, { keyEnv?: string }>; uid?: number }): { secrets: Secrets; problems: string[] } {
    const s = new Secrets()
    const problems: string[] = []
    const file = readSecretsFile(o.path, o.uid)
    if (file.kind === "refused") problems.push(file.problem)
    for (const p of new Set([...Object.keys(KEY_ENVS), ...Object.keys(o.providers)])) {
      const names = keyEnvNames(p, o.providers[p]?.keyEnv)
      s.names.set(p, names)
      let found = false
      for (const n of names) {
        if (CHILD_ENV_DENY.includes(n)) continue
        const v = o.env[n]
        if (typeof v === "string" && v.trim() !== "") {
          s.keys.set(p, { value: v.trim(), source: { kind: "env", name: n } })
          found = true
          break
        }
      }
      if (!found && file.kind === "ok" && Object.hasOwn(file.data, p)) s.keys.set(p, { value: file.data[p]!, source: { kind: "file" } })
    }
    return { secrets: s, problems }
  }

  get(provider: string): string | undefined {
    return this.keys.get(provider)?.value
  }
  source(provider: string): Source | undefined {
    return this.keys.get(provider)?.source
  }
  /** "key: env OPENROUTER_API_KEY" · "key: secrets.json" · "no key (…)": nunca la llave ni un pedazo. */
  describe(provider: string): string {
    const s = this.source(provider)
    if (s?.kind === "env") return `key: env ${s.name}`
    if (s?.kind === "file") return "key: secrets.json"
    const std = (this.names.get(provider) ?? keyEnvNames(provider)).at(-1)
    return `no key (${std} or chimp --set-key ${provider})`
  }
  values(): string[] {
    return [...this.keys.values()].map((k) => k.value)
  }
}

/** Borra de `env` las variables `names` (solo `delete`: nunca se lee un valor). main.tsx lo hace con
 * childScrubNames() sobre process.env al arrancar, así que ningún proceso hijo hereda llaves ni CLOUDFLARE_API_TOKEN. */
export function scrubEnv(env: Record<string, string | undefined>, names: readonly string[]): void {
  for (const n of names) delete env[n]
}

/** Patrones de llaves conocidas. `keep`: el grupo 1 (el nombre del encabezado o del parámetro) se conserva. Los
 * valores genéricos excluyen `[` y `]`: un [REDACTED:…] anterior no se vuelve a contar. `generic`: heurística por
 * contexto (Authorization:, Bearer, ?key=, api-key:) que solo se aplica a los logs, nunca a lo que se manda al
 * proveedor (redactProviderKeys): ahí cambiaría código y documentación sin ninguna llave real. El bloque PEM de llave
 * privada no es un regex: lo busca redactPem en tiempo lineal (un `[\s\S]*?` entre BEGIN y END era cuadrático con
 * muchos BEGIN sin END). */
export const SECRET_PATTERNS: { type: string; re: RegExp; keep?: boolean; generic?: boolean }[] = [
  { type: "openrouter", re: /\bsk-or-[A-Za-z0-9_-]{20,}/g },
  { type: "anthropic", re: /\bsk-ant-[A-Za-z0-9_-]{20,}/g },
  // sk-proj-, sk-svcacct-, sk-admin- y las de 48 caracteres de antes
  { type: "openai", re: /\bsk-(?:proj-|svcacct-|admin-)?[A-Za-z0-9_-]{32,}/g },
  { type: "nvidia", re: /\bnvapi-[A-Za-z0-9_-]{20,}/g },
  // sin \b al final: una llave de Google puede terminar en - o _
  { type: "google", re: /\bAIza[0-9A-Za-z_-]{35,}/g },
  // el formato nuevo de Google ("AQ." + 50); nunca pegado a una letra, cifra, _, - o punto anterior ("FAQ.", "x.AQ.")
  { type: "google", re: /(?<![0-9A-Za-z_.-])AQ\.[0-9A-Za-z_-]{40,}/g },
  { type: "groq", re: /\bgsk_[A-Za-z0-9]{20,}/g },
  { type: "github", re: /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{20,})/g },
  { type: "aws", re: /\bAKIA[0-9A-Z]{16}\b/g },
  { type: "slack", re: /\bxox[bp]-[A-Za-z0-9-]{10,}/g },
  // Authorization: Bearer|Basic|Token … (el valor lleva una cifra y no es una variable de shell como $TOKEN)
  { type: "authorization", keep: true, generic: true, re: /(\bauthorization["']?\s*[:=]\s*["']?(?:(?:bearer|basic|token|bot)\s+)?)(?![$<{])(?=[^\s"',;[\]]*\d)[^\s"',;[\]]{8,}/gi },
  { type: "bearer", keep: true, generic: true, re: /(\bBearer\s+)(?![$<{])(?=[A-Za-z0-9._~+/-]*\d)[A-Za-z0-9._~+/-]{16,}=*/g },
  // ?key=… &api_key=… &access_token=… en una URL
  { type: "url-key", keep: true, generic: true, re: /([?&](?:key|api[-_]?key|token|access[-_]?token|auth[-_]?token|sig|signature)=)(?![$<{])[^&\s#"'<>[\]]{8,}/gi },
  // x-api-key: …, "apiKey": "…", GROQ_API_KEY=…: 16+ caracteres con una cifra, o 20+ sin puntos (no
  // process.env.X), y nunca una llamada (nombre seguido de "(")
  {
    type: "api-key",
    keep: true,
    generic: true,
    re: /((?:api[-_]?key|apikey|api[-_]?token|access[-_]?token|auth[-_]?token|secret[-_]?key|client[-_]?secret)["']?\s*[:=]\s*["']?)(?![$<{])(?:(?=[A-Za-z0-9._~+/=-]*\d)[A-Za-z0-9._~+/=-]{16,}|[A-Za-z0-9_~+/=-]{20,})(?![A-Za-z0-9._~+/=(-])/gi,
  },
]

/** Un valor cargado se cambia completo desde 6 caracteres (más corto daría falsos positivos con palabras comunes). */
export const LOADED_MIN_CHARS = 6
/** Pedazos truncados: desde 12 caracteres, el principio o el final de un valor cargado de 12 o más también se cambia. */
export const LOADED_FRAGMENT_CHARS = 12

/**
 * Lo que se manda a un proveedor (cuerpos llm) y la negación de una petición de la web que lleva una llave solo
 * consideran valores cargados de 16+ caracteres: un valor corto ("ollama", "lm-studio", la llave de relleno de un
 * servidor local) aparece en texto normal y cambiarlo rompería la conversación sin proteger nada.
 */
export const PROVIDER_LOADED_MIN_CHARS = 16

/** Tramos [inicio, fin) de `text` que son un valor cargado o un principio/final de 12+ caracteres de uno (unidos). */
function loadedRanges(text: string, values: string[], min = LOADED_MIN_CHARS): [number, number][] {
  const r: [number, number][] = []
  const F = LOADED_FRAGMENT_CHARS
  for (const v of new Set(values)) {
    if (v.length < min) continue
    if (v.length < F) {
      for (let i = text.indexOf(v); i >= 0; i = text.indexOf(v, i + v.length)) r.push([i, i + v.length])
      continue
    }
    // principio: se extiende hacia adelante mientras coincida (una coincidencia completa también cae aquí)
    const head = v.slice(0, F)
    for (let i = text.indexOf(head); i >= 0; i = text.indexOf(head, i + 1)) {
      let k = F
      while (k < v.length && text[i + k] === v[k]) k++
      r.push([i, i + k])
    }
    // final: se extiende hacia atrás
    const tail = v.slice(-F)
    for (let j = text.indexOf(tail); j >= 0; j = text.indexOf(tail, j + 1)) {
      const end = j + F
      let k = F
      while (k < v.length && end - k - 1 >= 0 && text[end - k - 1] === v[v.length - k - 1]) k++
      r.push([end - k, end])
    }
  }
  r.sort((a, b) => a[0] - b[0] || b[1] - a[1])
  const merged: [number, number][] = []
  for (const x of r) {
    const last = merged.at(-1)
    if (last && x[0] < last[1]) last[1] = Math.max(last[1], x[1])
    else merged.push([x[0], x[1]])
  }
  return merged
}

/**
 * Cambia por [REDACTED:<tipo>] las llaves conocidas (SECRET_PATTERNS) y los valores cargados (`values`): completos
 * desde LOADED_MIN_CHARS y, desde LOADED_FRAGMENT_CHARS, también su principio o su final truncados ("loaded-key").
 * Un pedazo de en medio de un valor cargado no se detecta.
 */
export function redactSecrets(text: string, values: string[]): { text: string; count: number } {
  return redactWith(text, values, LOADED_MIN_CHARS, SECRET_PATTERNS, false)
}

function redactWith(text: string, values: string[], min: number, patterns: typeof SECRET_PATTERNS, strictPem: boolean): { text: string; count: number } {
  let count = 0
  let out = ""
  let at = 0
  for (const [a, b] of loadedRanges(text, values, min)) {
    out += text.slice(at, a) + "[REDACTED:loaded-key]"
    at = b
    count++
  }
  out += text.slice(at)
  const pem = redactPem(out, strictPem)
  out = pem.text
  count += pem.count
  for (const p of patterns)
    out = out.replace(p.re, (_m: string, g1: unknown) => {
      count++
      return (p.keep && typeof g1 === "string" ? g1 : "") + `[REDACTED:${p.type}]`
    })
  return { text: out, count }
}

const PEM_BEGIN = /-----BEGIN ([A-Z0-9 ]*)PRIVATE KEY-----/g
const PEM_END = /-----END ([A-Z0-9 ]*)PRIVATE KEY-----/g
/** Lo que puede haber en el cuerpo de un PEM (base64, espacios, encabezados Proc-Type/DEK-Info y los `\` de un `\n` escapado). */
const PEM_BODY = /[A-Za-z0-9+/=\s:,.\\-]/

/**
 * Cambia por [REDACTED:private-key] cada bloque `-----BEGIN … PRIVATE KEY-----` … `-----END … PRIVATE KEY-----`, con
 * la semántica de `BEGIN[\s\S]*?END` (el primer END después de cada BEGIN; sin solaparse) o, con `strict` (lo que va
 * al proveedor), de `BEGIN (X)PRIVATE KEY-----[cuerpo de PEM]*?-----END \1PRIVATE KEY-----` (el mismo tipo en los dos
 * y solo caracteres de PEM en medio). En tiempo lineal: los END se buscan una sola vez y cada BEGIN avanza un puntero
 * (por tipo, con `strict`); el primer carácter que no es de PEM se recuerda y solo se vuelve a buscar hacia adelante.
 */
export function redactPem(text: string, strict: boolean): { text: string; count: number } {
  if (!text.includes("-----BEGIN ") || !text.includes("-----END ")) return { text, count: 0 }
  const ends: { at: number; end: number }[] = []
  const byType = new Map<string, { at: number; end: number }[]>()
  for (const m of text.matchAll(PEM_END)) {
    const e = { at: m.index, end: m.index + m[0].length }
    ends.push(e)
    const t = m[1]!
    if (!byType.has(t)) byType.set(t, [])
    byType.get(t)!.push(e)
  }
  if (ends.length === 0) return { text, count: 0 }
  const ptr = new Map<unknown, number>()
  let bad = -1 // primer carácter que no es de PEM en [bad, …) a partir del último cuerpo visto (con strict)
  let out = ""
  let last = 0
  let count = 0
  const re = new RegExp(PEM_BEGIN.source, "g")
  for (let m = re.exec(text); m !== null; m = re.exec(text)) {
    const bodyStart = m.index + m[0].length
    const list = strict ? byType.get(m[1]!) : ends
    if (list === undefined) continue
    let k = ptr.get(list) ?? 0
    while (k < list.length && list[k]!.at < bodyStart) k++
    ptr.set(list, k)
    if (k >= list.length) continue
    const e = list[k]!
    if (strict) {
      if (bad < bodyStart) {
        bad = bodyStart
        while (bad < text.length && PEM_BODY.test(text[bad]!)) bad++
      }
      if (bad < e.at) continue
    }
    out += text.slice(last, m.index) + "[REDACTED:private-key]"
    last = e.end
    count++
    re.lastIndex = e.end
  }
  return count === 0 ? { text, count: 0 } : { text: out + text.slice(last), count }
}

/** Los patrones para lo que va al proveedor (además del PEM estricto): los prefijos conocidos. */
const PROVIDER_PATTERNS: typeof SECRET_PATTERNS = SECRET_PATTERNS.filter((p) => !p.generic)

/**
 * Para lo que se manda al proveedor: solo los prefijos de llaves conocidas (sk-or-, sk-ant-, sk-proj-, nvapi-, gsk_,
 * AIza…/AQ.…, ghp_/github_pat_…, AKIA…, xox…), un bloque PEM de llave privada con cuerpo de PEM (base64, encabezados
 * Proc-Type/DEK-Info y escapes \n; nunca un código que solo menciona BEGIN y END) y los valores cargados de
 * PROVIDER_LOADED_MIN_CHARS o más (completos o su principio/final truncado de 12+). Sin las heurísticas genéricas.
 * Se aplica a una sola cadena ya decodificada (egress la usa sobre cada valor de texto del JSON, nunca sobre el JSON
 * serializado), así que un BEGIN de un mensaje y un END de otro nunca se juntan.
 */
export function redactProviderKeys(text: string, values: string[]): { text: string; count: number } {
  return redactWith(text, values, PROVIDER_LOADED_MIN_CHARS, PROVIDER_PATTERNS, true)
}

function readForRewrite(path: string): Record<string, unknown> {
  const r = readSecretsRaw(path)
  if (r.kind === "refused") throw new Error(r.problem)
  return r.kind === "ok" ? r.raw : bare<unknown>()
}

function writeSecrets(path: string, raw: Record<string, unknown>): void {
  ensurePrivateDir(dirname(path))
  writeBytesAtomic(path, new TextEncoder().encode(JSON.stringify(raw, null, 2) + "\n"), 0o600)
}

/** El nombre de un proveedor para secrets.json (minúsculas, cifras y guiones; hasta 40). Lanza si no vale. */
export function checkProviderName(provider: string): void {
  if (!/^[a-z0-9][a-z0-9-]{0,39}$/.test(provider)) throw new Error(`invalid provider name "${provider}"`)
}

/** `chimp --set-key P`: P debe ser un proveedor conocido o uno propio ya declarado en config.json (evita erratas). */
export function checkKnownProvider(provider: string, providers: Record<string, unknown>): void {
  checkProviderName(provider)
  if (Object.hasOwn(KEY_ENVS, provider) || Object.hasOwn(providers, provider)) return
  const known = [...new Set([...Object.keys(KEY_ENVS), ...Object.keys(providers)])]
  throw new Error(`unknown provider "${provider}" (known: ${known.join(", ")}); a custom provider must be declared under "providers" in config.json first`)
}

/** Guarda la llave de `provider`; las demás entradas del archivo (también las que no se usan al leer) quedan tal cual. */
export function setKey(path: string, provider: string, value: string): void {
  checkProviderName(provider)
  const v = value.trim()
  if (!v || /[\x00-\x1f]/.test(v) || v.length > 4096) throw new Error("the key is empty or has control characters")
  const raw = readForRewrite(path)
  raw[provider] = v
  writeSecrets(path, raw)
}

/** Quita la entrada de `provider` (sea cual sea su valor); las demás quedan tal cual. false si no estaba. */
export function removeKey(path: string, provider: string): boolean {
  checkProviderName(provider)
  const raw = readForRewrite(path)
  if (!Object.hasOwn(raw, provider)) return false
  delete raw[provider]
  writeSecrets(path, raw)
  return true
}

type SignalSource = { on(ev: NodeJS.Signals, fn: () => void): unknown; off(ev: NodeJS.Signals, fn: () => void): unknown }
const RESTORE_SIGNALS: [NodeJS.Signals, number][] = [
  ["SIGINT", 2],
  ["SIGTERM", 15],
  ["SIGHUP", 1],
]

/**
 * Lee una línea sin eco (en una terminal, modo crudo); sin terminal, la primera línea de la entrada. Enter termina;
 * Ctrl+D termina como el fin de la entrada (con lo tecleado hasta ahí); Ctrl+C cancela. En modo crudo, un SIGINT,
 * SIGTERM o SIGHUP de fuera restaura la terminal antes de salir (código 128 + señal).
 */
export async function readSecretInput(
  input: AsyncIterable<Uint8Array> & { isTTY?: boolean; setRawMode?: (b: boolean) => void },
  write: (s: string) => void,
  o: { signals?: SignalSource; exit?: (code: number) => void } = {},
): Promise<string> {
  const tty = input.isTTY === true && typeof input.setRawMode === "function"
  const signals = o.signals ?? process
  const exit = o.exit ?? ((code: number) => process.exit(code))
  let restored = false
  const restore = () => {
    if (restored) return
    restored = true
    if (tty) input.setRawMode!(false)
    write("\n")
  }
  const handlers = tty
    ? RESTORE_SIGNALS.map(([sig, n]) => [sig, () => (restore(), exit(128 + n))] as [NodeJS.Signals, () => void])
    : []
  if (tty) {
    input.setRawMode!(true)
    for (const [sig, h] of handlers) signals.on(sig, h)
  }
  let s = ""
  const dec = new TextDecoder()
  try {
    for await (const chunk of input) {
      for (const ch of dec.decode(chunk, { stream: true })) {
        if (ch === "\r" || ch === "\n" || ch === "\u0004") return s
        if (ch === "\u0003") throw new Error("cancelled")
        if (ch === "\u007f" || ch === "\b") s = s.slice(0, -1)
        else s += ch
      }
    }
    return s
  } finally {
    for (const [sig, h] of handlers) signals.off(sig, h)
    restore()
  }
}
