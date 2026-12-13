// session_start, session_send, session_read y session_stop (SP10 §3): las sesiones de terminal con nombre (un servidor de
// desarrollo, un watcher, un REPL, pruebas largas) que corren FUERA de la conversación en el servidor de tmux del
// proyecto (term/sessions.ts, term/tmux.ts) y sobreviven al cierre de chimp. El usuario las ve con /sessions (y en el panel
// lateral, tarea 3); el agente las abre, les escribe y lee su pantalla con estas herramientas.
//
// - session_start: como bash con `command` (la política: reglas `bash:` deny/allow, modos, rieles de auto; `sandbox:
//   false` pregunta siempre). La ventana corre en la jaula de bash (windowCommand: el mismo plan, su propio /tmp) salvo con
//   `sandbox: false`; sin jaula configurada (o "auto" sin bwrap), sin ella, como bash. El entorno es el de bash sin llaves.
//   Devuelve las primeras líneas de su pantalla tras ~1 s.
// - session_send: `text` literal (send-keys -l) y/o teclas de una lista cerrada (SEND_KEYS); `enter` por omisión true con
//   `text`. chimp no puede saber qué corre lo que se escribe en una terminal, así que pregunta siempre (salvo las teclas
//   de señal a una ventana en la jaula, o "allow sends to <name> for this run": PermissionPolicy.sendDecision); el diálogo
//   muestra lo que se va a mandar y las últimas líneas reales del panel (sin llaves). Si la ventana cambió entre la
//   decisión y la ejecución (otra identidad, ya fuera de la jaula), no se escribe nada (staleView).
// - session_read: sin `name`, la lista; con `name`, la pantalla y las últimas `lines` líneas, con redactSecrets y el tope
//   de la salida de las herramientas (se conserva el final, lo más nuevo). Lectura: no pregunta.
// - session_stop: como job_kill para las que el modelo creó en esta corrida (no pregunta); las de una corrida anterior o
//   las que el usuario creó con /sessions new preguntan. Solo las ventanas de chimp; el modo plan lo niega.
// - Lo que pasa en el panel no entra a la conversación salvo por session_read.
import { statSync } from "node:fs"
import { brokenJailError } from "../sandbox/runtime"
import { childScrubNames, inheritEnv, redactSecrets } from "../secrets"
import { staleView, type SessionOrigin, type TerminalSessions } from "../term/sessions"
import { SEND_KEYS, SIGNAL_KEYS, type TermWindow } from "../term/tmux"
import { badNameError, validSessionName, windowCommand } from "../term/window-command"
import { fmtUptime } from "./jobs"
import { ToolError, type Args, type JailInfo, type RunOptions, type Tool, type ToolContext } from "./types"
import { int, resolvePath, str, userPath } from "./util"

/** Cuánto espera session_start antes de leer la pantalla (o menos si la ventana termina o con Esc). */
export const START_WAIT_MS = 1000
/** Cuánto espera session_send antes de leer las últimas líneas. */
export const SEND_WAIT_MS = 500
/** Las líneas de la pantalla que devuelven session_start y session_send. */
const START_LINES = 20
const SEND_LINES = 15
/** Las últimas líneas del panel que muestra el diálogo de session_send. */
export const PREVIEW_LINES = 8
/** session_read: líneas del historial por omisión y tope. */
export const READ_DEFAULT_LINES = 60
export const READ_MAX_LINES = 400

export interface SessionToolsHost {
  /** Las sesiones de la corrida (null: no disponibles; la herramienta lo dice). */
  sessions: () => TerminalSessions | null
  /** Los valores de las llaves cargadas (redactSecrets también los busca en la pantalla). */
  secretValues?: () => string[]
  /** Pruebas: las esperas de session_start y session_send. */
  startWaitMs?: number
  sendWaitMs?: number
}

/** El estado de una ventana como se muestra: "running", "exit 3", "signal 15" o "exited" (tmux todavía no tiene el
 * código: lo recoge un momento después de que el panel muere). */
export function sessionState(w: TermWindow): string {
  if (w.alive) return "running"
  return w.signal ? `signal ${w.signal}` : w.exitCode !== null ? `exit ${w.exitCode}` : "exited"
}

/** Los puertos como se muestran: ":5173 :8080", o "-". */
export function portsText(ports: number[]): string {
  return ports.length ? ports.map((p) => `:${p}`).join(" ") : "-"
}

/** La tabla de las ventanas (la de session_read sin nombre y la de /sessions). */
export function sessionTable(ws: TermWindow[], now = Date.now()): string[] {
  const nw = Math.max(4, ...ws.map((w) => w.name.length))
  const rows = ws.map((w) => {
    const cmd = (w.command.split("\n")[0] ?? "").trim()
    const shown = cmd.length > 80 ? `${cmd.slice(0, 79)}…` : cmd
    const tag = w.own ? (w.jailed ? "" : "  [outside the sandbox]") : "  [not started by chimp: listed only]"
    const up = w.alive ? fmtUptime(now - w.startedAt) : "-"
    return `  ${w.name.padEnd(nw)}  ${sessionState(w).padEnd(10)} ${up.padStart(7)}  ${portsText(w.ports).padEnd(14)} ${shown}${tag}`
  })
  return [`  ${"name".padEnd(nw)}  ${"status".padEnd(10)} ${"uptime".padStart(7)}  ${"ports".padEnd(14)} command`, ...rows]
}

/** Las sesiones, o el error de que no hay. */
function manager(h: SessionToolsHost): TerminalSessions {
  const m = h.sessions()
  if (!m) throw new ToolError("terminal sessions are not available here")
  return m
}

/** Espera `ms` (o menos con Esc, o cuando `done` dice que ya). */
async function wait(ms: number, signal: AbortSignal, done?: () => Promise<boolean>): Promise<void> {
  const until = Date.now() + ms
  while (Date.now() < until && !signal.aborted) {
    await Bun.sleep(Math.min(100, Math.max(0, until - Date.now())))
    if (done && (await done())) return
  }
}

/** La pantalla de una ventana sin llaves (redactSecrets); "" si no se puede leer. */
async function screen(h: SessionToolsHost, m: TerminalSessions, name: string, lines: number): Promise<string> {
  try {
    return redactSecrets(await m.capture(name, lines), h.secretValues?.() ?? []).text
  } catch {
    return ""
  }
}

/** Las últimas `n` líneas de un texto. */
function lastLines(s: string, n: number): string {
  const ls = s.split("\n")
  return ls.slice(Math.max(0, ls.length - n)).join("\n")
}

/** El final de un texto en `max` caracteres (lo más nuevo de una pantalla), con la marca de lo que se omitió. */
function keepTail(s: string, max: number): string {
  if (s.length <= max) return s
  const omitted = s.length - max
  return `… [${omitted} earlier characters omitted] …\n${s.slice(s.length - max)}`
}

/** El entorno de una ventana: el de chimp sin las variables de llaves (las conocidas y las keyEnv de config.json); a la
 * ventana le llega además sin nada con forma de credencial y con su TERM (windowCommand). */
export function sessionEnv(ctx: Pick<ToolContext, "childEnvDeny">): Record<string, string> {
  const deny = [...childScrubNames({}), ...(ctx.childEnvDeny ?? [])]
  const env = inheritEnv(deny)
  for (const n of deny) delete env[n]
  return env
}

/** ¿Pidió correr fuera de la jaula (`sandbox: false`) con una jaula configurada (activa o rota)? */
function outside(a: Args, ctx: ToolContext): boolean {
  return a.sandbox === false && !!ctx.sandbox && ctx.sandbox.status().kind !== "off"
}

/** La jaula de la ventana, o null (sin jaula configurada, apagada, o `sandbox: false`). "on" sin servir: falla. */
async function jailFor(a: Args, ctx: ToolContext): Promise<JailInfo | null> {
  const sb = ctx.sandbox
  if (!sb || a.sandbox === false) return null
  const st = sb.status()
  if (st.kind === "off") return null
  if (st.kind === "broken") throw new ToolError(brokenJailError(st.why))
  await sb.ready()
  return sb.jail()
}

/** La marca de la tarjeta: en la jaula, o fuera de ella estando configurada (⚠). Sin jaula, nada (como bash). */
function mark(ctx: ToolContext, jailed: boolean): { sandbox?: "jailed" | "outside" } {
  if (jailed) return { sandbox: "jailed" }
  return ctx.sandbox && ctx.sandbox.status().kind !== "off" ? { sandbox: "outside" } : {}
}

/** Lo que dejó session_start (lo usan la herramienta y /sessions new). */
export interface StartedSession {
  window: TermWindow
  /** Las primeras líneas de la pantalla (sin llaves). */
  screen: string
  cwd: string
}

/**
 * Crea la ventana `name` con `command` (en `cwd`, relativo a la carpeta de trabajo; en la jaula salvo `sandbox: false`),
 * espera ~1 s (o hasta que termine, o Esc) y lee su pantalla. La política ya decidió (la herramienta o /sessions new).
 * `origin`: quién la pidió (session_stop no pregunta solo para las del modelo en esta corrida).
 */
export async function startSession(h: SessionToolsHost, a: Args, ctx: ToolContext, origin: SessionOrigin = "user"): Promise<StartedSession> {
  const m = manager(h)
  const name = str(a, "name")
  if (!validSessionName(name)) throw new ToolError(badNameError(name))
  const command = str(a, "command")
  if (!command.trim()) throw new ToolError("command is empty")
  const cwd = userPath(str(a, "cwd", "."), ctx.cwd)
  let st
  try {
    st = statSync(cwd)
  } catch {
    throw new ToolError(`directory not found: ${cwd}`)
  }
  if (!st.isDirectory()) throw new ToolError(`${cwd} is not a directory`)
  const jail = await jailFor(a, ctx)
  const env = sessionEnv(ctx)
  const w0 = await m.start(name, () => windowCommand(jail, m.project, name, command, env, { sandbox: jail !== null, stateDir: m.stateDir, cwd }), cwd, command, origin)
  // en bypass, un comando que corre fuera de la jaula deja su línea en la transcripción (nadie lo aprobó en un diálogo)
  if (!jail && outside(a, ctx)) ctx.sandbox!.ranOutside(command)
  const find = async () => (await m.list()).find((x) => x.name === name && x.own)
  await wait(h.startWaitMs ?? START_WAIT_MS, ctx.signal, async () => (await find())?.alive === false)
  let w = (await find().catch(() => undefined)) ?? w0
  // terminó: tmux recoge su código un momento después de que el panel muere
  for (let i = 0; i < 10 && !w.alive && w.exitCode === null && !w.signal; i++) {
    await Bun.sleep(100)
    w = (await find().catch(() => undefined)) ?? w
  }
  return { window: w, screen: lastLines(await screen(h, m, name, START_LINES), START_LINES), cwd }
}

/** Se niega si la ventana cambió desde que la política decidió (lo que la decisión dio por sabido: RunOptions.session). */
function checkStale(m: TerminalSessions, name: string, opts: RunOptions | undefined, what: string): void {
  if (!opts?.session) return
  const why = staleView(opts.session, m.view(name))
  if (why) throw new ToolError(`the terminal session "${name}" changed since this was decided (${why}); nothing was ${what}: ${what === "sent" ? "send it again" : "stop it again"} to be asked`)
}

/** "in the sandbox" / "outside the sandbox" / "" (sin jaula configurada). */
function where(ctx: ToolContext, jailed: boolean): string {
  if (jailed) return "in the sandbox"
  return ctx.sandbox && ctx.sandbox.status().kind !== "off" ? "outside the sandbox" : ""
}

export function makeSessionTools(h: SessionToolsHost): Tool[] {
  const start: Tool = {
    spec: {
      name: "session_start",
      description:
        "Start a named terminal session (a dev server, a watcher, a REPL, a long test run) in chimp's own tmux, outside the conversation: it keeps running after this call and after chimp exits, and the user can watch and use it. Returns its first screen lines after ~1 s. Type into it with session_send, read its screen with session_read, stop it with session_stop.",
      parameters: {
        type: "object",
        properties: {
          name: { type: "string", description: 'Session name: 1 to 24 lowercase letters, digits, "-" or "_" (e.g. "dev", "test").' },
          command: { type: "string", description: "The command line, run with bash -c (e.g. npm run dev)." },
          cwd: { type: "string", description: "Directory to start in. Default: the working directory." },
          sandbox: { type: "boolean", description: "false runs outside chimp's sandbox (keys and ~/.ssh visible, can write anywhere); always asks the user." },
        },
        required: ["name", "command"],
      },
    },
    short: { description: "Start a named terminal session (server, watcher, REPL) that keeps running.", params: { name: "Name (dev).", command: "Command line.", cwd: "Directory.", sandbox: "" } },
    kind: "exec",
    icon: "⧉",
    summary: (a) => `${str(a, "name")} ❯ ${str(a, "command").split("\n")[0]!}`,
    paths: (a, cwd) => [resolvePath(str(a, "cwd", "."), cwd)],
    async preview(a, ctx) {
      return { kind: "command", command: str(a, "command"), cwd: resolvePath(str(a, "cwd", "."), ctx.cwd) }
    },
    async run(a, ctx) {
      const r = await startSession(h, a, ctx, "agent")
      const w = r.window
      const at = where(ctx, w.jailed)
      const head = w.alive
        ? `Terminal session "${w.name}" started${at ? ` ${at}` : ""} (pid ${w.panePid ?? "?"}): running${w.ports.length ? `, listening on ${portsText(w.ports)}` : ""}.`
        : `Terminal session "${w.name}" ${w.signal ? `was killed by signal ${w.signal}` : w.exitCode !== null ? `exited with code ${w.exitCode}` : "exited"} right away; its screen stays until session_stop.`
      const lines = [head, r.screen ? `Screen so far:\n${r.screen}` : "No output yet."]
      if (w.alive) {
        if (!w.ports.length) lines.push("It is not listening on a TCP port yet; a server may need a few more seconds: check with session_read before saying it runs.")
        lines.push("It keeps running outside the conversation (the user sees it with /sessions). Read it with session_read, type into it with session_send, stop it with session_stop.")
      }
      return { ok: w.alive || (w.exitCode === 0 && !w.signal), output: lines.join("\n"), ...mark(ctx, w.jailed) }
    },
  }

  const send: Tool = {
    spec: {
      name: "session_send",
      description: `Type into a terminal session started with session_start: text is typed literally (then Enter, unless enter is false), keys sends special keys after it (${SEND_KEYS.join(", ")}). Returns the last lines of its screen. The user is asked before anything is typed (unless they allowed sends to this session), so send whole lines as text, in as few calls as you can; C-c, C-d, C-z and Escape alone do not ask.`,
      parameters: {
        type: "object",
        properties: {
          name: { type: "string", description: "The session name." },
          text: { type: "string", description: "Text to type, literally (a command line, a REPL input)." },
          keys: { type: "array", items: { type: "string" }, description: `Special keys to send after the text, in order: ${SEND_KEYS.join(", ")}.` },
          enter: { type: "boolean", description: "Press Enter after the text (default true when there is text)." },
        },
        required: ["name"],
      },
    },
    short: { description: "Type text and/or keys (C-c, Up…) into a terminal session.", params: { name: "Session name.", text: "Text to type.", keys: "Keys (C-c, C-d, Enter, Up…).", enter: "" } },
    kind: "exec",
    icon: "⧉",
    summary: (a) => {
      const keys = Array.isArray(a.keys) ? a.keys.filter((k): k is string => typeof k === "string") : []
      return `${str(a, "name")} ← ${[str(a, "text").split("\n")[0]!, ...keys].filter(Boolean).join(" ")}`
    },
    paths: () => [],
    // lo que se va a mandar y las últimas líneas reales del panel (sin llaves): la línea a medio escribir, el prompt de un
    // REPL o una continuación de la shell que el texto va a completar
    async preview(a) {
      const name = str(a, "name")
      const keys = Array.isArray(a.keys) ? a.keys.filter((k): k is string => typeof k === "string") : []
      const text = str(a, "text")
      const enter = typeof a.enter === "boolean" ? a.enter : text !== ""
      const m = validSessionName(name) ? h.sessions() : null
      const s = m ? await screen(h, m, name, PREVIEW_LINES) : ""
      // el texto, el Enter y las teclas van en campos aparte: el diálogo dibuja las marcas fuera del texto (que no puede
      // falsificarlas con un salto de línea)
      return { kind: "command", command: text, cwd: `terminal session "${name}"`, send: { enter, keys }, ...(s ? { screen: lastLines(s, PREVIEW_LINES) } : {}) }
    },
    async run(a, ctx, opts) {
      const m = manager(h)
      const name = str(a, "name")
      if (!validSessionName(name)) throw new ToolError(badNameError(name))
      if (a.keys !== undefined && (!Array.isArray(a.keys) || a.keys.some((k) => typeof k !== "string"))) throw new ToolError("keys must be a list of key names")
      const keys = (a.keys as string[] | undefined) ?? []
      const bad = keys.filter((k) => !(SEND_KEYS as readonly string[]).includes(k))
      if (bad.length) throw new ToolError(`unknown key${bad.length > 1 ? "s" : ""} ${bad.map((k) => JSON.stringify(k)).join(", ")}: use ${SEND_KEYS.join(", ")}`)
      const text = typeof a.text === "string" ? a.text : ""
      const enter = typeof a.enter === "boolean" ? a.enter : text !== ""
      if (!text && !keys.length) throw new ToolError("nothing to send: give text, keys or both")
      // la política decidió con lo que se sabía de la ventana (identidad, jaula); si cambió (otra instancia de chimp la
      // volvió a crear, el sondeo la vio fuera de la jaula), nada va: la siguiente llamada vuelve a decidir
      const w = (await m.list()).find((x) => x.name === name && x.own)
      checkStale(m, name, opts, "sent")
      // la identidad que la política dio por buena (o, sin ella, la del listado de arriba): TermServer.send la compara
      // con la del panel justo antes de escribir
      const expect = opts?.session && opts.session.pid !== null ? { pid: opts.session.pid, started: opts.session.started } : w ? { pid: w.panePid, started: w.startedAt } : undefined
      await m.send(name, { ...(text ? { text } : {}), ...(keys.length ? { keys } : {}), enter }, expect)
      const jailed = w?.jailed ?? false
      // en bypass, lo que se escribe fuera de la jaula deja su línea en la transcripción: el texto o, sin él, las teclas que
      // no son de señal (Up y Enter vuelven a correr la línea anterior)
      if (!jailed && ctx.sandbox && ctx.sandbox.status().kind !== "off") {
        const loud = [...keys, ...(enter ? ["Enter"] : [])].filter((k) => !SIGNAL_KEYS.includes(k))
        // texto y teclas en el orden real (texto, teclas, Enter), con los saltos como ⏎; el texto se recorta para que las
        // teclas quepan en la línea que ranOutside deja
        if (text || loud.length) {
          const all = [...keys, ...(enter ? ["Enter"] : [])]
          const t = text.replace(/\r?\n|\r/g, "⏎")
          ctx.sandbox.ranOutside(`${text ? `${t.length > 120 ? `${t.slice(0, 120)}…` : t} ` : ""}${all.length ? `[then: ${all.join(" · ")}] ` : ""}to terminal session "${name}"`)
        }
      }
      await wait(h.sendWaitMs ?? SEND_WAIT_MS, ctx.signal)
      const s = lastLines(await screen(h, m, name, SEND_LINES), SEND_LINES)
      return { ok: true, output: `Sent to "${name}".${s ? `\nScreen now (last lines):\n${s}` : ""}`, ...mark(ctx, jailed) }
    },
  }

  const read: Tool = {
    spec: {
      name: "session_read",
      description: `Read the terminal sessions. Without name: list them (name, status or exit code, uptime, TCP ports, command). With name: its screen plus the last lines of its scrollback (default ${READ_DEFAULT_LINES}, max ${READ_MAX_LINES}).`,
      parameters: {
        type: "object",
        properties: {
          name: { type: "string", description: "The session name; omit it to list the sessions." },
          lines: { type: "integer", description: `Scrollback lines above the screen (default ${READ_DEFAULT_LINES}, max ${READ_MAX_LINES}).` },
        },
      },
    },
    short: { description: "List terminal sessions, or read one's screen.", params: { name: "Session name (omit: list).", lines: "Lines (default 60)." } },
    kind: "read",
    icon: "⧉",
    summary: (a) => str(a, "name") || "list",
    paths: () => [],
    async run(a, ctx) {
      const m = manager(h)
      const name = str(a, "name")
      const ws = await m.list()
      if (!name) {
        if (!ws.length) return { ok: true, output: "No terminal sessions in this project. Start one with session_start." }
        // el comando de cada fila puede llevar una llave (`PGPASSWORD=… psql`): sin llaves, como la pantalla
        const table = [`Terminal sessions (${ws.filter((w) => w.own && w.alive).length} running):`, ...sessionTable(ws)].join("\n")
        return { ok: true, output: redactSecrets(table, h.secretValues?.() ?? []).text }
      }
      if (!validSessionName(name)) throw new ToolError(badNameError(name))
      const n = Math.min(READ_MAX_LINES, Math.max(0, int(a, "lines", READ_DEFAULT_LINES)))
      const text = redactSecrets(await m.capture(name, n), h.secretValues?.() ?? []).text
      const w = ws.find((x) => x.name === name && x.own)
      const head = w ? `"${name}": ${sessionState(w)}${w.alive ? ` for ${fmtUptime(Date.now() - w.startedAt)}` : ""}${w.ports.length ? `, listening on ${portsText(w.ports)}` : ""}${w.jailed ? "" : " (outside the sandbox)"}` : `"${name}"`
      const body = keepTail(text, Math.max(200, ctx.maxOutputChars - head.length - 40))
      return { ok: true, output: `${head}\n${body || "(empty screen)"}` }
    },
  }

  const stop: Tool = {
    spec: {
      name: "session_stop",
      description: "Stop a terminal session started with session_start: its process (and children), its sandbox and its /tmp. Also closes one that already exited. Sessions you did not start in this run ask the user first.",
      parameters: { type: "object", properties: { name: { type: "string", description: "The session name." } }, required: ["name"] },
    },
    short: { description: "Stop a terminal session.", params: { name: "Session name." } },
    kind: "exec",
    icon: "⧉",
    summary: (a) => str(a, "name"),
    paths: () => [],
    async run(a, _ctx, opts) {
      const m = manager(h)
      const name = str(a, "name")
      const w = (await m.list()).find((x) => x.name === name && x.own)
      checkStale(m, name, opts, "stopped")
      await m.stop(name)
      return { ok: true, output: `Terminal session "${name}" stopped${w?.ports.length ? `; ${portsText(w.ports)} no longer listening` : ""}.` }
    },
  }

  return [start, send, read, stop]
}

/** Los nombres de las cuatro herramientas. */
export const SESSION_TOOL_NAMES = ["session_start", "session_send", "session_read", "session_stop"]
