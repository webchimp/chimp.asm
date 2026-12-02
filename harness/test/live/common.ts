// Lo común de las pruebas en vivo de la Task 34 (spec SP5 §17): solo con CHIMP_LIVE=1 se leen las llaves (secrets.json
// del usuario o las variables, en el mismo orden que chimp) y su config.json (el accountId de Cloudflare). Ninguna
// salida incluye una llave: los resúmenes solo dicen el modelo, el tiempo y los tokens.
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import type { AgentEvent } from "../../src/agent/events"
import { defaultConfig, loadConfig, type ChimpConfig } from "../../src/config"
import { Agent } from "../../src/core/loop"
import { createEgress, type Egress } from "../../src/net/egress"
import { PermissionPolicy } from "../../src/permissions"
import { ConsentStore, consentPath } from "../../src/privacy"
import { CloudSession } from "../../src/providers/cloud"
import { OpenAICompatProvider } from "../../src/providers/openai-compat"
import { profilesFor } from "../../src/providers/registry"
import type { GenResult, ModelInfo } from "../../src/providers/types"
import type { Router } from "../../src/router/router"
import { expandChain } from "../../src/router/select"
import { Secrets, secretsPath } from "../../src/secrets"
import { ToolRegistry } from "../../src/tools/registry"
import { startFake, tempDir } from "../helpers"

export const live = process.env.CHIMP_LIVE === "1"

// sin CHIMP_LIVE=1 no se lee ningún archivo de llaves ni de configuración
export const config: ChimpConfig = live ? safeConfig() : defaultConfig({ HOME: "/nonexistent" })
export const secrets: Secrets | null = live ? Secrets.load({ env: process.env, path: secretsPath(), providers: config.providers }).secrets : null

function safeConfig(): ChimpConfig {
  try {
    return loadConfig()
  } catch {
    return defaultConfig()
  }
}

/** El proveedor `id` tiene llave y perfil (Cloudflare, solo con accountId en config.json). */
export const hasProvider = (id: string) => secrets?.get(id) !== undefined && Object.hasOwn(profilesFor(config), id)

/** Una salida en el nivel any; el consentimiento guardado del usuario se respeta (solo lectura): sin uno, sí. */
export function liveEgress(): Egress {
  const stored = new ConsentStore(consentPath())
  return createEgress({ level: () => "any", consent: async (p) => stored.get(p) ?? true, secretValues: () => secrets?.values() ?? [], webInLocal: false })
}

export function liveProvider(id: string, egress = liveEgress()): OpenAICompatProvider {
  return new OpenAICompatProvider({ profile: profilesFor(config)[id]!, key: secrets!.get(id)!, egress, level: () => "any" })
}

/** El flash-lite de Gemini: gemini-3.5-flash-lite si /models lo lista; si no, el de versión más alta que liste. */
export function geminiFlashLite(models: ModelInfo[]): string | undefined {
  const ids = models.map((m) => m.id)
  if (ids.includes("gemini-3.5-flash-lite")) return "gemini-3.5-flash-lite"
  const ver = (id: string) => Number(/^gemini-(\d+(?:\.\d+)?)-flash-lite$/.exec(id)?.[1] ?? -1)
  return ids.filter((id) => ver(id) >= 0).sort((a, b) => ver(b) - ver(a))[0]
}

/**
 * El modelo de la prueba de `id`: CHIMP_LIVE_<ID>_MODEL, o el primero de sus cadenas heavy y fast (niveles any y
 * no-train) que /models liste con herramientas, saltando los de menos de 100 peticiones diarias (como --probe: no se
 * gasta la cuota de un modelo de 20 RPD); para Gemini, si ninguno, el flash-lite más nuevo.
 */
export function chainModel(id: string, models: ModelInfo[]): string | undefined {
  const env = process.env[`CHIMP_LIVE_${id.toUpperCase()}_MODEL`]
  if (env) return env
  const rpd = profilesFor(config)[id]?.limits.rpdByModel ?? {}
  const listed = new Set(models.filter((m) => m.tools).map((m) => m.id))
  for (const level of ["any", "no-train"] as const)
    for (const cls of ["heavy", "fast"] as const)
      for (const ref of expandChain(cls, level, config.routing.chains)) {
        if (!ref.startsWith(`${id}:`)) continue
        const model = ref.slice(id.length + 1)
        if (listed.has(model) && !((rpd[model] ?? Infinity) < 100)) return model
      }
  return id === "gemini" ? geminiFlashLite(models) : undefined
}

export type CallStat = { ms: number; ttftMs: number; prompt?: number; completion?: number; finish: string }

/** Cuenta las llamadas de un proveedor (tiempo, primer token, tokens, cómo terminó) para el resumen. */
export function countCalls(p: OpenAICompatProvider): CallStat[] {
  const calls: CallStat[] = []
  const generate = p.generate.bind(p)
  p.generate = async (req, onEvent, signal) => {
    const r: GenResult = await generate(req, onEvent, signal)
    calls.push({ ms: r.ms, ttftMs: r.ttftMs, prompt: r.usage?.prompt, completion: r.usage?.completion, finish: r.finish })
    return r
  }
  return calls
}

export const callsText = (calls: CallStat[]) => calls.map((c) => `[${c.finish} ${c.ms} ms, ttft ${c.ttftMs} ms, ${c.prompt ?? "?"}+${c.completion ?? "?"} tokens]`).join(" ")

/**
 * La tarea corta de la Task 24: leer secret-word.txt con read_file y decir la palabra, con el ruteo dado (una
 * CloudSession sobre el motor falso, que no se usa para generar). Devuelve el agente, el motivo de fin y el tiempo.
 */
export async function secretWordTask(router: Router, notices: string[] = [], events: AgentEvent[] = []) {
  const dir = tempDir()
  writeFileSync(join(dir, "secret-word.txt"), "pineapple\n")
  const cfg = defaultConfig({ HOME: dir })
  // 32k: el preámbulo local (con el que arranca el agente) no cabe en los 4,096 por omisión del motor falso
  const engine = await startFake({ responses: [], ctx: 32768 })
  const agent = new Agent({
    engine,
    tools: new ToolRegistry(),
    policy: new PermissionPolicy(cfg.permissions, dir),
    config: cfg,
    cwd: dir,
    system: "x",
    ask: async () => "once",
    emit: (e) => {
      events.push(e)
      if (e.type === "notice") notices.push(`${e.level}: ${e.text}`)
    },
  })
  await agent.init()
  agent.useSession((h) => new CloudSession(h, { router, system: () => "You are a coding agent. Use the tools.", maxTokens: 1024, outputLimit: () => ({ chars: 4000, lines: 200 }) }))
  const t0 = performance.now()
  try {
    const reason = await agent.send("Read secret-word.txt with read_file and tell me the word.")
    return { agent, reason, wall: Math.round(performance.now() - t0) }
  } finally {
    await engine.quit()
  }
}
