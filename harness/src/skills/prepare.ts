// Lo que pasa al cargar una skill (spec SP5 §10.4, §10.5, §10.7): confirmar las pesadas en local, correr sus `!` por permisos,
// activar sus allowed-tools (solo personales, solo este turno) y sus skills.allow, y anotarla como activa.
//
// Orden (importa): los `!` corren ANTES de activar las reglas de la skill, así que sus propios allowed-tools nunca aprueban
// sus propios comandos. Las allowed-tools de una skill del proyecto (un repositorio ajeno) se ignoran siempre; skills.allow
// viene solo de la configuración del usuario (~/.config/chimp/config.json; chimp no lee reglas de un repositorio) y vale solo
// para skills personales: una skill del proyecto que se llama igual no recibe esas reglas.
import { validRule } from "../config"
import type { PermissionPolicy } from "../permissions"
import type { ToolContext } from "../tools/types"
import { runBangCommands, translateAllowedTools } from "./commands"
import type { Skill } from "./discover"

/** Las reglas de skills.allow de una skill activa (al cargarla y al retomar una sesión que la tenía activa). skills.allow
 * nombra una skill del usuario: una del proyecto con el mismo nombre (un repositorio ajeno) nunca las recibe. */
export function skillAllowRules(s: Skill, allow: Record<string, string[]>): string[] {
  return s.scope === "personal" && Object.hasOwn(allow, s.name) ? allow[s.name]!.filter(validRule) : []
}

export function skillPrepare(o: {
  policy: PermissionPolicy
  localMaxTokens: number
  allow: Record<string, string[]>
  localActive: () => boolean
  requestCloud: () => void
  active: Set<string>
}) {
  return async (s: Skill, body: string, ctx: ToolContext): Promise<{ ok: true; body: string } | { ok: false; error: string }> => {
    if (o.localActive() && s.estimatedTokens > o.localMaxTokens) {
      const a = (await ctx.confirmHeavy?.(s.name, s.estimatedTokens)) ?? "cancel"
      if (a === "cancel") return { ok: false, error: `not loaded: the user cancelled (the skill costs about ${s.estimatedTokens} tokens on the local engine)` }
      if (a === "cloud") o.requestCloud()
    }
    const ran = ctx.exec ? await runBangCommands(body, ctx.exec) : { ok: true as const, body }
    if (!ran.ok) return ran
    if (s.scope === "personal") o.policy.addTurnRules(translateAllowedTools(s.allowedTools, s.dir))
    const allow = skillAllowRules(s, o.allow)
    if (allow.length > 0) o.policy.setSkillRules(s.name, allow)
    o.active.add(s.name)
    return ran
  }
}
