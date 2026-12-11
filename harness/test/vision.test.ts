// Task 50: view_image, @imagen.png y la sub-llamada de visión (spec SP5 §13.1, §13.4). Todo contra el servidor falso de
// OpenAI en 127.0.0.1 (perfiles gemini, openrouter y groq apuntando a él) y el motor falso; nada sale a la red.
import { afterEach, describe, expect, test } from "bun:test"
import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import type { AgentEvent } from "../src/agent/events"
import { expandMentionsWithImages } from "../src/app/mentions"
import { Catalog } from "../src/catalog/models-dev"
import { defaultConfig } from "../src/config"
import type { ImageRef } from "../src/core/conversation"
import { Agent } from "../src/core/loop"
import { describeImages, routerVision, USER_IMAGE_PROMPT, VISION_PROMPT } from "../src/core/vision"
import { imageMarker, storeImage } from "../src/images"
import { createEgress } from "../src/net/egress"
import { PermissionPolicy } from "../src/permissions"
import { CloudSession } from "../src/providers/cloud"
import { OpenAICompatProvider } from "../src/providers/openai-compat"
import { geminiProfile } from "../src/providers/profiles/gemini"
import { groqProfile } from "../src/providers/profiles/groq"
import { nvidiaProfile } from "../src/providers/profiles/nvidia"
import { openrouterProfile } from "../src/providers/profiles/openrouter"
import type { ProviderProfile } from "../src/providers/profiles/types"
import { ProviderSet } from "../src/providers/registry"
import type { CallResult, PrivacyLevel } from "../src/providers/types"
import { Limiter } from "../src/router/limiter"
import { abortableSleep, Router } from "../src/router/router"
import { RouterState } from "../src/router/state"
import { Secrets } from "../src/secrets"
import { ToolRegistry } from "../src/tools/registry"
import type { Tool, ToolContext, ToolOutput } from "../src/tools/types"
import { makeViewImageTool } from "../src/tools/view-image"
import { makeAgent, reply } from "./agent-helpers"
import { chunk, DONE, startFakeOpenAI, type FakeServer, type FakeStep } from "./fixtures/fake-openai"
import { pinnedRouter } from "./fixtures/pinned-router"
import { startFake, tempDir } from "./helpers"

const BUNDLED = join(import.meta.dir, "..", "assets", "models.json")
const servers: FakeServer[] = []
afterEach(() => {
  for (const s of servers.splice(0)) s.stop()
})
const ok = (text: string): FakeStep => ({ kind: "sse", events: [chunk({ content: text }, "stop"), DONE] })
const posts = (s: FakeServer) => s.requests.filter((r) => r.method === "POST")

/** Una PNG mínima (cabecera e IHDR) de w×h. */
const png = (w: number, h: number) => {
  const b = new Uint8Array(64)
  b.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52])
  new DataView(b.buffer).setUint32(16, w)
  new DataView(b.buffer).setUint32(20, h)
  return b
}

const ctxOf = (cwd: string): ToolContext => ({ cwd, signal: new AbortController().signal, maxOutputChars: 10_000, bashTimeoutMs: 10_000 })

/** Un screenshot falso: guarda una PNG en `imgs` y regresa su marcador y sus partes (como el de verdad). */
function fakeShot(imgs: string): Tool {
  return {
    spec: { name: "screenshot", description: "Take a test screenshot.", parameters: { type: "object", properties: { focus: { type: "string" } } } },
    kind: "read",
    icon: "▣",
    summary: () => "page",
    paths: () => [],
    async run(a): Promise<ToolOutput> {
      const ref = storeImage(png(1440, 900), imgs)
      return { ok: true, output: `Screenshot of page (focus: ${String(a.focus)})\ndesktop:\n  Broken images: hero.jpg\n  ${imageMarker(ref, "desktop.png")}`, parts: [{ type: "image", ref, alt: "desktop 1440x900" }] }
    },
  }
}

/**
 * El ruteo como lo arma el controlador (makeRouter): las cadenas por omisión, el catálogo empaquetado y la visión por
 * /models o catálogo. `profiles`: los perfiles con su baseUrl (el servidor falso); `keys`: las llaves (sintéticas) que hay.
 */
function visionRouter(o: { level: PrivacyLevel; profiles: Record<string, ProviderProfile>; keys: Record<string, string> }) {
  const dir = tempDir()
  const config = defaultConfig({ HOME: dir })
  const { secrets } = Secrets.load({ env: o.keys, path: join(dir, "x.json"), providers: {} })
  const egress = createEgress({ level: () => o.level, consent: async () => true, secretValues: () => [], webInLocal: false })
  const catalog = new Catalog({ bundledPath: BUNDLED, cachePath: join(dir, "c"), level: () => o.level })
  catalog.load()
  const set = new ProviderSet({ secrets, egress, level: () => o.level, catalog, config, profiles: o.profiles })
  const events: AgentEvent[] = []
  const router = new Router({
    set,
    state: new RouterState({ path: null, now: Date.now }),
    limiter: new Limiter(Date.now),
    level: () => o.level,
    chains: () => config.routing.chains,
    consent: () => true,
    localReady: () => false,
    now: Date.now,
    sleep: abortableSleep,
    random: () => 0,
    maxAttempts: 6,
    maxWaitMs: 60000,
    emit: (e) => events.push(e),
    vision: (p, m) => set.get(p)?.models().find((x) => x.id === m)?.vision ?? catalog.info(p, m)?.vision === true,
  })
  return { router, set, events }
}

const NEVER = new AbortController().signal

describe("view_image, @image and the vision sub-call (Task 50)", () => {
  test("view_image: an image inside the folder (or the project's .impeccable/) gives its marker and the image part; outside or a .gif is an error", async () => {
    const dir = tempDir()
    const imgs = tempDir()
    writeFileSync(join(dir, "shot.png"), png(8, 8))
    const tool = makeViewImageTool({ imagesDir: imgs })
    const out = await tool.run({ path: "shot.png" }, ctxOf(dir))
    const ref = (out.parts![0] as { ref: ImageRef }).ref
    expect(out.ok).toBe(true)
    expect(out.output).toBe(`[image shot.png ${ref.path} 8x8, 0 KB]`)
    expect(out.parts).toEqual([{ type: "image", ref, alt: "shot.png" }])
    expect(ref).toMatchObject({ mime: "image/png", width: 8, height: 8, path: join(imgs, `${ref.sha256}.png`) })
    expect(tool.kind).toBe("read")
    // fuera de la carpeta
    const other = tempDir()
    writeFileSync(join(other, "x.png"), png(8, 8))
    await expect(tool.run({ path: join(other, "x.png") }, ctxOf(dir))).rejects.toThrow("inside the working directory")
    await expect(tool.run({ path: "../" + other.split("/").pop() + "/x.png" }, ctxOf(dir))).rejects.toThrow("inside the working directory")
    // un .gif (y una .png que no lo es)
    writeFileSync(join(dir, "anim.gif"), "GIF89a\x01\x00\x01\x00")
    await expect(tool.run({ path: "anim.gif" }, ctxOf(dir))).rejects.toThrow("not a PNG, JPEG or WebP image")
    writeFileSync(join(dir, "fake.png"), "not an image")
    await expect(tool.run({ path: "fake.png" }, ctxOf(dir))).rejects.toThrow("not a PNG, JPEG or WebP image")
    // .impeccable/ de la raíz del proyecto, desde una subcarpeta
    mkdirSync(join(dir, "sub"))
    mkdirSync(join(dir, ".impeccable"))
    writeFileSync(join(dir, ".impeccable", "first-viewport.png"), png(4, 4))
    const proj = makeViewImageTool({ imagesDir: imgs, project: () => dir })
    expect((await proj.run({ path: "../.impeccable/first-viewport.png" }, ctxOf(join(dir, "sub")))).ok).toBe(true)
    await expect(proj.run({ path: "../shot.png" }, ctxOf(join(dir, "sub")))).rejects.toThrow("inside the working directory")
  })

  test("local session (cannot see): the screenshot result gets the vision sub-call with VISION_PROMPT(focus) and its review; with only an OpenRouter key the VL model reviews", async () => {
    const gm = startFakeOpenAI([ok("The hero image is missing.")])
    servers.push(gm)
    const v = visionRouter({ level: "any", profiles: { gemini: { ...geminiProfile, baseUrl: gm.url } }, keys: { GEMINI_API_KEY: "g".repeat(24) } })
    const imgs = tempDir()
    let agent: Agent | null = null
    const r = await makeAgent({
      responses: [reply({ think: "look", calls: [{ name: "screenshot", arguments: { focus: "hero" } }] }), reply({ think: "ok", text: "I will fix the hero." })],
      tools: [fakeShot(imgs)],
      agentOptions: () => ({ imagesDir: imgs, level: () => "any", vision: routerVision(v.router, () => agent?.signal ?? NEVER) }),
    })
    agent = r.agent
    expect(r.agent.session.seesImages?.()).toBe(false)
    expect(await r.agent.send("check the site")).toBe("done")
    // una sola petición: gemini-3.5-flash-lite (el primero de la cadena vision/any), el prompt fijo y la imagen en línea
    expect(posts(gm).length).toBe(1)
    const body = posts(gm)[0]!.body
    expect(body.model).toBe("gemini-3.5-flash-lite")
    expect(body.tools).toBeUndefined()
    expect(body.max_tokens).toBe(1024)
    const user = body.messages.at(-1)
    expect(user.role).toBe("user")
    expect(user.content[0]).toEqual({ type: "text", text: VISION_PROMPT("hero") })
    expect(user.content[1].image_url.url.startsWith("data:image/png;base64,")).toBe(true)
    // el resultado lleva la revisión con el modelo que la escribió; el motor local la leyó tal cual (caché = plantilla)
    const tool = r.agent.messages.find((m) => m.role === "tool")!
    expect(tool.content.endsWith("\n\n[vision gemini · gemini-3.5-flash-lite] The hero image is missing.")).toBe(true)
    expect(tool.content).toContain("Broken images: hero.jpg")
    expect(await r.dump()).toContain("[vision gemini · gemini-3.5-flash-lite] The hero image is missing.")
    expect(v.events.some((e) => e.type === "notice" && e.text === "Images reviewed by gemini · gemini-3.5-flash-lite.")).toBe(true)
    expect(v.events.some((e) => e.type === "route")).toBe(false)
    await r.engine.quit()

    // una configuración típica: solo la llave de OpenRouter (gemini y nvidia sin llave); el modelo activo
    // (nemotron-3-ultra) no ve; la cadena vision/any cae a openrouter:nvidia/nemotron-3.5-super-vl:free
    const or = startFakeOpenAI([ok("The hero is a flat gray box.")])
    servers.push(or)
    const u = visionRouter({ level: "any", profiles: { gemini: geminiProfile, nvidia: nvidiaProfile, openrouter: { ...openrouterProfile, baseUrl: or.url } }, keys: { OPENROUTER_API_KEY: "o".repeat(24) } })
    expect(u.router.hasAllowed("vision")).toBe(true)
    const ref = storeImage(png(390, 844), imgs)
    const res: CallResult = { content: "Screenshot of page", status: "ok", ran: true, callId: "call_1", parts: [{ type: "image", ref }] }
    const plain: CallResult = { content: "no images", status: "ok", ran: true, callId: "call_2" }
    const outs = await describeImages({ results: [res, plain], run: routerVision(u.router, () => NEVER), level: "any", focusOf: () => "" })
    expect(posts(or).length).toBe(1)
    expect(posts(or)[0]!.body.model).toBe("nvidia/nemotron-3.5-super-vl:free")
    expect(posts(or)[0]!.body.reasoning).toEqual({ effort: "minimal" })
    expect(posts(or)[0]!.body.messages.at(-1).content[0].text).toBe(VISION_PROMPT(""))
    expect(outs[0]!.content).toBe("Screenshot of page\n\n[vision openrouter · nvidia/nemotron-3.5-super-vl:free] The hero is a flat gray box.")
    // objetos nuevos: el resultado original no cambia; el que no tiene imágenes es el mismo
    expect(res.content).toBe("Screenshot of page")
    expect(outs[1]).toBe(plain)
  })

  test("at the local level there is no request: only the text report and the note", async () => {
    const gm = startFakeOpenAI([ok("never")])
    servers.push(gm)
    const v = visionRouter({ level: "local", profiles: { gemini: { ...geminiProfile, baseUrl: gm.url } }, keys: { GEMINI_API_KEY: "g".repeat(24) } })
    const imgs = tempDir()
    const orig = globalThis.fetch
    let fetches = 0
    globalThis.fetch = Object.assign((...a: Parameters<typeof fetch>) => {
      fetches++
      return orig(...a)
    }, orig)
    try {
      let agent: Agent | null = null
      const r = await makeAgent({
        responses: [reply({ think: "look", calls: [{ name: "screenshot", arguments: { focus: "hero" } }] }), reply({ think: "ok", text: "Done." })],
        tools: [fakeShot(imgs)],
        agentOptions: () => ({ imagesDir: imgs, level: () => "local", vision: routerVision(v.router, () => agent?.signal ?? NEVER) }),
      })
      agent = r.agent
      expect(await r.agent.send("check the site")).toBe("done")
      const tool = r.agent.messages.find((m) => m.role === "tool")!
      expect(tool.content.endsWith("\n\nno visual review: no vision model is allowed at the local level")).toBe(true)
      expect(tool.content).toContain("Broken images: hero.jpg")
      expect(v.router.hasAllowed("vision")).toBe(false)
      await r.engine.quit()
    } finally {
      globalThis.fetch = orig
    }
    expect(fetches).toBe(0)
    expect(gm.requests.length).toBe(0)
  })

  test("@shot.png: with a model that sees, the image goes in the user message's parts (inline in the request); with one that does not, its marker and the review", async () => {
    const dir = tempDir()
    const imgs = tempDir()
    writeFileSync(join(dir, "shot.png"), png(8, 8))
    writeFileSync(join(dir, "notes.txt"), "hello\n")
    const x = expandMentionsWithImages("what is wrong in @shot.png? see @notes.txt", dir, { imagesDir: imgs })
    expect(x.images.length).toBe(1)
    expect(x.parts).toEqual([{ type: "image", ref: x.images[0]!, alt: "shot.png" }])
    expect(x.text).toContain('Image: "shot.png" (attached)')
    expect(x.text).toContain('File: "notes.txt"')
    expect(x.text).not.toContain("binary file")
    const marker = imageMarker(x.images[0]!, "shot.png")

    const run = async (model: string, opts: { vision?: boolean }) => {
      const server = startFakeOpenAI([ok("It is a small square.")])
      servers.push(server)
      const config = defaultConfig({ HOME: dir })
      const engine = await startFake({ responses: [], ctx: 32768 })
      const egress = createEgress({ level: () => "any", consent: async () => true, secretValues: () => [], webInLocal: false })
      const provider = new OpenAICompatProvider({ profile: openrouterProfile, key: "k".repeat(20), egress, level: () => "any", baseUrl: server.url, info: (m) => (m === "vl:free" ? { vision: true } : undefined) })
      const reviews: string[] = []
      const agent = new Agent({
        engine,
        tools: new ToolRegistry(),
        policy: new PermissionPolicy(config.permissions, dir),
        config,
        cwd: dir,
        system: "LOCAL",
        ask: async () => "once",
        emit: () => {},
        level: () => "any",
        imagesDir: imgs,
        ...(opts.vision
          ? {
              vision: async (prompt: string, images: ImageRef[]) => {
                reviews.push(prompt, ...images.map((i) => i.path))
                return { text: "A red square.", by: "openrouter · vl:free" }
              },
            }
          : {}),
      })
      await agent.init()
      const cloud = agent.useSession((h) => new CloudSession(h, { router: pinnedRouter(provider, `openrouter:${model}`), system: () => "CLOUD SYS", maxTokens: 4096, outputLimit: () => ({ chars: 40000, lines: 2000 }) }))
      expect(await agent.send(x.text, { parts: x.parts })).toBe("done")
      await engine.quit()
      return { agent, cloud, body: posts(server)[0]!.body, reviews }
    }

    // un modelo que ve: `parts` en el mensaje, sin marcador en el texto, y la imagen en línea en la petición
    const sees = await run("vl:free", { vision: true })
    expect(sees.cloud.seesImages?.()).toBe(true)
    const u1 = sees.agent.messages[1]!
    expect(u1).toMatchObject({ role: "user", parts: x.parts })
    expect(u1.content).not.toContain("[image")
    expect(sees.reviews).toEqual([])
    const sent1 = sees.body.messages.find((m: { role: string }) => m.role === "user")
    expect(sent1.content[0].text).toContain('Image: "shot.png" (attached)')
    expect(sent1.content[1].image_url.url.startsWith("data:image/png;base64,")).toBe(true)

    // uno que no ve: el marcador y la revisión de la sub-llamada en el texto (sin imagen en la petición)
    const blind = await run("m:free", { vision: true })
    expect(blind.cloud.seesImages?.()).toBe(false)
    const u2 = blind.agent.messages[1]!
    expect(u2.content).toContain(marker)
    expect(u2.content).toContain("[vision openrouter · vl:free] A red square.")
    expect(blind.reviews).toEqual([USER_IMAGE_PROMPT, x.images[0]!.path])
    const sent2 = blind.body.messages.find((m: { role: string }) => m.role === "user")
    expect(typeof sent2.content).toBe("string")
    expect(sent2.content).toContain(marker)
    expect(JSON.stringify(blind.body)).not.toContain("image_url")
  })

  test("describeImages: `prompt` replaces the web-page review prompt; without it, VISION_PROMPT(focus)", async () => {
    const ref = storeImage(png(8, 8), tempDir())
    const res: CallResult = { content: "c", status: "ok", ran: false, parts: [{ type: "image", ref }] }
    const prompts: string[] = []
    const run = async (prompt: string) => {
      prompts.push(prompt)
      return { text: "seen", by: "p · m" }
    }
    await describeImages({ results: [res], run, level: "any", focusOf: () => "hero", prompt: () => USER_IMAGE_PROMPT })
    await describeImages({ results: [res], run, level: "any", focusOf: () => "hero" })
    expect(prompts).toEqual([USER_IMAGE_PROMPT, VISION_PROMPT("hero")])
    expect(USER_IMAGE_PROMPT).not.toContain("web page")
  })

  test("a user image to a model that cannot see: the user event counts it and the vision sub-call gets USER_IMAGE_PROMPT", async () => {
    const imgs = tempDir()
    const ref = storeImage(png(8, 8), imgs)
    const prompts: string[] = []
    const r = await makeAgent({
      responses: [reply({ think: "ok", text: "A square." })],
      agentOptions: () => ({
        imagesDir: imgs,
        level: () => "any",
        vision: async (prompt: string) => {
          prompts.push(prompt)
          return { text: "A red square.", by: "p · m" }
        },
      }),
    })
    expect(r.agent.session.seesImages?.() ?? false).toBe(false)
    expect(await r.agent.send("look", { parts: [{ type: "image", ref, alt: "a.png" }, { type: "text", text: "look" }] })).toBe("done")
    expect(prompts).toEqual([USER_IMAGE_PROMPT])
    expect(r.events.find((e) => e.type === "user")).toMatchObject({ type: "user", text: "look", images: 1 })
    await r.engine.quit()
  })

  test("a message without images: the user event has no `images`", async () => {
    const r = await makeAgent({ responses: [reply({ think: "ok", text: "Hi." })] })
    expect(await r.agent.send("hello")).toBe("done")
    const u = r.events.find((e) => e.type === "user")!
    expect("images" in u).toBe(false)
    await r.engine.quit()
  })

  test("no-train without any vision model: no request and the 'no visual review' note", async () => {
    const gq = startFakeOpenAI([ok("never")], { models: { data: [{ id: "qwen/qwen3.8-27b" }, { id: "openai/gpt-oss-20b" }] } })
    servers.push(gq)
    const v = visionRouter({ level: "no-train", profiles: { groq: { ...groqProfile, baseUrl: gq.url } }, keys: { GROQ_API_KEY: "q".repeat(24) } })
    await v.set.get("groq")!.loadModels(NEVER)
    expect(v.set.get("groq")!.models().length).toBe(2)
    expect(v.router.hasAllowed("vision")).toBe(false)
    const ref = storeImage(png(8, 8), tempDir())
    const res: CallResult = { content: "Screenshot of page", status: "ok", ran: true, parts: [{ type: "image", ref }] }
    const [out] = await describeImages({ results: [res], run: routerVision(v.router, () => NEVER), level: "no-train", focusOf: () => "hero" })
    expect(out!.content).toBe("Screenshot of page\n\nno visual review: no vision model is allowed at the no-train level")
    expect(posts(gq).length).toBe(0)
  })
})
