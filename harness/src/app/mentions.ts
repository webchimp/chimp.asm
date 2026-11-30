// "@ruta" en la entrada: índice de archivos para autocompletar y adjuntar su contenido al mensaje.
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from "node:fs"
import { SKIP_DIRS } from "../tools/fs"
import { isBinary, isInside, resolvePath } from "../tools/util"

const MAX_FILES = 5000
const MAX_ATTACH = 40_000
const MAX_MENTIONS = 20

export class FileIndex {
  private files: string[] | null = null
  constructor(private cwd: string) {}

  async all(): Promise<string[]> {
    if (this.files) return this.files
    const out: string[] = []
    for await (const f of new Bun.Glob("**/*").scan({ cwd: this.cwd, dot: true, onlyFiles: true })) {
      if (f.split("/").some((p) => SKIP_DIRS.has(p))) continue
      out.push(f)
      if (out.length >= MAX_FILES) break
    }
    out.sort()
    this.files = out
    return out
  }

  invalidate() {
    this.files = null
  }
}

/** ¿q aparece en s como subsecuencia (letras en orden, no necesariamente juntas)? */
function subsequence(q: string, s: string): boolean {
  let i = 0
  for (let j = 0; j < s.length && i < q.length; j++) if (s[j] === q[i]) i++
  return i === q.length
}

/** Mejores coincidencias: primero las que empiezan en el nombre del archivo, luego subcadena en el nombre o la ruta, al final subsecuencia. */
export function rankPaths(files: string[], query: string, limit = 8): string[] {
  const q = query.toLowerCase()
  const scored: [number, string][] = []
  for (const f of files) {
    const lf = f.toLowerCase()
    const base = lf.slice(lf.lastIndexOf("/") + 1)
    let tier: number
    if (!q) tier = 2
    else if (base.startsWith(q)) tier = 0
    else if (base.includes(q)) tier = 1
    else if (lf.includes(q)) tier = 2
    else if (subsequence(q, lf)) tier = 3
    else continue
    scored.push([tier * 1000 + f.length, f])
  }
  scored.sort((a, b) => a[0] - b[0] || a[1].localeCompare(b[1]))
  return scored.slice(0, limit).map((x) => x[1])
}

/** La consulta "@algo" al final del texto, si la hay. */
export function mentionQuery(text: string): string | null {
  const m = /(?:^|\s)@([^\s@]*)$/.exec(text)
  return m ? m[1]! : null
}

export function replaceMention(text: string, path: string): string {
  return text.replace(/@([^\s@]*)$/, `@${path} `)
}

/**
 * Lee a lo más MAX_ATTACH+1 bytes de un archivo REGULAR dentro de cwd, o null si no se puede adjuntar.
 * Igual de prudente que read_file: sin `~`, solo dentro de cwd (resolviendo enlaces), lstat/fstat de archivo regular
 * (un FIFO no se abre bloqueante: O_NONBLOCK, y se descarta tras fstat), y los binarios se rechazan.
 */
function readAttachable(p: string, cwd: string): { text: string; cut: boolean } | null {
  if (p.startsWith("~")) return null
  const abs = resolvePath(p, cwd)
  let fd: number | undefined
  try {
    if (!isInside(abs, cwd)) return null
    const l = lstatSync(abs)
    // Se acepta un archivo regular o un enlace; el destino real también debe estar dentro de cwd y ser regular.
    if (!l.isFile() && !l.isSymbolicLink()) return null
    if (l.isSymbolicLink() && !isInside(realpathSync(abs), realpathSync(cwd))) return null
    fd = openSync(abs, constants.O_RDONLY | constants.O_NONBLOCK)
    const st = fstatSync(fd)
    if (!st.isFile()) return null
    const buf = Buffer.alloc(Math.min(st.size, MAX_ATTACH + 1))
    let n = 0
    while (n < buf.length) {
      const r = readSync(fd, buf, n, buf.length - n, n)
      if (r <= 0) break
      n += r
    }
    const data = buf.subarray(0, n)
    if (isBinary(data)) return null
    const cut = n > MAX_ATTACH || st.size > n
    return { text: data.subarray(0, Math.min(n, MAX_ATTACH)).toString("utf8"), cut }
  } catch {
    return null
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

/** Agrega al mensaje el contenido de cada @ruta que exista (el texto del usuario queda igual). */
export function expandMentions(text: string, cwd: string): string {
  const paths = [...new Set([...text.matchAll(/(?:^|\s)@([^\s@]+)/g)].map((m) => m[1]!))].slice(0, MAX_MENTIONS)
  const blocks: string[] = []
  for (const p of paths) {
    const r = readAttachable(p, cwd)
    if (!r) continue
    const body = r.cut ? r.text + "\n… [file cut; use read_file with offset to see the rest]" : r.text
    blocks.push(`<file path="${p.replace(/"/g, "&quot;")}">\n${body}\n</file>`)
  }
  return blocks.length ? `${text}\n\nAttached files:\n${blocks.join("\n")}` : text
}
