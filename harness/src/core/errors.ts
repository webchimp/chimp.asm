// Errores comunes del núcleo y de las sesiones (movidos de agent/agent.ts).
import { EngineError } from "../engine/client"

export class ContextFull extends Error {}

/** El usuario interrumpió (Esc) una operación (turno, compactación, re-lectura). */
export class Interrupted extends Error {
  constructor() {
    super("interrupted by the user")
  }
}

/** La sesión local se usó sin motor (motor perezoso, spec SP5 §8.8: todavía no se carga, o engine.start "never"). */
export class EngineNotLoaded extends Error {
  constructor() {
    super("the local engine is not loaded (/model local loads it)")
  }
}

export const isInt = (e: unknown) => e instanceof EngineError && e.code === "INT"
export const isInterrupt = (e: unknown) => e instanceof Interrupted || isInt(e)
export const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e))
