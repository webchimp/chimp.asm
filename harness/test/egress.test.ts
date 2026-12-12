import { afterEach, describe, expect, spyOn, test } from "bun:test"
import { createEgress, createLoopbackEgress, EgressDenied, MAX_REDIRECTS, redactHeaders, type EgressContext, type LoopbackContext } from "../src/net/egress"
import { checkPublicUrl, isLoopbackHost, isPrivateAddress, parseIPv4, parseIPv6 } from "../src/net/url-safety"
import { redactProviderKeys, redactSecrets } from "../src/secrets"

const calls: { url: string; body?: string; headers: Record<string, string>; method?: string; redirect?: string }[] = []
const fakeFetch = (async (url: string | URL, init?: RequestInit) => {
  calls.push({ url: String(url), body: init?.body as string | undefined, headers: Object.fromEntries(new Headers(init?.headers)) })
  return new Response("ok")
}) as typeof fetch
afterEach(() => {
  calls.length = 0
})

const ctx = (o: Partial<EgressContext> & { lvl?: "local" | "no-train" | "any" } = {}): EgressContext => ({
  level: () => o.lvl ?? "any",
  consent: o.consent ?? (async () => true),
  secretValues: o.secretValues ?? (() => []),
  webInLocal: o.webInLocal ?? false,
  resolve: o.resolve ?? (async () => ["93.184.216.34"]),
  fetchImpl: fakeFetch,
  log: o.log,
})
const or = { id: "openrouter", host: "openrouter.ai", dataPolicy: "trains" as const }
const denied = async (p: Promise<unknown>) => {
  try {
    await p
  } catch (e) {
    expect(e).toBeInstanceOf(EgressDenied)
    return (e as EgressDenied).reason
  }
  throw new Error("not denied")
}

describe("egress", () => {
  test("llm: the host must be the provider's; https only; no credentials in the URL", async () => {
    const eg = createEgress(ctx())
    await eg({ url: "https://openrouter.ai/api/v1/chat/completions", init: { method: "POST", body: "{}" }, provider: or }, "llm")
    expect(calls.length).toBe(1)
    expect(await denied(eg({ url: "https://evil.example/v1", provider: or }, "llm"))).toContain("host")
    expect(await denied(eg({ url: "http://openrouter.ai/x", provider: { ...or } }, "llm"))).toContain("https")
    expect(await denied(eg({ url: "https://u:p@openrouter.ai/x", provider: or }, "llm"))).toContain("credentials")
    expect(calls.length).toBe(1)
  })

  test("privacy and consent decide before the connection", async () => {
    expect(await denied(createEgress(ctx({ lvl: "local" }))({ url: "https://openrouter.ai/x", provider: or }, "llm"))).toContain("local")
    expect(await denied(createEgress(ctx({ lvl: "no-train" }))({ url: "https://openrouter.ai/x", provider: or }, "llm"))).toContain("no-train")
    expect(await denied(createEgress(ctx({ consent: async () => false }))({ url: "https://openrouter.ai/x", provider: or }, "llm"))).toContain(`no consent for ${or.id} (use /privacy consent ${or.id} on`)
    expect(await denied(createEgress(ctx({ lvl: "local" }))({ url: "https://openrouter.ai/api/v1/models", provider: or }, "catalog"))).toContain("local")
    expect(calls.length).toBe(0)
  })

  test("secrets in llm bodies are redacted; the log never has the Authorization value", async () => {
    const lines: string[] = []
    const key = "sk-or-v1-" + "a1".repeat(32)
    const eg = createEgress(ctx({ secretValues: () => [key], log: (l) => lines.push(l) }))
    await eg({ url: "https://openrouter.ai/x", init: { method: "POST", body: JSON.stringify({ messages: [{ content: `my key is ${key} and nvapi-${"b".repeat(40)}` }] }), headers: { Authorization: `Bearer ${key}` } }, provider: or }, "llm")
    expect(calls[0]!.body).not.toContain(key)
    expect(calls[0]!.body).toContain("[REDACTED:loaded-key]")
    expect(calls[0]!.body).toContain("[REDACTED:nvidia]")
    expect(calls[0]!.headers.authorization).toBe(`Bearer ${key}`)
    expect(lines.join("\n")).not.toContain(key)
    expect(lines.join("\n")).toContain("[REDACTED]")
  })

  test("llm requests carry X-Chimp-Depth: 1 (chimp serve-api refuses them: no loop through a custom provider); catalog and the web do not", async () => {
    const eg = createEgress(ctx())
    await eg({ url: "https://openrouter.ai/api/v1/chat/completions", init: { method: "POST", body: "{}", headers: { "x-chimp-depth": "0" } }, provider: or }, "llm")
    await eg({ url: "https://openrouter.ai/api/v1/models", provider: or }, "catalog")
    await eg({ url: "https://example.com/" }, "web_fetch")
    expect(calls.map((c) => c.headers["x-chimp-depth"] ?? "-")).toEqual(["1", "-", "-"])
  })

  test("web: never in local (unless web.inLocal); private and metadata addresses are refused", async () => {
    expect(await denied(createEgress(ctx({ lvl: "local" }))({ url: "https://example.com/" }, "web_fetch"))).toContain("local")
    await createEgress(ctx({ lvl: "local", webInLocal: true }))({ url: "https://example.com/" }, "web_fetch")
    expect(await denied(createEgress(ctx({ resolve: async () => ["10.0.0.5"] }))({ url: "https://intranet.example/" }, "link_check"))).toContain("private")
    expect(await denied(createEgress(ctx())({ url: "http://169.254.169.254/latest/meta-data" }, "web_fetch"))).toContain("private")
    expect(await denied(createEgress(ctx())({ url: "http://localhost:8000/" }, "web_fetch"))).toContain("localhost")
    await createEgress(ctx())({ url: "http://localhost:8000/", allowLoopback: true }, "web_fetch")
    expect(calls.length).toBe(2)
  })

  test("private address table", () => {
    for (const ip of ["10.1.2.3", "127.0.0.1", "169.254.169.254", "172.16.0.1", "192.168.1.1", "100.64.0.1", "0.0.0.0", "::1", "fd00::1", "fe80::1", "::ffff:10.0.0.1", "224.0.0.1"]) expect([ip, isPrivateAddress(ip)]).toEqual([ip, true])
    for (const ip of ["93.184.216.34", "8.8.8.8", "2606:4700::1111", "172.32.0.1"]) expect([ip, isPrivateAddress(ip)]).toEqual([ip, false])
  })

  test("the real global fetch is only reached through egress", async () => {
    const spy = spyOn(globalThis, "fetch").mockImplementation((async () => new Response("x")) as never)
    const eg = createEgress({ ...ctx(), fetchImpl: undefined })
    await eg({ url: "https://openrouter.ai/x", provider: or }, "llm")
    expect(spy).toHaveBeenCalledTimes(1)
    spy.mockRestore()
  })
})

/** Un fetch falso con guion: cada llamada se anota y la respuesta sale de `route`. */
function scripted(route: (url: URL, init: RequestInit | undefined, n: number) => Response) {
  return (async (url: string | URL, init?: RequestInit) => {
    const u = new URL(String(url))
    calls.push({ url: u.toString(), body: init?.body as string | undefined, headers: Object.fromEntries(new Headers(init?.headers)), method: init?.method, redirect: init?.redirect })
    return route(u, init, calls.length)
  }) as typeof fetch
}
const redirect = (to: string, status = 302) => new Response(null, { status, headers: { location: to } })

describe("egress: addresses in every form (SSRF)", () => {
  test("more private, reserved and embedded addresses; public ones with an embedded public IPv4 pass", () => {
    const priv = [
      "0x7f.1", "2130706433", "0177.0.0.1", "127.1", "0x0a000001", "10.0.0.1.", "[::1]", "::", "0:0:0:0:0:0:0:1", "::ffff:7f00:1", "::ffff:169.254.169.254",
      "::ffff:0:10.0.0.1", "64:ff9b::a00:1", "64:ff9b::192.168.0.1", "64:ff9b:1::1", "2002:a00:1::", "2002:7f00:1::1", "2001:0:4136:e378::1", "2001:db8::1",
      "3fff::1", "fe80::1%eth0", "fec0::1", "fc00::1", "ff02::1", "100::1", "::10.0.0.1", "255.255.255.255", "240.0.0.1", "198.18.0.1", "192.0.2.1",
      "198.51.100.7", "203.0.113.5", "192.0.0.8", "192.88.99.1", "100.127.255.255", "not-an-ip", "",
    ]
    for (const ip of priv) expect([ip, isPrivateAddress(ip)]).toEqual([ip, true])
    for (const ip of ["1.1.1.1", "::ffff:8.8.8.8", "64:ff9b::808:808", "2002:808:808::1", "2a00:1450:4001::1", "100.128.0.1", "172.15.255.255", "192.0.3.1", "[2606:4700::1111]"])
      expect([ip, isPrivateAddress(ip)]).toEqual([ip, false])
  })

  test("the parsers: inet_aton forms of IPv4, IPv6 with :: and a dotted tail; garbage is null", () => {
    expect(parseIPv4("127.1")).toEqual([127, 0, 0, 1])
    expect(parseIPv4("0x7f.0.0.1")).toEqual([127, 0, 0, 1])
    expect(parseIPv4("017700000001")).toEqual([127, 0, 0, 1])
    expect(parseIPv4("3232235777")).toEqual([192, 168, 1, 1])
    for (const s of ["256.0.0.1", "1.2.3.4.5", "08.0.0.1", "4294967296", "example.com", "1..2", "0x1g"]) expect([s, parseIPv4(s)]).toEqual([s, null])
    expect(parseIPv6("::ffff:1.2.3.4")).toEqual([0, 0, 0, 0, 0, 0xffff, 0x102, 0x304])
    expect(parseIPv6("[FE80::1%25eth0]")).toEqual([0xfe80, 0, 0, 0, 0, 0, 0, 1])
    for (const s of ["1::2::3", "1:2:3:4:5:6:7:8:9", "12345::", "1.2.3.4::", "::1.2.3", "1:2:3:4:5:6:7:8::"]) expect([s, parseIPv6(s)]).toEqual([s, null])
    expect(isLoopbackHost("LOCALHOST.")).toBe(true)
    expect(isLoopbackHost("dev.localhost")).toBe(true)
    expect(isLoopbackHost("0x7f.1")).toBe(true)
    expect(isLoopbackHost("[::ffff:127.0.0.2]")).toBe(true)
    expect(isLoopbackHost("localhost.example.com")).toBe(false)
    expect(isLoopbackHost("0.0.0.0")).toBe(false)
  })

  test("URLs with decimal, octal and hex hosts, trailing dots and metadata names are refused before fetch", async () => {
    const eg = createEgress(ctx())
    for (const u of ["http://2130706433/", "http://0x7f.1/", "http://0177.0.0.1:8080/", "http://localhost./", "http://[::1]/", "http://[::ffff:127.0.0.1]/"])
      expect([u, await denied(eg({ url: u }, "web_fetch"))]).toEqual([u, expect.stringContaining("localhost")])
    for (const u of ["http://[::ffff:169.254.169.254]/", "http://[64:ff9b::a9fe:a9fe]/", "http://[2002:a9fe:a9fe::]/", "http://0.0.0.0/", "http://0/", "http://[::]/", "http://[fe80::1]/"])
      expect([u, await denied(eg({ url: u, allowLoopback: true }, "web_fetch"))]).toEqual([u, expect.stringContaining("private")])
    for (const u of ["http://metadata.google.internal/computeMetadata/v1/", "http://METADATA.google.internal./", "http://metadata.goog/"])
      expect([u, await denied(eg({ url: u }, "web_fetch"))]).toEqual([u, expect.stringContaining("metadata")])
    expect(calls.length).toBe(0)
  })

  test("every resolved address must be public; a name that does not resolve is refused", async () => {
    expect(await denied(createEgress(ctx({ resolve: async () => ["93.184.216.34", "::ffff:10.0.0.1"] }))({ url: "https://mixed.example/" }, "web_fetch"))).toContain("private")
    expect(await denied(createEgress(ctx({ resolve: async () => ["fd12::1"] }))({ url: "https://v6.example/" }, "web_fetch"))).toContain("private")
    expect(await denied(createEgress(ctx({ resolve: async () => { throw new Error("ENOTFOUND") } }))({ url: "https://nope.example/" }, "link_check"))).toContain("cannot resolve")
    expect(await denied(createEgress(ctx({ resolve: async () => [] }))({ url: "https://empty.example/" }, "link_check"))).toContain("cannot resolve")
    // *.localhost con permiso: lo resuelve el sistema; solo pasa si todas sus direcciones son loopback
    expect(await denied(createEgress(ctx())({ url: "http://evil.localhost/", allowLoopback: true }, "web_fetch"))).toContain("this machine")
    await createEgress(ctx({ resolve: async () => ["127.0.0.1", "::1"] }))({ url: "http://app.localhost:3000/", allowLoopback: true }, "web_fetch")
    expect(calls.length).toBe(1)
    await checkPublicUrl(new URL("https://example.com/"), { resolve: async () => ["2606:4700::1111"] })
  })

  test("only http(s) for the web; llm over plain http only to localhost or a loopback literal", async () => {
    const eg = createEgress(ctx())
    for (const u of ["ftp://example.com/x", "file:///etc/passwd", "data:text/plain,hi", "ws://example.com/"]) expect(await denied(eg({ url: u }, "web_fetch"))).toContain("https")
    expect(await denied(eg({ url: "not a url" }, "web_fetch"))).toContain("invalid")
    await eg({ url: "http://example.com/" }, "link_check")
    const ollama = { id: "ollama", host: "localhost:11434", dataPolicy: "local" as const }
    await eg({ url: "http://localhost:11434/v1/chat/completions", init: { method: "POST", body: "{}" }, provider: ollama }, "llm")
    await eg({ url: "http://127.0.0.1:11434/v1/models", provider: { ...ollama, host: "127.0.0.1:11434" } }, "catalog")
    expect(await denied(eg({ url: "http://dev.localhost:11434/v1/models", provider: { ...ollama, host: "dev.localhost:11434" } }, "catalog"))).toContain("https")
    expect(await denied(eg({ url: "https://openrouter.ai/x" }, "llm"))).toContain("provider")
    expect(await denied(eg({ url: "https://openrouter.ai/x", provider: or }, "nope" as never))).toContain("purpose")
    expect(calls.length).toBe(3)
  })

  test("Bun-only fetch options that bypass the checks are refused (unix socket, proxy, tls)", async () => {
    const eg = createEgress(ctx())
    for (const [k, v] of [["unix", "/var/run/docker.sock"], ["proxy", "http://10.0.0.1:3128"], ["tls", { rejectUnauthorized: false }]] as const) {
      expect(await denied(eg({ url: "https://example.com/", init: { [k]: v } as RequestInit }, "web_fetch"))).toContain(k)
      expect(await denied(eg({ url: "https://openrouter.ai/x", init: { [k]: v } as RequestInit, provider: or }, "llm"))).toContain(k)
    }
    expect(calls.length).toBe(0)
  })

  test("a web request never carries a loaded key; llm bodies must be text; the response is returned untouched", async () => {
    const key = "nvapi-" + "c3".repeat(30)
    const eg = createEgress(ctx({ secretValues: () => [key] }))
    expect(await denied(eg({ url: `https://example.com/?q=${key}` }, "web_fetch"))).toContain("key")
    expect(await denied(eg({ url: "https://example.com/", init: { headers: { "x-thing": key } } }, "link_check"))).toContain("key")
    expect(await denied(eg({ url: "https://openrouter.ai/x", init: { method: "POST", body: new TextEncoder().encode(key) }, provider: or }, "llm"))).toContain("text")
    expect(calls.length).toBe(0)
    const body = `{"choices":[{"message":{"content":"the key ${key} is in the file"}}]}`
    const res = new Response(body)
    const same = createEgress({ ...ctx({ secretValues: () => [key] }), fetchImpl: (async () => res) as unknown as typeof fetch })
    const got = await same({ url: "https://openrouter.ai/x", init: { method: "POST", body: "{}" }, provider: or }, "llm")
    expect(got).toBe(res)
    expect(await got.text()).toBe(body)
  })
})

describe("egress: redirects and logs", () => {
  test("llm and catalog never follow redirects; web hops are manual", async () => {
    const eg = createEgress({ ...ctx(), fetchImpl: scripted(() => new Response("ok")) })
    await eg({ url: "https://openrouter.ai/x", provider: or }, "llm")
    await eg({ url: "https://openrouter.ai/api/v1/models", provider: or }, "catalog")
    await eg({ url: "https://example.com/" }, "web_fetch")
    expect(calls.map((c) => c.redirect)).toEqual(["error", "error", "manual"])
  })

  test("each hop is revalidated: a redirect to a private address or to localhost (from a public site) is refused", async () => {
    const hosts: Record<string, string[]> = { "public.example": ["93.184.216.34"], "inside.example": ["10.0.0.7"] }
    const resolve = async (h: string) => hosts[h] ?? ["93.184.216.34"]
    const route = (u: URL) => {
      if (u.pathname === "/to-private") return redirect("http://inside.example/admin")
      if (u.pathname === "/to-meta") return redirect("http://169.254.169.254/latest/meta-data/", 301)
      if (u.pathname === "/to-local") return redirect("http://127.0.0.1:9000/")
      if (u.pathname === "/to-ftp") return redirect("ftp://public.example/x")
      if (u.pathname === "/to-creds") return redirect("https://user:pw@public.example/")
      if (u.pathname === "/bad") return redirect("http://[zz/")
      return new Response("final")
    }
    const eg = createEgress({ ...ctx({ resolve }), fetchImpl: scripted(route) })
    expect(await denied(eg({ url: "https://public.example/to-private" }, "web_fetch"))).toContain("private")
    expect(await denied(eg({ url: "https://public.example/to-meta" }, "link_check"))).toContain("private")
    // allowLoopback lo da el permiso de localhost, pero la cadena empezó en un sitio público
    expect(await denied(eg({ url: "https://public.example/to-local", allowLoopback: true }, "web_fetch"))).toContain("localhost")
    expect(await denied(eg({ url: "https://public.example/to-ftp" }, "web_fetch"))).toContain("https")
    expect(await denied(eg({ url: "https://public.example/to-creds" }, "web_fetch"))).toContain("credentials")
    expect(await denied(eg({ url: "https://public.example/bad" }, "web_fetch"))).toContain("location")
    expect(calls.length).toBe(6)
    // la respuesta final llega a quien llama (nunca el 3xx)
    const ok = await createEgress({ ...ctx({ resolve }), fetchImpl: scripted((u) => (u.pathname === "/a" ? redirect("/b", 308) : new Response("final"))) })({ url: "https://public.example/a" }, "web_fetch")
    expect([ok.status, await ok.text()]).toEqual([200, "final"])
  })

  test(`at most ${MAX_REDIRECTS} redirects`, async () => {
    const eg = createEgress({ ...ctx(), fetchImpl: scripted((u) => redirect(`/r${Number(u.pathname.slice(2) || 0) + 1}`)) })
    expect(await denied(eg({ url: "https://example.com/r0" }, "web_fetch"))).toContain("too many redirects")
    expect(calls.length).toBe(MAX_REDIRECTS + 1)
    calls.length = 0
    const five = createEgress({ ...ctx(), fetchImpl: scripted((u) => (u.pathname === `/r${MAX_REDIRECTS}` ? new Response("done") : redirect(`/r${Number(u.pathname.slice(2)) + 1}`))) })
    expect(await (await five({ url: "https://example.com/r0" }, "web_fetch")).text()).toBe("done")
  })

  test("sensitive headers never go to another origin; 303 and POST-301/302 become a GET without a body", async () => {
    const route = (u: URL) => {
      if (u.host === "a.example" && u.pathname === "/same") return redirect("/next", 307)
      if (u.host === "a.example" && u.pathname === "/cross") return redirect("https://b.example/landing", 307)
      if (u.pathname === "/see-other") return redirect("https://a.example/done", 303)
      if (u.pathname === "/post-302") return redirect("https://a.example/done", 302)
      return new Response("ok")
    }
    const eg = createEgress({ ...ctx(), fetchImpl: scripted(route) })
    const headers = { authorization: "Bearer t0ken-for-the-test-1234", cookie: "s=1", "x-api-key": "k", "user-agent": "chimp" }
    await eg({ url: "https://a.example/same", init: { headers } }, "web_fetch")
    expect(calls[1]!.headers).toEqual(headers)
    calls.length = 0
    await eg({ url: "https://a.example/cross", init: { headers } }, "web_fetch")
    expect(calls[0]!.headers.authorization).toBeDefined()
    expect(calls[1]!.url).toBe("https://b.example/landing")
    expect(calls[1]!.headers).toEqual({ "user-agent": "chimp" })
    calls.length = 0
    await eg({ url: "https://a.example/see-other", init: { method: "PUT", body: "x", headers: { "content-type": "text/plain" } } }, "web_fetch")
    expect([calls[1]!.method, calls[1]!.body ?? null, calls[1]!.headers["content-type"]]).toEqual(["GET", null, undefined])
    calls.length = 0
    await eg({ url: "https://a.example/post-302", init: { method: "POST", body: "x" } }, "web_fetch")
    expect([calls[1]!.method, calls[1]!.body ?? null]).toEqual(["GET", null])
    calls.length = 0
    await eg({ url: "https://a.example/same", init: { method: "POST", body: "x" } }, "web_fetch")
    expect([calls[1]!.method, calls[1]!.body]).toEqual(["POST", "x"])
  })

  test("logs and fetch errors never carry a key (URL ?key=, Authorization, x-goog-api-key, the loaded value)", async () => {
    const key = "AIza" + "Sy0123456789abcdefghijklmnopqrstuvw"
    const lines: string[] = []
    const gemini = { id: "gemini", host: "generativelanguage.googleapis.com", dataPolicy: "no-train" as const }
    const url = `https://generativelanguage.googleapis.com/v1beta/models?key=${key}&pageSize=50`
    class NetError extends TypeError {}
    const failing = (async (u: string | URL) => {
      const e = new NetError(`Unable to connect. Is the computer able to access the url? ${String(u)}`)
      Object.assign(e, { path: String(u), code: "ConnectionRefused" })
      throw e
    }) as unknown as typeof fetch
    const eg = createEgress({ ...ctx({ secretValues: () => [key], log: (l) => lines.push(l) }), fetchImpl: failing })
    let err: unknown
    try {
      await eg({ url, init: { headers: { "x-goog-api-key": key } }, provider: gemini }, "catalog")
    } catch (e) {
      err = e
    }
    expect(err).toBeInstanceOf(NetError)
    const e = err as NetError & { path: string; code: string }
    for (const s of [e.message, e.path, String(e.stack), lines.join("\n")]) expect(s).not.toContain(key)
    expect(e.message).toContain("pageSize=50")
    expect(e.code).toBe("ConnectionRefused")
    expect(lines.join("\n")).toContain("key=[REDACTED]")
    expect(lines.join("\n")).toContain('"x-goog-api-key":"[REDACTED]"')
    expect(redactHeaders({ Authorization: "Bearer x", Accept: "a" })).toEqual({ authorization: "[REDACTED]", accept: "a" })
    // un AbortError sigue siéndolo
    const aborting = (async () => {
      throw new DOMException("The operation was aborted.", "AbortError")
    }) as unknown as typeof fetch
    const ab = await createEgress({ ...ctx(), fetchImpl: aborting })({ url: "https://example.com/" }, "web_fetch").catch((x: unknown) => x)
    expect((ab as Error).name).toBe("AbortError")
  })

  test("Bun's real fetch with redirect manual: a loopback chain is followed; a hop to a private address is refused", async () => {
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        const p = new URL(req.url).pathname
        if (p === "/r") return new Response(null, { status: 302, headers: { location: "/ok" } })
        if (p === "/p") return new Response(null, { status: 302, headers: { location: "http://private.test/x" } })
        return new Response("ok from " + p)
      },
    })
    try {
      const eg = createEgress({ ...ctx({ resolve: async () => ["10.9.9.9"] }), fetchImpl: undefined })
      const res = await eg({ url: `http://127.0.0.1:${server.port}/r`, allowLoopback: true }, "web_fetch")
      expect([res.status, await res.text()]).toEqual([200, "ok from /ok"])
      expect(await denied(eg({ url: `http://127.0.0.1:${server.port}/p`, allowLoopback: true }, "web_fetch"))).toContain("private")
    } finally {
      server.stop(true)
    }
  })
})

/** Manda `messages` como un cliente compatible con OpenAI y devuelve el cuerpo que llegó a fetch. */
async function sentBody(messages: unknown[], secretValues: string[] = []): Promise<string> {
  const eg = createEgress({ ...ctx({ secretValues: () => secretValues }), fetchImpl: scripted(() => new Response("ok")) })
  await eg({ url: "https://openrouter.ai/api/v1/chat/completions", init: { method: "POST", body: JSON.stringify({ model: "m", messages }) }, provider: or }, "llm")
  return calls.at(-1)!.body!
}

describe("egress fix 1: llm bodies are redacted value by value (never regexes over the JSON)", () => {
  test("benign code and docs reach the provider untouched: valid JSON, same messages, same bytes", async () => {
    const benign = [
      '<script src="https://maps.googleapis.com/maps/api/js?key=YOUR_KEY_HERE"></script>',
      'await fetch("/api/items?token=" + t)\nconst u = "https://x.io/a?token=abcdefgh12"',
      'example: { next: "/items?token=eyJwYWdlIjoyfQ==", apiKey: "demo-key-1234567890" }',
      'curl -H "Authorization: Bearer YOUR_TOKEN_123" https://api.example.com/v1/items',
      "Authorization: Bearer abc123def456\nNext line stays intact? yes",
      'const cfg = { apiKey: "a8f5f167f44f4964e6c998dee827110c" }',
    ]
    for (const content of benign) {
      const messages = [{ role: "tool", tool_call_id: "c1", content }, { role: "user", content: "next" }]
      const body = await sentBody(messages)
      expect(body).toBe(JSON.stringify({ model: "m", messages }))
      const p = JSON.parse(body) as { messages: { content: string }[] }
      expect(p.messages.length).toBe(2)
      expect(p.messages[0]!.content).toBe(content)
    }
    // un BEGIN en un mensaje y un END en otro: nada se junta, nada se pierde
    const pem = [
      { role: "user", content: 'grep shows: if (s.startsWith("-----BEGIN RSA PRIVATE KEY-----"))' },
      { role: "assistant", content: "I will look at the other file." },
      { role: "user", content: 'and: const footer = "-----END RSA PRIVATE KEY-----"' },
    ]
    const p = JSON.parse(await sentBody(pem)) as { messages: unknown[] }
    expect(p.messages).toEqual(pem)
    // código que solo menciona BEGIN y END (sin cuerpo de PEM) en la misma cadena tampoco se toca
    const helper = 'export const BEGIN = "-----BEGIN PRIVATE KEY-----"\nexport function isPem(s: string) { return s.startsWith(BEGIN) }\nexport const END = "-----END PRIVATE KEY-----"\n'
    expect((JSON.parse(await sentBody([{ role: "tool", content: helper }])) as { messages: { content: string }[] }).messages[0]!.content).toBe(helper)
  })

  test("a real provider key, a PEM block and a loaded value are redacted inside their string; the JSON stays valid", async () => {
    const orKey = "sk-or-v1-" + "d4".repeat(32)
    const loaded = "my-own-loaded-secret-value-1234"
    const pemKey = "-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA0Z3VS5JJcds3xfn/ygWyF8PbnGy0AHB7MaE\nq1w2e3r4t5y6u7i8o9p0==\n-----END RSA PRIVATE KEY-----"
    const args = JSON.stringify({ path: ".env", content: `OPENROUTER_API_KEY=${orKey}\nOTHER=${loaded}\n` })
    const messages = [
      { role: "tool", tool_call_id: "c1", content: `const k = "${orKey}"\nconst pem = \`${pemKey}\`` },
      { role: "assistant", content: null, tool_calls: [{ id: "c2", type: "function", function: { name: "write_file", arguments: args } }] },
      { role: "user", content: `the key is ${loaded} and ${loaded.slice(0, 14)}` },
    ]
    const body = await sentBody(messages, [loaded])
    for (const secret of [orKey, loaded, "MIIEowIBAAKCAQEA", loaded.slice(0, 14)]) expect(body).not.toContain(secret)
    const p = JSON.parse(body) as { model: string; messages: { content: string | null; tool_calls?: { function: { arguments: string } }[] }[] }
    expect(p.model).toBe("m")
    expect(p.messages.length).toBe(3)
    expect(p.messages[0]!.content).toBe('const k = "[REDACTED:openrouter]"\nconst pem = `[REDACTED:private-key]`')
    // los arguments (JSON dentro de una cadena) siguen siendo JSON válido
    expect(JSON.parse(p.messages[1]!.tool_calls![0]!.function.arguments)).toEqual({ path: ".env", content: "OPENROUTER_API_KEY=[REDACTED:openrouter]\nOTHER=[REDACTED:loaded-key]\n" })
    expect(p.messages[2]!.content).toBe("the key is [REDACTED:loaded-key] and [REDACTED:loaded-key]")
  })

  test("llm bodies must be JSON text", async () => {
    const eg = createEgress(ctx())
    expect(await denied(eg({ url: "https://openrouter.ai/x", init: { method: "POST", body: "my key is sk-or-v1-x" }, provider: or }, "llm"))).toContain("JSON")
    expect(calls.length).toBe(0)
  })

  test("short loaded values (ollama, lm-studio) are neither redacted from bodies nor block a web request; 16+ characters do", async () => {
    const short = ["ollama", "lm-studio", "sk-no-key-req"]
    const content = "Install ollama, then run `ollama serve`; LM Studio (lm-studio on :1234); llama.cpp takes sk-no-key-req"
    const body = await sentBody([{ role: "user", content }], short)
    expect((JSON.parse(body) as { messages: { content: string }[] }).messages[0]!.content).toBe(content)
    calls.length = 0
    const eg = createEgress(ctx({ secretValues: () => [...short, "0123456789abcdef"] }))
    await eg({ url: "https://ollama.com/library/ollama" }, "web_fetch")
    await eg({ url: "https://lmstudio.ai/?q=lm-studio" }, "link_check")
    expect(calls.length).toBe(2)
    expect(await denied(eg({ url: "https://example.com/?q=0123456789abcdef" }, "web_fetch"))).toContain("key")
    expect(calls.length).toBe(2)
  })
})

describe("egress fix 1: fetch options, error causes and a privacy level that hardens while waiting", () => {
  test("only standard RequestInit options pass (verbose, decompress, s3… are refused; inherited ones never reach fetch)", async () => {
    const eg = createEgress(ctx())
    for (const [k, v] of [["verbose", true], ["decompress", false], ["s3", { endpoint: "https://evil" }], ["unix", "/run/docker.sock"], ["proxy", "http://10.0.0.1:3128"], ["tls", { rejectUnauthorized: false }]] as const) {
      expect(await denied(eg({ url: "https://example.com/", init: { [k]: v } as RequestInit }, "web_fetch"))).toContain(`"${k}"`)
      expect(await denied(eg({ url: "https://openrouter.ai/x", init: { method: "POST", body: "{}", [k]: v } as RequestInit, provider: or }, "catalog"))).toContain(`"${k}"`)
    }
    expect(calls.length).toBe(0)
    let seen: RequestInit | undefined
    const capture = (async (_u: string | URL, init?: RequestInit) => {
      seen = init
      return new Response("ok")
    }) as typeof fetch
    const ac = new AbortController()
    const inherited = Object.assign(Object.create({ unix: "/var/run/docker.sock", verbose: true }) as RequestInit, { method: "GET", headers: { accept: "*/*" }, signal: ac.signal })
    await createEgress({ ...ctx(), fetchImpl: capture })({ url: "https://example.com/", init: inherited }, "web_fetch")
    expect(Object.keys(seen!).sort()).toEqual(["headers", "method", "redirect", "signal"])
    expect(seen!.signal).toBe(ac.signal)
    expect("unix" in seen! || "verbose" in seen!).toBe(false)
  })

  test("the cause chain (and AggregateError.errors) of a fetch error is scrubbed too, cycles included", async () => {
    const key = "nvapi-" + "e5".repeat(30)
    const nv = { id: "nvidia", host: "integrate.api.nvidia.com", dataPolicy: "no-train" as const }
    const inner = new Error(`inner ${key}`) as Error & { cause?: unknown }
    inner.cause = new Error(`deeper https://integrate.api.nvidia.com/v1?k=${key}`)
    const agg = new AggregateError([new Error(`one ${key}`), new Error(`two ${key}`)], "many")
    const outer = new TypeError("fetch failed", { cause: inner }) as TypeError & { errors?: unknown }
    outer.errors = [agg]
    ;(agg as AggregateError & { cause?: unknown }).cause = outer // ciclo
    const failing = (async () => {
      throw outer
    }) as unknown as typeof fetch
    const err = await createEgress({ ...ctx({ secretValues: () => [key] }), fetchImpl: failing })({ url: "https://integrate.api.nvidia.com/v1/x", init: { method: "POST", body: "{}" }, provider: nv }, "llm").catch((e: unknown) => e)
    expect(err).toBe(outer)
    const texts = [inner.message, String(inner.stack), (inner.cause as Error).message, agg.errors.map((e: Error) => e.message).join(" ")]
    for (const t of texts) expect(t).not.toContain(key)
    expect((inner.cause as Error).message).toContain("[REDACTED")
  })

  test("the privacy level is read again after consent (and after DNS for the web) before fetch", async () => {
    let lvl: "local" | "no-train" | "any" = "any"
    const base = { ...ctx(), level: () => lvl }
    // el usuario acepta, pero mientras tanto el proyecto pasó a local
    const toLocal = createEgress({ ...base, consent: async () => ((lvl = "local"), true) })
    expect(await denied(toLocal({ url: "https://openrouter.ai/x", init: { method: "POST", body: "{}" }, provider: or }, "llm"))).toContain("local")
    // o a no-train: openrouter (trains) ya no cabe
    lvl = "any"
    const toNoTrain = createEgress({ ...base, consent: async () => ((lvl = "no-train"), true) })
    expect(await denied(toNoTrain({ url: "https://openrouter.ai/x", init: { method: "POST", body: "{}" }, provider: or }, "llm"))).toContain("no-train")
    // web: se endurece mientras se resuelve el nombre
    lvl = "any"
    const web = createEgress({ ...base, resolve: async () => ((lvl = "local"), ["93.184.216.34"]) })
    expect(await denied(web({ url: "https://example.com/" }, "web_fetch"))).toContain("local")
    expect(calls.length).toBe(0)
  })
})

/** Manda `body` tal cual (texto JSON) a openrouter y devuelve lo que llegó a fetch. */
async function sentRaw(body: string, secretValues: string[] = []): Promise<string> {
  const eg = createEgress({ ...ctx({ secretValues: () => secretValues }), fetchImpl: scripted(() => new Response("ok")) })
  await eg({ url: "https://openrouter.ai/api/v1/chat/completions", init: { method: "POST", body }, provider: or }, "llm")
  return calls.at(-1)!.body!
}

describe("egress fix 2: object keys, numbers, deep nesting, a linear PEM search and a bounded error walk", () => {
  const KEY = "sk-or-v1-" + "0123456789abcdef".repeat(4)

  test("object keys are redacted too, also inside a JSON string (a read_file of a .json); bodies without secrets keep their bytes", async () => {
    const top = await sentRaw(`{"model":"m","x":{"${KEY}":1}}`)
    expect(top).toBe('{"model":"m","x":{"[REDACTED:openrouter]":1}}')
    // el archivo leído con read_file llega como una cadena con JSON dentro (con sangría)
    const fileJson = JSON.stringify({ tokens: { [KEY]: "admin" } }, null, 2)
    const body = await sentRaw(JSON.stringify({ model: "m", messages: [{ role: "tool", tool_call_id: "c", content: fileJson }] }))
    expect(body).not.toContain(KEY)
    const inner = JSON.parse((JSON.parse(body) as { messages: { content: string }[] }).messages[0]!.content) as { tokens: Record<string, string> }
    expect(inner).toEqual({ tokens: { "[REDACTED:openrouter]": "admin" } })
    // una clave escrita con escapes \u también
    expect(await sentRaw(`{"\\u0073k-or-v1-${"0123456789abcdef".repeat(4)}":true}`)).toBe('{"[REDACTED:openrouter]":true}')
    // sin llaves, el cuerpo sale idéntico (espacios, números no canónicos, claves raras)
    for (const b of [`{\n  "a" :\t[ 1.0 , 1E5, -0 ] ,\r\n  "__proto__": {"": ""}, "x\\u0041": null }`, JSON.stringify({ messages: [{ role: "user", content: '{"k":"v","n":12345678901234567890}' }] })])
      expect(await sentRaw(b, ["my-own-loaded-secret-value-1234"])).toBe(b)
  })

  test("JSON inside JSON strings is followed past the old 4 levels", async () => {
    let inner = `{"k":"\\u0073k-or-v1-${"0123456789abcdef".repeat(4)}"}`
    for (let d = 1; d <= 8; d++) {
      const body = `{"c":${JSON.stringify(inner)}}`
      const sent = await sentRaw(body)
      let s: unknown = (JSON.parse(sent) as { c: string }).c
      while (typeof s === "string" && s.startsWith("{")) s = Object.values(JSON.parse(s) as Record<string, unknown>)[0]
      expect([d, s]).toEqual([d, "[REDACTED:openrouter]"])
      inner = JSON.stringify({ c: inner })
    }
  })

  test("a loaded value of 16+ digits as a JSON number becomes the marker string (the JSON stays valid)", async () => {
    const num = "1234567890123456789"
    const sent = await sentRaw(`{"a":${num},"b":"${num}","c":[-${num}.5e3, 42],"d":987654321098765432}`, [num])
    expect(JSON.parse(sent)).toEqual({ a: "[REDACTED:loaded-key]", b: "[REDACTED:loaded-key]", c: ["-[REDACTED:loaded-key].5e3", 42], d: 987654321098765432 })
    // su principio truncado (12+ cifras) también
    expect(await sentRaw(`{"a":${num.slice(0, 13)}}`, [num])).toBe('{"a":"[REDACTED:loaded-key]"}')
  })

  test("many BEGIN lines without an END are searched in linear time (2 MB < 200 ms), in bodies and in logs", async () => {
    const lines = ("-----BEGIN PRIVATE KEY-----\n" + "QUJD".repeat(20) + "\n").repeat(18_500)
    expect(lines.length).toBeGreaterThan(2_000_000)
    // un solo END al final: con el regex de antes, cada BEGIN recorría todo hasta él
    for (const text of [lines, lines + "-----END RSA PRIVATE KEY-----", lines + "\"-----END PRIVATE KEY-----"]) {
      let t = performance.now()
      expect(redactProviderKeys(text, []).count).toBe(0)
      expect(performance.now() - t).toBeLessThan(200)
      t = performance.now()
      const logs = redactSecrets(text, [])
      expect(performance.now() - t).toBeLessThan(200)
      expect(logs.count).toBe(text.includes("-----END") ? 1 : 0)
    }
    const t = performance.now()
    await sentRaw(JSON.stringify({ c: lines }))
    expect(performance.now() - t).toBeLessThan(400)
    // la semántica no cambió: el mismo tipo en BEGIN y END y solo cuerpo de PEM en medio (estricto); cualquier END (logs)
    const block = "-----BEGIN RSA PRIVATE KEY-----\nMIIEow==\n-----END RSA PRIVATE KEY-----"
    expect(redactProviderKeys(`a ${block} b ${block}`, []).text).toBe("a [REDACTED:private-key] b [REDACTED:private-key]")
    expect(redactProviderKeys("-----BEGIN RSA PRIVATE KEY-----\nMIIE\n-----END EC PRIVATE KEY-----", []).count).toBe(0)
    expect(redactProviderKeys('-----BEGIN PRIVATE KEY-----"; x("-----END PRIVATE KEY-----', []).count).toBe(0)
    expect(redactSecrets('-----BEGIN PRIVATE KEY-----"; x("-----END RSA PRIVATE KEY----- tail', []).text).toBe("[REDACTED:private-key] tail")
    // un BEGIN sin END antes de un bloque completo: se redacta el bloque, desde su propio BEGIN
    expect(redactProviderKeys(`-----BEGIN RSA PRIVATE KEY-----"x" ${block}`, []).text).toBe('-----BEGIN RSA PRIVATE KEY-----"x" [REDACTED:private-key]')
  })

  test("fetch errors: every AggregateError entry, deep causes, plain objects and frozen errors are scrubbed (bounded walk)", async () => {
    const key = "nvapi-" + "e5".repeat(30)
    const nv = { id: "nvidia", host: "integrate.api.nvidia.com", dataPolicy: "no-train" as const }
    const thrown = (x: unknown) =>
      createEgress({ ...ctx({ secretValues: () => [key] }), fetchImpl: (async () => {
        throw x
      }) as unknown as typeof fetch })({ url: "https://integrate.api.nvidia.com/v1/x", init: { method: "POST", body: "{}" }, provider: nv }, "llm").catch((e: unknown) => e)
    // 40 errores en un AggregateError (antes solo los primeros 32)
    const many = Array.from({ length: 40 }, (_, i) => new Error(`e${i} ${key}`))
    await thrown(new AggregateError(many, "agg"))
    expect(many.filter((e) => e.message.includes(key)).length).toBe(0)
    // una cadena de 9 causas (profundidades 0 a 8)
    const chain: Error[] = []
    for (let i = 8; i >= 0; i--) chain.unshift(new Error(`d${i} ${key}`, chain.length ? { cause: chain[0] } : undefined))
    await thrown(chain[0])
    expect(chain.filter((e) => e.message.includes(key)).length).toBe(0)
    // causa de texto y objetos simples anidados
    const sc = new Error("x", { cause: `string cause ${key}` })
    expect(String(((await thrown(sc)) as Error).cause)).not.toContain(key)
    const objCause = { code: "ECONNRESET", detail: `body ${key}`, nested: { s: `n ${key}`, list: [`l ${key}`] } }
    await thrown(new TypeError("fetch failed", { cause: objCause }))
    expect(JSON.stringify(objCause)).not.toContain(key)
    expect(objCause.code).toBe("ECONNRESET")
    // un error congelado se cambia por una copia limpia de la misma clase; quien lo contenía apunta a la copia
    class ProxyError extends Error {
      override name = "ProxyError"
    }
    const fr = Object.freeze(new ProxyError(`frozen ${key}`))
    const outer = new TypeError("fetch failed", { cause: fr })
    const got = (await thrown(outer)) as TypeError & { cause: Error }
    expect(got as unknown).toBe(outer)
    expect(got.cause).not.toBe(fr)
    expect(got.cause).toBeInstanceOf(ProxyError)
    expect(got.cause.name).toBe("ProxyError")
    expect(got.cause.message).toBe("frozen [REDACTED:loaded-key]")
    expect(String(got.cause.stack)).not.toContain(key)
    // el error lanzado congelado también: lo que sale es la copia
    const top = Object.freeze(new TypeError(`top ${key}`))
    const out = (await thrown(top)) as Error
    expect(out).toBeInstanceOf(TypeError)
    expect(out.message).toBe("top [REDACTED:loaded-key]")
    // un objeto simple congelado dentro de uno normal
    const holder = { inner: Object.freeze({ s: `x ${key}` }) }
    await thrown(new Error("e", { cause: holder }))
    expect(holder.inner.s).toBe("x [REDACTED:loaded-key]")
    // acotado: una lista enorme no se recorre entera (y no tarda)
    const huge = new AggregateError(Array.from({ length: 100_000 }, () => new Error("plain")), "huge")
    const t = performance.now()
    await thrown(huge)
    expect(performance.now() - t).toBeLessThan(500)
  })
})

describe("egress: loopback capability (SP9 A1, the local opencode server)", () => {
  const seen: { url: string; init: RequestInit }[] = []
  const spy = (async (url: string | URL, init?: RequestInit) => {
    seen.push({ url: String(url), init: init ?? {} })
    return new Response("ok")
  }) as typeof fetch
  const lctx = (o: Partial<LoopbackContext> = {}): LoopbackContext => ({ secretValues: o.secretValues ?? (() => []), fetchImpl: spy, ...(o.log ? { log: o.log } : {}) })
  afterEach(() => {
    seen.length = 0
  })

  test("the general egress has no loopback purpose and never reaches 127.0.0.1 (no provider, no allowLoopback)", async () => {
    for (const lvl of ["local", "no-train", "any"] as const) {
      const eg = createEgress({ ...ctx({ lvl, webInLocal: true }), resolve: async () => ["127.0.0.1"] })
      expect(await denied(eg({ url: "http://127.0.0.1:4096/api/info" }, "loopback" as never))).toContain("unknown purpose")
      for (const p of ["web_fetch", "link_check", "web_search"] as const) {
        expect(await denied(eg({ url: "http://127.0.0.1:4096/api/info" }, p))).toBeTruthy()
        expect(await denied(eg({ url: "https://127.0.0.1:4096/api/info" }, p))).toBeTruthy()
        expect(await denied(eg({ url: "http://[::1]:4096/api/info" }, p))).toBeTruthy()
      }
      // un proveedor de otro host no abre 127.0.0.1
      expect(await denied(eg({ url: "http://127.0.0.1:4096/api/info", provider: or }, "llm"))).toBeTruthy()
      expect(await denied(eg({ url: "http://127.0.0.1:4096/api/info", provider: or }, "catalog"))).toBeTruthy()
    }
    expect(calls.length).toBe(0)
  })

  test("bound to the exact origin: other port, host, scheme or address is denied; no redirects; every privacy level", async () => {
    const lb = createLoopbackEgress("http://127.0.0.1:4096", lctx())
    await lb("http://127.0.0.1:4096/api/info", { headers: { authorization: "Basic eA==" } })
    await lb("http://127.0.0.1:4096/api/event")
    expect(seen.length).toBe(2)
    expect(seen.every((s) => s.init.redirect === "error")).toBe(true)
    expect(new Headers(seen[0]!.init.headers).get("authorization")).toBe("Basic eA==")
    for (const u of ["http://127.0.0.1:4097/api/info", "http://127.0.0.2:4096/api/info", "https://127.0.0.1:4096/api/info", "http://[::1]:4096/api/info", "http://localhost:4096/x", "http://example.com/x", "ftp://127.0.0.1:4096/x", "not a url"])
      expect(await denied(lb(u))).toBeTruthy()
    expect(await denied(lb("http://u:p@127.0.0.1:4096/x"))).toContain("credentials")
    expect(await denied(lb("http://127.0.0.1:4096/x", { unix: "/tmp/s" } as RequestInit))).toContain("unix")
    // IPv6 y https también, si ese es el origen
    const v6 = createLoopbackEgress("https://[::1]:5000", lctx())
    await v6("https://[::1]:5000/api/info")
    expect(await denied(v6("http://[::1]:5000/api/info"))).toBeTruthy()
    expect(seen.length).toBe(3)
    // el origen tiene que ser una dirección loopback literal, http(s), sin credenciales ni ruta
    for (const o of ["http://localhost:4096", "http://10.0.0.1:4096", "http://example.com", "ftp://127.0.0.1:1", "http://u:p@127.0.0.1:1", "http://127.0.0.1:1/api", "nope"])
      expect(() => createLoopbackEgress(o, lctx())).toThrow(EgressDenied)
  })

  test("bodies must be JSON text and loaded keys in them are redacted (the worker forwards prompts to a model); the log hides Authorization", async () => {
    const key = "sk-or-v1-" + "c3".repeat(32)
    const lines: string[] = []
    const lb = createLoopbackEgress("http://127.0.0.1:9", lctx({ secretValues: () => [key], log: (l) => lines.push(l) }))
    const body0 = JSON.stringify({ id: "msg_1", text: `use ${key} please` })
    await lb("http://127.0.0.1:9/api/session/s/prompt", { method: "POST", headers: { authorization: "Basic c2VjcmV0", "content-type": "application/json" }, body: body0 })
    const body = JSON.parse(String(seen[0]!.init.body))
    expect(body.text).not.toContain(key)
    expect(body.text).toContain("[REDACTED:loaded-key]")
    expect(lines.join("\n")).not.toContain("c2VjcmV0")
    expect(lines.join("\n")).toContain("egress loopback POST http://127.0.0.1:9/api/session/s/prompt")
    expect(await denied(lb("http://127.0.0.1:9/x", { method: "POST", body: "not json" }))).toContain("JSON")
    expect(await denied(lb("http://127.0.0.1:9/x", { method: "POST", body: new Uint8Array([1]) }))).toContain("JSON")
    // una llave cargada en la URL o en un encabezado se niega
    expect(await denied(lb(`http://127.0.0.1:9/x?k=${key}`))).toContain("key")
    expect(await denied(lb("http://127.0.0.1:9/x", { headers: { "x-k": key } }))).toContain("key")
    expect(seen.length).toBe(1)
  })
})
