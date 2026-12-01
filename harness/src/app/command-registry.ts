// Comandos "/" de chimp, skills y comandos propios (spec SP5 §10.4, §14.4).
//
// Precedencia: los de chimp > las skills > los comandos propios. Una skill del proyecto que se llama como un comando de
// chimp nunca lo tapa (un repositorio ajeno no puede cambiar lo que hace /help); `/skill:<nombre>` siempre llega a la skill
// y `/cmd:<nombre>` al comando propio que perdió contra una skill o un comando de chimp.
//
// `/nombre args` NO salta nada: el controlador lee la skill con las mismas guardas que la herramienta skill
// (readSkillFile), hace las sustituciones y pasa el cuerpo por el mismo `prepare` (los `!` por el flujo de permisos de bash,
// allowed-tools como reglas del turno, la confirmación de las pesadas en local) DENTRO del turno; skillInvocation() es
// solo la forma del mensaje.
import type { CustomCommand } from "../commands/custom"
import type { Msg } from "../core/conversation"
import { estimateTokens } from "../memory"
import { readSkillFile, UNSUPPORTED_FIELDS, type Skill } from "../skills/discover"
import { parseFrontmatter } from "../skills/frontmatter"
import { substitute } from "../skills/substitute"
import type { CommandDef } from "./commands"

/** Tokens máximos de cada skill que se vuelve a adjuntar tras una compactación en la nube, y del total (spec §10.6). */
export const REATTACH_EACH = 5000
export const REATTACH_TOTAL = 15000
/** Con menos lugar que esto ya no se adjunta otra skill (quedaría casi vacía): se nombra al final. */
const REATTACH_MIN = 200

export type Resolved = { kind: "builtin"; def: CommandDef } | { kind: "skill"; skill: Skill } | { kind: "custom"; cmd: CustomCommand }
export interface PaletteItem {
  name: string
  args?: string
  help: string
  tag?: string
}

/** Comparación por unidades de código (no localeCompare: el orden no depende del idioma del sistema). */
const byName = <T extends { name: string }>(a: T, b: T) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)
/** Una línea de ayuda: sin saltos ni espacios repetidos. */
const oneLine = (s: string) => s.replace(/\s+/g, " ").trim()

export class CommandRegistry {
  constructor(private o: { builtin: CommandDef[]; skills: () => Skill[]; custom: () => CustomCommand[] }) {}

  /** Las skills que el usuario puede invocar con "/" (user-invocable no es false). */
  private userSkills(): Skill[] {
    return this.o.skills().filter((s) => s.userInvocable)
  }
  private isBuiltin(name: string): boolean {
    return this.o.builtin.some((b) => b.name === name)
  }

  resolve(name: string): Resolved | null {
    if (name.startsWith("skill:")) {
      const s = this.userSkills().find((x) => x.name === name.slice(6))
      return s ? { kind: "skill", skill: s } : null
    }
    if (name.startsWith("cmd:")) {
      const c = this.o.custom().find((x) => x.name === name.slice(4))
      return c ? { kind: "custom", cmd: c } : null
    }
    const b = this.o.builtin.find((c) => c.name === name)
    if (b) return { kind: "builtin", def: b }
    const s = this.userSkills().find((x) => x.name === name)
    if (s) return { kind: "skill", skill: s }
    const c = this.o.custom().find((x) => x.name === name)
    return c ? { kind: "custom", cmd: c } : null
  }

  /**
   * La paleta para lo escrito tras la "/": los de chimp (en su orden), luego las skills por nombre (las que se llaman como
   * un comando de chimp, como `skill:<nombre>`) y los comandos propios (los tapados, como `cmd:<nombre>`). Con el prefijo
   * "skill:" o "cmd:" solo esos.
   */
  palette(prefix: string): PaletteItem[] {
    const p = prefix.toLowerCase()
    const out: PaletteItem[] = []
    const skills = this.userSkills().slice().sort(byName)
    const skillItem = (s: Skill, name: string): PaletteItem => ({ name, ...(s.argumentHint ? { args: s.argumentHint } : {}), help: oneLine(s.description), tag: "skill" })
    const cmdItem = (c: CustomCommand, name: string): PaletteItem => ({
      name,
      ...(c.argumentHint ? { args: c.argumentHint } : {}),
      help: oneLine(c.description ?? c.file),
      tag: c.scope === "project" ? "command (project)" : "command",
    })
    if (p.startsWith("skill:")) {
      for (const s of skills) if (`skill:${s.name}`.startsWith(p)) out.push(skillItem(s, `skill:${s.name}`))
      return out
    }
    if (p.startsWith("cmd:")) {
      for (const c of this.o.custom().slice().sort(byName)) if (`cmd:${c.name}`.startsWith(p)) out.push(cmdItem(c, `cmd:${c.name}`))
      return out
    }
    for (const b of this.o.builtin) if (b.name.startsWith(p)) out.push({ name: b.name, ...(b.args ? { args: b.args } : {}), help: b.help })
    for (const s of skills) if (s.name.startsWith(p)) out.push(skillItem(s, this.isBuiltin(s.name) ? `skill:${s.name}` : s.name))
    for (const c of this.o.custom()) {
      if (!c.name.startsWith(p)) continue
      const shadowed = this.isBuiltin(c.name) || skills.some((s) => s.name === c.name)
      out.push(cmdItem(c, shadowed ? `cmd:${c.name}` : c.name))
    }
    return out
  }

  /** Los choques de nombres entre los tres espacios (para /skills y el aviso del arranque). */
  collisions(): string[] {
    const out: string[] = []
    for (const s of this.userSkills().slice().sort(byName))
      if (this.isBuiltin(s.name)) out.push(`${s.name}: /${s.name} is chimp's command; /skill:${s.name} runs the skill (${s.source})`)
    for (const c of this.o.custom()) {
      if (this.isBuiltin(c.name)) out.push(`${c.name}: /${c.name} is chimp's command; /cmd:${c.name} runs the command (${c.file})`)
      else if (this.userSkills().some((s) => s.name === c.name)) out.push(`${c.name}: /${c.name} runs the skill; /cmd:${c.name} runs the command (${c.file})`)
    }
    return out
  }
}

/**
 * El cuerpo de SKILL.md sin frontmatter y con las sustituciones (como la herramienta skill): se vuelve a leer con las guardas
 * del descubrimiento (archivo regular, tope de tamaño, sin bloquear, un enlace no sale de la carpeta). Lanza si ya no se puede.
 */
export function skillBody(s: Skill, args: string, o: { projectDir: string; sessionId: string }): string {
  const read = readSkillFile(s.dir, s.file)
  if (read === null) throw new Error(`the skill ${s.name} is no longer available (its SKILL.md is gone)`)
  if ("problem" in read) throw new Error(`the skill ${s.name} cannot be loaded: ${read.problem}`)
  return substitute(parseFrontmatter(read.text).body, { args, argNames: s.argNames, skillDir: s.dir, projectDir: o.projectDir, sessionId: o.sessionId })
}

/** El mensaje que manda `/nombre args` con un cuerpo ya preparado (los `!` ya corrieron). */
export function invocationMessage(s: Skill, body: string, args: string): string {
  return `Use the skill ${s.name}.\nBase directory for this skill: ${s.dir}\n\n${body}${args && !body.includes(args) ? `\n\nArguments: ${args}` : ""}`
}

/** La forma del mensaje de `/nombre args` (sin correr los `!`: el controlador pasa el cuerpo por `prepare` en el turno). */
export function skillInvocation(s: Skill, args: string, o: { projectDir: string; sessionId: string }): string {
  return invocationMessage(s, skillBody(s, args, o), args)
}

/** `text` recortado para medir a lo más `cap` tokens, con la marca al final; null si ni la marca cabe. */
function fitTokens(text: string, cap: number, mark: string, measure: (s: string) => number): string | null {
  if (measure(text) <= cap) return text
  let lo = 0
  let hi = text.length
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2)
    if (measure(text.slice(0, mid) + mark) <= cap) lo = mid
    else hi = mid - 1
  }
  if (lo === 0) return null
  // sin partir un par sustituto; mejor en un fin de línea si hay uno cerca
  if (lo < text.length) {
    const c = text.charCodeAt(lo - 1)
    if (c >= 0xd800 && c <= 0xdbff) lo--
    const nl = text.lastIndexOf("\n", lo)
    if (nl > lo * 0.8) lo = nl
  }
  return text.slice(0, lo) + mark
}

/** El cuerpo de una skill tal como está en disco (sin frontmatter), o null si ya no se puede leer. */
function diskBody(s: Skill): string | null {
  const read = readSkillFile(s.dir, s.file)
  return read && "text" in read ? parseFrontmatter(read.text).body : null
}

/**
 * Tras compactar (spec §10.6): en la nube, un mensaje con las skills activas (≤ REATTACH_EACH tokens cada una y
 * REATTACH_TOTAL en total, o `total` si es menor: la sesión de la nube lo baja con una ventana chica); en local, solo los
 * nombres (la nota que la sesión local pone al final del resumen: sus 32k no alcanzan para los cuerpos). Determinista:
 * las skills van en el orden dado y la misma entrada da el mismo texto. `measure`: tokens de un texto (en la nube, el
 * Estimator del modelo activo; por omisión estimateTokens). `body`: el cuerpo que se entregó en la conversación (con sus
 * sustituciones); por omisión el del disco.
 */
export function reattachSkills(
  active: Skill[],
  local: boolean,
  o: { measure?: (s: string) => number; total?: number; body?: (s: Skill) => string | null } = {},
): { msgs: Msg[]; note: string } {
  if (active.length === 0) return { msgs: [], note: "" }
  const names = active.map((s) => s.name).join(", ")
  if (local) return { msgs: [], note: `Active skills: ${names}. Load one again with the skill tool if you need it.` }
  const measure = o.measure ?? estimateTokens
  const total = Math.min(REATTACH_TOTAL, o.total ?? REATTACH_TOTAL)
  let used = 0
  const parts: string[] = []
  const left: string[] = []
  for (const s of active) {
    const cap = Math.min(REATTACH_EACH, total - used)
    const body = cap >= REATTACH_MIN ? (o.body?.(s) ?? diskBody(s)) : null
    const fitted = body === null ? null : fitTokens(`## ${s.name}\nBase directory for this skill: ${s.dir}\n\n${body}`, cap, `\n[skill ${s.name}: cut to fit]`, measure)
    if (fitted === null) {
      left.push(s.name)
      continue
    }
    used += measure(fitted)
    parts.push(fitted)
  }
  if (parts.length === 0) return { msgs: [], note: "" }
  const tail = left.length ? `\n\nAlso active, not re-attached (load them again with the skill tool if you need them): ${left.join(", ")}.` : ""
  return { msgs: [{ role: "user", content: `Skills that were active before the compaction (their instructions still apply):\n\n${parts.join("\n\n")}${tail}` }], note: "" }
}

/** Qué hace chimp con cada campo de Claude Code que no soporta (spec §10.1). */
const UNSUPPORTED_EFFECT: Record<string, string> = {
  context: "runs inline",
  agent: "runs in the current conversation",
  hooks: "ignored",
  model: "the routing chooses the model",
  effort: "ignored",
  paths: "offered for every task",
  shell: "commands run with bash",
}

// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u{2028}\u{2029}]+/gu

/** Los campos no soportados de una skill con su valor (si es corto y simple): "context: fork not supported: runs inline". */
export function unsupportedNotes(s: Skill): string[] {
  if (s.unsupported.length === 0) return []
  const read = readSkillFile(s.dir, s.file)
  const data = read && "text" in read ? parseFrontmatter(read.text).data : {}
  return s.unsupported
    .filter((f) => UNSUPPORTED_FIELDS.includes(f))
    .map((f) => {
      const v = data[f]
      const shown = typeof v === "string" || typeof v === "number" || typeof v === "boolean" ? String(v).replace(CONTROL, " ").trim().slice(0, 40) : ""
      return `${f}${shown ? `: ${shown}` : ""} not supported: ${UNSUPPORTED_EFFECT[f] ?? "ignored"}`
    })
}

/** /skills: cada skill con su alcance, origen, licencia, versión, tamaño y avisos; luego los choques y los problemas. */
export function skillsReport(o: { skills: Skill[]; collisions: { name: string; kept: string; ignored: string }[]; commandCollisions: string[]; problems: string[] }): string {
  const skills = o.skills.slice().sort(byName)
  if (skills.length === 0 && o.collisions.length === 0 && o.problems.length === 0)
    return "No skills. Put one per folder (with a SKILL.md) in ~/.config/chimp/skills, ~/.claude/skills, skills.extraDirs or the project's .claude/skills; /skills reload looks again."
  const lines = [`Skills (${skills.length}) · /<name> [args] runs one · /skill:<name> always reaches the skill · /skills reload looks for new ones`]
  const w = Math.min(28, Math.max(0, ...skills.map((s) => s.name.length)))
  const pad = " ".repeat(w + 4)
  for (const s of skills) {
    const facts = [
      s.scope,
      s.source,
      s.license ?? "no license",
      ...(s.version ? [/^v/i.test(s.version) ? s.version : `v${s.version}`] : []),
      `~${s.estimatedTokens.toLocaleString("en-US")} tokens`,
      ...(!s.userInvocable ? ["model only"] : []),
      ...(!s.modelInvocable ? ["only with /" + s.name] : []),
    ]
    lines.push(`  ${s.name.padEnd(w)}  ${facts.join(" · ")}`)
    if (s.argumentHint && s.userInvocable) lines.push(`${pad}/${s.name} ${s.argumentHint}`)
    for (const n of [...s.warnings, ...unsupportedNotes(s)]) lines.push(`${pad}! ${n}`)
  }
  const coll = [...o.commandCollisions, ...o.collisions.map((c) => `${c.name}: the one from ${c.ignored} is ignored; the one from ${c.kept} is used`)]
  if (coll.length) lines.push("Collisions", ...coll.map((c) => `  ${c}`))
  if (o.problems.length) lines.push("Not loaded", ...o.problems.map((p) => `  ${p}`))
  return lines.join("\n")
}
