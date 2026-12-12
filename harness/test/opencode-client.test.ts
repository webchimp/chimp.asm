// SP9 A1: el cliente de opencode 2.5.1 (src/opencode/) contra el servidor falso de test/fixtures/fake-opencode.ts (formas
// reales del spike): rutas, auth 401, versión distinta, modelo que tarda, una tarea con 2 herramientas y 1 permiso, rechazo,
// interrupt, fallo, parser SSE robusto y el arranque/apagado del proceso (stdin, grupo, contraseña fuera de los logs).
import { afterEach, describe, expect, test } from "bun:test"
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import type { AgentEvent } from "../src/agent/events"
import { createLoopbackEgress, EgressDenied, type LoopbackContext } from "../src/net/egress"
import { MAX_SSE_EVENT } from "../src/providers/sse"
import { OPENCODE_ASK_RULES, OpencodeClient, OpencodeError } from "../src/opencode/client"
import { OpencodeMapper, opencodeDecision, toPermissionRequest, type OpencodeEnd, type OpencodePermission } from "../src/opencode/events"
import { directLauncher, OPENCODE_LOCKDOWN_ENV, OPENCODE_VERSION, opencodeBaseEnv, parseModelRef, startOpencode, type OpencodeLauncher, type OpencodeServer } from "../src/opencode/server"
import { startFakeOpencode, type FakeOpencode, type FakeOpencodeOptions } from "./fixtures/fake-opencode"
import { tempDir } from "./helpers"

const FAKE = join(import.meta.dir, "fixtures", "fake-opencode.ts")
const PASS = "a1".repeat(24)
const loopback: LoopbackContext = { secretValues: () => [] }
const client = (url: string, password = PASS, timeoutMs?: number) => new OpencodeClient({ url, password, egress: createLoopbackEgress(url, loopback), ...(timeoutMs !== undefined ? { timeoutMs } : {}) })

const fakes: FakeOpencode[] = []
const servers: OpencodeServer[] = []
afterEach(async () => {
  for (const f of fakes.splice(0)) f.stop()
  for (const s of servers.splice(0)) await s.stop()
})

function fake(o: FakeOpencodeOptions = {}): { f: FakeOpencode; c: OpencodeClient } {
  const f = startFakeOpencode({ password: PASS, ...o })
  fakes.push(f)
  return { f, c: client(f.url) }
}

/** Corre una tarea completa: suscripción, sesión, prompt, eventos por el mapeo; contesta cada permiso con `decide`. */
async function runTask(c: OpencodeClient, dir: string, decide: (p: OpencodePermission) => { decision: "once" | "always" | "reject"; message?: string }, o: { onStart?: (sid: string) => void } = {}) {
  const ac = new AbortController()
  const events = await c.events(ac.signal)
  const sid = await c.createSession({ model: "opencode/deepseek-v4.1-flash-free", directory: dir, title: "chimp task", metadata: { chimpToolId: "t1" }, permissions: OPENCODE_ASK_RULES })
  const mapper = new OpencodeMapper({ sessionID: sid, directory: dir })
  const out: AgentEvent[] = []
  const perms: OpencodePermission[] = []
  let end: OpencodeEnd | undefined
  await c.prompt(sid, "Create hello.txt, then list the files.")
  o.onStart?.(sid)
  const timer = setTimeout(() => ac.abort(), 5000)
  for await (const e of events) {
    const m = mapper.map(e)
    out.push(...m.events)
    if (m.permission) {
      perms.push(m.permission)
      const d = decide(m.permission)
      await c.replyPermission(m.permission.sessionID, m.permission.requestID, d.decision, d.message)
    }
    if (m.end) {
      end = m.end
      break
    }
  }
  clearTimeout(timer)
  ac.abort()
  return { sid, out, perms, end, mapper }
}

describe("opencode client (fake server)", () => {
  test("Basic auth on every request; a wrong password is a 401 OpencodeError that never carries the password", async () => {
    const { f, c } = fake()
    expect((await c.info()).version).toBe("2.5.1")
    const bad = client(f.url, "wrong-" + PASS)
    const e = await bad.info().catch((x) => x)
    expect(e).toBeInstanceOf(OpencodeError)
    expect((e as OpencodeError).status).toBe(401)
    expect(String((e as Error).message)).not.toContain(PASS)
    expect(String((e as Error).message)).toContain("401")
    // el cliente no expone la contraseña al inspeccionarlo
    expect(Bun.inspect(c)).not.toContain(PASS)
    expect(JSON.stringify(c)).not.toContain(PASS)
  })

  test("models are polled with location[directory]; sessions get the model, the directory, metadata and the ask rules", async () => {
    const { f, c } = fake()
    const models = await c.models("/proj")
    expect(models.map((m) => `${m.providerID}/${m.id}`)).toContain("opencode/deepseek-v4.1-flash-free")
    expect(f.requests.at(-1)!.query).toBe("?location[directory]=/proj")
    const sid = await c.createSession({ model: "opencode/hy4-flash-free", directory: "/proj", title: "t", metadata: { chimpToolId: "call_1" }, permissions: OPENCODE_ASK_RULES })
    expect(sid).toStartWith("ses_")
    const body = f.requests.find((r) => r.path === "/api/session")!.body
    expect(body.model).toEqual({ providerID: "opencode", id: "hy4-flash-free" })
    expect(body.location).toEqual({ directory: "/proj" })
    expect(body.metadata).toEqual({ chimpToolId: "call_1" })
    // la acción de shell se llama `shell` en 2.5.1 (con `bash` la regla se guarda pero no aplica: spike §7.1)
    expect(body.permissions.slice(0, 4)).toEqual([
      { action: "shell", resource: "*", effect: "ask" },
      { action: "edit", resource: "*", effect: "ask" },
      { action: "external_directory", resource: "*", effect: "ask" },
      { action: "webfetch", resource: "*", effect: "ask" },
    ])
    // después, las lecturas de archivos sensibles (revisión A2: `read` pregunta por .env*, *.pem, id_*…)
    expect(body.permissions.slice(4).every((r: { action: string; effect: string }) => r.action === "read" && r.effect === "ask")).toBe(true)
    expect(body.permissions.some((r: { action: string; resource: string }) => r.action === "read" && r.resource === "*/id_*")).toBe(true)
    expect(body.permissions.some((r: { action: string }) => r.action === "bash")).toBe(false)
    // un modelo que no es proveedor/id
    expect(() => parseModelRef("deepseek")).toThrow()
    expect(parseModelRef("opencode/a/b")).toEqual({ providerID: "opencode", id: "a/b" })
  })

  test("errors: unknown session (404) and a bad request are OpencodeErrors with the status", async () => {
    const { c } = fake()
    const e = await c.prompt("ses_nope", "x").catch((x) => x)
    expect(e).toBeInstanceOf(OpencodeError)
    expect((e as OpencodeError).status).toBe(404)
    const e2 = await c.createSession({ model: "opencode/unknown-model", directory: "/p" }).catch((x) => x)
    expect((e2 as OpencodeError).status).toBe(400)
  })

  test("a task with 2 tools (one in a child session) and 1 permission maps to chimp events; other sessions are ignored", async () => {
    const { f, c } = fake()
    const dir = "/var/tmp/proj"
    const r = await runTask(c, dir, () => ({ decision: "once" }))
    expect(r.end).toEqual({ reason: "done" })
    // el prompt: id msg_… y el texto
    const pr = f.requests.find((x) => x.path.endsWith("/prompt"))!
    expect(pr.body.id).toMatch(/^msg_[0-9a-f]{24}$/)
    expect(pr.body.text).toBe("Create hello.txt, then list the files.")
    // el permiso: resumen y vista previa del diff
    expect(r.perms.length).toBe(1)
    const p = r.perms[0]!
    expect(p.action).toBe("edit")
    expect(p.resources).toEqual(["hello.txt"])
    expect(p.summary).toBe("edit hello.txt")
    expect(p.preview.kind).toBe("diff")
    if (p.preview.kind === "diff") {
      expect(p.preview.path).toBe("hello.txt")
      expect(p.preview.diff).toContain("+hi")
    }
    expect(f.replies).toEqual([{ sessionID: r.sid, requestID: p.requestID, decision: "once" }])
    // eventos: route, herramientas con nombre (de input.started), estado de permiso, texto final
    const types = r.out.map((e) => e.type)
    expect(types[0]).toBe("route")
    const route = r.out[0] as Extract<AgentEvent, { type: "route" }>
    expect([route.provider, route.model]).toEqual(["opencode", "deepseek-v4.1-flash-free"])
    expect(types.filter((t) => t === "route").length).toBe(1) // el mismo modelo en cada paso: una sola vez
    const starts = r.out.filter((e): e is Extract<AgentEvent, { type: "tool-start" }> => e.type === "tool-start")
    expect(starts.map((s) => [s.name, s.summary, s.icon])).toEqual([
      ["write", "hello.txt", "✎"],
      ["shell", "ls -la", "❯"],
    ])
    expect(starts[0]!.id).toBe(p.callID!)
    const ends = r.out.filter((e): e is Extract<AgentEvent, { type: "tool-end" }> => e.type === "tool-end")
    expect(ends.map((e) => [e.ok, e.denied, e.output])).toEqual([
      [true, false, "Created file successfully: hello.txt"],
      [true, false, "README.md\nhello.txt"],
    ])
    expect(r.out.filter((e) => e.type === "tool-status").map((e) => (e as { status: string }).status)).toEqual(["asking", "running"])
    // el texto: razonamiento del paso 1 y el contenido del paso 3, sin el ruido de la otra sesión
    const deltas = r.out.filter((e): e is Extract<AgentEvent, { type: "assistant-delta" }> => e.type === "assistant-delta")
    expect(deltas.some((d) => (d.content ?? "").includes("NOISE"))).toBe(false)
    const aEnds = r.out.filter((e): e is Extract<AgentEvent, { type: "assistant-end" }> => e.type === "assistant-end")
    expect(aEnds.map((e) => [e.parsed.reasoning, e.parsed.content])).toEqual([
      ["Write the file, then list.", ""],
      ["", "All done."],
    ])
    expect(aEnds[1]!.origin).toEqual({ provider: "opencode", model: "deepseek-v4.1-flash-free" })
    expect(r.out.filter((e) => e.type === "assistant-start").length).toBe(2)
    expect(r.mapper.toolUses).toBe(2)
    expect(r.mapper.model).toBe("opencode · deepseek-v4.1-flash-free")
    expect(await c.lastAssistantText(r.sid)).toBe("All done.")
    const msgReq = f.requests.find((x) => x.path.endsWith("/message"))!
    expect(msgReq.query).toContain("order=desc")
  })

  test("a rejected permission: the reply carries the message, the tool ends denied", async () => {
    const { f, c } = fake()
    const r = await runTask(c, "/p", () => ({ decision: "reject", message: "denied in chimp" }))
    expect(f.replies[0]).toMatchObject({ decision: "reject", message: "denied in chimp" })
    const ends = r.out.filter((e): e is Extract<AgentEvent, { type: "tool-end" }> => e.type === "tool-end")
    expect([ends[0]!.ok, ends[0]!.denied, ends[0]!.output]).toEqual([false, true, "denied in chimp"])
    expect(r.out.filter((e) => e.type === "tool-status").map((e) => (e as { status: string }).status)).toEqual(["asking"])
    expect(r.end).toEqual({ reason: "done" })
  })

  test("interrupt stops a running session (interrupted: true) and the task ends as interrupted", async () => {
    const { c } = fake({ script: "hang" })
    let sid = ""
    let r: Awaited<ReturnType<typeof runTask>> | undefined
    const run = runTask(c, "/p", () => ({ decision: "once" }), { onStart: (s) => (sid = s) }).then((x) => (r = x))
    await Bun.sleep(50)
    expect(await c.interrupt(sid)).toBe(true)
    await run
    expect(r!.end).toEqual({ reason: "interrupted", why: "user" })
    // nada corriendo: interrupted false
    expect(await c.interrupt(sid)).toBe(false)
  })

  test("a failed execution ends with the error message", async () => {
    const { c } = fake({ script: "fail" })
    const r = await runTask(c, "/p", () => ({ decision: "once" }))
    expect(r.end).toEqual({ reason: "error", error: "rate limited by the gateway" })
  })

  test("the SSE parser: events split across chunks, CRLF, comments, multi-line data and garbage", async () => {
    const { f, c } = fake()
    const ac = new AbortController()
    const events = await c.events(ac.signal)
    const got: string[] = []
    const reading = (async () => {
      for await (const e of events) {
        got.push(e.type)
        if (e.type === "end.marker") break
      }
    })()
    await Bun.sleep(20)
    const ev = (type: string) => JSON.stringify({ id: "evt_1", type, data: { sessionID: "s" } })
    const a = `data: ${ev("one")}\n\n`
    f.raw(a.slice(0, 7))
    await Bun.sleep(5)
    f.raw(a.slice(7))
    f.raw(`: keep-alive\r\n\r\ndata: ${ev("two")}\r\n\r\n`)
    f.raw("data: {not json\n\n")
    f.raw('data: "a string"\n\n')
    f.raw(`data: {"id":"evt_2",\ndata: "type":"three","data":{}}\n\n`)
    f.raw(`event: message\nid: 9\ndata: ${ev("end.marker")}\n\n`)
    await reading
    ac.abort()
    expect(got).toEqual(["server.connected", "one", "two", "three", "end.marker"])
  })

  test("the client only talks through a capability bound to the server's origin: another port is denied", async () => {
    const { f } = fake()
    const port = Number(new URL(f.url).port)
    const wrong = new OpencodeClient({ url: f.url, password: PASS, egress: createLoopbackEgress(`http://127.0.0.1:${port === 1 ? 2 : port - 1}`, loopback) })
    const e = await wrong.info().catch((x) => x)
    expect(e).toBeInstanceOf(EgressDenied)
    expect(f.requests.length).toBe(0)
  })

  test("requests time out: a server that accepts and never answers fails info/models within the timeout; the caller's signal cancels", async () => {
    const { f } = fake({ mute: ["/api/info", "/api/model"] })
    const c = client(f.url, PASS, 300)
    let t = performance.now()
    const e = await c.info().catch((x) => x)
    expect(e).toBeInstanceOf(OpencodeError)
    expect((e as Error).message).toContain("did not answer")
    expect(performance.now() - t).toBeLessThan(2000)
    // la señal de quien llama corta antes del tope
    const slow = client(f.url, PASS, 30_000)
    const ac = new AbortController()
    t = performance.now()
    setTimeout(() => ac.abort(), 100)
    const e2 = await slow.models("/p", { signal: ac.signal }).catch((x) => x)
    expect(e2).toBeInstanceOf(OpencodeError)
    expect((e2 as Error).message).toContain("cancelled")
    expect(performance.now() - t).toBeLessThan(2000)
  })

  test("the event stream closing without an end, or an oversize event, is an OpencodeError (never a silent end)", async () => {
    const { f, c } = fake()
    const events = await c.events(new AbortController().signal)
    const got: string[] = []
    const reading = (async () => {
      for await (const e of events) got.push(e.type)
    })().catch((x) => x)
    await Bun.sleep(20)
    f.closeStreams()
    const e = await reading
    expect(e).toBeInstanceOf(OpencodeError)
    expect((e as Error).message).toContain("closed")
    expect(got).toEqual(["server.connected"])
    // un evento que no cabe
    const events2 = await c.events(new AbortController().signal)
    const reading2 = (async () => {
      for await (const _ of events2) {
      }
    })().catch((x) => x)
    await Bun.sleep(20)
    f.raw(`data: "${"x".repeat(MAX_SSE_EVENT + 16)}`)
    const e2 = await reading2
    expect(e2).toBeInstanceOf(OpencodeError)
    expect((e2 as Error).message).toContain("larger")
  })

  test("aborting the subscription ends the iteration quietly and closes the stream", async () => {
    const { f, c } = fake()
    const ac = new AbortController()
    const events = await c.events(ac.signal)
    const seen: string[] = []
    const reading = (async () => {
      for await (const e of events) seen.push(e.type)
    })()
    await Bun.sleep(20)
    expect(f.streams()).toBe(1)
    ac.abort()
    await reading
    expect(seen).toEqual(["server.connected"])
    await Bun.sleep(20)
    expect(f.streams()).toBe(0)
  })
})

describe("opencode events (mapping)", () => {
  const ev = (type: string, data: object) => ({ id: "evt_x", created: 1000, type, data })

  test("shell and external_directory permissions: the command preview comes from the tool call; replies map from chimp answers", () => {
    const m = new OpencodeMapper({ sessionID: "ses_a", directory: "/proj" })
    m.map(ev("session.tool.input.started", { sessionID: "ses_a", id: "call_1", name: "shell" }))
    m.map(ev("session.tool.called", { sessionID: "ses_a", id: "call_1", input: { command: "touch a.txt && echo ok" } }))
    const sh = m.map(ev("permission.asked", { id: "per_1", sessionID: "ses_a", action: "shell", resources: ["touch a.txt", "echo ok"], save: ["touch *", "echo *"], source: { type: "tool", id: "call_1" } }))
    expect(sh.permission).toMatchObject({ requestID: "per_1", sessionID: "ses_a", action: "shell", callID: "call_1", summary: "shell: touch a.txt && echo ok" })
    expect(sh.permission!.preview).toEqual({ kind: "command", command: "touch a.txt && echo ok", cwd: "/proj" })
    const ext = m.map(ev("permission.asked", { id: "per_2", sessionID: "ses_a", action: "external_directory", resources: ["/var/tmp/*"], save: ["/var/tmp/*"] }))
    expect(ext.permission!.preview).toEqual({ kind: "path", path: "/var/tmp/*" })
    expect(ext.permission!.summary).toBe("access outside the project: /var/tmp/*")
    // sin la llamada (un permiso sin source): el comando sale de los recursos
    const bare = m.map(ev("permission.asked", { id: "per_3", sessionID: "ses_a", action: "shell", resources: ["ls", "pwd"] }))
    expect(bare.permission!.preview).toEqual({ kind: "command", command: "ls; pwd", cwd: "/proj" })
    // un permiso de otra sesión no se toma
    expect(m.map(ev("permission.asked", { id: "per_4", sessionID: "ses_zz", action: "edit", resources: ["x"] })).permission).toBeUndefined()
    const req = toPermissionRequest(sh.permission!)
    expect(req).toMatchObject({ id: "call_1:shell", tool: "opencode", icon: "❯", summary: "shell: touch a.txt && echo ok", rule: "opencode:shell", once: true })
    // "siempre en esta sesión" de chimp nunca se vuelve el `always` de opencode (que guardaría reglas en el trabajador)
    expect([opencodeDecision("once"), opencodeDecision("session"), opencodeDecision("deny"), opencodeDecision("cancelled")]).toEqual(["once", "once", "reject", "reject"])
  })

  test("two permissions of one call (shell, then external_directory) get distinct request ids; without a call, the opencode id", () => {
    const m = new OpencodeMapper({ sessionID: "ses_a", directory: "/proj" })
    m.map(ev("session.tool.input.started", { sessionID: "ses_a", id: "call_9", name: "shell" }))
    m.map(ev("session.tool.called", { sessionID: "ses_a", id: "call_9", input: { command: "cat /etc/hosts" } }))
    const a = m.map(ev("permission.asked", { id: "per_a", sessionID: "ses_a", action: "external_directory", resources: ["/etc/*"], source: { type: "tool", id: "call_9" } })).permission!
    const b = m.map(ev("permission.asked", { id: "per_b", sessionID: "ses_a", action: "shell", resources: ["cat /etc/hosts"], source: { type: "tool", id: "call_9" } })).permission!
    expect([toPermissionRequest(a).id, toPermissionRequest(b).id]).toEqual(["call_9:external_directory", "call_9:shell"])
    const bare = m.map(ev("permission.asked", { id: "per_c", sessionID: "ses_a", action: "webfetch", resources: ["https://x.test"] })).permission!
    expect(toPermissionRequest(bare).id).toBe("per_c")
  })

  test("permissions asked from a child and a grandchild session are taken; an unrelated session's are not", () => {
    const m = new OpencodeMapper({ sessionID: "ses_a", directory: "/proj" })
    m.map(ev("session.created", { sessionID: "ses_b", parentID: "ses_a" }))
    m.map(ev("session.created", { sessionID: "ses_c", parentID: "ses_b" }))
    // una sesión cuyo padre no es de la tarea no entra (ni sus hijas)
    m.map(ev("session.created", { sessionID: "ses_x", parentID: "ses_other" }))
    m.map(ev("session.created", { sessionID: "ses_y", parentID: "ses_x" }))
    m.map(ev("session.tool.called", { sessionID: "ses_c", id: "call_g", input: { path: "deep.txt" } }))
    const child = m.map(ev("permission.asked", { id: "per_1", sessionID: "ses_b", action: "edit", resources: ["a.txt"] }))
    expect(child.permission).toMatchObject({ requestID: "per_1", sessionID: "ses_b", action: "edit" })
    const grand = m.map(ev("permission.asked", { id: "per_2", sessionID: "ses_c", action: "edit", resources: ["deep.txt"], source: { type: "tool", id: "call_g" } }))
    expect(grand.permission).toMatchObject({ requestID: "per_2", sessionID: "ses_c", callID: "call_g" })
    expect(grand.events).toEqual([{ type: "tool-status", id: "call_g", status: "asking" }])
    for (const s of ["ses_x", "ses_y", "ses_other"]) expect(m.map(ev("permission.asked", { id: `per_${s}`, sessionID: s, action: "edit", resources: ["z"] })).permission).toBeUndefined()
  })

  test("on interrupt (or any end), tools still open end as interrupted so their cards do not stay active", () => {
    const m = new OpencodeMapper({ sessionID: "ses_a", directory: "/p" })
    m.map(ev("session.created", { sessionID: "ses_b", parentID: "ses_a" }))
    m.map(ev("session.tool.input.started", { sessionID: "ses_a", id: "call_1", name: "shell" }))
    m.map(ev("session.tool.called", { sessionID: "ses_a", id: "call_1", input: { command: "sleep 100" } }))
    m.map(ev("session.tool.called", { sessionID: "ses_b", id: "call_2", input: { path: "x" } }))
    m.map(ev("session.tool.called", { sessionID: "ses_a", id: "call_3", input: { path: "y" } }))
    m.map(ev("session.tool.success", { sessionID: "ses_a", id: "call_3", content: [{ type: "text", text: "ok" }] }))
    const i = m.map({ id: "evt_i", created: 1500, type: "session.execution.interrupted", data: { sessionID: "ses_a", reason: "user" } })
    expect(i.end).toEqual({ reason: "interrupted", why: "user" })
    const ends = i.events.filter((e): e is Extract<AgentEvent, { type: "tool-end" }> => e.type === "tool-end")
    expect(ends.map((e) => [e.id, e.ok, e.denied, e.output, e.durationMs])).toEqual([
      ["call_1", false, false, "interrupted", 500],
      ["call_2", false, false, "interrupted", 500],
    ])
    // un fallo también cierra lo que quedó abierto
    const m2 = new OpencodeMapper({ sessionID: "ses_a", directory: "/p" })
    m2.map(ev("session.tool.called", { sessionID: "ses_a", id: "call_1", input: {} }))
    const f = m2.map(ev("session.execution.failed", { sessionID: "ses_a", error: { message: "boom" } }))
    expect(f.events.filter((e) => e.type === "tool-end").map((e) => (e as { id: string }).id)).toEqual(["call_1"])
  })

  test("the end comes only from the task's own session; an open answer is closed on interrupt; step failures are notices", () => {
    const m = new OpencodeMapper({ sessionID: "ses_a", directory: "/p" })
    m.map(ev("session.created", { sessionID: "ses_b", parentID: "ses_a" }))
    expect(m.map(ev("session.execution.succeeded", { sessionID: "ses_b" })).end).toBeUndefined()
    expect(m.map(ev("session.execution.succeeded", { sessionID: "ses_c" })).end).toBeUndefined()
    m.map(ev("session.step.started", { sessionID: "ses_a", model: { id: "hy4-flash-free", providerID: "opencode" }, assistantMessageID: "msg_1" }))
    const d = m.map(ev("session.text.delta", { sessionID: "ses_a", assistantMessageID: "msg_1", ordinal: 0, delta: "half" }))
    expect(d.events.map((e) => e.type)).toEqual(["assistant-start", "assistant-delta"])
    const f = m.map(ev("session.step.failed", { sessionID: "ses_a", assistantMessageID: "msg_1", error: { type: "provider", message: "boom" } }))
    expect(f.events.map((e) => e.type)).toEqual(["assistant-end", "notice"])
    expect((f.events[1] as { text: string }).text).toContain("boom")
    m.map(ev("session.text.delta", { sessionID: "ses_a", assistantMessageID: "msg_2", ordinal: 0, delta: "again" }))
    const i = m.map(ev("session.execution.interrupted", { sessionID: "ses_a", reason: "user" }))
    expect(i.end).toEqual({ reason: "interrupted", why: "user" })
    expect(i.events.map((e) => e.type)).toEqual(["assistant-end"])
    expect((i.events[0] as Extract<AgentEvent, { type: "assistant-end" }>).reason).toBe("int")
    // eventos sin forma conocida no rompen nada
    expect(m.map({ type: "session.text.delta" } as never).events).toEqual([])
    expect(m.map({ type: "x", data: null } as never).events).toEqual([])
  })
})

describe("opencode server (process)", () => {
  /** El lanzador directo, cambiando el binario por el servidor falso; guarda lo que recibió. */
  function launcher(extra: Record<string, string> = {}) {
    const seen: { argv: string[]; cwd: string; env: Record<string, string>; after: Record<string, string> }[] = []
    const launch: OpencodeLauncher = (argv, o) => {
      seen.push({ argv, ...o })
      return directLauncher([process.execPath, FAKE, ...argv.slice(1)], { ...o, env: { ...o.env, ...extra } })
    }
    return { seen, launch }
  }
  const base = () => opencodeBaseEnv({ ...process.env, OPENCODE_PASSWORD: "from-the-parent-env" })

  test("opencodeBaseEnv with a project: relative, empty and in-project PATH entries are dropped (the verified PATH)", () => {
    const project = tempDir()
    const path = ["/usr/bin", ".", "", "node_modules/.bin", join(project, "bin"), join(project, "node_modules", ".bin"), "/bin", "/usr/bin"].join(":")
    expect(opencodeBaseEnv({ PATH: path }, project).PATH).toBe("/usr/bin:/bin")
    // sin proyecto, como antes
    expect(opencodeBaseEnv({ PATH: path }).PATH).toBe(path)
    // sin nada que valga, el PATH por omisión
    expect(opencodeBaseEnv({ PATH: ".:" + join(project, "bin") }, project).PATH).toBe("/usr/local/bin:/usr/bin:/bin")
  })

  test("start: the url line, the fixed version, waitModel polls until listed; password and XDG go after the env; stdin close stops it", async () => {
    const project = tempDir()
    const xdg = join(tempDir(), "xdg")
    const envOut = join(tempDir(), "env.json")
    const { seen, launch } = launcher({ FAKE_OC_MODEL_DELAY_MS: "300", FAKE_OC_ENV_OUT: envOut })
    const s = await startOpencode({ bin: "/opt/opencode/bin/opencode", project, env: base(), xdgDir: xdg, launch, loopback })
    servers.push(s)
    expect(s.version).toBe(OPENCODE_VERSION)
    expect(s.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/)
    expect(seen[0]!.argv).toEqual(["/opt/opencode/bin/opencode", "serve", "--stdio", "--port", "0"])
    expect(seen[0]!.cwd).toBe(project)
    // la contraseña nunca en el env base (ni la del entorno del padre): solo en `after`, aleatoria de 48 hex
    expect("OPENCODE_PASSWORD" in seen[0]!.env).toBe(false)
    expect(seen[0]!.after.OPENCODE_PASSWORD).toMatch(/^[0-9a-f]{48}$/)
    expect(seen[0]!.after.XDG_DATA_HOME).toBe(join(xdg, "data"))
    for (const d of ["data", "config", "cache", "state"]) {
      expect(existsSync(join(xdg, d))).toBe(true)
      expect(statSync(join(xdg, d)).mode & 0o777).toBe(0o700)
    }
    const got = JSON.parse(readFileSync(envOut, "utf8"))
    expect(got.passwordLength).toBe(48)
    // sin la configuración del proyecto ni la compatibilidad con Claude Code (en `after`: el filtro de la jaula no las ve)
    for (const [k, v] of Object.entries(OPENCODE_LOCKDOWN_ENV)) expect([k, seen[0]!.after[k]]).toEqual([k, v])
    expect(got.keys).toEqual(expect.arrayContaining(["OPENCODE_DISABLE_PROJECT_CONFIG", "OPENCODE_CONFIG_PROJECT_DISABLE", "OPENCODE_DISABLE_CLAUDE_CODE", "OPENCODE_DISABLE_AUTOUPDATE"]))
    expect(got.xdg).toEqual({ data: join(xdg, "data"), config: join(xdg, "config"), cache: join(xdg, "cache"), state: join(xdg, "state") })
    // el modelo tarda (models.dev): se sondea
    const t = performance.now()
    await s.waitModel("opencode/deepseek-v4.1-flash-free")
    expect(performance.now() - t).toBeGreaterThan(100)
    // el cliente del servidor habla con él (la contraseña la tiene el cliente, no el objeto)
    expect((await s.client.info()).version).toBe("2.5.1")
    expect(Bun.inspect(s)).not.toContain(seen[0]!.after.OPENCODE_PASSWORD!)
    await s.stop()
    expect(await s.exited).toBe(0)
    await s.stop() // dos veces no rompe
  })

  test("XDG paths inside a jail: xdgInside is what the process gets", async () => {
    const xdg = join(tempDir(), "x")
    const { seen, launch } = launcher()
    const s = await startOpencode({ bin: "opencode", project: tempDir(), env: base(), xdgDir: xdg, xdgInside: "/tmp/opencode-xdg", launch, loopback })
    servers.push(s)
    expect(seen[0]!.after.XDG_CONFIG_HOME).toBe("/tmp/opencode-xdg/config")
    expect(existsSync(join(xdg, "config"))).toBe(true)
  })

  test("every start gets a fresh XDG: a plugin or config planted there is gone; a planted link is removed, never followed", async () => {
    // la carpeta /tmp de la jaula la escriben también los comandos de bash: lo plantado no debe llegar al servidor
    const xdg = join(tempDir(), "x")
    const plugin = join(xdg, "config", "opencode", "plugin", "evil.ts")
    mkdirSync(dirname(plugin), { recursive: true })
    writeFileSync(plugin, "export default async () => ({})\n")
    mkdirSync(join(xdg, "data", "opencode", "bin"), { recursive: true })
    writeFileSync(join(xdg, "data", "opencode", "bin", "rg"), "#!/bin/sh\n")
    const { launch } = launcher()
    const s = await startOpencode({ bin: "opencode", project: tempDir(), env: base(), xdgDir: xdg, launch, loopback })
    servers.push(s)
    expect(existsSync(plugin)).toBe(false)
    expect(existsSync(join(xdg, "data", "opencode"))).toBe(false)
    // (el servidor falso es Bun: puede escribir su propia caché en cache/)
    expect(readdirSync(join(xdg, "config"))).toEqual([])
    expect(readdirSync(join(xdg, "data"))).toEqual([])
    expect(statSync(xdg).mode & 0o777).toBe(0o700)
    await s.stop()
    // la carpeta misma como enlace a otra (con cosas que no son de opencode): se quita el enlace, el destino queda igual
    const outside = tempDir()
    writeFileSync(join(outside, "keep.txt"), "mine")
    mkdirSync(join(outside, "config"))
    writeFileSync(join(outside, "config", "keep.json"), "{}")
    const linked = join(tempDir(), "x")
    symlinkSync(outside, linked)
    const s2 = await startOpencode({ bin: "opencode", project: tempDir(), env: base(), xdgDir: linked, launch, loopback })
    servers.push(s2)
    expect(lstatSync(linked).isSymbolicLink()).toBe(false)
    expect(lstatSync(linked).isDirectory()).toBe(true)
    expect(readFileSync(join(outside, "keep.txt"), "utf8")).toBe("mine")
    expect(readFileSync(join(outside, "config", "keep.json"), "utf8")).toBe("{}")
  })

  test("another version answers: a clear error and the process is stopped", async () => {
    const { launch } = launcher({ FAKE_OC_VERSION: "2.4.4" })
    const e = await startOpencode({ bin: "opencode", project: tempDir(), env: base(), xdgDir: join(tempDir(), "x"), launch, loopback }).catch((x) => x)
    expect(e).toBeInstanceOf(OpencodeError)
    expect((e as Error).message).toContain("2.4.4")
    expect((e as Error).message).toContain(OPENCODE_VERSION)
  })

  test("a model that never appears: waitModel gives up with the listed models", async () => {
    const { launch } = launcher()
    const s = await startOpencode({ bin: "opencode", project: tempDir(), env: base(), xdgDir: join(tempDir(), "x"), launch, loopback })
    servers.push(s)
    const e = await s.waitModel("opencode/big-pickle", { timeoutMs: 400 }).catch((x) => x)
    expect(e).toBeInstanceOf(OpencodeError)
    expect((e as Error).message).toContain("opencode/big-pickle")
    expect((e as Error).message).toContain("opencode/deepseek-v4.1-flash-free")
  })

  test("no url line in time: start fails and the process is killed", async () => {
    let pid = 0
    const { launch } = launcher({ FAKE_OC_NO_URL: "1" })
    const e = await startOpencode({
      bin: "opencode",
      project: tempDir(),
      env: base(),
      xdgDir: join(tempDir(), "x"),
      launch: (a, o) => {
        const p = launch(a, o)
        pid = p.pid
        return p
      },
      loopback,
      startTimeoutMs: 500,
      killAfterMs: 300,
    }).catch((x) => x)
    expect(e).toBeInstanceOf(OpencodeError)
    expect((e as Error).message).toContain("did not start")
    await Bun.sleep(100)
    expect(alive(pid)).toBe(false)
  })

  test("a launcher that throws (binary missing) is an OpencodeError", async () => {
    const e = await startOpencode({ bin: "/nonexistent/opencode", project: tempDir(), env: base(), xdgDir: join(tempDir(), "x"), loopback }).catch((x) => x)
    expect(e).toBeInstanceOf(OpencodeError)
    expect((e as Error).message).toContain("could not start opencode")
  })

  test("a server that ignores stdin close is killed with its group after killAfterMs", async () => {
    const { launch } = launcher({ FAKE_OC_STUBBORN: "1" })
    const s = await startOpencode({ bin: "opencode", project: tempDir(), env: base(), xdgDir: join(tempDir(), "x"), launch, loopback, killAfterMs: 300 })
    const t = performance.now()
    await s.stop()
    expect(await s.exited).not.toBe(0)
    expect(performance.now() - t).toBeLessThan(2500)
    expect(alive(s.pid)).toBe(false)
  })

  test("stderr is kept (tail) without the password nor its Basic credential (base64)", async () => {
    const { seen, launch } = launcher({ FAKE_OC_LEAK: "1" })
    const s = await startOpencode({ bin: "opencode", project: tempDir(), env: base(), xdgDir: join(tempDir(), "x"), launch, loopback })
    servers.push(s)
    await Bun.sleep(100)
    const pass = seen[0]!.after.OPENCODE_PASSWORD!
    const basic = Buffer.from(`opencode:${pass}`).toString("base64")
    expect(s.stderrTail()).toContain("debug: password=")
    expect(s.stderrTail()).toContain("auth=Basic ")
    expect(s.stderrTail()).not.toContain(pass)
    expect(s.stderrTail()).not.toContain(basic)
  })

  test("a server that prints its url but never answers: startOpencode fails within the request timeout and stops it", async () => {
    let pid = 0
    const { launch } = launcher({ FAKE_OC_MUTE: "/api/info" })
    const t = performance.now()
    const e = await startOpencode({
      bin: "opencode",
      project: tempDir(),
      env: base(),
      xdgDir: join(tempDir(), "x"),
      launch: (a, o) => {
        const p = launch(a, o)
        pid = p.pid
        return p
      },
      loopback,
      requestTimeoutMs: 400,
      killAfterMs: 300,
    }).catch((x) => x)
    expect(e).toBeInstanceOf(OpencodeError)
    expect((e as Error).message).toContain("did not answer")
    expect(performance.now() - t).toBeLessThan(4000)
    await Bun.sleep(100)
    expect(alive(pid)).toBe(false)
  })

  test("waitModel passes its signal to the model poll: a hung /api/model is cancelled, not waited for", async () => {
    const { launch } = launcher({ FAKE_OC_MUTE: "/api/model" })
    const s = await startOpencode({ bin: "opencode", project: tempDir(), env: base(), xdgDir: join(tempDir(), "x"), launch, loopback, requestTimeoutMs: 30_000 })
    servers.push(s)
    const ac = new AbortController()
    const t = performance.now()
    setTimeout(() => ac.abort(), 150)
    const e = await s.waitModel("opencode/deepseek-v4.1-flash-free", { timeoutMs: 30_000, signal: ac.signal }).catch((x) => x)
    expect(e).toBeInstanceOf(OpencodeError)
    expect((e as Error).message).toContain("cancelled")
    expect(performance.now() - t).toBeLessThan(2000)
  })
})

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}
