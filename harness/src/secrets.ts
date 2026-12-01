// Llaves de los proveedores (spec SP5 §6.2). Orden: CHIMP_<PROVEEDOR>_API_KEY → la variable estándar del proveedor →
// ~/.config/chimp/secrets.json (archivo regular del usuario, 0600 o más estricto, ≤ 64 KiB). Cloudflare solo con
// CHIMP_CLOUDFLARE_AI_TOKEN o secrets.json: CLOUDFLARE_API_TOKEN es el token de DNS del usuario y este módulo nunca lo lee
// (solo consulta los nombres de su lista). Las llaves nunca se muestran: describe() dice de dónde vienen.
// secretsPath() calcula la misma carpeta que configPath() de config.ts sin importarlo (config.ts → tools/registry →
// tools/bash.ts → este módulo sería un ciclo).
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, isAbsolute, join } from "node:path"
import { ensurePrivateDir, writeBytesAtomic } from "./control/snapshots"

export const KEY_ENVS: Record<string, string[]> = {
  openrouter: ["CHIMP_OPENROUTER_API_KEY", "OPENROUTER_API_KEY"],
  nvidia: ["CHIMP_NVIDIA_API_KEY", "NVIDIA_API_KEY"],
  gemini: ["CHIMP_GEMINI_API_KEY", "GEMINI_API_KEY"],
  groq: ["CHIMP_GROQ_API_KEY", "GROQ_API_KEY"],
  cloudflare: ["CHIMP_CLOUDFLARE_AI_TOKEN"],
}
export const SECRETS_MAX_BYTES = 64 * 1024

export function keyEnvNames(provider: string, keyEnv?: string): string[] {
  const known = KEY_ENVS[provider]
  if (known) return known
  const own = `CHIMP_${provider.toUpperCase().replace(/[^A-Z0-9]/g, "_")}_API_KEY`
  return keyEnv && keyEnv !== own ? [own, keyEnv] : [own]
}

export function allKeyEnvNames(providers: Record<string, { keyEnv?: string }>): string[] {
  const out = new Set<string>()
  for (const p of new Set([...Object.keys(KEY_ENVS), ...Object.keys(providers)])) for (const n of keyEnvNames(p, providers[p]?.keyEnv)) out.add(n)
  out.delete("CLOUDFLARE_API_TOKEN")
  return [...out]
}

export function secretsPath(env: Record<string, string | undefined> = process.env): string {
  const x = env.XDG_CONFIG_HOME
  return join(x && isAbsolute(x) ? x : join(env.HOME ?? homedir(), ".config"), "chimp", "secrets.json")
}

export function readSecretsFile(path: string, uid = process.getuid?.()): { kind: "missing" } | { kind: "ok"; data: Record<string, string> } | { kind: "refused"; problem: string } {
  let st
  try {
    st = lstatSync(path)
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return { kind: "missing" }
    return { kind: "refused", problem: `${path}: cannot read it (${(e as NodeJS.ErrnoException).code})` }
  }
  if (st.isSymbolicLink()) return { kind: "refused", problem: `${path} is a symbolic link; it must be a regular file (keys are not read from it)` }
  if (!st.isFile()) return { kind: "refused", problem: `${path} is not a regular file` }
  if (uid !== undefined && st.uid !== uid) return { kind: "refused", problem: `${path} is owned by uid ${st.uid}, not by you; keys are not read from it` }
  if (st.mode & 0o077) return { kind: "refused", problem: `${path} is readable by others (mode ${(st.mode & 0o777).toString(8)}); run chmod 600 "${path}"` }
  if (st.size > SECRETS_MAX_BYTES) return { kind: "refused", problem: `${path} is larger than 64 KiB` }
  let fd: number
  try {
    fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
  } catch (e) {
    // cambió entre lstat y open (p. ej. por un enlace: ELOOP)
    return { kind: "refused", problem: `${path}: cannot read it (${(e as NodeJS.ErrnoException).code})` }
  }
  let text: string
  try {
    const f = fstatSync(fd)
    if (!f.isFile() || f.size > SECRETS_MAX_BYTES || (uid !== undefined && f.uid !== uid) || f.mode & 0o077)
      return { kind: "refused", problem: `${path} changed while reading it` }
    const buf = Buffer.alloc(f.size)
    let n = 0
    while (n < f.size) {
      const r = readSync(fd, buf, n, f.size - n, n)
      if (r <= 0) break
      n += r
    }
    text = buf.subarray(0, n).toString("utf8")
  } finally {
    closeSync(fd)
  }
  let v: unknown
  try {
    v = JSON.parse(text)
  } catch {
    return { kind: "refused", problem: `${path} is not valid JSON ({"openrouter": "…", "nvidia": "…"})` }
  }
  if (typeof v !== "object" || v === null || Array.isArray(v)) return { kind: "refused", problem: `${path} must be a JSON object of provider → key` }
  const data: Record<string, string> = {}
  for (const [k, x] of Object.entries(v)) if (typeof x === "string" && x.length > 0 && x.length <= 4096 && !/[\x00-\x1f]/.test(x)) data[k] = x
  return { kind: "ok", data }
}

type Source = { kind: "env"; name: string } | { kind: "file" }

export class Secrets {
  private keys = new Map<string, { value: string; source: Source }>()
  private names = new Map<string, string[]>()

  static load(o: { env: Record<string, string | undefined>; path: string; providers: Record<string, { keyEnv?: string }>; uid?: number }): { secrets: Secrets; problems: string[] } {
    const s = new Secrets()
    const problems: string[] = []
    const file = readSecretsFile(o.path, o.uid)
    if (file.kind === "refused") problems.push(file.problem)
    for (const p of new Set([...Object.keys(KEY_ENVS), ...Object.keys(o.providers)])) {
      const names = keyEnvNames(p, o.providers[p]?.keyEnv)
      s.names.set(p, names)
      let found = false
      for (const n of names) {
        if (n === "CLOUDFLARE_API_TOKEN") continue
        const v = o.env[n]
        if (typeof v === "string" && v.trim() !== "") {
          s.keys.set(p, { value: v.trim(), source: { kind: "env", name: n } })
          found = true
          break
        }
      }
      if (!found && file.kind === "ok" && file.data[p]) s.keys.set(p, { value: file.data[p]!, source: { kind: "file" } })
    }
    return { secrets: s, problems }
  }

  get(provider: string): string | undefined {
    return this.keys.get(provider)?.value
  }
  source(provider: string): Source | undefined {
    return this.keys.get(provider)?.source
  }
  /** "key: env OPENROUTER_API_KEY" · "key: secrets.json" · "no key (…)": nunca la llave ni un pedazo. */
  describe(provider: string): string {
    const s = this.source(provider)
    if (s?.kind === "env") return `key: env ${s.name}`
    if (s?.kind === "file") return "key: secrets.json"
    const std = (this.names.get(provider) ?? keyEnvNames(provider)).at(-1)
    return `no key (${std} or chimp --set-key ${provider})`
  }
  values(): string[] {
    return [...this.keys.values()].map((k) => k.value)
  }
}

/** Quita del entorno las variables de llaves (los procesos hijos heredan el entorno ya limpio). */
export function scrubEnv(env: Record<string, string | undefined>, names: string[]): void {
  for (const n of names) if (n !== "CLOUDFLARE_API_TOKEN") delete env[n]
}

export const SECRET_PATTERNS: { type: string; re: RegExp }[] = [
  { type: "private-key", re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g },
  { type: "openrouter", re: /\bsk-or-[A-Za-z0-9_-]{20,}/g },
  { type: "nvidia", re: /\bnvapi-[A-Za-z0-9_-]{20,}/g },
  { type: "google", re: /\bAIza[0-9A-Za-z_-]{35}\b/g },
  { type: "groq", re: /\bgsk_[A-Za-z0-9]{20,}/g },
  { type: "github", re: /\b(?:ghp_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{20,})/g },
  { type: "aws", re: /\bAKIA[0-9A-Z]{16}\b/g },
  { type: "slack", re: /\bxox[bp]-[A-Za-z0-9-]{10,}/g },
]

/** Cambia llaves conocidas y los valores exactos de `values` por [REDACTED:<tipo>]. */
export function redactSecrets(text: string, values: string[]): { text: string; count: number } {
  let count = 0
  let out = text
  for (const v of values)
    if (v.length >= 8 && out.includes(v)) {
      count += out.split(v).length - 1
      out = out.split(v).join("[REDACTED:loaded-key]")
    }
  for (const p of SECRET_PATTERNS)
    out = out.replace(p.re, () => {
      count++
      return `[REDACTED:${p.type}]`
    })
  return { text: out, count }
}

function readJsonObject(path: string): Record<string, string> {
  const r = readSecretsFile(path)
  if (r.kind === "refused") throw new Error(r.problem)
  return r.kind === "ok" ? r.data : {}
}

/** El nombre de un proveedor para secrets.json (minúsculas, cifras y guiones; hasta 40). Lanza si no vale. */
export function checkProviderName(provider: string): void {
  if (!/^[a-z0-9][a-z0-9-]{0,39}$/.test(provider)) throw new Error(`invalid provider name "${provider}"`)
}

export function setKey(path: string, provider: string, value: string): void {
  checkProviderName(provider)
  const v = value.trim()
  if (!v || /[\x00-\x1f]/.test(v) || v.length > 4096) throw new Error("the key is empty or has control characters")
  const data = readJsonObject(path)
  data[provider] = v
  ensurePrivateDir(dirname(path))
  writeBytesAtomic(path, new TextEncoder().encode(JSON.stringify(data, null, 2) + "\n"), 0o600)
}

export function removeKey(path: string, provider: string): boolean {
  const data = readJsonObject(path)
  if (!(provider in data)) return false
  delete data[provider]
  writeBytesAtomic(path, new TextEncoder().encode(JSON.stringify(data, null, 2) + "\n"), 0o600)
  return true
}

/** Lee una línea sin eco (en una terminal, modo crudo); sin terminal, la primera línea de la entrada. */
export async function readSecretInput(input: AsyncIterable<Uint8Array> & { isTTY?: boolean; setRawMode?: (b: boolean) => void }, write: (s: string) => void): Promise<string> {
  const tty = input.isTTY === true && typeof input.setRawMode === "function"
  if (tty) input.setRawMode!(true)
  let s = ""
  const dec = new TextDecoder()
  try {
    for await (const chunk of input) {
      for (const ch of dec.decode(chunk, { stream: true })) {
        if (ch === "\r" || ch === "\n") return s
        if (ch === "\u0003") throw new Error("cancelled")
        if (ch === "\u007f" || ch === "\b") s = s.slice(0, -1)
        else s += ch
      }
    }
    return s
  } finally {
    if (tty) input.setRawMode!(false)
    write("\n")
  }
}
