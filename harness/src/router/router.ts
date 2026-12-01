// El ruteo de cada petición (spec SP5 §8.5, §8.6). Al empezar una tarea se toma la cadena de la clase y nivel y se elige el
// primer candidato; durante la tarea el modelo queda "pegado" mientras no falle. Cada fila de §8.6 es una rama de run().
// Las herramientas nunca se ejecutan aquí: un fallo a media respuesta solo descarta texto (la sesión manda
// assistant-discard) y se genera otra vez sobre la misma conversación.
//
// Invariantes:
// - Un fallo después de texto visible nunca se reintenta con el mismo modelo (el modelo se excluye de la petición).
// - Cada intento fallido cuenta una vez en la telemetría (recordFailure); un éxito, con recordSuccess. Las acciones
//   sobre el estado (cooldown, exhausted, disabled) las aplica RouterState.applyError.
// - Un 400 de historial ajeno se reintenta exactamente una vez, aplanado (la sesión lo arma con `flatten`).
// - Las esperas (cuota por minuto, limitador del cliente) pasan por `sleep` con la señal: Esc las corta y run() lanza
//   Interrupted. Nada de red ni de relojes reales aquí: todo llega en RouteDeps.
import type { AgentEvent } from "../agent/events"
import type { Chains } from "../config-sections"
import { Interrupted } from "../core/errors"
import type { ProviderSet } from "../providers/registry"
import { ProviderError, type ErrorClass, type GenRequest, type GenResult, type ModelProvider, type PrivacyLevel, type StreamEvent, type TaskClass } from "../providers/types"
import type { Limiter } from "./limiter"
import { candidates, type Candidate } from "./select"
import type { RouterState } from "./state"

export type { Candidate } from "./select"

/** A media tarea se espera (con cuenta regresiva) hasta esto; más, fallback. */
export const MID_TASK_MAX_WAIT_MS = 20_000
/** Cooldown de un modelo que se cortó después de mostrar texto (falla transitoria a media respuesta). */
export const CUT_COOLDOWN_MS = 30_000

export interface RouteDeps {
  set: Pick<ProviderSet, "get">
  state: RouterState
  limiter: Limiter
  level: () => PrivacyLevel
  chains: () => Chains
  /** true / false guardado / undefined sin preguntar (egress pregunta: no se salta). */
  consent: (p: string) => boolean | undefined
  localReady: () => boolean
  now: () => number
  sleep: (ms: number, signal: AbortSignal) => Promise<void>
  random: () => number
  maxAttempts: number
  maxWaitMs: number
  emit: (e: AgentEvent) => void
  /** ¿El modelo ve imágenes? (catálogo / ModelInfo): para los comodines "*vision" de las cadenas. */
  vision?: (provider: string, model: string) => boolean
  /** RPM conocido del proveedor (perfil): siembra el limitador de cada par la primera vez que se usa. */
  rpm?: (provider: string) => number | undefined
}

export type RouteResult = { kind: "ok"; result: GenResult; cand: Candidate } | { kind: "local" } | { kind: "none"; why: string } | { kind: "compact" }

/** Backoff exponencial con full jitter (base 1 s, tope 20 s). */
export const backoffMs = (attempt: number, random: () => number) => Math.round(random() * Math.min(20_000, 1000 * 2 ** attempt))

/** Un `sleep` real que termina antes si la señal se aborta (Esc). */
export function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve()
    const done = () => {
      clearTimeout(t)
      signal.removeEventListener("abort", done)
      resolve()
    }
    const t = setTimeout(done, ms)
    signal.addEventListener("abort", done, { once: true })
  })
}

export const label = (c: { provider: string; model: string }) => `${c.provider} · ${c.model}`

/** Qué hacer ante cada clase de error (los avisos de un modelo fijado con /model, que no tiene fallback). */
export function errorHint(c: ErrorClass, provider: string): string {
  switch (c.kind) {
    case "auth":
      return `the key was rejected; set it again with chimp --set-key ${provider}`
    case "payment":
      return "the account has no credit for this model"
    case "catalog":
      return "the provider does not know this model; check the name (/model shows the configured providers)"
    case "daily":
      return c.resetAt ? `daily quota used up until ${new Date(c.resetAt).toISOString().slice(0, 16).replace("T", " ")} UTC` : "daily quota used up"
    case "minute":
      return c.retryAfterMs !== undefined ? `rate limited; try again in ${Math.ceil(c.retryAfterMs / 1000)} s` : "rate limited; try again in a moment"
    case "size":
      return "the conversation is too long for this model; /compact or /clear"
    case "privacy":
      return "not allowed by the privacy settings"
    case "history":
      return "the provider rejected the conversation history"
    case "tool-call":
      return "the model wrote a malformed tool call"
    default:
      return "the request failed; try again"
  }
}

/** El motivo corto de un fallo, para los avisos de fallback ("nvidia · a busy → trying groq · b"). */
function shortWhy(c: ErrorClass): string {
  switch (c.kind) {
    case "minute":
      return "busy (rate limited)"
    case "daily":
      return "daily quota used up"
    case "size":
      return "request too large"
    case "auth":
      return "key rejected"
    case "payment":
      return "no credit"
    case "catalog":
      return "model not available"
    case "privacy":
      return "not allowed (privacy or consent)"
    case "tool-call":
      return "malformed tool call"
    case "history":
      return "rejected the history"
    default:
      return "not responding"
  }
}

const LOCAL_CAND: Candidate = { ref: "local", provider: "local", model: "qwen3-30b-a3b", local: true }

/** "p:modelo" → candidato (el proveedor llega hasta el primer ":"); "local" → el motor; null si no tiene esa forma. */
function candidateOf(ref: string): Candidate | null {
  if (ref === "local") return LOCAL_CAND
  const i = ref.indexOf(":")
  if (i <= 0 || i === ref.length - 1) return null
  return { ref, provider: ref.slice(0, i), model: ref.slice(i + 1), local: false }
}

export class Router {
  /** El modelo fijado con /model ("proveedor:modelo" o "local"); null = ruteo automático. */
  pin: string | null = null
  private stick: Candidate | null = null
  private klass: TaskClass = "heavy"
  private fresh = true

  constructor(private d: RouteDeps) {}

  get sticky(): Candidate | null {
    return this.stick
  }
  get cls(): TaskClass {
    return this.klass
  }
  /** El candidato del pin (null sin pin o con uno mal formado). */
  pinned(): Candidate | null {
    return this.pin === null ? null : candidateOf(this.pin)
  }
  /** El proveedor de un candidato (null: local, sin llave o apagado). */
  provider(id: string): ModelProvider | null {
    return id === "local" ? null : this.d.set.get(id)
  }
  /** Una tarea nueva (mensaje del usuario): sin modelo pegado. */
  startTask(cls: TaskClass): void {
    this.klass = cls
    this.stick = null
    this.fresh = true
  }
  /** fast → heavy (3 pasos de herramientas, 413, contexto que ya no cabe). */
  escalate(why: string): void {
    if (this.klass !== "fast") return
    this.klass = "heavy"
    this.stick = null
    this.d.emit({ type: "notice", level: "info", text: `Escalating to a heavy model (${why}).` })
  }

  private list(need: number, exclude: Set<string>): { ok: Candidate[]; why: string; tooSmall: boolean } {
    if (this.pin !== null) {
      const c = candidateOf(this.pin)
      if (!c) return { ok: [], why: `the pinned model "${this.pin}" is not a provider:model reference`, tooSmall: false }
      return { ok: exclude.has(c.ref) ? [] : [c], why: `pinned ${this.pin} failed`, tooSmall: false }
    }
    const r = candidates({
      cls: this.klass,
      level: this.d.level(),
      chains: this.d.chains(),
      state: this.d.state,
      hasKey: (p) => this.d.set.get(p) !== null,
      available: (p) => {
        const m = this.d.set.get(p)?.models() ?? []
        return m.length ? m.filter((x) => x.tools).map((x) => x.id) : null
      },
      dataPolicy: (p, m) => this.d.set.get(p)?.dataPolicy(m) ?? "trains",
      consent: this.d.consent,
      window: (ref) => {
        const c = candidateOf(ref)
        const p = c && !c.local ? this.d.set.get(c.provider) : null
        if (!c || !p) return 0
        const w = p.window(c.model)
        return Math.floor(Math.min(w.context, w.perRequest ?? Infinity) * 0.9)
      },
      need,
      localReady: this.d.localReady(),
      startOfTask: this.fresh,
      exclude,
      ...(this.d.vision ? { vision: this.d.vision } : {}),
    })
    const why = r.skipped
      .filter((s) => s.why !== "excluded for this request")
      .slice(0, 4)
      .map((s) => `${s.ref}: ${s.why}`)
      .join("; ")
    return { ok: r.ok, why: why || "no models configured for this class and privacy level", tooSmall: r.skipped.some((s) => s.why.startsWith("context too small")) }
  }

  /** Lo que falta esperar antes de mandarle una petición a este par: el limitador del cliente o su cooldown. */
  private waitOf(c: Candidate): number {
    if (c.local) return 0
    const rpm = this.d.rpm?.(c.provider)
    if (rpm) this.d.limiter.seed(c.ref, { rpm })
    const st = this.d.state.get(c.ref)
    const cool = st.kind === "cooldown" ? Math.max(0, st.until - this.d.now()) : 0
    return Math.max(this.d.limiter.waitMs(c.ref), cool)
  }

  async run(build: (c: Candidate, o: { flatten: boolean }) => GenRequest, need: number, onEvent: (e: StreamEvent) => void, signal: AbortSignal): Promise<RouteResult> {
    const t0 = this.d.now()
    const exclude = new Set<string>()
    const retried = new Map<string, number>()
    let flatten = false
    let lastFail: { c: Candidate; why: string; err?: ProviderError; told?: boolean } | null = null
    let sizeFail = false
    let attempts = 0
    let announced: string | null = null
    const budget = () => this.d.maxWaitMs - (this.d.now() - t0)
    for (;;) {
      if (signal.aborted) throw new Interrupted()
      if (attempts >= this.d.maxAttempts || budget() < 0) break
      const { ok, why, tooSmall } = this.list(need, exclude)
      // el pegado sigue si sigue siendo candidato (el nivel o el consentimiento pudieron cambiar entre pasos)
      let cand: Candidate | undefined
      let wait = 0
      const st = this.stick ? ok.find((c) => c.ref === this.stick!.ref) : undefined
      if (st) {
        wait = this.waitOf(st)
        if (wait > MID_TASK_MAX_WAIT_MS || wait > budget()) {
          exclude.add(st.ref)
          this.stick = null
          lastFail = { c: st, why: `busy for ${Math.ceil(wait / 1000)} s` }
          continue
        }
        cand = st
      } else {
        // primero uno de la nube que no tenga que esperar; si todos esperan, el de menor espera (≤ 20 s); el motor local
        // solo cuando no queda ninguno de la nube (es lento: mejor 2 s de espera que minutos de CPU)
        cand = ok.find((c) => !c.local && this.waitOf(c) === 0)
        if (!cand) {
          const best = ok
            .filter((c) => !c.local)
            .map((c) => ({ c, w: this.waitOf(c) }))
            .sort((a, b) => a.w - b.w)[0]
          if (best && best.w <= MID_TASK_MAX_WAIT_MS && best.w <= budget()) {
            cand = best.c
            wait = best.w
          } else {
            cand = ok.find((c) => c.local)
            if (!cand && best) return this.noneOrLocal(`${label(best.c)}: busy for ${Math.ceil(best.w / 1000)} s`, lastFail)
          }
        }
      }
      if (!cand) {
        if (sizeFail || tooSmall) return { kind: "compact" }
        return this.noneOrLocal(why, lastFail)
      }
      if (cand.local) {
        this.stick = cand
        return { kind: "local" }
      }
      const p = this.d.set.get(cand.provider)
      if (!p) {
        exclude.add(cand.ref)
        lastFail = { c: cand, why: "no key or provider disabled" }
        continue
      }
      if (cand.ref !== this.stick?.ref && cand.ref !== announced) {
        announced = cand.ref
        const reason = lastFail ? `${label(lastFail.c)}: ${lastFail.why}` : this.pin !== null ? "pinned with /model" : `${this.klass}, first available`
        this.d.emit({ type: "route", provider: cand.provider, model: cand.model, reason, class: this.klass })
        if (lastFail && !lastFail.told) this.d.emit({ type: "notice", level: "info", text: `${label(lastFail.c)} ${lastFail.why} → trying ${label(cand)}.` })
      }
      if (wait > 0) await this.waitWithCountdown(cand, wait, signal)
      this.d.limiter.take(cand.ref)
      attempts++
      try {
        const result = await p.generate(build(cand, { flatten }), onEvent, signal)
        if (result.headers) this.d.limiter.adjust(cand.ref, result.headers)
        if (result.finish !== "interrupted")
          this.d.state.recordSuccess(cand.ref, { ttftMs: result.ttftMs, ms: result.ms, completion: result.usage?.completion ?? 0, prompt: result.usage?.prompt ?? 0 })
        this.stick = cand
        this.fresh = false
        return { kind: "ok", result, cand }
      } catch (e) {
        if (signal.aborted) throw new Interrupted()
        if (!(e instanceof ProviderError)) throw e
        this.d.state.recordFailure(cand.ref)
        const n = retried.get(cand.ref) ?? 0
        const cls = e.cls
        if (e.visible) {
          // falla a media respuesta después de texto visible: la sesión descarta lo mostrado; sigue el siguiente
          this.d.state.applyError(cand.ref, cand.provider, cls.kind === "transient" ? { kind: "minute", retryAfterMs: CUT_COOLDOWN_MS } : cls)
          exclude.add(cand.ref)
          this.stick = null
          const next = this.list(need, exclude).ok[0]
          this.d.emit({ type: "notice", level: "warn", text: `${label(cand)} stopped; ${next ? label(next) : "nothing else"} continues.` })
          lastFail = { c: cand, why: "stopped mid-answer", err: e, told: true }
          continue
        }
        if (cls.kind === "minute" && !this.fresh && n === 0 && (cls.retryAfterMs ?? 0) <= MID_TASK_MAX_WAIT_MS) {
          const ms = (cls.retryAfterMs ?? 2000) + Math.round(backoffMs(0, this.d.random) / 4)
          if (ms <= budget()) {
            retried.set(cand.ref, 1)
            await this.waitWithCountdown(cand, ms, signal)
            continue
          }
        }
        if (cls.kind === "transient" && n < 2) {
          retried.set(cand.ref, n + 1)
          await this.d.sleep(backoffMs(n, this.d.random), signal)
          if (signal.aborted) throw new Interrupted()
          continue
        }
        if ((cls.kind === "tool-call" || cls.kind === "history") && n === 0) {
          retried.set(cand.ref, 1)
          if (cls.kind === "history") flatten = true
          continue
        }
        if (cls.kind === "size") {
          this.d.state.capWindow(cand.ref, need)
          exclude.add(cand.ref)
          sizeFail = true
          this.escalate("the request was too large")
        } else {
          const s = this.d.state.applyError(cand.ref, cand.provider, cls)
          exclude.add(cand.ref)
          if (s.kind === "disabled") this.d.emit({ type: "notice", level: "warn", text: `${label(cand)}: ${errorHint(cls, cand.provider)}; skipped for this session.` })
        }
        this.stick = null
        lastFail = { c: cand, why: shortWhy(cls), err: e, told: false }
      }
    }
    return this.noneOrLocal("too many attempts or waited too long", lastFail)
  }

  private async waitWithCountdown(c: Candidate, ms: number, signal: AbortSignal) {
    this.d.emit({ type: "notice", level: "info", text: `${label(c)} is busy; waiting ${Math.ceil(ms / 1000)} s.` })
    this.d.emit({ type: "provider-wait", provider: c.provider, model: c.model, untilMs: this.d.now() + ms })
    try {
      await this.d.sleep(ms, signal)
    } finally {
      this.d.emit({ type: "provider-wait", provider: c.provider, model: c.model, untilMs: 0 })
    }
    if (signal.aborted) throw new Interrupted()
  }

  private noneOrLocal(why: string, last: { c: Candidate; err?: ProviderError } | null): RouteResult {
    if (this.pin === null && this.d.level() !== "local" && this.d.localReady()) return { kind: "local" }
    if (this.pin !== null && last?.err) {
      // un modelo fijado no tiene fallback: el error y qué hacer (sin la llave: los mensajes de ProviderError no la llevan)
      const e = last.err
      const where = e.message.startsWith(`${last.c.provider} `) ? e.message : `${label(last.c)}: ${e.message}`
      return { kind: "none", why: `${where} (${errorHint(e.cls, last.c.provider)}). /model auto lets chimp choose another model; /model local uses the local engine.` }
    }
    return {
      kind: "none",
      why: `No model is available right now (${why}). /model local loads the local engine (it takes minutes), or try again later.`,
    }
  }
}
