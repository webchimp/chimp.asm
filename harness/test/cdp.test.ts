import { afterEach, describe, expect, test } from "bun:test"
import { readdirSync, readlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import type { Subprocess } from "bun"
import { CdpClient, CdpError } from "../src/browser/cdp"
import { tempDir } from "./helpers"

// Un navegador de mentira que habla CDP como Chrome con --remote-debugging-pipe: lee comandos del descriptor 3 y escribe
// respuestas y eventos en el 4, mensajes JSON terminados en NUL. Termina cuando su descriptor 3 llega al final.
const FAKE = `
const fs = require("node:fs")
const out = (m) => fs.writeSync(4, JSON.stringify(m) + "\\0")
const dec = new TextDecoder()
let buf = ""
for await (const chunk of Bun.file(3).stream()) {
  buf += dec.decode(chunk, { stream: true })
  for (let i = buf.indexOf("\\0"); i >= 0; i = buf.indexOf("\\0")) {
    const m = JSON.parse(buf.slice(0, i))
    buf = buf.slice(i + 1)
    if (m.method === "Echo.add") out({ id: m.id, result: { sum: (m.params?.x ?? 0) + 1 }, ...(m.sessionId ? { sessionId: m.sessionId } : {}) })
    else if (m.method === "Page.navigate") {
      // el evento y la respuesta en una sola escritura: dos mensajes en el mismo trozo
      fs.writeSync(4, JSON.stringify({ method: "Page.loadEventFired", params: { timestamp: 1 }, sessionId: m.sessionId }) + "\\0" + JSON.stringify({ id: m.id, result: { frameId: "f" } }) + "\\0")
    } else if (m.method === "Big.shot") out({ id: m.id, result: { data: "A".repeat(5 * 1024 * 1024) } })
    else if (m.method === "Server.close") process.exit(0)
    else if (m.method === "Slow.never") {
      // sin respuesta: el cliente vence
    } else out({ id: m.id, error: { code: -32601, message: "'" + m.method + "' wasn't found" } })
  }
}
`

const procs: Subprocess[] = []
afterEach(async () => {
  for (const p of procs.splice(0)) {
    p.kill("SIGKILL")
    await p.exited
  }
})

function fakeBrowser(timeoutMs = 5000): { proc: Subprocess; client: CdpClient; fds: { write: number; read: number } } {
  const script = join(tempDir(), "fake-browser.js")
  writeFileSync(script, FAKE)
  const proc = Bun.spawn([process.execPath, script], { stdio: ["ignore", "ignore", "inherit", "pipe", "pipe"] })
  procs.push(proc)
  const fds = { write: proc.stdio[3] as number, read: proc.stdio[4] as number }
  return { proc, fds, client: CdpClient.overPipe(fds, { timeoutMs }) }
}

const link = (fd: number) => {
  try {
    return readlinkSync(`/proc/self/fd/${fd}`)
  } catch {
    return "closed"
  }
}

/** Los descriptores de este proceso que apuntan a alguno de `links` (socket:[inodo]). */
const holding = (links: string[]) => readdirSync("/proc/self/fd").filter((fd) => links.includes(link(Number(fd))))

describe("CDP client over the browser pipe (fds 3 and 4, NUL-delimited)", () => {
  test("requests by id, events, sessions, errors and timeouts", async () => {
    const { client: c } = fakeBrowser(300)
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

  test("refuses a missing pipe", () => {
    expect(() => CdpClient.overPipe({ write: -1, read: 4 })).toThrow("pipe")
    expect(() => CdpClient.overPipe({ write: 3, read: Number.NaN })).toThrow("pipe")
  })

  test("large messages (screenshots) arrive whole, and so do several in one chunk", async () => {
    const { client: c } = fakeBrowser()
    const r = await c.send<{ data: string }>("Big.shot")
    expect(r.data.length).toBe(5 * 1024 * 1024)
    const [a, b] = await Promise.all([c.send<{ sum: number }>("Echo.add", { x: 1 }), c.send<{ sum: number }>("Echo.add", { x: 2 })])
    expect([a.sum, b.sum]).toEqual([2, 3])
    c.close()
  })

  test("closing rejects every pending request, later sends fail, no unhandled rejections", async () => {
    const unhandled: unknown[] = []
    const h = (e: unknown) => unhandled.push(e)
    process.on("unhandledRejection", h)
    try {
      const { client: c } = fakeBrowser()
      const ab = Promise.allSettled([c.send("Slow.never"), c.send("Slow.never")])
      c.close()
      expect((await ab).map((r) => r.status)).toEqual(["rejected", "rejected"])
      await expect(c.send("Echo.add")).rejects.toThrow("closed")
      c.close() // idempotente
      // el navegador se va (cierra su lado del pipe)
      const { client: d } = fakeBrowser()
      const res = await Promise.allSettled([d.send("Slow.never"), d.send("Server.close")])
      expect(res.map((r) => r.status)).toEqual(["rejected", "rejected"])
      expect(String((res[0] as PromiseRejectedResult).reason)).toContain("connection closed")
      expect(d.closed).toBe(true)
      await Bun.sleep(20)
    } finally {
      process.off("unhandledRejection", h)
    }
    expect(unhandled).toEqual([])
  })

  test("close() closes both pipe ends: the browser reads end-of-file and no descriptor leaks", async () => {
    const { proc, client: c, fds } = fakeBrowser()
    await c.send("Echo.add")
    expect(link(fds.write)).toMatch(/^socket:|^pipe:/)
    expect(link(fds.read)).toMatch(/^socket:|^pipe:/)
    const before = [link(fds.write), link(fds.read)]
    c.close()
    // el navegador de mentira termina solo al ver el final de su descriptor 3
    expect(await Promise.race([proc.exited, Bun.sleep(3000).then(() => "still running")])).toBe(0)
    await Bun.sleep(20)
    // ni los números originales ni una copia (dup) siguen apuntando a esos extremos
    expect(holding(before)).toEqual([])
    // y cuando es el navegador el que se va, el cliente cierra los suyos
    const other = fakeBrowser()
    await other.client.send("Echo.add")
    const mine = [link(other.fds.write), link(other.fds.read)]
    expect(holding(mine).length).toBeGreaterThanOrEqual(2)
    await other.client.send("Server.close").catch(() => {})
    await other.proc.exited
    await Bun.sleep(50)
    expect(other.client.closed).toBe(true)
    expect(holding(mine)).toEqual([])
  })

  test("listeners can be removed, and a throwing listener does not break the others", async () => {
    const { client: c } = fakeBrowser()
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
