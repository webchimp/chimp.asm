// `!`comando`` y bloques ```! de skills y comandos (spec SP5 §10.4, §14.4): corren ANTES de entregar el texto, por el flujo
// normal de permisos de bash (ToolContext.exec: la misma política, el mismo diálogo y el mismo entorno que una llamada del
// modelo); si el usuario niega uno, la carga falla con esa nota. Y la traducción de allowed-tools (§10.5).
//
// allowed-tools nunca da más de lo que el usuario podría aprobar con "siempre en esta sesión" en el diálogo de ese mismo
// comando (ruleFor): `Bash`, `Bash(*)`, `Bash(sh:*)`, `Bash(python3:*)`, `Bash(git:*)`… equivalen a permitir cualquier
// comando y no se traducen (se avisa con `onIgnored`). La única excepción son los scripts de la propia skill
// (`Bash(scripts/x:*)`): la regla nombra la ruta absoluta del script dentro de la carpeta de la skill, sola o tras `sh`.
import { isAbsolute, join, relative, sep } from "node:path"
import { parseCommand, ruleFor } from "../permissions"
import { bash } from "../tools/bash"
import type { ToolContext } from "../tools/types"

/** Tope de comandos `!` por skill: más que esto es una skill rara (o una que quiere cansar al usuario con diálogos). */
export const MAX_BANG_COMMANDS = 20

export function findBangCommands(body: string): { start: number; end: number; command: string }[] {
  const out: { start: number; end: number; command: string }[] = []
  const block = /^```!\r?\n([\s\S]*?)\r?\n```$/gm
  for (const m of body.matchAll(block)) out.push({ start: m.index!, end: m.index! + m[0].length, command: m[1]!.trim() })
  // en línea: el `!` al inicio de la línea o tras un espacio (como Claude Code); "Hola!`x`" no es un comando
  const inline = /(?<=^|\s)!`([^`\n]+)`/gm
  for (const m of body.matchAll(inline)) if (!out.some((o) => m.index! >= o.start && m.index! < o.end)) out.push({ start: m.index!, end: m.index! + m[0].length, command: m[1]!.trim() })
  return out.filter((c) => c.command !== "").sort((a, b) => a.start - b.start)
}

export async function runBangCommands(body: string, exec: NonNullable<ToolContext["exec"]>): Promise<{ ok: true; body: string } | { ok: false; error: string }> {
  const found = findBangCommands(body)
  if (found.length > MAX_BANG_COMMANDS) return { ok: false, error: `the skill has ${found.length} \`!\` commands (the limit is ${MAX_BANG_COMMANDS})` }
  let out = ""
  let at = 0
  for (const c of found) {
    const r = await exec(c.command)
    if (r.kind === "denied") return { ok: false, error: `the skill needs the command \`${c.command}\`, which was not allowed (${r.reason})` }
    out += body.slice(at, c.start) + r.output.replace(/\n+$/, "")
    at = c.end
  }
  return { ok: true, body: out + body.slice(at) }
}

const SIMPLE: Record<string, string> = { Read: "read_file", Write: "write_file", Edit: "edit_file", Glob: "glob", Grep: "grep", LS: "list_dir" }

/** Una ruta como palabra de bash: tal cual si solo tiene caracteres seguros; si no, entre comillas simples (null si trae una). */
function shellWord(p: string): string | null {
  if (/^[A-Za-z0-9_./+@%:,=-]+$/.test(p)) return p
  return p.includes("'") || /[\x00-\x1f\x7f]/.test(p) ? null : `'${p}'`
}

/** ¿Las palabras de `prefix` son el principio de `words`? */
const startsWith = (words: string[], prefix: string[]) => prefix.length > 0 && prefix.length <= words.length && prefix.every((w, i) => words[i] === w)

/**
 * `allowed-tools` de una skill → reglas de chimp. `onIgnored(entrada, motivo)` recibe lo que no se traduce (herramientas que
 * chimp no tiene, comodines que equivaldrían a permitir todo, sintaxis de shell, rutas que salen de la carpeta de la skill).
 */
export function translateAllowedTools(list: string[], skillDir: string, onIgnored?: (entry: string, why: string) => void): string[] {
  const out: string[] = []
  const ignore = (raw: string, why: string) => onIgnored?.(raw, why)
  for (const raw of list) {
    const t = raw.trim()
    if (!t) continue
    if (Object.hasOwn(SIMPLE, t)) {
      out.push(SIMPLE[t]!)
      continue
    }
    const m = /^Bash\((.*)\)$/s.exec(t)
    if (!m) {
      ignore(raw, t === "Bash" ? "it would allow every command" : "chimp has no such tool or form")
      continue
    }
    const p = m[1]!.trim().replace(/(?::\*| \*|\*)$/, "").trim()
    if (!p) {
      ignore(raw, "it would allow every command")
      continue
    }
    if (/[;&|<>`$*?[\]{}~#()\\\n\r\t]/.test(p)) {
      ignore(raw, "shell syntax and wildcards inside a command prefix are not supported")
      continue
    }
    const words = parseCommand(p)?.words
    if (!words) {
      ignore(raw, "not a plain command prefix")
      continue
    }
    if (words[0]!.startsWith("scripts/") || words[0]!.startsWith("./scripts/")) {
      // un script de la skill: su ruta absoluta dentro de la carpeta de la skill (sin `..`), sola o tras `sh`
      const rel = words[0]!.replace(/^\.\//, "")
      const abs = join(skillDir, rel)
      const back = relative(skillDir, abs)
      const word = shellWord(abs)
      if (rel.split("/").includes("..") || back === "" || back.startsWith(".." + sep) || back === ".." || isAbsolute(back) || word === null) {
        ignore(raw, "the script path leaves the skill folder or cannot be written as one word")
        continue
      }
      const rest = words.slice(1).map((w) => shellWord(w))
      if (rest.some((w) => w === null)) {
        ignore(raw, "not a plain command prefix")
        continue
      }
      const tail = rest.length ? " " + rest.join(" ") : ""
      out.push(`bash:${word}${tail}`, `bash:sh ${word}${tail}`)
      continue
    }
    // nunca más amplia que la regla "siempre en esta sesión" del diálogo para ese mismo comando
    const session = ruleFor(bash, { command: p })
    const sw = session.startsWith("bash:") ? parseCommand(session.slice(5))?.words : undefined
    if (!sw || !startsWith(words, sw)) {
      ignore(raw, "it would allow running any command (an interpreter, a launcher or a command that runs others)")
      continue
    }
    out.push(`bash:${p}`)
  }
  return [...new Set(out)]
}
