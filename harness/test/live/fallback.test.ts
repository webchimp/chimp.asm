// El "429 forzado" del hito M3 (Task 34) sin gastar la cuota real: la cadena es ["fake:slow", <primer proveedor real con
// llave>], donde `fake` es un perfil custom contra el servidor falso que siempre contesta 429 con retry-after: 60. La
// tarea corta termina con el proveedor real y hay un evento route que nombra el fallo de fake. Solo con CHIMP_LIVE=1.
import { describe, expect, test } from "bun:test"
import type { AgentEvent } from "../../src/agent/events"
import { KNOWN_PROVIDERS } from "../../src/config-sections"
import { OpenAICompatProvider } from "../../src/providers/openai-compat"
import { customProfile } from "../../src/providers/profiles/custom"
import { Limiter } from "../../src/router/limiter"
import { abortableSleep, Router } from "../../src/router/router"
import { RouterState } from "../../src/router/state"
import { startFakeOpenAI } from "../fixtures/fake-openai"
import { callsText, chainModel, countCalls, hasProvider, live, liveEgress, liveProvider, secretWordTask } from "./common"

const real = KNOWN_PROVIDERS.find((id) => hasProvider(id))

describe.skipIf(!live || !real)("live: forced 429 falls back to a real provider", () => {
  test("fake · slow answers 429 (retry-after 60); the task ends on the real provider with a route event", async () => {
    const server = startFakeOpenAI(() => ({ kind: "json", status: 429, headers: { "retry-after": "60" }, body: { error: { message: "rate limited", code: 429 } } }))
    const egress = liveEgress()
    const fake = new OpenAICompatProvider({ profile: customProfile("fake", { kind: "openai-compatible", baseUrl: server.url, keyEnv: "K", dataPolicy: "trains", models: ["slow"] }), key: "fake-key-" + "0".repeat(16), egress, level: () => "any" })
    const p = liveProvider(real!, egress)
    const model = chainModel(real!, await p.refreshModels())
    if (!model) throw new Error(`${real}: no model of its heavy/fast chains is in /models`)
    const chain = ["fake:slow", `${real}:${model}`]
    const calls = countCalls(p)
    const events: AgentEvent[] = []
    const router = new Router({
      set: { get: (id) => (id === "fake" ? fake : id === real ? p : null) },
      state: new RouterState({ path: null, now: Date.now }),
      limiter: new Limiter(Date.now),
      level: () => "any",
      chains: () => ({ heavy: { any: chain }, fast: { any: chain }, aux: { any: chain }, vision: {} }),
      consent: () => true,
      localReady: () => false,
      now: Date.now,
      sleep: abortableSleep,
      random: () => 0,
      maxAttempts: 6,
      maxWaitMs: 60000,
      emit: (e) => events.push(e),
    })
    const notices: string[] = []
    const { agent, reason, wall } = await secretWordTask(router, notices).finally(() => server.stop())
    const routes = events.filter((e): e is Extract<AgentEvent, { type: "route" }> => e.type === "route")
    console.log(`live fallback: ${chain.join(" → ")} · fake got ${server.requests.filter((q) => q.method === "POST").length} request(s) · ${real} ${calls.length} calls · ${wall} ms total · ${callsText(calls)}`)
    console.log(`live fallback routes: ${routes.map((r) => `${r.provider} · ${r.model} (${r.reason})`).join(" | ")}`)
    if (notices.length) console.log(`live fallback notices: ${notices.join(" | ")}`)
    expect(reason).toBe("done")
    expect(agent.messages.at(-1)!.content.toLowerCase()).toContain("pineapple")
    // el 429 de fake al empezar la tarea no se espera (60 s): se salta en el acto al proveedor real
    expect(server.requests.filter((q) => q.method === "POST")).toHaveLength(1)
    expect(routes.some((r) => r.provider === real && r.model === model && r.reason === "fake · slow: busy (rate limited)")).toBe(true)
  }, 240_000)
})
