// bash: corre un comando en su propio grupo de procesos (setsid) para poder matarlo completo
// por timeout o por Esc. La salida se lee con tope de memoria (principio + final).
//
// Al terminar el comando se mata lo que haya dejado corriendo en su sesión (un `servidor &`): el resultado lo dice AL
// PRINCIPIO, con los puertos que dejaron de escuchar, para que el modelo no diga que algo sigue corriendo. Para dejar un
// servidor vivo está run_in_background: el comando pasa a ser un trabajo (tools/jobs.ts) con el mismo permiso y el mismo
// entorno, y la herramienta vuelve en ~1,5 s con su id, pid, registro, si sigue vivo y los puertos en los que escucha.
//
// La jaula (SP8, sandbox/): con ctx.sandbox activo todo comando (normal, trabajo en segundo plano y las líneas `!` de
// skills y comandos) corre como `setsid bwrap <opciones> -- bash -c -- <comando>`: el setsid queda por fuera, así que el
// grupo, la sesión, los puertos y Esc funcionan igual. `sandbox: false` corre fuera de la jaula (la política siempre
// pregunta). Un comando en la jaula que falla con señales de ella (EROFS, una llave oculta…) recibe la línea de ayuda, y
// al terminar corre la red de seguridad de git (BashSandbox.afterCommand, en segundo plano).
import { closeSync, statSync } from "node:fs"
import { bwrapArgs, jailCacheDir, jailCacheEnv, openSeccomp, prepareSandbox, sandboxEnvDenied, sandboxHint, sandboxMounts, SECCOMP_FD, trustedBinary, wrapArgv } from "../sandbox/bwrap"
import { brokenJailError, planFor } from "../sandbox/runtime"
import { childScrubNames, inheritEnv } from "../secrets"
import { jobStatusLine, portsPhrase } from "./jobs"
import { groupAlive, hasProc, sessionMembers, sessionPorts, signalSession } from "./procs"
import { ToolError, type JailInfo, type RunOptions, type Tool, type ToolContext, type ToolOutput } from "./types"
import { bool, int, resolvePath, str, userPath } from "./util"

const MAX_TIMEOUT = 600_000
/** Tras terminar el proceso principal, tiempo que se espera por el resto de la salida antes de matar al grupo. */
const DRAIN_GRACE_MS = 300
/** Cuánto espera run_in_background antes de devolver (o menos, si el trabajo termina antes). */
export const BACKGROUND_WAIT_MS = 1500
/** Las primeras líneas de la salida de un trabajo que van en el resultado. */
const BACKGROUND_HEAD_LINES = 20

/** El aviso de los procesos en segundo plano detenidos al terminar un comando (va al principio de la salida). */
export function stoppedWarning(ports: string[]): string {
  const p = ports.length ? ` ${portsPhrase(ports).replace(/^p/, "P")} no longer listening.` : ""
  return `WARNING: the background process(es) you started were stopped when this command finished — nothing started here is still running (e.g. no server is listening).${p} Use run_in_background: true to keep a server running.`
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
        run_in_background: {
          type: "boolean",
          description:
            "Keep the command running as a background job (a server, a watcher) and return after ~1.5 s with its id, pid, log file, whether it is still alive and the TCP ports it listens on. Read it with job_output, stop it with job_kill.",
        },
        sandbox: {
          type: "boolean",
          description: "false runs outside chimp's sandbox (keys and ~/.ssh visible, can write anywhere); always asks the user.",
        },
      },
      required: ["command"],
    },
  },
  short: {
    // corta (preámbulo local de 1,500 tokens): "no interactivos" y run_in_background los explica la regla de bash del prompt
    // (el parámetro va sin descripción); el tope de timeout_ms lo aplica la herramienta
    description: "Run a command with bash -c; returns stdout, stderr and exit code.",
    params: { command: "Command line.", timeout_ms: "Timeout ms.", cwd: "Directory.", run_in_background: "", sandbox: "" },
  },
  kind: "exec",
  icon: "❯",
  summary: (a) => (bool(a, "run_in_background") ? "[background] " : "") + str(a, "command").split("\n")[0]!,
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
    const jail = await jailFor(a, ctx)
    if (bool(a, "run_in_background")) return runBackground(a, ctx, opts, cwd, jail)
    // opts.timeoutMs (la política, para comandos auto-permitidos) es un tope que timeout_ms no puede subir.
    const asked = Math.min(MAX_TIMEOUT, Math.max(1000, int(a, "timeout_ms", ctx.bashTimeoutMs)))
    const cap = opts?.timeoutMs && opts.timeoutMs > 0 ? opts.timeoutMs : MAX_TIMEOUT
    const timeout = Math.min(asked, cap)
    /** El tiempo lo fijó el tope de la política (menor que lo pedido), no el modelo. */
    const capped = cap < asked
    const command = str(a, "command")
    const l = launch(command, ctx, opts, cwd, jail)
    const since = Date.now()
    let proc
    try {
      proc = Bun.spawn(l.argv, {
        cwd,
        env: l.env,
        stdio: jailStdio(l.fd),
      })
    } finally {
      if (l.fd !== undefined) closeSync(l.fd)
    }
    if (!jail && outside(a, ctx)) ctx.sandbox!.ranOutside(command)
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
    // Lo que el comando dejó corriendo en su sesión (con las tuberías abiertas o con la salida a /dev/null) se mata aquí:
    // antes, los puertos en los que escuchaba, para decir que ya no.
    const leftovers = !drained || (hasProc() ? sessionMembers(proc.pid).length > 0 : groupAlive(proc.pid))
    let stoppedPorts: string[] = []
    if (leftovers) {
      stoppedPorts = sessionPorts(proc.pid)
      signalSession(proc.pid, "SIGKILL")
    }
    if (!drained) {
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
    // al principio: el modelo no debe decir que un servidor sigue corriendo (después de un timeout o un Esc ya se sabe)
    if (leftovers && !st.why) s = `${stoppedWarning(stoppedPorts)}\n\n${s}`
    // el tope de la política (comandos auto-permitidos) se explica: el modelo no debe reintentar igual
    if (st.why === "timeout" && capped)
      s += `\n[timed out after ${timeout} ms — auto-approved read-only commands are limited to ${timeout % 1000 === 0 ? timeout / 1000 : (timeout / 1000).toFixed(1)} s; ask the user to approve a longer run]`
    else if (st.why === "timeout") s += `\n[timed out after ${timeout} ms]`
    else if (st.why === "interrupted") s += "\n[interrupted by the user]"
    else if (proc.signalCode) s += `\n[killed by signal ${proc.signalCode}]`
    else if (code !== 0) s += `\n[exit code ${code}]`
    const ok = code === 0 && !proc.signalCode && !st.why
    if (jail) {
      // falló con señales de la jaula: la línea de ayuda (con lo que de verdad se escribe aquí)
      const hint = ok ? null : sandboxHint(s, { writable: [...l.writable, "/tmp"], hidden: jail.settings.hidden, home: jail.home, network: jail.settings.network })
      if (hint) s += `\n${hint}`
      ctx.sandbox!.afterCommand(since)
    }
    return { ok, output: s, ...sandboxMark(ctx, jail) }
  },
}

/** ¿El comando pidió correr fuera de la jaula (`sandbox: false`) con una jaula configurada (activa o rota)? */
function outside(a: Record<string, unknown>, ctx: ToolContext): boolean {
  return a.sandbox === false && !!ctx.sandbox && ctx.sandbox.status().kind !== "off"
}

/** La marca de la tarjeta: en la jaula, o fuera de ella estando configurada. Sin jaula, nada (como antes). */
function sandboxMark(ctx: ToolContext, jail: JailInfo | null): { sandbox?: "jailed" | "outside" } {
  if (jail) return { sandbox: "jailed" }
  return ctx.sandbox && ctx.sandbox.status().kind !== "off" ? { sandbox: "outside" } : {}
}

/**
 * La jaula de este comando, o null (sin jaula configurada, apagada, o `sandbox: false`). Con `sandbox.mode` "on" y la
 * jaula sin servir, falla con el motivo. Espera la siembra del registro de git (solo la primera vez tarda).
 */
async function jailFor(a: Record<string, unknown>, ctx: ToolContext): Promise<JailInfo | null> {
  const sb = ctx.sandbox
  if (!sb || a.sandbox === false) return null
  const st = sb.status()
  if (st.kind === "off") return null
  if (st.kind === "broken") throw new ToolError(brokenJailError(st.why))
  await sb.ready()
  return sb.jail()
}

/**
 * El entorno y el argv de un comando (el mismo para uno normal y para un trabajo en segundo plano).
 * Entorno: el del proceso sin las variables de llaves (las conocidas y las keyEnv de config.json, que llegan en
 * ctx.childEnvDeny) ni CLOUDFLARE_API_TOKEN (CHILD_ENV_DENY: nunca se lee su valor, solo se omite al copiar).
 * main.tsx ya las borró de process.env al arrancar; esto es defensa extra si alguien las vuelve a poner. Encima, lo
 * fijo de abajo y opts.env (una clave en undefined se quita); al final se vuelven a quitar las prohibidas.
 * El comando va como un único argumento de `bash -c`; nada del modelo se interpola en otra cadena de shell.
 * Los lanzadores (setsid, bash) se fijan a rutas absolutas fuera del proyecto; el comando sí usa el PATH del usuario.
 *
 * En la jaula (`jail`): primero prepareSandbox (la carpeta /tmp de la sesión, el archivo vacío de las máscaras, el filtro
 * seccomp y la caché de la jaula de este proyecto; revisa que nada de eso quede escribible) y después bwrapArgs con
 * `sessionCwd` = la carpeta de trabajo de la sesión (escribible) y `chdir` = el `cwd` de la herramienta (nunca agrega
 * escritura). El entorno pierde lo que lleva a sockets de fuera (sandboxEnvDenied), gana las cachés de la jaula
 * (jailCacheEnv) y TMPDIR=/tmp (la carpeta privada). `fd`: el filtro (stdio[SECCOMP_FD]); quien lanza lo cierra.
 * `writable`: lo que de verdad se escribe (para la línea de ayuda).
 */
export function launch(
  command: string,
  ctx: ToolContext,
  opts: RunOptions | undefined,
  cwd: string,
  jail: JailInfo | null = null,
): { env: Record<string, string>; argv: string[]; fd?: number; writable: string[] } {
  const deny = [...childScrubNames({}), ...(ctx.childEnvDeny ?? [])]
  const merged: Record<string, string | undefined> = { ...inheritEnv(deny), TERM: "dumb", NO_COLOR: "1", PAGER: "cat", GIT_PAGER: "cat", ...opts?.env }
  for (const n of deny) delete merged[n]
  const env: Record<string, string> = {}
  for (const [k, v] of Object.entries(merged)) if (v !== undefined) env[k] = v
  const avoid = [ctx.cwd, cwd]
  const setsid = trustedBinary("setsid", avoid, env.PATH)
  const bashBin = trustedBinary("bash", avoid, env.PATH)
  if (!setsid) throw new ToolError("cannot find a trusted setsid (looked in /usr/bin, /bin and the absolute PATH entries outside the project)")
  if (!bashBin) throw new ToolError("cannot find a trusted bash (looked in /usr/bin, /bin and the absolute PATH entries outside the project)")
  const inner = [bashBin, "-c", "--", command]
  if (!jail) return { env, argv: [setsid, ...inner], writable: [] }
  const plan = planFor(jail, ctx.cwd, cwd)
  const writable = sandboxMounts(plan).writable
  const cache = jailCacheDir(jail.cacheHome, jail.project)
  let args: string[]
  try {
    prepareSandbox({ tmpDir: jail.tmpDir, uid: jail.uid, writable, jailCache: cache })
    args = bwrapArgs(plan)
  } catch (e) {
    throw new ToolError(`the sandbox could not be prepared: ${(e as Error).message}`)
  }
  for (const k of Object.keys(env)) if (sandboxEnvDenied(k)) delete env[k]
  Object.assign(env, jailCacheEnv(cache), { TMPDIR: "/tmp" })
  let fd: number
  try {
    fd = openSeccomp(jail.tmpDir)
  } catch (e) {
    throw new ToolError(`the sandbox's seccomp filter can not be opened: ${(e as Error).message}`)
  }
  return { env, argv: [setsid, ...wrapArgv(jail.bin, args, inner)], fd, writable }
}

/** El stdio de un comando: con el filtro de la jaula, en stdio[SECCOMP_FD] (3: justo después de stdin, stdout y stderr). */
export function jailStdio(fd: number | undefined): ["ignore", "pipe", "pipe"] {
  const stdio: ("ignore" | "pipe" | number)[] = ["ignore", "pipe", "pipe"]
  if (fd !== undefined) stdio[SECCOMP_FD] = fd
  return stdio as ["ignore", "pipe", "pipe"]
}

/**
 * run_in_background: el comando pasa a ser un trabajo (tools/jobs.ts) con el mismo entorno y la herramienta vuelve en
 * ~1,5 s (antes si termina o con Esc) con su estado, las primeras líneas de su salida y los puertos en los que escucha.
 * El tope de tiempo de la política (un comando auto-permitido) es el tope de vida del trabajo. En la jaula, el trabajo
 * corre igual que un comando normal (con `--unshare-pid` y `--die-with-parent` nada suyo sobrevive a su bwrap) y la red
 * de seguridad de git corre cuando termina.
 */
async function runBackground(a: Record<string, unknown>, ctx: ToolContext, opts: RunOptions | undefined, cwd: string, jail: JailInfo | null): Promise<ToolOutput> {
  const jobs = ctx.jobs
  if (!jobs) throw new ToolError("background jobs are not available here; run the command without run_in_background")
  const command = str(a, "command")
  const l = launch(command, ctx, opts, cwd, jail)
  const since = Date.now()
  const sb = ctx.sandbox
  let job
  try {
    job = jobs.start({
      argv: l.argv,
      command,
      cwd,
      env: l.env,
      ...(l.fd !== undefined ? { fds: [l.fd] } : {}),
      ...(jail && sb ? { onExit: () => sb.afterCommand(since) } : {}),
      ...(opts?.timeoutMs && opts.timeoutMs > 0 ? { lifetimeMs: opts.timeoutMs } : {}),
    })
  } finally {
    if (l.fd !== undefined) closeSync(l.fd)
  }
  if (!jail && outside(a, ctx)) sb!.ranOutside(command)
  const until = Date.now() + BACKGROUND_WAIT_MS
  while (Date.now() < until && !ctx.signal.aborted && !job.mainDone) await Bun.sleep(50)
  // el proceso principal terminó: un momento para que su salida llegue al registro
  if (job.mainDone) await Bun.sleep(100)
  const alive = jobs.alive(job)
  const head = jobs.read(job, { lines: BACKGROUND_HEAD_LINES, from: "head", maxChars: Math.min(2000, ctx.maxOutputChars) })
  const lines = [jobStatusLine(jobs, job)]
  lines.push(head ? `Output so far:\n${head}` : "No output yet.")
  if (alive) {
    if (jobs.ports(job).length === 0) lines.push("It is not listening on a TCP port yet; a server may need a few more seconds: check with job_output before saying it runs.")
    lines.push(`Check it with job_output (id ${job.id}) or by reading the log; stop it with job_kill (or kill -- -${job.pid}).`)
  }
  if (opts?.timeoutMs && alive) lines.push(`It will be stopped after ${Math.round(opts.timeoutMs / 1000)} s (auto-approved read-only command).`)
  const ok = alive || (job.exitCode === 0 && !job.signal)
  if (jail && !ok) {
    const hint = sandboxHint(head, { writable: [...l.writable, "/tmp"], hidden: jail.settings.hidden, home: jail.home, network: jail.settings.network })
    if (hint) lines.push(hint)
  }
  return { ok, output: lines.join("\n"), ...sandboxMark(ctx, jail) }
}
