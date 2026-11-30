// Herramientas de archivos: read_file, write_file, edit_file, list_dir, glob.
import { pathToFiletype } from "@opentui/core"
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync } from "node:fs"
import { dirname } from "node:path"
import { ToolError, type Args, type Preview, type Tool, type ToolContext } from "./types"
import { diffStats, displayPath, int, isBinary, resolvePath, str, unifiedDiff, writeAtomic } from "./util"

const MAX_READ_BYTES = 5 * 1024 * 1024
const MAX_LINE = 2000

/** Lee un archivo de texto UTF-8; rechaza directorios, binarios, UTF-8 inválido y archivos enormes. */
function readText(abs: string): string {
  if (!existsSync(abs)) throw new ToolError(`file not found: ${abs}`)
  const st = statSync(abs)
  if (st.isDirectory()) throw new ToolError(`${abs} is a directory (use list_dir)`)
  if (st.size > MAX_READ_BYTES) throw new ToolError(`${abs} is ${st.size} bytes; read it in parts with offset/limit`)
  const buf = readFileSync(abs)
  if (isBinary(buf)) throw new ToolError(`${abs} looks like a binary file`)
  const text = buf.toString("utf8")
  // Si al volver a codificar no sale lo mismo, el archivo no es UTF-8 y escribirlo lo corrompería.
  if (!Buffer.from(text, "utf8").equals(buf)) throw new ToolError(`${abs} is not valid UTF-8 text`)
  return text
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
    const abs = resolvePath(str(a, "path"), ctx.cwd)
    const raw = readText(abs)
    const text = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw
    const lines = text.split("\n")
    if (lines.length > 1 && lines.at(-1) === "") lines.pop()
    const offset = Math.max(1, int(a, "offset", 1))
    const limit = Math.max(1, int(a, "limit", 400))
    const slice = lines.slice(offset - 1, offset - 1 + limit)
    if (slice.length === 0) return { ok: true, output: `(no lines: the file has ${lines.length} lines)` }
    const body = slice
      .map((l, i) => {
        const clean = l.endsWith("\r") ? l.slice(0, -1) : l
        const line = clean.length > MAX_LINE ? clean.slice(0, MAX_LINE) + " …[line truncated]" : clean
        return `${String(offset + i).padStart(6)}\t${line}`
      })
      .join("\n")
    const end = offset + slice.length - 1
    const more = end < lines.length ? `\n(showing lines ${offset}-${end} of ${lines.length})` : ""
    return { ok: true, output: body + more }
  },
}

function lf(s: string): string {
  return s.replace(/\r\n/g, "\n")
}

function diffPreview(abs: string, before: string, after: string, cwd: string): Preview {
  const shown = displayPath(abs, cwd)
  return { kind: "diff", path: shown, diff: unifiedDiff(shown, lf(before), lf(after)), filetype: pathToFiletype(abs) }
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
    const abs = resolvePath(str(a, "path"), ctx.cwd)
    const before = existsSync(abs) ? readText(abs) : ""
    return diffPreview(abs, before, str(a, "content"), ctx.cwd)
  },
  async run(a, ctx) {
    const abs = resolvePath(str(a, "path"), ctx.cwd)
    const existed = existsSync(abs)
    const before = existed ? readText(abs) : ""
    const content = str(a, "content")
    mkdirSync(dirname(abs), { recursive: true })
    writeAtomic(abs, content)
    const display = diffPreview(abs, before, content, ctx.cwd)
    const n = content === "" ? 0 : content.split("\n").length - (content.endsWith("\n") ? 1 : 0)
    return { ok: true, output: `${existed ? "Overwrote" : "Created"} ${displayPath(abs, ctx.cwd)} (${n} lines)`, display }
  },
}

function countOccurrences(hay: string, needle: string): number {
  let n = 0
  let i = 0
  while ((i = hay.indexOf(needle, i)) >= 0) {
    n++
    i += needle.length
  }
  return n
}

function applyEdit(a: Args, ctx: ToolContext): { abs: string; before: string; after: string; count: number } {
  const abs = resolvePath(str(a, "path"), ctx.cwd)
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
  const count = countOccurrences(before, oldS)
  if (count === 0) throw new ToolError(`old_string was not found in ${displayPath(abs, ctx.cwd)}; read the file again and copy the text exactly`)
  if (count > 1 && a.replace_all !== true)
    throw new ToolError(`old_string appears ${count} times in ${displayPath(abs, ctx.cwd)}; add surrounding context to make it unique or set replace_all`)
  const after = a.replace_all === true ? before.split(oldS).join(newS) : before.replace(oldS, () => newS)
  return { abs, before, after, count }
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
      return diffPreview(e.abs, e.before, e.after, ctx.cwd)
    } catch (err) {
      return { kind: "error", message: (err as Error).message }
    }
  },
  async run(a, ctx) {
    const e = applyEdit(a, ctx)
    writeAtomic(e.abs, e.after)
    const display = diffPreview(e.abs, e.before, e.after, ctx.cwd)
    const st = diffStats(display.kind === "diff" ? display.diff : "")
    return {
      ok: true,
      output: `Edited ${displayPath(e.abs, ctx.cwd)}: ${e.count} replacement${e.count === 1 ? "" : "s"} (+${st.added} -${st.removed} lines)`,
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
    const abs = resolvePath(str(a, "path", "."), ctx.cwd)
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

export const glob: Tool = {
  spec: {
    name: "glob",
    description: "Find files whose path matches a glob pattern such as src/**/*.ts. Skips .git and node_modules.",
    parameters: {
      type: "object",
      properties: {
        pattern: { type: "string", description: "Glob pattern, relative to path." },
        path: { type: "string", description: "Directory to search. Default: the working directory." },
      },
      required: ["pattern"],
    },
  },
  kind: "read",
  icon: "✱",
  summary: (a) => str(a, "pattern"),
  paths: (a, cwd) => [resolvePath(str(a, "path", "."), cwd)],
  async run(a, ctx) {
    const root = resolvePath(str(a, "path", "."), ctx.cwd)
    if (!existsSync(root)) throw new ToolError(`directory not found: ${root}`)
    // followSymlinks queda apagado (valor por omisión) para no caer en ciclos de enlaces.
    const g = new Bun.Glob(str(a, "pattern"))
    const found: string[] = []
    for await (const f of g.scan({ cwd: root, dot: true, onlyFiles: true, followSymlinks: false })) {
      if (ctx.signal.aborted) break
      if (f.split("/").some((part) => SKIP_DIRS.has(part))) continue
      found.push(f)
      if (found.length > MAX_ENTRIES * 4) break
    }
    found.sort()
    const shown = found.slice(0, MAX_ENTRIES)
    const more = found.length > MAX_ENTRIES ? `\n(more than ${MAX_ENTRIES} matches; narrow the pattern)` : ""
    return { ok: true, output: (shown.join("\n") || "(no matches)") + more }
  },
}
