// Configuración de chimp: ~/.config/chimp/config.json (o $XDG_CONFIG_HOME/chimp/config.json).
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join, resolve } from "node:path"

export const THEME_NAMES = ["tokyo-night", "dracula", "catppuccin-mocha", "gruvbox-dark"] as const
export type ThemeName = (typeof THEME_NAMES)[number]

export interface ChimpConfig {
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
  /** Al llegar una pregunta nueva se quita el razonamiento del ciclo anterior si re-leer cuesta a lo más esto (tokens). */
  stripThinkingMaxRefeed: number
  /** /resume y el reinicio del motor vuelven a leer la conversación; si pasa de esto (tokens) se resume. */
  maxRefeedTokens: number
  permissions: { allow: string[]; deny: string[] }
}

export const REPO_ROOT = resolve(import.meta.dir, "..", "..")

export function defaultConfig(env: Record<string, string | undefined> = process.env): ChimpConfig {
  const home = env.HOME ?? homedir()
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
    permissions: { allow: [], deny: [] },
  }
}

export function configPath(env: Record<string, string | undefined> = process.env): string {
  const base = env.XDG_CONFIG_HOME || join(env.HOME ?? homedir(), ".config")
  return join(base, "chimp", "config.json")
}

export function dataDir(env: Record<string, string | undefined> = process.env): string {
  const base = env.XDG_DATA_HOME || join(env.HOME ?? homedir(), ".local", "share")
  return join(base, "chimp")
}

export class ConfigError extends Error {}

export function loadConfig(path = configPath(), env: Record<string, string | undefined> = process.env): ChimpConfig {
  const cfg = defaultConfig(env)
  if (!existsSync(path)) return cfg
  let raw: unknown
  try {
    raw = JSON.parse(readFileSync(path, "utf8"))
  } catch (e) {
    throw new ConfigError(`${path}: invalid JSON (${(e as Error).message})`)
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new ConfigError(`${path}: expected a JSON object`)
  const o = raw as Record<string, unknown>
  for (const [k, v] of Object.entries(o)) {
    if (!(k in cfg)) throw new ConfigError(`${path}: unknown key "${k}"`)
    const cur = (cfg as unknown as Record<string, unknown>)[k]
    if (k === "permissions") {
      const p = v as { allow?: unknown; deny?: unknown }
      const okList = (x: unknown) => x === undefined || (Array.isArray(x) && x.every((s) => typeof s === "string"))
      if (typeof v !== "object" || v === null || !okList(p.allow) || !okList(p.deny))
        throw new ConfigError(`${path}: "permissions" must be {"allow": [...], "deny": [...]}`)
      cfg.permissions = { allow: (p.allow as string[]) ?? [], deny: (p.deny as string[]) ?? [] }
      continue
    }
    if (typeof v !== typeof cur) throw new ConfigError(`${path}: "${k}" must be a ${typeof cur}`)
    if (k === "theme" && !THEME_NAMES.includes(v as ThemeName))
      throw new ConfigError(`${path}: unknown theme "${v}" (${THEME_NAMES.join(", ")})`)
    ;(cfg as unknown as Record<string, unknown>)[k] = v
  }
  return cfg
}

/** Guarda solo las claves dadas, conservando el resto del archivo. */
export function saveConfigPatch(patch: Partial<ChimpConfig>, path = configPath()): void {
  let cur: Record<string, unknown> = {}
  if (existsSync(path)) {
    try {
      cur = JSON.parse(readFileSync(path, "utf8"))
    } catch {
      cur = {}
    }
  }
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, JSON.stringify({ ...cur, ...patch }, null, 2) + "\n")
}
