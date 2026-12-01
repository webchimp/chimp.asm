// Verificador de enlaces integrado (spec SP5 §11.3): tras write_file/edit_file en archivos web, busca recursos que no
// existen (locales siempre; remotos solo si el nivel no es local, por egress "link_check"). Solo reporta lo nuevo de la
// sesión y solo si hay algo roto. La primera prueba real tuvo cuatro URLs de Unsplash inventadas: esto las delata.
//
// Roto = una falla segura: 404/410, un nombre que no existe en el DNS, una URL inválida, un archivo local que no está.
// Lo demás (401/403, 429, 5xx, tiempo agotado, un error pasajero del DNS, una dirección privada negada por egress) es
// "no verificable": queda en el resultado de checkLinks pero el guardián no se lo dice al modelo (no lo pone a perseguir
// errores pasajeros). egress sigue las redirecciones (≤ 5, cada salto revalidado): aquí nunca llega un 3xx con Location.
import { existsSync } from "node:fs"
import { dirname, extname, isAbsolute, join, relative, resolve } from "node:path"
import type { AgentEvent } from "../agent/events"
import type { GuardCall, ToolGuard } from "../core/tool-runner"
import { EgressDenied, type Egress } from "../net/egress"
import type { PrivacyLevel } from "../providers/types"
import type { ToolOutput } from "../tools/types"
import { HOOK_TO_MODEL_MAX } from "./runner"

export const LINK_EXTS = [".html", ".htm", ".css", ".scss", ".js", ".jsx", ".ts", ".tsx", ".vue", ".svelte", ".astro", ".md", ".mdx"]
export interface LinkProblem {
  url: string
  line: number
  why: string
}

/** Tiempo máximo de cada URL remota (DNS, redirecciones y respuesta), concurrencia y URLs nuevas por edición. */
export const LINK_TIMEOUT_MS = 4000
export const LINK_CONCURRENCY = 6
export const LINK_MAX_PER_EDIT = 30

const SKIP = /^(data:|mailto:|tel:|javascript:|#|about:|blob:)/i
const TEMPLATE = /\{\{|\$\{|<%|\{%|#\{/
/** Otro esquema (file:, chrome:, ftp:…) no se revisa; tampoco los alias de los empaquetadores (~paquete, @/carpeta). */
const OTHER_SCHEME = /^[a-z][a-z0-9+.-]*:/i
const ALIAS = /^(~|@\/)/

/** ¿Es una falla segura (se le dice al modelo) o solo algo que no se pudo verificar? */
export function isBroken(why: string): boolean {
  return !why.startsWith("not verifiable") && !why.startsWith("not checked")
}

/** El número de línea (desde 1) de cada posición, con búsqueda binaria sobre los inicios de línea. */
function lineFinder(text: string): (idx: number) => number {
  const starts = [0]
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) starts.push(i + 1)
  return (idx) => {
    let lo = 0
    let hi = starts.length - 1
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1
      if (starts[mid]! <= idx) lo = mid
      else hi = mid - 1
    }
    return lo + 1
  }
}

export function extractUrls(text: string, ext: string): { url: string; line: number }[] {
  const lineOf = lineFinder(text)
  const out: { url: string; line: number; at: number }[] = []
  const add = (u: string, idx: number) => {
    const url = u.trim()
    if (!url || SKIP.test(url) || TEMPLATE.test(url) || ALIAS.test(url) || /[()]/.test(url)) return
    if (OTHER_SCHEME.test(url) && !/^https?:/i.test(url)) return
    out.push({ url, line: lineOf(idx), at: out.length })
  }
  // los atributos van precedidos de un espacio: `:src`, `v-bind:src`, `[src]` y `data-src` son expresiones o
  // carga diferida, no rutas
  if ([".html", ".htm", ".vue", ".svelte", ".astro", ".jsx", ".tsx", ".md", ".mdx"].includes(ext)) {
    for (const m of text.matchAll(/<(img|script|source|video|audio|iframe|embed|track)\b[^>]*?\ssrc\s*=\s*["']([^"']+)["']/gi)) add(m[2]!, m.index!)
    for (const m of text.matchAll(/<link\b[^>]*>/gi)) {
      const rel = /\srel\s*=\s*["']([^"']+)["']/i.exec(m[0])?.[1] ?? ""
      const href = /\shref\s*=\s*["']([^"']+)["']/i.exec(m[0])?.[1]
      if (href && /stylesheet|icon|preload|apple-touch-icon|manifest/i.test(rel)) add(href, m.index!)
    }
    for (const m of text.matchAll(/\ssrcset\s*=\s*["']([^"']+)["']/gi)) for (const part of m[1]!.split(",")) add(part.trim().split(/\s+/)[0] ?? "", m.index!)
  }
  if ([".css", ".scss", ".html", ".htm", ".vue", ".svelte", ".astro"].includes(ext)) {
    for (const m of text.matchAll(/@import\s+(?:url\()?["']([^"']+)["']/gi)) add(m[1]!, m.index!)
    for (const m of text.matchAll(/url\(\s*["']?([^"')]+)["']?\s*\)/gi)) if (!/@import\s+url\($/i.test(text.slice(Math.max(0, m.index! - 12), m.index! + 4))) add(m[1]!, m.index!)
  }
  if ([".md", ".mdx"].includes(ext)) for (const m of text.matchAll(/!\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)) add(m[1]!, m.index!)
  if ([".js", ".jsx", ".ts", ".tsx", ".vue", ".svelte", ".astro"].includes(ext)) for (const m of text.matchAll(/\bimport\s+(?:[^'"]+\s+from\s+)?["'](https?:\/\/[^"']+)["']/g)) add(m[1]!, m.index!)
  // sin duplicados, por línea y en el orden en que se encontraron
  const seen = new Set<string>()
  return out
    .sort((a, b) => a.line - b.line || a.at - b.at)
    .filter((u) => (seen.has(`${u.line}:${u.url}`) ? false : (seen.add(`${u.line}:${u.url}`), true)))
    .map(({ url, line }) => ({ url, line }))
}

/** Un archivo local: relativo al archivo; absoluto ("/img/x.png") contra cada carpeta del archivo hasta la raíz y
 * contra public/, static/ y assets/ de la raíz. */
function localProblem(url: string, file: string, project: string): string | null {
  const raw = url.split(/[?#]/)[0]!
  if (!raw) return null
  let path = raw
  try {
    path = decodeURI(raw)
  } catch {
    // un % suelto: se busca tal cual
  }
  if (!path.startsWith("/")) return existsSync(resolve(dirname(file), path)) ? null : "local file that does not exist"
  const roots: string[] = []
  const inside = (d: string) => {
    const r = relative(project, d)
    return r === "" || (!r.startsWith("..") && !isAbsolute(r))
  }
  // las carpetas del archivo hasta la raíz (un sitio estático en una subcarpeta se sirve desde ella)
  let d = dirname(file)
  for (;;) {
    roots.push(d)
    if (!inside(d) || relative(project, d) === "" || d === dirname(d)) break
    d = dirname(d)
  }
  for (const sub of ["", "public", "static", "assets"]) roots.push(join(project, sub))
  return roots.some((r) => existsSync(join(r, path))) ? null : "local file that does not exist"
}

const TIMEOUT = "link-check timeout"

/** Por qué una URL remota falla (null = bien). Con Esc lanza (el resultado no cuenta ni se guarda). */
async function remoteProblem(url: string, o: { egress: Egress; timeoutMs: number; allowLoopback?: boolean; signal?: AbortSignal }): Promise<string | null> {
  if (/^https?:\/\/source\.unsplash\.com(\/|$|\?)/i.test(url)) return "source.unsplash.com was retired"
  try {
    new URL(url)
  } catch {
    return "invalid URL"
  }
  /** Se agotó el tiempo de alguna petición (el error que gane la carrera puede ser el del fetch abortado). */
  let timedOut = false
  const once = async (method: "HEAD" | "GET"): Promise<number> => {
    const ac = new AbortController()
    const signal = o.signal ? AbortSignal.any([ac.signal, o.signal]) : ac.signal
    let timer: ReturnType<typeof setTimeout> | undefined
    let onEsc: (() => void) | undefined
    // el tope cubre también el DNS (que no recibe la señal): la carrera devuelve a tiempo aunque la resolución siga
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        timedOut = true
        reject(new Error(TIMEOUT))
        ac.abort()
      }, o.timeoutMs)
      onEsc = () => reject(new Error("aborted"))
      o.signal?.addEventListener("abort", onEsc, { once: true })
    })
    late.catch(() => {})
    const req = o.egress({ url, init: { method, headers: method === "GET" ? { range: "bytes=0-0" } : {}, signal }, ...(o.allowLoopback ? { allowLoopback: true } : {}) }, "link_check")
    req.catch(() => {})
    try {
      const r = await Promise.race([req, late])
      // solo los encabezados: el cuerpo (de un GET con Range que el servidor ignora) no se lee
      await r.body?.cancel().catch(() => {})
      return r.status
    } finally {
      clearTimeout(timer)
      if (onEsc) o.signal?.removeEventListener("abort", onEsc)
    }
  }
  try {
    let status = await once("HEAD")
    // hay servidores que no aceptan HEAD (405, 403, 501…): se confirma con un GET de un byte
    if (status >= 400) status = await once("GET")
    if (status < 400) return null
    if (status === 404 || status === 410) return String(status)
    return `not verifiable (${status})`
  } catch (e) {
    if (o.signal?.aborted) throw e
    if (e instanceof EgressDenied) {
      const dns = /^cannot resolve \S+(?: \(([A-Z0-9_]+)\))?$/.exec(e.reason)
      if (dns) return !dns[1] || /NOTFOUND|NONAME|NODATA/.test(dns[1]) ? "the host does not resolve" : `not verifiable (DNS ${dns[1]})`
      if (e.reason === "invalid URL") return "invalid URL"
      return `not checked (${e.reason})`
    }
    if (timedOut) return `not verifiable (no answer within ${o.timeoutMs >= 1000 ? `${Math.round(o.timeoutMs / 1000)} s` : `${o.timeoutMs} ms`})`
    // conexión rechazada, TLS, un corte: pasajero o del servidor, no una prueba de que el recurso no existe
    return "not verifiable (the connection failed)"
  }
}

export async function checkLinks(o: {
  file: string
  text: string
  project: string
  level: PrivacyLevel
  egress: Egress
  cache: Map<string, string | null>
  timeoutMs?: number
  concurrency?: number
  maxPerEdit?: number
  /** Solo pruebas: un servidor en localhost. */
  allowLoopback?: boolean
  /** web.inLocal: también en el nivel local se revisan las URLs remotas. */
  webInLocal?: boolean
  /** Esc: deja de revisar (lo que falta no se guarda en la caché). */
  signal?: AbortSignal
}): Promise<{ problems: LinkProblem[]; unverifiedLocal: number }> {
  const urls = extractUrls(o.text, extname(o.file).toLowerCase())
  const problems: LinkProblem[] = []
  const isRemote = (u: string) => /^https?:\/\//i.test(u) || u.startsWith("//")
  const remote = urls.filter((u) => isRemote(u.url))
  for (const u of urls) {
    if (isRemote(u.url)) continue
    const why = localProblem(u.url, o.file, o.project)
    if (why) problems.push({ ...u, why })
  }
  if (o.level === "local" && !o.webInLocal) return { problems, unverifiedLocal: remote.length }
  const full = (u: string) => (u.startsWith("//") ? `https:${u}` : u)
  // cada URL una vez: las que ya están en la caché no cuentan en el tope por edición
  const todo = [...new Set(remote.map((u) => full(u.url)))].filter((u) => !o.cache.has(u)).slice(0, o.maxPerEdit ?? LINK_MAX_PER_EDIT)
  let next = 0
  const worker = async () => {
    while (next < todo.length && !o.signal?.aborted) {
      const url = todo[next++]!
      try {
        const why = await remoteProblem(url, { egress: o.egress, timeoutMs: o.timeoutMs ?? LINK_TIMEOUT_MS, allowLoopback: o.allowLoopback, signal: o.signal })
        if (!o.signal?.aborted) o.cache.set(url, why)
      } catch {
        // Esc: se deja de revisar
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(o.concurrency ?? LINK_CONCURRENCY, todo.length) }, worker))
  for (const u of remote) {
    const why = o.cache.get(full(u.url))
    if (why) problems.push({ ...u, why })
  }
  return { problems: problems.sort((a, b) => a.line - b.line), unverifiedLocal: 0 }
}

export interface LinkCheckOptions {
  /** La raíz del proyecto (rutas absolutas como "/img/x.png" y el nombre que ve el modelo). */
  project: string
  /** La carpeta de trabajo (las rutas de las herramientas son relativas a ella). */
  cwd: string
  level: () => PrivacyLevel
  /** Sin salida a la red: solo los archivos locales (lo remoto queda sin revisar, sin aviso). */
  egress?: Egress
  read: (path: string) => string | null
  /** web.inLocal de la configuración. */
  webInLocal?: () => boolean
  /** El id de la sesión: al cambiar (/clear, /resume) se olvida lo ya reportado y la caché. */
  sessionId?: () => string
  /** La línea en la tarjeta de la herramienta (hook-start/hook-end, como los hooks del usuario). */
  emit?: (e: AgentEvent) => void
  /** Se aborta con Esc. */
  signal?: () => AbortSignal
  timeoutMs?: number
}

const noEgress: Egress = async () => {
  throw new EgressDenied("no network access in this session")
}

export class LinkCheckGuard implements ToolGuard {
  readonly name = "link-check"
  private reported = new Set<string>()
  private cache = new Map<string, string | null>()
  private session: string | undefined
  constructor(private o: LinkCheckOptions) {}

  async afterRun(c: GuardCall, out: ToolOutput): Promise<string | void> {
    if (!out.ok || (c.name !== "write_file" && c.name !== "edit_file")) return
    const file = c.tool.paths(c.args, this.o.cwd)[0]
    if (!file || !LINK_EXTS.includes(extname(file).toLowerCase())) return
    const text = this.o.read(file)
    if (text === null || extractUrls(text, extname(file).toLowerCase()).length === 0) return
    const sid = this.o.sessionId?.()
    if (sid !== this.session) {
      this.session = sid
      this.reported.clear()
      this.cache.clear()
    }
    const signal = this.o.signal?.()
    if (signal?.aborted) return
    this.o.emit?.({ type: "hook-start", toolId: c.id, name: this.name })
    const t0 = performance.now()
    const r = await checkLinks({
      file,
      text,
      project: this.o.project,
      level: this.o.level(),
      egress: this.o.egress ?? noEgress,
      cache: this.cache,
      webInLocal: this.o.webInLocal?.() ?? false,
      ...(signal ? { signal } : {}),
      ...(this.o.timeoutMs !== undefined ? { timeoutMs: this.o.timeoutMs } : {}),
    })
    const ms = performance.now() - t0
    if (signal?.aborted) {
      this.o.emit?.({ type: "hook-end", toolId: c.id, name: this.name, ok: false, ms })
      return
    }
    const fresh = r.problems.filter((p) => isBroken(p.why) && !this.reported.has(`${file}|${p.url}`))
    for (const p of fresh) this.reported.add(`${file}|${p.url}`)
    const lines = fresh.map((p) => `- line ${p.line}: ${p.url} → ${p.why}`)
    if (r.unverifiedLocal && !this.reported.has(`${file}|#local`)) {
      this.reported.add(`${file}|#local`)
      lines.push(`- ${r.unverifiedLocal} remote URLs not verified (local level): use local files or clearly marked placeholders`)
    }
    const text2 = lines.length ? cap(`[hook link-check]\nProblems with links in ${this.shown(file)}:\n${lines.join("\n")}`) : undefined
    this.o.emit?.({ type: "hook-end", toolId: c.id, name: this.name, ok: fresh.length === 0, ms, ...(text2 ? { text: text2 } : {}) })
    return text2
  }

  private shown(file: string): string {
    const r = relative(this.o.project, file)
    return r && !r.startsWith("..") && !isAbsolute(r) ? r : file
  }
}

/** El tope de lo que el modelo lee de un hook (HOOK_TO_MODEL_MAX), cortado en un fin de línea. */
function cap(s: string): string {
  if (s.length <= HOOK_TO_MODEL_MAX) return s
  const note = "\n… [more problems cut]"
  const cut = s.slice(0, HOOK_TO_MODEL_MAX - note.length)
  const nl = cut.lastIndexOf("\n")
  return (nl > 0 ? cut.slice(0, nl) : cut) + note
}
