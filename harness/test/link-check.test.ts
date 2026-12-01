import { afterEach, describe, expect, test } from "bun:test"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import type { AgentEvent } from "../src/agent/events"
import { checkLinks, extractUrls, isBroken, LinkCheckGuard } from "../src/hooks/link-check"
import { createEgress } from "../src/net/egress"
import { makeAgent, reply } from "./agent-helpers"
import { tempDir } from "./helpers"

const servers: { stop(b?: boolean): void }[] = []
afterEach(() => {
  for (const s of servers.splice(0)) s.stop(true)
})

describe("link-check", () => {
  test("extraction: resource attributes, srcset, url(), @import, Markdown images, http imports; ignores data:, mailto:, anchors and templates", () => {
    const html = [
      '<link rel="stylesheet" href="css/site.css"><a href="https://ok.test/page">page links are not resources</a>',
      '<img src="https://images.unsplash.com/photo-123" srcset="a.jpg 1x, b.jpg 2x">',
      '<script src="/js/app.js"></script><img src="data:image/png;base64,xx"><a href="mailto:x@y">m</a>',
      '<img src="{{ hero }}"><img src="${x}"><source src="v.mp4"><link rel="icon" href="#frag">',
    ].join("\n")
    expect(extractUrls(html, ".html").map((u) => `${u.line}:${u.url}`)).toEqual(["1:css/site.css", "2:https://images.unsplash.com/photo-123", "2:a.jpg", "2:b.jpg", "3:/js/app.js", "4:v.mp4"])
    expect(extractUrls('@import "base.css";\n.hero { background: url("../img/h.jpg") }', ".css").map((u) => u.url)).toEqual(["base.css", "../img/h.jpg"])
    expect(extractUrls("![dog](img/dog.png) [link](x.md)", ".md").map((u) => u.url)).toEqual(["img/dog.png"])
    expect(extractUrls("import x from 'https://esm.sh/react'\nimport y from './y'", ".js").map((u) => u.url)).toEqual(["https://esm.sh/react"])
  })

  test("local files: relative to the file, absolute against the root, public/, static/ and assets/", async () => {
    const p = tempDir()
    mkdirSync(join(p, "public", "img"), { recursive: true })
    writeFileSync(join(p, "public", "img", "ok.png"), "x")
    mkdirSync(join(p, "site"))
    const text = '<img src="/img/ok.png"><img src="../site/missing.png"><img src="/img/nope.png">'
    const eg = createEgress({ level: () => "local", consent: async () => true, secretValues: () => [], webInLocal: false })
    const r = await checkLinks({ file: join(p, "site", "index.html"), text, project: p, level: "local", egress: eg, cache: new Map() })
    expect(r.problems.map((x) => [x.url, x.why])).toEqual([
      ["../site/missing.png", "local file that does not exist"],
      ["/img/nope.png", "local file that does not exist"],
    ])
  })

  test("remote: 200 ok, 404 broken, 403 unverifiable, HEAD 405 retried with GET Range, DNS failure broken, source.unsplash.com always flagged; nothing remote in local", async () => {
    const s = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        const u = new URL(req.url)
        if (u.pathname === "/ok") return new Response("")
        if (u.pathname === "/gone") return new Response("", { status: 404 })
        if (u.pathname === "/private") return new Response("", { status: 403 })
        if (u.pathname === "/nohead") return req.method === "HEAD" ? new Response("", { status: 405 }) : req.headers.get("range") === "bytes=0-0" ? new Response("x", { status: 206 }) : new Response("", { status: 500 })
        return new Response("", { status: 500 })
      },
    })
    servers.push(s)
    const base = `http://localhost:${s.port}`
    const eg = createEgress({ level: () => "any", consent: async () => true, secretValues: () => [], webInLocal: false, resolve: async (h) => (h === "nowhere.test" ? [] : ["93.184.216.34"]) })
    const text = [`<img src="${base}/ok">`, `<img src="${base}/gone">`, `<img src="${base}/private">`, `<img src="${base}/nohead">`, '<img src="https://nowhere.test/a.png">', '<img src="https://source.unsplash.com/random">'].join("\n")
    const r = await checkLinks({ file: "/p/i.html", text, project: "/p", level: "any", egress: eg, cache: new Map(), allowLoopback: true } as never)
    expect(r.problems.map((x) => [x.line, x.why])).toEqual([
      [2, "404"],
      [3, "not verifiable (403)"],
      [5, "the host does not resolve"],
      [6, "source.unsplash.com was retired"],
    ])
    const local = await checkLinks({ file: "/p/i.html", text, project: "/p", level: "local", egress: eg, cache: new Map() })
    expect(local.unverifiedLocal).toBe(6)
  })

  test("guard: two broken images are reported once with [hook link-check]; the same links again and a clean file add nothing; transient failures are not broken; Esc stops the checks", async () => {
    const bad = "https://images.unsplash.com/photo-0000000000000-deadbeef0000?w=800"
    const hits: string[] = []
    const ev: AgentEvent[] = []
    const eg = createEgress({
      level: () => "any",
      consent: async () => true,
      secretValues: () => [],
      webInLocal: false,
      resolve: async () => ["93.184.216.34"],
      fetchImpl: (async (u: string | URL | Request, init?: RequestInit) => {
        hits.push(`${init?.method} ${String(u)}`)
        return new Response(null, { status: String(u).includes("deadbeef") ? 404 : 200 })
      }) as typeof fetch,
    })
    const page = `<h1>Dogs</h1>\n<img src="img/dog.png">\n<img src="${bad}">\n<img src="https://images.unsplash.com/photo-1">\n`
    const r = await makeAgent({
      responses: [
        reply({ calls: [{ name: "write_file", arguments: { path: "index.html", content: page } }] }),
        reply({ calls: [{ name: "edit_file", arguments: { path: "index.html", old_string: "Dogs", new_string: "Dachshunds" } }] }),
        reply({ calls: [{ name: "write_file", arguments: { path: "clean.html", content: '<img src="ok.png">\n' } }] }),
        reply({ text: "done" }),
      ],
      setup: (d) => writeFileSync(join(d, "ok.png"), "x"),
      guards: (dir) => [
        new LinkCheckGuard({
          project: dir,
          cwd: dir,
          level: () => "any",
          egress: eg,
          emit: (e) => ev.push(e),
          read: (p) => {
            try {
              return readFileSync(p, "utf8")
            } catch {
              return null
            }
          },
        }),
      ],
    })
    await r.agent.send("make a dachshund site")
    const tools = r.agent.messages.filter((m) => m.role === "tool").map((m) => m.content)
    expect(tools).toHaveLength(3)
    expect(tools[0]).toEndWith(`\n\n[hook link-check]\nProblems with links in index.html:\n- line 2: img/dog.png → local file that does not exist\n- line 3: ${bad} → 404`)
    expect(tools[1]).not.toContain("[hook")
    expect(tools[2]).not.toContain("[hook")
    // cada URL remota se revisa una vez en la sesión (la rota: HEAD y luego GET de un byte)
    expect(hits.filter((h) => h.includes("deadbeef")).map((h) => h.split(" ")[0])).toEqual(["HEAD", "GET"])
    expect(hits.filter((h) => h.includes("photo-1"))).toHaveLength(1)
    expect(ev.filter((e) => e.type === "hook-end").map((e) => [(e as { name: string }).name, (e as { ok: boolean }).ok])).toEqual([
      ["link-check", false],
      ["link-check", true],
      ["link-check", true],
    ])
    await r.engine.quit()
    // lo pasajero no es "roto" (el guardián no lo dice): 5xx, 429, un error pasajero del DNS y el tiempo agotado; un
    // atributo enlazado (:src) o de carga diferida (data-src) no es una ruta
    const flaky = createEgress({
      level: () => "any",
      consent: async () => true,
      secretValues: () => [],
      webInLocal: false,
      resolve: async (h) => {
        if (h === "slowdns.test") throw Object.assign(new Error("temporary failure"), { code: "EAI_AGAIN" })
        return ["93.184.216.34"]
      },
      fetchImpl: (async (u: string | URL | Request, init?: RequestInit) => {
        if (String(u).includes("/hang")) return new Promise<Response>((_, reject) => init?.signal?.addEventListener("abort", () => reject(new Error("aborted"))))
        return new Response(null, { status: String(u).includes("/busy") ? 503 : 429 })
      }) as typeof fetch,
    })
    const t = ['<img src="https://a.test/busy">', '<img src="https://a.test/limit">', '<img src="https://slowdns.test/x.png">', '<img src="https://a.test/hang">', '<img :src="hero" data-src="lazy.png">'].join("\n")
    const f = await checkLinks({ file: "/p/i.vue", text: t, project: "/p", level: "any", egress: flaky, cache: new Map(), timeoutMs: 100 })
    expect(f.problems.map((x) => [x.line, x.why, isBroken(x.why)])).toEqual([
      [1, "not verifiable (503)", false],
      [2, "not verifiable (429)", false],
      [3, "not verifiable (DNS EAI_AGAIN)", false],
      [4, "not verifiable (no answer within 100 ms)", false],
    ])
    // Esc corta las revisiones enseguida y no guarda nada en la caché
    const ac = new AbortController()
    const cache = new Map<string, string | null>()
    const pending = checkLinks({ file: "/p/i.html", text: '<img src="https://a.test/hang">', project: "/p", level: "any", egress: flaky, cache, timeoutMs: 10_000, signal: ac.signal })
    setTimeout(() => ac.abort(), 20)
    const t0 = performance.now()
    expect((await pending).problems).toEqual([])
    expect(performance.now() - t0).toBeLessThan(2000)
    expect(cache.size).toBe(0)
  })
})
