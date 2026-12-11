// El ruteo de cada petición (spec SP5 §8.5, §8.6). Al empezar una tarea se toma la cadena de la clase y nivel y se elige el
// primer candidato; durante la tarea el modelo queda "pegado" mientras no falle. Cada fila de §8.6 es una rama de run().
// Las herramientas nunca se ejecutan aquí: un fallo a media respuesta solo descarta texto (la sesión manda
// assistant-discard) y se genera otra vez sobre la misma conversación.
//
// Invariantes:
// - Un fallo después de texto visible nunca se reintenta con el mismo modelo (el modelo se excluye de la petición).
// - Cada intento fallido cuenta una vez en la telemetría (recordFailure); un éxito, con recordSuccess. Las acciones
//   sobre el estado (cooldown, exhausted, disabled) las aplica RouterState.applyError.
// - Los reintentos se cuentan por modelo y por clase de error: un transitorio no gasta el reintento aplanado de un 400
//   de historial ajeno, que se hace exactamente una vez (la sesión lo arma con `flatten`).
// - Las esperas (cuota por minuto, limitador del cliente, backoff) pasan por `sleep` con la señal: Esc las corta y run()
//   lanza Interrupted. `maxWaitMs` cuenta solo esas esperas: ni el tiempo de generar ni el del diálogo de consentimiento.
// - Un cambio de modelo da un solo aviso, cuando el siguiente modelo de verdad se va a probar (después de decidir su
//   espera), y nombra a ese modelo. Nada de red ni de relojes reales aquí: todo llega en RouteDeps.
import type { AgentEvent } from "../agent/events"
import type { Chains } from "../config-sections"
import { Interrupted } from "../core/errors"
import { effectiveWindow } from "../providers/estimate"
import type { ProviderSet } from "../providers/registry"
import { levelAllows, ProviderError, type ErrorClass, type GenRequest, type GenResult, type ModelProvider, type PrivacyLevel, type StreamEvent, type TaskClass } from "../providers/types"
import type { Limiter } from "./limiter"
import { candidates, expandChain, type Candidate } from "./select"
import type { RouterState } from "./state"

export type { Candidate } from "./select"

/** A media tarea se espera (con cuenta regresiva) hasta esto; más, fallback. */
export const MID_TASK_MAX_WAIT_MS = 20_000
/** Cooldown de un modelo que se cortó después de mostrar texto (falla transitoria a media respuesta). */
export const CUT_COOLDOWN_MS = 30_000
/** Cooldown de un modelo que no contestó (504/524 o venció el reloj del stream) con ruteo automático: la siguiente tarea
 * empieza por otro en vez de volver a esperarlo (SP7). */
export const STALL_COOLDOWN_MS = 4 * 60_000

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
  /** Tope de lo que una petición espera en total (limitador, cuenta regresiva de un 429, backoff); no cuenta generar. */
  maxWaitMs: number
  emit: (e: AgentEvent) => void
  /** ¿El modelo ve imágenes? (catálogo / ModelInfo): para los comodines "*vision" de las cadenas. */
  vision?: (provider: string, model: string) => boolean
  /** RPM conocido del proveedor (perfil): siembra el limitador de cada par la primera vez que se usa. */
  rpm?: (provider: string) => number | undefined
  /** routing.cloudCompactAtTokens: tope de la ventana efectiva (§9, compactAt / 0.8); sin él, solo contexto y petición. */
  compactAt?: () => number
  /** Cada respuesta de la nube (también la interrumpida): el uso de la sesión para /usage. */
  onResult?: (c: Candidate, r: GenResult) => void
}

/** `local.why`: el fallo de la nube que llevó al motor local (para su único aviso), si hubo uno. */
/** `none.refused`: terminó porque el usuario negó el consentimiento (un aviso, no un error). */
export type RouteResult = { kind: "ok"; result: GenResult; cand: Candidate } | { kind: "local"; why?: string } | { kind: "none"; why: string; refused?: true } | { kind: "compact" }

/** Un fallo que todavía no se avisó: se avisa una vez, junto con el modelo que de verdad sigue (o al terminar). */
interface Pending {
  c: Candidate
  kind: "cut" | "disabled" | "fail"
  /** fail: el motivo corto; disabled: qué hacer (errorHint). */
  why: string
}

/** Una espera antes de mandar: `pacing` es el limitador del cliente; `busy`, el proveedor pidió esperar (429). */
interface Wait {
  ms: number
  kind: "pacing" | "busy"
}

/** Lo que lleva una llamada a run(). */
interface RunState {
  exclude: Set<string>
  /** Por qué se excluyó cada modelo en esta petición; `quota`: por cuota o espera, no por la conversación. */
  failed: Map<string, { why: string; quota: boolean }>
  /** Reintentos hechos por modelo y clase de error ("ref|clase"). */
  retried: Map<string, number>
  lastFail: { c: Candidate; why: string; err?: ProviderError } | null
  pending: Pending | null
  /** El modelo que se reintenta (transitorio, 429 a media tarea, tool-call, historial): el reintento es con él. */
  again: Candidate | null
  /** Milisegundos esperados (lo único que cuenta contra maxWaitMs). */
  waited: number
}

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
const secs = (ms: number) => Math.ceil(ms / 1000)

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
  /** Proveedores cuya lista de modelos ya se refrescó tras un 404 (una vez por proveedor en la sesión, spec §8.6). */
  private refreshed = new Set<string>()
  /** Durante runAux: sin eventos route ni avisos (say). */
  private muted = false
  /**
   * I4: proveedores cuyo consentimiento se negó en esta tarea ("no", que además queda guardado, o Esc, que no se guarda).
   * Ningún otro modelo suyo se prueba (el diálogo no vuelve a salir) y el motor local no se carga por eso: sin otro modelo
   * de la nube, la tarea termina con un aviso corto. Se vacía con la siguiente tarea (startTask).
   */
  private refused = new Set<string>()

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
  /**
   * ¿Puede contestar la nube? Con un pin de la nube, sí (si falla, su error lo explica); sin pin, si alguna cadena heavy
   * o fast del nivel tiene un proveedor con llave. Sin ninguno, el núcleo va directo al motor local: sin pasar por el
   * ruteo ni un aviso por mensaje.
   */
  hasCloud(): boolean {
    if (this.pin !== null) return this.pin !== "local"
    const level = this.d.level()
    if (level === "local") return false
    const chains = this.d.chains()
    for (const cls of ["heavy", "fast"] as const)
      for (const ref of expandChain(cls, level, chains)) {
        const i = ref.indexOf(":")
        if (ref !== "local" && i > 0 && this.d.set.get(ref.slice(0, i)) !== null) return true
      }
    return false
  }
  /** ¿El modelo ve imágenes? (RouteDeps.vision: lista /models y catálogo; sin ella, lo que diga el proveedor). */
  private seesImages(provider: string, model: string): boolean {
    return this.d.vision ? this.d.vision(provider, model) === true : (this.d.set.get(provider)?.sees?.(model) ?? false) === true
  }

  /**
   * ¿La cadena de la clase tiene algún modelo de la nube con llave que el nivel permita? (en la clase vision, además, que
   * vea). Sin ninguno, la sub-llamada de visión no pide nada y deja la nota "no vision model is allowed at the <nivel>
   * level" (spec §13.4). No mira cuotas ni cooldowns: eso lo dice el ruteo al intentarlo.
   */
  hasAllowed(cls: TaskClass): boolean {
    const level = this.d.level()
    if (level === "local") return false
    const ok = (provider: string, model: string) => {
      const p = this.d.set.get(provider)
      return p !== null && levelAllows(level, p.dataPolicy(model)) && (cls !== "vision" || this.seesImages(provider, model))
    }
    for (const ref of expandChain(cls, level, this.d.chains())) {
      const w = /^([a-z0-9-]+):\*(vision)?$/.exec(ref)
      if (w) {
        const id = w[1]!
        for (const m of this.d.set.get(id)?.models() ?? []) if ((!w[2] || this.seesImages(id, m.id)) && ok(id, m.id)) return true
        continue
      }
      const c = candidateOf(ref)
      if (c && !c.local && ok(c.provider, c.model)) return true
    }
    return false
  }

  /** Una tarea nueva (mensaje del usuario): sin modelo pegado. */
  startTask(cls: TaskClass): void {
    this.klass = cls
    this.stick = null
    this.fresh = true
    this.refused.clear()
  }
  /** fast → heavy (3 pasos de herramientas, 413, contexto que ya no cabe). */
  escalate(why: string): void {
    if (this.klass !== "fast") return
    this.klass = "heavy"
    this.stick = null
    this.say({ type: "notice", level: "info", text: `Escalating to a heavy model (${why}).` })
  }

  /** Ventana efectiva de un par (§9; sin el tope aprendido); 0 sin proveedor. */
  private windowOf(ref: string): number {
    const c = candidateOf(ref)
    const p = c && !c.local ? this.d.set.get(c.provider) : null
    if (!c || !p) return 0
    const w = p.window(c.model)
    return effectiveWindow({ context: w.context, ...(w.perRequest !== undefined ? { perRequest: w.perRequest } : {}), compactAt: this.d.compactAt?.() ?? Infinity })
  }
  /** El tope de ventana aprendido de un par (tras un 413), si hay. */
  windowCap(ref: string): number | undefined {
    return this.d.state.windowCap(ref)
  }
  /** El primer candidato de la nube de la clase en curso (sin pin: el pin manda), sin mirar esperas ni tamaño; null si no hay. */
  first(): Candidate | null {
    const p = this.pinned()
    if (p) return p.local ? null : p
    return this.list(0, { exclude: new Set(), failed: new Map() }).ok.find((c) => !c.local) ?? null
  }

  /** Los eventos del ruteo; en un pedido auxiliar (runAux) ni `route` ni avisos en la transcripción. */
  private say(e: AgentEvent): void {
    if (this.muted && (e.type === "route" || e.type === "notice")) return
    this.d.emit(e)
  }

  /**
   * Los candidatos en orden. `tooSmall`: alguno se saltó solo porque la conversación no cabe (su estado está bien).
   * `quotaFits`: alguno que sí cabría está parado por cuota o cooldown (entonces compactar no es el remedio).
   */
  private list(need: number, R: Pick<RunState, "exclude" | "failed">): { ok: Candidate[]; why: string; tooSmall: boolean; quotaFits: boolean } {
    if (this.pin !== null) {
      const c = candidateOf(this.pin)
      if (!c) return { ok: [], why: `the pinned model "${this.pin}" is not a provider:model reference`, tooSmall: false, quotaFits: false }
      return { ok: R.exclude.has(c.ref) || this.refused.has(c.provider) ? [] : [c], why: `pinned ${this.pin} failed`, tooSmall: false, quotaFits: false }
    }
    const r = candidates({
      cls: this.klass,
      level: this.d.level(),
      chains: this.d.chains(),
      state: this.d.state,
      hasKey: (p) => this.d.set.get(p) !== null,
      available: (p) => {
        const m = this.d.set.get(p)?.models() ?? []
        // la sub-llamada de visión no manda herramientas: un modelo que ve sin ellas también sirve
        return m.length ? m.filter((x) => x.tools || this.klass === "vision").map((x) => x.id) : null
      },
      dataPolicy: (p, m) => this.d.set.get(p)?.dataPolicy(m) ?? "trains",
      consent: this.d.consent,
      window: (ref) => this.windowOf(ref),
      need,
      localReady: this.d.localReady(),
      startOfTask: this.fresh,
      exclude: R.exclude,
      now: this.d.now(),
      ...(this.d.vision ? { vision: this.d.vision } : {}),
    })
    const fits = (ref: string) => Math.min(this.windowOf(ref), this.d.state.windowCap(ref) ?? Infinity) >= need
    let quotaFits = false
    const why: string[] = []
    // I4: los modelos de un proveedor sin consentimiento en esta tarea no se vuelven a probar
    if (this.refused.size) {
      const out = r.ok.filter((c) => !c.local && this.refused.has(c.provider))
      if (out.length) {
        r.ok = r.ok.filter((c) => !out.includes(c))
        for (const c of out) why.push(`${c.ref}: no consent`)
      }
    }
    // la clase vision: solo modelos que ven (una referencia explícita de la cadena también se revisa, no solo "*vision";
    // un modelo ciego recibiría solo los marcadores de texto)
    if (this.klass === "vision") {
      const blind = r.ok.filter((c) => c.local || !this.seesImages(c.provider, c.model))
      if (blind.length) {
        r.ok = r.ok.filter((c) => !blind.includes(c))
        for (const c of blind) why.push(`${c.ref}: cannot see images`)
      }
    }
    for (const s of r.skipped) {
      const f = s.why === "excluded for this request" ? R.failed.get(s.ref) : { why: s.why, quota: s.why.startsWith("daily quota") || s.why === "cooling down" }
      if (!f) continue
      if (f.quota && fits(s.ref)) quotaFits = true
      why.push(`${s.ref}: ${f.why}`)
    }
    return {
      ok: r.ok,
      why: why.slice(0, 4).join("; ") || "no models configured for this class and privacy level",
      tooSmall: r.skipped.some((s) => s.why.startsWith("context too small")),
      quotaFits,
    }
  }

  /** Lo que falta esperar antes de mandarle una petición a este par: el limitador del cliente o su cooldown. */
  private waitOf(c: Candidate): Wait {
    if (c.local) return { ms: 0, kind: "pacing" }
    const rpm = this.d.rpm?.(c.provider)
    if (rpm) this.d.limiter.seed(c.ref, { rpm })
    const st = this.d.state.get(c.ref)
    const cool = st.kind === "cooldown" ? Math.max(0, st.until - this.d.now()) : 0
    const pace = this.d.limiter.waitMs(c.ref)
    return cool > pace ? { ms: cool, kind: "busy" } : { ms: pace, kind: "pacing" }
  }

  /** Un modelo queda fuera de esta petición; su fallo se avisa cuando se sepa quién sigue. */
  private drop(R: RunState, c: Candidate, why: string, quota: boolean, o: { err?: ProviderError; kind?: Pending["kind"]; hint?: string } = {}): void {
    R.exclude.add(c.ref)
    R.failed.set(c.ref, { why, quota })
    this.stick = null
    R.lastFail = { c, why, ...(o.err ? { err: o.err } : {}) }
    // un corte o un deshabilitado sin avisar todavía no se pisa con un salto sin intento (espera larga, sin proveedor)
    if (!R.pending || R.pending.kind === "fail" || o.kind) R.pending = { c, kind: o.kind ?? "fail", why: o.hint ?? why }
  }

  /** El único aviso de un cambio de modelo: el fallo y quién lo toma (el que de verdad se va a probar). */
  private announce(p: Pending, to: Candidate): void {
    const text =
      p.kind === "cut"
        ? `${label(p.c)} stopped; ${label(to)} continues.`
        : p.kind === "disabled"
          ? `${label(p.c)}: ${p.why}; skipped for this session → trying ${label(to)}.`
          : `${label(p.c)} ${p.why} → trying ${label(to)}.`
    this.say({ type: "notice", level: p.kind === "fail" ? "info" : "warn", text })
  }

  async run(build: (c: Candidate, o: { flatten: boolean }) => GenRequest, need: number, onEvent: (e: StreamEvent) => void, signal: AbortSignal): Promise<RouteResult> {
    const R: RunState = { exclude: new Set(), failed: new Map(), retried: new Map(), lastFail: null, pending: null, again: null, waited: 0 }
    let flatten = false
    let sizeFail = false
    let attempts = 0
    let announced: string | null = null
    const budget = () => this.d.maxWaitMs - R.waited
    for (;;) {
      if (signal.aborted) throw new Interrupted()
      if (attempts >= this.d.maxAttempts) break
      const { ok, why, tooSmall, quotaFits } = this.list(need, R)
      // el que se reintenta, o el pegado, sigue si sigue siendo candidato (el nivel o el consentimiento pudieron cambiar
      // entre pasos); si tiene que esperar más de la cuenta, queda fuera y se avisa con el siguiente
      let cand: Candidate | undefined
      let wait: Wait = { ms: 0, kind: "pacing" }
      const keep = R.again ?? this.stick
      R.again = null
      const st = keep ? ok.find((c) => c.ref === keep.ref) : undefined
      if (st) {
        wait = this.waitOf(st)
        if (wait.ms > MID_TASK_MAX_WAIT_MS || wait.ms > budget()) {
          this.drop(R, st, `busy for ${secs(wait.ms)} s`, true)
          continue
        }
        cand = st
      } else {
        // primero uno de la nube que no tenga que esperar; si todos esperan, el de menor espera (≤ 20 s); el motor local
        // solo cuando no queda ninguno de la nube (es lento: mejor 2 s de espera que minutos de CPU)
        cand = ok.find((c) => !c.local && this.waitOf(c).ms === 0)
        if (!cand) {
          const best = ok
            .filter((c) => !c.local)
            .map((c) => ({ c, w: this.waitOf(c) }))
            .sort((a, b) => a.w.ms - b.w.ms)[0]
          if (best && best.w.ms <= MID_TASK_MAX_WAIT_MS && best.w.ms <= budget()) {
            cand = best.c
            wait = best.w
          } else {
            // I4: un consentimiento negado no carga el motor local (la tarea termina con un aviso en finish)
            cand = this.refused.size ? undefined : ok.find((c) => c.local)
            if (!cand && best) return this.finish(R, `${label(best.c)}: busy for ${secs(best.w.ms)} s`)
          }
        }
      }
      if (!cand) {
        const context = sizeFail || tooSmall
        // §8.2: si la conversación ya no cabe en un modelo fast, primero heavy (también en no-train, sin @heavy en fast)
        if (context && this.klass === "fast" && this.pin === null) {
          this.escalate("the conversation no longer fits a fast model")
          continue
        }
        // compactar solo si la conversación es el motivo: si uno que cabría está sin cuota o en cooldown, se dice eso
        if (context && !quotaFits) {
          R.pending = null
          return { kind: "compact" }
        }
        return this.finish(R, why)
      }
      if (cand.local) {
        this.stick = cand
        return this.toLocal(R)
      }
      const c: Candidate = cand
      const p = this.d.set.get(c.provider)
      if (!p) {
        this.drop(R, c, "no key or provider disabled", false)
        continue
      }
      if (c.ref !== this.stick?.ref && c.ref !== announced) {
        announced = c.ref
        const reason = R.lastFail ? `${label(R.lastFail.c)}: ${R.lastFail.why}` : this.pin !== null ? "pinned with /model" : `${this.klass}, first available`
        this.say({ type: "route", provider: c.provider, model: c.model, reason, class: this.klass })
      }
      if (R.pending) {
        this.announce(R.pending, c)
        R.pending = null
      }
      if (wait.ms > 0) await this.waitWithCountdown(R, c, wait, signal)
      this.d.limiter.take(c.ref)
      attempts++
      try {
        const result = await p.generate(build(c, { flatten }), onEvent, signal)
        if (result.headers) this.d.limiter.adjust(c.ref, result.headers)
        if (result.finish !== "interrupted")
          this.d.state.recordSuccess(c.ref, { ttftMs: result.ttftMs, ms: result.ms, completion: result.usage?.completion ?? 0, prompt: result.usage?.prompt ?? 0 })
        this.d.onResult?.(c, result)
        this.stick = c
        this.fresh = false
        return { kind: "ok", result, cand: c }
      } catch (e) {
        if (signal.aborted) throw new Interrupted()
        if (!(e instanceof ProviderError)) throw e
        const cls = e.cls
        if (cls.kind === "privacy" && cls.consent) {
          // I4: sin consentimiento nada salió; no es un fallo del modelo (ni telemetría ni disabled): el proveedor entero
          // queda fuera de esta tarea. Un "no" ya quedó guardado (consent.json) y lo salta en las siguientes
          this.refused.add(c.provider)
          this.drop(R, c, "no consent", false, { err: e })
          continue
        }
        this.d.state.recordFailure(c.ref)
        const key = `${c.ref}|${cls.kind}`
        const n = R.retried.get(key) ?? 0
        if (e.visible) {
          // falla a media respuesta después de texto visible: la sesión descarta lo mostrado; sigue el siguiente
          this.d.state.applyError(c.ref, c.provider, cls.kind === "transient" ? { kind: "minute", retryAfterMs: CUT_COOLDOWN_MS } : cls)
          this.drop(R, c, "stopped mid-answer", false, { err: e, kind: "cut" })
          continue
        }
        if (cls.kind === "minute" && !this.fresh && n === 0 && (cls.retryAfterMs ?? 0) <= MID_TASK_MAX_WAIT_MS) {
          const ms = (cls.retryAfterMs ?? 2000) + Math.round(backoffMs(0, this.d.random) / 4)
          if (ms <= budget()) {
            R.retried.set(key, 1)
            await this.waitWithCountdown(R, c, { ms, kind: "busy" }, signal)
            R.again = c
            continue
          }
        }
        // trabado (504/524 de pasarela o el primer evento o el silencio que se pasan del tiempo): reintentarlo es volver a
        // esperar; sigue el siguiente y, con ruteo automático, queda en cooldown para las siguientes tareas (SP7)
        if (cls.kind === "transient" && cls.stalled) {
          if (this.pin === null) this.d.state.applyError(c.ref, c.provider, { kind: "minute", retryAfterMs: STALL_COOLDOWN_MS })
          this.drop(R, c, shortWhy(cls), false, { err: e })
          continue
        }
        // la pasarela no llegó al modelo (502/503, error en el stream sin código): con ruteo automático sigue el siguiente;
        // un modelo fijado con /model no tiene a quién pasar, así que se reintenta una vez tras una espera corta (SP7)
        if (cls.kind === "transient" && cls.gateway) {
          const ms = backoffMs(0, this.d.random)
          if (this.pin !== null && n === 0 && ms <= budget()) {
            R.retried.set(key, 1)
            R.waited += ms
            await this.d.sleep(ms, signal)
            if (signal.aborted) throw new Interrupted()
            R.again = c
            continue
          }
          this.drop(R, c, shortWhy(cls), false, { err: e })
          continue
        }
        // transitorio (500, red, stream cortado sin nada visible): 2 reintentos
        if (cls.kind === "transient" && n < 2) {
          const ms = backoffMs(n, this.d.random)
          if (ms <= budget()) {
            R.retried.set(key, n + 1)
            R.waited += ms
            await this.d.sleep(ms, signal)
            if (signal.aborted) throw new Interrupted()
            R.again = c
            continue
          }
        }
        if ((cls.kind === "tool-call" || cls.kind === "history") && n === 0) {
          R.retried.set(key, 1)
          if (cls.kind === "history") flatten = true
          R.again = c
          continue
        }
        if (cls.kind === "size") {
          this.d.state.capWindow(c.ref, need)
          sizeFail = true
          this.drop(R, c, shortWhy(cls), false, { err: e })
          this.escalate("the request was too large")
          continue
        }
        if (cls.kind === "catalog" && !this.refreshed.has(c.provider)) {
          // §8.6: el modelo ya no está; la lista del proveedor se refresca (una vez por sesión) para no volver a elegirlo
          this.refreshed.add(c.provider)
          try {
            await p.refreshModels?.(signal)
          } catch {
            // la lista queda como estaba; el modelo igual se deshabilita
          }
          if (signal.aborted) throw new Interrupted()
        }
        const s = this.d.state.applyError(c.ref, c.provider, cls)
        this.drop(R, c, shortWhy(cls), cls.kind === "minute" || cls.kind === "daily", { err: e, ...(s.kind === "disabled" ? { kind: "disabled" as const, hint: errorHint(cls, c.provider) } : {}) })
      }
    }
    return this.finish(R, "too many attempts or waited too long")
  }

  /**
   * Un pedido auxiliar (el resumen de una compactación, spec §8.1, §9): la cadena `aux` del nivel, sin el pin, como al
   * inicio de una tarea (un modelo en cooldown se salta) y sin tocar el modelo pegado ni la clase de la tarea. Sin eventos
   * `route` ni avisos de fallback en la transcripción: un solo aviso corto con el modelo que contestó. `fallback`: si la
   * cadena aux no da un modelo de la nube que conteste (ninguno, solo el motor local, o la conversación no cabe en
   * ninguno), se prueba ese (el modelo activo de la tarea, que sí tiene la conversación). Sin ninguno: `none`.
   * `cls: "vision"` (Task 50): la sub-llamada de visión, igual pero con la cadena vision (solo modelos que ven) y su aviso.
   */
  async runAux(
    build: (c: Candidate, o: { flatten: boolean }) => GenRequest,
    need: number,
    signal: AbortSignal,
    o: { fallback?: Candidate | null; cls?: "aux" | "vision" } = {},
  ): Promise<RouteResult> {
    const cls = o.cls ?? "aux"
    const saved = { klass: this.klass, stick: this.stick, fresh: this.fresh, pin: this.pin, muted: this.muted }
    let r: RouteResult
    try {
      this.muted = true
      this.klass = cls
      this.stick = null
      this.fresh = true
      this.pin = null
      r = await this.run(build, need, () => {}, signal)
      const fb = o.fallback
      if (r.kind !== "ok" && fb && !fb.local) {
        this.pin = fb.ref
        this.stick = null
        r = await this.run(build, need, () => {}, signal)
      }
    } finally {
      this.klass = saved.klass
      this.stick = saved.stick
      this.fresh = saved.fresh
      this.pin = saved.pin
      this.muted = saved.muted
    }
    if (r.kind === "ok") this.say({ type: "notice", level: "info", text: cls === "vision" ? `Images reviewed by ${label(r.cand)}.` : `Summarized with ${label(r.cand)}.` })
    // el motor local no resume para una sesión de la nube (su caché no tiene esta conversación) ni ve imágenes
    if (r.kind === "local") return { kind: "none", why: cls === "vision" ? "no cloud vision model can review the images right now" : "no cloud model of the aux chain can summarize the conversation right now" }
    return r
  }

  /** Una espera antes de mandar: la cuenta regresiva va en la fila de estado (provider-wait), no en la transcripción
   * (el único aviso es el del cambio de modelo). */
  private async waitWithCountdown(R: RunState, c: Candidate, w: Wait, signal: AbortSignal) {
    R.waited += w.ms
    this.say({ type: "provider-wait", provider: c.provider, model: c.model, untilMs: this.d.now() + w.ms })
    try {
      await this.d.sleep(w.ms, signal)
    } finally {
      this.say({ type: "provider-wait", provider: c.provider, model: c.model, untilMs: 0 })
    }
    if (signal.aborted) throw new Interrupted()
  }

  /** Al motor local; el fallo sin avisar va en el resultado (la sesión local da un solo aviso con él). */
  private toLocal(R: RunState): RouteResult {
    const p = R.pending
    R.pending = null
    if (!p) return { kind: "local" }
    const why = p.kind === "cut" ? `${label(p.c)} stopped mid-answer` : p.kind === "disabled" ? `${label(p.c)}: ${p.why}; skipped for this session` : `${label(p.c)} ${p.why}`
    return { kind: "local", why }
  }

  /** Sin modelo de la nube: el motor local si está cargado; si no, el motivo (con pin, el error del modelo fijado). */
  private finish(R: RunState, why: string): RouteResult {
    // I4: tras un consentimiento negado en esta tarea, ni el motor local (cargarlo tarda minutos y nadie lo pidió) ni otro
    // diálogo: un aviso corto y la tarea termina
    if (this.refused.size) {
      R.pending = null
      const ps = [...this.refused]
      return {
        kind: "none",
        refused: true,
        why: `No consent for ${ps.join(", ")}: nothing was sent to ${ps.length > 1 ? "them" : "it"}. /privacy consent ${ps[0]} on gives it; /model local uses the local engine.`,
      }
    }
    if (this.pin === null && this.d.level() !== "local" && this.d.localReady()) return this.toLocal(R)
    const p = R.pending
    R.pending = null
    if (p?.kind === "cut") this.say({ type: "notice", level: "warn", text: `${label(p.c)} stopped; nothing else continues.` })
    else if (p?.kind === "disabled" && this.pin === null) this.say({ type: "notice", level: "warn", text: `${label(p.c)}: ${p.why}; skipped for this session.` })
    const last = R.lastFail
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
