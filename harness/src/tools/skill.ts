// La herramienta skill (spec SP5 §10.4): devuelve el cuerpo de SKILL.md sin frontmatter, precedido por la carpeta base (como
// Claude Code; impeccable pide resolver <skill-base-dir> así), con las sustituciones. Es de lectura: no pregunta. El archivo
// se vuelve a leer con las mismas guardas del descubrimiento (archivo regular, tope de tamaño, sin bloquear, un enlace no
// sale de la carpeta): entre el arranque y la llamada pudo cambiar por un FIFO o un archivo enorme.
import { createHash } from "node:crypto"
import type { Skill } from "../skills/discover"
import { readSkillFile } from "../skills/discover"
import { parseFrontmatter } from "../skills/frontmatter"
import { substitute } from "../skills/substitute"
import { ToolError, type Tool, type ToolContext } from "./types"
import { str } from "./util"

export function makeSkillTool(o: {
  /** Las skills que esta herramienta puede cargar ahora (el controlador quita las pesadas con el motor local). */
  skills: () => Skill[]
  projectDir: string
  sessionId: () => string
  /** Huellas de los cuerpos ya entregados en esta conversación (se vacía con /clear, /resume y al compactar). */
  loaded: Set<string>
  /** `!` y permisos (Task 37). */
  prepare?: (s: Skill, body: string, ctx: ToolContext) => Promise<{ ok: true; body: string } | { ok: false; error: string }>
}): Tool {
  return {
    spec: {
      name: "skill",
      description: "Load a skill (instructions for a kind of task) by name. Follow what it says; read the files it references with read_file.",
      parameters: {
        type: "object",
        properties: { name: { type: "string", description: "Skill name from the Skills list." }, args: { type: "string", description: "Optional arguments for the skill." } },
        required: ["name"],
      },
    },
    short: { description: "Load a skill by name and follow it.", params: { name: "Skill name.", args: "Optional arguments." } },
    kind: "read",
    icon: "✦",
    summary: (a) => str(a, "name"),
    paths: () => [],
    async run(a, ctx) {
      const name = str(a, "name")
      const usable = o.skills().filter((x) => x.modelInvocable)
      const s = usable.find((x) => x.name === name)
      // un nombre desconocido es un error para el modelo (con la lista), no una excepción
      if (!s) return { ok: false, output: `Error: unknown skill "${name}". Available: ${usable.map((x) => x.name).join(", ") || "none"}` }
      const read = readSkillFile(s.dir, s.file)
      if (read === null) throw new ToolError(`the skill ${s.name} is no longer available (its SKILL.md is gone)`)
      if ("problem" in read) throw new ToolError(`the skill ${s.name} cannot be loaded: ${read.problem}`)
      const body = substitute(parseFrontmatter(read.text).body, { args: str(a, "args"), argNames: s.argNames, skillDir: s.dir, projectDir: o.projectDir, sessionId: o.sessionId() })
      const prepared = o.prepare ? await o.prepare(s, body, ctx) : { ok: true as const, body }
      if (!prepared.ok) throw new ToolError(prepared.error)
      const text = `Base directory for this skill: ${s.dir}\n\n${prepared.body}`
      const h = createHash("sha256").update(text).digest("hex")
      if (o.loaded.has(h)) return { ok: true, output: `The skill ${s.name} is already loaded above in this conversation; follow it.` }
      o.loaded.add(h)
      return { ok: true, output: text }
    },
  }
}
