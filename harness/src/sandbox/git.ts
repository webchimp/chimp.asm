// Git y la jaula (SP8 §2.2). Dentro de la jaula todo `.git` es de solo lectura; un comando que es SOLO git corre en el
// perfil "git" (`.git` del proyecto escribible salvo `hooks` y `config`) y al terminar chimp compara el antes y el
// después: `config`, `hooks`, `commondir`/`gitdir`, `info/attributes` y los `.git` del árbol. Lo que cambió se restaura
// (o se borra, si es nuevo) y se avisa. Así un `.git/commondir` → `../evil` (con un `core.fsmonitor` que correría al
// siguiente `git status` del usuario, fuera de la jaula) no sobrevive.
//
// Aquí: la búsqueda acotada de `.git` en un árbol, dónde está el repositorio de verdad (un worktree tiene un archivo
// `.git` con `gitdir:`), la foto (gitSnapshot) y la revisión (gitCheck).
import { createHash } from "node:crypto"
import { chmodSync, lstatSync, readdirSync, readFileSync, realpathSync, rmSync, unlinkSync, writeFileSync, type Dirent } from "node:fs"
import { dirname, isAbsolute, join, relative, resolve } from "node:path"

/** Carpetas que la búsqueda de `.git` no recorre: dependencias y salidas generadas (grandes y sin repositorios propios). */
export const GIT_WALK_SKIP: string[] = ["node_modules", ".venv", "venv", "__pycache__", "target", ".next", ".nuxt", ".turbo", ".cache", ".gradle", ".mypy_cache", ".pytest_cache"]

export interface GitWalk {
  /** Los `.git` (carpeta, archivo o enlace) encontrados, rutas absolutas, en orden. El de la raíz incluido. */
  found: string[]
  /** La búsqueda se cortó (demasiadas carpetas o demasiado hondo): puede haber más. */
  capped: boolean
}

/**
 * Los `.git` de un árbol: recorre carpetas (sin seguir enlaces ni entrar en `.git` ni en GIT_WALK_SKIP) hasta `maxDirs`
 * carpetas leídas, `maxDepth` niveles o `maxMs` milisegundos (en /mnt de WSL cada carpeta cuesta ~0,5 ms); si se
 * corta, `capped`.
 */
export function findGitEntries(root: string, o: { maxDirs?: number; maxDepth?: number; maxMs?: number } = {}): GitWalk {
  const maxDirs = o.maxDirs ?? 4000
  const maxDepth = o.maxDepth ?? 12
  const until = performance.now() + (o.maxMs ?? 500)
  const found: string[] = []
  let capped = false
  let read = 0
  const queue: { dir: string; depth: number }[] = [{ dir: resolve(root), depth: 0 }]
  while (queue.length > 0) {
    const { dir, depth } = queue.shift()!
    if (read >= maxDirs || performance.now() > until) {
      capped = true
      break
    }
    read++
    let entries: Dirent[]
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const e of entries) {
      const p = join(dir, e.name)
      if (e.name === ".git") {
        found.push(p)
        continue
      }
      if (!e.isDirectory() || GIT_WALK_SKIP.includes(e.name)) continue
      if (depth + 1 > maxDepth) {
        capped = true
        continue
      }
      queue.push({ dir: p, depth: depth + 1 })
    }
  }
  return { found, capped }
}

/** La carpeta de git a la que apunta un archivo `.git` (`gitdir: …`, relativa a su carpeta), o null. */
export function gitdirOfFile(file: string, read: (p: string) => string | null = readText): string | null {
  const t = read(file)
  const m = t ? /^gitdir:\s*(.+?)\s*$/m.exec(t) : null
  if (!m) return null
  return isAbsolute(m[1]!) ? resolve(m[1]!) : resolve(dirname(file), m[1]!)
}

/** El contenido de un archivo (UTF-8), o null si no existe o no se puede leer. */
export function readText(p: string): string | null {
  try {
    return readFileSync(p, "utf8")
  } catch {
    return null
  }
}

/** La carpeta común de un repositorio (la de `commondir`, para un worktree; si no, la misma). */
export function commonDirOf(gitDir: string, read: (p: string) => string | null = readText): string {
  const c = read(join(gitDir, "commondir"))?.trim()
  if (!c) return gitDir
  return isAbsolute(c) ? resolve(c) : resolve(gitDir, c)
}

// --- la foto y la revisión ---

const MAX_FILE = 1 << 20
const MAX_HOOKS = 200
const MAX_MODULES = 50

interface Saved {
  hash: string
  /** El contenido para restaurar (null si pasa de 1 MiB: solo se compara). */
  data: Buffer | null
  mode: number
}

export interface GitState {
  project: string
  /** El `.git` del proyecto (carpeta o archivo) y la carpeta de git real a la que lleva (null sin repositorio). */
  dotGit: string
  gitDir: string | null
  /** Archivos vigilados (ruta absoluta → contenido, o null si no existía): config, config.worktree, commondir, gitdir,
   * info/attributes (de la carpeta de git, de la común, de cada worktree y de cada submódulo). */
  files: Map<string, Saved | null>
  /** Las carpetas de hooks (ruta → nombre → contenido); los `*.sample` no cuentan (git nunca los corre). */
  hooks: Map<string, Map<string, Saved>>
  /** Los `.git` del árbol del proyecto (findGitEntries). */
  gitEntries: string[]
  capped: boolean
}

function save(p: string): Saved | null {
  try {
    const st = lstatSync(p)
    if (!st.isFile()) return { hash: `not a file (${st.isSymbolicLink() ? "link" : "other"})`, data: null, mode: 0 }
    const data = readFileSync(p)
    return { hash: createHash("sha256").update(data).digest("hex"), data: data.length <= MAX_FILE ? data : null, mode: st.mode & 0o777 }
  } catch {
    return null
  }
}

function listDir(p: string): string[] {
  try {
    return readdirSync(p).sort()
  } catch {
    return []
  }
}

function realOr(p: string): string {
  try {
    return realpathSync(p)
  } catch {
    return resolve(p)
  }
}

/** Las carpetas de git de los submódulos (debajo de `modules/`, las que tienen HEAD), hasta MAX_MODULES. */
function moduleDirs(gitDir: string): string[] {
  const out: string[] = []
  const walk = (dir: string, depth: number) => {
    if (out.length >= MAX_MODULES || depth > 6) return
    for (const n of listDir(dir)) {
      const p = join(dir, n)
      let st
      try {
        st = lstatSync(p)
      } catch {
        continue
      }
      if (!st.isDirectory()) continue
      if (save(join(p, "HEAD"))) {
        out.push(p)
        walk(join(p, "modules"), depth + 1)
      } else walk(p, depth + 1)
    }
  }
  walk(join(gitDir, "modules"), 0)
  return out
}

/** Las carpetas de git que se vigilan: la del proyecto, la común (worktree), las de sus worktrees y submódulos. */
export function watchedGitDirs(gitDir: string): string[] {
  const common = realOr(commonDirOf(gitDir))
  const dirs = [gitDir]
  if (common !== gitDir) dirs.push(common)
  for (const base of [...dirs]) {
    for (const w of listDir(join(base, "worktrees"))) dirs.push(join(base, "worktrees", w))
    dirs.push(...moduleDirs(base))
  }
  return [...new Set(dirs)]
}

/** Los hooks de una carpeta (sin los `*.sample`), hasta MAX_HOOKS. */
function hookFiles(h: string): Map<string, Saved> {
  const m = new Map<string, Saved>()
  for (const n of listDir(h).filter((n) => !n.endsWith(".sample")).slice(0, MAX_HOOKS)) {
    const s = save(join(h, n))
    if (s) m.set(n, s)
  }
  return m
}

const WATCHED_FILES = ["config", "config.worktree", "commondir", "gitdir", "info/attributes"]

/** La foto de lo que se vigila del git del proyecto (acotada; nunca sigue enlaces al leer). */
export function gitSnapshot(project: string, o: { maxDirs?: number } = {}): GitState {
  const root = resolve(project)
  const dotGit = join(root, ".git")
  let gitDir: string | null = null
  try {
    const st = lstatSync(dotGit)
    if (st.isDirectory()) gitDir = realOr(dotGit)
    else if (st.isFile()) {
      const g = gitdirOfFile(dotGit)
      gitDir = g ? realOr(g) : null
    }
  } catch {
    gitDir = null
  }
  const files = new Map<string, Saved | null>()
  const hooks = new Map<string, Map<string, Saved>>()
  if (gitDir) {
    for (const d of watchedGitDirs(gitDir)) {
      for (const f of WATCHED_FILES) files.set(join(d, f), save(join(d, f)))
      const h = join(d, "hooks")
      hooks.set(h, hookFiles(h))
    }
  }
  const walk = findGitEntries(root, { maxDirs: o.maxDirs })
  return { project: root, dotGit, gitDir, files, hooks, gitEntries: walk.found, capped: walk.capped }
}

/** ¿La carpeta de p es la misma que su ruta real (sin enlaces en el camino)? Solo entonces se escribe ahí. */
function safeParent(p: string): boolean {
  try {
    return realpathSync(dirname(p)) === dirname(p)
  } catch {
    return false
  }
}

/** Deja p como estaba: lo borra (si no existía) o lo reescribe con su contenido y permisos. Un enlace se quita primero. */
function putBack(p: string, s: Saved | null): void {
  if (!safeParent(p)) return
  try {
    const st = lstatSync(p)
    if (st.isDirectory()) rmSync(p, { recursive: true, force: true })
    else unlinkSync(p)
  } catch {
    // no existe
  }
  if (!s?.data) return
  writeFileSync(p, s.data, { flag: "wx", mode: s.mode || 0o644 })
  chmodSync(p, s.mode || 0o644)
}

/**
 * Compara dos fotos (antes y después de un comando). `problems`: lo que cambió, en inglés (va al modelo y al usuario).
 * `restore()` deshace lo que se puede: config, config.worktree, info/attributes y hooks vuelven a su contenido;
 * commondir/gitdir nuevos se borran y los cambiados se restauran. Los `.git` nuevos del árbol solo se avisan (borrarlos
 * podría perder trabajo). No escribe donde el camino pasa por un enlace (lo avisa).
 */
export function gitCheck(before: GitState, after: GitState): { problems: string[]; restore: () => void } {
  const problems: string[] = []
  const fixes: (() => void)[] = []
  const rel = (p: string) => {
    const r = relative(before.project, p)
    return r && !r.startsWith("..") && !isAbsolute(r) ? r : p
  }
  if (before.gitDir !== after.gitDir) problems.push(`the project's .git now leads to ${after.gitDir ?? "nothing"} (it was ${before.gitDir ?? "nothing"})`)
  const fix = (p: string, s: Saved | null, what: string, done = "restored") => {
    if (!safeParent(p)) {
      problems.push(`${what}; it could not be restored (${dirname(p)} is a link)`)
      return
    }
    if (s && !s.data) {
      problems.push(`${what}; it could not be restored (too big to keep a copy)`)
      return
    }
    problems.push(`${what} (${done})`)
    fixes.push(() => putBack(p, s))
  }
  const same = (a: Saved | null | undefined, b: Saved | null | undefined) => (a?.hash ?? null) === (b?.hash ?? null)
  // solo lo que se vigilaba ANTES: lo que la foto de después agrega (la carpeta común a la que lleva un commondir nuevo,
  // un submódulo o un worktree recién creados) no se toca (podría ser de otro repositorio del usuario). Lo de antes que
  // la de después ya no ve se lee ahora
  const files = new Map<string, Saved | null>()
  for (const p of before.files.keys()) files.set(p, after.files.has(p) ? after.files.get(p)! : save(p))
  const hooks = new Map<string, Map<string, Saved>>()
  for (const h of before.hooks.keys()) hooks.set(h, after.hooks.get(h) ?? hookFiles(h))
  for (const [p, now] of files) {
    const was = before.files.get(p) ?? null
    if (same(was, now)) continue
    const name = p.split("/").pop()!
    if (!was && (name === "commondir" || name === "gitdir")) fix(p, null, `new ${rel(p)}`, "deleted")
    else fix(p, was, `${rel(p)} changed`)
  }
  for (const [h, now] of hooks) {
    const was = before.hooks.get(h) ?? new Map<string, Saved>()
    for (const [n, s] of now) {
      if (same(was.get(n), s)) continue
      const p = join(h, n)
      if (was.has(n)) fix(p, was.get(n)!, `hook ${rel(p)} changed`)
      else fix(p, null, `new hook ${rel(p)}`, "deleted")
    }
    for (const [n, s] of was) if (!now.has(n)) fix(join(h, n), s, `hook ${rel(join(h, n))} was removed`)
  }
  for (const g of after.gitEntries) {
    if (!before.gitEntries.includes(g)) problems.push(`new ${rel(g)}: check it before running git there (it was left in place)`)
  }
  return {
    problems,
    restore: () => {
      for (const f of fixes) {
        try {
          f()
        } catch {
          // de mejor esfuerzo: el aviso ya está en problems
        }
      }
    },
  }
}
