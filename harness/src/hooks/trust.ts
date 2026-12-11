// De dónde vienen los hooks y cuáles corren (spec SP5 §11.2). Los de la configuración del usuario
// (~/.config/chimp/config.json) son suyos: corren. Los de un repositorio (<proyecto>/.chimp/config.json) y los importados
// de Claude Code (con hooks.importClaude: ~/.claude/settings.json, <proyecto>/.claude/settings.json y
// settings.local.json) NO corren hasta que el usuario los revisa con /hooks y los acepta con /hooks trust: se guarda el
// SHA-256 del JSON de los hooks de esa fuente en ~/.config/chimp/trust.json (0600, escritura atómica); cualquier cambio
// en ese JSON pide confianza otra vez.
//
// Los archivos se leen con las guardas de las skills y los comandos: solo archivos regulares (lstat; en el proyecto ni el
// archivo ni su carpeta pueden ser enlaces), abiertos con O_NONBLOCK (un FIFO no cuelga), con tope de tamaño, y el JSON
// en objetos sin prototipo. Solo se toman hooks.PostToolUse, hooks.Stop y hooks.Notification, con la validación de la Task 6 (grupos con
// hooks[].type "command"); los grupos y hooks que no sirven se descartan con un aviso (los de Claude Code de otro tipo,
// como "prompt", se ignoran). Un matcher se compila a prueba (try/catch) y con tope de largo (runner.ts MATCHER_MAX).
import { createHash } from "node:crypto"
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from "node:fs"
import { dirname, join } from "node:path"
import type { ChimpConfig } from "../config"
import type { HookCommand, HookGroup } from "../config-sections"
import { ensurePrivateDir, writeBytesAtomic } from "../control/snapshots"
import { chimpConfigDir } from "../xdg"
import { MATCHER_MAX } from "./runner"

export interface HookSource {
  /** Para mostrar: "config", "<project>/.chimp/config.json", "~/.claude/settings.json"… */
  source: string
  /** La ruta absoluta del archivo (la clave de trust.json); "config" para la configuración del usuario. */
  path: string
  /** `Notification` solo está si la fuente trae alguno: así el JSON (la huella de trust.json) de una fuente sin ellos es el
   * de antes y su confianza sigue valiendo. */
  groups: { PostToolUse: HookGroup[]; Stop: HookGroup[]; Notification?: HookGroup[] }
  /** De la configuración del usuario: corre sin /hooks trust. */
  userOwned: boolean
  /** Lo que no se pudo leer o se descartó (para /hooks). */
  problems: string[]
}

/** Tope de un archivo de hooks (settings.json de Claude Code trae también permisos y otras claves). */
export const HOOKS_FILE_MAX_BYTES = 256 * 1024
const TRUST_MAX_BYTES = 1 << 20
/** Tope de grupos por evento y de hooks por grupo que se toman de una fuente. */
const MAX_GROUPS = 64
const MAX_HOOKS = 32
const MAX_COMMAND = 8192

export function trustPath(env: Record<string, string | undefined> = process.env): string {
  return join(chimpConfigDir(env), "trust.json")
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v)
const own = (o: Record<string, unknown>, k: string): unknown => (Object.hasOwn(o, k) ? o[k] : undefined)

/** JSON en objetos sin prototipo: "__proto__", "constructor" o "toString" son claves como cualquier otra. */
export function parseBare(text: string): unknown {
  return JSON.parse(text, (_k, v: unknown) => (isObj(v) ? Object.assign(Object.create(null) as Record<string, unknown>, v) : v))
}

/**
 * Lee un archivo con las guardas de las skills: regular (lstat; un enlace solo con `followLink`), O_NONBLOCK, tope de
 * tamaño. null si no existe; `problem` si existe y no se lee.
 */
export function readGuarded(path: string, max: number, followLink: boolean): { text: string } | { problem: string } | null {
  let st
  try {
    st = lstatSync(path)
  } catch {
    return null
  }
  if (st.isSymbolicLink() && !followLink) return { problem: "is a symbolic link (not read)" }
  if (!st.isSymbolicLink() && !st.isFile()) return { problem: "is not a regular file" }
  let fd: number | undefined
  try {
    fd = openSync(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (followLink ? 0 : (constants.O_NOFOLLOW ?? 0)))
    const f = fstatSync(fd)
    if (!f.isFile()) return { problem: "is not a regular file" }
    if (f.size > max) return { problem: `is larger than ${Math.round(max / 1024)} KiB` }
    const buf = Buffer.alloc(Math.min(f.size, max) + 1)
    let n = 0
    for (;;) {
      const r = readSync(fd, buf, n, buf.length - n, null)
      if (r <= 0) break
      n += r
      if (n >= buf.length) break
    }
    if (n > max) return { problem: `is larger than ${Math.round(max / 1024)} KiB` }
    return { text: buf.subarray(0, n).toString("utf8") }
  } catch {
    return { problem: "cannot be read" }
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

/** Un matcher utilizable: texto de a lo más MATCHER_MAX caracteres que compila como expresión regular. */
function matcherOk(m: string): boolean {
  if (m.length > MATCHER_MAX) return false
  try {
    new RegExp(m)
    return true
  } catch {
    return false
  }
}

/**
 * Los grupos válidos de un evento (formato de Claude Code / Task 6): `{ matcher?, paths?, hooks: [{ type: "command",
 * command, timeout? }] }`. Cada grupo y cada hook se arman de nuevo (solo los campos conocidos, en orden fijo: el JSON
 * de la huella es estable). `strict` (la configuración de chimp de un repositorio): un hook de otro tipo es un problema;
 * sin él (Claude Code), se ignora sin aviso.
 */
export function parseHookGroups(raw: unknown, at: string, strict: boolean, problems: string[], noPaths = false): HookGroup[] {
  if (raw === undefined) return []
  if (!Array.isArray(raw)) {
    problems.push(`${at} must be a list`)
    return []
  }
  const out: HookGroup[] = []
  raw.slice(0, MAX_GROUPS).forEach((g, gi) => {
    const where = `${at}[${gi}]`
    if (!isObj(g)) return void problems.push(`${where} is not an object (ignored)`)
    const matcher = own(g, "matcher")
    const paths = own(g, "paths")
    const hooks = own(g, "hooks")
    if (matcher !== undefined && (typeof matcher !== "string" || !matcherOk(matcher)))
      return void problems.push(`${where}.matcher is not a valid regular expression of up to ${MATCHER_MAX} characters (group ignored)`)
    if (noPaths && paths !== undefined) return void problems.push(`${where}.paths: Notification hooks have no paths; use matcher on done|error|limit|waiting (group ignored)`)
    if (paths !== undefined && (!Array.isArray(paths) || !paths.every((p) => typeof p === "string" && p !== "" && p.length <= 1024)))
      return void problems.push(`${where}.paths must be a list of globs (group ignored)`)
    if (!Array.isArray(hooks)) return void problems.push(`${where}.hooks must be a list (group ignored)`)
    const cmds: HookCommand[] = []
    hooks.slice(0, MAX_HOOKS).forEach((h, hi) => {
      if (!isObj(h)) return void problems.push(`${where}.hooks[${hi}] is not an object (ignored)`)
      const type = own(h, "type")
      const command = own(h, "command")
      const timeout = own(h, "timeout")
      if (type !== "command") {
        if (strict) problems.push(`${where}.hooks[${hi}].type must be "command" (ignored)`)
        return
      }
      if (typeof command !== "string" || command.trim() === "" || command.length > MAX_COMMAND || command.includes("\0"))
        return void problems.push(`${where}.hooks[${hi}].command must be a non-empty command (ignored)`)
      const t = typeof timeout === "number" && Number.isInteger(timeout) && timeout >= 1 && timeout <= 120 ? timeout : undefined
      if (timeout !== undefined && t === undefined) problems.push(`${where}.hooks[${hi}].timeout must be an integer from 1 to 120 (30 is used)`)
      cmds.push({ type: "command", command, ...(t !== undefined ? { timeout: t } : {}) })
    })
    if (cmds.length === 0) return
    out.push({ ...(matcher !== undefined ? { matcher: matcher as string } : {}), ...(paths !== undefined ? { paths: [...(paths as string[])] } : {}), hooks: cmds })
  })
  if (raw.length > MAX_GROUPS) problems.push(`${at} has more than ${MAX_GROUPS} groups (the rest are ignored)`)
  return out
}

/** Los hooks de un archivo ajeno (`hooks.PostToolUse`, `hooks.Stop` y `hooks.Notification`); null si no existe. */
function fileSource(source: string, path: string, o: { strict: boolean; followLink: boolean; dirMustBeReal?: string }): HookSource | null {
  const problems: string[] = []
  const empty = (): HookSource => ({ source, path, groups: { PostToolUse: [], Stop: [] }, userOwned: false, problems })
  if (o.dirMustBeReal !== undefined) {
    // la carpeta del proyecto (.chimp o .claude) no puede ser un enlace: apuntaría fuera del repositorio
    try {
      const d = lstatSync(o.dirMustBeReal)
      if (!d.isDirectory()) return null
    } catch {
      return null
    }
  }
  const r = readGuarded(path, HOOKS_FILE_MAX_BYTES, o.followLink)
  if (r === null) return null
  if ("problem" in r) {
    problems.push(`${source} ${r.problem}`)
    return empty()
  }
  let v: unknown
  try {
    v = parseBare(r.text)
  } catch {
    problems.push(`${source} is not valid JSON`)
    return empty()
  }
  const hooks = isObj(v) ? own(v, "hooks") : undefined
  if (hooks === undefined) return null
  if (!isObj(hooks)) {
    problems.push(`${source}: "hooks" must be an object`)
    return empty()
  }
  const s = empty()
  s.groups.PostToolUse = parseHookGroups(own(hooks, "PostToolUse"), "hooks.PostToolUse", o.strict, problems)
  s.groups.Stop = parseHookGroups(own(hooks, "Stop"), "hooks.Stop", o.strict, problems)
  const notification = parseHookGroups(own(hooks, "Notification"), "hooks.Notification", o.strict, problems, true)
  if (notification.length) s.groups.Notification = notification
  return s
}

/** Cuántos grupos de hooks trae una fuente (de los tres eventos). */
export const hookCount = (s: HookSource): number => s.groups.PostToolUse.length + s.groups.Stop.length + (s.groups.Notification?.length ?? 0)

const hasHooks = (s: HookSource) => hookCount(s) > 0 || s.problems.length > 0

/**
 * Las fuentes de hooks, en orden: la configuración del usuario (confiada), `<proyecto>/.chimp/config.json` y, con
 * `config.hooks.importClaude`, `~/.claude/settings.json` (sin `home`, no se busca), `<proyecto>/.claude/settings.json` y
 * `<proyecto>/.claude/settings.local.json`. Solo las que tienen hooks (o problemas que mostrar).
 */
export function hookSources(o: { config: ChimpConfig; project: string; home?: string }): HookSource[] {
  const cfg = o.config.hooks
  const out: HookSource[] = [
    {
      source: "config",
      path: "config",
      groups: { PostToolUse: cfg?.PostToolUse ?? [], Stop: cfg?.Stop ?? [], ...(cfg?.Notification?.length ? { Notification: cfg.Notification } : {}) },
      userOwned: true,
      problems: [],
    },
  ]
  const chimpDir = join(o.project, ".chimp")
  const proj = fileSource("<project>/.chimp/config.json", join(chimpDir, "config.json"), { strict: true, followLink: false, dirMustBeReal: chimpDir })
  if (proj) out.push(proj)
  if (cfg?.importClaude === true) {
    // el de HOME es del usuario (puede ser un enlace de sus dotfiles), pero igual se confía con /hooks trust: lo escribe
    // también Claude Code y otros programas
    if (o.home !== undefined) {
      const h = fileSource("~/.claude/settings.json", join(o.home, ".claude", "settings.json"), { strict: false, followLink: true })
      if (h) out.push(h)
    }
    const claudeDir = join(o.project, ".claude")
    for (const f of ["settings.json", "settings.local.json"]) {
      const s = fileSource(`<project>/.claude/${f}`, join(claudeDir, f), { strict: false, followLink: false, dirMustBeReal: claudeDir })
      if (s) out.push(s)
    }
  }
  return out.filter(hasHooks)
}

/** El JSON de los hooks de una fuente (lo que se huella y se confía). */
export const sourceJson = (s: HookSource): string => JSON.stringify(s.groups)

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex")

/** trust.json: `{ "<fuente>": "<sha256 del JSON de sus hooks>" }` (0600, escritura atómica). La clave es la ruta absoluta
 * del archivo (dos proyectos con hooks distintos no se pisan). */
export class TrustStore {
  constructor(readonly path: string) {}

  private read(): Record<string, string> {
    const out = Object.create(null) as Record<string, string>
    const r = readGuarded(this.path, TRUST_MAX_BYTES, false)
    if (r === null || "problem" in r) return out
    let v: unknown
    try {
      v = parseBare(r.text)
    } catch {
      return out
    }
    if (!isObj(v)) return out
    for (const k of Object.keys(v)) {
      const h = v[k]
      if (typeof h === "string" && /^[0-9a-f]{64}$/.test(h)) out[k] = h
    }
    return out
  }

  isTrusted(source: string, json: string): boolean {
    const all = this.read()
    return Object.hasOwn(all, source) && all[source] === sha256(json)
  }

  trust(source: string, json: string): void {
    const all = this.read()
    all[source] = sha256(json)
    ensurePrivateDir(dirname(this.path))
    writeBytesAtomic(this.path, new TextEncoder().encode(JSON.stringify(all, null, 2) + "\n"), 0o600)
  }
}
