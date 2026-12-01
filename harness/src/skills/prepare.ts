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
    // skills.allow nombra una skill del usuario: una del proyecto con el mismo nombre (un repositorio ajeno) nunca las recibe
    const allow = s.scope === "personal" && Object.hasOwn(o.allow, s.name) ? o.allow[s.name]!.filter(validRule) : []
    if (allow.length > 0) o.policy.setSkillRules(s.name, allow)
    o.active.add(s.name)
    return ran
  }
}
