import { describe, expect, test } from "bun:test"
import { chmodSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import type { ImageRef } from "../src/core/conversation"
import { EngineError } from "../src/engine/client"
import { readImageFile } from "../src/tools/view-image"
import { reply } from "./agent-helpers"
import { startUi, type UiRig } from "./ui-helpers"

/** Una PNG mínima de 1×1 (cabecera e IHDR): lo que storeImage necesita para aceptarla. */
const PNG_1x1 = (() => {
  const b = new Uint8Array(64)
  b.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52])
  new DataView(b.buffer).setUint32(16, 1)
  new DataView(b.buffer).setUint32(20, 1)
  return b
})()

/** La ImageRef de un attachImage que salió bien. */
const refOf = (a: { ref: ImageRef } | { error: string }): ImageRef => {
  if (!("ref" in a)) throw new Error(a.error)
  return a.ref
}

/** Una PNG de 1×1 distinta (otro ancho en la cabecera): otra imagen en el almacén. */
const PNG_2x1 = (() => {
  const b = PNG_1x1.slice()
  new DataView(b.buffer).setUint32(16, 2)
  return b
})()

const RESTORE_WARN = "The pasted images were not restored; paste them again."
const warns = (u: UiRig) => u.store.getState().items.filter((it) => it.kind === "notice" && it.text === RESTORE_WARN)

describe("pasted images (SP6 §3.1): the controller", () => {
  test("attachImage stores a path or bytes; submit with images sends them as parts and shows ▣", async () => {
    const u = await startUi({ responses: [reply({ text: "I see it." })] })
    try {
      await u.ready()
      const file = join(u.dir, "shot.png")
      writeFileSync(file, PNG_1x1)
      const a = await u.controller.attachImage({ path: file })
      expect("ref" in a).toBe(true)
      const fromBytes = await u.controller.attachImage({ bytes: PNG_1x1 })
      expect("ref" in fromBytes && fromBytes.ref.sha256).toBe("ref" in a ? a.ref.sha256 : "")
      const bad = await u.controller.attachImage({ path: join(u.dir, "nope.png") })
      expect("error" in bad).toBe(true)
      const notImage = await u.controller.attachImage({ bytes: new Uint8Array([1, 2, 3]) })
      expect("error" in notImage).toBe(true)
      u.controller.submit("what is this [Image #1]", [{ n: 1, ref: refOf(a) }])
      await u.until((x) => x.includes("I see it.") && x.includes("▣ 1 image"), "answer with the image line")
      const user = u.controller.agent!.messages.find((m) => m.role === "user")!
      expect(user.content).toContain("what is this [Image #1]")
      const imgs = user.parts?.filter((p) => p.type === "image") ?? []
      expect(imgs).toHaveLength(1)
      expect(imgs[0]).toMatchObject({ type: "image", alt: "Image #1" })
    } finally {
      await u.close()
    }
  })

  test("a command submitted with images ignores them with a warning", async () => {
    const u = await startUi({ responses: [], height: 100 })
    try {
      await u.ready()
      const a = await u.controller.attachImage({ bytes: PNG_1x1 })
      u.controller.submit("/help", [{ n: 1, ref: refOf(a) }])
      await u.until((x) => x.includes("Images are only sent with messages.") && x.includes("Commands"), "warning and help")
      expect(u.controller.agent!.messages.some((m) => m.role === "user")).toBe(false)
    } finally {
      await u.close()
    }
  })

  test("images queued while busy go out with their message", async () => {
    const u = await startUi({ responses: [reply({ think: "y ".repeat(60), text: "first done" }), reply({ text: "second done" })], tokDelayMs: 3 })
    try {
      await u.ready()
      const a = await u.controller.attachImage({ bytes: PNG_1x1 })
      u.controller.submit("first")
      await u.until((x) => x.includes("thinking…"), "busy")
      u.controller.submit("second [Image #1]", [{ n: 1, ref: refOf(a) }])
      // la cola muestra el texto del segundo mensaje mientras el agente trabaja
      expect(u.store.getState().queued).toEqual(["second [Image #1]"])
      await u.until((x) => x.includes("second done"), "second answer")
      const users = u.controller.agent!.messages.filter((m) => m.role === "user")
      expect(users).toHaveLength(2)
      expect(users[0]!.parts?.some((p) => p.type === "image") ?? false).toBe(false)
      expect(users[1]!.parts?.filter((p) => p.type === "image")).toHaveLength(1)
    } finally {
      await u.close()
    }
  })

  test("each image carries its chip number: the parts follow the order given, with alt Image #n", async () => {
    const u = await startUi({ responses: [reply({ text: "two images" })] })
    try {
      await u.ready()
      const a = refOf(await u.controller.attachImage({ bytes: PNG_1x1 }))
      const b = refOf(await u.controller.attachImage({ bytes: PNG_2x1 }))
      expect(a.sha256).not.toBe(b.sha256)
      u.controller.submit("x [Image #2] y [Image #1]", [
        { n: 2, ref: b },
        { n: 1, ref: a },
      ])
      await u.until((x) => x.includes("two images"), "answer")
      const user = u.controller.agent!.messages.find((m) => m.role === "user")!
      const imgs = user.parts?.filter((p) => p.type === "image") ?? []
      expect(imgs).toEqual([
        { type: "image", ref: b, alt: "Image #2" },
        { type: "image", ref: a, alt: "Image #1" },
      ])
    } finally {
      await u.close()
    }
  })

  test("a pasted image and an @image.png mention: the pasted one goes first", async () => {
    const u = await startUi({ responses: [reply({ text: "both seen" })] })
    try {
      await u.ready()
      writeFileSync(join(u.dir, "pic.png"), PNG_2x1)
      const a = refOf(await u.controller.attachImage({ bytes: PNG_1x1 }))
      u.controller.submit("compare [Image #1] with @pic.png", [{ n: 1, ref: a }])
      await u.until((x) => x.includes("both seen"), "answer")
      const user = u.controller.agent!.messages.find((m) => m.role === "user")!
      const imgs = user.parts?.filter((p) => p.type === "image") ?? []
      expect(imgs).toHaveLength(2)
      expect(imgs[0]).toEqual({ type: "image", ref: a, alt: "Image #1" })
      expect(imgs[1]).toMatchObject({ type: "image", alt: "pic.png" })
      expect(imgs[1]!.type === "image" && imgs[1]!.ref.sha256).not.toBe(a.sha256)
    } finally {
      await u.close()
    }
  })

  test("an interrupted question goes back to the input; with pasted images, one warning that they were not restored", async () => {
    const u = await startUi({ responses: ["never", "never"] })
    try {
      await u.ready()
      const engine = u.controller.engine!
      const orig = engine.mfeed.bind(engine)
      // Esc mientras se lee la pregunta (el motor contesta ERR INT sin tocar la caché, como el real)
      engine.mfeed = (text: string) => {
        if (text.includes("stop here")) {
          u.controller.interrupt()
          return Promise.reject(new EngineError("INT", []))
        }
        return orig(text)
      }
      // sin imágenes: vuelve a la entrada sin aviso
      u.controller.submit("plain, stop here")
      await u.until(() => u.store.getState().inputRestore?.text === "plain, stop here" && !u.controller.busy, "plain text back")
      expect(warns(u)).toHaveLength(0)
      const a = refOf(await u.controller.attachImage({ bytes: PNG_1x1 }))
      u.controller.submit("look [Image #1], stop here", [{ n: 1, ref: a }])
      await u.until(() => u.store.getState().inputRestore?.text === "look [Image #1], stop here" && !u.controller.busy, "text back")
      await u.until((x) => x.includes(RESTORE_WARN), "warning")
      expect(warns(u)).toHaveLength(1)
      expect(u.controller.agent!.messages.some((m) => m.role === "user")).toBe(false)
    } finally {
      await u.close()
    }
  })

  test("/undo of a turn with pasted images returns the question and warns that the images were not restored", async () => {
    const u = await startUi({
      responses: [reply({ calls: [{ name: "write_file", arguments: { path: "out.txt", content: "o" } }] }), reply({ text: "Written." })],
      skipPermissions: true,
      height: 60,
    })
    try {
      await u.ready()
      const a = refOf(await u.controller.attachImage({ bytes: PNG_1x1 }))
      u.controller.submit("write what [Image #1] says", [{ n: 1, ref: a }])
      await u.until((x) => x.includes("Written.") && !u.controller.busy && (u.controller.agent?.checkpoints.length ?? 0) > 0, "turn with a checkpoint")
      expect(warns(u)).toHaveLength(0)
      await u.controller.command("undo", "")
      expect(u.store.getState().inputRestore?.text).toBe("write what [Image #1] says")
      expect(warns(u)).toHaveLength(1)
    } finally {
      await u.close()
    }
  })

  test("an image file that cannot be opened says why (not 'file not found')", async () => {
    const u = await startUi({ responses: [] })
    try {
      await u.ready()
      const file = join(u.dir, "locked.png")
      writeFileSync(file, PNG_1x1)
      expect(() => readImageFile(join(u.dir, "missing.png"))).toThrow("file not found")
      // root abre cualquier archivo: ahí no hay error de permisos que probar
      if (process.getuid?.() === 0) return
      chmodSync(file, 0o000)
      expect(() => readImageFile(file)).toThrow("permission denied")
      const r = await u.controller.attachImage({ path: file })
      expect(r).toEqual({ error: "permission denied" })
    } finally {
      await u.close()
    }
  })

  test("notice shows a warn line in the transcript", async () => {
    const u = await startUi({ responses: [] })
    try {
      await u.ready()
      u.controller.notice("clipboard has no image")
      await u.until((x) => x.includes("clipboard has no image"), "notice")
      expect(u.store.getState().items.some((it) => it.kind === "notice" && it.level === "warn" && it.text === "clipboard has no image")).toBe(true)
    } finally {
      await u.close()
    }
  })
})
