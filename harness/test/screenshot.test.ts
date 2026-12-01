import { afterEach, describe, expect, test } from "bun:test"
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { localPreamble } from "../scripts/prompt-budget"
import { LOCAL_PREAMBLE_MAX_CHARS } from "../src/agent/prompt"
import { findBrowser } from "../src/browser/launch"
import { serveFolder } from "../src/browser/static-server"
import { makeScreenshotTool } from "../src/tools/screenshot"
import { tempDir } from "./helpers"

const JPEG_1x1 = new Uint8Array([0xff, 0xd8, 0xff, 0xc0, 0, 17, 8, 0, 1, 0, 1, 3, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1, 0xff, 0xd9])
const stops: (() => void)[] = []
afterEach(() => {
  for (const s of stops.splice(0)) s()
})

describe("screenshot tool (fake browser)", () => {
  test("browser search order skips the project, /proc and /mnt", () => {
    const cwd = tempDir()
    const cache = tempDir()
    mkdirSync(join(cache, "browser", "chrome-headless-shell-linux64"), { recursive: true })
    writeFileSync(join(cache, "browser", "chrome-headless-shell-linux64", "chrome-headless-shell"), "")
    expect(findBrowser({ configured: null, env: { PATH: "" }, cacheDir: cache, cwd, allowWindows: false })).toBe(join(cache, "browser", "chrome-headless-shell-linux64", "chrome-headless-shell"))
    expect(findBrowser({ configured: join(cwd, "evil-chrome"), env: {}, cacheDir: tempDir(), cwd, allowWindows: false })).toBeNull()
    expect(findBrowser({ configured: "/mnt/c/Program Files/Google/Chrome/Application/chrome.exe", env: {}, cacheDir: tempDir(), cwd, allowWindows: false })).toBeNull()
  })

  test("the static server serves the folder read-only, without .git, .env or hidden files", async () => {
    const d = tempDir()
    writeFileSync(join(d, "index.html"), "<h1>hi</h1>")
    writeFileSync(join(d, ".env"), "SECRET=1")
    mkdirSync(join(d, ".git"))
    writeFileSync(join(d, ".git", "config"), "x")
    const s = serveFolder(d)
    stops.push(s.stop)
    expect(await (await fetch(`${s.url}/index.html`)).text()).toBe("<h1>hi</h1>")
    expect((await fetch(`${s.url}/.env`)).status).toBe(404)
    expect((await fetch(`${s.url}/.git/config`)).status).toBe(404)
    expect((await fetch(`${s.url}/../../etc/passwd`)).status).toBe(404)
    expect((await fetch(`${s.url}/index.html`, { method: "PUT", body: "x" })).status).toBe(405)
  })

  test("m2: sensitive names that do not start with a dot are not served either (credentials.json, *.pem, *secret*, id_*), also through a link", async () => {
    const d = tempDir()
    writeFileSync(join(d, "index.html"), "<h1>hi</h1>")
    writeFileSync(join(d, "app.css"), "body{}")
    for (const n of ["credentials.json", "server.PEM", "my-secret.txt", "id_ed25519", "tls.key"]) writeFileSync(join(d, n), "SECRET=1")
    mkdirSync(join(d, "secrets"))
    writeFileSync(join(d, "secrets", "page.html"), "x")
    symlinkSync(join(d, "credentials.json"), join(d, "data.json"))
    const s = serveFolder(d)
    stops.push(s.stop)
    for (const p of ["credentials.json", "server.PEM", "my-secret.txt", "id_ed25519", "tls.key", "secrets/page.html", "data.json", "CREDENTIALS.json"]) expect([p, (await fetch(`${s.url}/${p}`)).status]).toEqual([p, 404])
    expect((await fetch(`${s.url}/app.css`)).status).toBe(200)
    expect(await (await fetch(`${s.url}/`)).text()).toBe("<h1>hi</h1>")
  })

  test("report text without vision, images stored, both viewports by default, remote blocked at the local level", async () => {
    const d = tempDir()
    writeFileSync(join(d, "index.html"), "<img src='https://images.unsplash.com/x'>")
    const calls: { viewport: string; blockRemote: boolean }[] = []
    const tool = makeScreenshotTool({
      browser: async () => ({}) as never,
      level: () => "local",
      imagesDir: join(tempDir(), "img"),
      launchCapture: async (_b, o) => {
        calls.push({ viewport: o.viewport.name, blockRemote: o.blockRemote })
        return { jpeg: JPEG_1x1, report: { title: "Dogs", consoleErrors: ["TypeError: x is undefined"], failedRequests: [], brokenImages: ["https://images.unsplash.com/x"], overflowX: o.viewport.mobile, fontsNotLoaded: [], blockedRemote: ["https://images.unsplash.com/x"] } }
      },
    })
    const r = await tool.run({ path: "index.html" }, { cwd: d, signal: new AbortController().signal, maxOutputChars: 100000, bashTimeoutMs: 1000 })
    expect(calls).toEqual([{ viewport: "desktop", blockRemote: true }, { viewport: "mobile", blockRemote: true }])
    expect(r.output).toContain("Title: Dogs")
    expect(r.output).toContain("Broken images: https://images.unsplash.com/x")
    expect(r.output).toContain("Console errors: TypeError: x is undefined")
    expect(r.output).toContain("mobile: the page is wider than the screen (horizontal scroll)")
    expect(r.output).toContain("Remote requests blocked (local level): https://images.unsplash.com/x")
    expect(r.parts?.filter((p) => p.type === "image").length).toBe(2)
    expect((await tool.run({ url: "https://example.com/" }, { cwd: d, signal: new AbortController().signal, maxOutputChars: 1, bashTimeoutMs: 1 }).catch((e) => ({ output: String(e) }))).output).toContain("local level")
    // con navegador, screenshot entra al preámbulo local (spec §15.1) y la cota en caracteres de 1,500 tokens se cumple
    expect(localPreamble({ browser: true }).length).toBeLessThanOrEqual(LOCAL_PREAMBLE_MAX_CHARS)
    expect(localPreamble({ browser: true })).toContain('"name": "screenshot"')
    // con web.inLocal no cabe: queda solo para la nube (como en el controlador) y la cota se sigue cumpliendo
    expect(localPreamble({ browser: true, web: true })).not.toContain('"name": "screenshot"')
    expect(localPreamble({ browser: true, web: true }).length).toBeLessThanOrEqual(LOCAL_PREAMBLE_MAX_CHARS)
  })
})
