// Comandos propios en Markdown (spec SP5 §14.4), compatibles con Claude Code y opencode: un archivo `.md` por comando en
// ~/.config/chimp/commands, ~/.claude/commands, la carpeta `commands` vecina de cada skills.extraDirs (la instalación de
// Windows) y las del proyecto (.claude/commands, .opencode/commands, .chimp/commands). `review.md` → /review,
// `git/sync.md` → /git:sync. Entre comandos con el mismo nombre gana el del proyecto (es solo un texto: sus allowed-tools
// nunca valen); entre dos del mismo alcance, el primero.
//
// Frontmatter: description, argument-hint, model, agent (plan|build) y allowed-tools (como las skills: solo los comandos
// personales y solo en ese turno); subagent y los demás se ignoran. Cuerpo: $ARGUMENTS, $1…$n, @archivo (app/mentions.ts)
// y !`cmd` por el flujo de permisos de bash (skills/commands.ts runBangCommands).
//
// Los archivos son entrada no confiable (los del proyecto vienen de repositorios): solo archivos regulares, con tope de
// tamaño, abiertos sin bloquear, frontmatter con las guardas de parseFrontmatter, nombres validados; una carpeta de
// comandos del proyecto cuya ruta real sale del proyecto se salta, y un enlace de archivo del proyecto no sale de su
// carpeta. Los enlaces a carpetas no se siguen (sin ciclos).
import { randomBytes } from "node:crypto"
import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readSync, realpathSync, statSync } from "node:fs"
import { dirname, join, relative, sep } from "node:path"
import { runBangCommands } from "../skills/commands"
import { parseFrontmatter, SKILL_MAX_BYTES } from "../skills/frontmatter"
import { shellSplit } from "../skills/substitute"
import type { ToolContext } from "../tools/types"

export type CommandScope = "personal" | "project"

export interface CustomCommand {
  name: string
  file: string
  scope: CommandScope
  description?: string
  argumentHint?: string
  model?: string
  agent?: "plan" | "build"
  allowedTools: string[]
  body: string
}

export interface CommandDir {
  dir: string
  scope: CommandScope
  /** La ruta real de la carpeta debe quedar dentro de esta (las del proyecto: la raíz del proyecto). */
  within?: string
}

/** Tope de comandos de toda la corrida, de entradas por carpeta y de profundidad de subcarpetas (espacios de nombres). */
export const MAX_COMMANDS = 500
const MAX_ENTRIES_PER_DIR = 1000
const MAX_DEPTH = 3
/** Cada parte del nombre (`git:sync` = `git` y `sync`): minúsculas, dígitos, "-" y "_"; el nombre entero, hasta 64. */
const PART_RE = /^[a-z0-9][a-z0-9_-]*$/
const MAX_NAME = 64

export function commandDirs(o: { home: string; configDir: string; project: string; extraSkillDirs: string[] }): CommandDir[] {
  return [
    { dir: join(o.configDir, "commands"), scope: "personal" },
    { dir: join(o.home, ".claude", "commands"), scope: "personal" },
    ...o.extraSkillDirs.map((d) => ({ dir: join(dirname(d), "commands"), scope: "personal" as const })),
    { dir: join(o.project, ".claude", "commands"), scope: "project", within: o.project },
    { dir: join(o.project, ".opencode", "commands"), scope: "project", within: o.project },
    { dir: join(o.project, ".chimp", "commands"), scope: "project", within: o.project },
  ]
}

// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u{2028}\u{2029}]+/gu
const str = (v: unknown) => {
  if (typeof v === "number" || typeof v === "boolean") v = String(v)
  if (typeof v !== "string") return undefined
  const s = v.replace(CONTROL, " ").trim()
  return s === "" ? undefined : s
}
const list = (v: unknown): string[] =>
  (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : typeof v === "string" ? v.split(/,(?![^()]*\))/) : [])
    .map((s) => s.replace(CONTROL, " ").trim())
    .filter(Boolean)
/** Texto de una ruta o un nombre para los mensajes: sin controles y acotado. */
const shown = (s: string) => s.replace(CONTROL, "?").slice(0, 120)

/** `p` (ya resuelta) está dentro de `root` (ya resuelta), sin ser la misma. */
const strictlyInside = (p: string, root: string) => p.startsWith(root.endsWith(sep) ? root : root + sep)

/** El nombre del comando de un archivo relativo a su carpeta, o null si no es válido. */
export function commandName(rel: string): string | null {
  const parts = rel.replace(/\.md$/i, "").split(/[\\/]/)
  if (parts.some((p) => !PART_RE.test(p))) return null
  const name = parts.join(":")
  // `skill:` y `cmd:` son los prefijos del registro: un comando con ese espacio de nombres nunca se alcanzaría
  if (name.length > MAX_NAME || (parts.length > 1 && (parts[0] === "skill" || parts[0] === "cmd"))) return null
  return name
}

/** Lee un archivo regular con las guardas de las skills: sin bloquear (un FIFO no cuelga), con tope de tamaño. */
function readGuarded(path: string): { text: string } | { problem: string } {
  let fd: number | undefined
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK)
    const st = fstatSync(fd)
    if (!st.isFile()) return { problem: "not a regular file" }
    if (st.size > SKILL_MAX_BYTES) return { problem: "larger than 256 KiB" }
    const buf = Buffer.alloc(Math.min(st.size, SKILL_MAX_BYTES) + 1)
    let n = 0
    for (;;) {
      const r = readSync(fd, buf, n, buf.length - n, null)
      if (r <= 0 || n + r >= buf.length) {
        n += Math.max(r, 0)
        break
      }
      n += r
    }
    if (n > SKILL_MAX_BYTES) return { problem: "larger than 256 KiB" }
    return { text: buf.subarray(0, n).toString("utf8") }
  } catch {
    return { problem: "cannot be read" }
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

/** Los `.md` de una carpeta (ruta real) y sus subcarpetas, en orden: [ruta relativa, ruta a leer]. */
function walk(root: string, scope: CommandScope, problems: string[]): [string, string][] {
  const out: [string, string][] = []
  const visit = (dir: string, depth: number) => {
    let entries: string[]
    try {
      entries = readdirSync(dir).sort().slice(0, MAX_ENTRIES_PER_DIR)
    } catch {
      return
    }
    for (const e of entries) {
      const p = join(dir, e)
      let l
      try {
        l = lstatSync(p)
      } catch {
        continue
      }
      if (l.isDirectory()) {
        if (depth < MAX_DEPTH) visit(p, depth + 1)
        continue
      }
      if (!e.toLowerCase().endsWith(".md")) continue
      let real = p
      if (l.isSymbolicLink()) {
        try {
          real = realpathSync(p)
          // un enlace a una carpeta no se sigue (sin ciclos); uno del proyecto no sale de la carpeta de comandos
          if (!statSync(real).isFile()) continue
        } catch {
          continue
        }
        if (scope === "project" && !strictlyInside(real, root)) {
          problems.push(`${shown(relative(root, p))}: the command file is a link that leaves the commands folder; skipped`)
          continue
        }
      } else if (!l.isFile()) continue
      out.push([relative(root, p), real])
    }
  }
  visit(root, 0)
  return out
}

/**
 * Los comandos de las carpetas (en ese orden) con lo que /skills muestra: los choques de nombres y lo que no se cargó.
 * Entre dos con el mismo nombre gana el del proyecto; entre dos del mismo alcance, el primero.
 */
export function discoverCommandsReport(dirs: CommandDir[], o: { max?: number } = {}): { commands: CustomCommand[]; collisions: { name: string; kept: string; ignored: string }[]; problems: string[] } {
  const max = o.max ?? MAX_COMMANDS
  const byName = new Map<string, CustomCommand>()
  const collisions: { name: string; kept: string; ignored: string }[] = []
  const problems: string[] = []
  let count = 0
  for (const d of dirs) {
    let root: string
    try {
      root = realpathSync(d.dir)
      if (!statSync(root).isDirectory()) continue
    } catch {
      continue
    }
    if (d.within !== undefined) {
      let within: string
      try {
        within = realpathSync(d.within)
      } catch {
        within = d.within
      }
      if (!strictlyInside(root, within)) {
        problems.push(`${shown(d.dir)}: the commands folder is not inside the project (a link points elsewhere); skipped`)
        continue
      }
    }
    for (const [rel, file] of walk(root, d.scope, problems)) {
      if (count >= max) {
        problems.push(`more than ${max} commands: the rest are ignored`)
        return { commands: [...byName.values()], collisions, problems }
      }
      const name = commandName(rel)
      if (name === null) {
        problems.push(`${shown(join(d.dir, rel))}: invalid command name (use lowercase letters, digits, "-" and "_"; subfolders become "folder:name")`)
        continue
      }
      const read = readGuarded(file)
      if ("problem" in read) {
        problems.push(`${shown(join(d.dir, rel))}: ${read.problem}`)
        continue
      }
      const fm = parseFrontmatter(read.text)
      if (fm.problem) {
        problems.push(`${shown(join(d.dir, rel))}: ${fm.problem}`)
        continue
      }
      count++
      const data = fm.data
      const agent = data.agent === "plan" || data.agent === "build" ? data.agent : undefined
      const cmd: CustomCommand = {
        name,
        file: join(d.dir, rel),
        scope: d.scope,
        ...(str(data.description) ? { description: str(data.description) } : {}),
        ...(str(data["argument-hint"]) ? { argumentHint: str(data["argument-hint"]) } : {}),
        ...(str(data.model) ? { model: str(data.model) } : {}),
        ...(agent ? { agent } : {}),
        allowedTools: list(data["allowed-tools"]),
        body: fm.body,
      }
      const prior = byName.get(name)
      if (!prior) byName.set(name, cmd)
      else if (prior.scope === "personal" && d.scope === "project") {
        byName.set(name, cmd)
        collisions.push({ name, kept: cmd.file, ignored: prior.file })
      } else collisions.push({ name, kept: prior.file, ignored: cmd.file })
    }
  }
  return { commands: [...byName.values()], collisions, problems }
}

export function discoverCommands(dirs: CommandDir[]): CustomCommand[] {
  return discoverCommandsReport(dirs).commands
}

/** La parte de /skills de los comandos propios: cada uno con su alcance, archivo y frontmatter; los choques y lo no cargado. */
export function commandsReport(o: { commands: CustomCommand[]; collisions: { name: string; kept: string; ignored: string }[]; problems: string[] }): string {
  const cmds = o.commands.slice().sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
  const lines = [`Custom commands (${cmds.length}) · /<name> [args] runs one · /cmd:<name> always reaches the command`]
  const w = Math.min(28, Math.max(0, ...cmds.map((c) => c.name.length)))
  const pad = " ".repeat(w + 4)
  for (const c of cmds) {
    const facts = [c.scope, shown(c.file), ...(c.agent ? [`agent: ${c.agent}`] : []), ...(c.model ? [`model: ${shown(c.model)}`] : [])]
    lines.push(`  ${c.name.padEnd(w)}  ${facts.join(" · ")}`)
    if (c.description) lines.push(`${pad}${shown(c.description)}`)
    if (c.allowedTools.length > 0 && c.scope === "project") lines.push(`${pad}! allowed-tools ignored (a project command cannot pre-approve tools)`)
  }
  if (o.collisions.length) lines.push("Command collisions", ...o.collisions.map((c) => `  /${c.name}: the one from ${shown(c.ignored)} is ignored; the one from ${shown(c.kept)} is used`))
  if (o.problems.length) lines.push("Commands not loaded", ...o.problems.map((p) => `  ${p}`))
  return lines.join("\n")
}

/**
 * El texto de `/nombre args`: $ARGUMENTS (todo lo escrito), $1…$n (por palabras, con comillas como un shell; en los comandos
 * `$1` es el primero, como en Claude Code); sin ninguno, los argumentos van al final. Luego los `!` por `exec` (el flujo de
 * permisos de bash; uno negado: no se manda nada) y las @menciones con `mentions`.
 *
 * Solo el texto del archivo puede traer `!`: los argumentos (lo escrito por el usuario) y la salida de los comandos se
 * insertan como marcas que ni la búsqueda de `!` ni la de @menciones ven; un argumento dentro de un `!` se le pasa a `exec`
 * ya puesto (el diálogo muestra el comando completo). Las @menciones del texto y de los argumentos sí se adjuntan; las de la
 * salida de un comando no.
 */
export async function expandCommand(
  cmd: CustomCommand,
  args: string,
  o: { cwd: string; exec: NonNullable<ToolContext["exec"]>; mentions: (text: string) => string },
): Promise<{ ok: true; text: string } | { ok: false; error: string }> {
  const nonce = randomBytes(8).toString("hex")
  const values: string[] = []
  const outputs: string[] = []
  const argMark = (v: string) => `\u0000a${nonce}.${values.push(v) - 1}\u0000`
  const argRe = new RegExp(`\u0000a${nonce}\\.(\\d+)\u0000`, "g")
  const outRe = new RegExp(`\u0000o${nonce}\\.(\\d+)\u0000`, "g")
  const unmark = (s: string) => s.replace(argRe, (_m, i: string) => values[Number(i)] ?? "")
  const parts = shellSplit(args)
  let used = false
  let text = cmd.body.replace(/\s+$/, "").replace(/\$ARGUMENTS\b|\$([1-9]\d*)\b/g, (_m, n: string | undefined) => {
    used = true
    return argMark(n === undefined ? args : (parts[Number(n) - 1] ?? ""))
  })
  if (!used && args.trim()) text += `\n\nArguments: ${argMark(args)}`
  const ran = await runBangCommands(text, async (command) => {
    const r = await o.exec(unmark(command))
    if (r.kind === "denied") return r
    return { kind: r.kind, output: `\u0000o${nonce}.${outputs.push(r.output.replace(/\n+$/, "")) - 1}\u0000` }
  })
  if (!ran.ok) return { ok: false, error: unmark(ran.error).replace(/^the skill (needs|has)/, (_m, v: string) => `/${cmd.name} ${v}`) }
  const withFiles = o.mentions(unmark(ran.body))
  return { ok: true, text: withFiles.replace(outRe, (_m, i: string) => outputs[Number(i)] ?? "") }
}
