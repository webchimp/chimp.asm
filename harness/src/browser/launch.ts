// El navegador sin ventana (spec SP5 §13.2): browser.path → CHIMP_BROWSER → ~/.cache/chimp/browser (solo la estructura de
// Chrome for Testing: <versión>/chrome-headless-shell-linux64/chrome-headless-shell, de la versión más nueva a la más vieja,
// y luego chrome-headless-shell-linux64/chrome-headless-shell sin carpeta de versión) → chromium, chromium-browser,
// google-chrome del PATH, con las mismas reglas que el lanzador para Bun: nada bajo la carpeta actual, /proc ni /mnt (salvo
// browser.allowWindows). Se lanza con un perfil temporal 0700 y CDP por pipe (--remote-debugging-pipe, descriptores 3 y 4);
// vive durante la sesión.
//
// Invariantes:
// - chimp nunca descarga un navegador: el spec (§19) deja la instalación de chrome-headless-shell en
//   ~/.cache/chimp/browser al usuario; --doctor dice qué encontró o cómo instalarlo.
// - El hijo corre en su propio grupo de procesos (setsid fijado a /usr/bin o /bin) con un entorno explícito (PATH del
//   sistema, HOME = el perfil temporal, idioma y zona horaria): ninguna llave ni CLOUDFLARE_API_TOKEN, porque no se hereda
//   nada. close() (y la salida de chimp, también la de un error fatal) mata al grupo completo y borra el perfil.
// - CDP solo por pipe (spec SP8): el navegador no abre ningún puerto de DevTools; con uno en 127.0.0.1 cualquier proceso
//   local (un bash del sandbox con red) podría manejarlo y leer file:// o descargar donde quisiera.
// - En la caché solo cuenta la estructura exacta de Chrome for Testing: una carpeta cualquiera (`0evil/chrome-headless-shell`,
//   que antes ganaba por orden alfabético) no se ejecuta.
// - El tráfico propio del navegador (la página y lo que ella pide) NO pasa por net/egress.ts: en el nivel local lo cortan
//   un proxy muerto por contexto y Fetch.requestPaused (page.ts); en los demás, page.ts niega las direcciones privadas.
// - Chrome de Windows (browser.allowWindows): modo reducido sin CDP (screenshotOnly), una captura por proceso.
import { accessSync, chmodSync, constants, existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { dirname, isAbsolute, join } from "node:path"
import type { Subprocess } from "bun"
import { xdgBase } from "../xdg"
import { CdpClient } from "./cdp"

/** ~/.cache/chimp (o $XDG_CACHE_HOME/chimp si es absoluta): el navegador va en <esta>/browser/<carpeta>/. */
export function browserCacheDir(env: Record<string, string | undefined> = process.env): string {
  return join(xdgBase(env.XDG_CACHE_HOME) ?? join(env.HOME ?? homedir(), ".cache"), "chimp")
}

const exec = (p: string) => {
  try {
    if (!statSync(p).isFile()) return false
    accessSync(p, constants.X_OK)
    return true
  } catch {
    return false
  }
}
const inside = (p: string, root: string) => p === root || p.startsWith(root.endsWith("/") ? root : root + "/")
const real = (p: string) => {
  try {
    return realpathSync(p)
  } catch {
    return p
  }
}

/** ¿Es el Chrome de Windows (bajo /mnt o un .exe)? Ese solo corre en el modo reducido. */
export const isWindowsBrowser = (p: string) => inside(p, "/mnt") || /\.exe$/i.test(p)

/** La estructura del zip de Chrome for Testing (chrome-headless-shell-linux64.zip) dentro de <caché>/browser[/<versión>]. */
const CACHE_LAYOUT = ["chrome-headless-shell-linux64", "chrome-headless-shell"] as const
/** Una carpeta de versión de Chrome for Testing: 131.0.6778.85 (o linux-131.0.6778.85, como la deja @puppeteer/browsers). */
const VERSION_DIR = /^(?:linux-)?(\d{1,6})\.(\d{1,6})\.(\d{1,6})\.(\d{1,6})$/

/**
 * Los navegadores posibles de la caché, en orden: <versión>/chrome-headless-shell-linux64/chrome-headless-shell de la
 * versión más nueva a la más vieja, y luego chrome-headless-shell-linux64/chrome-headless-shell (el zip descomprimido tal
 * cual). Ninguna otra carpeta cuenta: el orden no depende de cómo se llamen las demás.
 */
export function cachedBrowsers(cacheDir: string): string[] {
  const root = join(cacheDir, "browser")
  let names: string[]
  try {
    names = readdirSync(root)
  } catch {
    return [] // sin caché
  }
  const versions = names
    .map((n) => ({ n, v: VERSION_DIR.exec(n)?.slice(1).map(Number) }))
    .filter((x): x is { n: string; v: number[] } => x.v !== undefined)
    .sort((a, b) => {
      for (let i = 0; i < 4; i++) if (a.v[i] !== b.v[i]) return b.v[i]! - a.v[i]!
      return a.n < b.n ? -1 : a.n > b.n ? 1 : 0
    })
  return [...versions.map((x) => join(root, x.n, ...CACHE_LAYOUT)), join(root, ...CACHE_LAYOUT)]
}

export function findBrowser(o: { configured: string | null; env: Record<string, string | undefined>; cacheDir: string; cwd: string; allowWindows: boolean }): string | null {
  const cwd = real(o.cwd)
  const ok = (p: string) => {
    if (!isAbsolute(p)) return false
    let r: string
    try {
      r = realpathSync(p)
    } catch {
      return false
    }
    if (inside(r, cwd) || inside(p, cwd) || inside(r, "/proc") || (!o.allowWindows && (inside(r, "/mnt") || inside(p, "/mnt")))) return false
    return existsSync(r) && (exec(r) || r.endsWith("chrome-headless-shell"))
  }
  const cands: string[] = []
  if (o.configured) cands.push(o.configured)
  if (o.env.CHIMP_BROWSER) cands.push(o.env.CHIMP_BROWSER)
  cands.push(...cachedBrowsers(o.cacheDir))
  for (const dir of (o.env.PATH ?? "").split(":")) if (dir.startsWith("/")) for (const n of ["chromium", "chromium-browser", "google-chrome"]) cands.push(join(dir, n))
  const hit = cands.find(ok)
  return hit === undefined ? null : real(hit)
}

/** setsid de un lugar del sistema (nunca del PATH: un setsid plantado en el proyecto no se ejecuta). */
function setsidPath(): string | null {
  for (const p of ["/usr/bin/setsid", "/bin/setsid"]) if (exec(p)) return p
  return null
}

/** El entorno del navegador: explícito, sin heredar nada (ninguna llave puede llegar). */
function browserEnv(home: string, windows: boolean): Record<string, string> {
  const env: Record<string, string> = { PATH: "/usr/local/bin:/usr/bin:/bin", HOME: home }
  const keep = (k: string, re: RegExp) => {
    const v = process.env[k]
    if (typeof v === "string" && re.test(v)) env[k] = v
  }
  keep("LANG", /^[\w.@-]{1,64}$/)
  keep("TZ", /^[\w/+:.-]{1,64}$/)
  // el Chrome de Windows se lanza por la interoperabilidad de WSL, que necesita su socket
  if (windows) {
    keep("WSL_INTEROP", /^\/run\/WSL\/[\w.]+$/)
    keep("WSL_DISTRO_NAME", /^[\w.-]{1,64}$/)
  }
  return env
}

const FLAGS = [
  "--headless=new",
  // CDP por los descriptores 3 (lee) y 4 (escribe), nunca por un puerto que otro proceso local pueda usar
  "--remote-debugging-pipe",
  "--no-first-run",
  "--disable-extensions",
  "--disable-background-networking",
  "--hide-scrollbars",
  "--mute-audio",
  // menos tráfico propio del navegador (no pasa por egress): sin componentes, sincronización, informes ni pings
  "--disable-component-update",
  "--disable-sync",
  "--disable-domain-reliability",
  "--disable-breakpad",
  "--no-pings",
  "--no-default-browser-check",
]

const killGroup = (pid: number, sig: NodeJS.Signals) => {
  try {
    process.kill(-pid, sig)
  } catch {
    try {
      process.kill(pid, sig)
    } catch {
      // ya no existe
    }
  }
}

/** Lee un flujo hasta el final conservando los últimos `max` caracteres (que el navegador nunca se bloquee escribiendo). */
function drain(stream: ReadableStream<Uint8Array> | null | undefined, max = 4000): { text: () => string } {
  let tail = ""
  if (stream) {
    const dec = new TextDecoder()
    void (async () => {
      try {
        for await (const chunk of stream) {
          tail += dec.decode(chunk, { stream: true })
          if (tail.length > max * 2) tail = tail.slice(-max)
        }
      } catch {
        // el flujo se cerró de golpe
      }
    })()
  }
  return { text: () => tail.slice(-max) }
}

export class Browser {
  private exitHook: (() => void) | null = null
  private closing: Promise<void> | null = null

  private constructor(
    private readonly client: CdpClient | null,
    private readonly proc: Subprocess | null,
    private readonly profile: string | null,
    /** La ruta del ejecutable (el modo reducido lanza uno por captura). */
    readonly path: string,
  ) {
    if (proc) {
      // la salida de chimp (también un error fatal o una señal) no deja el navegador vivo ni el perfil en /tmp
      this.exitHook = () => this.killNow()
      process.once("exit", this.exitHook)
    }
  }

  /** Modo reducido (Chrome de Windows, sin CDP): solo capturas, sin reporte de consola ni de red. */
  get reduced(): boolean {
    return this.client === null
  }

  get cdp(): CdpClient {
    if (!this.client) throw new Error("the reduced browser mode has no DevTools connection")
    return this.client
  }

  /** El pid (y grupo) del navegador; null en el modo reducido. */
  get pid(): number | null {
    return this.proc?.pid ?? null
  }

  /** La carpeta del perfil temporal (para las pruebas: se borra al cerrar). */
  get profileDir(): string | null {
    return this.profile
  }

  /** ¿Sigue vivo? (un navegador que se cayó se vuelve a lanzar en la siguiente captura) */
  get alive(): boolean {
    if (this.closing) return false
    if (!this.client) return true
    return !this.client.closed && this.proc?.exitCode === null && this.proc?.signalCode === null
  }

  static async launch(o: { path: string; noSandbox: boolean; timeoutMs?: number }): Promise<Browser> {
    if (isWindowsBrowser(o.path)) return new Browser(null, null, null, o.path)
    const profile = mkdtempSync(join(tmpdir(), "chimp-browser-"))
    chmodSync(profile, 0o700)
    const args = [o.path, ...FLAGS, `--user-data-dir=${profile}`, ...(o.noSandbox ? ["--no-sandbox"] : []), "about:blank"]
    const setsid = setsidPath()
    let proc: Subprocess
    try {
      // descriptores 3 y 4: el pipe de CDP (--remote-debugging-pipe); los extremos del padre quedan en proc.stdio[3] y [4]
      proc = Bun.spawn(setsid ? [setsid, ...args] : args, { cwd: profile, env: browserEnv(profile, false), stdio: ["ignore", "ignore", "pipe", "pipe", "pipe"] })
    } catch (e) {
      rmSync(profile, { recursive: true, force: true })
      throw new Error(`cannot start the browser ${o.path}: ${(e as Error).message}`)
    }
    const err = drain(proc.stderr as ReadableStream<Uint8Array>)
    const [, , , toBrowser, fromBrowser] = proc.stdio
    let cdp: CdpClient | null = null
    const fail = async (why: string): Promise<never> => {
      cdp?.close()
      killGroup(proc.pid, "SIGKILL")
      await Promise.race([proc.exited, Bun.sleep(2000)])
      rmSync(profile, { recursive: true, force: true })
      const text = err.text().trim()
      const sandbox = /sandbox|namespace/i.test(text) && !o.noSandbox
      throw new Error(`the browser did not start (${why})${sandbox ? "; the sandbox was denied: set browser.noSandbox to true (see chimp --doctor)" : ""}${text ? `: ${text.slice(-400)}` : ""}`)
    }
    if (typeof toBrowser !== "number" || typeof fromBrowser !== "number") return await fail("no DevTools pipe")
    const timeoutMs = o.timeoutMs ?? 15_000
    cdp = CdpClient.overPipe({ write: toBrowser, read: fromBrowser })
    // el navegador lee el pipe cuando está listo: la primera respuesta dice que arrancó; si se cae, el pipe se cierra
    let timer: ReturnType<typeof setTimeout> | undefined
    const ready = await Promise.race([
      cdp.send("Browser.getVersion").then(
        () => "ok",
        (e: Error) => e.message,
      ),
      new Promise<string>((r) => (timer = setTimeout(() => r("no DevTools answer in time"), timeoutMs))),
    ])
    clearTimeout(timer)
    if (ready !== "ok") {
      // un navegador que se cayó al arrancar: su código de salida explica más que "connection closed"
      await Promise.race([proc.exited, Bun.sleep(500)])
      return await fail(proc.exitCode !== null || proc.signalCode !== null ? `exited with ${proc.exitCode ?? proc.signalCode}` : ready)
    }
    return new Browser(cdp, proc, profile, o.path)
  }

  /**
   * El modo reducido del Chrome de Windows (spec §13.2): `chrome.exe --headless --screenshot=<archivo> --window-size=W,H
   * <url>`, sin consola ni red. El perfil y el archivo van en una carpeta temporal de WSL que Windows ve por \\wsl.localhost;
   * con `blockRemote`, un proxy muerto corta todo lo que no es loopback (Chrome nunca manda loopback a un proxy).
   * Devuelve la PNG. La página es la del servidor estático en el 127.0.0.1 de WSL, que Windows ve por el reenvío de
   * localhost de WSL (red NAT) o directamente (red mirrored). Probado el 1 dic 2026 con NAT: el reenvío tarda en notar un
   * puerto recién abierto (la primera carga puede dar ERR_CONNECTION_REFUSED), así que una conexión rechazada a loopback se
   * reintenta dos veces. Un file:// por \\wsl.localhost también funcionaba, pero se descartó: la página podría mostrar .env
   * u otros archivos fuera de la carpeta. Al vencer el tiempo o con Esc se mata el proceso de la interoperabilidad; el modo
   * --screenshot de Chrome termina solo.
   */
  static async screenshotOnly(path: string, url: string, viewport: { width: number; height: number }, o: { blockRemote: boolean; timeoutMs?: number; signal?: AbortSignal } = { blockRemote: true }): Promise<Uint8Array> {
    const dir = mkdtempSync(join(tmpdir(), "chimp-winshot-"))
    chmodSync(dir, 0o700)
    try {
      const win = (p: string) => {
        const r = Bun.spawnSync(["/usr/bin/wslpath", "-w", p], { env: browserEnv(dir, true), stdout: "pipe", stderr: "ignore" })
        const s = r.stdout.toString().trim()
        if (r.exitCode !== 0 || !s) throw new Error("wslpath cannot translate the temporary folder for the Windows browser")
        return s
      }
      const shot = join(dir, "shot.png")
      const args = [
        path,
        "--headless",
        "--disable-gpu",
        ...FLAGS.filter((f) => !f.startsWith("--headless") && !f.startsWith("--remote-debugging")),
        `--user-data-dir=${win(join(dir, "profile"))}`,
        `--screenshot=${win(shot)}`,
        `--window-size=${viewport.width},${viewport.height}`,
        ...(o.blockRemote ? ["--proxy-server=http://127.0.0.1:9", "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1"] : []),
        url,
      ]
      const setsid = setsidPath()
      const loopback = /^https?:\/\/(127\.0\.0\.1|localhost)[:/]/.test(url)
      const until = Date.now() + (o.timeoutMs ?? 30_000)
      for (let attempt = 0; ; attempt++) {
        if (o.signal?.aborted) throw new Error("interrupted by the user")
        const proc = Bun.spawn(setsid ? [setsid, ...args] : args, { cwd: dir, env: browserEnv(dir, true), stdin: "ignore", stdout: "ignore", stderr: "pipe" })
        const err = drain(proc.stderr as ReadableStream<Uint8Array>)
        const onAbort = () => killGroup(proc.pid, "SIGKILL")
        o.signal?.addEventListener("abort", onAbort, { once: true })
        const t = setTimeout(onAbort, Math.max(1000, until - Date.now()))
        try {
          await proc.exited
        } finally {
          clearTimeout(t)
          o.signal?.removeEventListener("abort", onAbort)
        }
        if (existsSync(shot)) return new Uint8Array(readFileSync(shot))
        if (o.signal?.aborted) throw new Error("interrupted by the user")
        const text = err.text()
        const refused = /ERR_CONNECTION_REFUSED/.test(text) && loopback
        // el reenvío de localhost de WSL todavía no veía el puerto: otra vez, un poco después
        if (refused && attempt < 2 && Date.now() + 1500 < until) {
          await Bun.sleep(1500)
          continue
        }
        if (refused)
          throw new Error("the Windows browser cannot reach this WSL address (WSL's localhost forwarding is off or slow): set networkingMode=mirrored in .wslconfig, or install chrome-headless-shell inside WSL (see chimp --doctor)")
        throw new Error(`the Windows browser wrote no screenshot${text.trim() ? `: ${text.trim().slice(-300)}` : ""}`)
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }

  /** Mata al grupo y borra el perfil sin esperar (salida de chimp, error fatal). */
  killNow(): void {
    if (!this.proc) return
    try {
      this.client?.close()
    } catch {
      // ya cerrado
    }
    killGroup(this.proc.pid, "SIGKILL")
    if (this.profile) rmSync(this.profile, { recursive: true, force: true })
  }

  /** Cierra el navegador (Browser.close, luego SIGTERM y SIGKILL al grupo) y borra el perfil. Idempotente. */
  close(): Promise<void> {
    if (this.closing) return this.closing
    this.closing = (async () => {
      if (this.exitHook) process.removeListener("exit", this.exitHook)
      this.exitHook = null
      const proc = this.proc
      if (!proc || !this.client) return
      if (!this.client.closed) await Promise.race([this.client.send("Browser.close").catch(() => {}), Bun.sleep(1500)])
      this.client.close()
      killGroup(proc.pid, "SIGTERM")
      const exited = await Promise.race([proc.exited.then(() => true), Bun.sleep(2000).then(() => false)])
      // lo que quede del grupo (procesos de renderizado, GPU) se va con SIGKILL
      killGroup(proc.pid, "SIGKILL")
      if (!exited) await Promise.race([proc.exited, Bun.sleep(1000)])
      if (this.profile) rmSync(this.profile, { recursive: true, force: true })
    })()
    return this.closing
  }
}

/** "~/…" en lugar del HOME (para --doctor). */
const tilde = (p: string, home: string | undefined) => (home && inside(p, home) ? `~${p.slice(home.length)}` : p)

/**
 * La línea `browser` de --doctor: qué navegador se encontró (versión y carpeta) y si arranca (sandbox ok, o sin sandbox
 * por browser.noSandbox, o el problema). Sin navegador, cómo instalar uno (spec §19). Lanza el navegador una vez (~1 s).
 */
export async function browserDoctor(o: { configured: string | null; env: Record<string, string | undefined>; cacheDir: string; cwd: string; allowWindows: boolean; noSandbox: boolean }): Promise<string> {
  const head = "  browser   "
  const path = findBrowser(o)
  if (!path)
    return `${head}not found: screenshot is off (unzip Chrome for Testing chrome-headless-shell for linux64 into ${tilde(join(o.cacheDir, "browser"), o.env.HOME)}/ so it is at chrome-headless-shell-linux64/chrome-headless-shell (optionally under a version folder such as 131.0.6778.85/), or set browser.path / CHIMP_BROWSER; a Windows Chrome needs browser.allowWindows)`
  const where = tilde(dirname(path), o.env.HOME)
  if (isWindowsBrowser(path)) return `${head}${tilde(path, o.env.HOME)} ✓ (Windows browser, reduced mode: screenshots only, no console or network report)`
  let version = ""
  try {
    const r = Bun.spawnSync([path, "--version"], { env: browserEnv(tmpdir(), false), stdout: "pipe", stderr: "ignore", timeout: 10_000 })
    version = r.stdout.toString().trim().replace(/^Google Chrome for Testing\s+/, "")
  } catch {
    // sin versión
  }
  const name = `${path.endsWith("chrome-headless-shell") ? "chrome-headless-shell" : path.split("/").pop()}${version ? ` ${version}` : ""}`
  try {
    const b = await Browser.launch({ path, noSandbox: o.noSandbox, timeoutMs: 15_000 })
    await b.close()
    return `${head}${name} in ${where} ✓ (${o.noSandbox ? "no sandbox: browser.noSandbox is true" : "sandbox ok"})`
  } catch (e) {
    return `${head}${name} in ${where} ✗ ${(e as Error).message.split("\n")[0]!.slice(0, 300)}`
  }
}
