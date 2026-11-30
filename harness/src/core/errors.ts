// Errores comunes del núcleo y de las sesiones (movidos de agent/agent.ts).
import { EngineError } from "../engine/client"

export class ContextFull extends Error {}

/** El usuario interrumpió (Esc) una operación (turno, compactación, re-lectura). */
export class Interrupted extends Error {
  constructor() {
    super("interrupted by the user")
  }
}

export const isInt = (e: unknown) => e instanceof EngineError && e.code === "INT"
export const isInterrupt = (e: unknown) => e instanceof Interrupted || isInt(e)
export const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e))
