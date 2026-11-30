// Las gramáticas incluidas resaltan sin red: el cliente de Tree-sitter de OpenTUI las lee de assets/grammars/.
import { afterAll, describe, expect, test } from "bun:test"
import { TreeSitterClient } from "@opentui/core"
import { mkdtempSync, readdirSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { availableGrammars } from "../src/ui/parsers"

const dataPath = mkdtempSync(join(tmpdir(), "chimp-ts-"))
const client = new TreeSitterClient({ dataPath })
const logs: string[] = []
client.on("worker:log", (_type: string, msg: string) => logs.push(msg))
afterAll(async () => {
  await client.destroy()
})

const SAMPLES: Record<string, string> = {
  python: 'def hello(name):\n    return f"hi {name}"  # greet\n',
  bash: 'for f in *.txt; do echo "$f"; done\n',
  json: '{"a": [1, true, null]}\n',
  rust: 'fn main() { let x: u32 = 1; println!("{}", x); }\n',
  c: "int main(void) { return 0; }\n",
}

describe("bundled grammars", () => {
  test("each extra grammar highlights from local files (no download, no cache written)", async () => {
    await client.initialize()
    const list = availableGrammars()
    expect(list.length).toBe(5)
    for (const g of list) client.addFiletypeParser(g)
    for (const g of list) {
      const r = await client.highlightOnce(SAMPLES[g.filetype]!, g.filetype)
      expect([g.filetype, r.error ?? null]).toEqual([g.filetype, null])
      expect(r.highlights?.length ?? 0).toBeGreaterThan(0)
    }
    const py = await client.highlightOnce(SAMPLES.python!, "python")
    expect(py.highlights!.some(([s, e, group]) => SAMPLES.python!.slice(s, e) === "def" && group.startsWith("keyword"))).toBe(true)
    // nada se bajó: ni "Downloading" en el registro del worker ni archivos de caché de gramáticas
    expect(logs.filter((l) => /Downloading|http/.test(l))).toEqual([])
    const cached = (() => {
      try {
        return readdirSync(join(dataPath, "tree-sitter"), { recursive: true }).map(String)
      } catch {
        return []
      }
    })()
    expect(cached.filter((f) => /python|bash|json|rust|\bc-/.test(f))).toEqual([])
  }, 30000)
})
