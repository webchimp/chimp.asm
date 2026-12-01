// Herramientas de archivos: read_file, write_file, edit_file, list_dir, glob.
import { pathToFiletype } from "@opentui/core"
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, type Dirent, type Stats } from "node:fs"
import { lstat, open, readdir, realpath, stat } from "node:fs/promises"
import { dirname, isAbsolute, join } from "node:path"
import { ToolError, type Args, type Preview, type Tool, type ToolContext } from "./types"
import {
  byteChangeNote,
  checkBase,
  contentHash,
  diffStats,
  displayPath,
  int,
  isInside,
  resolvePath,
  str,
  unifiedDiff,
  userPath,
  writeAtomic,
} from "./util"

const MAX_READ_BYTES = 5 * 1024 * 1024
const MAX_LINE = 2000
/** Tope de lo que devuelve una lectura por rango de un archivo grande. */
const MAX_RANGE_CHARS = 512 * 1024
/** Hasta este tamaño se cuentan las líneas de un archivo grande para el mensaje de error. */
const MAX_COUNT_BYTES = 256 * 1024 * 1024

/** Estado de un archivo que debe ser regular (los FIFO y dispositivos congelarían el proceso al leerlos). */
function statRegular(abs: string): Stats {
  if (!existsSync(abs)) throw new ToolError(`file not found: ${abs}`)
  const st = statSync(abs)
  if (st.isDirectory()) throw new ToolError(`${abs} is a directory (use list_dir)`)
  if (!st.isFile()) throw new ToolError(`${abs} is not a regular file (device, pipe or socket)`)
  return st
}

/** Lee un archivo de texto UTF-8; rechaza directorios, archivos no regulares, binarios, UTF-8 inválido y archivos enormes. */
function readText(abs: string): string {
  const st = statRegular(abs)
  if (st.size > MAX_READ_BYTES) throw new ToolError(`${abs} is ${st.size} bytes; files over ${MAX_READ_BYTES} bytes cannot be edited or overwritten by these tools`)
  const buf = readFileSync(abs)
  // Un NUL en cualquier parte (no solo al principio) = binario; igual que la lectura por rango de archivos grandes.
  if (buf.indexOf(0) >= 0) throw new ToolError(`${abs} looks like a binary file`)
  const text = buf.toString("utf8")
  // Si al volver a codificar no sale lo mismo, el archivo no es UTF-8 y escribirlo lo corrompería.
  if (!Buffer.from(text, "utf8").equals(buf)) throw new ToolError(`${abs} is not valid UTF-8 text`)
  return text
}

function formatLine(n: number, l: string): string {
  const clean = l.endsWith("\r") ? l.slice(0, -1) : l
  const line = clean.length > MAX_LINE ? clean.slice(0, MAX_LINE) + " …[line truncated]" : clean
  return `${String(n).padStart(6)}\t${line}`
}

/** Recorre un archivo grande por bloques (sin bloquear el proceso) y devuelve solo las líneas pedidas. */
async function scanRange(abs: string, offset: number, limit: number, signal: AbortSignal) {
  const fh = await open(abs, "r")
  try {
    const buf = Buffer.allocUnsafe(256 * 1024)
    const lines: string[] = []
    let lineNo = 1
    let cur: Buffer[] = []
    let curBytes = 0
    let partial = false
    let eof = false
    let outChars = 0
    const finish = () => {
      if (lineNo >= offset) {
        let s = Buffer.concat(cur).toString("utf8")
        // Igual que la lectura normal: el BOM no se muestra.
        if (lineNo === 1 && s.charCodeAt(0) === 0xfeff) s = s.slice(1)
        lines.push(s)
        outChars += Math.min(s.length, MAX_LINE + 20) + 8
      }
      cur = []
      curBytes = 0
    }
    scan: for (;;) {
      if (signal.aborted) throw new ToolError("interrupted")
      const { bytesRead } = await fh.read(buf, 0, buf.length, null)
      if (bytesRead === 0) {
        eof = true
        break
      }
      // Un NUL en cualquier bloque leído (hasta donde termina el rango) = binario, como en la lectura normal.
      if (buf.subarray(0, bytesRead).indexOf(0) >= 0) throw new ToolError(`${abs} looks like a binary file`)
      let pos = 0
      while (pos < bytesRead) {
        const nl = buf.indexOf(10, pos)
        const end = nl < 0 || nl >= bytesRead ? bytesRead : nl
        if (end > pos) {
          partial = true
          if (lineNo >= offset && curBytes < MAX_LINE * 4) {
            const piece = Buffer.from(buf.subarray(pos, Math.min(end, pos + MAX_LINE * 4 - curBytes)))
            cur.push(piece)
            curBytes += piece.length
          }
        }
        if (end === bytesRead) break
        finish()
        lineNo++
        partial = false
        pos = end + 1
        if (lines.length >= limit || outChars > MAX_RANGE_CHARS) {
          // ¿Queda algo después? Si el rango acabó justo en la última línea, no hay que decir "continue".
          if (pos >= bytesRead && (await fh.read(buf, 0, 1, null)).bytesRead === 0) eof = true
          break scan
        }
      }
    }
    if (eof && partial) {
      finish()
      lineNo++
    }
    return { lines, eof, total: eof ? lineNo - 1 : undefined }
  } finally {
    await fh.close()
  }
}

async function countLines(abs: string, signal: AbortSignal): Promise<number> {
  const fh = await open(abs, "r")
  try {
    const buf = Buffer.allocUnsafe(1024 * 1024)
    let n = 0
    let last = 10
    for (;;) {
      if (signal.aborted) throw new ToolError("interrupted")
      const { bytesRead } = await fh.read(buf, 0, buf.length, null)
      if (bytesRead === 0) break
      for (let p = buf.indexOf(10); p >= 0 && p < bytesRead; p = buf.indexOf(10, p + 1)) n++
      last = buf[bytesRead - 1]!
    }
    return last === 10 ? n : n + 1
  } finally {
    await fh.close()
  }
}

export const readFile: Tool = {
  spec: {
    name: "read_file",
    description:
      "Read a text file. Returns the lines numbered like `cat -n`. Use offset and limit to read part of a large file.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "File path, relative to the working directory or absolute." },
        offset: { type: "integer", description: "First line to read (1-based). Default 1." },
        limit: { type: "integer", description: "Maximum number of lines. Default 400." },
      },
      required: ["path"],
    },
  },
  short: {
    description: "Read a text file; lines are numbered. offset/limit read part of a big file.",
    params: { path: "File path.", offset: "First line (1-based).", limit: "Max lines (default 400)." },
  },
  kind: "read",
  icon: "◇",
  summary: (a) => str(a, "path"),
  paths: (a, cwd) => [resolvePath(str(a, "path"), cwd)],
  async run(a, ctx) {
    const abs = userPath(str(a, "path"), ctx.cwd)
    const st = statRegular(abs)
    const offset = Math.max(1, int(a, "offset", 1))
    const limit = Math.max(1, int(a, "limit", 400))
    if (st.size > MAX_READ_BYTES) {
      if (typeof a.offset !== "number" && typeof a.limit !== "number") {
        const n = st.size <= MAX_COUNT_BYTES ? ` and ${await countLines(abs, ctx.signal)} lines` : ""
        throw new ToolError(`${abs} is large (${st.size} bytes${n}); call read_file again with offset and limit to read part of it, e.g. offset 1, limit 400`)
      }
      const r = await scanRange(abs, offset, limit, ctx.signal)
      if (r.lines.length === 0) return { ok: true, output: r.total !== undefined ? `(no lines: the file has ${r.total} lines)` : "(no lines)" }
      const body = r.lines.map((l, i) => formatLine(offset + i, l)).join("\n")
      const end = offset + r.lines.length - 1
      const tail =
        r.eof && r.total !== undefined
          ? end < r.total
            ? `\n(showing lines ${offset}-${end} of ${r.total})`
            : ""
          : `\n(showing lines ${offset}-${end}; the file has more lines, continue with offset ${end + 1})`
      return { ok: true, output: body + tail }
    }
    const raw = readText(abs)
    const text = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw
    if (text === "") return { ok: true, output: "(empty file)" }
    const lines = text.split("\n")
    if (lines.length > 1 && lines.at(-1) === "") lines.pop()
    const slice = lines.slice(offset - 1, offset - 1 + limit)
    if (slice.length === 0) return { ok: true, output: `(no lines: the file has ${lines.length} lines)` }
    const body = slice.map((l, i) => formatLine(offset + i, l)).join("\n")
    const end = offset + slice.length - 1
    const more = end < lines.length ? `\n(showing lines ${offset}-${end} of ${lines.length})` : ""
    return { ok: true, output: body + more }
  },
}

function lf(s: string): string {
  const t = s.replace(/\r\n/g, "\n")
  return t.charCodeAt(0) === 0xfeff ? t.slice(1) : t
}

function diffPreview(abs: string, before: string, after: string, cwd: string, baseHash: string): Preview {
  const shown = displayPath(abs, cwd)
  return {
    kind: "diff",
    path: shown,
    diff: unifiedDiff(shown, lf(before), lf(after)),
    filetype: pathToFiletype(abs),
    note: byteChangeNote(before, after),
    baseHash,
  }
}

function noteSuffix(d: Preview): string {
  return d.kind === "diff" && d.note ? ` ${d.note}` : ""
}

const MARKER = /\[REDACTED:[A-Za-z0-9_-]*\]?/g

/** Cuántas veces aparece cada marcador (o un "[REDACTED:" suelto) en `text`. */
function markerCounts(text: string): Map<string, number> {
  const n = new Map<string, number>()
  for (const m of text.match(MARKER) ?? []) n.set(m, (n.get(m) ?? 0) + 1)
  return n
}

/**
 * El modelo ve [REDACTED:<tipo>] donde había una llave (net/egress.ts la quita de lo que se manda al proveedor). Si lo
 * copiara al escribir, el archivo perdería la llave real. Por eso, para cada marcador (o un "[REDACTED:" suelto), el
 * texto nuevo no puede tenerlo más veces que el anterior: write_file compara el contenido con el archivo de antes (nada,
 * si es nuevo) y edit_file compara new_string con old_string. Contar (y no solo ver si ya estaba) importa: un archivo
 * que menciona el marcador en su documentación y además tiene una llave real se ve con dos marcadores, y reescribirlo
 * tal cual lo ve el modelo cambiaría la llave por el marcador.
 */
function checkRedactionMarkers(text: string, before: string, abs: string, ctx: ToolContext): void {
  const had = markerCounts(before)
  for (const [m, k] of markerCounts(text))
    if (k > (had.get(m) ?? 0))
      throw new ToolError(
        `${m} is a redaction placeholder (a secret was hidden from you there), not real text; do not write it to ${displayPath(abs, ctx.cwd)}. ` +
          "Leave the lines that contain it unchanged (with edit_file, choose an old_string that does not include them; prefer edit_file over rewriting the whole file) or ask the user to edit them",
      )
}

function writeTarget(a: Args, ctx: ToolContext): string {
  const p = str(a, "path")
  if (/[/\\]$/.test(p)) throw new ToolError(`"${p}" ends with a slash, so it is a directory; give a file path`)
  return userPath(p, ctx.cwd)
}

export const writeFile: Tool = {
  spec: {
    name: "write_file",
    description:
      "Create a file or overwrite it completely with the given content. Prefer edit_file to change part of an existing file.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "File path, relative to the working directory or absolute." },
        content: { type: "string", description: "The full new content of the file." },
      },
      required: ["path", "content"],
    },
  },
  short: { description: "Create or fully overwrite a file.", params: { path: "File path.", content: "Full new content." } },
  kind: "write",
  icon: "✎",
  summary: (a) => str(a, "path"),
  paths: (a, cwd) => [resolvePath(str(a, "path"), cwd)],
  async preview(a, ctx) {
    try {
      const abs = writeTarget(a, ctx)
      const existed = existsSync(abs)
      const before = existed ? readText(abs) : ""
      checkRedactionMarkers(str(a, "content"), before, abs, ctx)
      return diffPreview(abs, before, str(a, "content"), ctx.cwd, contentHash(abs, existed ? before : null))
    } catch (err) {
      return { kind: "error", message: (err as Error).message }
    }
  },
  async run(a, ctx, opts) {
    const abs = writeTarget(a, ctx)
    const existed = existsSync(abs)
    const before = existed ? readText(abs) : ""
    checkBase(opts?.expectedHash, abs, existed ? before : null)
    const content = str(a, "content")
    checkRedactionMarkers(content, before, abs, ctx)
    mkdirSync(dirname(abs), { recursive: true })
    const wnote = writeAtomic(abs, content)
    const display = diffPreview(abs, before, content, ctx.cwd, contentHash(abs, existed ? before : null))
    const n = content === "" ? 0 : content.split("\n").length - (content.endsWith("\n") ? 1 : 0)
    return { ok: true, output: `${existed ? "Overwrote" : "Created"} ${displayPath(abs, ctx.cwd)} (${n} lines)${noteSuffix(display)}${wnote ? ` ${wnote}` : ""}`, display }
  },
}

/** Cuenta apariciones, incluidas las que se solapan ("aa" en "aaa" son 2): así lo ambiguo no pasa por único. */
function countOccurrences(hay: string, needle: string): number {
  let n = 0
  let i = 0
  while ((i = hay.indexOf(needle, i)) >= 0) {
    n++
    i += 1
  }
  return n
}

function applyEdit(a: Args, ctx: ToolContext): { abs: string; before: string; after: string; count: number } {
  const abs = userPath(str(a, "path"), ctx.cwd)
  const before = readText(abs)
  let oldS = str(a, "old_string")
  let newS = str(a, "new_string")
  if (oldS === "") throw new ToolError("old_string is empty; use write_file to create a file")
  if (oldS === newS) throw new ToolError("old_string and new_string are identical")
  checkRedactionMarkers(newS, oldS, abs, ctx)
  // Archivo con CRLF: el modelo escribe LF; se adapta para que el reemplazo coincida y se conserve el CRLF.
  if (before.includes("\r\n")) {
    oldS = oldS.replace(/\r?\n/g, "\r\n")
    newS = newS.replace(/\r?\n/g, "\r\n")
  }
  const found = countOccurrences(before, oldS)
  if (found === 0) throw new ToolError(`old_string was not found in ${displayPath(abs, ctx.cwd)}; read the file again and copy the text exactly`)
  if (found > 1 && a.replace_all !== true)
    throw new ToolError(`old_string appears ${found} times in ${displayPath(abs, ctx.cwd)}; add surrounding context to make it unique or set replace_all`)
  const all = a.replace_all === true
  const after = all ? before.split(oldS).join(newS) : before.replace(oldS, () => newS)
  return { abs, before, after, count: all ? before.split(oldS).length - 1 : 1 }
}

export const editFile: Tool = {
  spec: {
    name: "edit_file",
    description:
      "Replace an exact piece of text in a file. old_string must match the file exactly (whitespace included) and appear once, unless replace_all is true.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "File path, relative to the working directory or absolute." },
        old_string: { type: "string", description: "The exact text to replace." },
        new_string: { type: "string", description: "The replacement text." },
        replace_all: { type: "boolean", description: "Replace every occurrence. Default false." },
      },
      required: ["path", "old_string", "new_string"],
    },
  },
  short: {
    description: "Replace exact text in a file; old_string must match once unless replace_all.",
    params: { path: "File path.", old_string: "Exact text to replace.", new_string: "Replacement.", replace_all: "Replace every match." },
  },
  kind: "write",
  icon: "✎",
  summary: (a) => str(a, "path"),
  paths: (a, cwd) => [resolvePath(str(a, "path"), cwd)],
  async preview(a, ctx) {
    try {
      const e = applyEdit(a, ctx)
      return diffPreview(e.abs, e.before, e.after, ctx.cwd, contentHash(e.abs, e.before))
    } catch (err) {
      return { kind: "error", message: (err as Error).message }
    }
  },
  async run(a, ctx, opts) {
    const e = applyEdit(a, ctx)
    checkBase(opts?.expectedHash, e.abs, e.before)
    const wnote = writeAtomic(e.abs, e.after)
    const display = diffPreview(e.abs, e.before, e.after, ctx.cwd, contentHash(e.abs, e.before))
    const st = diffStats(display.kind === "diff" ? display.diff : "")
    return {
      ok: true,
      output: `Edited ${displayPath(e.abs, ctx.cwd)}: ${e.count} replacement${e.count === 1 ? "" : "s"} (+${st.added} -${st.removed} lines)${noteSuffix(display)}${wnote ? ` ${wnote}` : ""}`,
      display,
    }
  },
}

const MAX_ENTRIES = 500

export const listDir: Tool = {
  spec: {
    name: "list_dir",
    description: "List the entries of a directory. Directories end with /.",
    parameters: {
      type: "object",
      properties: { path: { type: "string", description: "Directory path. Default: the working directory." } },
    },
  },
  short: { description: "List a directory; folders end with /.", params: { path: "Directory (default: working dir)." } },
  kind: "read",
  icon: "▤",
  summary: (a) => str(a, "path", "."),
  paths: (a, cwd) => [resolvePath(str(a, "path", "."), cwd)],
  async run(a, ctx) {
    const abs = userPath(str(a, "path", "."), ctx.cwd)
    if (!existsSync(abs)) throw new ToolError(`directory not found: ${abs}`)
    if (!statSync(abs).isDirectory()) throw new ToolError(`${abs} is not a directory`)
    const ents = readdirSync(abs, { withFileTypes: true })
      .map((e) => (e.isDirectory() ? e.name + "/" : e.name))
      .sort((x, y) => x.localeCompare(y))
    const shown = ents.slice(0, MAX_ENTRIES)
    const more = ents.length > MAX_ENTRIES ? `\n(${ents.length - MAX_ENTRIES} more entries not shown)` : ""
    return { ok: true, output: (shown.join("\n") || "(empty directory)") + more }
  },
}

export const SKIP_DIRS = new Set([".git", "node_modules"])

const GLOB_CAP = MAX_ENTRIES * 4
const GLOB_CONCURRENCY = 16
/** Caracteres especiales de Bun.Glob (incluye extglob: `+(…)`, `@(…)`, `!(…)`) y el escape. */
const GLOB_META = /[*?[\]{}()!+@\\]/
const INTERRUPTED = { ok: false, output: "[interrupted by the user]" }

const permDenied = (e: unknown) => {
  const c = (e as NodeJS.ErrnoException | undefined)?.code
  return c === "EACCES" || c === "EPERM"
}

/** Quita los segmentos `.` (`./*.ts`, `./src/**`, `src/./x.ts`) y las barras repetidas; conserva una barra final. */
export function normalizeGlob(pattern: string): string {
  const segs = pattern.split("/")
  return segs.filter((s, i) => s !== "." && (s !== "" || i === segs.length - 1)).join("/")
}

/** ¿Hay una "/" dentro de {…}, (…) o […]? Entonces el patrón no se puede partir por segmentos. */
function slashInGroup(p: string): boolean {
  let depth = 0
  for (let i = 0; i < p.length; i++) {
    const c = p[i]
    if (c === "\\") i++
    else if (c === "{" || c === "(" || c === "[") depth++
    else if ((c === "}" || c === ")" || c === "]") && depth > 0) depth--
    else if (c === "/" && depth > 0) return true
  }
  return false
}

/** Un segmento del patrón: `**` (cualquier número de carpetas) o un glob de un solo nombre. */
type SegMatcher = "**" | Bun.Glob

/**
 * Plan del recorrido: `prefix` son los segmentos literales del principio (se baja directo a esa carpeta) y `rest`
 * decide en qué carpetas vale la pena entrar (null = sin poda). Es conservador: solo se descarta una carpeta si
 * ninguna ruta debajo de ella puede coincidir; la decisión final siempre es Bun.Glob.match sobre la ruta completa.
 */
function globPlan(pattern: string): { prefix: string[]; rest: SegMatcher[] | null } {
  // `\/` (barra escapada) no parte segmentos igual que Bun.Glob: sin poda.
  if (pattern.startsWith("!") || pattern.includes("\\/") || slashInGroup(pattern)) return { prefix: [], rest: null }
  const segs = pattern.split("/")
  let k = 0
  while (k < segs.length - 1 && !GLOB_META.test(segs[k]!)) k++
  // Un `**` pegado a otro texto (`a**b`) se trata como `**`: de más, nunca de menos.
  return { prefix: segs.slice(0, k), rest: segs.slice(k).map((s) => (s.includes("**") ? "**" : new Bun.Glob(s))) }
}

/** Agrega a los estados los que se alcanzan saltando `**` que no consumen ninguna carpeta. */
function closure(rest: SegMatcher[], states: number[]): number[] {
  const out = new Set<number>()
  const add = (i: number): void => {
    if (out.has(i)) return
    out.add(i)
    if (i < rest.length && rest[i] === "**") add(i + 1)
  }
  for (const s of states) add(s)
  return [...out]
}

/** Estados tras entrar en la carpeta `name` (vacío = debajo no puede haber coincidencias). */
function stepDir(rest: SegMatcher[], states: number[], name: string): number[] {
  const next: number[] = []
  for (const i of states) {
    if (i >= rest.length) continue
    const m = rest[i]!
    if (m === "**") next.push(i)
    else if (i < rest.length - 1 && m.match(name)) next.push(i + 1)
  }
  return next.length ? closure(rest, next) : next
}

const byName = (x: Dirent, y: Dirent) => (x.name < y.name ? -1 : x.name > y.name ? 1 : 0)

/**
 * Recorrido asíncrono de glob (no congela la interfaz y atiende Esc). Garantías:
 * - no sigue enlaces a carpetas (ni en el prefijo literal), así que no sale de la raíz ni entra en ciclos;
 * - un enlace a archivo cuenta solo si su destino real queda dentro de la raíz (se listan, es lo esperado);
 * - no entra en SKIP_DIRS (.git, node_modules), ni siquiera si el patrón las nombra;
 * - una carpeta ilegible (EACCES/EPERM) se salta y se cuenta para el aviso;
 * - empieza en el prefijo literal más largo y solo baja a carpetas que pueden coincidir con el resto.
 */
async function walkGlob(root: string, pattern: string, signal: AbortSignal) {
  const res = { found: [] as string[], skipped: 0, aborted: false }
  const g = new Bun.Glob(pattern)
  const realRoot = realpathSync(root)
  const { prefix, rest } = globPlan(pattern)
  let start = root
  for (const comp of prefix) {
    if (SKIP_DIRS.has(comp)) return res
    start = join(start, comp)
    try {
      // lstat: un enlace a carpeta no es carpeta aquí, igual que en el recorrido.
      if (!(await lstat(start)).isDirectory()) return res
    } catch (e) {
      if (permDenied(e)) res.skipped++
      return res
    }
  }
  type Item = { dir: string; rel: string; states: number[] }
  const stack: Item[] = [{ dir: start, rel: prefix.join("/"), states: rest ? closure(rest, [0]) : [] }]
  let seen = 0
  let active = 0
  let stop = false

  /** Procesa las entradas de una carpeta: archivos que coinciden y subcarpetas a visitar. */
  const visit = async ({ dir, rel, states }: Item, ents: Dirent[]): Promise<void> => {
    ents.sort(byName)
    const subdirs: Item[] = []
    for (const e of ents) {
      // Carpetas enormes: cede el turno cada 1024 entradas.
      if ((++seen & 1023) === 0) await new Promise((r) => setImmediate(r))
      if (stop) return
      const r = rel ? `${rel}/${e.name}` : e.name
      if (e.isDirectory()) {
        if (SKIP_DIRS.has(e.name)) continue
        const next = rest ? stepDir(rest, states, e.name) : states
        if (!rest || next.length) subdirs.push({ dir: join(dir, e.name), rel: r, states: next })
      } else if (e.isFile() || e.isSymbolicLink()) {
        if (!g.match(r)) continue
        if (e.isSymbolicLink()) {
          try {
            const abs = join(dir, e.name)
            if (!(await stat(abs)).isFile() || !isInside(await realpath(abs), realRoot)) continue
          } catch {
            continue
          }
          if (stop) return
        }
        res.found.push(r)
        if (res.found.length > GLOB_CAP) stop = true
      }
    }
    // Orden alfabético al sacar de la pila (aproximado: hay varias carpetas en vuelo).
    for (let i = subdirs.length - 1; i >= 0; i--) stack.push(subdirs[i]!)
  }

  // Hasta GLOB_CONCURRENCY lecturas de carpeta a la vez (en /mnt/d de WSL es 5 veces más rápido que una por una).
  // Esc o el tope terminan la espera al momento; las lecturas que sigan en vuelo ven `stop` y no tocan nada.
  await new Promise<void>((done) => {
    const onAbort = () => {
      stop = true
      res.aborted = true
      done()
    }
    if (signal.aborted) return onAbort()
    signal.addEventListener("abort", onAbort, { once: true })
    const finish = () => {
      signal.removeEventListener("abort", onAbort)
      done()
    }
    const pump = (): void => {
      if (stop) return finish()
      while (active < GLOB_CONCURRENCY && stack.length) {
        const it = stack.pop()!
        active++
        readdir(it.dir, { withFileTypes: true })
          .then(
            (ents) => (stop ? undefined : visit(it, ents)),
            (e) => {
              if (permDenied(e)) res.skipped++
            },
          )
          .catch(() => {})
          .finally(() => {
            active--
            pump()
          })
      }
      if (active === 0) finish()
    }
    pump()
  })
  return res
}

export const glob: Tool = {
  spec: {
    name: "glob",
    description:
      "Find files whose path matches a glob pattern such as src/**/*.ts. The pattern is relative to path and cannot start with / or contain ..; use the path argument to search elsewhere. Skips .git and node_modules; symlinks to files inside path are listed, symlinked directories are not followed.",
    parameters: {
      type: "object",
      properties: {
        pattern: { type: "string", description: "Glob pattern, relative to path (no leading / and no .. segments)." },
        path: { type: "string", description: "Directory to search. Default: the working directory." },
      },
      required: ["pattern"],
    },
  },
  short: {
    description: "Find files by glob, e.g. src/**/*.ts (relative; no leading / or ..).",
    params: { pattern: "Glob pattern.", path: "Directory (default: working dir)." },
  },
  kind: "read",
  icon: "✱",
  summary: (a) => str(a, "pattern"),
  // El patrón no puede salir de `path` (se rechazan los absolutos y los `..`), así que la única carpeta leída es esa.
  paths: (a, cwd) => [resolvePath(str(a, "path", "."), cwd)],
  async run(a, ctx) {
    const raw = str(a, "pattern")
    if (isAbsolute(raw) || /^[A-Za-z]:[\\/]/.test(raw) || raw.startsWith("~"))
      throw new ToolError(
        "the glob pattern must be relative to path; to search another directory pass it in the path argument" +
          (raw.startsWith("~") ? "; to match files whose name starts with ~, write ./~name" : ""),
      )
    if (raw.split(/[\\/]/).includes(".."))
      throw new ToolError("the glob pattern cannot contain .. segments; to search another directory pass it in the path argument")
    const pattern = normalizeGlob(raw)
    if (pattern === "") throw new ToolError("the glob pattern is empty; use * for the files in path")
    const root = userPath(str(a, "path", "."), ctx.cwd)
    if (!existsSync(root)) throw new ToolError(`directory not found: ${root}`)
    if (!statSync(root).isDirectory()) throw new ToolError(`${root} is not a directory`)
    if (ctx.signal.aborted) return INTERRUPTED
    const r = await walkGlob(root, pattern, ctx.signal)
    if (r.aborted) return INTERRUPTED
    const found = r.found.sort()
    const shown = found.slice(0, MAX_ENTRIES)
    const notes: string[] = []
    if (found.length > MAX_ENTRIES) notes.push(`more than ${MAX_ENTRIES} matches; narrow the pattern`)
    if (r.skipped) notes.push(`${r.skipped} director${r.skipped === 1 ? "y" : "ies"} skipped (permission denied)`)
    return { ok: true, output: (shown.join("\n") || "(no matches)") + (notes.length ? `\n(${notes.join("; ")})` : "") }
  },
}
