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
//   BOM, y las etiquetas <project-memory> y <memory-file> (abiertas o cerradas, en cualquier caja) dentro del texto se
//   neutralizan: nadie cierra el bloque o su archivo antes de tiempo ni finge ser otro archivo;
// - tope de bytes por archivo y en total; el tope en tokens lo pone fitMemory.
// Las @importaciones de Claude Code no se siguen por omisión (memory.followImports): los archivos de memoria del
// usuario pueden importar datos operativos privados. Con followImports, hasta 3 niveles; desde un archivo global, solo dentro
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

/** Los pedazos del pre-tokenizador qwen2 (la regex de llama.cpp para LLAMA_VOCAB_PRE_TYPE_QWEN2, la de Qwen3):
 * contracciones, una palabra con a lo más un carácter delante (espacio o puntuación), cada dígito SOLO (sin espacio),
 * puntuación con un espacio delante y sus saltos de línea detrás, y espacios. Ningún token cruza de un pedazo a otro. */
const QWEN2_PIECES = /'(?:[sS]|[tT]|[rR][eE]|[vV][eE]|[mM]|[lL][lL]|[dD])|[^\r\n\p{L}\p{N}]?\p{L}+|\p{N}| ?[^\s\p{L}\p{N}]+[\r\n]*|\s*[\r\n]+|\s+(?!\S)|\s+/gu
const LETTER = /\p{L}/u
const CONTRACTION = /^'(?:s|t|re|ve|m|ll|d)$/i
const ONE_NUMBER = /^\p{N}$/u
const ALL_SPACE = /^\s+$/u

const utf8Len = (cp: number) => (cp < 0x80 ? 1 : cp < 0x800 ? 2 : cp < 0x10000 ? 3 : 4)
const asciiLetter = (c: number) => (c | 32) >= 97 && (c | 32) <= 122
const isSpace = (c: number) => c === 32 || (c >= 9 && c <= 13)

/** Un carácter no ASCII: una letra de 2 bytes (acentos, cirílico) 1.2 tokens y una de 3 (CJK) 2.2 (medidas: 1.0 y 1.64);
 * lo demás (marcas combinantes, símbolos, emoji, letras de 4 bytes) un token por byte, el máximo posible. */
function nonAsciiCost(cp: number): number {
  const b = utf8Len(cp)
  if (b < 4 && LETTER.test(String.fromCodePoint(cp))) return b === 2 ? 1.2 : 2.2
  return b
}

/** Un pedazo de espacios: cada corrida de un mismo carácter ASCII 0.6 (+1 por cada 12 más: hay tokens de muchos espacios,
 * tabs o saltos seguidos); los no ASCII (NBSP, U+3000...) un token por byte. Espacios mezclados al azar: ~3 bytes por
 * token reales; un pedazo de corridas cortas cuenta ~0.6 por corrida (una corrida cada ~1.5 caracteres). */
function spaceCost(p: string): number {
  let n = 0
  for (let i = 0; i < p.length; ) {
    const cp = p.codePointAt(i)!
    const w = cp > 0xffff ? 2 : 1
    let len = 1
    let j = i + w
    for (; j < p.length && p.codePointAt(j) === cp; j += w) len++
    n += cp < 0x80 ? 0.6 * (1 + (len - 1) / 12) : len * utf8Len(cp)
    i = j
  }
  return Math.max(1, n)
}

/**
 * Una palabra (con su carácter delante). Las letras ASCII: max(1, 0.75 + 0.2 por letra), más 0.45 por letra después de
 * la 16 (una tira larga al azar es ~0.55-0.65 tokens por letra), más 1.2 por cambio de caja sin contar la mayúscula
 * inicial (al azar, mayúsculas y minúsculas mezcladas: ~0.7 por letra), más 0.3 si va pegada a un dígito (hex, base64).
 * El carácter delante: un espacio no cuenta, otro ASCII 0.5.
 */
function wordCost(p: string, afterDigit: boolean): number {
  let n = afterDigit ? 0.3 : 0
  let letters = 0
  let flips = 0
  let prev = 0 // caja de la letra ASCII anterior: 1 minúscula, 2 mayúscula, 0 ninguna
  let i = 0
  const c0 = p.codePointAt(0)!
  if (c0 < 0x80 ? !asciiLetter(c0) : !LETTER.test(String.fromCodePoint(c0))) {
    if (c0 !== 32) n += c0 < 0x80 ? 0.5 : nonAsciiCost(c0)
    i = c0 > 0xffff ? 2 : 1
  }
  while (i < p.length) {
    const cp = p.codePointAt(i)!
    i += cp > 0xffff ? 2 : 1
    if (cp < 0x80) {
      const c = cp >= 97 ? 1 : 2
      if (prev && c !== prev && !(letters === 1 && prev === 2)) flips++
      prev = c
      letters++
    } else {
      n += nonAsciiCost(cp)
      prev = 0
    }
  }
  if (letters > 0) n += Math.max(1, 0.75 + 0.2 * letters) + Math.max(0, letters - 16) * 0.45 + flips * 1.2
  return Math.max(1, n)
}

/** Puntuación: 0.75 por carácter ASCII (al azar: ~0.65 reales), los no ASCII por nonAsciiCost, 0.5 por los saltos de
 * línea de detrás; el espacio de delante no cuenta. */
function punctCost(p: string): number {
  let n = 0
  let newline = false
  for (let i = 0; i < p.length; ) {
    const cp = p.codePointAt(i)!
    i += cp > 0xffff ? 2 : 1
    if (cp === 10 || cp === 13) newline = true
    else if (cp !== 32) n += cp < 0x80 ? 0.75 : nonAsciiCost(cp)
  }
  return Math.max(1, n + (newline ? 0.5 : 0))
}

/**
 * Estimación conservadora (sin tokenizador) de los tokens Qwen3 de un texto, para el tope de la memoria. NO es una cota
 * demostrada: se suma un costo por pedazo del pre-tokenizador (arriba) y el resultado se deja entre ceil(bytes / 3) y
 * los bytes. Lo único garantizado: nunca pasa de los bytes (en un BPE de bytes cada token cubre al menos uno) y nunca
 * queda por debajo de bytes / 3, así que la cuenta real es a lo más 3 veces la estimada.
 *
 * Calibrada contra llama-tokenize (vocabulario del GGUF; Fix 1 de la Task 13, constantes en test/memory.test.ts): queda
 * por encima de la cuenta real en las 12 muestras de la calibración (1.2-1.8x), en prosa en inglés y español (1.2-1.6x)
 * y en las muestras hostiles de la revisión (base64, hex, letras al azar, CJK, acentos, puntuación, cirílico, emoji,
 * marcas combinantes, espacios: 1.0-1.6x; 200 KB de espacios mezclados 1.3x). Por debajo, la que se conoce: palabras
 * cortas de letras minúsculas al azar (0.7x; distinguirlas de palabras reales pediría el vocabulario).
 */
export function estimateTokens(s: string): number {
  let n = 0
  for (const m of s.matchAll(QWEN2_PIECES)) {
    const p = m[0]
    const c0 = p.charCodeAt(0)
    const last = p.charCodeAt(p.length - 1)
    if (c0 === 39 && CONTRACTION.test(p)) n += 1
    else if (isSpace(c0) && ALL_SPACE.test(p)) n += spaceCost(p)
    else if (p.length <= 2 && ONE_NUMBER.test(p)) n += c0 < 0x80 ? 1 : utf8Len(p.codePointAt(0)!)
    else if ((last >= 0x80 || asciiLetter(last)) && LETTER.test(p.slice(-2))) {
      const at = m.index ?? 0
      const before = at > 0 ? s.charCodeAt(at - 1) : 0
      n += wordCost(p, before >= 48 && before <= 57)
    } else n += punctCost(p)
  }
  const bytes = Buffer.byteLength(s)
  return Math.min(bytes, Math.max(Math.ceil(bytes / 3), Math.ceil(n)))
}

/** Los tokens estimados del bloque <project-memory> que lleva `text` (las etiquetas cuentan): el tope de la memoria. */
export const memoryTokens = (text: string): number => estimateTokens(memoryBlock(text))

/** Lo que puede ir entre "<", "/" y el nombre de una etiqueta sin que deje de parecerla: espacios e invisibles. */
const GAP = "[\\s\\u00ad\\u180e\\u200b-\\u200f\\u2060-\\u2064\\ufeff]*"
const tagPattern = (names: string) => new RegExp(`<(${GAP}/?${GAP})(${names})(?![\\w-])`, "giu")
/** Las etiquetas del bloque (memoryBlock) y, dentro del texto de un archivo, también las de cada archivo (fitMemory). */
const BLOCK_TAGS = tagPattern("project-memory")
const ALL_TAGS = tagPattern("project-memory|memory-file")
/** Un "_" tras el nombre de cada etiqueta, abierta o cerrada, sin importar mayúsculas ni espacios o invisibles en medio:
 * `</project-memory>` queda `</project-memory_>` y `</Memory-File>` queda `</Memory-File_>`; nadie cierra el bloque o
 * un archivo antes de tiempo ni abre uno falso. Idempotente. */
const neutralTags = (s: string, tags: RegExp) => s.replace(tags, "<$1$2_")
/** Un atributo entre comillas dobles. */
const attr = (s: string) => s.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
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

/** El texto llano de la memoria: sin BOM, LF, sin 0x00 y sin etiquetas del bloque ni de archivo. */
export function plainMemoryText(s: string): string {
  let t = (s.startsWith(BOM) ? s.slice(1) : s).replace(/\r\n?/g, "\n")
  if (t.includes("\0")) t = t.replaceAll("\0", REPLACEMENT)
  return neutralTags(t, ALL_TAGS)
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
 * Un archivo dentro del bloque: `<memory-file path="ETIQUETA">`, su texto y `</memory-file>`. La etiqueta va escapada
 * como atributo y el texto no puede traer etiquetas de archivo ni del bloque (neutralTags, también en mayúsculas o con
 * espacios o invisibles en medio): un archivo no puede cerrar el suyo ni hacerse pasar por otro (p. ej. por
 * `~/.config/chimp/AGENTS.md` dentro de un AGENTS.md ajeno), ni con líneas `# ...` que imiten un encabezado.
 */
export const memoryFileBlock = (label: string, text: string): string =>
  `<memory-file path="${attr(label)}">\n${neutralTags(text.replace(/\s+$/, ""), ALL_TAGS)}\n</memory-file>\n`

/** Une la memoria con un tope; si no cabe, recorta por el final de los archivos más lejanos (los primeros). */
export function fitMemory(
  files: MemoryFile[],
  o: { max: number; measure: (s: string) => number },
): { text: string; used: number; total: number; trimmed: boolean } {
  const render = (fs: { label: string; text: string }[]) =>
    fs
      .filter((f) => f.text.trim() !== "")
      .map((f) => memoryFileBlock(f.label, f.text))
      .join("")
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

/** El bloque para la nota del primer mensaje; una etiqueta del bloque dentro del texto se neutraliza (las de archivo
 * no: son las de fitMemory). */
export function memoryBlock(text: string): string {
  if (!text) return ""
  return MEMORY_OPEN + neutralTags(text, BLOCK_TAGS) + (text.endsWith("\n") ? "" : "\n") + MEMORY_CLOSE
}
