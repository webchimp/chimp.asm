import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { Agent } from "../src/agent/agent"
import { pyJson } from "../src/agent/pyjson"
import type { AgentEvent, PermissionRequest } from "../src/agent/events"
import { renderConversation } from "../src/agent/template"
import { defaultConfig, type ChimpConfig } from "../src/config"
import type { EngineClient } from "../src/engine/client"
import { PermissionPolicy, type PermissionAnswer } from "../src/permissions"
import { ToolRegistry } from "../src/tools/registry"
import type { Tool } from "../src/tools/types"
import { startFake, tempDir, type ScriptItem } from "./helpers"

export interface AgentRig {
  agent: Agent
  engine: EngineClient
  events: AgentEvent[]
  asks: PermissionRequest[]
  /** Cada carga de FEED que mandó el agente, en orden. */
  feeds: string[]
  dir: string
  log: string
  tools: ToolRegistry
  /** El texto de toda la caché del motor falso. */
  dump: () => Promise<string>
  /** La plantilla de Qwen3 para la conversación actual del agente (sin add_generation_prompt). */
  template: () => string
  /** La plantilla tal como quedará cuando llegue la siguiente pregunta (sin ese último mensaje). */
  templateForNext: () => string
  genLines: () => string[]
}

/** Registra las cargas de FEED de un cliente (para revisar los límites entre pedazos). */
export function recordFeeds(engine: EngineClient, feeds: string[]): void {
  const orig = engine.feed.bind(engine)
  engine.feed = (text: string) => {
    feeds.push(text)
    return orig(text)
  }
}

export async function makeAgent(o: {
  responses: ScriptItem[]
  ctx?: number
  tokDelayMs?: number
  crashOnGen?: number
  config?: Partial<ChimpConfig>
  tools?: Tool[]
  system?: string
  answer?: (r: PermissionRequest) => PermissionAnswer | Promise<PermissionAnswer>
  /** Política propia (por omisión, PermissionPolicy con la configuración y el directorio temporal). */
  policy?: (config: ChimpConfig, dir: string) => PermissionPolicy
}): Promise<AgentRig> {
  const dir = tempDir()
  writeFileSync(join(dir, "README.md"), "# demo\nhello\n")
  const log = join(tempDir(), "engine.log")
  writeFileSync(log, "")
  const engine = await startFake({ responses: o.responses, ctx: o.ctx ?? 32768, tokDelayMs: o.tokDelayMs, crashOnGen: o.crashOnGen, log })
  const feeds: string[] = []
  recordFeeds(engine, feeds)
  const config = { ...defaultConfig({ HOME: dir }), ...o.config }
  const tools = new ToolRegistry(o.tools)
  const events: AgentEvent[] = []
  const asks: PermissionRequest[] = []
  const agent = new Agent({
    engine,
    tools,
    policy: o.policy ? o.policy(config, dir) : new PermissionPolicy(config.permissions, dir, { protectedDirs: [join(dir, ".config", "chimp")] }),
    config,
    cwd: dir,
    system: o.system ?? "You are chimp.",
    ask: async (r) => {
      asks.push(r)
      return o.answer ? o.answer(r) : "once"
    },
    emit: (e) => events.push(e),
  })
  await agent.init()
  return {
    agent,
    engine,
    events,
    asks,
    feeds,
    dir,
    log,
    tools,
    dump: () => agent.engine.dump(),
    template: () => renderConversation(agent.messages, tools.specs(), { addGenerationPrompt: false, think: agent.think }),
    templateForNext: () =>
      renderConversation([...agent.messages, { role: "user", content: "" }], tools.specs(), { addGenerationPrompt: false, think: agent.think }).slice(
        0,
        -"<|im_start|>user\n<|im_end|>\n".length,
      ),
    genLines: () => readFileSync(log, "utf8").split("\n").filter((l) => l.startsWith("GEN ")),
  }
}

/** Una respuesta del modelo con pensamiento y llamadas, escrita como la escribe Qwen3. */
export function reply(o: { think?: string; text?: string; calls?: { name: string; arguments: Record<string, unknown> }[] }): string {
  let s = o.think !== undefined ? `<think>\n${o.think}\n</think>\n\n` : ""
  s += o.text ?? ""
  ;(o.calls ?? []).forEach((c, i) => {
    if ((i === 0 && o.text) || i > 0) s += "\n"
    s += `<tool_call>\n${pyJson({ name: c.name, arguments: c.arguments })}\n</tool_call>`
  })
  return s
}
