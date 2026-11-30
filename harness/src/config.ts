// Configuración de chimp: ~/.config/chimp/config.json (o $XDG_CONFIG_HOME/chimp/config.json).
import { existsSync, mkdirSync, readFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { writeAtomic } from "./tools/util"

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
}

const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"])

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

function stringList(x: unknown, path: string, key: string): string[] {
  if (x === undefined) return []
  if (!Array.isArray(x) || !x.every((s) => typeof s === "string"))
    throw new ConfigError(`${path}: "permissions.${key}" must be an array of strings`)
  return [...x]
}

/** Valida un objeto de configuración y lo aplica sobre `cfg` (que se modifica y se devuelve). */
function applyConfig(cfg: ChimpConfig, o: Record<string, unknown>, path: string): ChimpConfig {
  const target = cfg as unknown as Record<string, unknown>
  for (const k of Object.keys(o)) {
    if (FORBIDDEN_KEYS.has(k) || !Object.hasOwn(cfg, k)) throw new ConfigError(`${path}: unknown key "${k}"`)
    const v = o[k]
    if (k === "permissions") {
      if (typeof v !== "object" || v === null || Array.isArray(v))
        throw new ConfigError(`${path}: "permissions" must be {"allow": [...], "deny": [...]}`)
      const p = v as Record<string, unknown>
      for (const pk of Object.keys(p))
        if (pk !== "allow" && pk !== "deny") throw new ConfigError(`${path}: unknown key "permissions.${pk}" (expected "allow" and "deny")`)
      cfg.permissions = {
        allow: stringList(Object.hasOwn(p, "allow") ? p.allow : undefined, path, "allow"),
        deny: stringList(Object.hasOwn(p, "deny") ? p.deny : undefined, path, "deny"),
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

export function loadConfig(path = configPath(), env: Record<string, string | undefined> = process.env): ChimpConfig {
  const cfg = defaultConfig(env)
  if (!existsSync(path)) return cfg
  return applyConfig(cfg, parseObject(readFileSync(path, "utf8"), path), path)
}

/**
 * Guarda solo las claves dadas, conservando el resto del archivo. Si el archivo actual no es JSON válido
 * (o el resultado no sería una configuración válida) lanza ConfigError y no lo toca. Escribe con un
 * temporal en la misma carpeta y rename, conservando los permisos del archivo.
 */
export function saveConfigPatch(patch: Partial<ChimpConfig>, path = configPath()): void {
  let cur: Record<string, unknown> = {}
  if (existsSync(path)) cur = parseObject(readFileSync(path, "utf8"), path)
  const next: Record<string, unknown> = { ...cur }
  for (const k of Object.keys(patch)) {
    if (FORBIDDEN_KEYS.has(k)) throw new ConfigError(`${path}: unknown key "${k}"`)
    next[k] = (patch as Record<string, unknown>)[k]
  }
  applyConfig(defaultConfig({ HOME: "/" }), next, path)
  mkdirSync(dirname(path), { recursive: true })
  writeAtomic(path, JSON.stringify(next, null, 2) + "\n")
}
