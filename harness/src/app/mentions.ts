// "@ruta" en la entrada: índice de archivos para autocompletar y adjuntar su contenido al mensaje.
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, readSync, realpathSync } from "node:fs"
import { readdir } from "node:fs/promises"
import { join, relative, sep } from "node:path"
import type { ContentPart, ImageRef } from "../core/conversation"
import { imagesDir, storeImage } from "../images"
import { SKIP_DIRS } from "../tools/fs"
import { isBinary, isInside, resolvePath } from "../tools/util"
import { isImagePath, readImageFile } from "../tools/view-image"

/** Cuántos archivos junta el recorrido antes de parar, y cuántos se quedan en el índice tras ordenar por profundidad. */
const MAX_SCAN = 50_000
const INDEX_SIZE = 10_000
const MAX_ATTACH = 40_000
const MAX_MENTIONS = 20
/** Carpetas de compilación/dependencias que no vale la pena sugerir (además de SKIP_DIRS). */
const BUILD_DIRS = new Set(["dist", "build", ".next", ".nuxt", ".turbo", ".cache", "target", "__pycache__", ".venv", "venv", "coverage", ".gradle"])
const PUNCT = ".,;:)!?]}'\"`"

/**
 * .gitignore SIMPLE de la raíz (opcional): líneas con nombre/glob; "/x" ancla a la raíz, "x/" solo carpetas.
 * No soporta .gitignore anidados ni "**" avanzado: es solo para no sugerir basura obvia.
 * Si el archivo tiene CUALQUIER negación ("!..."), se omite el filtro por completo: no se pueden evaluar bien las reglas con
 * excepciones, y un .gitignore tipo lista blanca ("*" + "!src/") vaciaría el índice. Mejor sugerir de más que dejarlo vacío.
 */
function loadIgnore(cwd: string): (rel: string, name: string, isDir: boolean) => boolean {
  const rules: { glob: Bun.Glob; anchored: boolean; dirOnly: boolean }[] = []
  try {
    const text = readFileSync(join(cwd, ".gitignore"), "utf8").slice(0, 100_000)
    const lns = text.split(/\r?\n/).map((l) => l.trim())
    if (lns.some((l) => l.startsWith("!"))) return () => false
    for (let line of lns) {
      if (!line || line.startsWith("#")) continue
      const dirOnly = line.endsWith("/")
      if (dirOnly) line = line.slice(0, -1)
      const anchored = line.includes("/")
      line = line.replace(/^\//, "")
      if (!line) continue
      try {
        rules.push({ glob: new Bun.Glob(line), anchored, dirOnly })
      } catch {
        // patrón que Bun.Glob no entiende: se ignora
      }
    }
  } catch {
    // sin .gitignore
  }
  return (rel, name, isDir) => rules.some((r) => (!r.dirOnly || isDir) && r.glob.match(r.anchored ? rel : name))
}

export class FileIndex {
  private files: string[] | null = null
  private cut = false
  constructor(private cwd: string) {}

  /** true si la lista es parcial (demasiados archivos): la interfaz debe decirlo. Solo es válido después de all(). */
  get truncated(): boolean {
    return this.cut
  }

  /** Recorre por niveles (primero lo superficial), sin entrar a SKIP_DIRS, carpetas de compilación ni lo ignorado en el .gitignore raíz. */
  async all(): Promise<string[]> {
    if (this.files) return this.files
    const ignored = loadIgnore(this.cwd)
    const out: { path: string; depth: number }[] = []
    let cut = false
    let level = [""]
    for (let depth = 0; level.length && !cut; depth++) {
      const next: string[] = []
      for (const dir of level) {
        let entries
        try {
          entries = await readdir(join(this.cwd, dir), { withFileTypes: true })
        } catch {
          continue // carpeta ilegible
        }
        entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
        for (const e of entries) {
          const rel = dir ? `${dir}/${e.name}` : e.name
          if (e.isDirectory()) {
            if (SKIP_DIRS.has(e.name) || BUILD_DIRS.has(e.name) || ignored(rel, e.name, true)) continue
            next.push(rel)
          } else if (e.isFile() || e.isSymbolicLink()) {
            if (ignored(rel, e.name, false)) continue
            if (out.length >= MAX_SCAN) {
              cut = true
              break
            }
            out.push({ path: rel, depth })
          }
        }
        if (cut) break
      }
      level = next
    }
    out.sort((a, b) => a.depth - b.depth || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
    if (out.length > INDEX_SIZE) cut = true
    this.cut = cut
    this.files = out.slice(0, INDEX_SIZE).map((x) => x.path)
    return this.files
  }

  /** Mejores coincidencias para la consulta; con el índice parcial, una ruta exacta que exista también se sugiere. */
  async rank(query: string, limit = 8): Promise<string[]> {
    const files = await this.all()
    return rankPaths(files, query, limit, this.cut ? { cwd: this.cwd } : undefined)
  }

  /** Tras cada turno del agente (puede haber creado o borrado archivos) hay que invalidar para que el índice se vuelva a armar. */
  invalidate() {
    this.files = null
    this.cut = false
  }
}

/** ¿q aparece en s como subsecuencia (letras en orden, no necesariamente juntas)? */
function subsequence(q: string, s: string): boolean {
  let i = 0
  for (let j = 0; j < s.length && i < q.length; j++) if (s[j] === q[i]) i++
  return i === q.length
}

/** Ruta relativa (con "/") de un archivo que existe de verdad dentro de cwd, o null. Para el índice parcial. */
function existingFile(query: string, cwd: string): string | null {
  if (!/[/.]/.test(query) || query.startsWith("~") || query.startsWith("..")) return null
  try {
    const abs = resolvePath(query, cwd)
    if (!isInside(abs, cwd)) return null
    const l = lstatSync(abs)
    if (!l.isFile() && !l.isSymbolicLink()) return null
    const rel = relative(realpathSync(cwd), abs).split(sep).join("/")
    if (!rel || rel.startsWith("..") || rel.split("/").some((p) => SKIP_DIRS.has(p))) return null
    return rel
  } catch {
    return null
  }
}

/**
 * Mejores coincidencias: primero las que empiezan en el nombre del archivo, luego subcadena en el nombre o la ruta, al final subsecuencia.
 * `fallback` (pásalo cuando el índice está truncado): si la consulta parece una ruta y existe, se agrega aunque el índice no la tenga.
 */
export function rankPaths(files: string[], query: string, limit = 8, fallback?: { cwd: string }): string[] {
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
  const out = scored.slice(0, limit).map((x) => x[1])
  if (fallback && query) {
    const direct = existingFile(query.replace(/^\.\//, ""), fallback.cwd)
    if (direct && !out.includes(direct)) return [direct, ...out].slice(0, limit)
  }
  return out
}

/** La consulta "@algo" (o `@"algo con espacios` sin cerrar) al final del texto, si la hay. */
export function mentionQuery(text: string): string | null {
  const q = /(?:^|\s)@"((?:[^"\n\\]|\\.)*)$/.exec(text)
  if (q) return q[1]!.replace(/\\"/g, '"')
  const m = /(?:^|\s)@([^\s@]*)$/.exec(text)
  return m ? m[1]! : null
}

/** Reemplaza la mención del final; si la ruta tiene espacios o comillas la entrecomilla (y escapa " como \"): @"dir con espacio/a.txt". */
export function replaceMention(text: string, path: string): string {
  const ref = /[\s"]/.test(path) ? `@"${path.replace(/"/g, '\\"')}"` : `@${path}`
  return text.replace(/@(?:"(?:[^"\n\\]|\\.)*|[^\s@]*)$/, () => `${ref} `)
}

type Attach = { ok: true; abs: string; text: string; cut: boolean } | { ok: false; abs?: string; reason: string }
type ImageAttach = ReturnType<typeof readAttachableImage>

/**
 * Lee a lo más MAX_ATTACH+1 bytes de un archivo REGULAR dentro de cwd; si no se puede adjuntar, dice por qué.
 * Igual de prudente que read_file: sin `~`, solo dentro de cwd (resolviendo enlaces), lstat/fstat de archivo regular
 * (un FIFO no se abre bloqueante: O_NONBLOCK, y se descarta tras fstat), y los binarios se rechazan.
 * El corte cae en un límite de carácter UTF-8 (no parte una secuencia multibyte).
 */
function readAttachable(p: string, cwd: string): Attach {
  if (p.startsWith("~")) return { ok: false, reason: "paths starting with ~ are not attached" }
  const abs = resolvePath(p, cwd)
  let fd: number | undefined
  try {
    if (!isInside(abs, cwd)) return { ok: false, abs, reason: "outside the working directory" }
    let l
    try {
      l = lstatSync(abs)
    } catch {
      return { ok: false, reason: "file not found" }
    }
    // Se acepta un archivo regular o un enlace; el destino real también debe estar dentro de cwd y ser regular.
    if (!l.isFile() && !l.isSymbolicLink()) return { ok: false, abs, reason: "not a regular file" }
    if (l.isSymbolicLink() && !isInside(realpathSync(abs), realpathSync(cwd))) return { ok: false, abs, reason: "outside the working directory" }
    fd = openSync(abs, constants.O_RDONLY | constants.O_NONBLOCK)
    const st = fstatSync(fd)
    if (!st.isFile()) return { ok: false, abs, reason: "not a regular file" }
    const buf = Buffer.alloc(Math.min(st.size, MAX_ATTACH + 1))
    let n = 0
    while (n < buf.length) {
      const r = readSync(fd, buf, n, buf.length - n, n)
      if (r <= 0) break
      n += r
    }
    const data = buf.subarray(0, n)
    if (isBinary(data)) return { ok: false, abs, reason: "binary file" }
    const cut = n > MAX_ATTACH || st.size > n
    let end = Math.min(n, MAX_ATTACH)
    // buf[end] es el primer byte que se descarta: si es de continuación UTF-8, retrocede hasta el inicio del carácter
    while (cut && end > 0 && end < n && (buf[end]! & 0xc0) === 0x80) end--
    return { ok: true, abs, text: data.subarray(0, end).toString("utf8"), cut }
  } catch {
    return { ok: false, abs, reason: "unreadable" }
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

type Mention = { raw: string; quoted: boolean }

/**
 * Las menciones del texto en orden: @ruta o @"ruta con espacios" (dentro de las comillas \" es una comilla), precedidas de
 * inicio, espacio o ( [ { " ' ` (no un correo a@b.com). Una comilla sin cerrar (@"dir con) es ruido y se ignora.
 */
function mentionTokens(text: string): Mention[] {
  const out: Mention[] = []
  const seen = new Set<string>()
  for (const m of text.matchAll(/(?:^|[\s(\[{"'`])@(?:"((?:[^"\n\\]|\\.)+)"|([^\s@]+))/g)) {
    if (m[2]?.startsWith('"')) continue // comilla sin cerrar o vacía
    const t: Mention = m[1] !== undefined ? { raw: m[1].replace(/\\"/g, '"'), quoted: true } : { raw: m[2]!, quoted: false }
    const key = (t.quoted ? "q" : "u") + t.raw
    if (!seen.has(key)) {
      seen.add(key)
      out.push(t)
    }
  }
  return out
}

/** Una cerca de backticks más larga que cualquier racha de backticks del contenido: el contenido no puede cerrarla. */
function fenceFor(content: string): string {
  let longest = 0
  for (const m of content.matchAll(/`+/g)) longest = Math.max(longest, m[0].length)
  return "`".repeat(Math.max(3, longest + 1))
}

/**
 * Agrega al mensaje el contenido de cada @ruta (el texto del usuario queda igual). Formato para el modelo:
 *
 *   Attached files:
 *   File: "ruta/a.txt"            <- ruta como cadena JSON, en su propia línea
 *   ```                           <- cerca de backticks más larga que cualquier racha dentro del contenido
 *   contenido…
 *   ```
 *   [file cut; use read_file with offset to see the rest]     (solo si se cortó)
 *   Not attached: "x.ts" (file not found)                     (una línea por mención que no se pudo adjuntar)
 *
 * Nada del contenido puede cerrar la cerca ni imitar otro bloque. Una mención se resuelve a ruta absoluta y se adjunta una vez
 * (@a.txt y @./a.txt); la puntuación final (@a.txt, / (@x.ts).) se quita solo si la ruta tal cual no existe.
 *
 * Ruido: "@bob", "@here,", "@Component" (prosa o decoradores de código pegado) no parecen ruta: sin "/", sin "." y sin comillas.
 * Si no existen como archivo se ignoran en silencio (sin nota); si existen (@Makefile) se adjuntan. "file not found" solo se
 * reporta para menciones que parecen ruta. Los motivos reales sobre un destino que existe (fuera de cwd, binario, no regular,
 * ilegible) siempre dejan nota. El tope MAX_MENTIONS se aplica después de deduplicar por ruta absoluta y cuenta solo las
 * menciones que parecen ruta o existen.
 *
 * `o.skip(abs)` (comandos propios, Task 39): un motivo para no adjuntar un archivo que sí se podría (p. ej. uno sensible
 * cuando el mensaje va a la nube); queda la nota "Not attached" con ese motivo.
 */
export function expandMentions(text: string, cwd: string, o: { skip?: (abs: string) => string | null } = {}): string {
  return expand(text, cwd, o, null)
}

/**
 * Como expandMentions, pero un @ruta con extensión .png, .jpg, .jpeg o .webp dentro de la carpeta no se adjunta como texto
 * (sería "binary file"): se guarda en el almacén de imágenes (images.ts storeImage, por referencia) y se devuelve aparte,
 * con su ruta como `alt` en `parts` (spec §13.1, Task 50). El controlador las manda en `parts` del mensaje del usuario; si
 * el modelo activo no ve, el núcleo pone su marcador y la revisión de la sub-llamada de visión. Las mismas reglas que un
 * archivo de texto: dentro de la carpeta (resolviendo enlaces), archivo regular, cuenta para el tope de menciones; además
 * a lo más IMAGE_MAX_BYTES y el contenido tiene que ser PNG, JPEG o WebP (si no, la nota "Not attached").
 */
export function expandMentionsWithImages(
  text: string,
  cwd: string,
  o: { skip?: (abs: string) => string | null; imagesDir?: string } = {},
): { text: string; images: ImageRef[]; parts: ContentPart[] } {
  const parts: ContentPart[] = []
  const out = expand(text, cwd, o, { dir: o.imagesDir ?? imagesDir(), parts })
  return { text: out, images: parts.flatMap((p) => (p.type === "image" ? [p.ref] : [])), parts }
}

/** Una imagen mencionada: dentro de cwd (también el destino de un enlace), regular, en el almacén. */
function readAttachableImage(p: string, cwd: string, dir: string): { ok: true; abs: string; ref: ImageRef } | { ok: false; abs?: string; reason: string } {
  if (p.startsWith("~")) return { ok: false, reason: "paths starting with ~ are not attached" }
  const abs = resolvePath(p, cwd)
  try {
    if (!isInside(abs, cwd)) return { ok: false, abs, reason: "outside the working directory" }
    let l
    try {
      l = lstatSync(abs)
    } catch {
      return { ok: false, reason: "file not found" }
    }
    if (!l.isFile() && !l.isSymbolicLink()) return { ok: false, abs, reason: "not a regular file" }
    if (l.isSymbolicLink() && !isInside(realpathSync(abs), realpathSync(cwd))) return { ok: false, abs, reason: "outside the working directory" }
    let bytes: Uint8Array
    try {
      bytes = readImageFile(abs)
    } catch (e) {
      return { ok: false, abs, reason: (e as Error).message }
    }
    try {
      return { ok: true, abs, ref: storeImage(bytes, dir) }
    } catch {
      return { ok: false, abs, reason: "not a PNG, JPEG or WebP image" }
    }
  } catch {
    return { ok: false, abs, reason: "unreadable" }
  }
}

function expand(text: string, cwd: string, o: { skip?: (abs: string) => string | null }, img: { dir: string; parts: ContentPart[] } | null): string {
  const tokens = mentionTokens(text)
  const lines: string[] = []
  const seen = new Set<string>()
  let counted = 0
  let extra = 0
  for (const { raw, quoted } of tokens) {
    // candidatos: la ruta tal cual y, si no existe, quitándole la puntuación final de a un carácter (no dentro de comillas)
    const cands = [raw]
    if (!quoted) for (let c = raw; c.length > 1 && PUNCT.includes(c[c.length - 1]!); ) cands.push((c = c.slice(0, -1)))
    const bare = cands[cands.length - 1]!
    const pathLike = quoted || /[/.]/.test(bare)
    let res: Attach | ImageAttach | undefined
    let used = bare
    for (const c of cands) {
      const r: Attach | ImageAttach = img && isImagePath(c) ? readAttachableImage(c, cwd, img.dir) : readAttachable(c, cwd)
      if (r.ok || (r.reason !== "file not found" && !r.reason.startsWith("paths starting with ~"))) {
        res = r
        used = c
        break
      }
    }
    if (!res) {
      // nada existe con ese nombre: solo cuenta (y se reporta) si parecía una ruta
      if (!pathLike) continue
      const key = `nf:${bare}`
      if (seen.has(key)) continue
      seen.add(key)
      if (counted++ >= MAX_MENTIONS) {
        extra++
        continue
      }
      note(lines, bare, raw.startsWith("~") ? "paths starting with ~ are not attached" : "file not found")
      continue
    }
    if (res.abs) {
      if (seen.has(res.abs)) continue
      seen.add(res.abs)
    }
    if (counted++ >= MAX_MENTIONS) {
      extra++
      continue
    }
    if (!res.ok) {
      note(lines, used, res.reason)
      continue
    }
    const why = o.skip?.(res.abs)
    if (why) {
      note(lines, used, why)
      continue
    }
    if ("ref" in res) {
      // una imagen: aparte, en `parts` (el texto solo dice que va adjunta)
      img!.parts.push({ type: "image", ref: res.ref, alt: used })
      lines.push(`Image: ${JSON.stringify(used)} (attached)`)
      continue
    }
    const fence = fenceFor(res.text)
    lines.push(`File: ${JSON.stringify(used)}`, fence, res.text.endsWith("\n") ? res.text.slice(0, -1) : res.text, fence)
    if (res.cut) lines.push("[file cut; use read_file with offset to see the rest]")
  }
  if (extra) lines.push(`Not attached: ${extra} more mentions (limit ${MAX_MENTIONS} per message)`)
  return lines.length ? `${text}\n\nAttached files:\n${lines.join("\n")}` : text
}

function note(lines: string[], p: string, reason: string) {
  lines.push(`Not attached: ${JSON.stringify(p)} (${reason})`)
}
