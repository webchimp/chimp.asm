import { afterEach, describe, expect, test } from "bun:test"
import { assertLoopbackWs, CdpClient, CdpError } from "../src/browser/cdp"

const servers: { stop(b?: boolean): void }[] = []
afterEach(() => {
  for (const s of servers.splice(0)) s.stop(true)
})

function fakeCdp() {
  const s = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req, server) {
      return server.upgrade(req) ? undefined : new Response("no", { status: 400 })
    },
    websocket: {
      message(ws, raw) {
        const m = JSON.parse(String(raw)) as { id: number; method: string; params?: { x?: number }; sessionId?: string }
        if (m.method === "Echo.add") ws.send(JSON.stringify({ id: m.id, result: { sum: (m.params?.x ?? 0) + 1 }, ...(m.sessionId ? { sessionId: m.sessionId } : {}) }))
        else if (m.method === "Page.navigate") {
          ws.send(JSON.stringify({ method: "Page.loadEventFired", params: { timestamp: 1 }, sessionId: m.sessionId }))
          ws.send(JSON.stringify({ id: m.id, result: { frameId: "f" } }))
        } else if (m.method === "Big.shot") {
          ws.send(JSON.stringify({ id: m.id, result: { data: "A".repeat(5 * 1024 * 1024) } }))
        } else if (m.method === "Server.close") {
          ws.close()
        } else if (m.method === "Slow.never") {
          // sin respuesta: el cliente vence
        } else ws.send(JSON.stringify({ id: m.id, error: { code: -32601, message: `'${m.method}' wasn't found` } }))
      },
    },
  })
  servers.push(s)
  return `ws://127.0.0.1:${s.port}/devtools/browser/x`
}

const verdict = (u: string) => {
  try {
    assertLoopbackWs(u)
    return "ok"
  } catch {
    return "rejected"
  }
}

describe("CDP client", () => {
  test("requests by id, events, sessions, errors and timeouts", async () => {
    const c = await CdpClient.connect(fakeCdp(), { timeoutMs: 300 })
    expect(await c.send<{ sum: number }>("Echo.add", { x: 41 })).toEqual({ sum: 42 })
    const got: string[] = []
    c.on("Page.loadEventFired", (_p, sid) => got.push(String(sid)))
    await c.send("Page.navigate", { url: "http://127.0.0.1/" }, "S1")
    expect(got).toEqual(["S1"])
    await expect(c.send("Nope.x")).rejects.toBeInstanceOf(CdpError)
    await expect(c.send("Slow.never")).rejects.toThrow("timed out")
    c.close()
    expect(c.closed).toBe(true)
  })

  test("only loopback DevTools endpoints", () => {
    expect(assertLoopbackWs("ws://127.0.0.1:9222/devtools/browser/x").hostname).toBe("127.0.0.1")
    expect(assertLoopbackWs("ws://[::1]:9222/devtools/browser/x").hostname).toBe("[::1]")
    expect(assertLoopbackWs("ws://localhost:9222/devtools/browser/x").hostname).toBe("localhost")
    expect(() => assertLoopbackWs("ws://example.com:9222/x")).toThrow("loopback")
    expect(() => assertLoopbackWs("wss://127.0.0.1:9222/x")).toThrow()
  })

  test("rejects other schemes, hosts, userinfo and IPv4-mapped or look-alike addresses", () => {
    const bad = [
      "http://127.0.0.1:9222/x",
      "https://127.0.0.1/x",
      "file:///etc/passwd",
      "ws://user@127.0.0.1:9222/x",
      "ws://user:pw@127.0.0.1:9222/x",
      "ws://:pw@127.0.0.1:9222/x",
      "ws://127.0.0.1@evil.example/x",
      "ws://127.0.0.1.evil.example/x",
      "ws://evil.example#@127.0.0.1/x",
      "ws://localhost.evil.example/x",
      "ws://localhost./x",
      "ws://[::ffff:127.0.0.1]:9222/x",
      "ws://[::ffff:7f00:1]/x",
      "ws://[0:0:0:0:0:0:0:2]/x",
      "ws://0.0.0.0:9222/x",
      "ws://127.0.0.2:9222/x",
      "ws://10.0.0.5:9222/x",
      "ws://[::]/x",
      "not a url",
      "",
    ]
    for (const u of bad) expect([u, verdict(u)]).toEqual([u, "rejected"])
    expect(assertLoopbackWs("ws://[0:0:0:0:0:0:0:1]:1/x").hostname).toBe("[::1]")
  })

  test("connect refuses a non-loopback URL before opening anything, and fails cleanly when nobody listens", async () => {
    await expect(CdpClient.connect("ws://example.com:9222/x")).rejects.toThrow("loopback")
    const s = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("x") })
    const port = s.port
    s.stop(true)
    await expect(CdpClient.connect(`ws://127.0.0.1:${port}/x`, { timeoutMs: 2000 })).rejects.toThrow("cannot connect")
  })

  test("large messages (screenshots) arrive whole", async () => {
    const c = await CdpClient.connect(fakeCdp(), { timeoutMs: 5000 })
    const r = await c.send<{ data: string }>("Big.shot")
    expect(r.data.length).toBe(5 * 1024 * 1024)
    c.close()
  })

  test("closing rejects every pending request, later sends fail, no unhandled rejections", async () => {
    const unhandled: unknown[] = []
    const h = (e: unknown) => unhandled.push(e)
    process.on("unhandledRejection", h)
    try {
      const c = await CdpClient.connect(fakeCdp(), { timeoutMs: 5000 })
      const ab = Promise.allSettled([c.send("Slow.never"), c.send("Slow.never")])
      c.close()
      expect((await ab).map((r) => r.status)).toEqual(["rejected", "rejected"])
      await expect(c.send("Echo.add")).rejects.toThrow("closed")
      c.close() // idempotente
      // cierre iniciado por el servidor
      const d = await CdpClient.connect(fakeCdp(), { timeoutMs: 5000 })
      const pq = Promise.allSettled([d.send("Slow.never"), d.send("Server.close")])
      const res = await pq
      expect(res.map((r) => r.status)).toEqual(["rejected", "rejected"])
      expect(String((res[0] as PromiseRejectedResult).reason)).toContain("connection closed")
      expect(d.closed).toBe(true)
      await Bun.sleep(20)
    } finally {
      process.off("unhandledRejection", h)
    }
    expect(unhandled).toEqual([])
  })

  test("listeners can be removed, and a throwing listener does not break the others", async () => {
    const c = await CdpClient.connect(fakeCdp(), { timeoutMs: 1000 })
    const seen: string[] = []
    const off = c.on("Page.loadEventFired", () => seen.push("a"))
    c.on("Page.loadEventFired", () => {
      throw new Error("boom")
    })
    c.on("Page.loadEventFired", () => seen.push("b"))
    await c.send("Page.navigate", {}, "S")
    expect(seen).toEqual(["a", "b"])
    off()
    off()
    await c.send("Page.navigate", {}, "S")
    expect(seen).toEqual(["a", "b", "b"])
    expect(c.closed).toBe(false)
    c.close()
  })
})
