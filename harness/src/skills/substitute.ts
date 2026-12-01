// Sustituciones de skills y comandos (spec SP5 §10.4, compatibles con Claude Code): $ARGUMENTS, $0…$n, $<nombre> (los
// `arguments` del frontmatter), ${CLAUDE_SKILL_DIR}, ${CLAUDE_PROJECT_DIR}, ${CLAUDE_SESSION_ID} y <skill-base-dir>; "\$"
// deja un "$" literal. Una sola pasada: lo que se inserta (los argumentos del modelo, las rutas) no se vuelve a sustituir.

/** Parte un texto en palabras como un shell simple: comillas simples y dobles, y "\" escapa el siguiente carácter. */
export function shellSplit(s: string): string[] {
  const out: string[] = []
  let cur = ""
  let q: '"' | "'" | null = null
  let has = false
  for (let i = 0; i < s.length; i++) {
    const c = s[i]!
    if (q) {
      if (c === q) q = null
      else if (c === "\\" && q === '"' && i + 1 < s.length) cur += s[++i]
      else cur += c
    } else if (c === '"' || c === "'") {
      q = c
      has = true
    } else if (c === "\\" && i + 1 < s.length) {
      cur += s[++i]
      has = true
    } else if (/\s/.test(c)) {
      if (cur || has) out.push(cur)
      cur = ""
      has = false
    } else {
      cur += c
      has = true
    }
  }
  if (cur || has) out.push(cur)
  return out
}

const PATTERN = /\\\$|\$\{CLAUDE_SKILL_DIR\}|\$\{CLAUDE_PROJECT_DIR\}|\$\{CLAUDE_SESSION_ID\}|<skill-base-dir>|\$ARGUMENTS\b|\$(\d+)\b|\$([A-Za-z_][A-Za-z0-9_]*)/g

export function substitute(body: string, o: { args: string; argNames: string[]; skillDir: string; projectDir: string; sessionId: string }): string {
  const parts = shellSplit(o.args)
  const named = new Map(o.argNames.map((n, i) => [n, parts[i] ?? ""]))
  return body.replace(PATTERN, (m: string, num: string | undefined, name: string | undefined) => {
    if (m === "\\$") return "$"
    if (m === "${CLAUDE_SKILL_DIR}" || m === "<skill-base-dir>") return o.skillDir
    if (m === "${CLAUDE_PROJECT_DIR}") return o.projectDir
    if (m === "${CLAUDE_SESSION_ID}") return o.sessionId
    if (m === "$ARGUMENTS") return o.args
    if (num !== undefined) return parts[Number(num)] ?? ""
    if (name !== undefined && named.has(name)) return named.get(name)!
    return m
  })
}
