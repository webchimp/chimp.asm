// Servidor falso de opencode 2.5.1 para las pruebas (SP9 A1), con las formas reales del spike
// (.superpowers/research/opencode-spike: RESULT.md, events-examples.json, out-*-messages.json): Basic `opencode:<pass>` en
// todo, /api/info, /api/model (vacío los primeros `modelDelayMs`), el SSE global /api/event (primero server.connected),
// sesiones, prompt (200 al admitir) y un guion de eventos por prompt, permisos (204), interrupt y mensajes en orden desc.
//
// Dos usos: en el proceso de la prueba (startFakeOpencode) o como proceso, en lugar del binario
// (`bun fake-opencode.ts serve --stdio --port 0`): imprime `{"url":…}` en stdout y se apaga al cerrarse su stdin, como el
// de verdad. Variables del proceso: OPENCODE_PASSWORD, FAKE_OC_VERSION, FAKE_OC_MODEL_DELAY_MS, FAKE_OC_NO_URL (nunca
// imprime la url), FAKE_OC_STUBBORN (no se apaga al cerrarse stdin), FAKE_OC_LEAK (escribe la contraseña y su Basic en
// stderr), FAKE_OC_MUTE (rutas separadas por comas que aceptan la petición y nunca contestan) y FAKE_OC_ENV_OUT (escribe ahí los nombres de las variables y los XDG que recibió; nunca la contraseña).
import { randomBytes } from "node:crypto"
import { writeFileSync } from "node:fs"
import { join } from "node:path"

export interface FakeModel {
  id: string
  providerID: string
}

/** Qué hace el servidor con un prompt: `task` (2 herramientas, 1 permiso, texto final), `hang` (hasta interrupt), `fail`,
 * `perms` (una herramienta por cada permiso de `perms`, todos pedidos a la vez; el texto final "Perms done."). */
export type FakeScript = "task" | "hang" | "fail" | "perms"

/** Un permiso del guion `perms`: la acción, sus recursos y la entrada de su herramienta (el `command` de shell). */
export interface FakePerm {
  action: string
  resources: string[]
  tool?: string
  input?: Record<string, unknown>
}

export interface FakeOpencodeOptions {
  /** Sin contraseña, sin auth (como opencode sin OPENCODE_PASSWORD). */
  password?: string
  version?: string
  models?: FakeModel[]
  /** /api/model contesta vacío hasta este tiempo desde el arranque (models.dev todavía no llega). */
  modelDelayMs?: number
  script?: FakeScript
  /** Rutas que aceptan la petición y nunca contestan (para los topes de tiempo del cliente). */
  mute?: string[]
  /** El guion `task` escribe de verdad `hello.txt` ("hi") en la carpeta de la sesión cuando se aprueba el permiso edit. */
  writes?: boolean
  /** Los permisos del guion `perms`. */
  perms?: FakePerm[]
  /** El interrupt contesta 200 pero la ejecución sigue (ni el fin ni los permisos pendientes se cierran). */
  ignoreInterrupt?: boolean
}

export interface FakeRequest {
  method: string
  path: string
  query: string
  body: any
}

export interface FakeOpencode {
  url: string
  requests: FakeRequest[]
  /** Las respuestas a permisos que llegaron. */
  replies: { sessionID: string; requestID: string; decision: string; message?: string }[]
  /** Un evento a todos los SSE abiertos (con id y created como los de verdad). */
  emit(type: string, data: object): void
  /** Texto crudo a todos los SSE abiertos (para probar el parser). */
  raw(text: string): void
  /** Cuántos SSE siguen abiertos. */
  streams(): number
  /** Cierra los SSE abiertos sin ningún evento de fin (como un servidor que se cae a media tarea). */
  closeStreams(): void
  stop(): void
}

export const FAKE_MODELS: FakeModel[] = [
  { id: "deepseek-v4.1-flash-free", providerID: "opencode" },
  { id: "hy4-flash-free", providerID: "opencode" },
]

const hex = (n: number) => randomBytes(n).toString("hex")
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

export function startFakeOpencode(o: FakeOpencodeOptions = {}): FakeOpencode {
  const t0 = Date.now()
  const version = o.version ?? "2.5.1"
  const models = o.models ?? FAKE_MODELS
  const requests: FakeRequest[] = []
  const replies: FakeOpencode["replies"] = []
  const enc = new TextEncoder()
  const sinks = new Set<ReadableStreamDefaultController<Uint8Array>>()
  const sessions = new Map<string, { directory: string; model: FakeModel; messages: object[]; running: boolean; interrupt?: () => void }>()
  /** Permisos pendientes: id → quien espera la respuesta. */
  const pending = new Map<string, { sessionID: string; resolve: (d: { decision: string; message?: string }) => void }>()
  const auth = o.password !== undefined ? "Basic " + Buffer.from(`opencode:${o.password}`).toString("base64") : null

  const write = (text: string) => {
    for (const c of sinks) {
      try {
        c.enqueue(enc.encode(text))
      } catch {
        sinks.delete(c)
      }
    }
  }
  const event = (type: string, data: object) => ({ id: `evt_${hex(12)}`, created: Date.now(), type, location: { directory: "/fake" }, data })
  const emit = (type: string, data: object) => write(`data: ${JSON.stringify(event(type, data))}\n\n`)

  /** El guion `task`: write con permiso edit (sesión principal), shell en una sesión hija, texto final. */
  async function runTask(sid: string, model: FakeModel, interrupted: { v: boolean }) {
    const s = sessions.get(sid)!
    const m = { id: model.id, providerID: model.providerID, variant: "default" }
    const step = (aid: string, session = sid) => emit("session.step.started", { sessionID: session, agent: "build", model: m, assistantMessageID: aid, started: Date.now() })
    const tokens = { input: 3588, output: 55, reasoning: 12, cache: { read: 1408, write: 0 } }
    emit("session.execution.started", { sessionID: sid })
    // paso 1: razonamiento + write, que pide permiso edit
    const m1 = `msg_${hex(12)}`
    const c1 = `call_${hex(12)}`
    step(m1)
    emit("session.step.first-token", { sessionID: sid, assistantMessageID: m1 })
    emit("session.reasoning.started", { sessionID: sid, assistantMessageID: m1, ordinal: 0 })
    emit("session.reasoning.delta", { sessionID: sid, assistantMessageID: m1, ordinal: 0, delta: "Write the file, " })
    emit("session.reasoning.delta", { sessionID: sid, assistantMessageID: m1, ordinal: 0, delta: "then list." })
    emit("session.reasoning.ended", { sessionID: sid, assistantMessageID: m1, ordinal: 0, text: "Write the file, then list." })
    emit("session.tool.input.started", { sessionID: sid, assistantMessageID: m1, id: c1, name: "write" })
    emit("session.tool.input.ended", { sessionID: sid, assistantMessageID: m1, id: c1, text: '{"path":"hello.txt","content":"hi"}' })
    emit("session.tool.called", { sessionID: sid, assistantMessageID: m1, id: c1, input: { path: "hello.txt", content: "hi" }, executed: false })
    // ruido: otra sesión (no hija) que nunca debe llegar a la tarjeta
    emit("session.text.delta", { sessionID: "ses_other", assistantMessageID: "msg_other", ordinal: 0, delta: "NOISE" })
    const per = `per_${hex(12)}`
    const answer = new Promise<{ decision: string; message?: string }>((resolve) => pending.set(per, { sessionID: sid, resolve }))
    emit("permission.asked", {
      id: per,
      sessionID: sid,
      action: "edit",
      resources: ["hello.txt"],
      save: ["*"],
      metadata: { files: [{ file: "hello.txt", patch: "Index: hello.txt\n===================================================================\n--- hello.txt\n+++ hello.txt\n@@ -0,0 +1,1 @@\n+hi\n\\ No newline at end of file\n", status: "added", additions: 1, deletions: 0 }] },
      source: { type: "tool", messageID: m1, id: c1 },
    })
    const a = await answer
    if (interrupted.v) return
    emit("permission.replied", { sessionID: sid, requestID: per, reply: a.decision })
    if (a.decision === "reject")
      emit("session.tool.failed", { sessionID: sid, assistantMessageID: m1, id: c1, error: { type: "permission.rejected", message: a.message ?? "rejected" }, executed: false })
    else {
      if (o.writes) writeFileSync(join(s.directory, "hello.txt"), "hi")
      emit("session.tool.success", { sessionID: sid, assistantMessageID: m1, id: c1, content: [{ type: "text", text: "Created file successfully: hello.txt" }], metadata: { truncated: false }, executed: false })
    }
    emit("session.step.streamed", { sessionID: sid, assistantMessageID: m1 })
    emit("session.step.ended", { sessionID: sid, assistantMessageID: m1, finish: "tool-calls", rawFinish: "tool_calls", tokens, cost: 0 })
    emit("session.usage.updated", { sessionID: sid, cost: 0, tokens })
    // paso 2: una sesión hija corre shell
    const child = `ses_${hex(12)}`
    emit("session.created", { sessionID: child, parentID: sid, slug: "child", version, projectID: "p", location: { directory: s.directory }, title: "child", model: m })
    const m2 = `msg_${hex(12)}`
    const c2 = `call_${hex(12)}`
    step(m2, child)
    emit("session.tool.input.started", { sessionID: child, assistantMessageID: m2, id: c2, name: "shell" })
    emit("session.tool.called", { sessionID: child, assistantMessageID: m2, id: c2, input: { command: "ls -la" }, executed: false })
    emit("shell.created", { info: { id: "sh_1", status: "running", command: "ls -la", cwd: s.directory, shell: "/bin/bash", metadata: { sessionID: child, callID: c2 }, pid: 30 } })
    emit("session.tool.progress", { sessionID: child, assistantMessageID: m2, id: c2, metadata: { shellID: "sh_1" } })
    emit("shell.exited", { id: "sh_1", exit: 0, status: "exited" })
    await sleep(5)
    emit("session.tool.success", { sessionID: child, assistantMessageID: m2, id: c2, content: [{ type: "text", text: "README.md\nhello.txt" }], metadata: { exit: 0 }, executed: false })
    emit("session.step.ended", { sessionID: child, assistantMessageID: m2, finish: "tool-calls", rawFinish: "tool_calls", tokens, cost: 0 })
    // paso 3: el texto final
    const m3 = `msg_${hex(12)}`
    step(m3)
    emit("session.text.started", { sessionID: sid, assistantMessageID: m3, ordinal: 0 })
    emit("session.text.delta", { sessionID: sid, assistantMessageID: m3, ordinal: 0, delta: "All " })
    emit("session.text.delta", { sessionID: sid, assistantMessageID: m3, ordinal: 0, delta: "done." })
    emit("session.text.ended", { sessionID: sid, assistantMessageID: m3, ordinal: 0, text: "All done." })
    emit("session.step.ended", { sessionID: sid, assistantMessageID: m3, finish: "stop", rawFinish: "stop", tokens: { ...tokens, output: 3 }, cost: 0 })
    s.messages.unshift(
      { id: m1, time: { created: t0 }, type: "assistant", agent: "build", model: m, content: [{ type: "tool", id: c1, name: "write", state: { status: "completed" } }], finish: "tool-calls" },
      { id: m3, time: { created: t0 }, type: "assistant", agent: "build", model: m, content: [{ type: "text", text: "All done." }], finish: "stop", tokens },
      { id: `msg_${hex(12)}`, time: { created: t0 }, type: "idle", outcome: "succeeded" },
    )
    emit("session.execution.succeeded", { sessionID: sid })
  }

  /** El guion `perms`: una herramienta por permiso, todos pedidos a la vez; cada una termina según su respuesta. */
  async function runPerms(sid: string, model: FakeModel, interrupted: { v: boolean }) {
    const s = sessions.get(sid)!
    const m = { id: model.id, providerID: model.providerID, variant: "default" }
    emit("session.execution.started", { sessionID: sid })
    const aid = `msg_${hex(12)}`
    emit("session.step.started", { sessionID: sid, agent: "build", model: m, assistantMessageID: aid, started: Date.now() })
    const asked = (o.perms ?? []).map((p) => {
      const call = `call_${hex(12)}`
      const per = `per_${hex(12)}`
      const name = p.tool ?? (p.action === "edit" ? "write" : p.action)
      const input = p.input ?? (p.action === "shell" ? { command: p.resources.join(" && ") } : { path: p.resources[0] ?? "" })
      emit("session.tool.input.started", { sessionID: sid, assistantMessageID: aid, id: call, name })
      emit("session.tool.called", { sessionID: sid, assistantMessageID: aid, id: call, input, executed: false })
      const answer = new Promise<{ decision: string; message?: string }>((resolve) => pending.set(per, { sessionID: sid, resolve }))
      return { p, call, per, answer }
    })
    for (const a of asked) emit("permission.asked", { id: a.per, sessionID: sid, action: a.p.action, resources: a.p.resources, save: ["*"], metadata: {}, source: { type: "tool", messageID: aid, id: a.call } })
    for (const a of asked) {
      const r = await a.answer
      if (interrupted.v) return
      emit("permission.replied", { sessionID: sid, requestID: a.per, reply: r.decision })
      if (r.decision === "reject") emit("session.tool.failed", { sessionID: sid, assistantMessageID: aid, id: a.call, error: { type: "permission.rejected", message: r.message ?? "rejected" }, executed: false })
      else emit("session.tool.success", { sessionID: sid, assistantMessageID: aid, id: a.call, content: [{ type: "text", text: "ok" }], metadata: {}, executed: false })
    }
    emit("session.text.delta", { sessionID: sid, assistantMessageID: aid, ordinal: 0, delta: "Perms done." })
    emit("session.step.ended", { sessionID: sid, assistantMessageID: aid, finish: "stop", rawFinish: "stop", tokens: { input: 1, output: 2, reasoning: 0, cache: { read: 0, write: 0 } }, cost: 0 })
    s.messages.unshift({ id: aid, time: { created: t0 }, type: "assistant", agent: "build", model: m, content: [{ type: "text", text: "Perms done." }], finish: "stop" })
    emit("session.execution.succeeded", { sessionID: sid })
  }

  const prompt = (sid: string) => {
    const s = sessions.get(sid)!
    const interrupted = { v: false }
    s.running = true
    s.interrupt = () => {
      interrupted.v = true
      // un permiso pendiente se cancela con la ejecución
      for (const [id, p] of pending) if (p.sessionID === sid) (pending.delete(id), p.resolve({ decision: "reject" }))
      emit("session.execution.interrupted", { sessionID: sid, reason: "user" })
    }
    const script = o.script ?? "task"
    void (async () => {
      await sleep(5)
      if (script === "fail") {
        emit("session.execution.started", { sessionID: sid })
        emit("session.execution.failed", { sessionID: sid, error: { type: "provider", message: "rate limited by the gateway" } })
      } else if (script === "hang") {
        // sigue "corriendo" hasta el interrupt
        emit("session.execution.started", { sessionID: sid })
        step0(sid, s.model)
        return
      } else if (script === "perms") await runPerms(sid, s.model, interrupted)
      else await runTask(sid, s.model, interrupted)
      if (!interrupted.v) s.running = false
    })()
  }
  const step0 = (sid: string, model: FakeModel) =>
    emit("session.step.started", { sessionID: sid, agent: "build", model: { ...model, variant: "default" }, assistantMessageID: `msg_${hex(12)}`, started: Date.now() })

  const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 0,
    async fetch(req) {
      const u = new URL(req.url)
      const body = req.method === "POST" ? await req.json().catch(() => null) : null
      requests.push({ method: req.method, path: u.pathname, query: decodeURIComponent(u.search), body })
      if (auth !== null && req.headers.get("authorization") !== auth) return json(401, { _tag: "UnauthorizedError", message: "Unauthorized" })
      const p = u.pathname
      if (o.mute?.includes(p)) return new Promise<Response>(() => {})
      if (req.method === "GET" && p === "/api/info")
        return json(200, { version, pid: process.pid, hostname: "fake", urls: [u.origin], paths: { tmp: "/tmp/opencode" }, capabilities: { persistentPty: true } })
      if (req.method === "GET" && p === "/api/model") {
        const ready = Date.now() - t0 >= (o.modelDelayMs ?? 0)
        const data = ready ? models.map((m) => ({ ...m, modelID: m.id, cost: [{ input: 0, output: 0 }], status: "active", enabled: true })) : []
        return json(200, { location: { directory: u.searchParams.get("location[directory]") }, data })
      }
      if (req.method === "GET" && p === "/api/event") {
        let me: ReadableStreamDefaultController<Uint8Array>
        const stream = new ReadableStream<Uint8Array>({
          start(c) {
            me = c
            sinks.add(c)
            c.enqueue(enc.encode(`data: ${JSON.stringify({ id: `evt_${hex(12)}`, type: "server.connected", data: { stream: hex(8) } })}\n\n`))
          },
          cancel() {
            sinks.delete(me)
          },
        })
        req.signal.addEventListener("abort", () => sinks.delete(me))
        return new Response(stream, { headers: { "content-type": "text/event-stream" } })
      }
      if (req.method === "POST" && p === "/api/session") {
        const model = models.find((m) => m.providerID === body?.model?.providerID && m.id === body?.model?.id)
        const directory = body?.location?.directory
        if (!model || typeof directory !== "string") return json(400, { _tag: "InvalidRequestError", message: "bad session" })
        const id = `ses_${hex(12)}`
        sessions.set(id, { directory, model, messages: [{ id: `msg_${hex(12)}`, time: { created: t0 }, type: "user", text: "" }], running: false })
        const info = { sessionID: id, projectID: "p", location: { directory }, title: body.title, metadata: body.metadata, permissions: body.permissions ?? [], model: { ...model, variant: "default" }, version }
        emit("session.created", info)
        return json(200, { data: { ...info, id } })
      }
      const m = /^\/api\/session\/([^/]+)\/(prompt|interrupt|message|permission\/([^/]+)\/reply)$/.exec(p)
      if (m) {
        const sid = decodeURIComponent(m[1]!)
        const s = sessions.get(sid)
        if (!s) return json(404, { _tag: "SessionNotFoundError", message: `Session not found: ${sid}` })
        if (m[2] === "prompt" && req.method === "POST") {
          if (typeof body?.id !== "string" || !body.id.startsWith("msg_") || typeof body?.text !== "string") return json(400, { _tag: "InvalidRequestError" })
          s.messages.unshift({ id: body.id, time: { created: Date.now() }, type: "user", text: body.text })
          prompt(sid)
          return json(200, { data: { id: body.id, sessionID: sid, type: "user", payload: { text: body.text }, delivery: "steer" } })
        }
        if (m[2] === "interrupt" && req.method === "POST") {
          const was = s.running
          if (o.ignoreInterrupt) return json(200, { interrupted: was })
          if (was) s.interrupt?.()
          s.running = false
          return json(200, { interrupted: was })
        }
        if (m[2] === "message" && req.method === "GET") return json(200, { data: s.messages, cursor: {} })
        if (m[3] !== undefined && req.method === "POST") {
          const per = decodeURIComponent(m[3])
          const w = pending.get(per)
          if (!w || w.sessionID !== sid) return json(404, { _tag: "PermissionNotFoundError" })
          pending.delete(per)
          replies.push({ sessionID: sid, requestID: per, decision: body?.decision, ...(body?.message !== undefined ? { message: body.message } : {}) })
          w.resolve({ decision: body?.decision, message: body?.message })
          return new Response(null, { status: 204 })
        }
      }
      return json(404, { _tag: "NotFound", message: p })
    },
  })
  const closeStreams = () => {
    for (const c of sinks) {
      try {
        c.close()
      } catch {}
    }
    sinks.clear()
  }
  return {
    url: `http://127.0.0.1:${server.port}`,
    requests,
    replies,
    emit,
    raw: write,
    streams: () => sinks.size,
    closeStreams,
    stop: () => {
      closeStreams()
      server.stop(true)
    },
  }
}

// Como proceso: el sustituto de `opencode serve --stdio --port 0`
if (import.meta.main) {
  const args = process.argv.slice(2)
  if (args.join(" ") !== "serve --stdio --port 0") {
    process.stderr.write(`fake-opencode: unexpected arguments: ${args.join(" ")}\n`)
    process.exit(2)
  }
  const env = process.env
  const pass = env.OPENCODE_PASSWORD
  if (env.FAKE_OC_ENV_OUT)
    writeFileSync(
      env.FAKE_OC_ENV_OUT,
      JSON.stringify({
        keys: Object.keys(env).sort(),
        xdg: { data: env.XDG_DATA_HOME, config: env.XDG_CONFIG_HOME, cache: env.XDG_CACHE_HOME, state: env.XDG_STATE_HOME },
        passwordLength: pass?.length ?? 0,
        cwd: process.cwd(),
      }),
    )
  const fake = startFakeOpencode({
    ...(pass !== undefined ? { password: pass } : {}),
    ...(env.FAKE_OC_VERSION ? { version: env.FAKE_OC_VERSION } : {}),
    ...(env.FAKE_OC_MODEL_DELAY_MS ? { modelDelayMs: Number(env.FAKE_OC_MODEL_DELAY_MS) } : {}),
    ...(env.FAKE_OC_MUTE ? { mute: env.FAKE_OC_MUTE.split(",") } : {}),
  })
  if (env.FAKE_OC_LEAK && pass) process.stderr.write(`debug: password=${pass} auth=Basic ${Buffer.from(`opencode:${pass}`).toString("base64")}\n`)
  if (!env.FAKE_OC_NO_URL) process.stdout.write(JSON.stringify({ url: fake.url }) + "\n")
  // el arriendo: cerrar stdin apaga el servidor (salvo FAKE_OC_STUBBORN)
  void (async () => {
    const r = Bun.stdin.stream().getReader()
    for (;;) if ((await r.read()).done) break
    if (env.FAKE_OC_STUBBORN) {
      setInterval(() => {}, 1000)
      return
    }
    fake.stop()
    process.exit(0)
  })()
}
