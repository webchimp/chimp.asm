// Catálogo tipo models.dev (spec SP5 §5.5): por modelo, contexto, salida máxima, tool_call, reasoning, visión y estado.
// Fuente https://models.dev/api.json (MIT), filtrada a los proveedores de chimp y guardada en ~/.cache/chimp/models-dev.json
// (24 h, por egress "catalog"); una copia empaquetada (assets/models.json) sirve sin red y en proyectos local, donde nunca
// se descarga nada. "Gratis" no lo decide el catálogo: lo deciden el perfil y los sondeos.
// Todo JSON de fuera (caché, red, copia empaquetada) es no confiable: tope de tamaño, solo archivos regulares, objetos sin
// prototipo y nada de `__proto__`/`constructor`/`prototype` como clave.
import { lstatSync, readFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import { ensurePrivateDir, writeBytesAtomic } from "../control/snapshots"
import type { Egress } from "../net/egress"
import type { ModelInfo, PrivacyLevel } from "../providers/types"
import { xdgBase } from "../xdg"

export const MODELS_DEV_URL = "https://models.dev/api.json"
export const MODELS_DEV_PROVIDERS: Record<string, string> = { openrouter: "openrouter", nvidia: "nvidia", gemini: "google", groq: "groq", cloudflare: "cloudflare-workers-ai" }
/** Tope de lo que se lee de disco o de la red (8 MiB; models.dev completo pesa unos 2 MiB). */
export const MAX_CATALOG_BYTES = 8 * 1024 * 1024
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v)
const BAD_KEYS: ReadonlySet<string> = new Set(["__proto__", "constructor", "prototype"])
const num = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v > 0

type Models = Record<string, Partial<ModelInfo>>
type Providers = Record<string, Models>

/** ~/.cache/chimp (o $XDG_CACHE_HOME/chimp si es absoluta). Dentro: models-dev.json y catalog/<proveedor>.json. */
export function catalogCacheDir(env: Record<string, string | undefined> = process.env): string {
  return join(xdgBase(env.XDG_CACHE_HOME) ?? join(env.HOME ?? homedir(), ".cache"), "chimp")
}

/** Lee un archivo regular (lstat: ni enlaces ni carpetas) de a lo más MAX_CATALOG_BYTES; null si no se puede. */
function readSmallFile(path: string): { text: string; mtimeMs: number } | null {
  try {
    const st = lstatSync(path)
    if (!st.isFile() || st.size > MAX_CATALOG_BYTES) return null
    return { text: readFileSync(path, "utf8"), mtimeMs: st.mtimeMs }
  } catch {
    return null
  }
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

export function parseModelsDev(json: unknown): Providers {
  const out: Providers = Object.create(null)
  if (!isObj(json)) return out
  for (const [ours, theirs] of Object.entries(MODELS_DEV_PROVIDERS)) {
    const p = Object.hasOwn(json, theirs) ? json[theirs] : undefined
    if (!isObj(p) || !isObj(p.models)) continue
    const models: Models = Object.create(null)
    for (const [id, m] of Object.entries(p.models)) {
      if (BAD_KEYS.has(id) || !isObj(m)) continue
      const lim = isObj(m.limit) ? m.limit : {}
      const inputs = isObj(m.modalities) && Array.isArray(m.modalities.input) ? m.modalities.input : []
      models[id] = {
        id,
        tools: m.tool_call === true,
        reasoning: m.reasoning === true,
        vision: inputs.includes("image"),
        ...(num(lim.context) ? { context: lim.context } : {}),
        ...(num(lim.output) ? { maxOutput: lim.output } : {}),
        ...(m.status === "deprecated" ? { deprecated: true } : {}),
      }
    }
    out[ours] = models
  }
  return out
}

/** La copia empaquetada ya viene filtrada ({ providers }): se vuelve a validar campo por campo. */
function sanitizeBundled(json: unknown): Providers {
  const out: Providers = Object.create(null)
  if (!isObj(json) || !isObj(json.providers)) return out
  for (const ours of Object.keys(MODELS_DEV_PROVIDERS)) {
    const p = Object.hasOwn(json.providers, ours) ? json.providers[ours] : undefined
    if (!isObj(p)) continue
    const models: Models = Object.create(null)
    for (const [id, m] of Object.entries(p)) {
      if (BAD_KEYS.has(id) || !isObj(m)) continue
      models[id] = {
        id,
        tools: m.tools === true,
        reasoning: m.reasoning === true,
        vision: m.vision === true,
        ...(num(m.context) ? { context: m.context } : {}),
        ...(num(m.maxOutput) ? { maxOutput: m.maxOutput } : {}),
        ...(m.deprecated === true ? { deprecated: true } : {}),
      }
    }
    out[ours] = models
  }
  return out
}

/** El contexto propio gana; si nadie lo dice se queda sin definir (window() usa su valor por omisión). */
export function mergeInfo(own: Partial<ModelInfo> | undefined, cat: Partial<ModelInfo> | undefined, id: string): ModelInfo {
  const context = num(own?.context) ? own.context : num(cat?.context) ? cat.context : undefined
  return {
    id,
    tools: own?.tools ?? cat?.tools ?? false,
    vision: own?.vision ?? cat?.vision ?? false,
    reasoning: own?.reasoning ?? cat?.reasoning ?? false,
    parallelCalls: own?.parallelCalls ?? cat?.parallelCalls ?? true,
    ...(context !== undefined ? { context } : {}),
    maxOutput: (num(own?.maxOutput) ? own.maxOutput : num(cat?.maxOutput) ? cat.maxOutput : 8192),
    ...(own?.deprecated || cat?.deprecated ? { deprecated: true } : {}),
    ...(own?.reasoningMandatory || cat?.reasoningMandatory ? { reasoningMandatory: true as const } : {}),
  }
}

/** Caché por edad (mtime) de un JSON, p. ej. el /models de un proveedor (6 h). Una caché ilegible se ignora; si no se
 * puede escribir, el valor se devuelve igual. */
export async function cachedJson<T>(path: string, maxAgeMs: number, now: number, fetcher: () => Promise<T>): Promise<T> {
  const f = readSmallFile(path)
  if (f && now - f.mtimeMs < maxAgeMs) {
    const v = parseJson(f.text)
    if (v !== undefined) return v as T
  }
  const v = await fetcher()
  try {
    const bytes = new TextEncoder().encode(JSON.stringify(v))
    if (bytes.length <= MAX_CATALOG_BYTES) {
      ensurePrivateDir(dirname(path))
      writeBytesAtomic(path, bytes, 0o600)
    }
  } catch {
    // sin escritura: se usa lo descargado
  }
  return v
}

export class Catalog {
  private data: Providers = Object.create(null)
  constructor(private o: { bundledPath: string; cachePath: string; egress?: Egress; level: () => PrivacyLevel; now?: () => number; maxAgeMs?: number }) {}

  /** La caché si se puede leer; si no, la copia empaquetada. */
  load(): "cache" | "bundled" {
    const c = readSmallFile(this.o.cachePath)
    if (c) {
      const data = parseModelsDev(parseJson(c.text))
      if (Object.keys(data).length) {
        this.data = data
        return "cache"
      }
    }
    const b = readSmallFile(this.o.bundledPath)
    this.data = b ? sanitizeBundled(parseJson(b.text)) : Object.create(null)
    return "bundled"
  }

  async refresh(): Promise<"network" | "fresh-cache" | "skipped-local" | "failed"> {
    if (this.o.level() === "local" || !this.o.egress) return "skipped-local"
    const now = (this.o.now ?? Date.now)()
    const c = readSmallFile(this.o.cachePath)
    if (c && now - c.mtimeMs < (this.o.maxAgeMs ?? 86_400_000)) {
      const data = parseModelsDev(parseJson(c.text))
      if (Object.keys(data).length) {
        this.data = data
        return "fresh-cache"
      }
    }
    try {
      const r = await this.o.egress({ url: MODELS_DEV_URL, init: { method: "GET" }, provider: { id: "models.dev", host: "models.dev", dataPolicy: "no-train" } }, "catalog")
      if (!r.ok) return "failed"
      const len = Number(r.headers.get("content-length") ?? 0)
      if (len > MAX_CATALOG_BYTES) return "failed"
      const buf = new Uint8Array(await r.arrayBuffer())
      if (buf.length > MAX_CATALOG_BYTES) return "failed"
      const json = parseJson(new TextDecoder().decode(buf))
      const data = parseModelsDev(json)
      if (!Object.keys(data).length) return "failed"
      try {
        ensurePrivateDir(dirname(this.o.cachePath))
        writeBytesAtomic(this.o.cachePath, buf, 0o600)
      } catch {
        // sin escritura: se usa en memoria
      }
      this.data = data
      return "network"
    } catch {
      return "failed"
    }
  }

  info(provider: string, model: string): Partial<ModelInfo> | undefined {
    if (BAD_KEYS.has(provider) || BAD_KEYS.has(model)) return undefined
    return this.data[provider]?.[model]
  }
}
