import { describe, expect, test } from "bun:test"
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { detectFormatter } from "../src/hooks/format-on-edit"
import { makeAgent, reply } from "./agent-helpers"
import { tempDir } from "./helpers"

const FAKE = ["/bin/sh", "-c", 'printf "formatted\\n" > "$FILE"']
const yes = async () => true

describe("format on edit", () => {
  test("detection: prettier (declared and installed), biome.json, nothing, and format: false", () => {
    const p = tempDir()
    const which = (b: string) => (b === "gofmt" ? "/usr/bin/gofmt" : null)
    expect(detectFormatter(join(p, "a.ts"), p, { which, custom: true })).toBeNull()
    mkdirSync(join(p, "node_modules", ".bin"), { recursive: true })
    for (const b of ["prettier", "biome"]) {
      writeFileSync(join(p, "node_modules", ".bin", b), "#!/bin/sh\n")
      chmodSync(join(p, "node_modules", ".bin", b), 0o755)
    }
    // el binario sin declararlo en package.json no basta
    expect(detectFormatter(join(p, "a.ts"), p, { which, custom: true })).toBeNull()
    writeFileSync(join(p, "package.json"), JSON.stringify({ devDependencies: { prettier: "^3" } }))
    const bin = join(p, "node_modules", ".bin", "prettier")
    expect(detectFormatter(join(p, "a.ts"), p, { which, custom: true })).toMatchObject({ label: "prettier", argv: [bin, "--write", join(p, "a.ts")], rule: `format:${bin} --write` })
    expect(detectFormatter(join(p, "a.ts"), p, { which, custom: false })).toBeNull()
    writeFileSync(join(p, "package.json"), "{}")
    writeFileSync(join(p, "biome.json"), "{}")
    expect(detectFormatter(join(p, "a.ts"), p, { which, custom: true })).toMatchObject({ label: "biome", argv: [join(p, "node_modules", ".bin", "biome"), "format", "--write", join(p, "a.ts")] })
    expect(detectFormatter(join(p, "m.go"), p, { which, custom: true })).toMatchObject({ label: "gofmt", argv: ["/usr/bin/gofmt", "-w", join(p, "m.go")] })
    expect(detectFormatter(join(p, "x.py"), p, { which, custom: true })).toBeNull()
    expect(detectFormatter(join(p, "x.php"), p, { which, custom: [{ ext: [".php"], command: 'phpcbf "$FILE"' }] })).toMatchObject({ label: "phpcbf", argv: ["/bin/sh", "-c", 'phpcbf "$FILE"'] })
  })

  test("a reformatted file tells the model to read it again; the next edit with the old text fails", async () => {
    const r = await makeAgent({
      responses: [
        reply({ calls: [{ name: "write_file", arguments: { path: "a.ts", content: "export  {}\n" } }] }),
        reply({ calls: [{ name: "edit_file", arguments: { path: "a.ts", old_string: "export  {}", new_string: "export {}" } }] }),
        reply({ text: "ok" }),
      ],
      format: { argv: FAKE, label: "fake" },
    })
    await r.agent.send("write")
    const tools = r.agent.messages.filter((m) => m.role === "tool")
    expect(tools[0]!.content).toContain("[format fake] the file was reformatted (1 lines changed); read it again before editing it.")
    expect(readFileSync(join(r.dir, "a.ts"), "utf8")).toBe("formatted\n")
    // el edit con el texto viejo falla y el archivo sigue como lo dejó el formateador
    expect(tools[1]!.content).not.toContain("[format")
    expect(readFileSync(join(r.dir, "a.ts"), "utf8")).toBe("formatted\n")
    expect(r.asks.filter((a) => a.rule.startsWith("format:")).length).toBe(1)
    const end = r.events.find((e) => e.type === "hook-end" && e.name === "format fake")
    expect(end).toMatchObject({ ok: true })
    expect((end as { text?: string }).text).toContain("+formatted")
    await r.engine.quit()
  })

  test("a formatter that changes nothing adds no text", async () => {
    const r = await makeAgent({
      responses: [reply({ calls: [{ name: "write_file", arguments: { path: "a.ts", content: "formatted\n" } }] }), reply({ text: "ok" })],
      format: { argv: FAKE, label: "fake" },
    })
    await r.agent.send("write")
    const tool = r.agent.messages.find((m) => m.role === "tool")!
    expect(tool.content).not.toContain("[format")
    expect(r.events.find((e) => e.type === "hook-end" && e.name === "format fake")).toMatchObject({ ok: true })
    await r.engine.quit()
  })

  test("/undo restores the file as it was before the edit and the formatting", async () => {
    const r = await makeAgent({
      responses: [reply({ calls: [{ name: "edit_file", arguments: { path: "a.ts", old_string: "let  x", new_string: "let y" } }] }), reply({ text: "ok" })],
      snapshots: true,
      format: { argv: FAKE, label: "fake" },
      setup: (dir) => writeFileSync(join(dir, "a.ts"), "let  x = 1\n"),
    })
    expect(await r.agent.send("edit")).toBe("done")
    expect(readFileSync(join(r.dir, "a.ts"), "utf8")).toBe("formatted\n")
    expect(await r.agent.undo(yes)).not.toBeNull()
    expect(readFileSync(join(r.dir, "a.ts"), "utf8")).toBe("let  x = 1\n")
    await r.engine.quit()
  })
})
