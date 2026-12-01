// Frontmatter de SKILL.md y de los comandos en Markdown (spec SP5 §10.1): YAML entre dos líneas "---" al principio.
// El texto es entrada no confiable (las skills del proyecto vienen de repos): tope de tamaño, tope de profundidad,
// sin alias/anclas de YAML y el resultado se copia a objetos sin prototipo sin las claves peligrosas.
export const FRONTMATTER_MAX_BYTES = 16 * 1024
export const SKILL_MAX_BYTES = 256 * 1024
const MAX_DEPTH = 16
const MAX_KEYS = 256
const BAD_KEYS = new Set(["__proto__", "constructor", "prototype"])

export function splitFrontmatter(text: string): { yaml: string | null; body: string } {
  const t = text.replace(/^\u{FEFF}/u, "").replace(/\r\n/g, "\n")
  if (!t.startsWith("---\n")) return { yaml: null, body: t }
  const end = t.indexOf("\n---", 4)
  if (end < 0) return { yaml: null, body: t }
  const after = t.indexOf("\n", end + 4)
  return { yaml: t.slice(4, end), body: after < 0 ? "" : t.slice(after + 1) }
}

/** Profundidad aproximada del YAML (sangría y corchetes) y alias: se rechaza antes de llamar al analizador. */
function yamlGuard(yaml: string): string | null {
  let flow = 0
  let maxFlow = 0
  for (const ch of yaml) {
    if (ch === "[" || ch === "{") maxFlow = Math.max(maxFlow, ++flow)
    else if ((ch === "]" || ch === "}") && flow > 0) flow--
  }
  if (maxFlow > MAX_DEPTH) return "the frontmatter is nested too deeply"
  for (const line of yaml.split("\n")) {
    const indent = line.length - line.trimStart().length
    if (indent > MAX_DEPTH * 8) return "the frontmatter is nested too deeply"
  }
  if (/(^|[\s[{,:-])[&*][A-Za-z0-9_-]/m.test(yaml)) return "YAML anchors and aliases are not supported"
  return null
}

/** Copia a objetos sin prototipo, sin claves peligrosas, con tope de profundidad y de claves. */
function clean(v: unknown, depth: number): unknown {
  if (v === null || typeof v !== "object") return typeof v === "function" || typeof v === "symbol" ? undefined : v
  if (depth > MAX_DEPTH) return undefined
  if (Array.isArray(v)) return v.slice(0, MAX_KEYS).map((x) => clean(x, depth + 1))
  if (v instanceof Date) return v.toISOString()
  const out: Record<string, unknown> = Object.create(null)
  let n = 0
  for (const k of Object.keys(v)) {
    if (BAD_KEYS.has(k)) continue
    if (++n > MAX_KEYS) break
    out[k] = clean((v as Record<string, unknown>)[k], depth + 1)
  }
  return out
}

export function parseFrontmatter(text: string): { data: Record<string, unknown>; body: string; problem?: string } {
  const { yaml, body } = splitFrontmatter(text)
  const empty = (): Record<string, unknown> => Object.create(null)
  if (yaml === null) return { data: empty(), body }
  if (Buffer.byteLength(yaml) > FRONTMATTER_MAX_BYTES) return { data: empty(), body, problem: "the frontmatter is larger than 16 KiB" }
  const guard = yamlGuard(yaml)
  if (guard) return { data: empty(), body, problem: guard }
  try {
    const v = Bun.YAML.parse(yaml)
    if (v === null || v === undefined) return { data: empty(), body }
    if (typeof v !== "object" || Array.isArray(v)) return { data: empty(), body, problem: "the frontmatter is not a mapping" }
    return { data: clean(v, 0) as Record<string, unknown>, body }
  } catch (e) {
    return { data: empty(), body, problem: `invalid frontmatter (${String((e as Error).message ?? e).split("\n")[0]})` }
  }
}
