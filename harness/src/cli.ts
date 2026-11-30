// Argumentos de la línea de comandos de chimp.
import { isAbsolute, join, resolve } from "node:path"
import { THEME_NAMES, type ChimpConfig, type ThemeName } from "./config"

export interface CliArgs {
  help: boolean
  /** Muestra las rutas resueltas (configuración, datos, motor, modelo) y sale. */
  doctor: boolean
  model?: string
  engine?: string
  threads?: number
  ctx?: number
  theme?: ThemeName
  noThink: boolean
  resume?: string
  /** Guion del motor falso ("" = el de demostración, scripts/demo.json). */
  fake?: string
}

export const USAGE = `chimp — a coding agent on chimp.asm (Qwen3-30B-A3B, fully local)

usage: chimp [options]
  --model PATH      .asmbin model (default: config modelPath or $ASMBIN)
  --engine PATH     asm-moe binary (default: build/asm-moe of the repo)
  -t, --threads N   engine threads
  --ctx N           context size (default 32768)
  --theme NAME      ${THEME_NAMES.join(" | ")}
  --no-think        start with thinking off
  --resume [ID]     resume the latest session of this folder (or ID)
  --fake [SCRIPT]   use the fake engine with a JSON script (demo script by default)
  --doctor          show the resolved paths and check the engine and the model
  -h, --help        this help

config: ~/.config/chimp/config.json · sessions: ~/.local/share/chimp/sessions/`

export class CliError extends Error {}

export function parseArgs(argv: string[]): CliArgs {
  const a: CliArgs = { help: false, doctor: false, noThink: false }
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
  for (let i = 0; i < argv.length; i++) {
    const f = argv[i]!
    switch (f) {
      case "-h":
      case "--help":
        a.help = true
        break
      case "--doctor":
        a.doctor = true
        break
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
      default:
        throw new CliError(`unknown option ${f} (chimp --help)`)
    }
  }
  return a
}

/** Una ruta de la línea de comandos, absoluta respecto a la carpeta desde la que se lanzó chimp. */
function abs(p: string, base: string): string {
  return isAbsolute(p) ? p : resolve(base, p)
}

/** La configuración con las opciones de la línea de comandos encima. Las rutas relativas (de la línea de
 * comandos o de config.json) se resuelven contra `base`, la carpeta del usuario: el motor no corre ahí. */
export function applyArgs(cfg: ChimpConfig, a: CliArgs, base: string = process.cwd()): ChimpConfig {
  return {
    ...cfg,
    modelPath: abs(a.model ?? cfg.modelPath, base),
    enginePath: abs(a.engine ?? cfg.enginePath, base),
    threads: a.threads ?? cfg.threads,
    ctx: a.ctx ?? cfg.ctx,
    theme: a.theme ?? cfg.theme,
    think: a.noThink ? false : cfg.think,
  }
}

export function engineCommand(cfg: ChimpConfig): string[] {
  const cmd = [cfg.enginePath, "-m", cfg.modelPath, "--serve"]
  if (cfg.threads > 0) cmd.push("-t", String(cfg.threads))
  if (cfg.ctx > 0) cmd.push("--ctx", String(cfg.ctx))
  return cmd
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
