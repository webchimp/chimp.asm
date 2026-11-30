// Permisos (spec §4.5): lectura libre dentro del directorio de trabajo; escribir, editar y bash
// preguntan, salvo reglas explícitas (config o "siempre en esta sesión") o comandos de solo lectura.
import type { Args, Tool } from "./tools/types"
import { isInside, resolvePath } from "./tools/util"

export type Decision = { kind: "allow"; reason: string } | { kind: "deny"; reason: string } | { kind: "ask"; rule: string }

export type PermissionAnswer = "once" | "session" | "deny"

const SHELL_META = /[;&|<>`$(){}\n\r\\*?~!]/

const READ_ONLY = new Set(["ls", "cat", "head", "tail", "wc", "pwd", "echo", "which", "file", "stat", "du", "df", "tree", "grep", "rg", "find", "sort", "uniq", "diff", "basename", "dirname", "realpath", "date", "whoami", "uname", "nproc", "free"])
const GIT_READ_ONLY = new Set(["status", "diff", "log", "show", "ls-files", "blame", "rev-parse", "describe", "shortlog", "branch"])
const FIND_UNSAFE = new Set(["-exec", "-execdir", "-delete", "-ok", "-okdir", "-fprint", "-fprint0", "-fprintf", "-fls"])
const GIT_BRANCH_FLAGS = new Set(["-a", "-r", "-v", "-vv", "--all", "--list", "--show-current", "--remotes"])

/** Divide un comando simple en palabras; null si usa sintaxis de shell (tuberías, redirecciones…). */
export function simpleWords(command: string): string[] | null {
  const words: string[] = []
  let cur = ""
  let quote: '"' | "'" | null = null
  let has = false
  for (const ch of command.trim()) {
    if (quote) {
      if (quote === '"' && /[$`\\]/.test(ch)) return null // bash expande $, ` y \ entre comillas dobles
      if (ch === quote) quote = null
      else cur += ch
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      has = true
      continue
    }
    if (SHELL_META.test(ch)) return null
    if (/\s/.test(ch)) {
      if (cur || has) words.push(cur)
      cur = ""
      has = false
      continue
    }
    cur += ch
  }
  if (quote) return null
  if (cur || has) words.push(cur)
  return words.length ? words : null
}

/** Opciones que escriben archivos o ejecutan otros programas aunque el comando esté en la lista. */
function hasUnsafeOption(prog: string, rest: string[]): boolean {
  const long = (x: string, name: string) => x === name || x.startsWith(name + "=")
  switch (prog) {
    case "find":
      return rest.some((x) => FIND_UNSAFE.has(x))
    case "sort":
      return rest.some((x) => long(x, "--output") || /^-[^-]*o/.test(x))
    case "rg":
      return rest.some((x) => long(x, "--pre") || long(x, "--hostname-bin"))
    case "date":
      return rest.some((x) => x === "-s" || long(x, "--set") || /^-[^-]*s/.test(x))
    case "tree":
      return rest.some((x) => x === "-o" || /^-[^-]*o/.test(x))
    case "uniq":
      return rest.filter((x) => !x.startsWith("-")).length > 1 // el segundo archivo es de salida
    default:
      return false
  }
}

/** ¿Es un comando de solo lectura de la lista permitida, sin rutas fuera de cwd? */
export function isReadOnlyCommand(command: string, cwd: string): boolean {
  const w = simpleWords(command)
  if (!w) return false
  const [prog, ...rest] = w
  if (prog === "git") {
    const sub = rest.find((x) => !x.startsWith("-"))
    if (!sub || !GIT_READ_ONLY.has(sub)) return false
    if (rest[0] !== sub) return false
    if (sub === "branch" && !rest.slice(1).every((f) => GIT_BRANCH_FLAGS.has(f))) return false
    if (rest.some((x) => x === "--output" || x.startsWith("--output="))) return false
  } else if (!READ_ONLY.has(prog!)) return false
  if (hasUnsafeOption(prog!, rest)) return false
  // Todo argumento que no sea opción se trata como posible ruta (isInside sigue enlaces simbólicos).
  for (const arg of rest) {
    if (arg.startsWith("-")) continue
    if (!isInside(resolvePath(arg, cwd), cwd)) return false
  }
  return true
}

/** Regla de "siempre en esta sesión": la herramienta, o bash con el prefijo de dos palabras del comando. */
export function ruleFor(tool: Tool, args: Args): string {
  if (tool.spec.name !== "bash") return tool.spec.name
  const w = simpleWords(String(args.command ?? ""))
  if (!w) return "bash:" + String(args.command ?? "").trim()
  const prefix = w[0] === "git" || w[0] === "npm" || w[0] === "bun" || w[0] === "yarn" || w[0] === "make" || w[0] === "cargo" ? w.slice(0, 2) : w.slice(0, 1)
  return "bash:" + prefix.join(" ")
}

/**
 * ¿La regla aplica? Las reglas de bash con prefijo solo aplican a comandos simples (sin metacaracteres),
 * para que "bash:npm test" no autorice "npm test; rm -rf /". Para negar (deny) se es más estricto en el
 * otro sentido: un comando con sintaxis de shell que contiene el prefijo también cuenta.
 */
function matches(rule: string, tool: Tool, args: Args, forDeny = false): boolean {
  const name = tool.spec.name
  if (rule === name) return true
  if (name !== "bash" || !rule.startsWith("bash:")) return false
  const prefix = rule.slice(5).trim()
  if (!prefix) return false
  const cmd = String(args.command ?? "").trim()
  if (simpleWords(cmd) === null) return forDeny && cmd.includes(prefix)
  return cmd === prefix || (cmd + " ").startsWith(prefix + " ")
}

export class PermissionPolicy {
  readonly sessionRules = new Set<string>()
  constructor(
    private cfg: { allow: string[]; deny: string[] },
    private cwd: string,
  ) {}

  check(tool: Tool, args: Args): Decision {
    for (const r of this.cfg.deny) if (matches(r, tool, args, true)) return { kind: "deny", reason: `denied by rule "${r}" in config.json` }
    for (const r of this.cfg.allow) if (matches(r, tool, args)) return { kind: "allow", reason: `rule "${r}" (config)` }
    for (const r of this.sessionRules) if (matches(r, tool, args)) return { kind: "allow", reason: `rule "${r}" (session)` }
    if (tool.kind === "read") {
      const inside = tool.paths(args, this.cwd).every((p) => isInside(p, this.cwd))
      if (inside) return { kind: "allow", reason: "read inside the working directory" }
      return { kind: "ask", rule: tool.spec.name }
    }
    if (tool.spec.name === "bash" && isReadOnlyCommand(String(args.command ?? ""), this.cwd)) {
      const cwdOk = tool.paths(args, this.cwd).every((p) => isInside(p, this.cwd))
      if (cwdOk) return { kind: "allow", reason: "read-only command" }
    }
    return { kind: "ask", rule: ruleFor(tool, args) }
  }

  remember(rule: string): void {
    this.sessionRules.add(rule)
  }

  describe(): string[] {
    return [
      `config allow: ${this.cfg.allow.join(", ") || "(none)"}`,
      `config deny: ${this.cfg.deny.join(", ") || "(none)"}`,
      `session: ${[...this.sessionRules].join(", ") || "(none)"}`,
      `always allowed: reads inside ${this.cwd}; read-only commands (${[...READ_ONLY].slice(0, 8).join(", ")}…, git ${[...GIT_READ_ONLY].join("/")})`,
    ]
  }
}
