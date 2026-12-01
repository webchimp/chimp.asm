// La raíz del proyecto (spec SP5 §7.3): la raíz de git (`git rev-parse --show-toplevel` con el git confiable y el entorno
// endurecido de permissions.ts) o la carpeta misma si no hay repositorio. Siempre en realpath.
import { realpathSync } from "node:fs"
import { isAbsolute } from "node:path"
import { GIT_PROBE_TIMEOUT_MS, gitHardeningEnv, trustedProgram } from "./permissions"
import { isInside } from "./tools/util"

/**
 * La raíz del proyecto de `cwd`. Sin git confiable (fuera del PATH absoluto o dentro de la carpeta), sin repositorio,
 * con error o pasado el tope de tiempo: la carpeta misma. La raíz de git solo se acepta si contiene a `cwd`.
 */
export async function projectRoot(cwd: string, o: { timeoutMs?: number } = {}): Promise<string> {
  const real = realpathSync(cwd)
  const git = trustedProgram("git", real)
  if (!git) return real
  // GIT_DIR, GIT_WORK_TREE y compañía se quitan: la raíz es la del repositorio de la carpeta, no la del entorno.
  const env: Record<string, string> = {}
  for (const [k, v] of Object.entries({ ...process.env, ...gitHardeningEnv() })) if (v !== undefined) env[k] = v
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const p = Bun.spawn([git, "-C", real, "rev-parse", "--show-toplevel"], { cwd: real, stdin: "ignore", stdout: "pipe", stderr: "ignore", env })
    let timedOut = false
    timer = setTimeout(() => {
      timedOut = true
      p.kill("SIGKILL")
    }, o.timeoutMs ?? GIT_PROBE_TIMEOUT_MS)
    const [out, code] = await Promise.all([new Response(p.stdout).text(), p.exited])
    const top = out.replace(/\r?\n$/, "")
    if (!timedOut && code === 0 && top && !top.includes("\n") && isAbsolute(top)) {
      const root = realpathSync(top)
      if (isInside(real, root)) return root
    }
  } catch {
    // sin git utilizable: la carpeta
  } finally {
    clearTimeout(timer)
  }
  return real
}
