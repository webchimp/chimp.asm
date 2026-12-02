// Humo en vivo de las fuentes de web_search (tarea B3): solo con CHIMP_LIVE=1. Una búsqueda real en Wikipedia (en y
// es), Stack Overflow y GitHub por la salida única de siempre, sin llaves (ni secrets.json ni GITHUB_TOKEN). Gasta 1 de
// las 300 peticiones diarias de Stack Exchange y 2 de las 10 por minuto de GitHub.
import { describe, expect, test } from "bun:test"
import { createEgress } from "../../src/net/egress"
import { makeWebSearchTool, SEARCH_DEFAULTS } from "../../src/tools/web-search"

const live = process.env.CHIMP_LIVE === "1"

describe.skipIf(!live)("live: web_search sources", () => {
  const egress = createEgress({ level: () => "any", consent: async () => false, secretValues: () => [], webInLocal: false })
  const tool = makeWebSearchTool({ egress, braveKey: () => undefined, settings: () => SEARCH_DEFAULTS })
  const ctx = () => ({ cwd: "/tmp", signal: new AbortController().signal, maxOutputChars: 100000, bashTimeoutMs: 1000 })
  const cases: [string, Record<string, unknown>, string][] = [
    ["wikipedia en", { query: "dachshund", source: "wikipedia", max_results: 3 }, "en.wikipedia.org/wiki/"],
    ["wikipedia es", { query: "perro salchicha", source: "wikipedia", lang: "es", max_results: 3 }, "es.wikipedia.org/wiki/"],
    ["stackoverflow", { query: "remove item from array javascript", source: "stackoverflow", max_results: 3 }, "stackoverflow.com/questions/"],
    ["github", { query: "bun javascript runtime", source: "github", max_results: 4 }, "github.com/"],
  ]
  for (const [name, args, host] of cases)
    test(name, async () => {
      const r = await tool.run(args, ctx())
      console.log(r.output.split("\n").slice(1, 5).join("\n"))
      expect(r.ok).toBe(true)
      expect(r.output).toContain("1. ")
      expect(r.output).toContain(host)
    }, 30_000)
})
