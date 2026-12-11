// screenshot con el navegador sin ventana real (spec SP5 §17): se salta si findBrowser no encuentra uno (browser.path no
// aplica aquí; CHIMP_BROWSER, ~/.cache/chimp/browser o el PATH); run-real.sh la corre y falla si se salta. Nunca usa la
// red: la página es local y lo remoto queda bloqueado (nivel local) o es una dirección privada negada (otro nivel).
// CHIMP_BROWSER_NO_SANDBOX=1: lanzar sin sandbox (browser.noSandbox). CHIMP_SHOT_OUT=<archivo>: copia ahí la captura de
// escritorio (para revisarla a ojo).
import { describe, expect, test } from "bun:test"
import { copyFileSync, existsSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { Browser, browserCacheDir, findBrowser, isWindowsBrowser } from "../src/browser/launch"
import { capture, VIEWPORTS } from "../src/browser/page"
import { serveFolder } from "../src/browser/static-server"
import { imageInfo } from "../src/images-info"
import { sessionMembers, sessionPorts } from "../src/tools/procs"
import { makeScreenshotTool } from "../src/tools/screenshot"
import { tempDir } from "./helpers"

const path = findBrowser({ configured: null, env: process.env, cacheDir: browserCacheDir(), cwd: process.cwd(), allowWindows: false })
const usable = path !== null && !isWindowsBrowser(path)
const noSandbox = process.env.CHIMP_BROWSER_NO_SANDBOX === "1"

const PAGE = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Real page</title></head>
<body style="margin:0;font-family:sans-serif">
<h1>Hello from chimp</h1>
<img src="nope.png" alt="missing">
<img src="https://example.com/x.png" alt="remote">
<div style="width:2000px;height:40px;background:#c33">wide</div>
<script>console.error("boom from the page")</script>
</body></html>`

describe("screenshot with a real headless browser", () => {
  test.skipIf(!usable)(`report finds a broken image, a console error and mobile overflow; remote blocked at local, private blocked elsewhere (${path ?? "no browser found"})`, async () => {
    const dir = tempDir()
    writeFileSync(join(dir, "index.html"), PAGE)
    writeFileSync(join(dir, "private.html"), `<!doctype html><title>Private</title><img src="http://10.255.255.1/x.png">`)
    const s = serveFolder(dir)
    const b = await Browser.launch({ path: path!, noSandbox })
    const pid = b.pid!
    const profile = b.profileDir!
    // lo que el navegador recibió de la red, en cualquier sesión: nada de example.com ni de 10.255.255.1
    const responses: string[] = []
    const offNet = b.cdp.on("Network.responseReceived", (p) => responses.push(String(p.response?.url ?? "")))
    try {
      const m = await capture(b, { url: `${s.url}/index.html`, viewport: VIEWPORTS.mobile, fullPage: false, waitMs: 0, blockRemote: true })
      expect(m.report.title).toBe("Real page")
      expect(m.report.brokenImages).toContain(`${s.url}/nope.png`)
      expect(m.report.consoleErrors.join("\n")).toContain("boom from the page")
      expect(m.report.overflowX).toBe(true)
      // bloqueada en Fetch.requestPaused (la lista solo se llena ahí) y nunca contestada por la red
      expect(m.report.blockedRemote).toEqual(["https://example.com/x.png"])
      expect(m.report.failedRequests.map((f) => f.url)).toContain(`${s.url}/nope.png`)
      expect(imageInfo(m.jpeg)).toMatchObject({ mime: "image/jpeg", width: 390, height: 844 })

      // escritorio, página completa: también desborda (2000 px > 1440) y la captura mide 1440 de ancho
      const d = await capture(b, { url: `${s.url}/index.html`, viewport: VIEWPORTS.desktop, fullPage: true, waitMs: 0, blockRemote: true })
      expect(d.report.overflowX).toBe(true)
      expect(imageInfo(d.jpeg)?.width).toBe(1440)

      // otro nivel: la página local puede pedir lo público, pero nunca una dirección privada (sin DNS: es literal)
      const p = await capture(b, {
        url: `${s.url}/private.html`,
        viewport: VIEWPORTS.desktop,
        fullPage: false,
        waitMs: 0,
        blockRemote: false,
        allowRequest: async (u) => new URL(u).hostname === "127.0.0.1",
      })
      expect(p.report.blockedPrivate).toEqual(["http://10.255.255.1/x.png"])

      // la herramienta completa: dos vistas, dos imágenes guardadas, el reporte de texto
      const imagesDir = join(tempDir(), "images")
      const tool = makeScreenshotTool({ browser: async () => b, level: () => "local", imagesDir })
      const r = await tool.run({ path: "index.html" }, { cwd: dir, signal: new AbortController().signal, maxOutputChars: 100_000, bashTimeoutMs: 1000 })
      expect(r.output).toContain("Title: Real page")
      // la herramienta sirve la carpeta con su propio servidor (otro puerto)
      expect(r.output).toMatch(/Broken images: http:\/\/127\.0\.0\.1:\d+\/nope\.png/)
      expect(r.output).toContain("Console errors: boom from the page")
      expect(r.output).toContain("mobile: the page is wider than the screen (horizontal scroll)")
      expect(r.output).toContain("Remote requests blocked (local level): https://example.com/x.png")
      const imgs = (r.parts ?? []).flatMap((x) => (x.type === "image" ? [x.ref] : []))
      expect(imgs.map((i) => [i.width, i.height])).toEqual([
        [1440, 900],
        [390, 844],
      ])
      if (process.env.CHIMP_SHOT_OUT) copyFileSync(imgs[0]!.path, process.env.CHIMP_SHOT_OUT)
      expect(responses.filter((u) => u.includes("example.com") || u.includes("10.255.255.1"))).toEqual([])
    } finally {
      offNet()
      s.stop()
      await b.close()
    }
    // cerrado: ni el grupo de procesos ni el perfil temporal quedan
    expect(existsSync(profile)).toBe(false)
    expect(() => process.kill(-pid, 0)).toThrow()
  })

  test.skipIf(!usable)("CDP goes over the pipe: --remote-debugging-pipe, no debugging port, nothing of the browser listens on TCP", async () => {
    const b = await Browser.launch({ path: path!, noSandbox })
    try {
      const argv = readFileSync(`/proc/${b.pid}/cmdline`, "utf8").split("\0")
      expect(argv).toContain("--remote-debugging-pipe")
      expect(argv.filter((a) => a.startsWith("--remote-debugging-port") || a.startsWith("--remote-debugging-address"))).toEqual([])
      expect(existsSync(join(b.profileDir!, "DevToolsActivePort"))).toBe(false)
      // una página cargada (el navegador ya hizo todo lo que hace al arrancar) y ningún proceso suyo escucha un puerto
      const dir = tempDir()
      writeFileSync(join(dir, "index.html"), "<!doctype html><title>Pipe</title><h1>pipe</h1>")
      const s = serveFolder(dir)
      try {
        const m = await capture(b, { url: `${s.url}/index.html`, viewport: VIEWPORTS.desktop, fullPage: false, waitMs: 0, blockRemote: true })
        expect(m.report.title).toBe("Pipe")
      } finally {
        s.stop()
      }
      expect(sessionMembers(b.pid!).length).toBeGreaterThan(1)
      expect(sessionPorts(b.pid!)).toEqual([])
    } finally {
      await b.close()
    }
  })
})
