// Privacidad (spec SP5 §7). Nivel por proyecto: privacy.projects de la configuración global (rutas exactas o globs; gana el
// patrón más largo) → <proyecto>/.chimp/config.json (solo puede endurecer) → privacy.default ("ask" por omisión).
// Consentimiento por proveedor en ~/.config/chimp/consent.json (0600). egress.ts los aplica en cada petición.
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, readSync } from "node:fs"
import { dirname, join } from "node:path"
import { ensurePrivateDir, writeBytesAtomic } from "./control/snapshots"
import type { PrivacyLevel } from "./providers/types"
import { chimpConfigDir } from "./xdg"

const RANK: Record<PrivacyLevel, number> = { local: 0, "no-train": 1, any: 2 }
export const harden = (a: PrivacyLevel, b: PrivacyLevel): PrivacyLevel => (RANK[a] <= RANK[b] ? a : b)

export function globToRegExp(pattern: string): RegExp {
  let re = ""
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i]!
    if (c === "*" && pattern[i + 1] === "*") {
      // "/**" al final también vale para la carpeta misma
      if (re.endsWith("/") && i + 2 === pattern.length) re = re.slice(0, -1) + "(?:/.*)?"
      else re += ".*"
      i++
    } else if (c === "*") re += "[^/]*"
    else if (c === "?") re += "[^/]"
    else re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&")
  }
  return new RegExp(`^${re}$`)
}

export function matchProject(projects: Record<string, PrivacyLevel>, project: string): { pattern: string; level: PrivacyLevel } | null {
  let best: { pattern: string; level: PrivacyLevel } | null = null
  for (const [pattern, level] of Object.entries(projects)) {
    const hit = pattern === project || globToRegExp(pattern).test(project)
    if (hit && (!best || pattern.length > best.pattern.length)) best = { pattern, level }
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
}

export function providersAllowed(level: PrivacyLevel): string[] {
  if (level === "local") return []
  if (level === "no-train") return ["groq", "cloudflare", "openrouter (data_collection: deny)"]
  return ["groq", "cloudflare", "openrouter", "nvidia", "gemini"]
}

export function consentPath(env: Record<string, string | undefined> = process.env): string {
  return join(chimpConfigDir(env), "consent.json")
}

export class ConsentStore {
  constructor(private path: string) {}
  private read(): Record<string, { consent: boolean; at: string }> {
    try {
      const v = JSON.parse(readFileSync(this.path, "utf8"))
      return v && typeof v === "object" && !Array.isArray(v) ? v : {}
    } catch {
      return {}
    }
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
