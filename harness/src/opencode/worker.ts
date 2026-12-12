// El trabajador opencode de una sesión de chimp (SP9 A2, spec §2.1–2.3): si está disponible, por qué se niega una tarea, la
// línea de `chimp --doctor` y el servidor de la sesión (perezoso y reutilizado).
//
// - Disponible (checkOpencode): `opencode.enabled` no es false, `bin` existe y su `--version` es la fija (`version`; la
//   API del servidor cambió en 2.0 y 2.4.4). El `--version` corre con un entorno mínimo y sus XDG en una carpeta temporal
//   que se borra (no escribe en ~/.local/share/opencode del usuario); tope de 5 s.
// - Negarse (opencodeRefusal), sin correr nada: nivel `local`; un modelo que no es de Zen (`opencode/*`; nunca `chimp/*`,
//   que haría un bucle con `chimp serve-api`); en `no-train`, un modelo que no es de retención cero
//   (OPENCODE_ZERO_RETENTION, revisable). Se vuelve a mirar antes de crear la sesión y antes de mandar el prompt: el nivel
//   puede cambiar mientras el servidor arranca.
// - El servidor (OpencodeWorker): uno por sesión de chimp, al primer `task` opencode (~2 s: la url, la versión y el catálogo
//   de modelos), reutilizado entre tareas; si el proceso muere, el siguiente `task` arranca otro. `prepare` da el lanzador
//   (el de la jaula, o el directo con `jail: false`) y la carpeta XDG (la de la carpeta /tmp de la sesión de la jaula, o
//   una temporal propia que se borra al apagar). Apagado: stop() cierra su stdin (también desde fatal(): el primer paso
//   de stop() es síncrono) y la jaula lo mata con su bwrap (`--die-with-parent`).
import { existsSync, mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { LoopbackContext } from "../net/egress"
import type { PrivacyLevel } from "../providers/types"
import { removeTree } from "../sandbox/runtime"
import { OPENCODE_VERSION, startOpencode, type OpencodeLauncher, type OpencodeServer, type StartOpencodeOptions } from "./server"

/** La sección `opencode` de config.json (config-sections.ts). */
export interface OpencodeSettings {
  enabled: "auto" | boolean
  bin: string
  version: string
  model: string
  jail: boolean
}

/** Los modelos gratis de Zen de retención cero: los únicos en el nivel no-train (revisable: la lista es de Zen). */
export const OPENCODE_ZERO_RETENTION: readonly string[] = Object.freeze(["deepseek-v4.1-flash-free", "hy4-flash-free"])

/** `~/x` → `<home>/x`; lo demás igual. */
export function expandHome(p: string, home: string): string {
  if (p === "~") return home
  return p.startsWith("~/") ? join(home, p.slice(2)) : p
}

/** Lo que dice la comprobación del binario. `path`: el binario ya resuelto. */
export type OpencodeCheck = { ok: true; version: string; path: string } | { ok: false; why: string; path: string }

/** "opencode v2.5.1" (o "2.5.1") → "2.5.1"; null si no trae una versión. */
export function parseOpencodeVersion(out: string): string | null {
  const m = /\bv?(\d+\.\d+\.\d+(?:[-+][\w.]+)?)\b/.exec(out)
  return m ? m[1]! : null
}

/** `<bin> --version` con un entorno mínimo y XDG en una carpeta temporal (que se borra); la salida o null. */
function runVersion(bin: string, home: string): string | null {
  let xdg: string | null = null
  try {
    xdg = mkdtempSync(join(tmpdir(), "chimp-oc-version-"))
    const vars: Record<string, string> = { PATH: "/usr/local/bin:/usr/bin:/bin", HOME: home, TERM: "dumb" }
    for (const d of ["data", "config", "cache", "state"]) vars[`XDG_${d.toUpperCase()}_HOME`] = join(xdg, d)
    const r = Bun.spawnSync([bin, "--version"], { env: vars, stdin: "ignore", stdout: "pipe", stderr: "ignore", timeout: 5000 })
    return r.exitCode === 0 ? (r.stdout?.toString() ?? "") : null
  } catch {
    return null
  } finally {
    if (xdg) removeTree(xdg)
  }
}

/** El comando que instala la versión fija. */
export const installHint = (version: string) => `curl -fsSL https://opencode.ai/v2/install | bash -s -- --version ${version}`

/** ¿Hay opencode? (spec §2.1). `run` (pruebas): la salida de `<bin> --version` o null. */
export function checkOpencode(s: OpencodeSettings, home: string, o: { run?: (bin: string) => string | null } = {}): OpencodeCheck {
  const path = expandHome(s.bin, home)
  if (s.enabled === false) return { ok: false, why: "off (opencode.enabled is false)", path }
  if (!existsSync(path)) return { ok: false, why: `not installed at ${s.bin} (install it with: ${installHint(s.version)})`, path }
  const out = (o.run ?? ((b) => runVersion(b, home)))(path)
  const v = out === null ? null : parseOpencodeVersion(out)
  if (v === null) return { ok: false, why: `${s.bin} --version did not answer with a version`, path }
  if (v !== s.version) return { ok: false, why: `opencode ${v} is installed, but chimp needs ${s.version} (its server API changes between versions; install it with: ${installHint(s.version)})`, path }
  return { ok: true, version: v, path }
}

/** La línea de `chimp --doctor`: "  opencode  2.5.1 ✓ (~/.opencode/bin/opencode)" o por qué no está. */
export function opencodeDoctorLine(s: OpencodeSettings, c: OpencodeCheck): string {
  if (s.enabled === false) return "  opencode  off (opencode.enabled)"
  if (c.ok) return `  opencode  ${c.version} ✓ (${s.bin})${s.jail ? "" : " · without the sandbox (opencode.jail false)"}`
  return `  opencode  not available: ${c.why}`
}

/** Por qué una tarea opencode no puede mandarse ahora a Zen con ese nivel y ese modelo, o null. */
export function opencodeRefusal(level: PrivacyLevel, model: string): string | null {
  if (level === "local") return "opencode sends the task to an OpenCode Zen model, and the privacy level is local"
  if (!/^opencode\/[^/\s]+$/.test(model)) return `the opencode worker only uses OpenCode Zen models (opencode/<model>), not ${model} (opencode.model in config.json)`
  if (level === "no-train" && !OPENCODE_ZERO_RETENTION.includes(model.slice("opencode/".length)))
    return `at the no-train level the opencode worker only uses zero-retention models (${OPENCODE_ZERO_RETENTION.map((m) => `opencode/${m}`).join(", ")}); ${model} is not one (opencode.model in config.json)`
  return null
}

/** Cómo se lanza el servidor: el lanzador y la carpeta XDG (en este sistema y como la ve el proceso). `cleanup`: al apagar. */
export interface OpencodeLaunch {
  launch: OpencodeLauncher
  xdgDir: string
  xdgInside?: string
  cleanup?: () => void
}

/** Una carpeta XDG propia (sin jaula): `<tmp>/chimp-opencode-<pid>-<azar>`, 0700; se borra al apagar. */
export function privateXdg(): { xdgDir: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), `chimp-opencode-${process.pid}-`))
  return { xdgDir: dir, cleanup: () => removeTree(dir) }
}

export interface OpencodeWorkerOptions {
  settings: OpencodeSettings
  /** El binario ya resuelto. */
  bin: string
  /** El proyecto (cwd del servidor y location.directory). */
  project: string
  /** El entorno base (opencodeBaseEnv). */
  env: Record<string, string>
  /** El lanzador y la carpeta XDG; lanza un Error con el motivo si no se puede (la jaula no está activa). */
  prepare: () => OpencodeLaunch
  loopback: LoopbackContext
  /** Pruebas: otro startOpencode, el tope de la espera del modelo. */
  start?: (o: StartOpencodeOptions) => Promise<OpencodeServer>
  modelTimeoutMs?: number
}

/** El servidor de opencode de una sesión de chimp: perezoso, reutilizado, apagado al salir. */
export class OpencodeWorker {
  /** Cuántos servidores se arrancaron (pruebas). */
  starts = 0
  private server: OpencodeServer | null = null
  private starting: Promise<OpencodeServer> | null = null
  private ready = new Set<string>()
  private cleanup: (() => void) | null = null
  private stopped = false

  constructor(private o: OpencodeWorkerOptions) {}

  /** El servidor vivo con `model` listo (lo arranca la primera vez, o si el anterior murió). */
  async ensure(model: string, signal?: AbortSignal): Promise<OpencodeServer> {
    if (this.stopped) throw new Error("chimp is exiting")
    const s = this.server ?? (await (this.starting ??= this.launch().finally(() => (this.starting = null))))
    if (this.stopped) throw new Error("chimp is exiting")
    if (!this.ready.has(model)) {
      await s.waitModel(model, { ...(this.o.modelTimeoutMs !== undefined ? { timeoutMs: this.o.modelTimeoutMs } : {}), ...(signal ? { signal } : {}) })
      this.ready.add(model)
    }
    return s
  }

  private async launch(): Promise<OpencodeServer> {
    const l = this.o.prepare()
    this.starts++
    let s: OpencodeServer
    try {
      s = await (this.o.start ?? startOpencode)({
        bin: this.o.bin,
        project: this.o.project,
        env: this.o.env,
        xdgDir: l.xdgDir,
        ...(l.xdgInside !== undefined ? { xdgInside: l.xdgInside } : {}),
        launch: l.launch,
        loopback: this.o.loopback,
        version: this.o.settings.version || OPENCODE_VERSION,
      })
    } catch (e) {
      l.cleanup?.()
      throw e
    }
    // chimp salió mientras arrancaba: se apaga en seguida
    if (this.stopped) {
      await s.stop()
      l.cleanup?.()
      throw new Error("chimp is exiting")
    }
    this.server = s
    // la carpeta propia de un servidor anterior que murió ya no la usa nadie
    const old = this.cleanup
    this.cleanup = l.cleanup ?? null
    old?.()
    this.ready.clear()
    // si el proceso muere, el siguiente task arranca otro
    void s.exited.then(() => {
      if (this.server === s) this.server = null
    })
    return s
  }

  /** ¿Hay un servidor vivo? (pruebas) */
  get running(): boolean {
    return this.server !== null
  }

  /** Apaga el servidor (cierra su stdin; mata el grupo si no sale) y borra su carpeta XDG propia. Idempotente. */
  async stop(): Promise<void> {
    this.stopped = true
    const s = this.server ?? (await this.starting?.catch(() => null)) ?? null
    this.server = null
    try {
      await s?.stop()
    } finally {
      const c = this.cleanup
      this.cleanup = null
      c?.()
    }
  }
}
