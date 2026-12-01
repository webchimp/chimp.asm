// El preámbulo local (prompt de sistema + herramientas) en forma llana, para medirlo con el tokenizador real
// (llama-tokenize -m $GGUF, solo el vocabulario). Uso: bun scripts/prompt-budget.ts [SALIDA] (por omisión /tmp).
// Escribe cinco: local-preamble.txt (el de siempre), local-preamble-web.txt (con web_fetch y web_search, el de
// web.inLocal: true), local-preamble-skills.txt (con la herramienta skill y la lista de 10 skills sintéticas, Task 36),
// local-preamble-browser.txt (con screenshot, Task 49) y local-preamble-all.txt (screenshot y las 10 skills; con
// web.inLocal, screenshot no cabe y el controlador la deja solo para la nube).
import { mkdirSync, writeFileSync } from "node:fs"
import { LOCAL_PREAMBLE_MAX_CHARS, localPreambleFits, systemPrompt } from "../src/agent/prompt"
import { renderSystem } from "../src/agent/template"
import type { Skill } from "../src/skills/discover"
import { fitLocalSkills } from "../src/skills/listing"
import { ALL_TOOLS, ToolRegistry } from "../src/tools/registry"
import { makeScreenshotTool } from "../src/tools/screenshot"
import { makeSkillTool } from "../src/tools/skill"
import { makeWebFetchTool } from "../src/tools/web-fetch"
import { makeWebSearchTool, SEARCH_DEFAULTS } from "../src/tools/web-search"

/** Skills sintéticas con nombres y descripciones del largo de las reales (100–250 caracteres). Nunca se leen de disco. */
export function syntheticSkills(n = 10): Skill[] {
  const base: [string, string][] = [
    ["brainstorming", "Explore the user's intent, requirements and design before implementing a feature or changing behavior. Use before any creative work."],
    ["code-review", "Review the current diff for correctness bugs and risky changes, with findings ordered by severity and file references."],
    ["dataviz", "Design charts and dashboards that read as one system: form, color, marks and interaction rules. Use before writing any chart code."],
    ["diagnose", "Disciplined loop for hard bugs and performance regressions: reproduce, minimise, hypothesise, instrument, fix and add a regression test."],
    ["frontend-design", "Design and polish websites, landing pages and app UI with a strong visual direction, real content and responsive layouts."],
    ["grill-me", "Interview the user about a plan or design until every branch of the decision tree is resolved."],
    ["handoff", "Compact the current conversation into a handoff document that another agent can pick up without the transcript."],
    ["prototype", "Build a throwaway prototype (a terminal app or several UI variations) to answer a design question before committing to it."],
    ["tdd", "Test-driven development with a red-green-refactor loop. Use when building features or fixing bugs test-first."],
    ["write-a-skill", "Create a new agent skill with a SKILL.md, progressive disclosure and bundled reference files."],
  ]
  return Array.from({ length: n }, (_, i) => {
    const [name0, description] = base[i % base.length]!
    const name = i < base.length ? name0 : `${name0}-${i}`
    return {
      name,
      dir: `/nonexistent/skills/${name}`,
      file: `/nonexistent/skills/${name}/SKILL.md`,
      scope: "personal",
      source: "~/.claude/skills",
      description,
      userInvocable: true,
      modelInvocable: true,
      argNames: [],
      allowedTools: [],
      unsupported: [],
      warnings: [],
      bodyBytes: 4000,
      estimatedTokens: 1000,
    }
  })
}

/**
 * El preámbulo local como lo arma el controlador. `web`: con web_fetch y web_search en el motor local (web.inLocal; la
 * salida a la red nunca se usa aquí). `skills`: con la herramienta skill y la lista que cabe (fitLocalSkills); si no cabe
 * ni un nombre, la herramienta queda solo para la nube y el preámbulo no cambia.
 */
export function localPreamble(o: { web?: boolean; skills?: Skill[]; localMaxTokens?: number; browser?: boolean } = {}): string {
  const egress = () => Promise.reject(new Error("no network in the prompt budget"))
  const web = o.web ? [makeWebFetchTool({ egress }), makeWebSearchTool({ egress, braveKey: () => undefined, settings: () => SEARCH_DEFAULTS })] : []
  // screenshot (Task 49): el local la recibe si hay navegador (spec §15.1) y cabe, como en el controlador (con web.inLocal no
  // cabe y queda solo para la nube); nunca se lanza un navegador aquí
  const tool = makeScreenshotTool({ browser: async () => null, level: () => "local", imagesDir: "/nonexistent" })
  const shot = o.browser && localPreambleFits(new ToolRegistry([...ALL_TOOLS, ...web, tool], { variant: "short" }).specs()) ? [tool] : []
  const skills = o.skills ?? []
  const skill = makeSkillTool({ skills: () => skills, projectDir: "/", sessionId: () => "", loaded: new Set() })
  const render = (listing: string, withTool: boolean) => {
    const reg = new ToolRegistry([...ALL_TOOLS, ...web, ...shot, ...(withTool ? [skill] : [])], { variant: "short" })
    return renderSystem(systemPrompt({ kind: "local", tools: reg.specs().map((t) => t.name) }, listing), reg.specs())
  }
  if (skills.length === 0) return render("", false)
  const fit = fitLocalSkills(skills, { localMaxTokens: o.localMaxTokens ?? 1500, maxChars: LOCAL_PREAMBLE_MAX_CHARS, preamble: render })
  return render(fit.listing.text, fit.withTool)
}

if (import.meta.main) {
  const out = process.argv[2] ?? "/tmp"
  mkdirSync(out, { recursive: true })
  const text = localPreamble()
  writeFileSync(`${out}/local-preamble.txt`, text)
  const web = localPreamble({ web: true })
  writeFileSync(`${out}/local-preamble-web.txt`, web)
  const withSkills = localPreamble({ skills: syntheticSkills(10) })
  writeFileSync(`${out}/local-preamble-skills.txt`, withSkills)
  // con navegador (Task 49): screenshot sola y con las 10 skills (con web.inLocal, screenshot no entra al local)
  const browser = localPreamble({ browser: true })
  writeFileSync(`${out}/local-preamble-browser.txt`, browser)
  const all = localPreamble({ browser: true, skills: syntheticSkills(10) })
  writeFileSync(`${out}/local-preamble-all.txt`, all)
  console.log(`chars=${text.length} web=${web.length} skills=${withSkills.length} browser=${browser.length} all=${all.length}`)
}
