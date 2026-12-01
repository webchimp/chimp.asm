import { describe, expect, test } from "bun:test"
import { LANGUAGE_RULE, LOCAL_PREAMBLE_MAX_CHARS, systemPrompt } from "../src/agent/prompt"
import { localPreamble } from "../scripts/prompt-budget"
import { ALL_TOOLS, ToolRegistry } from "../src/tools/registry"

describe("local prompt budget", () => {
  test("system + tools fit the calibrated character bound of 1,500 tokens", () => {
    expect(localPreamble().length).toBeLessThanOrEqual(LOCAL_PREAMBLE_MAX_CHARS)
  })
  test("the local prompt keeps the language rule, the environment pointer and the two new rules", () => {
    const p = systemPrompt({ kind: "local", tools: ["read_file", "screenshot"] })
    expect(p.split("\n").slice(0, 4)).toContain(LANGUAGE_RULE)
    expect(p).toContain("<environment> block")
    expect(p).toContain("Never invent URLs")
    expect(p).toContain("screenshot tool")
    expect(systemPrompt({ kind: "local", tools: ["read_file"] })).not.toContain("screenshot tool")
    expect(systemPrompt()).toBe(systemPrompt({ kind: "local" }))
  })
  test("the cloud prompt names the model and provider", () => {
    const p = systemPrompt({ kind: "cloud", provider: "nvidia", model: "z-ai/glm-5.3-flash" })
    expect(p).toContain("the current model is z-ai/glm-5.3-flash via nvidia")
    expect(p).not.toContain("runs fully locally")
  })
  test("short tool specs are shorter and keep names and required parameters", () => {
    const full = new ToolRegistry().specs()
    const short = new ToolRegistry(undefined, { variant: "short" }).specs()
    expect(short.map((s) => s.name)).toEqual(full.map((s) => s.name))
    expect(JSON.stringify(short).length).toBeLessThan(JSON.stringify(full).length * 0.8)
    short.forEach((s, i) => expect(s.parameters.required).toEqual(full[i]!.parameters.required))
    // cada parámetro de una versión corta existe en la completa (un nombre mal escrito no se agrega en silencio)
    for (const t of ALL_TOOLS) {
      for (const k of Object.keys(t.short?.params ?? {})) expect([t.spec.name, k, k in t.spec.parameters.properties]).toEqual([t.spec.name, k, true])
    }
  })
  test("the local prompt prefers edit_file for changes", () => {
    expect(systemPrompt()).toContain("Prefer edit_file for changes; use write_file only for new files or full rewrites.")
  })
})
