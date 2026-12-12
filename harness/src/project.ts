// La raíz del proyecto (spec SP5 §7.3): la raíz de git (`git rev-parse --show-toplevel` con el git confiable y el entorno
// endurecido de permissions.ts) o la carpeta misma si no hay repositorio. Siempre en realpath.
//
// La raíz decide qué puede tocar /undo, así que nunca se acepta una más amplia de lo que es el repositorio de verdad:
// - git debe confirmar la carpeta más cercana (cwd o un ancestro) que tiene `.git` (carpeta o archivo `gitdir:`); un
//   `core.worktree` del repositorio o un GIT_WORK_TREE que digan otra cosa no cuentan (se usa la carpeta);
// - `/` y $HOME nunca son la raíz de un proyecto (el usuario arrancó en una subcarpeta: respaldos por ruta, sin más);
// - el git es el confiable de permissions.ts (PATH absoluto, fuera de la carpeta) y además no puede estar dentro de la
//   raíz que confirmaría (un `bin/git` plantado en el repositorio no decide su propia raíz);
// - dentro de una carpeta `.git`, la raíz es la del repositorio (o la carpeta que contiene a `.git`), nunca `.git`;
//   pero si esa carpeta es `/` o $HOME, la raíz es cwd (así `/` y $HOME nunca salen de aquí salvo que cwd lo sea).
import { lstatSync, realpathSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import { GIT_PROBE_TIMEOUT_MS, gitHardeningEnv, runBounded, trustedProgram } from "./permissions"
import { childScrubNames, inheritEnv } from "./secrets"
import { isInside } from "./tools/util"

const exists = (p: string): boolean => {
  try {
    lstatSync(p)
    return true
  } catch {
    return false
  }
}

const realOrNull = (p: string | undefined): string | null => {
  if (!p) return null
  try {
    return realpathSync(p)
  } catch {
    return null
  }
}

/** La carpeta más cercana (`dir` o un ancestro) que contiene `.git`, o null. */
function nearestGitParent(dir: string): string | null {
  for (let x = dir; ; x = dirname(x)) {
    if (exists(join(x, ".git"))) return x
    if (dirname(x) === x) return null
  }
}

/** La carpeta de partida de projectRoot y la carpeta con `.git` más cercana que git tendría que confirmar (null: ninguna,
 * o `/` o $HOME, que nunca son la raíz). */
function rootCandidates(cwd: string): { base: string; candidate: string | null } {
  const real = realpathSync(cwd)
  const home = realOrNull(process.env.HOME) ?? realOrNull(homedir())
  // Dentro de una carpeta .git: se parte de la carpeta que la contiene, salvo que esa sea `/` o $HOME (cwd en
  // `<HOME>/.git/...` o `/.git/...`): entonces la carpeta misma (nunca más amplia que cwd).
  const parts = real.split("/")
  const g = parts.indexOf(".git")
  let base = g > 0 ? parts.slice(0, g).join("/") || "/" : real
  if (base !== real && (base === "/" || base === home)) base = real
  const candidate = nearestGitParent(base)
  return { base, candidate: candidate === null || candidate === "/" || candidate === home ? null : candidate }
}

/**
 * Sin correr git: la raíz más amplia que projectRoot podría dar (la carpeta con `.git` más cercana, salvo `/` y $HOME;
 * si no, la carpeta). Para evitar programas plantados en el proyecto antes de que la raíz se resuelva (tmux al arrancar).
 */
export function projectRootGuess(cwd: string): string {
  try {
    const { base, candidate } = rootCandidates(cwd)
    return candidate ?? base
  } catch {
    return cwd
  }
}

/**
 * La raíz del proyecto de `cwd`. Sin repositorio, sin git confiable, con error, con una respuesta de git que no es la
 * carpeta con `.git` más cercana, con `/` o $HOME, o pasado el tope de tiempo: la carpeta misma (fuera de `.git`, salvo
 * que la carpeta que contiene a `.git` sea `/` o $HOME: entonces cwd).
 */
export async function projectRoot(cwd: string, o: { timeoutMs?: number } = {}): Promise<string> {
  const { base, candidate } = rootCandidates(cwd)
  if (candidate === null) return base
  const git = trustedProgram("git", base)
  if (!git) return base
  const gitReal = realOrNull(git)
  if (!gitReal || isInside(gitReal, candidate)) return base
  // GIT_DIR, GIT_WORK_TREE y compañía se quitan: la raíz es la del repositorio de la carpeta, no la del entorno.
  const env: Record<string, string> = {}
  // sin llaves ni CLOUDFLARE_API_TOKEN (inheritEnv no lee los valores que omite)
  for (const [k, v] of Object.entries({ ...inheritEnv(childScrubNames({})), ...gitHardeningEnv() })) if (v !== undefined) env[k] = v
  const out = await runBounded([git, "-C", base, "rev-parse", "--show-toplevel"], { cwd: base, env, timeoutMs: o.timeoutMs ?? GIT_PROBE_TIMEOUT_MS })
  if (out === null) return base
  const top = out.replace(/\r?\n$/, "")
  if (!top.startsWith("/") || top.includes("\n")) return base
  return realOrNull(top) === candidate ? candidate : base
}
