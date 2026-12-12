// /attach fuera de Windows Terminal (SP10 §4): la interfaz de chimp se suspende (OpenTUI deja la pantalla alternativa,
// el modo crudo, el ratón y la lectura de la entrada), `tmux attach` corre en la misma terminal con la entrada y la
// salida heredadas y, al desconectarse (`C-b d`) o al terminar, la interfaz se restaura (vuelve a dibujar todo y a leer
// teclas). Probado con un pty (`script`): el hijo recibe toda la entrada mientras chimp está suspendido y chimp la
// recibe otra vez al volver (test/term-pane.test.ts).
//
// Mientras dura, chimp ignora SIGINT y SIGQUIT: fuera del modo crudo, un Ctrl+C entre suspend() y que tmux tome la
// terminal (o si tmux falla) llega como señal al grupo de procesos y cerraría chimp a media suspensión. Los oyentes de
// siempre (OpenTUI y el controlador) se quitan y se ponen de nuevo, en el mismo orden, al terminar.
// Si resume() falla, la interfaz ya no lee la entrada: se lanza ResumeError (el controlador sale por fatal(), que
// restaura la terminal) en lugar de un error de /attach.

/** Lo que /attach necesita del renderer de OpenTUI (CliRenderer.suspend y resume). */
export interface Suspendable {
  suspend(): Promise<void>
  resume(): Promise<void>
}

/** Lo que se toca del proceso: sus oyentes de señales. */
export interface SignalTarget {
  rawListeners(event: string): unknown[]
  removeAllListeners(event: string): unknown
  on(event: string, listener: (...args: unknown[]) => void): unknown
}

/** Las señales que se ignoran mientras la terminal es de tmux. */
export const SUSPEND_IGNORED = ["SIGINT", "SIGQUIT"] as const

/** La interfaz de chimp no se pudo restaurar después de /attach (ya no lee la entrada). */
export class ResumeError extends Error {
  constructor(cause: unknown) {
    super(`could not restore chimp's interface after /attach: ${cause instanceof Error ? cause.message : String(cause)}`)
    this.name = "ResumeError"
  }
}

/** Ignora `signals` en `proc` (quita sus oyentes y pone uno vacío); devuelve cómo dejarlo como estaba. */
export function ignoreSignals(proc: SignalTarget, signals: readonly string[]): () => void {
  const noop = () => {}
  const saved = signals.map((s) => [s, proc.rawListeners(s)] as const)
  for (const [s] of saved) {
    proc.removeAllListeners(s)
    proc.on(s, noop)
  }
  return () => {
    for (const [s, ls] of saved) {
      proc.removeAllListeners(s)
      for (const l of ls) proc.on(s, l as (...args: unknown[]) => void)
    }
  }
}

/**
 * Corre `argv` en la terminal de chimp con la interfaz suspendida y la restaura al terminar (también si falla). Devuelve
 * el código de salida. `env` es explícito (attachEnv: sin llaves ni TMUX). Lanza ResumeError si la interfaz no vuelve.
 */
export async function runSuspended(renderer: Suspendable, argv: string[], env: Record<string, string>, proc: SignalTarget = process as unknown as SignalTarget): Promise<number> {
  const restore = ignoreSignals(proc, SUSPEND_IGNORED)
  try {
    try {
      await renderer.suspend()
    } catch (e) {
      // a medio suspender: se intenta volver; si tampoco se puede, la interfaz ya no lee la entrada
      try {
        await renderer.resume()
      } catch (r) {
        throw new ResumeError(r)
      }
      throw e
    }
    let code: number | undefined
    let err: unknown
    try {
      const p = Bun.spawn(argv, { cwd: "/", env: env, stdin: "inherit", stdout: "inherit", stderr: "inherit" })
      code = await p.exited
    } catch (e) {
      err = e
    }
    try {
      await renderer.resume()
    } catch (e) {
      throw new ResumeError(e)
    }
    if (code === undefined) throw err
    return code
  } finally {
    restore()
  }
}
