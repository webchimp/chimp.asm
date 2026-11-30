// Herramientas de archivos: read_file, write_file, edit_file, list_dir, glob.
import { pathToFiletype } from "@opentui/core"
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, type Stats } from "node:fs"
import { open } from "node:fs/promises"
import { dirname, isAbsolute, join } from "node:path"
import { ToolError, type Args, type Preview, type Tool, type ToolContext } from "./types"
import {
  byteChangeNote,
  checkBase,
  contentHash,
  diffStats,
  displayPath,
  int,
  isBinary,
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
  if (isBinary(buf)) throw new ToolError(`${abs} looks like a binary file`)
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
    let first = true
    const finish = () => {
      if (lineNo >= offset) {
        const s = Buffer.concat(cur).toString("utf8")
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
      if (first) {
        first = false
        if (isBinary(buf.subarray(0, bytesRead))) throw new ToolError(`${abs} looks like a binary file`)
      }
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
        if (lines.length >= limit || outChars > MAX_RANGE_CHARS) break scan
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
  kind: "write",
  icon: "✎",
  summary: (a) => str(a, "path"),
  paths: (a, cwd) => [resolvePath(str(a, "path"), cwd)],
  async preview(a, ctx) {
    try {
      const abs = writeTarget(a, ctx)
      const existed = existsSync(abs)
      const before = existed ? readText(abs) : ""
      return diffPreview(abs, before, str(a, "content"), ctx.cwd, contentHash(existed ? before : null))
    } catch (err) {
      return { kind: "error", message: (err as Error).message }
    }
  },
  async run(a, ctx, opts) {
    const abs = writeTarget(a, ctx)
    const existed = existsSync(abs)
    const before = existed ? readText(abs) : ""
    checkBase(opts?.expectedHash, existed ? before : null)
    const content = str(a, "content")
    mkdirSync(dirname(abs), { recursive: true })
    writeAtomic(abs, content)
    const display = diffPreview(abs, before, content, ctx.cwd, contentHash(existed ? before : null))
    const n = content === "" ? 0 : content.split("\n").length - (content.endsWith("\n") ? 1 : 0)
    return { ok: true, output: `${existed ? "Overwrote" : "Created"} ${displayPath(abs, ctx.cwd)} (${n} lines)${noteSuffix(display)}`, display }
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
  kind: "write",
  icon: "✎",
  summary: (a) => str(a, "path"),
  paths: (a, cwd) => [resolvePath(str(a, "path"), cwd)],
  async preview(a, ctx) {
    try {
      const e = applyEdit(a, ctx)
      return diffPreview(e.abs, e.before, e.after, ctx.cwd, contentHash(e.before))
    } catch (err) {
      return { kind: "error", message: (err as Error).message }
    }
  },
  async run(a, ctx, opts) {
    const e = applyEdit(a, ctx)
    checkBase(opts?.expectedHash, e.before)
    writeAtomic(e.abs, e.after)
    const display = diffPreview(e.abs, e.before, e.after, ctx.cwd, contentHash(e.before))
    const st = diffStats(display.kind === "diff" ? display.diff : "")
    return {
      ok: true,
      output: `Edited ${displayPath(e.abs, ctx.cwd)}: ${e.count} replacement${e.count === 1 ? "" : "s"} (+${st.added} -${st.removed} lines)${noteSuffix(display)}`,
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

export const glob: Tool = {
  spec: {
    name: "glob",
    description:
      "Find files whose path matches a glob pattern such as src/**/*.ts. The pattern is relative to path and cannot start with / or contain ..; use the path argument to search elsewhere. Skips .git and node_modules.",
    parameters: {
      type: "object",
      properties: {
        pattern: { type: "string", description: "Glob pattern, relative to path (no leading / and no .. segments)." },
        path: { type: "string", description: "Directory to search. Default: the working directory." },
      },
      required: ["pattern"],
    },
  },
  kind: "read",
  icon: "✱",
  summary: (a) => str(a, "pattern"),
  // El patrón no puede salir de `path` (se rechazan los absolutos y los `..`), así que la única carpeta leída es esa.
  paths: (a, cwd) => [resolvePath(str(a, "path", "."), cwd)],
  async run(a, ctx) {
    const pattern = str(a, "pattern")
    if (isAbsolute(pattern) || /^[A-Za-z]:[\\/]/.test(pattern) || pattern.startsWith("~"))
      throw new ToolError("the glob pattern must be relative to path; to search another directory pass it in the path argument")
    if (pattern.split(/[\\/]/).includes(".."))
      throw new ToolError("the glob pattern cannot contain .. segments; to search another directory pass it in the path argument")
    const root = userPath(str(a, "path", "."), ctx.cwd)
    if (!existsSync(root)) throw new ToolError(`directory not found: ${root}`)
    if (!statSync(root).isDirectory()) throw new ToolError(`${root} is not a directory`)
    const realRoot = realpathSync(root)
    const g = new Bun.Glob(pattern)
    const found: string[] = []
    let skipped = 0
    let capped = false
    // Recorrido propio: no sigue enlaces a carpetas, no entra en SKIP_DIRS y un error en una carpeta no aborta el resto.
    const walk = (dir: string, rel: string): void => {
      if (ctx.signal.aborted || capped) return
      let ents
      try {
        ents = readdirSync(dir, { withFileTypes: true })
      } catch {
        skipped++
        return
      }
      ents.sort((x, y) => (x.name < y.name ? -1 : x.name > y.name ? 1 : 0))
      for (const e of ents) {
        if (capped) return
        const r = rel ? `${rel}/${e.name}` : e.name
        const abs = join(dir, e.name)
        if (e.isDirectory()) {
          if (!SKIP_DIRS.has(e.name)) walk(abs, r)
        } else if (e.isFile() || e.isSymbolicLink()) {
          if (!g.match(r)) continue
          if (e.isSymbolicLink()) {
            // Solo enlaces a archivos cuyo destino real queda dentro de la carpeta de búsqueda.
            try {
              if (!statSync(abs).isFile() || !isInside(realpathSync(abs), realRoot)) continue
            } catch {
              continue
            }
          }
          found.push(r)
          if (found.length > GLOB_CAP) capped = true
        }
      }
    }
    walk(root, "")
    found.sort()
    const shown = found.slice(0, MAX_ENTRIES)
    const notes: string[] = []
    if (found.length > MAX_ENTRIES) notes.push(`more than ${MAX_ENTRIES} matches; narrow the pattern`)
    if (skipped) notes.push(`${skipped} director${skipped === 1 ? "y" : "ies"} skipped (permission denied)`)
    return { ok: true, output: (shown.join("\n") || "(no matches)") + (notes.length ? `\n(${notes.join("; ")})` : "") }
  },
}
