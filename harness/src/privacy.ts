// Privacidad (spec SP5 §7). Nivel por proyecto: privacy.projects de la configuración global (rutas exactas o globs; gana el
// patrón más largo) → <proyecto>/.chimp/config.json (solo puede endurecer) → privacy.default ("ask" por omisión).
// Consentimiento por proveedor en ~/.config/chimp/consent.json (0600). egress.ts los aplica en cada petición.
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, readSync } from "node:fs"
import { dirname, join } from "node:path"
import { KNOWN_PROVIDERS } from "./config-sections"
import { ensurePrivateDir, writeBytesAtomic } from "./control/snapshots"
import type { PrivacyLevel } from "./providers/types"
import { chimpConfigDir } from "./xdg"

const RANK: Record<PrivacyLevel, number> = { local: 0, "no-train": 1, any: 2 }
/** El más estricto de dos niveles. Un nivel desconocido (dato corrupto) cuenta como el más estricto ("local"), nunca se elige el otro. */
export const harden = (a: PrivacyLevel, b: PrivacyLevel): PrivacyLevel => {
  const ra = RANK[a], rb = RANK[b]
  if (ra === undefined || rb === undefined) return "local"
  return ra <= rb ? a : b
}

/** Un segmento (sin "/") con "*" (cualquier cosa) y "?" (un carácter); un "**" dentro de un segmento vale como "*". Voraz, sin retroceso exponencial. */
function segMatch(pat: string, s: string): boolean {
  let p = 0, i = 0, star = -1, mark = 0
  while (i < s.length) {
    if (p < pat.length && (pat[p] === "?" || pat[p] === s[i])) { p++; i++ }
    else if (p < pat.length && pat[p] === "*") { star = p++; mark = i }
    else if (star >= 0) { p = star + 1; i = ++mark }
    else return false
  }
  while (p < pat.length && pat[p] === "*") p++
  return p === pat.length
}

/** Glob por segmentos: "*" y "?" no cruzan "/", un segmento "**" vale por cero o más segmentos
 * (así que un patrón con ese segmento en medio casa también sin él); una "/" final del patrón se ignora. Programación dinámica O(segmentos del patrón x segmentos de la ruta): sin ReDoS. */
export function globMatch(pattern: string, path: string): boolean {
  const split = (x: string) => {
    const r = x.split("/")
    if (r.length > 1 && r[r.length - 1] === "") r.pop()
    return r
  }
  const P = split(pattern).filter((x, i, a) => !(x === "**" && a[i - 1] === "**"))
  const S = split(path)
  const w = S.length + 1
  // ok[i*w+j]: P[i..] casa con S[j..]
  const ok = new Uint8Array((P.length + 1) * w)
  ok[P.length * w + S.length] = 1
  for (let i = P.length - 1; i >= 0; i--) {
    const dstar = P[i] === "**"
    for (let j = S.length; j >= 0; j--) {
      let r = false
      if (dstar) r = ok[(i + 1) * w + j] === 1 || (j < S.length && ok[i * w + j + 1] === 1)
      else r = j < S.length && ok[(i + 1) * w + j + 1] === 1 && segMatch(P[i]!, S[j]!)
      ok[i * w + j] = r ? 1 : 0
    }
  }
  return ok[0] === 1
}

/** La coincidencia más larga gana; a igual longitud, el nivel más estricto. */
export function matchProject(projects: Record<string, PrivacyLevel>, project: string): { pattern: string; level: PrivacyLevel } | null {
  let best: { pattern: string; level: PrivacyLevel } | null = null
  for (const [pattern, level] of Object.entries(projects)) {
    if (!(pattern === project || globMatch(pattern, project))) continue
    if (!best || pattern.length > best.pattern.length) best = { pattern, level }
    else if (pattern.length === best.pattern.length) {
      const h = harden(best.level, level)
      if (h !== best.level) best = { pattern, level: h }
    }
  }
  return best
}

/** El nivel que pide el propio repositorio (<proyecto>/.chimp/config.json, clave "privacy"), o null. El archivo es del
 * repositorio (no es de confianza): solo un archivo regular (ni enlaces, ni FIFOs), pequeño, y solo se mira "privacy". */
export function readRepoLevel(project: string): PrivacyLevel | null {
  const dir = join(project, ".chimp")
  const path = join(dir, "config.json")
  try {
    // ni .chimp ni config.json pueden ser enlaces (apuntarían fuera del proyecto)
    if (!lstatSync(dir).isDirectory()) return null
    if (!lstatSync(path).isFile()) return null
  } catch {
    return null
  }
  let fd: number
  try {
    fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
  } catch {
    return null
  }
  try {
    const st = fstatSync(fd)
    if (!st.isFile() || st.size > 65536) return null
    const buf = Buffer.alloc(st.size)
    let got = 0
    while (got < st.size) {
      const n = readSync(fd, buf, got, st.size - got, got)
      if (n <= 0) break
      got += n
    }
    const v = JSON.parse(buf.subarray(0, got).toString("utf8")) as { privacy?: unknown }
    return v && (v.privacy === "local" || v.privacy === "no-train" || v.privacy === "any") ? v.privacy : null
  } catch {
    return null
  } finally {
    closeSync(fd)
  }
}

export interface PrivacyResolution {
  level: PrivacyLevel | "ask"
  /** De dónde viene, para /privacy y --doctor. */
  source: string
  repo?: PrivacyLevel
}

export function resolvePrivacy(cfg: { default: "ask" | PrivacyLevel; projects: Record<string, PrivacyLevel> }, project: string): PrivacyResolution {
  const repo = readRepoLevel(project) ?? undefined
  const m = matchProject(cfg.projects, project)
  const base: PrivacyResolution = m ? { level: m.level, source: `config: "${m.pattern}"` } : { level: cfg.default, source: "privacy.default" }
  if (!repo) return base
  // el repositorio solo endurece: un "any" del repo nunca afloja; con "ask" pendiente, su nivel cuenta si es local
  if (base.level === "ask") return repo === "local" ? { level: "local", source: "<project>/.chimp/config.json", repo } : { ...base, repo }
  const level = harden(base.level, repo)
  return level === base.level ? { ...base, repo } : { level, source: "<project>/.chimp/config.json (hardens the config)", repo }
}

/** Una línea de política y el enlace oficial (diálogo de consentimiento, §7.4). */
export const PROVIDER_TERMS: Record<string, { line: string; url: string }> = {
  openrouter: { line: "OpenRouter routes to many providers; free endpoints may log or train unless data_collection is denied (chimp denies it at the no-train level).", url: "https://openrouter.ai/docs/features/privacy-and-logging" },
  nvidia: { line: "NVIDIA build records inputs and outputs to improve its models and is for evaluation only.", url: "https://build.nvidia.com/" },
  gemini: { line: "The free Gemini API uses content to improve Google products; outside the EEA humans may review it.", url: "https://ai.google.dev/gemini-api/terms" },
  groq: { line: "Groq does not train on inputs or outputs; it keeps logs up to 30 days unless Zero Data Retention is on.", url: "https://console.groq.com/docs/your-data" },
  cloudflare: { line: "Cloudflare Workers AI does not train on customer content and keeps no data unless AI Gateway logging is on.", url: "https://developers.cloudflare.com/workers-ai/platform/data-usage/" },
  // el trabajador opencode (SP9 A2): no es un proveedor de chimp, pero la tarea y los archivos que lee van a OpenCode Zen
  opencode: {
    line: "The opencode worker sends the task and the project files it reads to OpenCode Zen; its free models may retain data and use it to improve them, except the zero-retention ones (deepseek-v4.1-flash-free, hy4-flash-free).",
    url: "https://opencode.ai/docs/zen/",
  },
}

/** El consentimiento del trabajador opencode (task type opencode, SP9 A2): su id en consent.json. */
export const OPENCODE_CONSENT = "opencode"

export function providersAllowed(level: PrivacyLevel): string[] {
  if (level === "local") return []
  if (level === "no-train") return ["groq", "cloudflare", "openrouter (data_collection: deny)"]
  return ["groq", "cloudflare", "openrouter", "nvidia", "gemini"]
}

/** Los proveedores que conoce una corrida: los cinco de chimp, los `custom` de config.json y el trabajador opencode
 * (OpenCode Zen) (destinos del consentimiento con "all": /privacy consent all y chimp --consent all). */
export function consentProviders(providers: Record<string, unknown>): string[] {
  const known: string[] = [...KNOWN_PROVIDERS]
  const all = [...known, ...Object.keys(providers).filter((p) => !known.includes(p))]
  return all.includes(OPENCODE_CONSENT) ? all : [...all, OPENCODE_CONSENT]
}

export function consentPath(env: Record<string, string | undefined> = process.env): string {
  return join(chimpConfigDir(env), "consent.json")
}

export class ConsentStore {
  constructor(private path: string) {}
  // objeto sin prototipo: "__proto__" y "constructor" son nombres de proveedor como cualquier otro
  private read(): Record<string, { consent: boolean; at: string }> {
    const out: Record<string, { consent: boolean; at: string }> = Object.create(null)
    try {
      const v = JSON.parse(readFileSync(this.path, "utf8"))
      if (v && typeof v === "object" && !Array.isArray(v)) for (const k of Object.keys(v)) out[k] = v[k]
    } catch {}
    return out
  }
  get(provider: string): boolean | undefined {
    const e = this.read()[provider]
    return typeof e?.consent === "boolean" ? e.consent : undefined
  }
  set(provider: string, yes: boolean): void {
    const all = this.read()
    all[provider] = { consent: yes, at: new Date().toISOString() }
    ensurePrivateDir(dirname(this.path))
    writeBytesAtomic(this.path, new TextEncoder().encode(JSON.stringify(all, null, 2) + "\n"), 0o600)
  }
  all(): Record<string, boolean> {
    return Object.fromEntries(Object.entries(this.read()).filter(([, e]) => typeof e?.consent === "boolean").map(([k, e]) => [k, e.consent]))
  }
}

/** El nivel vigente de la sesión: egress lo lee en cada petición (endurecer aplica desde la siguiente). */
export class PrivacyState {
  constructor(private o: { level: PrivacyLevel; source: string }) {}
  get level(): PrivacyLevel {
    return this.o.level
  }
  get source(): string {
    return this.o.source
  }
  set(level: PrivacyLevel, source: string): void {
    this.o = { level, source }
  }
}
