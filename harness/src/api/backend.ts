// Lo que contesta en `chimp serve-api` (spec SP9 §3): el ruteo de chimp (chimp/auto, chimp/fast, chimp/vision) y, con
// --local, el motor local (chimp/local); y el arranque del subcomando (sin TUI y sin el motor salvo --local).
//
// Invariantes:
// - Un Router por petición sobre dependencias compartidas (estado, limitador): las peticiones en paralelo no se pisan el
//   modelo pegado ni la clase. Su estado va a router-api.json (no al router.json de la TUI, que lo reescribiría).
// - Fallback solo antes del primer token: en cuanto el modelo mandó algo, otro intento (otro modelo o el mismo) se corta
//   con un error a media respuesta en lugar de empezar otra respuesta encima.
// - Privacidad sin preguntas: el servidor atiende a cualquier cliente en cualquier carpeta, así que el nivel es el MÁS
//   estricto de privacy.default ("ask" sin elegir = local) y de todos los de privacy.projects (--privacy solo endurece);
//   la carpeta desde la que se lanzó no cuenta. Solo los consentimientos guardados: un proveedor sin consentimiento
//   guardado no se usa. Nunca hay proveedores de OpenCode Zen aquí (no son proveedores de chimp).
// - Los modelos publicados no dependen del estado del ruteo: con todos los de una clase sin cuota o en cooldown, el id
//   sigue en /v1/models y la petición contesta 429 con Retry-After (o 503), nunca 404.
// - El motor local es uno solo: sus peticiones van en fila. Cada una empieza de cero (RESET) con la conversación entera.
import { dirname, join } from "node:path"
import { parseAssistantTokens } from "../agent/parse"
import { MARK, renderConversation, SPECIAL_TEXTS } from "../agent/template"
import { Catalog, catalogCacheDir } from "../catalog/models-dev"
import { configPath, dataDir, type ChimpConfig } from "../config"
import type { Msg, Usage } from "../core/conversation"
import { Interrupted } from "../core/errors"
import { EngineClient, EngineError } from "../engine/client"
import { imagesDir, storeImage, withImageMarkers } from "../images"
import { createEgress } from "../net/egress"
import { ConsentStore, consentPath, harden } from "../privacy"
import { CLOUD_MIN_OUTPUT_TOKENS } from "../providers/cloud"
import { effectiveWindow } from "../providers/estimate"
import { SAMPLING } from "../providers/local"
import type { OpenAICompatProvider } from "../providers/openai-compat"
import { profilesFor, ProviderSet } from "../providers/registry"
import { ProviderError, type GenFinish, type GenRequest, type ModelProvider, type PrivacyLevel, type StreamEvent, type TaskClass } from "../providers/types"
import { FAST_MAX_OUTPUT_TOKENS } from "../router/classify"
import { Limiter } from "../router/limiter"
import { abortableSleep, label, Router, type Candidate, type RouteDeps } from "../router/router"
import { expandChain } from "../router/select"
import { RouterState } from "../router/state"
import { redactSecrets, type Secrets } from "../secrets"
import { ApiFailure, loadOrCreateApiKey, startApiServer, type ApiBackend, type ApiModel, type ApiOutcome, type ApiServer } from "./server"
import type { ChatRequest } from "./translate"

/** Los modelos del ruteo y su clase. */
export const ROUTED_MODELS: Record<string, TaskClass> = { auto: "heavy", fast: "fast", vision: "vision" }
/** Segundos de Retry-After de un 503 (todos los modelos ocupados o caídos) y de un 429 sin espera conocida. */
export const RETRY_AFTER_S = 10
/** Tope del Retry-After de una cuota diaria agotada (opencode reintenta; no tiene sentido decirle que espere un día). */
export const MAX_RETRY_AFTER_S = 3600

/** Otro intento después de que el modelo ya mandó algo: no se hace (fallback solo antes del primer token). */
class MidStream extends Error {}

/** Tokens estimados de una petición (sin la salida): ≈ 3 caracteres por token y 1,600 por imagen, con margen. */
export function estimateRequest(req: ChatRequest): number {
  const images = req.messages.reduce((n, m) => n + ("parts" in m && m.parts ? m.parts.filter((p) => p.type === "image").length : 0), 0)
  const chars = req.system.length + JSON.stringify(req.messages).length + JSON.stringify(req.tools).length
  return Math.ceil((chars / 3) * 1.12) + images * 1600
}

/** El fallo para el cliente cuando ningún modelo contestó antes del primer token. */
function failureOf(last: ProviderError | undefined, why: string, now: number): ApiFailure {
  const cls = last?.cls
  if (cls?.kind === "minute") return new ApiFailure(429, why, { retryAfterS: Math.max(1, Math.ceil((cls.retryAfterMs ?? RETRY_AFTER_S * 1000) / 1000)) })
  if (cls?.kind === "daily") return new ApiFailure(429, why, { retryAfterS: Math.min(MAX_RETRY_AFTER_S, Math.max(1, Math.ceil(((cls.resetAt ?? now + RETRY_AFTER_S * 1000) - now) / 1000))) })
  if (cls?.kind === "size") return new ApiFailure(400, why, { code: "context_length_exceeded" })
  return new ApiFailure(503, why, { retryAfterS: RETRY_AFTER_S })
}

export interface RouterBackendOptions {
  /** Las dependencias del ruteo sin `emit` (cada petición pone el suyo). `localReady` se ignora: el motor local es chimp/local. */
  deps: Omit<RouteDeps, "emit">
  config: Pick<ChimpConfig, "think" | "maxTokensPerTurn" | "routing">
  log?: (line: string) => void
}

/** chimp/auto, chimp/fast y chimp/vision: el ruteo de chimp con sus modelos gratis de la nube y fallback. */
export class RouterBackend implements ApiBackend {
  constructor(private o: RouterBackendOptions) {}

  private router(emit: RouteDeps["emit"], set: RouteDeps["set"] = this.o.deps.set): Router {
    return new Router({ ...this.o.deps, set, localReady: () => false, emit })
  }

  /**
   * Las clases con algún modelo con llave que el nivel permita (Router.hasAllowed; chimp/vision, uno que vea) y cuyo
   * proveedor tenga el consentimiento guardado, con la ventana real del primero de su cadena. Sin estado: una cuota agotada, un cooldown o un modelo deshabilitado no quitan
   * el id (si no, el cliente vería un 404 de un modelo que en un rato vuelve); eso lo contesta complete() con 429 o 503.
   */
  models(): ApiModel[] {
    const out: ApiModel[] = []
    for (const [id, cls] of Object.entries(ROUTED_MODELS)) {
      if (!this.router(() => {}).hasAllowed(cls)) continue
      // el primero de la cadena con un estado vacío y SOLO con el consentimiento guardado: un id cuyos modelos no tienen
      // consentimiento contestaría siempre 503 (complete() nunca los usa), así que no se publica
      const r = new Router({ ...this.o.deps, state: new RouterState({ path: null, now: this.o.deps.now }), localReady: () => false, emit: () => {} })
      r.startTask(cls)
      const c: Candidate | null = r.first()
      const p = c ? this.o.deps.set.get(c.provider) : null
      if (!c || !p) continue
      const w = p.window(c.model)
      // una salida máxima desconocida (0: proveedores propios, gemini) no se publica como 0 (chimp --setup-opencode
      // descartaría el modelo) ni como el tope entero del ruteo (opencode reserva la salida dentro de la ventana: con
      // salida = ventana compactaría siempre): un cuarto de la ventana, entre CLOUD_MIN_OUTPUT_TOKENS y el tope
      const cap = this.o.config.routing.cloudMaxTokens
      const maxOutput = w.maxOutput > 0 ? Math.min(w.maxOutput, cap) : Math.min(cap, Math.max(CLOUD_MIN_OUTPUT_TOKENS, Math.floor(w.context / 4)))
      out.push({ id, context: w.context, maxOutput, tools: cls !== "vision", vision: p.sees?.(c.model) === true })
    }
    return out
  }

  /** Segundos hasta que vuelve el primero de la clase que está sin cuota o en cooldown; undefined si ninguno lo está. */
  private quotaWaitS(cls: TaskClass): number | undefined {
    const d = this.o.deps
    const now = d.now()
    let min = Infinity
    for (const ref of expandChain(cls, d.level(), d.chains())) {
      const i = ref.indexOf(":")
      if (i <= 0) continue
      const provider = ref.slice(0, i)
      const p = d.set.get(provider)
      if (!p) continue
      // un comodín ("groq:*") son los modelos de la lista del proveedor
      const refs = ref.slice(i + 1).startsWith("*") ? p.models().map((m) => `${provider}:${m.id}`) : [ref]
      for (const r of refs) {
        const st = d.state.get(r)
        if (st.kind === "cooldown" || st.kind === "exhausted") min = Math.min(min, st.until - now)
      }
    }
    return Number.isFinite(min) ? Math.min(MAX_RETRY_AFTER_S, Math.max(1, Math.ceil(min / 1000))) : undefined
  }

  /** La salida con la que cuenta el ruteo (como CloudSession.maxTokensFor): la de la clase, o menos si se pidió menos. Un
   * max_tokens pedido más grande es un tope, no un requisito (opencode manda el límite de salida del modelo entero). */
  private baseTokens(req: ChatRequest, cls: TaskClass): number {
    const base = cls === "fast" ? Math.min(FAST_MAX_OUTPUT_TOKENS, this.o.config.maxTokensPerTurn) : this.o.config.maxTokensPerTurn
    return Math.min(base, req.maxTokens ?? base)
  }

  /**
   * max_tokens de la petición a `c` con un prompt de `prompt` tokens (como CloudSession.maxTokensAt): mín(salida máxima
   * del modelo, routing.cloudMaxTokens, lo pedido), nunca menos que la base de la clase, recortado a la ventana libre con
   * piso de 4,096.
   */
  private maxTokens(req: ChatRequest, cls: TaskClass, c: Candidate, prompt: number): number {
    const base = this.baseTokens(req, cls)
    const p = this.o.deps.set.get(c.provider)
    if (!p || cls === "fast") return base
    const w = p.window(c.model)
    const cap = Math.min(this.o.config.routing.cloudMaxTokens, req.maxTokens ?? Infinity)
    const budget = Math.max(base, w.maxOutput > 0 ? Math.min(w.maxOutput, cap) : cap)
    const free = effectiveWindow({ context: w.context, ...(w.perRequest !== undefined ? { perRequest: w.perRequest } : {}), compactAt: this.o.config.routing.cloudCompactAtTokens }) - prompt
    return Math.min(budget, Math.max(Math.min(base, CLOUD_MIN_OUTPUT_TOKENS), free))
  }

  async complete(req: ChatRequest, onEvent: (e: StreamEvent) => boolean, signal: AbortSignal, onRoute?: (ref: string) => void): Promise<ApiOutcome> {
    const cls = Object.hasOwn(ROUTED_MODELS, req.model) ? ROUTED_MODELS[req.model] : undefined
    if (!cls) throw new ApiFailure(404, `unknown model "chimp/${req.model}"`, { code: "model_not_found" })
    // el último error de un proveedor (para el status de la respuesta): cada proveedor va envuelto
    let last: ProviderError | undefined
    const wrapped = new Map<string, OpenAICompatProvider>()
    const set: RouteDeps["set"] = {
      get: (id) => {
        const p = this.o.deps.set.get(id)
        if (!p) return null
        let w = wrapped.get(id)
        if (!w) {
          w = new Proxy(p, {
            get(t, k) {
              if (k === "generate")
                return async (...a: Parameters<ModelProvider["generate"]>) => {
                  try {
                    return await t.generate(...a)
                  } catch (e) {
                    if (e instanceof ProviderError) last = e
                    throw e
                  }
                }
              const v: unknown = Reflect.get(t, k, t)
              return typeof v === "function" ? v.bind(t) : v
            },
          })
          wrapped.set(id, w)
        }
        return w
      },
    }
    let route: string | undefined
    const router = this.router((e) => {
      if (e.type === "route") {
        route = `${e.provider}:${e.model}`
        onRoute?.(route)
      } else if (e.type === "notice") this.o.log?.(`serve-api: chimp/${req.model}: ${e.text}`)
    }, set)
    router.startTask(cls)
    let started = false
    const conv = { messages: [{ role: "system", content: "" } as Msg, ...req.messages] }
    const think = req.think ?? this.o.config.think
    const prompt = estimateRequest(req)
    const build = (c: Candidate, f: { flatten: boolean }): GenRequest => {
      if (started) throw new MidStream()
      return { conv, model: c.model, tools: req.tools, maxTokens: this.maxTokens(req, cls, c, prompt), think, class: cls, system: req.system, ...(f.flatten ? { flatten: true } : {}) }
    }
    const need = prompt + this.baseTokens(req, cls)
    const mid = () => new ApiFailure(503, `${route ? label({ provider: route.slice(0, route.indexOf(":")), model: route.slice(route.indexOf(":") + 1) }) : "the model"} stopped mid-answer${last ? ` (${last.message})` : ""}; try again`)
    let r
    try {
      r = await router.run(
        build,
        need,
        (e) => {
          if (e.type === "visible") return
          // empezó solo si al cliente le salió algo (una llamada sin nombre todavía no sale: el fallback sigue posible)
          if (onEvent(e)) started = true
        },
        signal,
      )
    } catch (e) {
      if (e instanceof MidStream) throw mid()
      if (e instanceof Interrupted || signal.aborted) throw new ApiFailure(499, "the client closed the request")
      throw e
    }
    if (r.kind === "ok") {
      if (r.result.finish === "interrupted") throw new ApiFailure(499, "the client closed the request")
      return { finish: r.result.finish, ...(r.result.usage ? { usage: r.result.usage } : {}), route: r.cand.ref }
    }
    if (started) throw mid()
    if (r.kind === "compact")
      throw new ApiFailure(400, `the conversation is too long for every model of chimp/${req.model} (about ${need} tokens with the output); compact it`, { code: "context_length_exceeded" })
    // "none" (o "local", que aquí no se usa): ninguno contestó antes del primer token
    const why = r.kind === "none" ? r.why : "no cloud model is available right now"
    // ninguno se probó porque todos esperan cuota o cooldown: 429 con lo que falta para el primero que vuelve
    const wait = last ? undefined : this.quotaWaitS(cls)
    if (wait !== undefined) throw new ApiFailure(429, why, { retryAfterS: wait })
    throw failureOf(last, why, this.o.deps.now())
  }
}

/** chimp/local: el motor local (solo con --local). Las peticiones van en fila; cada una relee la conversación entera. */
export class LocalBackend implements ApiBackend {
  private chain: Promise<unknown> = Promise.resolve()
  private specialIds = new Set<number>()
  private wire = new Set<string>()
  private eos: number[] = []

  private constructor(
    private eng: EngineClient,
    private o: { maxTokens: number; think: boolean },
  ) {}

  /** Con el motor ya listo (READY): lee sus especiales (como la sesión local, providers/local.ts loadSpecials). */
  static async create(eng: EngineClient, o: { maxTokens: number; think: boolean }): Promise<LocalBackend> {
    const b = new LocalBackend(eng, o)
    const ids = new Map<string, number>()
    const all = await eng.mtokenize(SPECIAL_TEXTS.map((s) => MARK + s).join(""))
    if (all.length === SPECIAL_TEXTS.length) SPECIAL_TEXTS.forEach((s, i) => ids.set(s, all[i]!))
    else
      for (const s of SPECIAL_TEXTS) {
        const t = await eng.mtokenize(MARK + s)
        if (t.length === 1) ids.set(s, t[0]!)
      }
    for (const [s, id] of ids) {
      b.specialIds.add(id)
      b.wire.add(s)
      eng.specialText.set(id, s)
    }
    b.eos = ["<|im_end|>", "<|endoftext|>"].map((s) => ids.get(s)).filter((x): x is number => x !== undefined)
    return b
  }

  models(): ApiModel[] {
    return [{ id: "local", context: this.eng.ready.ctx, maxOutput: this.o.maxTokens, tools: true, vision: false }]
  }

  complete(req: ChatRequest, onEvent: (e: StreamEvent) => boolean, signal: AbortSignal, onRoute?: (ref: string) => void): Promise<ApiOutcome> {
    const p = this.chain.then(() => this.run(req, onEvent, signal, onRoute))
    this.chain = p.catch(() => undefined)
    return p
  }

  private async run(req: ChatRequest, onEvent: (e: StreamEvent) => boolean, signal: AbortSignal, onRoute?: (ref: string) => void): Promise<ApiOutcome> {
    if (signal.aborted) throw new ApiFailure(499, "the client closed the request")
    if (!this.eng.alive) throw new ApiFailure(503, "the local engine is not running; restart chimp serve-api --local")
    onRoute?.("local")
    const think = req.think ?? this.o.think
    // el motor no ve imágenes: van como marcador de texto
    const msgs: Msg[] = [{ role: "system", content: req.system }, ...req.messages.map((m): Msg => (m.role === "user" && m.parts ? { role: "user", content: withImageMarkers(m.content, m.parts) } : m))]
    const prompt = renderConversation(msgs, req.tools, { addGenerationPrompt: true, think, wire: this.wire })
    const ctx = this.eng.ready.ctx
    let fed: number
    try {
      await this.eng.reset()
      fed = (await this.eng.mfeed(prompt)).tokens
    } catch (e) {
      if (e instanceof EngineError && e.code === "CTX") throw new ApiFailure(400, `the conversation does not fit the local engine's context (${ctx} tokens); compact it`, { code: "context_length_exceeded" })
      throw e
    }
    const max = Math.min(req.maxTokens ?? this.o.maxTokens, ctx - this.eng.pos)
    if (max <= 0) throw new ApiFailure(400, `the conversation fills the local engine's context (${ctx} tokens); compact it`, { code: "context_length_exceeded" })
    const s = think ? SAMPLING.think : SAMPLING.noThink
    const onAbort = () => this.eng.interrupt()
    signal.addEventListener("abort", onAbort, { once: true })
    let r
    try {
      r = await this.eng.gen({ max, temp: s.temp, topP: s.topP, seed: 0, stop: this.eos })
    } finally {
      signal.removeEventListener("abort", onAbort)
    }
    if (r.reason === "int" || signal.aborted) throw new ApiFailure(499, "the client closed the request")
    const p = parseAssistantTokens(r.ids, r.pieces, think, this.specialIds)
    if (p.reasoning) onEvent({ type: "reasoning", text: p.reasoning })
    // una llamada que no se pudo leer va como texto (sin nombre no hay llamada que devolver)
    const bad = p.calls.filter((c) => !c.ok).map((c) => `[invalid tool call] ${c.raw}`)
    const content = [p.content, ...bad].filter((x) => x !== "").join("\n")
    if (content) onEvent({ type: "content", text: content })
    let i = 0
    for (const c of p.calls) if (c.ok) onEvent({ type: "call-delta", index: i++, name: c.name, args: c.rawArguments ?? JSON.stringify(c.arguments) })
    const finish: GenFinish = r.reason === "limit" || r.reason === "ctx" ? "length" : i > 0 ? "tool_calls" : "stop"
    const usage: Usage = { prompt: fed, completion: r.tokens }
    return { finish, usage, route: "local" }
  }
}

/** Las dependencias del ruteo de serve-api: consentimiento solo el guardado (sin respuesta = no), nivel fijo del arranque. */
export function apiRouteDeps(o: { set: RouteDeps["set"]; config: ChimpConfig; level: PrivacyLevel; consent: ConsentStore; statePath: string | null; vision?: RouteDeps["vision"] }): Omit<RouteDeps, "emit"> {
  const profiles = profilesFor(o.config)
  return {
    set: o.set,
    state: new RouterState({ path: o.statePath, now: Date.now }),
    limiter: new Limiter(Date.now),
    level: () => o.level,
    chains: () => o.config.routing.chains,
    // sin preguntas: un proveedor sin consentimiento guardado se salta (false), no espera un diálogo que nunca sale
    consent: (p) => o.consent.get(p) === true,
    localReady: () => false,
    now: Date.now,
    sleep: abortableSleep,
    random: Math.random,
    maxAttempts: o.config.routing.maxAttempts,
    maxWaitMs: o.config.routing.maxWaitMs,
    ...(o.vision ? { vision: o.vision } : {}),
    rpm: (p) => (Object.hasOwn(profiles, p) ? profiles[p]!.limits.rpm : undefined),
    compactAt: () => o.config.routing.cloudCompactAtTokens,
  }
}

/**
 * El nivel de privacidad de serve-api: el MÁS estricto de privacy.default ("ask" sin elegir es local, como --doctor) y
 * de todos los niveles de privacy.projects, porque el servidor atiende a cualquier cliente en cualquier carpeta (no
 * sabe en cuál trabaja). `flag` (--privacy) solo endurece: uno más abierto no cambia nada.
 */
export function serveApiPrivacy(cfg: ChimpConfig["privacy"], flag?: PrivacyLevel): { level: PrivacyLevel; why: string } {
  const base: PrivacyLevel = cfg.default === "ask" ? "local" : cfg.default
  let level = base
  for (const l of Object.values(cfg.projects)) level = harden(level, l)
  const n = Object.keys(cfg.projects).length
  const parts = [`the strictest of privacy.default ("${cfg.default}"${cfg.default === "ask" ? " = local until chosen in chimp" : ""})${n ? ` and ${n} privacy.projects level${n === 1 ? "" : "s"}` : ""}`]
  if (flag !== undefined) {
    const h = harden(level, flag)
    parts.push(h === level && flag !== level ? `--privacy ${flag} cannot loosen it` : `--privacy ${flag}`)
    level = h
  }
  return { level, why: parts.join("; ") }
}

export interface ServeApiOptions {
  config: ChimpConfig
  secrets: Secrets
  harness: string
  host: string
  port: number
  /** --privacy: solo endurece el nivel (serveApiPrivacy). */
  privacy?: PrivacyLevel
  /** --local: el comando del motor (y su carpeta y espera del READY); sin esto no se carga. */
  engine?: { command: string[]; cwd: string; timeoutMs: number }
  /** SIGINT/SIGTERM durante el arranque: corta la carga del motor y no se pone a escuchar (rechaza). */
  signal?: AbortSignal
  /** Una línea por petición o error; llega ya redactada (redactSecrets con las llaves cargadas y la de la API). */
  log: (line: string) => void
  /** Mensajes para el usuario (stderr). */
  say: (line: string) => void
}

/** `chimp serve-api`: arma proveedores, ruteo y (con --local) el motor, y escucha. Devuelve el servidor y cómo apagarlo. */
export async function runServeApi(o: ServeApiOptions): Promise<{ server: ApiServer; stop: () => Promise<void> }> {
  const { config, secrets } = o
  const stopped = () => {
    if (o.signal?.aborted) throw new Error("chimp serve-api: stopped while starting")
  }
  stopped()
  const privacy = serveApiPrivacy(config.privacy, o.privacy)
  const level = privacy.level
  const consent = new ConsentStore(consentPath())
  const key = loadOrCreateApiKey(join(dirname(configPath()), "api-key"))
  const secretValues = () => [...secrets.values(), key.key]
  const log = (line: string) => o.log(redactSecrets(line, secretValues()).text)
  const egress = createEgress({ level: () => level, consent: async (p) => consent.get(p) === true, secretValues, webInLocal: false })
  const catalog = new Catalog({ bundledPath: join(o.harness, "assets", "models.json"), cachePath: join(catalogCacheDir(), "models-dev.json"), egress, level: () => level })
  catalog.load()
  void catalog.refresh()
  const set = new ProviderSet({ secrets, egress, level: () => level, catalog, config, log, modelsCacheDir: catalogCacheDir() })
  // las listas /models (comodines de las cadenas y el filtro por herramientas), antes de escuchar; caché de 6 h
  if (level !== "local")
    await Promise.allSettled(
      set.enabledIds().flatMap((id) => {
        const p = set.get(id)
        return p && consent.get(id) === true && !p.models().length ? [p.loadModels().catch((e: unknown) => log(`models: ${id}: ${e instanceof Error ? e.message : String(e)}`))] : []
      }),
    )
  stopped()
  const deps = apiRouteDeps({
    set,
    config,
    level,
    consent,
    statePath: join(dataDir(), "router-api.json"),
    vision: (p, m) => set.get(p)?.models().find((x) => x.id === m)?.vision ?? catalog.info(p, m)?.vision === true,
  })
  const backends: ApiBackend[] = [new RouterBackend({ deps, config, log })]
  let engine: EngineClient | undefined
  if (o.engine) {
    o.say("chimp serve-api: loading the local engine (chimp/local)…")
    engine = await EngineClient.start({ command: o.engine.command, cwd: o.engine.cwd, timeoutMs: o.engine.timeoutMs, ...(o.signal ? { signal: o.signal } : {}) })
    try {
      stopped()
      backends.push(await LocalBackend.create(engine, { maxTokens: config.maxTokensPerTurn, think: config.think }))
      stopped()
    } catch (e) {
      await engine.quit().catch(() => undefined)
      throw e
    }
  }
  const server = startApiServer({ host: o.host, port: o.port, key: key.key, backends, saveImage: (b) => storeImage(b, imagesDir()), log, secretValues: () => secrets.values() })
  const names = backends.flatMap((b) => b.models().map((m) => `chimp/${m.id}`))
  o.say(`chimp serve-api: listening on ${server.url} (OpenAI-compatible)`)
  o.say(`  key       ${join(dirname(configPath()), "api-key")}${key.created ? " (new)" : ""} · Authorization: Bearer <key>`)
  o.say(`  privacy   ${level} (${privacy.why}) · applies to every client, whatever folder it works in · only providers with saved consent`)
  o.say(`  models    ${names.length ? names.join(", ") : `none (no cloud provider with a key and saved consent at the ${level} level${level === "local" ? ': set privacy.default to "no-train" or "any" and no privacy.projects entry to "local"' : ": chimp --consent all|PROVIDER"}; --local adds chimp/local)`}`)
  return {
    server,
    stop: async () => {
      server.stop()
      await engine?.quit().catch(() => undefined)
    },
  }
}
