// Humo en vivo (spec SP5 §17): solo con CHIMP_LIVE=1 y una llave de OpenRouter (la de secrets.json del usuario, o
// CHIMP_OPENROUTER_API_KEY / OPENROUTER_API_KEY, en el mismo orden que chimp). Gasta 2–3 peticiones gratis. La llave nunca
// se imprime: el resumen solo dice el modelo, el tiempo, los tokens y las peticiones gratis que quedan.
import { describe, expect, test } from "bun:test"
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import { defaultConfig } from "../../src/config"
import { Agent } from "../../src/core/loop"
import { createEgress } from "../../src/net/egress"
import { PermissionPolicy } from "../../src/permissions"
import { ConsentStore, consentPath } from "../../src/privacy"
import { CloudSession } from "../../src/providers/cloud"
import { OpenAICompatProvider } from "../../src/providers/openai-compat"
import { openrouterProfile } from "../../src/providers/profiles/openrouter"
import { Secrets, secretsPath } from "../../src/secrets"
import { ToolRegistry } from "../../src/tools/registry"
import { pinnedRouter } from "../fixtures/pinned-router"
import { startFake, tempDir } from "../helpers"

const live = process.env.CHIMP_LIVE === "1"
// sin CHIMP_LIVE=1 no se lee ningún archivo de llaves
const key = live ? Secrets.load({ env: process.env, path: secretsPath(), providers: {} }).secrets.get("openrouter") : undefined

describe.skipIf(!live || !key)("live: OpenRouter", () => {
  test("a short task with a tool call on a free model", async () => {
    const dir = tempDir()
    writeFileSync(join(dir, "secret-word.txt"), "pineapple\n")
    // el consentimiento guardado del usuario se respeta (solo lectura); si no hay uno, esta prueba responde que sí
    const stored = new ConsentStore(consentPath())
    const egress = createEgress({ level: () => "any", consent: async (p) => stored.get(p) ?? true, secretValues: () => [key!], webInLocal: false })
    const p = new OpenAICompatProvider({ profile: openrouterProfile, key: key!, egress, level: () => "any" })
    const models = await p.refreshModels()
    const model = process.env.CHIMP_LIVE_OPENROUTER_MODEL ?? models.find((m) => m.tools && /nemotron-3-ultra/.test(m.id))?.id ?? models.find((m) => m.tools)!.id
    // tiempos y tokens de cada llamada (para el resumen)
    const calls: { ms: number; ttftMs: number; prompt?: number; completion?: number; finish: string }[] = []
    const generate = p.generate.bind(p)
    p.generate = async (req, onEvent, signal) => {
      const r = await generate(req, onEvent, signal)
      calls.push({ ms: r.ms, ttftMs: r.ttftMs, prompt: r.usage?.prompt, completion: r.usage?.completion, finish: r.finish })
      return r
    }
    const notices: string[] = []
    const config = defaultConfig({ HOME: dir })
    // 32k: el preámbulo local (con el que arranca el agente) no cabe en los 4,096 por omisión del motor falso
    const engine = await startFake({ responses: [], ctx: 32768 })
    const agent = new Agent({
      engine,
      tools: new ToolRegistry(),
      policy: new PermissionPolicy(config.permissions, dir),
      config,
      cwd: dir,
      system: "x",
      ask: async () => "once",
      emit: (e) => {
        if (e.type === "notice") notices.push(`${e.level}: ${e.text}`)
      },
    })
    await agent.init()
    agent.useSession((h) => new CloudSession(h, { router: pinnedRouter(p, `openrouter:${model}`), system: () => "You are a coding agent. Use the tools.", maxTokens: 1024, outputLimit: () => ({ chars: 4000, lines: 200 }) }))
    const t0 = performance.now()
    const reason = await agent.send("Read secret-word.txt with read_file and tell me the word.")
    const wall = Math.round(performance.now() - t0)
    const k = await p.keyInfo().catch(() => ({}) as { rpdLimit?: number; rpdRemaining?: number })
    const left = k.rpdRemaining !== undefined ? `${k.rpdRemaining}/${k.rpdLimit ?? "?"}` : k.rpdLimit !== undefined ? `?/${k.rpdLimit} (the key reports only the limit)` : "unknown"
    console.log(`live openrouter: model ${model} · ${calls.length} calls · ${wall} ms total · ${calls.map((c) => `[${c.finish} ${c.ms} ms, ttft ${c.ttftMs} ms, ${c.prompt ?? "?"}+${c.completion ?? "?"} tokens]`).join(" ")} · free requests left today: ${left}`)
    if (notices.length) console.log(`live openrouter notices: ${notices.join(" | ")}`)
    expect(reason).toBe("done")
    expect(agent.messages.some((m) => m.role === "tool")).toBe(true)
    expect(agent.messages.at(-1)!.content.toLowerCase()).toContain("pineapple")
    await engine.quit()
  }, 180_000)
})
