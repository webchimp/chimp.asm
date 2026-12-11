// Rutas pegadas en la entrada (spec SP6 §3.1): Windows Terminal pega así lo que se arrastra desde el Explorador (varias
// separadas por espacios, entre comillas si llevan espacios). Se convierten a rutas de este Linux (WSL); lo que no es una
// ruta reconocible es null.
import { existsSync } from "node:fs"

export interface PathEnv {
  /** La distribución de WSL (WSL_DISTRO_NAME): \\wsl.localhost\<distro>\… solo vale para la propia. */
  distro?: string
  home?: string
  /** C:\… → /mnt/c/… con wslpath -u (respeta un automount distinto); null si falla. */
  wslpath?: (win: string) => string | null
}

const IMAGE_EXT = /\.(png|jpe?g|webp)$/i

/** Las fichas de lo pegado: espacios separan; comillas dobles o simples agrupan (y se quitan). */
export function splitPasted(text: string): string[] {
  const out: string[] = []
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g
  for (const m of text.matchAll(re)) out.push(m[1] ?? m[2] ?? m[3]!)
  return out
}

function fromDrive(p: string, env: PathEnv): string {
  const viaWsl = env.wslpath?.(p)
  if (viaWsl) return viaWsl
  return `/mnt/${p[0]!.toLowerCase()}/${p.slice(3).replace(/\\/g, "/")}`
}

/** Una ficha como ruta local, o null. */
export function toLocalPath(token: string, env: PathEnv): string | null {
  let t = token
  if (/^file:\/\//i.test(t)) {
    try {
      t = decodeURIComponent(new URL(t).pathname)
    } catch {
      return null
    }
    // file:///C:/x → /C:/x
    if (/^\/[A-Za-z]:\//.test(t)) t = t.slice(1)
  }
  if (/^[A-Za-z]:[\\/]/.test(t)) return fromDrive(t, env)
  const unc = /^\\\\wsl(?:\.localhost|\$)\\([^\\]+)\\(.*)$/i.exec(t)
  if (unc) return env.distro && unc[1]!.toLowerCase() === env.distro.toLowerCase() ? "/" + unc[2]!.replace(/\\/g, "/") : null
  if (t.startsWith("~/")) return env.home ? `${env.home.replace(/\/+$/, "")}/${t.slice(2)}` : null
  if (t.startsWith("/")) return t
  return null
}

/** Las rutas locales si TODO lo pegado son rutas de imagen (por extensión); si no, null. */
export function pastedImagePaths(text: string, env: PathEnv): string[] | null {
  const tokens = splitPasted(text.trim())
  if (tokens.length === 0) return null
  const out: string[] = []
  for (const tok of tokens) {
    const p = toLocalPath(tok, env)
    if (!p || !IMAGE_EXT.test(p)) return null
    out.push(p)
  }
  return out
}

export function defaultPathEnv(): PathEnv {
  const wslpath = existsSync("/usr/bin/wslpath")
    ? (w: string) => {
        try {
          const r = Bun.spawnSync(["/usr/bin/wslpath", "-u", w], { env: { PATH: "/usr/bin:/bin" }, stdout: "pipe", stderr: "ignore" })
          const out = r.stdout.toString().trim()
          return r.exitCode === 0 && out.startsWith("/") ? out : null
        } catch {
          return null
        }
      }
    : undefined
  return { distro: process.env.WSL_DISTRO_NAME, home: process.env.HOME, ...(wslpath ? { wslpath } : {}) }
}
