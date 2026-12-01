import { describe, expect, test } from "bun:test"
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { discoverSkills, skillRoots, suggestWindowsSkills } from "../src/skills/discover"
import { parseFrontmatter, splitFrontmatter } from "../src/skills/frontmatter"
import { makeImpeccableLike, makeSkill } from "./skill-helpers"
import { tempDir } from "./helpers"

describe("skills discovery", () => {
  test("order and collisions: chimp > ~/.claude > extraDirs > project; the first wins", () => {
    const home = tempDir()
    const project = tempDir()
    const win = tempDir()
    makeSkill(join(home, ".config", "chimp", "skills"), "dup", { frontmatter: "name: dup\ndescription: from chimp" })
    makeSkill(join(home, ".claude", "skills"), "dup", { frontmatter: "name: dup\ndescription: from claude" })
    makeImpeccableLike(win)
    makeSkill(join(project, ".claude", "skills"), "proj", {})
    const roots = skillRoots({ home, configDir: join(home, ".config", "chimp"), extraDirs: [win], project })
    expect(roots.map((r) => [r.scope, r.source])).toEqual([
      ["personal", "~/.config/chimp/skills"],
      ["personal", "~/.claude/skills"],
      ["personal", win],
      ["project", "<project>/.claude/skills"],
      ["project", "<project>/.chimp/skills"],
    ])
    const d = discoverSkills(roots, { disabled: [] })
    expect(d.skills.map((s) => s.name).sort()).toEqual(["dup", "impeccable", "proj"])
    expect(d.skills.find((s) => s.name === "dup")!.description).toBe("from chimp")
    expect(d.collisions).toEqual([{ name: "dup", kept: "~/.config/chimp/skills", ignored: "~/.claude/skills" }])
    const imp = d.skills.find((s) => s.name === "impeccable")!
    expect(imp).toMatchObject({ scope: "personal", license: "Apache-2.0", version: "4.12.0", argumentHint: "[what to build]", allowedTools: ["Bash(scripts/impeccable:*)", "Read"], userInvocable: true, modelInvocable: true })
    expect(d.skills.find((s) => s.name === "proj")!.scope).toBe("project")
  })

  test("symlinked skills are followed; cycles and duplicates through links are ignored; disabled skills are skipped", () => {
    const root = tempDir()
    const real = makeSkill(tempDir(), "linked", {})
    symlinkSync(real, join(root, "linked"))
    symlinkSync(root, join(root, "loop"))
    symlinkSync(real, join(root, "again"))
    makeSkill(root, "off", {})
    const d = discoverSkills([{ dir: root, scope: "personal", source: "r" }], { disabled: ["off"] })
    expect(d.skills.map((s) => s.name)).toEqual(["linked"])
  })

  test("invalid frontmatter, no description, a name different from the folder, oversized files, unsupported fields", () => {
    const root = tempDir()
    makeSkill(root, "bad-yaml", { frontmatter: "name: [unclosed" })
    makeSkill(root, "no-desc", { frontmatter: "name: no-desc" })
    makeSkill(root, "folder-name", { frontmatter: "name: real-name\ndescription: d" })
    makeSkill(root, "noname", { frontmatter: "description: d" })
    makeSkill(root, "big", { body: "x".repeat(262145) })
    makeSkill(root, "forky", { frontmatter: "name: forky\ndescription: d\ncontext: fork\nmodel: opus\ndisable-model-invocation: true\nuser-invocable: false" })
    const d = discoverSkills([{ dir: root, scope: "personal", source: "r" }], { disabled: [] })
    expect(d.skills.map((s) => s.name).sort()).toEqual(["forky", "noname", "real-name"])
    expect(d.problems.join("\n")).toContain("bad-yaml")
    expect(d.problems.join("\n")).toContain("no-desc: no description")
    expect(d.problems.join("\n")).toContain("big: SKILL.md is larger than 256 KiB")
    expect(d.skills.find((s) => s.name === "real-name")!.warnings).toEqual(['the name "real-name" differs from the folder "folder-name"; the name wins'])
    expect(d.skills.find((s) => s.name === "noname")!.warnings).toEqual(["no name in the frontmatter; using the folder name"])
    expect(d.skills.find((s) => s.name === "forky")).toMatchObject({ unsupported: ["context", "model"], modelInvocable: false, userInvocable: false })
  })

  test("frontmatter splitting and the 16 KiB cap", () => {
    expect(splitFrontmatter("---\na: 1\n---\nbody\n")).toEqual({ yaml: "a: 1", body: "body\n" })
    expect(splitFrontmatter("no frontmatter")).toEqual({ yaml: null, body: "no frontmatter" })
    expect(parseFrontmatter(`---\na: "${"x".repeat(17000)}"\n---\nb`).problem).toContain("16 KiB")
  })

  test("--doctor suggestion: exactly one readable Windows skills folder", () => {
    const base = tempDir()
    mkdirSync(join(base, "someone", ".claude", "skills"), { recursive: true })
    mkdirSync(join(base, "Public"), { recursive: true })
    expect(suggestWindowsSkills(base)).toBe(join(base, "someone", ".claude", "skills"))
    mkdirSync(join(base, "Other", ".claude", "skills"), { recursive: true })
    expect(suggestWindowsSkills(base)).toBeNull()
    writeFileSync(join(base, "file"), "")
  })

  test("untrusted input: dangerous keys dropped, deep nesting and aliases refused, bad names and escaping links rejected", () => {
    const p = parseFrontmatter("---\n__proto__: {x: 1}\nconstructor: y\nprototype: z\nok: 1\nnested: {__proto__: 1, a: 2}\n---\nb")
    expect(Object.getPrototypeOf(p.data)).toBeNull()
    expect(Object.keys(p.data)).toEqual(["ok", "nested"])
    expect(Object.keys(p.data.nested as object)).toEqual(["a"])
    expect(parseFrontmatter(`---\na: ${"[".repeat(40)}${"]".repeat(40)}\n---\nb`).problem).toContain("nested")
    expect(parseFrontmatter("---\na: &x [1]\nb: *x\n---\nb").problem).toContain("aliases")
    const root = tempDir()
    makeSkill(root, "ok", {})
    makeSkill(root, "weird", { frontmatter: "name: ../evil\ndescription: d" })
    makeSkill(root, "upper", { frontmatter: "name: Upper\ndescription: d" })
    makeSkill(root, "ns", { frontmatter: "name: ns:sub-1\ndescription: d" })
    const outside = tempDir()
    writeFileSync(join(outside, "secret.md"), "---\nname: leak\ndescription: d\n---\nx")
    mkdirSync(join(root, "leaky"))
    symlinkSync(join(outside, "secret.md"), join(root, "leaky", "SKILL.md"))
    mkdirSync(join(root, "dirfile", "SKILL.md"), { recursive: true })
    const d = discoverSkills([{ dir: root, scope: "project", source: "r" }], { disabled: [] })
    expect(d.skills.map((s) => s.name).sort()).toEqual(["ns:sub-1", "ok"])
    const probs = d.problems.join("\n")
    expect(probs).toContain("weird: invalid skill name")
    expect(probs).toContain("upper: invalid skill name")
    expect(probs).toContain("leaky: SKILL.md is a link that leaves the skill folder")
    expect(probs).toContain("dirfile: SKILL.md is not a regular file")
  })
})
