// Revisiones de sistema de archivos que comparten la política de permisos y las herramientas. Este módulo no
// importa nada del proyecto: permissions.ts → config.ts → tools/registry → grep.ts formarían un ciclo.
import { lstatSync, realpathSync, type Stats } from "node:fs"
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path"

/**
 * ¿`p` está bajo /proc? `/proc/self/cwd/bin` (o /proc/<pid>/cwd, /proc/self/root…) se resuelve distinto en cada
 * proceso: para nosotros es una ruta fuera de cwd, para el proceso hijo es su propio cwd (donde está el repositorio).
 * Nunca es confiable.
 */
export function isProcPath(p: string): boolean {
  const a = resolve(p)
  return a === "/proc" || a.startsWith("/proc/")
}

const lst = (p: string): Stats | null => {
  try {
    return lstatSync(p)
  } catch {
    return null
  }
}

/** ¿`p` está dentro de `root` (las dos rutas ya reales)? */
function within(p: string, root: string): boolean {
  const rel = relative(root, p)
  return rel === "" || (rel !== ".." && !rel.startsWith(".." + sep) && !isAbsolute(rel))
}

/** Archivos de ignorar que rg abre por su cuenta en cada carpeta: deben faltar o ser archivos regulares. */
const RG_IGNORE_FILES = [".ignore", ".rgignore", ".gitignore", join(".git", "info", "exclude")]

/**
 * rg abre .ignore/.rgignore/.gitignore (y .git/info/exclude) de la carpeta donde corre y de sus padres. De `dir`
 * hasta cwd, cada uno debe faltar o ser un archivo regular (un FIFO lo cuelga; un enlace a /dev/zero lo hace leer
 * sin fin). Devuelve la ruta del que no es regular (o `dir` si no se resuelve o queda fuera de cwd); null si todo
 * bien. Los de subcarpetas no se revisan: los acota el tope de tiempo.
 */
export function rgIgnoreProblem(dir: string, cwd: string): string | null {
  let x: string
  let c: string
  try {
    x = realpathSync(dir)
    c = realpathSync(cwd)
  } catch {
    return dir
  }
  if (!within(x, c)) return dir
  for (;;) {
    for (const n of RG_IGNORE_FILES) {
      const st = lst(join(x, n))
      if (st && !st.isFile()) return join(x, n)
    }
    if (x === c) return null
    const up = dirname(x)
    if (up === x) return dir
    x = up
  }
}

/** Como rgIgnoreProblem, en sí o no. */
export function rgIgnoreFilesRegular(dir: string, cwd: string): boolean {
  return rgIgnoreProblem(dir, cwd) === null
}
