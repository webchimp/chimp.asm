// `chimp --setup-opencode` (spec SP9 §3, plan B2): registra a chimp como proveedor de opencode 2.x en
// ~/.config/opencode/opencode.json, apuntando a `chimp serve-api` (http://127.0.0.1:<puerto>/v1).
//
// Invariantes:
// - Formato de opencode 2.5.1 (verificado contra su esquema Config.Provider y con `opencode debug config` / `opencode
//   models`): `providers` en plural, `package`, `settings.baseURL`, `models` con `capabilities` y `limit`.
// - La llave nunca se copia: `settings.apiKey` es `{file:<ruta de ~/.config/chimp/api-key>}` (opencode 2.x sustituye
//   `{file:…}` al leer su config, con trim). Si la llave no existe se crea como lo hace serve-api (0600), para que la
//   referencia resuelva. Nada de lo que se imprime lleva la llave.
// - Solo se toca `providers.chimp`: el resto del archivo (otros proveedores, modelo por omisión, permisos…) se conserva
//   con su orden. Un archivo que no es JSON puro (comentarios: opencode también lee JSONC) se rechaza sin tocarlo y se
//   dice qué pegar a mano.
// - Idempotente: si `providers.chimp` ya es igual no se escribe nada (ni respaldo). Si cambia, primero un respaldo con
//   fecha (`opencode.json.bak-AAAAMMDD-HHMMSS`, 0600) y luego escritura atómica (archivo temporal + rename) en 0600 (el
//   archivo puede tener llaves de otros proveedores). Un opencode.json que es un enlace (dotfiles) se escribe en su destino.
// - Los modelos son los que publica un `chimp serve-api` corriendo en ese puerto (GET /v1/models con la llave, por la
//   capacidad loopback atada a 127.0.0.1:<puerto>); si no contesta, unos por omisión con límites conservadores y el aviso
//   de correr esto otra vez con el servidor arriba. Si contesta con CERO modelos (nivel local o sin consentimiento), no se
//   escribe nada: registrar auto/fast daría 404 en cada petición; sale con el motivo y el arreglo.
// - Siempre 127.0.0.1: un serve-api con --host ::1 no es el que se registra aquí.
import { closeSync, constants, existsSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, unlinkSync, writeSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import { DEFAULT_API_PORT, loadOrCreateApiKey, type ApiModel } from "../api/server"
import { createLoopbackEgress } from "../net/egress"
import { chimpConfigDir, xdgBase } from "../xdg"

/** El paquete del proveedor compatible con OpenAI de opencode 2.x. */
export const OPENCODE_PROVIDER_PACKAGE = "@opencode/ai/providers/openai-compatible"
/** El id del proveedor en opencode: los modelos quedan como chimp/auto, chimp/fast… (los mismos ids de serve-api). */
export const OPENCODE_PROVIDER_ID = "chimp"
/** Los modelos cuando serve-api no contesta: los dos que siempre hay con una llave de nube, con límites conservadores
 * (opencode no cabe en menos de ~32k; uno más grande que el real haría que compacte tarde). */
export const DEFAULT_OPENCODE_MODELS: readonly ApiModel[] = [
  { id: "auto", context: 65536, maxOutput: 8192, tools: true, vision: false },
  { id: "fast", context: 65536, maxOutput: 4096, tools: true, vision: false },
]
/** Espera de los encabezados (ms): serve-api no los manda hasta el primer token (fallback antes de él), y un modelo que
 * razona o una cola del proveedor pueden tardar. */
export const OPENCODE_HEADER_TIMEOUT_MS = 600_000
/** Espera de GET /v1/models de serve-api. */
const MODELS_TIMEOUT_MS = 3000

const MODEL_NAMES: Record<string, string> = {
  auto: "chimp auto (router, heavy chain)",
  fast: "chimp fast (router, fast chain)",
  vision: "chimp vision (router)",
  local: "chimp local (CPU engine)",
}

export interface OpencodeModelEntry {
  name: string
  capabilities: { tools: boolean; input: string[]; output: string[] }
  limit: { context: number; output: number }
}

/** `providers.chimp` en opencode.json. */
export interface ChimpProviderEntry {
  name: string
  package: string
  settings: { baseURL: string; apiKey: string; headerTimeout: number }
  compatibility: { streamUsage: boolean; reasoningField: string }
  models: Record<string, OpencodeModelEntry>
}

/** La ruta del config global de opencode: $XDG_CONFIG_HOME/opencode (solo si es absoluta) o ~/.config/opencode. */
export function opencodeConfigPath(env: Record<string, string | undefined> = process.env): string {
  return join(xdgBase(env.XDG_CONFIG_HOME) ?? join(env.HOME ?? homedir(), ".config"), "opencode", "opencode.json")
}

/** La entrada del proveedor: serve-api en 127.0.0.1:<port>, la llave por referencia y los modelos sin el prefijo chimp/. */
export function chimpProviderEntry(o: { port: number; keyPath: string; models: readonly ApiModel[] }): ChimpProviderEntry {
  const models: Record<string, OpencodeModelEntry> = {}
  for (const m of o.models)
    models[m.id] = {
      name: MODEL_NAMES[m.id] ?? `chimp ${m.id}`,
      capabilities: { tools: m.tools, input: m.vision ? ["text", "image"] : ["text"], output: ["text"] },
      limit: { context: m.context, output: m.maxOutput },
    }
  return {
    name: "chimp",
    package: OPENCODE_PROVIDER_PACKAGE,
    settings: { baseURL: `http://127.0.0.1:${o.port}/v1`, apiKey: `{file:${o.keyPath}}`, headerTimeout: OPENCODE_HEADER_TIMEOUT_MS },
    // serve-api manda usage al final (stream_options.include_usage) y el razonamiento en reasoning_content
    compatibility: { streamUsage: true, reasoningField: "reasoning_content" },
    models,
  }
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v)
const posInt = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v > 0

/** Los modelos de una respuesta de GET /v1/models de serve-api ("chimp/<id>"); lo que no tiene esa forma se salta. */
export function modelsFromApi(body: unknown): ApiModel[] {
  if (!isObject(body) || !Array.isArray(body.data)) return []
  const out: ApiModel[] = []
  for (const m of body.data) {
    if (!isObject(m) || typeof m.id !== "string" || !m.id.startsWith("chimp/")) continue
    const id = m.id.slice("chimp/".length)
    if (!/^[a-z0-9][a-z0-9._-]*$/i.test(id) || !posInt(m.context_length) || !posInt(m.max_output_tokens)) continue
    const caps = isObject(m.capabilities) ? m.capabilities : {}
    out.push({ id, context: m.context_length, maxOutput: m.max_output_tokens, tools: caps.tools !== false, vision: caps.vision === true })
  }
  return out
}

/** Los modelos que publica un chimp serve-api en 127.0.0.1:<port> con esa llave; null si no contesta (no corre, otra
 * llave, otro programa en el puerto, tope de tiempo). */
export async function fetchServedModels(port: number, key: string, o: { timeoutMs?: number } = {}): Promise<ApiModel[] | null> {
  const origin = `http://127.0.0.1:${port}`
  try {
    // la capacidad loopback atada a ese origen exacto (la llave de la API no es una de las de los proveedores)
    const egress = createLoopbackEgress(origin, { secretValues: () => [] })
    const res = await egress(`${origin}/v1/models`, { headers: { authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(o.timeoutMs ?? MODELS_TIMEOUT_MS) })
    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined)
      return null
    }
    const body: unknown = await res.json()
    if (!isObject(body) || body.object !== "list") return null
    return modelsFromApi(body)
  } catch {
    return null
  }
}

export interface SetupOpencodeOptions {
  /** opencode.json (opencodeConfigPath). */
  path: string
  port: number
  /** El archivo de la llave de serve-api (va por referencia). */
  keyPath: string
  models: readonly ApiModel[]
  /** Para el nombre del respaldo (UTC). */
  now?: Date
}

export interface SetupOpencodeResult {
  path: string
  /** El archivo que se escribió (el destino si `path` es un enlace). */
  target: string
  created: boolean
  changed: boolean
  backup?: string
  entry: ChimpProviderEntry
}

const stamp = (d: Date) => d.toISOString().replace(/\.\d+Z$/, "").replace(/-|:/g, "").replace("T", "-")

/** Escribe `data` en un archivo nuevo (O_EXCL, 0600); lo borra si no termina. */
function writeNew(path: string, data: Buffer): void {
  const fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0), 0o600)
  let ok = false
  try {
    let n = 0
    while (n < data.length) n += writeSync(fd, data, n, data.length - n)
    ok = true
  } finally {
    closeSync(fd)
    if (!ok)
      try {
        unlinkSync(path)
      } catch {
        // ya no está
      }
  }
}

/** El respaldo: `<archivo>.bak-AAAAMMDD-HHMMSS` (o con -2, -3… si ya existe), 0600, con los bytes de antes. */
function backup(target: string, bytes: Buffer, now: Date): string {
  const base = `${target}.bak-${stamp(now)}`
  for (let i = 1; ; i++) {
    const p = i === 1 ? base : `${base}-${i}`
    try {
      writeNew(p, bytes)
      return p
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST" || i >= 100) throw e
    }
  }
}

/** Agrega o actualiza `providers.chimp` en opencode.json (ver las invariantes arriba). */
export function setupOpencode(o: SetupOpencodeOptions): SetupOpencodeResult {
  const entry = chimpProviderEntry(o)
  let target = o.path
  let bytes: Buffer | undefined
  let link = false
  try {
    link = lstatSync(o.path).isSymbolicLink()
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw new Error(`cannot read ${o.path}: ${(e as NodeJS.ErrnoException).code}`)
  }
  if (link)
    try {
      target = realpathSync(o.path)
    } catch {
      throw new Error(`${o.path} is a link to a file that does not exist; fix or remove the link and run chimp --setup-opencode again`)
    }
  try {
    bytes = readFileSync(target)
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw new Error(`cannot read ${target}: ${(e as NodeJS.ErrnoException).code}`)
  }
  let doc: Record<string, unknown> = {}
  // un BOM de UTF-8 (editores de Windows) no hace que el archivo deje de ser JSON
  const raw = bytes?.toString("utf8") ?? ""
  const text = (raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw).trim()
  if (text !== "") {
    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch {
      const snippet = JSON.stringify({ providers: { chimp: entry } }, null, 2)
      throw new Error(`${target} is not plain JSON (comments or trailing commas?), so chimp leaves it alone; add this to it by hand:\n${snippet}`)
    }
    if (!isObject(parsed)) throw new Error(`${target} is not a JSON object; chimp leaves it alone`)
    if (parsed.providers !== undefined && !isObject(parsed.providers)) throw new Error(`${target}: "providers" is not an object; chimp leaves it alone`)
    doc = parsed
  }
  const providers = isObject(doc.providers) ? doc.providers : {}
  const created = bytes === undefined
  if (!created && JSON.stringify(providers[OPENCODE_PROVIDER_ID]) === JSON.stringify(entry)) return { path: o.path, target, created, changed: false, entry }
  // el resto del archivo tal cual y en su orden; `providers` al final si no estaba
  const next = { ...doc, providers: { ...providers, [OPENCODE_PROVIDER_ID]: entry } }
  mkdirSync(dirname(target), { recursive: true, mode: 0o700 })
  const saved = bytes !== undefined ? backup(target, bytes, o.now ?? new Date()) : undefined
  const tmp = `${target}.tmp-${process.pid}-${Date.now()}`
  writeNew(tmp, Buffer.from(`${JSON.stringify(next, null, 2)}\n`))
  try {
    renameSync(tmp, target)
  } catch (e) {
    try {
      unlinkSync(tmp)
    } catch {
      // ya no está
    }
    throw e
  }
  return { path: o.path, target, created, changed: true, ...(saved ? { backup: saved } : {}), entry }
}

export interface RunSetupOpencodeOptions {
  port: number
  env?: Record<string, string | undefined>
  say: (line: string) => void
  now?: Date
  /** Espera de GET /v1/models (MODELS_TIMEOUT_MS). */
  timeoutMs?: number
}

/** Por qué un serve-api que contesta no publica modelos, y qué hacer (sin la llave). */
export function noModelsMessage(port: number): string {
  const portFlag = port === DEFAULT_API_PORT ? "" : ` --port ${port}`
  return [
    `chimp serve-api on 127.0.0.1:${port} publishes no models, so opencode.json was not changed (chimp/auto would answer 404).`,
    `serve-api uses the strictest of privacy.default and every privacy.projects level in ~/.config/chimp/config.json ("ask", the default, counts as local; <repo>/.chimp/config.json does not apply to it), and only providers with a key and saved consent.`,
    `Set privacy.default to "no-train" or "any", make sure no privacy.projects entry is "local", give consent (chimp --consent all or chimp --consent PROVIDER), restart chimp serve-api${portFlag} and run chimp --setup-opencode${portFlag} again.`,
  ].join("\n")
}

/** `chimp --setup-opencode [--port N]`: la llave (creada si falta), los modelos de serve-api (o los de omisión), el
 * archivo y lo que se le dice al usuario (sin la llave). Si serve-api contesta pero no publica ningún modelo, no se
 * escribe nada (registrar auto/fast daría 404) y se lanza un Error con el motivo y el arreglo. */
export async function runSetupOpencode(o: RunSetupOpencodeOptions): Promise<SetupOpencodeResult & { served: boolean }> {
  const env = o.env ?? process.env
  const keyPath = join(chimpConfigDir(env), "api-key")
  const key = loadOrCreateApiKey(keyPath)
  const served = await fetchServedModels(o.port, key.key, o.timeoutMs !== undefined ? { timeoutMs: o.timeoutMs } : {})
  if (served && !served.length) throw new Error(noModelsMessage(o.port))
  const models = served ?? DEFAULT_OPENCODE_MODELS
  const path = opencodeConfigPath(env)
  const r = setupOpencode({ path, port: o.port, keyPath, models, ...(o.now ? { now: o.now } : {}) })
  const where = r.target === r.path ? r.path : `${r.path} → ${r.target}`
  const portFlag = o.port === DEFAULT_API_PORT ? "" : ` --port ${o.port}`
  o.say(
    !r.changed
      ? `chimp --setup-opencode: ${where} already has the chimp provider (nothing changed)`
      : `chimp --setup-opencode: ${r.created ? "created" : "updated"} ${where} (providers.chimp)${r.backup ? ` · backup: ${r.backup}` : ""}`,
  )
  o.say(`  base URL  ${r.entry.settings.baseURL}`)
  o.say(`  key       ${r.entry.settings.apiKey} (opencode reads chimp's key file; the key is not copied)${key.created ? " · new key created" : ""}`)
  o.say(`  models    ${models.map((m) => `chimp/${m.id} (${m.context} ctx, ${m.maxOutput} out${m.vision ? ", images" : ""})`).join(", ")}`)
  if (!served)
    o.say(`  note      chimp serve-api is not running on 127.0.0.1:${o.port}, so these are default models and limits; start it and run chimp --setup-opencode${portFlag} again to register its real ones`)
  // opencode también lee otros archivos que pueden tapar o cambiar lo que se escribió aquí
  const jsonc = join(dirname(path), "opencode.jsonc")
  if (existsSync(jsonc)) o.say(`  warning   ${jsonc} also exists; opencode merges it too, and a "providers.chimp" there can override this one`)
  if (env.OPENCODE_CONFIG) o.say(`  warning   OPENCODE_CONFIG is set (${env.OPENCODE_CONFIG}); opencode also loads that file, and a "providers.chimp" there can override this one`)
  o.say(`start the server:  chimp serve-api${portFlag}   (leave it running; opencode talks to it on 127.0.0.1, not with --host ::1)`)
  o.say(`then in opencode:  opencode run -m chimp/auto "…"  or pick chimp/auto with /models`)
  return { ...r, served: served !== null }
}
