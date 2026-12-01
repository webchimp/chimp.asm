// grep: usa ripgrep si está instalado; si no, una búsqueda propia equivalente (más lenta).
import { existsSync, lstatSync, readdirSync, readFileSync, statSync } from "node:fs"
import { dirname, isAbsolute, join, relative, sep } from "node:path"
import { isProcPath, rgIgnoreProblem } from "./fsguard"
import { SENSITIVE_GLOBS, sensitiveName } from "../control/sensitive-names"
import { SKIP_DIRS } from "./fs"
import { ToolError, type Args, type Tool, type ToolContext, type ToolOutput } from "./types"
import { bool, displayPath, int, isBinary, isInside, resolvePath, str, userPath } from "./util"
import { realpathSync } from "node:fs"

const MAX_COL = 300
const MAX_FILE_BYTES = 2 * 1024 * 1024
const MAX_FILES = 20000
/** Tope de tiempo de rg: un FIFO anidado o un archivo enorme no deben colgar al agente (sin diálogo de por medio). */
export const GREP_TIMEOUT_MS = 30_000

/**
 * Aviso de rg 14 al buscar en un archivo binario NOMBRADO como ruta (`bin.dat: binary file matches (found "\0" byte
 * around offset 7)`); con carpetas rg salta los binarios sin avisar y no hay opción que lo apague para rutas
 * explícitas. Se reconoce la línea completa con la ruta exacta que se le pasó a rg: una coincidencia real siempre
 * trae `ruta:línea:`, así que un texto como `x:binary file matches here` no se confunde.
 */
function binaryNotice(path: string): RegExp | null {
  if (!path) return null
  const esc = path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  return new RegExp(`^${esc}: binary file matches \\([^)]*\\)$`)
}

/**
 * Las entradas absolutas del PATH que no caen en el cwd (un `:` suelto o `.` serían el proyecto). Filtro de texto:
 * revisar cada entrada en disco cuesta segundos con el PATH de WSL (/mnt/c…); el binario que se elige sí se revisa
 * físicamente con isInside.
 */
function trustedPath(cwd: string): string {
  const roots = [cwd]
  try {
    roots.push(realpathSync(cwd))
  } catch {
    // el cwd tal cual basta
  }
  const under = (d: string) => roots.some((r) => d === r || d.startsWith(r.endsWith(sep) ? r : r + sep))
  return (process.env.PATH ?? "")
    .split(":")
    .filter((d) => d !== "" && isAbsolute(d) && !under(d) && !isProcPath(d))
    .join(":")
}

/** Entorno de rg: solo PATH confiable, HOME si está fuera del proyecto, e idioma. */
function minimalEnv(cwd: string): Record<string, string> {
  const env: Record<string, string> = { PATH: "/usr/bin:/bin" }
  const home = process.env.HOME
  if (home && isAbsolute(home) && !isInside(home, cwd)) env.HOME = home
  for (const k of ["LANG", "LANGUAGE", "LC_ALL", "LC_CTYPE"]) {
    const v = process.env[k]
    if (v && !v.includes("/")) env[k] = v
  }
  return env
}

function clip(line: string): string {
  return line.length > MAX_COL ? line.slice(0, MAX_COL) + " …" : line
}

/**
 * Antes de lanzar rg: la ruta dada debe ser un archivo regular o una carpeta (un FIFO cuelga a rg) y, dentro del
 * cwd, los archivos de ignorar que rg abre solos (.ignore, .rgignore, .gitignore, .git/info/exclude, de la carpeta
 * de búsqueda hasta cwd) deben faltar o ser regulares. Los de subcarpetas los acota el tope de tiempo.
 */
function checkRgTarget(given: string, ctx: ToolContext): void {
  const abs = userPath(given || ".", ctx.cwd)
  let st
  try {
    st = statSync(abs)
  } catch (e) {
    throw new ToolError(`cannot search ${abs}: ${(e as NodeJS.ErrnoException).code ?? (e as Error).message}`)
  }
  if (!st.isFile() && !st.isDirectory()) throw new ToolError(`${abs} is not a regular file or directory; refusing to search`)
  if (!isInside(abs, ctx.cwd)) return
  const bad = rgIgnoreProblem(st.isDirectory() ? abs : dirname(abs), ctx.cwd)
  if (bad !== null) throw new ToolError(`${bad} is not a regular file; refusing to search`)
}

export async function withRg(rg: string, a: Args, ctx: ToolContext, max: number, timeoutMs = GREP_TIMEOUT_MS): Promise<ToolOutput> {
  checkRgTarget(str(a, "path"), ctx)
  const args = [rg, "--with-filename", "--line-number", "--no-heading", "--color", "never", "--hidden", "--max-filesize", "2M", "--glob", "!.git", "--glob", "!node_modules"]
  if (bool(a, "ignore_case")) args.push("-i")
  const g = str(a, "glob")
  if (g) args.push("--glob", g)
  // sesión en la nube: los archivos de nombre sensible no se buscan (van después del glob del modelo, que no los reactiva)
  if (ctx.skipSensitive) for (const s of SENSITIVE_GLOBS) args.push("--iglob", "!" + s)
  args.push("-e", str(a, "pattern"))
  // Se le pasa a rg la ruta ya resuelta físicamente (la misma que revisan paths()/isInside), no la cruda.
  const given = str(a, "path") ? rgPath(userPath(str(a, "path"), ctx.cwd), ctx.cwd) : ""
  if (given) args.push("--", given)
  if (ctx.signal.aborted) return { ok: false, output: "[interrupted by the user]" }
  // grep corre sin diálogo dentro del cwd: rg no lee su archivo de configuración (`--no-config`, que con
  // RIPGREP_CONFIG_PATH podría traer `--pre=script`) y corre con un entorno mínimo (sin LD_*, BASH_ENV…).
  args.splice(1, 0, "--no-config")
  const proc = Bun.spawn(args, { cwd: ctx.cwd, env: minimalEnv(ctx.cwd), stdout: "pipe", stderr: "pipe", stdin: "ignore" })
  const abort = () => proc.kill("SIGKILL")
  ctx.signal.addEventListener("abort", abort)
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    proc.kill("SIGKILL")
  }, timeoutMs)
  // Se lee la salida por partes y se corta al pasar el máximo, para no acumular millones de líneas.
  const errP = new Response(proc.stderr).text()
  const lines: string[] = []
  const dec = new TextDecoder()
  const notice = binaryNotice(given)
  const keep = (p: string) => p !== "" && !notice?.test(p)
  let pending = ""
  let capped = false
  try {
    for await (const chunk of proc.stdout as unknown as AsyncIterable<Uint8Array>) {
      pending += dec.decode(chunk, { stream: true })
      const parts = pending.split("\n")
      pending = parts.pop()!
      for (const p of parts) if (keep(p)) lines.push(p)
      if (lines.length > max) {
        capped = true
        proc.kill("SIGKILL")
        break
      }
    }
  } finally {
    clearTimeout(timer)
    ctx.signal.removeEventListener("abort", abort)
  }
  if (!capped && !timedOut && keep(pending)) lines.push(pending)
  if (ctx.signal.aborted) return { ok: false, output: "[interrupted by the user]" }
  const [err, code] = await Promise.all([errP, proc.exited])
  if (timedOut) {
    const out = format(lines, max, capped)
    const note = `[search stopped after ${timeoutMs / 1000} s]`
    return { ...out, output: lines.length ? `${out.output}\n${note}` : note }
  }
  if (code === 2 && !capped && lines.length === 0) throw new ToolError(`rg: ${err.trim()}`)
  return format(lines, max, capped)
}

function format(lines: string[], max: number, capped = false): ToolOutput {
  if (lines.length === 0) return { ok: true, output: "(no matches)" }
  const shown = lines.slice(0, max).map(clip)
  const more = lines.length > max ? `\n(${capped ? "more matches" : `${lines.length - max} more matches`} not shown; narrow the search)` : ""
  return { ok: true, output: shown.join("\n") + more }
}

/** Reglas de un .gitignore (versión simple: comentarios, !, / inicial y final, *, **, ?). */
interface IgnoreRule {
  negate: boolean
  dirOnly: boolean
  anchored: boolean
  glob: Bun.Glob
}

function parseGitignore(text: string): IgnoreRule[] {
  const rules: IgnoreRule[] = []
  for (let raw of text.split(/\r?\n/)) {
    raw = raw.replace(/(?<!\\)\s+$/, "")
    if (raw === "" || raw.startsWith("#")) continue
    let negate = false
    if (raw.startsWith("!")) {
      negate = true
      raw = raw.slice(1)
    }
    let dirOnly = false
    if (raw.endsWith("/")) {
      dirOnly = true
      raw = raw.slice(0, -1)
    }
    const anchored = raw.includes("/")
    raw = raw.replace(/^\//, "")
    if (raw === "") continue
    rules.push({ negate, dirOnly, anchored, glob: new Bun.Glob(raw) })
  }
  return rules
}

/** Reglas por carpeta, cargadas bajo demanda: cada una aplica a lo que está debajo de su carpeta. */
class Ignorer {
  private cache = new Map<string, IgnoreRule[]>()
  private chain: { dir: string; rules: IgnoreRule[] }[] = []
  constructor(private base: string) {}
  private rulesFor(dir: string): IgnoreRule[] {
    let r = this.cache.get(dir)
    if (!r) {
      const f = join(dir, ".gitignore")
      try {
        // lstat y archivo regular: un .gitignore FIFO (o enlace a /dev/zero) colgaría esta lectura síncrona.
        const st = lstatSync(f, { throwIfNoEntry: false })
        r = st && st.isFile() && st.size < 1_000_000 ? parseGitignore(readFileSync(f, "utf8")) : []
      } catch {
        r = []
      }
      this.cache.set(dir, r)
    }
    return r
  }
  /** Prepara las reglas de `dir` y de sus ancestros hasta la base de la búsqueda. */
  enter(dir: string): void {
    const dirs: string[] = []
    let cur = dir
    for (;;) {
      dirs.unshift(cur)
      if (cur === this.base) break
      const up = join(cur, "..")
      if (up === cur || !up.startsWith(this.base)) break
      cur = up
    }
    this.chain = dirs.map((d) => ({ dir: d, rules: this.rulesFor(d) })).filter((c) => c.rules.length)
  }
  ignored(abs: string, name: string, isDir: boolean): boolean {
    let result = false
    for (const { dir, rules } of this.chain) {
      const rel = relative(dir, abs)
      for (const r of rules) {
        if (r.dirOnly && !isDir) continue
        if (r.glob.match(r.anchored ? rel : name) || (!r.anchored && r.glob.match(rel))) result = !r.negate
      }
    }
    return result
  }
}

/** Recorre root (sin seguir enlaces simbólicos, respetando .gitignore) y devuelve archivos ordenados. */
function listFiles(root: string, ctx: ToolContext, skipSensitive = false): { files: string[]; truncated: boolean; skipped: number } {
  const rst = statSync(root)
  if (rst.isFile()) return { files: [root], truncated: false, skipped: 0 }
  if (!rst.isDirectory()) throw new ToolError(`${root} is not a regular file or directory`)
  const files: string[] = []
  let skipped = 0
  const ign = new Ignorer(root)
  const stack = [root]
  while (stack.length && files.length < MAX_FILES && !ctx.signal.aborted) {
    const dir = stack.pop()!
    ign.enter(dir)
    let ents
    try {
      ents = readdirSync(dir, { withFileTypes: true })
    } catch {
      skipped++
      continue
    }
    for (const e of ents) {
      const p = join(dir, e.name)
      // Dirent no sigue enlaces: un enlace no es ni archivo ni carpeta aquí, así que se omite.
      if (skipSensitive && sensitiveName(e.name)) continue
      if (e.isDirectory()) {
        if (!SKIP_DIRS.has(e.name) && !ign.ignored(p, e.name, true)) stack.push(p)
      } else if (e.isFile()) {
        if (!ign.ignored(p, e.name, false)) files.push(p)
      }
    }
  }
  return { files: files.sort(), truncated: stack.length > 0 && files.length >= MAX_FILES, skipped }
}

export function grepFallback(a: Args, ctx: ToolContext, max: number): ToolOutput {
  const root = userPath(str(a, "path", "."), ctx.cwd)
  if (!existsSync(root)) throw new ToolError(`path not found: ${root}`)
  let re: RegExp
  try {
    re = new RegExp(str(a, "pattern"), bool(a, "ignore_case") ? "i" : "")
  } catch (e) {
    throw new ToolError(`invalid regular expression: ${(e as Error).message}`)
  }
  const g = str(a, "glob")
  const matcher = g ? new Bun.Glob(g) : null
  const lines: string[] = []
  const listing = listFiles(root, ctx, ctx.skipSensitive === true)
  for (const abs of listing.files) {
    if (ctx.signal.aborted || lines.length > max) break
    const rel = displayPath(abs, ctx.cwd)
    if (matcher && !matcher.match(rel) && !matcher.match(abs.split("/").at(-1)!)) continue
    let buf: Buffer
    try {
      const st = statSync(abs)
      // Solo archivos regulares: leer un FIFO o un dispositivo congelaría el proceso.
      if (!st.isFile() || st.size > MAX_FILE_BYTES) continue
      buf = readFileSync(abs)
    } catch {
      continue
    }
    if (isBinary(buf)) continue
    const text = buf.toString("utf8").split("\n")
    for (let i = 0; i < text.length && lines.length <= max; i++) {
      if (re.test(text[i]!)) lines.push(`${rel}:${i + 1}:${text[i]}`)
    }
  }
  const out = format(lines, max)
  const notes: string[] = []
  if (listing.truncated) notes.push(`search stopped after ${MAX_FILES} files; narrow path or glob`)
  if (listing.skipped) notes.push(`${listing.skipped} director${listing.skipped === 1 ? "y" : "ies"} skipped (permission denied)`)
  return notes.length ? { ...out, output: out.output + `
(${notes.join("; ")})` } : out
}

/** Se agrega al resultado de una búsqueda en carpeta durante una sesión en la nube (los archivos sensibles se saltan). */
export const SENSITIVE_NOTE = "(sensitive files such as .env are skipped in cloud sessions; read one explicitly with read_file to be asked)"

export const grep: Tool = {
  spec: {
    name: "grep",
    description:
      "Search file contents with a regular expression. Returns matching lines as path:line:text. Skips .git and node_modules.",
    parameters: {
      type: "object",
      properties: {
        pattern: { type: "string", description: "Regular expression (ripgrep / JavaScript syntax)." },
        path: { type: "string", description: "File or directory to search. Default: the working directory." },
        glob: { type: "string", description: "Only search files matching this glob, e.g. *.ts" },
        ignore_case: { type: "boolean", description: "Case-insensitive search." },
        max_results: { type: "integer", description: "Maximum matching lines to return. Default 200." },
      },
      required: ["pattern"],
    },
  },
  short: {
    description: "Search file contents with a regex; returns path:line:text.",
    params: {
      pattern: "Regex (ripgrep syntax).",
      path: "File or directory.",
      glob: "Only files matching, e.g. *.ts",
      ignore_case: "Case-insensitive.",
      max_results: "Max lines (default 200).",
    },
  },
  kind: "read",
  icon: "⌕",
  summary: (a) => str(a, "pattern") + (str(a, "path") ? `  in ${str(a, "path")}` : ""),
  paths: (a, cwd) => [resolvePath(str(a, "path", "."), cwd)],
  async run(a, ctx) {
    const max = Math.max(1, int(a, "max_results", 200))
    if (str(a, "path")) userPath(str(a, "path"), ctx.cwd)
    if (ctx.signal.aborted) return { ok: false, output: "[interrupted by the user]" }
    const rg = Bun.which("rg", { PATH: trustedPath(ctx.cwd) })
    const out = rg && !isInside(rg, ctx.cwd) && !isProcPath(rg) ? await withRg(rg, a, ctx, max) : grepFallback(a, ctx, max)
    return ctx.skipSensitive && out.ok ? { ...out, output: out.output + "\n" + SENSITIVE_NOTE } : out
  },
}

/** La ruta para rg: relativa al cwd (salida legible) si queda dentro; absoluta si no. */
function rgPath(abs: string, cwd: string): string {
  let real = cwd
  try {
    real = realpathSync(cwd)
  } catch {
    // se usa tal cual
  }
  const rel = relative(real, abs)
  if (rel === "") return "."
  return rel === ".." || rel.startsWith(".." + sep) || isAbsolute(rel) ? abs : rel
}
