// Descubrimiento de skills (spec SP5 §10.2): ~/.config/chimp/skills, ~/.claude/skills, skills.extraDirs (en WSL, las de
// Windows) y las del proyecto (.claude/skills, .chimp/skills). Una carpeta por skill (profundidad 1), enlaces seguidos con
// realpath y detección de ciclos, hasta 200. Si dos tienen el mismo nombre gana la primera. chimp lee la instalación del
// usuario: nunca copia una skill. Los SKILL.md son entrada no confiable (los del proyecto vienen de repos): solo archivos
// regulares, con tope de tamaño, abiertos sin bloquear y sin seguir un enlace que salga de la carpeta de la skill.
import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readSync, realpathSync, statSync } from "node:fs"
import { join, sep } from "node:path"
import { estimateTokens } from "../memory"
import { parseFrontmatter, SKILL_MAX_BYTES } from "./frontmatter"

export type SkillScope = "personal" | "project"
export interface SkillRoot {
  dir: string
  scope: SkillScope
  source: string
  /** Las carpetas de las skills (su ruta real) deben quedar dentro de esta (las del proyecto: la raíz del proyecto). Una
   * skill del proyecto es una raíz de solo lectura (Task 36): un enlace del repositorio a ~ o ~/.ssh no debe abrirla. */
  within?: string
}
export interface Skill {
  name: string
  dir: string
  file: string
  scope: SkillScope
  source: string
  description: string
  whenToUse?: string
  license?: string
  version?: string
  metadata?: unknown
  compatibility?: unknown
  userInvocable: boolean
  modelInvocable: boolean
  argumentHint?: string
  argNames: string[]
  allowedTools: string[]
  unsupported: string[]
  warnings: string[]
  bodyBytes: number
  estimatedTokens: number
}

export const UNSUPPORTED_FIELDS = ["context", "agent", "hooks", "model", "effort", "paths", "shell"]

/** El espacio de nombres de los comandos: minúsculas, dígitos, "-" y ":"; nada de separadores, ".." ni controles. */
export const NAME_RE = /^[a-z0-9][a-z0-9:-]{0,63}$/
const MAX_ENTRIES_PER_ROOT = 1000

export function skillRoots(o: { home: string; configDir: string; extraDirs: string[]; project: string }): SkillRoot[] {
  return [
    { dir: join(o.configDir, "skills"), scope: "personal", source: "~/.config/chimp/skills" },
    { dir: join(o.home, ".claude", "skills"), scope: "personal", source: "~/.claude/skills" },
    ...o.extraDirs.map((d) => ({ dir: d, scope: "personal" as const, source: d })),
    { dir: join(o.project, ".claude", "skills"), scope: "project", source: "<project>/.claude/skills", within: o.project },
    { dir: join(o.project, ".chimp", "skills"), scope: "project", source: "<project>/.chimp/skills", within: o.project },
  ]
}

/** La ruta real de `p` (o la misma si no existe). */
function realOr(p: string): string {
  try {
    return realpathSync(p)
  } catch {
    return p
  }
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

/** Texto de un nombre de carpeta para los mensajes: sin controles y acotado. */
const shown = (s: string) => s.replace(CONTROL, "?").slice(0, 80)

/** Lee SKILL.md si es un archivo regular de la carpeta (un enlace que sale de ella se rechaza). También la herramienta
 * skill (Task 36), al cargarla. */
export function readSkillFile(dir: string, file: string): { text: string } | { problem: string } | null {
  let l
  try {
    l = lstatSync(file)
  } catch {
    return null
  }
  let real = file
  if (l.isSymbolicLink()) {
    try {
      real = realpathSync(file)
    } catch {
      return null
    }
    if (!real.startsWith(dir + sep)) return { problem: "SKILL.md is a link that leaves the skill folder" }
  } else if (!l.isFile()) return { problem: "SKILL.md is not a regular file" }
  let fd: number | undefined
  try {
    fd = openSync(real, constants.O_RDONLY | constants.O_NONBLOCK)
    const st = fstatSync(fd)
    if (!st.isFile()) return { problem: "SKILL.md is not a regular file" }
    if (st.size > SKILL_MAX_BYTES) return { problem: "SKILL.md is larger than 256 KiB" }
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
    if (n > SKILL_MAX_BYTES) return { problem: "SKILL.md is larger than 256 KiB" }
    return { text: buf.subarray(0, n).toString("utf8") }
  } catch {
    return { problem: "SKILL.md cannot be read" }
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

export function discoverSkills(roots: SkillRoot[], o: { disabled: string[]; max?: number }): { skills: Skill[]; collisions: { name: string; kept: string; ignored: string }[]; problems: string[] } {
  const max = o.max ?? 200
  const skills: Skill[] = []
  const collisions: { name: string; kept: string; ignored: string }[] = []
  const problems: string[] = []
  const seenDirs = new Set<string>()
  for (const root of roots) {
    let entries: string[]
    let rootReal: string
    try {
      rootReal = realpathSync(root.dir)
      entries = readdirSync(root.dir).sort().slice(0, MAX_ENTRIES_PER_ROOT)
    } catch {
      continue
    }
    const within = root.within === undefined ? null : realOr(root.within)
    for (const e of entries) {
      if (skills.length >= max) {
        problems.push(`more than ${max} skills: the rest are ignored`)
        return { skills, collisions, problems }
      }
      let dir: string
      try {
        dir = realpathSync(join(root.dir, e))
        if (!statSync(dir).isDirectory()) continue
      } catch {
        continue
      }
      // una skill del proyecto cuya carpeta real sale del proyecto (un enlace, o .claude/skills enlazada afuera) o es la
      // raíz misma se salta
      if (within !== null && !dir.startsWith(within + sep)) {
        problems.push(`${shown(e)}: the skill folder is not inside the project (a link points elsewhere); skipped`)
        continue
      }
      // ciclos y la misma skill por dos enlaces
      if (seenDirs.has(dir) || dir === rootReal) continue
      seenDirs.add(dir)
      const file = join(dir, "SKILL.md")
      const read = readSkillFile(dir, file)
      if (read === null) continue
      if ("problem" in read) {
        problems.push(`${shown(e)}: ${read.problem}`)
        continue
      }
      const fm = parseFrontmatter(read.text)
      if (fm.problem) {
        problems.push(`${shown(e)}: ${fm.problem}`)
        continue
      }
      const d = fm.data
      const warnings: string[] = []
      let name = str(d.name)
      if (!name) {
        name = e
        warnings.push("no name in the frontmatter; using the folder name")
      } else if (name !== e) warnings.push(`the name "${shown(name)}" differs from the folder "${shown(e)}"; the name wins`)
      if (!NAME_RE.test(name)) {
        problems.push(`${shown(e)}: invalid skill name "${shown(name)}" (use lowercase letters, digits, "-" and ":")`)
        continue
      }
      const description = str(d.description)
      if (!description) {
        problems.push(`${shown(e)}: no description (the skill is not loaded)`)
        continue
      }
      if (o.disabled.includes(name)) continue
      const prior = skills.find((s) => s.name === name)
      if (prior) {
        collisions.push({ name, kept: prior.source, ignored: root.source })
        continue
      }
      skills.push({
        name,
        dir,
        file,
        scope: root.scope,
        source: root.source,
        description,
        whenToUse: str(d.when_to_use),
        license: str(d.license),
        version: d.version === undefined ? undefined : str(d.version),
        metadata: d.metadata,
        compatibility: d.compatibility,
        userInvocable: d["user-invocable"] !== false,
        modelInvocable: d["disable-model-invocation"] !== true,
        argumentHint: str(d["argument-hint"]),
        argNames: list(d.arguments),
        allowedTools: list(d["allowed-tools"]),
        unsupported: UNSUPPORTED_FIELDS.filter((f) => d[f] !== undefined),
        warnings,
        bodyBytes: Buffer.byteLength(fm.body),
        estimatedTokens: estimateTokens(fm.body),
      })
    }
  }
  return { skills, collisions, problems }
}

/** La carpeta de skills de Windows si hay exactamente una legible bajo /mnt/c/Users/<usuario>/.claude/skills (solo existencia). */
export function suggestWindowsSkills(base = "/mnt/c/Users"): string | null {
  const found: string[] = []
  try {
    for (const u of readdirSync(base).slice(0, 200)) {
      const p = join(base, u, ".claude", "skills")
      try {
        if (statSync(p).isDirectory()) {
          readdirSync(p)
          found.push(p)
        }
      } catch {
        // no existe o no se puede leer
      }
    }
  } catch {
    return null
  }
  return found.length === 1 ? found[0]! : null
}
