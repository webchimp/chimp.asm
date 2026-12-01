// La lista de skills al final del prompt de sistema (spec SP5 §10.3): "- nombre: descripción" ordenada por nombre (estable:
// en local forma parte del prefijo que guarda SP3, así que el mismo conjunto de skills da los mismos bytes en cada arranque).
// Presupuesto: 1,500 tokens en la nube, 400 en local; lo que no cabe va solo con su nombre. En local no se listan las
// skills pesadas (§10.7) y, además, la lista entera debe caber en lo que deja el preámbulo local (sistema + herramientas
// ≤ 1,500 tokens, Task 13): `maxChars` es ese tope duro en caracteres; los nombres que ya no caben se omiten.
import { estimateTokens } from "../memory"
import type { Skill } from "./discover"

export const SKILL_RULE = "When a task matches a skill, call the skill tool with its name before doing the work; follow its instructions; read the files it references with read_file."

/** Presupuestos de la lista (tokens estimados): la nube y el motor local. */
export const CLOUD_LISTING_TOKENS = 1500
export const LOCAL_LISTING_TOKENS = 400

export interface SkillsListing {
  text: string
  /** Con nombre y descripción. */
  listed: string[]
  /** Solo con su nombre (no cupo la descripción). */
  nameOnly: string[]
  /** Local: cuerpo mayor que `localMaxTokens` (no se listan ni se cargan con el motor local). */
  heavy: string[]
  /** Local: ni el nombre cupo en el tope duro (`maxChars`). */
  omitted: string[]
}

/** Comparación por unidades de código (no localeCompare: el orden no depende del idioma del sistema). */
const byName = (a: Skill, b: Skill) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)

/** Descripción y `when_to_use` en una línea, recortada a 250 caracteres. */
function describe(s: Skill): string {
  let d = `${s.description}${s.whenToUse ? ` ${s.whenToUse}` : ""}`.replace(/\s+/g, " ").trim()
  if (d.length > 250) d = d.slice(0, 249) + "…"
  return d
}

export function skillsListing(skills: Skill[], o: { budgetTokens: number; local: boolean; localMaxTokens: number; maxChars?: number }): SkillsListing {
  const usable = skills.filter((s) => s.modelInvocable).sort(byName)
  const heavy = o.local ? usable.filter((s) => s.estimatedTokens > o.localMaxTokens).map((s) => s.name) : []
  const shown = usable.filter((s) => !heavy.includes(s.name))
  const empty = (omitted: string[]): SkillsListing => ({ text: "", listed: [], nameOnly: [], heavy, omitted })
  if (shown.length === 0) return empty([])
  const head = `# Skills\n${SKILL_RULE}`
  const maxChars = o.maxChars ?? Infinity
  // 1) los nombres primero: todos los que quepan en el tope duro (en orden); el resto se omite
  let chars = head.length
  let tokens = estimateTokens(head)
  const names = shown.map((s) => `- ${s.name}`)
  let kept = 0
  while (kept < shown.length && chars + 1 + names[kept]!.length <= maxChars) {
    chars += 1 + names[kept]!.length
    tokens += estimateTokens(names[kept]! + "\n")
    kept++
  }
  if (kept === 0) return empty(shown.map((s) => s.name))
  // 2) las descripciones en orden mientras quepan en el presupuesto de tokens y en el tope duro; tras la primera que no
  // cabe, las demás quedan solo con su nombre (el prefijo de la lista no depende de las que siguen)
  const lines = names.slice(0, kept)
  const listed: string[] = []
  for (let i = 0; i < kept; i++) {
    const full = `- ${shown[i]!.name}: ${describe(shown[i]!)}`
    const dChars = full.length - lines[i]!.length
    const dTokens = estimateTokens(full + "\n") - estimateTokens(lines[i]! + "\n")
    if (tokens + dTokens > o.budgetTokens || chars + dChars > maxChars) break
    lines[i] = full
    listed.push(shown[i]!.name)
    chars += dChars
    tokens += dTokens
  }
  return {
    text: [head, ...lines].join("\n"),
    listed,
    nameOnly: shown.slice(listed.length, kept).map((s) => s.name),
    heavy,
    omitted: shown.slice(kept).map((s) => s.name),
  }
}

/**
 * El preámbulo local con skills: la lista que cabe en el tope duro del preámbulo (`maxChars`, la cota calibrada de
 * prompt.ts) y si la herramienta skill va en él. `preamble(lista, conHerramienta)` arma el preámbulo completo (prompt de
 * sistema + herramientas). Si con la herramienta no queda lugar ni para un nombre, la herramienta queda solo para la nube
 * y el preámbulo local no cambia.
 */
export function fitLocalSkills(
  skills: Skill[],
  o: { localMaxTokens: number; budgetTokens?: number; maxChars: number; preamble: (listing: string, withTool: boolean) => string },
): { listing: SkillsListing; withTool: boolean } {
  // "\n\n" separa la lista del resto del prompt de sistema (systemPrompt)
  const room = o.maxChars - o.preamble("", true).length - 2
  const listing = skillsListing(skills, { budgetTokens: o.budgetTokens ?? LOCAL_LISTING_TOKENS, local: true, localMaxTokens: o.localMaxTokens, maxChars: Math.max(0, room) })
  return { listing, withTool: listing.text !== "" }
}
