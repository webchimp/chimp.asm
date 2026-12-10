// Humo en vivo de M3 (Task 34): por cada proveedor con llave (NVIDIA, Gemini, Groq y Cloudflare si tiene accountId), la
// tarea corta de la Task 24 (leer secret-word.txt con read_file y decir la palabra) con el primer modelo de sus cadenas
// heavy/fast que /models liste (common.ts chainModel). Solo con CHIMP_LIVE=1 y la llave; 2–3 peticiones por proveedor
// (más el GET de /models, que no gasta cuota). OpenRouter tiene la suya (openrouter.test.ts). También los proveedores
// propios de config.json con llave (con el modelo de sus cadenas, o el primero que declaran).
import { describe, expect, test } from "bun:test"
import { KNOWN_PROVIDERS } from "../../src/config-sections"
import { pinnedRouter } from "../fixtures/pinned-router"
import { callsText, chainModel, config, countCalls, hasProvider, live, liveProvider, secretWordTask } from "./common"

const customIds = Object.keys(config.providers).filter((id) => !(KNOWN_PROVIDERS as readonly string[]).includes(id))

for (const id of ["nvidia", "gemini", "groq", "cloudflare", ...customIds])
  describe.skipIf(!live || !hasProvider(id))(`live: ${id}`, () => {
    test("a short task with a tool call on the first chain model that /models lists", async () => {
      const p = liveProvider(id)
      const models = await p.refreshModels()
      const model = chainModel(id, models) ?? (customIds.includes(id) ? config.providers[id]!.models?.[0] : undefined)
      if (!model) throw new Error(`${id}: no model of its heavy/fast chains is in /models (${models.length} listed)`)
      const calls = countCalls(p)
      const notices: string[] = []
      const { agent, reason, wall } = await secretWordTask(pinnedRouter(p, `${id}:${model}`), notices)
      console.log(`live ${id}: model ${model} · ${calls.length} calls · ${wall} ms total · ${callsText(calls)}`)
      if (notices.length) console.log(`live ${id} notices: ${notices.join(" | ")}`)
      const kept = agent.messages.flatMap((m) => (m.role === "assistant" && m.extras ? Object.keys((m.extras.data as { message?: object }).message ?? {}) : []))
      if (kept.length) console.log(`live ${id}: fields kept for the next turn: ${[...new Set(kept)].join(", ")}`)
      expect(reason).toBe("done")
      expect(agent.messages.some((m) => m.role === "tool")).toBe(true)
      expect(agent.messages.at(-1)!.content.toLowerCase()).toContain("pineapple")
    }, 240_000)
  })
