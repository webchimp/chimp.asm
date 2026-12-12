// El comando de una ventana de tmux de chimp (SP10 §2): una cadena de shell que el servidor de tmux corre con `/bin/sh`.
//
// - Con la jaula (`sandbox: true`): el mismo plan que bash (jailedArgs, sandbox/runtime.ts), con el proyecto escribible y
//   `cwd` solo como --chdir, pero con su PROPIA carpeta /tmp (`<estado>/<hash del proyecto>/<nombre>/tmp`, no la de la
//   sesión de chimp, que se borra al salir; TermServer.stop la borra al matar la ventana). Como el servidor de tmux lanza
//   el comando por su cuenta (sin heredarle descriptores), el filtro seccomp se abre en la propia cadena:
//   `exec env -i <entorno> bwrap … --seccomp 3 … -- bash -c -- <comando> 3< <filtro>`. `env -i`: la ventana no hereda
//   nada del entorno del servidor de tmux (TMUX, TMUX_PANE): solo lo explícito, ya filtrado como el de bash.
// - La carpeta de estado de tmux (los sockets) se tapa también aquí (además de ~/.local/state/chimp en DEFAULT_HIDDEN):
//   desde un socket alcanzable se pediría a tmux una ventana FUERA de la jaula.
// - Sin la jaula (`sandbox: false`, que la política pregunta siempre): `exec env -i <entorno> bash -c -- <comando>`.
// - Todo va citado con comillas simples (shQuote): nada del comando ni del entorno se interpreta en la cadena de fuera.
import { isAbsolute, join, relative, resolve } from "node:path"
import { credentialEnvName, credentialEnvValue, projectHash, trustedBinary } from "../sandbox/bwrap"
import { jailedArgs, privateDir } from "../sandbox/runtime"
import { CHILD_ENV_DENY } from "../secrets"
import type { JailInfo } from "../tools/types"

/** El TERM dentro de una ventana (el de `default-terminal` en assets/tmux.conf). */
export const WINDOW_TERM = "tmux-256color"

/** Los nombres de las sesiones de terminal: minúsculas, dígitos, `_` y `-`, hasta 24, sin empezar con `_`/`-`. */
export const SESSION_NAME = /^[a-z0-9][a-z0-9_-]{0,23}$/

export function validSessionName(n: string): boolean {
  return typeof n === "string" && SESSION_NAME.test(n)
}

/** El error de un nombre que no sirve (en inglés: va al modelo y al usuario). */
export function badNameError(n: string): string {
  return `invalid session name ${JSON.stringify(n)}: use 1 to 24 lowercase letters, digits, "-" or "_", starting with a letter or digit`
}

/** Una palabra de shell entre comillas simples (una `'` se escribe `'\''`): nada de dentro se interpreta. */
export function shQuote(s: string): string {
  return `'${s.replaceAll("'", "'\\''")}'`
}

/** La carpeta de las ventanas de un proyecto: `<estado>/<hash del proyecto>` (el mismo hash que la caché de la jaula). */
export function projectStateDir(stateDir: string, project: string): string {
  return join(resolve(stateDir), projectHash(project))
}

/** La carpeta de una ventana: `<estado>/<hash>/<nombre>` (su /tmp, el archivo vacío de las máscaras, el filtro y run.sh). */
export function windowDir(stateDir: string, project: string, name: string): string {
  if (!validSessionName(name)) throw new Error(badNameError(name))
  return join(projectStateDir(stateDir, project), name)
}

export { privateDir } from "../sandbox/runtime"

/** Crea la carpeta de estado de tmux y la de una ventana (cada nivel 0700). Devuelve la de la ventana. */
export function prepareWindowDir(stateDir: string, project: string, name: string): string {
  const dir = windowDir(stateDir, project, name)
  privateDir(resolve(stateDir))
  privateDir(projectStateDir(stateDir, project))
  privateDir(dir)
  return dir
}

/** ¿p es root o queda debajo? (léxico). */
function within(p: string, root: string): boolean {
  const rel = relative(root, p)
  return rel === "" || (rel !== ".." && !rel.startsWith("../") && !isAbsolute(rel))
}

/** El entorno de una ventana: sin TMUX/TMUX_PANE (el servidor de chimp, no el del usuario), CHILD_ENV_DENY ni nada con
 * forma de credencial (por nombre o por valor: el entorno queda escrito en run.sh), sin nombres que `env` no aceptaría,
 * y con el TERM de la ventana. */
function windowEnv(env: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(env)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k) || k === "TMUX" || k === "TMUX_PANE" || CHILD_ENV_DENY.includes(k)) continue
    if (typeof v !== "string" || credentialEnvName(k) || credentialEnvValue(v)) continue
    out[k] = v
  }
  out.TERM = WINDOW_TERM
  return out
}

/** `K=V` de cada variable, para `env -i`. */
function pairs(env: Record<string, string>): string[] {
  return Object.entries(env).map(([k, v]) => `${k}=${v}`)
}

/** Lo que TermServer.start corre en una ventana: la cadena de shell y si va en la jaula (list() lo muestra). */
export interface WindowCommand {
  argv: string
  /** La carpeta /tmp de la ventana ("" sin la jaula). */
  tmpDir: string
  jailed: boolean
}

/**
 * La cadena de shell de una ventana (ver arriba), su carpeta /tmp (vacía sin la jaula) y si va en la jaula. Prepara la
 * carpeta de la ventana: TermServer.start la llama (como `build`) solo DESPUÉS de revisar el nombre repetido y el tope.
 * `env`: el entorno explícito, ya sin llaves (el mismo que bash; aquí se le quita además todo lo que tenga forma de
 * credencial); en la jaula además pierde lo de sandboxEnvDenied y gana las cachés de la jaula y
 * TMPDIR=/tmp. `o.cwd` (por omisión, el proyecto) es donde arranca; nunca agrega escritura. Lanza un Error si el nombre
 * no sirve, si falta `env` o `bash` de confianza, si no hay jaula con `sandbox: true`, si la carpeta de estado queda
 * dentro del proyecto o de `cwd` (no se podría tapar) o si la jaula no se puede preparar.
 */
export function windowCommand(
  j: JailInfo | null,
  project: string,
  name: string,
  command: string,
  env: Record<string, string>,
  o: { sandbox: boolean; stateDir: string; cwd?: string },
): WindowCommand {
  if (!validSessionName(name)) throw new Error(badNameError(name))
  const root = resolve(project)
  const cwd = resolve(o.cwd ?? root)
  const avoid = [root, cwd]
  const envBin = trustedBinary("env", avoid, env.PATH)
  const bash = trustedBinary("bash", avoid, env.PATH)
  if (!envBin) throw new Error("cannot find a trusted env (looked in /usr/bin, /bin and the absolute PATH entries outside the project)")
  if (!bash) throw new Error("cannot find a trusted bash (looked in /usr/bin, /bin and the absolute PATH entries outside the project)")
  const base = windowEnv(env)
  const inner = [bash, "-c", "--", command]
  if (!o.sandbox) return { argv: `exec ${[envBin, "-i", ...pairs(base), ...inner].map(shQuote).join(" ")}`, tmpDir: "", jailed: false }
  if (!j) throw new Error("the sandbox is not active: a jailed terminal session needs it (or sandbox: false, which asks)")
  if (!isAbsolute(o.stateDir)) throw new Error(`the tmux state folder must be absolute: ${o.stateDir}`)
  const state = resolve(o.stateDir)
  if (within(state, root) || within(state, cwd) || within(root, state)) throw new Error(`the tmux state folder ${state} can not be inside the project or its working folder (it must stay hidden from the sandbox)`)
  const tmpDir = join(prepareWindowDir(state, root, name), "tmp")
  const wj: JailInfo = { ...j, tmpDir, hidden: [...(j.hidden ?? []), state] }
  const c = jailedArgs(wj, root, cwd, inner, base)
  const words = [envBin, "-i", ...pairs({ ...c.env, TERM: WINDOW_TERM }), ...c.argv]
  return { argv: `exec ${words.map(shQuote).join(" ")} 3< ${shQuote(c.seccompFile)}`, tmpDir, jailed: true }
}
