import { describe, expect, test } from "bun:test"
import { mkdirSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { createElement } from "react"
import { act } from "react"
import { TextAttributes } from "@opentui/core"
import { testRender } from "@opentui/react/test-utils"
import type { AgentEvent, PermissionRequest } from "../src/agent/events"
import { renderConversation } from "../src/agent/template"
import { defaultConfig } from "../src/config"
import type { ImageRef, Msg } from "../src/core/conversation"
import { ToolRunner } from "../src/core/tool-runner"
import { imageMarker, readImage, storeImage } from "../src/images"
import { createEgress, type EgressContext } from "../src/net/egress"
import { PermissionPolicy } from "../src/permissions"
import { Estimator, IMAGE_TOKENS, MARGIN } from "../src/providers/estimate"
import { localView } from "../src/providers/local"
import { toOpenAIMessages } from "../src/providers/openai-translate"
import { ToolRegistry } from "../src/tools/registry"
import type { Tool, ToolOutput } from "../src/tools/types"
import { App, type AppActions } from "../src/ui/App"
import { initialState, UiStore } from "../src/ui/state"
import { makeAgent, reply } from "./agent-helpers"
import { tempDir } from "./helpers"

const png = (w: number, h: number) => {
  const b = new Uint8Array(64)
  b.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52])
  new DataView(b.buffer).setUint32(16, w)
  new DataView(b.buffer).setUint32(20, h)
  return b
}

/** Una herramienta de imagen falsa: guarda una o dos PNG y regresa sus partes; la primera con su marcador en la salida
 * (como screenshot/view_image), la segunda sin él (localView y la traducción lo agregan). */
function shotTool(dir: string, sizes: [number, number][] = [[1440, 900]]): Tool {
  return {
    spec: { name: "shot", description: "Take a test screenshot.", parameters: { type: "object", properties: {} } },
    kind: "read",
    icon: "▣",
    summary: () => "page",
    paths: () => [],
    async run(): Promise<ToolOutput> {
      const refs = sizes.map(([w, h]) => storeImage(png(w, h), dir))
      return { ok: true, output: `Screenshot taken.\n  ${imageMarker(refs[0]!, "desktop.png")}`, parts: refs.map((ref) => ({ type: "image" as const, ref })) }
    },
  }
}

describe("images", () => {
  test("stored by content, private, verified on read", () => {
    const dir = tempDir()
    const ref = storeImage(png(1440, 900), dir)
    expect(ref).toMatchObject({ mime: "image/png", width: 1440, height: 900, bytes: 64 })
    expect(ref.path).toBe(join(dir, `${ref.sha256}.png`))
    expect(statSync(ref.path).mode & 0o777).toBe(0o600)
    expect(readImage(ref)).toEqual(png(1440, 900))
    writeFileSync(ref.path, "tampered")
    expect(() => readImage(ref)).toThrow("does not match")
    expect(() => storeImage(new Uint8Array([1, 2, 3]), dir)).toThrow()
    expect(imageMarker(ref, "desktop.png")).toBe(`[image desktop.png ${ref.path} 1440x900, 0 KB]`)
  })

  test("translation: inline only for the last two steps with images and only if the model sees", () => {
    const dir = tempDir()
    const refs = [1, 2, 3].map((i) => storeImage(png(10 * i, 10), dir))
    const step = (i: number): Msg[] => [
      { role: "assistant", content: "", toolCalls: [{ id: `c${i}`, name: "screenshot", arguments: {} }] },
      { role: "tool", content: "shot", toolCallId: `c${i}`, parts: [{ type: "image", ref: refs[i - 1]! }] },
    ]
    const msgs: Msg[] = [{ role: "system", content: "" }, { role: "user", content: "q" }, ...step(1), ...step(2), ...step(3)]
    const seen = toOpenAIMessages(msgs, "S", { key: "k", vision: true }).messages
    const imgMsgs = seen.filter((m) => m.role === "user" && Array.isArray(m.content))
    expect(imgMsgs.length).toBe(2)
    expect((imgMsgs[0]!.content as { type: string; text?: string }[])[0]).toEqual({ type: "text", text: "Screenshots from call c2" })
    expect(((imgMsgs[0]!.content as { image_url?: { url: string } }[])[1]!.image_url!.url).startsWith("data:image/png;base64,")).toBe(true)
    const tool1 = seen.find((m) => m.role === "tool" && m.tool_call_id === "c1")!
    expect(tool1.content).toContain(`[image ${refs[0]!.path}`)
    const blind = toOpenAIMessages(msgs, "S", { key: "k", vision: false }).messages
    expect(blind.some((m) => Array.isArray(m.content))).toBe(false)
  })

  test("ToolRunner: one image event per image of a result, and the parts reach the CallResult", async () => {
    const dir = tempDir()
    const imgs = tempDir()
    const config = defaultConfig({ HOME: dir })
    const events: AgentEvent[] = []
    let seq = 0
    const runner = new ToolRunner({
      cwd: dir,
      config,
      tools: new ToolRegistry([shotTool(imgs, [[1440, 900], [390, 844]])]),
      policy: new PermissionPolicy(config.permissions, dir, { protectedDirs: [join(dir, ".config", "chimp")] }),
      ask: async (_r: PermissionRequest) => "once",
      emit: (e) => events.push(e),
      safeEmit: (e) => events.push(e),
      id: (p) => `${p}${++seq}`,
      interrupted: false,
      signal: new AbortController().signal,
      maxOutputChars: () => config.toolOutputMaxChars,
    })
    const [res] = await runner.run([{ ok: true, name: "shot", arguments: {}, raw: "", callId: "call_1" }])
    expect(res!.status).toBe("ok")
    expect(res!.parts?.map((p) => (p.type === "image" ? [p.ref.width, p.ref.height] : null))).toEqual([
      [1440, 900],
      [390, 844],
    ])
    const shown = events.filter((e): e is Extract<AgentEvent, { type: "image" }> => e.type === "image")
    const toolId = (events.find((e) => e.type === "tool-start") as { id: string }).id
    // la etiqueta: la del marcador que escribió la herramienta; sin marcador, el nombre del archivo
    expect(shown.map((e) => [e.toolId, e.label, e.ref.height])).toEqual([
      [toolId, "desktop.png", 900],
      [toolId, `${shown[1]!.ref.sha256}.png`, 844],
    ])
    // después del tool-end (la tarjeta ya existe)
    expect(events.findIndex((e) => e.type === "image")).toBeGreaterThan(events.findIndex((e) => e.type === "tool-end"))
  })

  test("local session: an image result is its content plus the marker (never bytes); the cache equals the template, also after a resume with the file gone", async () => {
    const imgs = tempDir()
    const r = await makeAgent({
      responses: [reply({ think: "look", calls: [{ name: "shot", arguments: {} }] }), reply({ think: "seen", text: "I see it." }), reply({ think: "again", text: "Still here." })],
      tools: [shotTool(imgs, [[1440, 900], [390, 844]])],
      agentOptions: () => ({ imagesDir: imgs }),
    })
    expect(await r.agent.send("look")).toBe("done")
    const tool = r.agent.messages.find((m) => m.role === "tool")!
    expect(tool.role === "tool" && tool.parts?.length).toBe(2)
    const refs = (tool as { parts: { ref: ImageRef }[] }).parts.map((p) => p.ref)
    // el mensaje guarda solo el contenido de la herramienta: el marcador que faltaba lo agrega localView
    expect(tool.content).not.toContain(refs[1]!.path)
    const view = (msgs: Msg[]) => renderConversation(localView(msgs), r.tools.specs(), { addGenerationPrompt: false, think: r.agent.think })
    const d = await r.dump()
    expect(d).toBe(view(r.agent.messages))
    expect(d).toContain(`[image desktop.png ${refs[0]!.path} 1440x900, 0 KB]`)
    expect(d).toContain(`[image ${refs[1]!.path} 390x844, 0 KB]`)
    expect(d).not.toContain("base64")
    expect(d.split(refs[0]!.path).length).toBe(2) // el marcador de la herramienta no se repite
    // localView no cambia los mensajes en su lugar
    expect(r.agent.messages.find((m) => m.role === "tool")!.content).toBe(tool.content)
    // /resume de un archivo de sesión (objetos nuevos) con las imágenes borradas: sin caída, mismas referencias
    for (const ref of refs) unlinkSync(ref.path)
    const saved = JSON.parse(JSON.stringify(r.agent.messages)) as Msg[]
    await r.agent.restore(saved)
    expect(r.agent.messages.find((m) => m.role === "tool")).toMatchObject({ parts: [{ ref: refs[0] }, { ref: refs[1] }] })
    expect(await r.dump()).toBe(view([...r.agent.messages, { role: "user", content: "" }]).slice(0, -"<|im_start|>user\n<|im_end|>\n".length))
    expect(await r.agent.send("again")).toBe("done")
    expect(await r.dump()).toBe(view(r.agent.messages))
    // en la nube, la imagen que ya no está se dice en su lugar
    const cloud = toOpenAIMessages(r.agent.messages, "S", { key: "k", vision: true }).messages
    const shots = cloud.find((m) => m.role === "user" && Array.isArray(m.content))!.content as { type: string; text?: string }[]
    expect(shots.map((p) => p.text)).toEqual(["Screenshots from call call_1", `[image missing: ${refs[0]!.path}]`, `[image missing: ${refs[1]!.path}]`])
    await r.engine.quit()
  })

  test("tool card: one ▣ line per image with its size; a link when the terminal has them, else the path in grey", async () => {
    const store = new UiStore(initialState({ cwd: "/home/u/proj", model: "qwen3-30b-a3b-q4km", theme: "tokyo-night", think: true, expectedLoadMs: 0, now: 0 }))
    store.dispatch({ type: "ready", ctx: 32768 })
    const noop: AppActions = { submit() {}, interrupt() {}, answerPermission() {}, answerChoice() {}, pickModel() {}, exit: async () => {}, searchFiles: async () => ({ paths: [], partial: false }) }
    const t = await testRender(createElement(App, { store, actions: noop, animate: false, permissionArmMs: 0 }), { width: 100, height: 30, exitOnCtrlC: false })
    try {
      const ref = (h: number, bytes: number): ImageRef => ({ path: `/home/u/.local/share/chimp/images/${"ab".repeat(32)}.jpg`, sha256: "ab".repeat(32), mime: "image/jpeg", width: 1440, height: h, bytes })
      await act(async () => {
        store.dispatch({ type: "tool-start", id: "t1", name: "screenshot", icon: "▣", summary: "http://localhost:3000", args: {} })
        store.dispatch({ type: "tool-end", id: "t1", ok: true, denied: false, output: "Screenshot of http://localhost:3000", durationMs: 1200 })
        store.dispatch({ type: "image", toolId: "t1", ref: ref(900, 188_416), label: "desktop.jpg" })
        store.dispatch({ type: "image", toolId: "t1", ref: { ...ref(3120, 2_516_582), width: 390 }, label: "mobile.jpg" })
        await t.renderOnce()
      })
      // el renderer de prueba anuncia enlaces (OSC 8): el nombre es el enlace y la ruta no se repite
      expect(t.renderer.capabilities?.hyperlinks).toBe(true)
      let f = t.captureCharFrame()
      expect(f).toContain("▣ desktop.jpg 1440×900 · 184 KB ")
      expect(f).toContain("▣ mobile.jpg 390×3120 · 2.4 MB ")
      expect(f).not.toContain("/home/u/.local/share/chimp/images/")
      const linked = t.captureSpans().lines.flatMap((l) => l.spans).find((s) => s.text.includes("desktop.jpg"))!
      expect(linked.attributes & TextAttributes.UNDERLINE).toBeTruthy()
      // una terminal sin enlaces (la detección puede llegar después del primer cuadro): la ruta va en gris después
      const caps = t.renderer.capabilities!
      Object.defineProperty(t.renderer, "capabilities", { get: () => ({ ...caps, hyperlinks: false }), configurable: true })
      await act(async () => {
        t.renderer.emit("capabilities")
      })
      await act(async () => {
        await t.renderOnce()
      })
      f = t.captureCharFrame()
      // la ruta no cabe: OpenTUI la recorta por en medio y deja el nombre del archivo
      expect(f).toContain("▣ desktop.jpg 1440×900 · 184 KB  /home/u/.loc")
      expect(f).toContain("abab.jpg │")
      const spans = t.captureSpans().lines.flatMap((l) => l.spans)
      const path = spans.find((s) => s.text.includes("/home/u/.loc"))!
      const label = spans.find((s) => s.text.includes("desktop.jpg"))!
      expect(path.fg.toInts()).not.toEqual(label.fg.toInts())
    } finally {
      await t.dispose()
    }
  })
})

describe("images: estimates, egress and the store", () => {
  const ref = (dir: string, w: number) => storeImage(png(w, 10), dir)

  test("estimator: IMAGE_TOKENS only for the images that go inline (two last steps, and only if the model sees)", () => {
    const dir = tempDir()
    const r = [1, 2, 3].map((i) => ref(dir, i))
    const msgs: Msg[] = [{ role: "system", content: "" }]
    r.forEach((x, i) => msgs.push({ role: "assistant", content: "", toolCalls: [{ id: `c${i}`, name: "shot", arguments: {} }] }, { role: "tool", content: "", toolCallId: `c${i}`, parts: [{ type: "image", ref: x }] }))
    const sees = new Estimator(() => true).estimate("p:m", msgs, "", 0)
    const blind = new Estimator(() => false).estimate("p:m", msgs, "", 0)
    expect(sees).toBeGreaterThanOrEqual(Math.ceil(2 * IMAGE_TOKENS * MARGIN))
    expect(sees).toBeLessThan(Math.ceil(3 * IMAGE_TOKENS * MARGIN))
    expect(blind).toBeLessThan(IMAGE_TOKENS)
    // anclado: un paso nuevo con imagen saca de la línea al más viejo (las imágenes en línea siguen siendo dos)
    const e = new Estimator(() => true)
    const long: Msg[] = [msgs[0]!, { role: "user", content: "x".repeat(3000) }, ...msgs.slice(1)]
    const anchored = 2 * IMAGE_TOKENS + 1000
    e.anchor("p:m", anchored, long, "", 0)
    const more: Msg[] = [...long, { role: "assistant", content: "", toolCalls: [{ id: "c9", name: "shot", arguments: {} }] }, { role: "tool", content: "", toolCallId: "c9", parts: [{ type: "image", ref: ref(dir, 9) }] }]
    const next = e.estimate("p:m", more, "", 0)
    expect(next).toBeGreaterThan(Math.ceil(anchored * MARGIN))
    expect(next).toBeLessThan(Math.ceil((anchored + 200) * MARGIN))
  })

  test("egress: a 2 MB inline image goes out intact and fast; keys elsewhere are still redacted", async () => {
    const sent: string[] = []
    const ctx: EgressContext = {
      level: () => "any",
      consent: async () => true,
      secretValues: () => [],
      webInLocal: false,
      resolve: async () => ["93.184.216.34"],
      fetchImpl: (async (_u: string | URL, init?: RequestInit) => {
        sent.push(init?.body as string)
        return new Response("ok")
      }) as typeof fetch,
    }
    const eg = createEgress(ctx)
    // 2 MB menos 2 bytes: múltiplo de 3, así el base64 no lleva "=" y el "+AIza…" de abajo sigue siendo base64 estricto
    const bytes = new Uint8Array(2 * 1024 * 1024 - 2)
    for (let i = 0; i < bytes.length; i++) bytes[i] = (i * 2654435761) >>> 24
    // un "+AIza…" dentro del base64 tiene la forma de una llave de Google: no debe tocarse
    const fake = `+AIza${"Bq".repeat(18)}`
    const url = `data:image/png;base64,${Buffer.from(bytes).toString("base64")}${fake}`
    const body = JSON.stringify({ model: "m", messages: [{ role: "user", content: [{ type: "text", text: `Screenshots from call c1 ${fake.slice(1)}` }, { type: "image_url", image_url: { url } }] }] })
    const t0 = performance.now()
    await eg({ url: "https://openrouter.ai/api/v1/chat/completions", init: { method: "POST", body }, provider: { id: "openrouter", host: "openrouter.ai", dataPolicy: "trains" } }, "llm")
    const ms = performance.now() - t0
    const out = JSON.parse(sent[0]!) as { messages: { content: { text?: string; image_url?: { url: string } }[] }[] }
    expect(out.messages[0]!.content[1]!.image_url!.url === url).toBe(true)
    expect(out.messages[0]!.content[0]!.text).toBe("Screenshots from call c1 [REDACTED:google]")
    expect(ms).toBeLessThan(1500)
    // el mismo texto fuera de una "url" (p. ej. el contenido de una herramienta) sí se redacta
    sent.length = 0
    await eg({ url: "https://openrouter.ai/api/v1/chat/completions", init: { method: "POST", body: JSON.stringify({ messages: [{ role: "tool", content: url }] }) }, provider: { id: "openrouter", host: "openrouter.ai", dataPolicy: "trains" } }, "llm")
    expect(sent[0]).toContain("[REDACTED:google]")
  })

  test("store: never through a symbolic link, size cap, the same content is written once", () => {
    const root = tempDir()
    const real = join(root, "real")
    mkdirSync(real)
    const link = join(root, "link")
    symlinkSync(real, link)
    expect(() => storeImage(png(5, 5), link)).toThrow("symbolic link")
    const dir = join(root, "images")
    const a = storeImage(png(5, 5), dir)
    expect(statSync(dir).mode & 0o777).toBe(0o700)
    const b = storeImage(png(5, 5), dir)
    expect(b).toEqual(a)
    // un enlace en lugar del archivo: readImage no lo sigue; storeImage lo reemplaza por el archivo real
    unlinkSync(a.path)
    writeFileSync(join(root, "other.png"), png(5, 5))
    symlinkSync(join(root, "other.png"), a.path)
    expect(() => readImage(a)).toThrow()
    storeImage(png(5, 5), dir)
    expect(statSync(a.path).isFile() && readImage(a).length).toBe(64)
    const big = new Uint8Array(20 * 1024 * 1024 + 1)
    big.set(png(5, 5))
    expect(() => storeImage(big, dir)).toThrow("larger than")
  })
})
