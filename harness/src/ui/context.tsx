import type { SyntaxStyle } from "@opentui/core"
import { useAnimationTick } from "@opentui/react"
import { createContext, useContext, useState } from "react"
import type { Theme } from "./theme"

export interface UiCtx {
  theme: Theme
  syntax: SyntaxStyle
  /** false en las pruebas: sin relojes de animación. */
  animate: boolean
}

export const UiContext = createContext<UiCtx | null>(null)

export function useUi(): UiCtx {
  const c = useContext(UiContext)
  if (!c) throw new Error("UiContext missing")
  return c
}

const SPIN = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"]

/** Un cuadro de animación que avanza a `fps` mientras `active` (y las animaciones están activas).
 * Usa el reloj compartido del renderer: con `active` en false no hay temporizador ni redibujos. */
export function useFrame(active: boolean, fps = 12): number {
  const { animate } = useUi()
  const [f, setF] = useState(0)
  useAnimationTick(active && animate ? fps : undefined, () => setF((x) => x + 1))
  return f
}

export function useSpinner(active: boolean): string {
  const f = useFrame(active)
  return SPIN[f % SPIN.length]!
}

/** 999 → "999", 27000 → "27.0k". */
export function fmtK(n: number): string {
  return n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n)
}

/** 42 → "42ms", 1500 → "1.5s", 61000 → "1m1s" (se redondea a segundos antes de partir: nunca "1m60s"). */
export function fmtMs(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)}ms`
  if (ms < 60000) return `${(ms / 1000).toFixed(1)}s`
  const secs = Math.round(ms / 1000)
  return `${Math.floor(secs / 60)}m${secs % 60}s`
}
