import { expect } from "bun:test"
import { readFileSync, realpathSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { Agent, feedCutOk, splitForTokenize, type AgentOptions, type PrefixStore } from "../src/agent/agent"
import { CheckpointRecorder, type Snapshots } from "../src/control/checkpoints"
import { TreeSnapshotter } from "../src/control/snapshot-git"
import { SnapshotStore } from "../src/control/snapshots"
import { pyJson } from "../src/agent/pyjson"
import type { AgentEvent, PermissionReply, PermissionRequest } from "../src/agent/events"
import { SPECIAL_TEXTS, renderConversation, type Wire } from "../src/agent/template"
import { defaultConfig, type ChimpConfig } from "../src/config"
import { EngineClient, EngineError } from "../src/engine/client"
import type { ToolGuard } from "../src/core/tool-runner"
import type { HookSpec } from "../src/hooks/runner"
import { FormatGuard } from "../src/hooks/format-on-edit"
import { VerifyGuard } from "../src/hooks/verify"
import { PermissionPolicy } from "../src/permissions"
import { discoverSkills, type Skill, type SkillRoot } from "../src/skills/discover"
import { skillPrepare } from "../src/skills/prepare"
import { ALL_TOOLS, ToolRegistry } from "../src/tools/registry"
import { makeSkillTool } from "../src/tools/skill"
import type { Tool } from "../src/tools/types"
import { fakeCommand, startFake, tempDir, type ScriptItem } from "./helpers"

export interface AgentRig {
  agent: Agent
  policy: PermissionPolicy
  /** Las skills cargadas (skillPrepare `active`), con la opción `skills`. */
  skillsActive: Set<string>
  engine: EngineClient
  events: AgentEvent[]
  asks: PermissionRequest[]
  /** La señal que recibió cada `ask` (en el mismo orden que `asks`). */
  signals: AbortSignal[]
  /** Cada carga de MFEED que mandó el agente, en orden, en forma llana (sin los marcadores 0x00). */
  feeds: string[]
  /** Las mismas cargas tal como fueron (con los marcadores). */
  wireFeeds: string[]
  dir: string
  /** Los respaldos de /undo (con la opción `snapshots`). */
  snapshots?: Snapshots
  log: string
  tools: ToolRegistry
  /** El texto de toda la caché del motor falso. */
  dump: () => Promise<string>
  /** Los ids de toda la caché del motor falso. */
  dumpIds: () => Promise<number[]>
  /** La plantilla de Qwen3 para la conversación actual del agente (sin add_generation_prompt). */
  template: () => string
  /** La misma plantilla en la forma para el motor (especiales de la estructura marcados). */
  wireTemplate: () => string
  /** Qué especiales marca la forma para el motor con este motor falso. */
  wire: Wire
  /** La plantilla tal como quedará cuando llegue la siguiente pregunta (sin ese último mensaje). */
  templateForNext: () => string
  genLines: () => string[]
}

/** Registra las cargas de MFEED de un cliente (para revisar los límites entre pedazos). */
export function recordFeeds(engine: EngineClient, feeds: string[], wireFeeds: string[] = []): void {
  const orig = engine.mfeed.bind(engine)
  engine.mfeed = (text: string) => {
    feeds.push(text.replaceAll("\0", ""))
    wireFeeds.push(text)
    return orig(text)
  }
}

/** ¿La carga empieza un texto nuevo? (si no, es la continuación de un texto largo partido con splitForFeed). */
export const startsFeed = (f: string) => f.startsWith("\0<|im_start|>") || f.startsWith("\0<|im_end|>")

/**
 * Las cargas de MFEED unidas por texto: cada pedazo de continuación (no empieza con un especial marcado) se
 * pega al anterior, y se comprueba que el corte entre ellos es uno de feedCutOk (los mismos ids que de una vez).
 */
export function feedGroups(wireFeeds: string[]): string[] {
  const out: string[] = []
  for (const f of wireFeeds) {
    if (startsFeed(f) || out.length === 0) out.push(f)
    else {
      const prev = out.pop()!
      expect([prev.slice(-20), f.slice(0, 20), feedCutOk(prev + f, prev.length)]).toEqual([prev.slice(-20), f.slice(0, 20), true])
      out.push(prev + f)
    }
  }
  return out
}

/** MTOKENIZE de un texto largo en pedazos (una respuesta TOKS debe caber en una línea del protocolo). */
export async function mtokenizeAll(engine: EngineClient, text: string): Promise<number[]> {
  const out: number[] = []
  for (const p of splitForTokenize(text, 8192)) out.push(...(await engine.mtokenize(p)))
  return out
}

export async function makeAgent(o: {
  responses: ScriptItem[]
  ctx?: number
  tokDelayMs?: number
  feedDelayMs?: number
  crashOnGen?: number
  config?: Partial<ChimpConfig>
  tools?: Tool[]
  system?: string
  /** Nota de entorno del agente (prompt.ts envNote); por omisión ninguna. */
  envNote?: string
  answer?: (r: PermissionRequest, signal: AbortSignal) => PermissionReply | Promise<PermissionReply>
  /** Política propia (por omisión, PermissionPolicy con la configuración y el directorio temporal). */
  policy?: (config: ChimpConfig, dir: string) => PermissionPolicy
  /** Textos que NO son especiales en el motor falso (como el modelo sintético: sin <tool_call>…). */
  withoutSpecials?: string[]
  /** Identidad del "modelo" del motor falso (`--model-id`): activa model/kvfmt en INFO y LOAD. */
  modelId?: string
  /** Caché de prefijo del agente. */
  prefixCache?: PrefixStore
  /** Respaldos de /undo (almacén y git aparte en temporales fuera de la carpeta de trabajo). */
  snapshots?: true | { maxFileBytes?: number; /** false: sin git aparte (como sin git instalado). */ tree?: false }
  /** Skills (Task 37): las de esas raíces, o con "project" las de `<dir>/.claude/skills`; registra la herramienta skill (con
   * skillPrepare, como el controlador) y sus carpetas como raíces de solo lectura. */
  skills?: SkillRoot[] | "project"
  /** Corre antes de descubrir las skills, con la carpeta de trabajo. */
  setup?: (dir: string) => void
  /** Lo que contesta confirmHeavy (una skill pesada con el motor local); sin él, "load". */
  heavyAnswer?: "load" | "cloud" | "cancel" | (() => "load" | "cloud" | "cancel")
  /** Guardias de más (AgentOptions.guards), con la carpeta de trabajo. */
  guards?: (dir: string) => ToolGuard[]
  /** Más opciones del agente (ruteo, nube, nivel), con la carpeta de trabajo. */
  agentOptions?: (dir: string) => Partial<AgentOptions>
  /** Hooks del ciclo (AgentOptions.hooks; Task 41). */
  hooks?: HookSpec[]
  /** Verificación después de editar (Task 44): un VerifyGuard cuyo verificador es este comando para cualquier .ts (el
   * permiso pasa por `answer`, con tool "verify"). */
  verify?: { argv: string[]; label: string; timeoutMs?: number }
  /** Formateador al editar (Task 45): un FormatGuard cuyo formateador es este comando para cualquier .ts (el permiso
   * pasa por `answer`, con tool "format"). Va antes que el verificador. */
  format?: { argv: string[]; label: string }
}): Promise<AgentRig> {
  const dir = tempDir()
  writeFileSync(join(dir, "README.md"), "# demo\nhello\n")
  o.setup?.(dir)
  const log = join(tempDir(), "engine.log")
  writeFileSync(log, "")
  const fo = {
    responses: o.responses,
    ctx: o.ctx ?? 32768,
    tokDelayMs: o.tokDelayMs,
    feedDelayMs: o.feedDelayMs,
    crashOnGen: o.crashOnGen,
    log,
    modelId: o.modelId,
  }
  const without = o.withoutSpecials ?? []
  const engine = without.length
    ? await EngineClient.start({ command: [...fakeCommand(fo), "--without-specials", without.join(",")] })
    : await startFake(fo)
  const wire: Wire = without.length ? new Set(SPECIAL_TEXTS.filter((s) => !without.includes(s))) : true
  const feeds: string[] = []
  const wireFeeds: string[] = []
  recordFeeds(engine, feeds, wireFeeds)
  const config = { ...defaultConfig({ HOME: dir }), ...o.config }
  // skills (Task 37): descubiertas antes de crear la política (sus carpetas son raíces de solo lectura)
  let skills: Skill[] = []
  if (o.skills) {
    const roots: SkillRoot[] =
      o.skills === "project" ? [{ dir: join(dir, ".claude", "skills"), scope: "project", source: "<project>/.claude/skills", within: realpathSync(dir) }] : o.skills
    skills = discoverSkills(roots, { disabled: config.skills.disabled }).skills
  }
  const policy = o.policy ? o.policy(config, dir) : new PermissionPolicy(config.permissions, dir, { protectedDirs: [join(dir, ".config", "chimp")], readRoots: () => skills.map((s) => s.dir) })
  const skillsActive = new Set<string>()
  let agentRef: Agent | null = null
  const skillTool = o.skills
    ? makeSkillTool({
        skills: () => skills,
        projectDir: dir,
        sessionId: () => "test-session",
        loaded: new Set<string>(),
        prepare: skillPrepare({
          policy,
          localMaxTokens: config.skills.localMaxTokens,
          allow: config.skills.allow,
          localActive: () => agentRef?.session.id === "local",
          requestCloud: () => agentRef?.requestCloud(),
          active: skillsActive,
        }),
      })
    : null
  const tools = new ToolRegistry(skillTool ? [...(o.tools ?? ALL_TOOLS), skillTool] : o.tools)
  const events: AgentEvent[] = []
  const asks: PermissionRequest[] = []
  const signals: AbortSignal[] = []
  const verifyGuard = (v: NonNullable<typeof o.verify>) =>
    new VerifyGuard({
      project: dir,
      cwd: dir,
      config: () => "auto",
      which: () => null,
      detect: (file) => (file.endsWith(".ts") ? { label: v.label, argv: v.argv, cwd: dir, timeoutMs: v.timeoutMs ?? 30_000, rule: `verify:${v.argv.slice(0, 2).join(" ")}` } : null),
      ask: async (label, rule, cmd, toolId) => {
        const r: PermissionRequest = { id: toolId, tool: "verify", icon: "✓", summary: label, preview: { kind: "command", command: cmd.argv.join(" "), cwd: cmd.cwd }, rule }
        const signal = agentRef?.signal ?? new AbortController().signal
        asks.push(r)
        signals.push(signal)
        const a = o.answer ? await o.answer(r, signal) : "once"
        return a === "cancelled" ? null : a === "session" ? "session" : a === "once"
      },
      notice: (text) => events.push({ type: "notice", level: "warn", text }),
      emit: (e) => events.push(e),
      signal: () => agentRef?.signal ?? new AbortController().signal,
    })
  const formatGuard = (f: NonNullable<typeof o.format>) =>
    new FormatGuard({
      project: dir,
      cwd: dir,
      config: () => true,
      which: () => null,
      detect: (file) => (file.endsWith(".ts") ? { label: f.label, argv: f.argv, cwd: dir, timeoutMs: 30_000, rule: `format:${f.argv.slice(0, 2).join(" ")}`, perFile: true } : null),
      ask: async (label, rule, cmd, toolId) => {
        const r: PermissionRequest = { id: toolId, tool: "format", icon: "¶", summary: label, preview: { kind: "command", command: cmd.argv.join(" "), cwd: cmd.cwd }, rule }
        const signal = agentRef?.signal ?? new AbortController().signal
        asks.push(r)
        signals.push(signal)
        const a = o.answer ? await o.answer(r, signal) : "once"
        return a === "cancelled" ? null : a === "session" ? "session" : a === "once"
      },
      notice: (text) => events.push({ type: "notice", level: "warn", text }),
      emit: (e) => events.push(e),
      signal: () => agentRef?.signal ?? new AbortController().signal,
    })
  let snapshots: Snapshots | undefined
  if (o.snapshots) {
    const maxFileBytes = o.snapshots === true ? 10 << 20 : (o.snapshots.maxFileBytes ?? 10 << 20)
    const project = realpathSync(dir)
    const store = new SnapshotStore(join(tempDir(), "snap"), maxFileBytes, project)
    const tree = o.snapshots !== true && o.snapshots.tree === false ? null : new TreeSnapshotter({ project, gitDir: join(tempDir(), "git"), maxTreeFiles: 20000, maxTreeBytes: 200 << 20, home: "/nonexistent-home" })
    snapshots = { store, tree, recorder: new CheckpointRecorder(store), project }
  }
  const agent = new Agent({
    engine,
    tools,
    policy,
    config,
    cwd: dir,
    system: o.system ?? "You are chimp.",
    envNote: o.envNote,
    ask: async (r, signal) => {
      asks.push(r)
      signals.push(signal)
      return o.answer ? o.answer(r, signal) : "once"
    },
    emit: (e) => events.push(e),
    prefixCache: o.prefixCache,
    ...(snapshots ? { snapshots } : {}),
    ...(o.guards || o.verify || o.format ? { guards: [...(o.guards ? o.guards(dir) : []), ...(o.format ? [formatGuard(o.format)] : []), ...(o.verify ? [verifyGuard(o.verify)] : [])] } : {}),
    confirmHeavy: async () => (typeof o.heavyAnswer === "function" ? o.heavyAnswer() : (o.heavyAnswer ?? "load")),
    ...(o.hooks ? { hooks: () => o.hooks!, sessionId: () => "test-session" } : {}),
    ...(o.agentOptions ? o.agentOptions(dir) : {}),
  })
  agentRef = agent
  await agent.init()
  return {
    agent,
    policy,
    skillsActive,
    snapshots,
    engine,
    events,
    asks,
    signals,
    feeds,
    wireFeeds,
    dir,
    log,
    tools,
    dump: () => agent.engine.dump(),
    dumpIds: () => agent.engine.dumpIds(),
    template: () => renderConversation(agent.messages, tools.specs(), { addGenerationPrompt: false, think: agent.think }),
    wireTemplate: () => renderConversation(agent.messages, tools.specs(), { addGenerationPrompt: false, think: agent.think, wire }),
    wire,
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

export const IM_START = 151644
export const IM_END = 151645

/**
 * Invariante de la caché: `pos` es el largo de la caché y cada kvStart definido apunta a un <|im_start|>
 * (los mensajes por reconstruir no tienen kvStart). Con los ids reales de la caché (DUMPIDS del motor falso).
 */
export async function checkKv(agent: Agent): Promise<void> {
  const toks = await agent.engine.dumpIds()
  expect(agent.engine.pos).toBe(toks.length)
  agent.kvStart.forEach((k, i) => {
    if (k !== undefined) expect([i, toks[k]]).toEqual([i, IM_START])
  })
}

/**
 * Simula un Esc que llega durante un MFEED cuya carga (en forma llana) cumple `when` (una vez): llama a
 * interrupt() y el MFEED contesta ERR INT sin tocar la caché, como el motor real. Determinista.
 */
export function escOnFeed(r: AgentRig, when: (text: string) => boolean): void {
  const orig = r.engine.mfeed.bind(r.engine)
  let fired = false
  r.engine.mfeed = (text: string) => {
    if (!fired && when(text.replaceAll("\0", ""))) {
      fired = true
      r.agent.interrupt()
      return Promise.reject(new EngineError("INT", []))
    }
    return orig(text)
  }
}

/** Simula un Esc durante un MTOKENIZE cuyo texto (forma llana) cumple `when` (una vez): termina normal. */
export function escOnTokenize(r: AgentRig, when: (text: string) => boolean): void {
  const orig = r.engine.mtokenize.bind(r.engine)
  let fired = false
  r.engine.mtokenize = (text: string) => {
    if (!fired && when(text.replaceAll("\0", ""))) {
      fired = true
      r.agent.interrupt()
    }
    return orig(text)
  }
}
