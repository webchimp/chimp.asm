// /attach fuera de Windows Terminal (SP10 §4): la interfaz de chimp se suspende (OpenTUI deja la pantalla alternativa,
// el modo crudo, el ratón y la lectura de la entrada), `tmux attach` corre en la misma terminal con la entrada y la
// salida heredadas y, al desconectarse (`C-b d`) o al terminar, la interfaz se restaura (vuelve a dibujar todo y a leer
// teclas). Probado con un pty (`script`): el hijo recibe toda la entrada mientras chimp está suspendido y chimp la
// recibe otra vez al volver (test/term-pane.test.ts).

/** Lo que /attach necesita del renderer de OpenTUI (CliRenderer.suspend y resume). */
export interface Suspendable {
  suspend(): Promise<void>
  resume(): Promise<void>
}

/**
 * Corre `argv` en la terminal de chimp con la interfaz suspendida y la restaura al terminar (también si falla). Devuelve
 * el código de salida. `env` es explícito (attachEnv: sin llaves ni TMUX).
 */
export async function runSuspended(renderer: Suspendable, argv: string[], env: Record<string, string>): Promise<number> {
  await renderer.suspend()
  try {
    const p = Bun.spawn(argv, { cwd: "/", env: env, stdin: "inherit", stdout: "inherit", stderr: "inherit" })
    return await p.exited
  } finally {
    await renderer.resume()
  }
}
