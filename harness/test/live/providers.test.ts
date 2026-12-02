// Humo en vivo de M3 (Task 34): por cada proveedor con llave (NVIDIA, Gemini, Groq y Cloudflare si tiene accountId), la
// tarea corta de la Task 24 (leer secret-word.txt con read_file y decir la palabra) con el primer modelo de sus cadenas
// heavy/fast que /models liste (common.ts chainModel). Solo con CHIMP_LIVE=1 y la llave; 2–3 peticiones por proveedor
// (más el GET de /models, que no gasta cuota). OpenRouter tiene la suya (openrouter.test.ts).
import { describe, expect, test } from "bun:test"
import { pinnedRouter } from "../fixtures/pinned-router"
import { callsText, chainModel, countCalls, hasProvider, live, liveProvider, secretWordTask } from "./common"

for (const id of ["nvidia", "gemini", "groq", "cloudflare"])
  describe.skipIf(!live || !hasProvider(id))(`live: ${id}`, () => {
    test("a short task with a tool call on the first chain model that /models lists", async () => {
      const p = liveProvider(id)
      const models = await p.refreshModels()
      const model = chainModel(id, models)
      if (!model) throw new Error(`${id}: no model of its heavy/fast chains is in /models (${models.length} listed)`)
      const calls = countCalls(p)
      const notices: string[] = []
      const { agent, reason, wall } = await secretWordTask(pinnedRouter(p, `${id}:${model}`), notices)
      console.log(`live ${id}: model ${model} · ${calls.length} calls · ${wall} ms total · ${callsText(calls)}`)
      if (notices.length) console.log(`live ${id} notices: ${notices.join(" | ")}`)
      expect(reason).toBe("done")
      expect(agent.messages.some((m) => m.role === "tool")).toBe(true)
      expect(agent.messages.at(-1)!.content.toLowerCase()).toContain("pineapple")
    }, 240_000)
  })
