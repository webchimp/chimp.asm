// El portapapeles del sistema (spec SP6 §2.1): escribir con OSC 52 (la terminal lo copia) y, en WSL, también con
// clip.exe; leer texto o una imagen del portapapeles de Windows con powershell.exe (Windows Terminal no contesta las
// lecturas de OSC 52). Nunca lanza: un fallo es false/null y la interfaz lo dice.
import { existsSync } from "node:fs"
import { IMAGE_MAX_BYTES } from "./images"

export interface ClipboardRunner {
  (argv: string[], o: { stdin: Uint8Array | null; timeoutMs: number; env: Record<string, string> }): Promise<{ code: number; stdout: Uint8Array } | null>
}

export interface ClipboardDeps {
  wsl: boolean
  /** La ruta de clip.exe o powershell.exe (null: no está). */
  exe(name: "clip" | "powershell"): string | null
  run: ClipboardRunner
  /** El entorno de los procesos: mínimo (sin llaves), con lo que la interoperabilidad de WSL necesita. */
  env: Record<string, string>
}

export interface Clipboard {
  copy(text: string): Promise<boolean>
  readText(): Promise<string | null>
  readImage(): Promise<Uint8Array | null>
}

const COPY_TIMEOUT_MS = 5000
const READ_TIMEOUT_MS = 8000
const WIN_PATHS: Record<"clip" | "powershell", string> = {
  clip: "/mnt/c/Windows/System32/clip.exe",
  powershell: "/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe",
}

/** ¿Corre dentro de WSL? (la distribución lo anuncia, o existe el registro de interoperabilidad) */
export function isWsl(env: Record<string, string | undefined> = process.env, exists: (p: string) => boolean = existsSync): boolean {
  return Boolean(env.WSL_DISTRO_NAME) || exists("/proc/sys/fs/binfmt_misc/WSLInterop")
}

/** El texto como lo lee clip.exe sin romper acentos: BOM FF FE y UTF-16LE. */
export function utf16leWithBom(text: string): Uint8Array {
  const out = new Uint8Array(2 + text.length * 2)
  out[0] = 0xff
  out[1] = 0xfe
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i)
    out[2 + i * 2] = c & 0xff
    out[3 + i * 2] = c >> 8
  }
  return out
}

/** Corre `argv` con un límite garantizado: al vencer, SIGKILL y null sin esperar la tubería (un nieto puede dejarla abierta). */
export const runWithTimeout: ClipboardRunner = async (argv, o) => {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const p = Bun.spawn(argv, { env: o.env, stdin: o.stdin ?? "ignore", stdout: "pipe", stderr: "ignore" })
    const run = Promise.all([new Response(p.stdout).arrayBuffer(), p.exited]).then(([stdout, code]) => ({ code, stdout: new Uint8Array(stdout) }))
    run.catch(() => {}) // si el límite gana, que un rechazo posterior no quede sin atender
    const limit = new Promise<null>((resolve) => {
      timer = setTimeout(() => {
        try {
          p.kill(9)
        } catch {}
        resolve(null)
      }, o.timeoutMs)
    })
    const r = await Promise.race([run, limit])
    return r && !p.signalCode ? r : null
  } catch {
    return null
  } finally {
    if (timer) clearTimeout(timer)
  }
}

export function defaultClipboardDeps(): ClipboardDeps {
  const env: Record<string, string> = { PATH: "/usr/bin:/bin" }
  // la interoperabilidad de WSL encuentra su socket por WSL_INTEROP; sin ella no arranca un .exe
  for (const k of ["WSL_INTEROP", "WSL_DISTRO_NAME"]) if (process.env[k]) env[k] = process.env[k]!
  return {
    wsl: isWsl(),
    exe: (name) => (existsSync(WIN_PATHS[name]) ? WIN_PATHS[name] : Bun.which(`${name}.exe`)),
    run: runWithTimeout,
    env,
  }
}

/** Copia `text`: OSC 52 y, en WSL, clip.exe. true si alguno lo tomó. */
export async function copyText(text: string, o: { osc52?: (t: string) => boolean; deps?: ClipboardDeps } = {}): Promise<boolean> {
  if (!text) return false
  let ok = false
  try {
    ok = o.osc52?.(text) ?? false
  } catch {
    ok = false
  }
  const d = o.deps ?? defaultClipboardDeps()
  if (!d.wsl) return ok
  try {
    const clip = d.exe("clip")
    if (!clip) return ok
    const r = await d.run([clip], { stdin: utf16leWithBom(text), timeoutMs: COPY_TIMEOUT_MS, env: d.env })
    return ok || (r !== null && r.code === 0)
  } catch {
    return ok // un runner inyectado que lanza no pierde el resultado de OSC 52
  }
}

const psArgs = (sta: boolean, script: string) => ["-NoProfile", "-NonInteractive", ...(sta ? ["-STA"] : []), "-Command", script]

/** El texto del portapapeles de Windows (solo WSL); null si no hay, falla o no es WSL. */
export async function readClipboardText(deps: ClipboardDeps = defaultClipboardDeps()): Promise<string | null> {
  if (!deps.wsl) return null
  const ps = deps.exe("powershell")
  if (!ps) return null
  const script = "[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; $t = Get-Clipboard -Raw; if ($t) { [Console]::Out.Write($t) }"
  const r = await deps.run([ps, ...psArgs(false, script)], { stdin: null, timeoutMs: READ_TIMEOUT_MS, env: deps.env })
  if (!r || r.code !== 0 || r.stdout.length === 0) return null
  return new TextDecoder().decode(r.stdout).replace(/\r\n/g, "\n") // solo CRLF; un \r suelto se conserva
}

/** La imagen del portapapeles de Windows como PNG (solo WSL); null si no hay imagen o falla. */
export async function readClipboardImage(deps: ClipboardDeps = defaultClipboardDeps()): Promise<Uint8Array | null> {
  if (!deps.wsl) return null
  const ps = deps.exe("powershell")
  if (!ps) return null
  const script =
    "Add-Type -AssemblyName System.Windows.Forms; Add-Type -AssemblyName System.Drawing; " +
    "$i = [System.Windows.Forms.Clipboard]::GetImage(); if (-not $i) { exit 3 }; " +
    "$m = New-Object System.IO.MemoryStream; $i.Save($m, [System.Drawing.Imaging.ImageFormat]::Png); " +
    "[Console]::Out.Write([Convert]::ToBase64String($m.ToArray()))"
  const r = await deps.run([ps, ...psArgs(true, script)], { stdin: null, timeoutMs: READ_TIMEOUT_MS, env: deps.env })
  if (!r || r.code !== 0) return null
  const b64 = new TextDecoder().decode(r.stdout).trim()
  if (!b64 || b64.length % 4 !== 0 || !/^[A-Za-z0-9+/]+=*$/.test(b64)) return null
  const bytes = new Uint8Array(Buffer.from(b64, "base64"))
  if (bytes.length > IMAGE_MAX_BYTES) return null
  // firma PNG: 89 50 4E 47
  if (bytes.length < 4 || bytes[0] !== 0x89 || bytes[1] !== 0x50 || bytes[2] !== 0x4e || bytes[3] !== 0x47) return null
  return bytes
}

/** El portapapeles real (OSC 52 por el renderer que se pase). */
export function systemClipboard(osc52?: (t: string) => boolean): Clipboard {
  const deps = defaultClipboardDeps()
  return {
    copy: (text) => copyText(text, { osc52, deps }),
    readText: () => readClipboardText(deps),
    readImage: () => readClipboardImage(deps),
  }
}
