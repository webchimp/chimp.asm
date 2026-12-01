// Un ruteo con el modelo fijado (como /model <proveedor>:<modelo>): un solo candidato, sin fallback, sin estado en disco.
// Para las pruebas que arman una CloudSession sobre un proveedor contra el servidor falso.
import type { AgentEvent } from "../../src/agent/events"
import type { OpenAICompatProvider } from "../../src/providers/openai-compat"
import { Limiter } from "../../src/router/limiter"
import { abortableSleep, Router } from "../../src/router/router"
import { RouterState } from "../../src/router/state"

export function pinnedRouter(provider: OpenAICompatProvider, pin: string, emit: (e: AgentEvent) => void = () => {}): Router {
  const router = new Router({
    set: { get: (id) => (id === provider.id ? provider : null) },
    state: new RouterState({ path: null, now: Date.now }),
    limiter: new Limiter(Date.now),
    level: () => "any",
    chains: () => ({ heavy: {}, fast: {}, aux: {}, vision: {} }),
    consent: () => true,
    localReady: () => false,
    now: Date.now,
    sleep: abortableSleep,
    random: () => 0,
    maxAttempts: 6,
    maxWaitMs: 60000,
    emit,
  })
  router.pin = pin
  return router
}
