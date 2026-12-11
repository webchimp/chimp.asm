import type { SyntaxStyle } from "@opentui/core"
import { useAnimationTick, useRenderer } from "@opentui/react"
import { createContext, useContext, useEffect, useState, useSyncExternalStore } from "react"
import type { Clipboard } from "../clipboard"
import type { Theme } from "./theme"

/**
 * Un solo reloj de animación para toda la interfaz. `useAnimationTick` envuelve cada callback en un flushSync:
 * con un reloj por spinner habría un flushSync por spinner y por cuadro. Aquí un único `TickDriver` avanza el
 * tiempo y cada componente animado lee su cuadro (tiempo × fps) con useSyncExternalStore: solo se redibuja
 * cuando SU cuadro cambia, y todos los cambios de un tick entran en el mismo flushSync.
 */
export class Ticker {
  private t = 0
  private listeners = new Set<() => void>()
  private activeListeners = new Set<() => void>()
  /** fps pedidos por los componentes activos (multiconjunto). */
  private rates = new Map<number, number>()

  /** Milisegundos del último tick. */
  now = (): number => this.t
  /** El fps más alto que se pide ahora (0: nadie anima y el reloj se detiene). */
  rate = (): number => {
    let max = 0
    for (const r of this.rates.keys()) max = Math.max(max, r)
    return max
  }
  subscribe = (l: () => void): (() => void) => {
    this.listeners.add(l)
    return () => {
      this.listeners.delete(l)
    }
  }
  subscribeRate = (l: () => void): (() => void) => {
    this.activeListeners.add(l)
    return () => {
      this.activeListeners.delete(l)
    }
  }
  advance(ms: number): void {
    this.t = ms
    for (const l of this.listeners) l()
  }
  /** Pide animar a `fps`; devuelve la función que lo suelta. */
  acquire(fps: number): () => void {
    const before = this.rate()
    this.rates.set(fps, (this.rates.get(fps) ?? 0) + 1)
    this.rateChanged(before)
    let released = false
    return () => {
      if (released) return
      released = true
      const b = this.rate()
      const n = (this.rates.get(fps) ?? 1) - 1
      if (n <= 0) this.rates.delete(fps)
      else this.rates.set(fps, n)
      this.rateChanged(b)
    }
  }
  private rateChanged(before: number) {
    if (this.rate() !== before) for (const l of this.activeListeners) l()
  }
}

/**
 * Estado de la entrada que App necesita leer en su manejador de teclas. Un objeto mutable (no estado de React):
 * los manejadores de useKeyboard corren en orden de registro, y si App se montó antes (arrancó en el splash) el suyo
 * corre ANTES que el de InputBar; preventDefault no alcanza, App tiene que saber si la lista está abierta.
 */
export interface InputShared {
  /** La lista de "/" o "@" está abierta: Esc solo la cierra. */
  listOpen: boolean
  /** El clic derecho sin selección: lee el portapapeles (del contexto) y pega en la entrada su imagen como una ficha
   * [Image #n] o su texto (rutas de imagen → fichas). La pone la entrada al montarse; toma su contador de envíos al
   * llamarse (lo que llega después de un Enter se descarta con un aviso). Resuelve false si no había nada que pegar. */
  pasteClipboard?: () => Promise<boolean>
}

export interface UiCtx {
  theme: Theme
  syntax: SyntaxStyle
  /** false en las pruebas: sin relojes de animación. */
  animate: boolean
  ticker: Ticker
  input: InputShared
  /** El portapapeles de App (Alt+V y el pegado vacío leen de aquí su imagen). */
  clipboard: Clipboard
  /** Tamaño de la terminal. Lo lee App una sola vez (useTerminalDimensions) y lo reparte aquí: cada componente que
   * se suscribiera por su cuenta agregaría un listener "resize" al renderer (con 150 turnos, cientos). */
  width: number
  height: number
  /** La terminal admite enlaces (OSC 8; lo detecta OpenTUI): las líneas ▣ de las imágenes enlazan al archivo (Task 47).
   * Lo lee App una sola vez (useHyperlinks), por la misma razón que el tamaño. */
  links?: boolean
}

export const UiContext = createContext<UiCtx | null>(null)

/** ¿La terminal admite enlaces? La detección de OpenTUI puede llegar después del primer cuadro ("capabilities"). Un solo
 * listener, en App. */
export function useHyperlinks(): boolean {
  const r = useRenderer() as unknown as { capabilities?: { hyperlinks?: boolean } | null; on?: (e: string, f: () => void) => void; off?: (e: string, f: () => void) => void } | null
  const [on, setOn] = useState(() => r?.capabilities?.hyperlinks === true)
  useEffect(() => {
    if (!r?.on) return
    const f = () => setOn(r.capabilities?.hyperlinks === true)
    r.on("capabilities", f)
    f()
    return () => r.off?.("capabilities", f)
  }, [r])
  return on
}

export function useUi(): UiCtx {
  const c = useContext(UiContext)
  if (!c) throw new Error("UiContext missing")
  return c
}

/** Mueve el reloj compartido mientras algún componente anima (al fps más alto pedido). Montarlo una vez. */
export function TickDriver({ ticker, animate }: { ticker: Ticker; animate: boolean }) {
  const rate = useSyncExternalStore(ticker.subscribeRate, ticker.rate, ticker.rate)
  useAnimationTick(animate && rate > 0 ? rate : undefined, () => ticker.advance(performance.now()))
  return null
}

const noSubscribe = () => () => {}

/** Un cuadro de animación que avanza a `fps` mientras `active` (y las animaciones están activas). Sin
 * `active` no pide reloj ni se redibuja. */
export function useFrame(active: boolean, fps = 12): number {
  const { animate, ticker } = useUi()
  const on = active && animate
  useEffect(() => (on ? ticker.acquire(fps) : undefined), [on, fps, ticker])
  const get = () => (on ? Math.floor((ticker.now() * fps) / 1000) : 0)
  return useSyncExternalStore(on ? ticker.subscribe : noSubscribe, get, get)
}

const SPIN = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"]

export function useSpinner(active: boolean): string {
  const f = useFrame(active, 12)
  return SPIN[f % SPIN.length]!
}

function finite(n: number): number {
  return Number.isFinite(n) && n > 0 ? n : 0
}

/** 999 → "999", 27000 → "27.0k", 999999 → "1.0M" (nunca "1000.0k"); NaN y negativos → "0". */
export function fmtK(n: number): string {
  const v = Math.round(finite(n))
  if (v < 1000) return String(v)
  if (v < 999_950) return `${(v / 1000).toFixed(1)}k`
  return `${(v / 1_000_000).toFixed(1)}M`
}

/**
 * 42 → "42ms", 1500 → "1.5s", 59999 → "1m0s", 61000 → "1m1s", 3720000 → "1h2m". Cada tramo redondea
 * antes de decidir el siguiente (nunca "60.0s", "1m60s" ni "1000ms"); NaN y negativos → "0ms".
 */
export function fmtMs(ms: number): string {
  const v = finite(ms)
  if (Math.round(v) < 1000) return `${Math.round(v)}ms`
  const tenths = Math.round(v / 100)
  if (tenths < 600) return `${(tenths / 10).toFixed(1)}s`
  const secs = Math.round(v / 1000)
  if (secs < 3600) return `${Math.floor(secs / 60)}m${secs % 60}s`
  const mins = Math.round(v / 60000)
  return `${Math.floor(mins / 60)}h${mins % 60}m`
}

/** Tiempo de un turno en segundos enteros (no parpadea con décimas): 0 → "0s", 12345 → "12s", 75000 → "1m15s". */
export function fmtElapsed(ms: number): string {
  const s = Math.floor(finite(ms) / 1000)
  if (s < 60) return `${s}s`
  if (s < 3600) return `${Math.floor(s / 60)}m${s % 60}s`
  return `${Math.floor(s / 3600)}h${Math.floor((s % 3600) / 60)}m`
}
