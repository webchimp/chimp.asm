// bash: corre un comando en su propio grupo de procesos (setsid) para poder matarlo completo
// por timeout o por Esc. La salida se lee con tope de memoria (principio + final).
import { statSync } from "node:fs"
import { isAbsolute, join } from "node:path"
import { childScrubNames, inheritEnv } from "../secrets"
import { ToolError, type Tool } from "./types"
import { int, isInside, resolvePath, str, userPath } from "./util"

const MAX_TIMEOUT = 600_000
/** Tras terminar el proceso principal, tiempo que se espera por el resto de la salida antes de matar al grupo. */
const DRAIN_GRACE_MS = 300

const WELL_KNOWN = ["/usr/bin", "/bin", "/usr/local/bin"]

/**
 * Busca un ejecutable por nombre y devuelve su ruta ABSOLUTA. Primero los sitios del sistema; luego solo
 * las entradas absolutas del PATH (se saltan vacías y relativas, p. ej. un `:` al final) y que no queden
 * dentro de ninguno de los directorios de trabajo `avoid`. Así un `setsid`/`bash` plantado en el proyecto
 * nunca se ejecuta. Devuelve undefined si no hay ninguno.
 */
function pinLauncher(name: string, avoid: string[], pathVar: string | undefined): string | undefined {
  const ok = (p: string) => {
    try {
      const st = statSync(p)
      return st.isFile() && (st.mode & 0o111) !== 0
    } catch {
      return false
    }
  }
  for (const d of WELL_KNOWN) if (ok(`${d}/${name}`)) return `${d}/${name}`
  for (const d of (pathVar ?? "").split(":")) {
    if (!d || !isAbsolute(d)) continue
    const p = join(d, name)
    if (!ok(p)) continue
    if (avoid.some((a) => isInside(p, a))) continue
    return p
  }
  return undefined
}

function groupAlive(pid: number): boolean {
  try {
    process.kill(-pid, 0)
    return true
  } catch {
    return false
  }
}

function killGroup(pid: number, sig: NodeJS.Signals) {
  try {
    process.kill(-pid, sig)
  } catch {
    // el grupo ya no existe
  }
}

/** Lee un flujo conservando solo el principio (40 %) y el final (60 %) hasta `max` caracteres. */
function capture(stream: ReadableStream<Uint8Array>, max: number) {
  const headMax = Math.floor(max * 0.4)
  const tailMax = max - headMax
  let head = ""
  let tail = ""
  let omitted = 0
  const dec = new TextDecoder()
  const push = (s: string) => {
    if (head.length < headMax) {
      const room = headMax - head.length
      head += s.slice(0, room)
      s = s.slice(room)
    }
    if (!s) return
    tail += s
    if (tail.length > tailMax) {
      omitted += tail.length - tailMax
      tail = tail.slice(tail.length - tailMax)
    }
  }
  const done = (async () => {
    const reader = stream.getReader()
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        push(dec.decode(value, { stream: true }))
      }
      push(dec.decode())
    } catch {
      // el flujo se cerró de golpe
    }
  })()
  return {
    done,
    text: () => (omitted > 0 ? `${head}\n… [${omitted} characters omitted] …\n${tail}` : head + tail),
    cancel: () => void stream.cancel().catch(() => {}),
  }
}

export const bash: Tool = {
  spec: {
    name: "bash",
    description:
      "Run a command with bash -c in the working directory. Returns stdout, stderr and the exit code. Not for interactive programs. Default timeout 120000 ms.",
    parameters: {
      type: "object",
      properties: {
        command: { type: "string", description: "The command line." },
        timeout_ms: { type: "integer", description: "Timeout in milliseconds (max 600000)." },
        cwd: { type: "string", description: "Directory to run in. Default: the working directory." },
      },
      required: ["command"],
    },
  },
  short: {
    description: "Run a command with bash -c; returns stdout, stderr and exit code. Not for interactive programs.",
    params: { command: "Command line.", timeout_ms: "Timeout ms (default 120000, max 600000).", cwd: "Directory (default: working dir)." },
  },
  kind: "exec",
  icon: "❯",
  summary: (a) => str(a, "command").split("\n")[0]!,
  paths: (a, cwd) => [resolvePath(str(a, "cwd", "."), cwd)],
  async preview(a, ctx) {
    return { kind: "command", command: str(a, "command"), cwd: resolvePath(str(a, "cwd", "."), ctx.cwd) }
  },
  async run(a, ctx, opts) {
    const cwd = userPath(str(a, "cwd", "."), ctx.cwd)
    let cst
    try {
      cst = statSync(cwd)
    } catch {
      throw new ToolError(`directory not found: ${cwd}`)
    }
    if (!cst.isDirectory()) throw new ToolError(`${cwd} is not a directory`)
    // opts.timeoutMs (la política, para comandos auto-permitidos) es un tope que timeout_ms no puede subir.
    const asked = Math.min(MAX_TIMEOUT, Math.max(1000, int(a, "timeout_ms", ctx.bashTimeoutMs)))
    const cap = opts?.timeoutMs && opts.timeoutMs > 0 ? opts.timeoutMs : MAX_TIMEOUT
    const timeout = Math.min(asked, cap)
    /** El tiempo lo fijó el tope de la política (menor que lo pedido), no el modelo. */
    const capped = cap < asked
    // Entorno: el del proceso sin las variables de llaves (las conocidas y las keyEnv de config.json, que llegan en
    // ctx.childEnvDeny) ni CLOUDFLARE_API_TOKEN (CHILD_ENV_DENY: nunca se lee su valor, solo se omite al copiar).
    // main.tsx ya las borró de process.env al arrancar; esto es defensa extra si alguien las vuelve a poner. Encima, lo
    // fijo de abajo y opts.env (una clave en undefined se quita); al final se vuelven a quitar las prohibidas.
    const deny = [...childScrubNames({}), ...(ctx.childEnvDeny ?? [])]
    const env: Record<string, string | undefined> = { ...inheritEnv(deny), TERM: "dumb", NO_COLOR: "1", PAGER: "cat", GIT_PAGER: "cat", ...opts?.env }
    for (const n of deny) delete env[n]
    for (const k of Object.keys(env)) if (env[k] === undefined) delete env[k]
    // El comando va como un único argumento de `bash -c`; nada del modelo se interpola en otra cadena de shell.
    // Los lanzadores (setsid, bash) se fijan a rutas absolutas fuera del proyecto; el comando sí usa el PATH del usuario.
    const avoid = [ctx.cwd, cwd]
    const setsid = pinLauncher("setsid", avoid, env.PATH)
    const bashBin = pinLauncher("bash", avoid, env.PATH)
    if (!setsid) throw new ToolError("cannot find a trusted setsid (looked in /usr/bin, /bin and the absolute PATH entries outside the project)")
    if (!bashBin) throw new ToolError("cannot find a trusted bash (looked in /usr/bin, /bin and the absolute PATH entries outside the project)")
    const proc = Bun.spawn([setsid, bashBin, "-c", "--", str(a, "command")], {
      cwd,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      env: env,
    })
    const st = { why: "" as "" | "timeout" | "interrupted" }
    let killTimer: ReturnType<typeof setTimeout> | undefined
    const stop = (reason: "timeout" | "interrupted") => {
      if (st.why) return
      st.why = reason
      killGroup(proc.pid, "SIGTERM")
      killTimer = setTimeout(() => killGroup(proc.pid, "SIGKILL"), 2000)
      killTimer.unref()
    }
    const timer = setTimeout(() => stop("timeout"), timeout)
    const onAbort = () => stop("interrupted")
    if (ctx.signal.aborted) onAbort()
    else ctx.signal.addEventListener("abort", onAbort)
    const max = ctx.maxOutputChars
    const out = capture(proc.stdout, max)
    const err = capture(proc.stderr, max)
    const code = await proc.exited
    // Un proceso en segundo plano puede conservar las tuberías abiertas: se da un margen y se mata al grupo.
    const both = Promise.all([out.done, err.done])
    const drained = await Promise.race([both.then(() => true), new Promise<boolean>((r) => setTimeout(() => r(false), DRAIN_GRACE_MS))])
    if (!drained) {
      killGroup(proc.pid, "SIGKILL")
      await Promise.race([both, new Promise((r) => setTimeout(r, 500))])
      out.cancel()
      err.cancel()
    }
    clearTimeout(timer)
    // Si ya no queda nadie en el grupo, el SIGKILL diferido sobra (y el pid podría reutilizarse).
    if (killTimer && !groupAlive(proc.pid)) clearTimeout(killTimer)
    ctx.signal.removeEventListener("abort", onAbort)
    let s = out.text().replace(/\s+$/, "")
    const e = err.text().replace(/\s+$/, "")
    if (e.trim()) s += (s ? "\n" : "") + "[stderr]\n" + e
    if (!s) s = "(no output)"
    if (!drained) s += "\n[background processes were stopped when the command finished; run long-lived servers outside chimp]"
    // el tope de la política (comandos auto-permitidos) se explica: el modelo no debe reintentar igual
    if (st.why === "timeout" && capped)
      s += `\n[timed out after ${timeout} ms — auto-approved read-only commands are limited to ${timeout % 1000 === 0 ? timeout / 1000 : (timeout / 1000).toFixed(1)} s; ask the user to approve a longer run]`
    else if (st.why === "timeout") s += `\n[timed out after ${timeout} ms]`
    else if (st.why === "interrupted") s += "\n[interrupted by the user]"
    else if (proc.signalCode) s += `\n[killed by signal ${proc.signalCode}]`
    else if (code !== 0) s += `\n[exit code ${code}]`
    return { ok: code === 0 && !proc.signalCode && !st.why, output: s }
  },
}
