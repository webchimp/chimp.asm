// Memoria del proyecto (spec SP5 §14.3): AGENTS.md (gana) o CLAUDE.md (o .claude/CLAUDE.md) en cada carpeta desde la raíz
// del proyecto hasta la carpeta actual, más la global (~/.config/chimp/AGENTS.md o, si no existe, ~/.claude/CLAUDE.md).
// Va en un bloque <project-memory> después de la nota de entorno del primer mensaje del usuario (Decisión 4 del plan),
// nunca en el prompt de sistema (que es estático: la caché de prefijo de SP3 depende de eso).
//
// La memoria de un repositorio es contenido ajeno, no configuración:
// - solo archivos regulares (lstat; un FIFO, un dispositivo o una carpeta no se abren; se abren con O_NONBLOCK y
//   O_NOFOLLOW y se revisa con fstat, por si el archivo cambió entre la revisión y la apertura);
// - un archivo del proyecto (o un enlace simbólico) debe quedar, ya resuelto, dentro de la raíz del proyecto: un
//   `AGENTS.md -> ~/.ssh/id_ed25519` plantado en un repositorio no se lee. Los globales son del usuario: se siguen;
// - texto llano: los 0x00 pasan a U+FFFD (el 0x00 es el marcador de los tokens especiales del motor), CRLF a LF, sin
//   BOM, y un cierre </project-memory> dentro del texto se neutraliza (nadie puede cerrar el bloque antes de tiempo);
// - tope de bytes por archivo y en total; el tope en tokens lo pone fitMemory.
// Las @importaciones de Claude Code no se siguen por omisión (memory.followImports): un CLAUDE.md global puede
// importar archivos privados. Con followImports, hasta 3 niveles; desde un archivo global, solo dentro
// de HOME o del proyecto; desde un archivo del proyecto, solo dentro del proyecto (un AGENTS.md ajeno nunca jala
// `@~/.aws/credentials`).
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from "node:fs"
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path"

export interface MemoryFile {
  path: string
  /** Cómo se muestra (ruta relativa al proyecto o con ~). */
  label: string
  text: string
}

export const MEMORY_OPEN = "<project-memory>\n"
export const MEMORY_CLOSE = "</project-memory>\n\n"
/** Lo que se lee de cada archivo como máximo (el resto se ignora). */
const MAX_FILE_BYTES = 256 * 1024
/** Tope de lo leído entre todos los archivos (con importaciones) y de cuántos archivos. */
const MAX_TOTAL_BYTES = 1024 * 1024
const MAX_FILES = 32
const MAX_IMPORT_DEPTH = 3

/** El mensaje de /init. `root`: la raíz del proyecto (la de la búsqueda de memoria) cuando chimp corre en una subcarpeta;
 * así el modelo no escribe el AGENTS.md en la carpeta actual. */
export function initPrompt(root?: string): string {
  const where = root
    ? `at the project root ${JSON.stringify(root)} (the working directory is a subfolder of it), so the file is ${JSON.stringify(join(root, "AGENTS.md"))}`
    : "at its root"
  return `Review this repository and write an AGENTS.md ${where}, at most 60 lines: how to build and test, the structure, and the conventions a coding agent must follow. Use write_file, or edit_file if AGENTS.md already exists. Do not invent commands: check them in the project files first.`
}

export const INIT_PROMPT = initPrompt()

/** Los pedazos del pre-tokenizador qwen2 (aproximado): contracciones, palabras con su espacio, cada dígito, puntuación,
 * espacios. Ningún token cruza de un pedazo a otro. */
const PIECES = /'(?:s|t|re|ve|m|ll|d)| ?\p{L}+| ?\p{N}| ?[^\s\p{L}\p{N}]+|\s+/gu

/**
 * Cota de arriba (estimada, sin tokenizador) de los tokens de un texto: cada pedazo del pre-tokenizador cuenta un token
 * por cada 4 bytes (al menos uno). Medida contra llama-tokenize (Task 13) en 12 muestras de 1–4 KB: entre 7 % (español,
 * tablas de números) y 58 % (inglés corto) por encima de la cuenta real; la razón de caracteres por token del preámbulo
 * (4.02) y bytes/3 quedaban hasta 30 % por debajo con texto en español, tablas, Makefile o HTML.
 */
export function estimateTokens(s: string): number {
  let n = 0
  for (const m of s.matchAll(PIECES)) n += Math.max(1, Math.ceil(Buffer.byteLength(m[0].trim()) / 4))
  return n
}

/** Los tokens estimados del bloque <project-memory> que lleva `text` (las etiquetas cuentan): el tope de la memoria. */
export const memoryTokens = (text: string): number => estimateTokens(memoryBlock(text))

const CLOSE_TAG = "</project-memory>"
const CLOSE_NEUTRAL = "</project-memory_>"
const REPLACEMENT = String.fromCharCode(0xfffd)
const BOM = String.fromCharCode(0xfeff)

/** `p` dentro de `root` (o igual), en lo léxico (las dos ya resueltas). */
const inside = (p: string, root: string) => {
  const r = relative(root, p)
  return r === "" || (r !== ".." && !r.startsWith(".." + sep) && !isAbsolute(r))
}

const realOrNull = (p: string): string | null => {
  try {
    return realpathSync(p)
  } catch {
    return null
  }
}

/**
 * La ruta real de `p` si se puede leer como memoria: un archivo regular (o un enlace a uno) y, con `roots`, ya resuelto
 * dentro de alguna de esas carpetas (también si una carpeta intermedia, como `.claude`, es un enlace). Sin `roots`
 * (archivos globales del usuario) cualquier destino regular vale. Si no, null.
 */
function acceptable(p: string, roots: string[] | null): string | null {
  let st
  try {
    st = lstatSync(p)
  } catch {
    return null
  }
  if (!st.isFile() && !st.isSymbolicLink()) return null
  const real = realOrNull(p)
  if (real === null) return null
  if (roots && !roots.some((r) => inside(real, r))) return null
  try {
    if (!lstatSync(real).isFile()) return null
  } catch {
    return null
  }
  return real
}

/** El texto llano de la memoria: sin BOM, LF, sin 0x00 y sin un cierre del bloque. */
export function plainMemoryText(s: string): string {
  let t = (s.startsWith(BOM) ? s.slice(1) : s).replace(/\r\n?/g, "\n")
  if (t.includes("\0")) t = t.replaceAll("\0", REPLACEMENT)
  return t.replaceAll(CLOSE_TAG, CLOSE_NEUTRAL)
}

/** Lee a lo más `max` bytes de un archivo regular ya revisado (sin seguir un enlace puesto después; sin bloquearse). */
function readCapped(real: string, max: number): string | null {
  let fd: number
  try {
    fd = openSync(real, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (constants.O_NOFOLLOW ?? 0))
  } catch {
    return null
  }
  try {
    if (!fstatSync(fd).isFile()) return null
    const buf = Buffer.alloc(Math.max(0, max))
    let n = 0
    while (n < buf.length) {
      const k = readSync(fd, buf, n, buf.length - n, n)
      if (k <= 0) break
      n += k
    }
    return new TextDecoder("utf-8", { fatal: false }).decode(buf.subarray(0, n))
  } catch {
    return null
  } finally {
    closeSync(fd)
  }
}

/** Archivos de memoria en orden: global, luego de la raíz del proyecto a la carpeta actual. `global: false`: sin la
 * global (pruebas, o sin HOME conocido). */
export function findMemoryFiles(o: { cwd: string; projectRoot: string; home: string; configDir: string; global?: boolean }): string[] {
  const out: string[] = []
  const reals = new Set<string>()
  const add = (p: string, real: string) => {
    if (reals.has(real)) return
    reals.add(real)
    out.push(p)
  }
  const globals = o.global === false ? [] : [join(o.configDir, "AGENTS.md"), join(o.home, ".claude", "CLAUDE.md")]
  for (const g of globals) {
    const real = acceptable(g, null)
    if (real) {
      add(g, real)
      break
    }
  }
  const root = realOrNull(o.projectRoot)
  const cwd = realOrNull(o.cwd)
  if (root === null || cwd === null) return out
  const dirs: string[] = []
  for (let d = cwd; inside(d, root); d = dirname(d)) {
    dirs.unshift(d)
    if (d === root || d === dirname(d)) break
  }
  for (const dir of dirs) {
    for (const c of [join(dir, "AGENTS.md"), join(dir, "CLAUDE.md"), join(dir, ".claude", "CLAUDE.md")]) {
      const real = acceptable(c, [root])
      if (real) {
        add(c, real)
        break
      }
    }
  }
  return out
}

/** Cómo se muestra una ruta: sin caracteres de control (un nombre con saltos de línea no arma encabezados falsos). */
const cleanLabel = (s: string) => s.replace(/[\u0000-\u001f\u007f]/g, "?")

/**
 * Lee los archivos (en ese orden). Un archivo dentro del proyecto solo se lee si su ruta real sigue dentro; uno de
 * fuera (los globales) es del usuario. Con `followImports`, las líneas "@ruta" (hasta 3 niveles) se agregan como
 * archivos aparte, después del que las importa: desde un archivo del proyecto, solo dentro del proyecto; desde uno
 * global, dentro de HOME o del proyecto.
 */
export function loadMemory(paths: string[], o: { followImports: boolean; home: string; projectRoot: string }): MemoryFile[] {
  const out: MemoryFile[] = []
  const seen = new Set<string>()
  const root = realOrNull(o.projectRoot) ?? resolve(o.projectRoot)
  const home = realOrNull(o.home) ?? resolve(o.home)
  let budget = MAX_TOTAL_BYTES
  const label = (p: string, real: string) => {
    const r = inside(real, root) ? relative(root, real) : null
    // una carpeta del proyecto llamada "~" no pasa por la memoria global del usuario
    if (r) return cleanLabel(r.startsWith("~") ? "./" + r : r)
    const abs = resolve(p)
    return cleanLabel(inside(abs, o.home) ? "~/" + relative(o.home, abs) : abs)
  }
  const visit = (p: string, depth: number, roots: string[] | null) => {
    if (out.length >= MAX_FILES || budget <= 0) return
    const abs = resolve(p)
    // un archivo del proyecto (por su ruta) nunca se lee fuera de él, aunque llegue en `paths`
    const allowed = roots ?? (inside(abs, root) ? [root] : null)
    const real = acceptable(abs, allowed)
    if (real === null || seen.has(real)) return
    seen.add(real)
    const raw = readCapped(real, Math.min(MAX_FILE_BYTES, budget))
    if (raw === null) return
    budget -= Buffer.byteLength(raw)
    const text = plainMemoryText(raw)
    out.push({ path: abs, label: label(abs, real), text })
    if (!o.followImports || depth >= MAX_IMPORT_DEPTH) return
    const fromProject = inside(real, root)
    const next = fromProject ? [root] : [home, root]
    for (const m of text.matchAll(/^@(\S+)[ \t]*$/gm)) {
      const ref = m[1]!
      const target = ref.startsWith("~/") ? join(o.home, ref.slice(2)) : resolve(dirname(abs), ref)
      visit(target, depth + 1, next)
    }
  }
  for (const p of paths) visit(p, 0, null)
  return out
}

/** Corta `s` a lo más en `n` unidades sin partir un par sustituto; si hay un salto de línea antes, en él. */
function cutAt(s: string, n: number): string {
  if (n >= s.length) return s
  let k = Math.max(0, n)
  if (k > 0) {
    const c = s.charCodeAt(k - 1)
    if (c >= 0xd800 && c <= 0xdbff) k--
  }
  const nl = s.lastIndexOf("\n", k - 1)
  return s.slice(0, nl > 0 ? nl + 1 : k)
}

/**
 * El texto de un archivo dentro del bloque: cada línea de título de nivel 1 (`#` y un espacio, un tab o nada más) va
 * con un espacio delante. Así solo los encabezados reales (`# <etiqueta>` en la columna 0) tienen esa forma: un archivo
 * no puede hacerse pasar por otro (p. ej. `# ~/.config/chimp/AGENTS.md` dentro de un AGENTS.md ajeno). En Markdown
 * sigue siendo el mismo título (se admiten hasta 3 espacios delante).
 */
export const neutralHeaders = (text: string): string => text.replace(/^#(?=[ \t]|$)/gm, " #")

/** Une la memoria con un tope; si no cabe, recorta por el final de los archivos más lejanos (los primeros). */
export function fitMemory(
  files: MemoryFile[],
  o: { max: number; measure: (s: string) => number },
): { text: string; used: number; total: number; trimmed: boolean } {
  const render = (fs: { label: string; text: string }[]) =>
    fs
      .filter((f) => f.text.trim() !== "")
      .map((f) => `# ${f.label}\n${neutralHeaders(f.text.replace(/\s+$/, ""))}\n`)
      .join("\n")
  const total = o.measure(render(files))
  const parts = files.map((f) => ({ label: f.label, text: f.text }))
  let text = render(parts)
  for (let i = 0; i < parts.length && o.measure(text) > o.max; i++) {
    // el archivo i se recorta hasta que todo quepa o quede vacío (búsqueda binaria sobre su largo)
    const full = parts[i]!.text
    const withLen = (n: number) => render(parts.map((p, j) => (j === i ? { ...p, text: cutAt(full, n) } : p)))
    let lo = 0
    let hi = full.length
    while (lo < hi) {
      const mid = Math.floor((lo + hi + 1) / 2)
      if (o.measure(withLen(mid)) <= o.max) lo = mid
      else hi = mid - 1
    }
    parts[i] = { ...parts[i]!, text: cutAt(full, lo) }
    text = render(parts)
  }
  const used = o.measure(text)
  if (used > o.max) return { text: "", used: 0, total, trimmed: total > 0 }
  return { text, used, total, trimmed: used < total }
}

/** El bloque para la nota del primer mensaje; un cierre dentro del texto se neutraliza. */
export function memoryBlock(text: string): string {
  if (!text) return ""
  return MEMORY_OPEN + text.replaceAll(CLOSE_TAG, CLOSE_NEUTRAL) + (text.endsWith("\n") ? "" : "\n") + MEMORY_CLOSE
}
