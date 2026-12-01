// Skills sintéticas para las pruebas (chimp no copia ni distribuye skills reales).
import { chmodSync, mkdirSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"

export function makeSkill(root: string, folder: string, o: { frontmatter?: string; body?: string; files?: Record<string, string>; exec?: string[] } = {}): string {
  const dir = join(root, folder)
  mkdirSync(dir, { recursive: true })
  const fm = o.frontmatter ?? `name: ${folder}\ndescription: Test skill ${folder}.`
  writeFileSync(join(dir, "SKILL.md"), `---\n${fm}\n---\n${o.body ?? `# ${folder}\nDo the ${folder} thing.\n`}`)
  for (const [rel, text] of Object.entries(o.files ?? {})) {
    mkdirSync(dirname(join(dir, rel)), { recursive: true })
    writeFileSync(join(dir, rel), text)
  }
  for (const rel of o.exec ?? []) chmodSync(join(dir, rel), 0o755)
  return dir
}

/** La forma de impeccable: frontmatter con argument-hint y allowed-tools, reference/, scripts/ con un lanzador falso. */
export function makeImpeccableLike(root: string): string {
  return makeSkill(root, "impeccable", {
    frontmatter: [
      "name: impeccable",
      "description: Design and polish frontends with a strong visual direction. Use for any website, landing page or UI work.",
      "license: Apache-2.0",
      "version: 4.12.0",
      'argument-hint: "[what to build]"',
      "allowed-tools: Bash(scripts/impeccable:*), Read",
    ].join("\n"),
    body: "# Impeccable\nBase dir: <skill-base-dir>\nRead reference/craft-floor.md first.\nRun `sh <skill-base-dir>/scripts/impeccable context`.\nTask: $ARGUMENTS\n",
    files: {
      "reference/craft-floor.md": "# Craft floor\nNo generic templates.\n",
      "scripts/impeccable": '#!/bin/sh\nif [ "$IMPECCABLE_LAUNCHER_PROBE" = 1 ] && [ "$1" = engine-probe ]; then echo ok; exit 0; fi\necho "impeccable $*"\n',
    },
    exec: ["scripts/impeccable"],
  })
}
