import { describe, expect, test } from "bun:test"
import { chmodSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import type { ImageRef } from "../src/core/conversation"
import { EngineError } from "../src/engine/client"
import { readImageFile } from "../src/tools/view-image"
import type { InputHistory } from "../src/ui/history-store"
import { act } from "react"
import { reply } from "./agent-helpers"
import { tempDir } from "./helpers"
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

  test("Esc drops the queued messages (with their pasted images) with one warning; an empty queue says nothing", async () => {
    const u = await startUi({ responses: [reply({ think: "y ".repeat(200), text: "first done" }), reply({ text: "later" })], tokDelayMs: 3 })
    const dropped = () => u.store.getState().items.filter((it) => it.kind === "notice" && /queued messages? dropped/.test(it.text))
    try {
      await u.ready()
      const a = await u.controller.attachImage({ bytes: PNG_1x1 })
      u.controller.submit("first")
      await u.until((x) => x.includes("thinking…"), "busy")
      u.controller.submit("second")
      u.controller.submit("third [Image #1]", [{ n: 1, ref: refOf(a) }])
      expect(u.store.getState().queued).toEqual(["second", "third [Image #1]"])
      u.controller.interrupt()
      expect(u.store.getState().queued).toEqual([])
      expect(dropped()).toEqual([expect.objectContaining({ kind: "notice", level: "warn", text: "2 queued messages dropped." })])
      await u.until(() => !u.controller.busy, "idle")
      // sin cola: Esc no avisa nada más
      u.controller.interrupt()
      expect(dropped()).toHaveLength(1)
      expect(u.controller.agent!.messages.filter((m) => m.role === "user").map((m) => m.content)).not.toContain("second")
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

/** Las partes de imagen del primer mensaje del usuario. */
const userImages = (u: UiRig) => u.controller.agent!.messages.find((m) => m.role === "user")!.parts?.filter((p) => p.type === "image") ?? []
const paste = (u: UiRig, text: string) =>
  act(async () => {
    await u.t.mockInput.pasteBracketedText(text)
  })
const notices = (u: UiRig, prefix: string) => u.store.getState().items.filter((it) => it.kind === "notice" && it.text.startsWith(prefix))
const altV = (u: UiRig) => u.key((m) => m.pressKey("v", { meta: true }))
/** El texto del editor de la entrada (el enfocado), tal cual. */
const inputText = (u: UiRig) => u.t.renderer.currentFocusedEditor?.plainText ?? ""
const LATE_WARN = "The image arrived after the message was sent; paste it again."
const LATE_TEXT_WARN = "The clipboard text arrived after the message was sent; paste it again."
/** Un historial de la entrada en memoria, con estas entradas (de la más vieja a la más nueva). */
const memHistory = (seed: string[]): InputHistory => {
  const list = [...seed]
  return { entries: () => [...list], add: (e) => void list.push(e) }
}
/** Cuenta las lecturas de la imagen del portapapeles y guarda la última promesa (para esperarla sin dormir). */
function spyReadImage(u: UiRig) {
  const orig = u.clipboard.readImage
  let n = 0
  let last: Promise<Uint8Array | null> = Promise.resolve(null)
  u.clipboard.readImage = () => {
    n++
    last = orig()
    return last
  }
  return { calls: () => n, last: () => last }
}

describe("pasted images (SP6 §3.1): the input", () => {
  test("a pasted image path becomes an [Image #1] chip and is sent as an image part", async () => {
    const u = await startUi({ responses: [reply({ text: "I see it." })] })
    try {
      await u.ready()
      await u.until((x) => x.includes("Ask chimp"), "first frame")
      const file = join(u.dir, "shot.png")
      writeFileSync(file, PNG_1x1)
      await paste(u, file)
      await u.until((x) => x.includes("[Image #1]"), "chip")
      expect(u.frame()).not.toContain("shot.png")
      await u.key("return")
      await u.until((x) => x.includes("I see it.") && x.includes("▣ 1 image"), "answer with the image line")
      expect(userImages(u)).toHaveLength(1)
      expect(userImages(u)[0]).toMatchObject({ type: "image", alt: "Image #1" })
    } finally {
      await u.close()
    }
  })

  test("two pasted paths (one quoted, with a space) become two chips, sent in order as Image #1 and Image #2", async () => {
    const u = await startUi({ responses: [reply({ text: "two seen" })] })
    try {
      await u.ready()
      await u.until((x) => x.includes("Ask chimp"), "first frame")
      const a = join(u.dir, "a.png")
      const b = join(u.dir, "my shot.png")
      writeFileSync(a, PNG_1x1)
      writeFileSync(b, PNG_2x1)
      await paste(u, `${a} "${b}"`)
      await u.until((x) => x.includes("[Image #1] [Image #2]"), "two chips")
      expect(inputText(u)).toBe("[Image #1] [Image #2] ")
      await u.key("return")
      await u.until((x) => x.includes("two seen"), "answer")
      const imgs = userImages(u)
      expect(imgs.map((p) => p.type === "image" && p.alt)).toEqual(["Image #1", "Image #2"])
      expect(imgs[0]!.type === "image" && imgs[1]!.type === "image" && imgs[0]!.ref.sha256 !== imgs[1]!.ref.sha256).toBe(true)
    } finally {
      await u.close()
    }
  })

  test("one good and one bad path in the same paste: the bad one goes in as pasted, the good one as a chip", async () => {
    const u = await startUi({ responses: [] })
    try {
      await u.ready()
      await u.until((x) => x.includes("Ask chimp"), "first frame")
      const bad = join(u.dir, "gone.png")
      const good = join(u.dir, "a.png")
      writeFileSync(good, PNG_1x1)
      await u.type("see ")
      await paste(u, `${bad} ${good}`)
      await u.until((x) => x.includes("[Image #1]") && x.includes("Could not attach"), "chip and notice")
      expect(inputText(u)).toBe(`see ${bad} [Image #1] `)
      expect(notices(u, "Could not attach")).toHaveLength(1)
    } finally {
      await u.close()
    }
  })

  test("an image path that cannot be attached is pasted as is, with a notice", async () => {
    const u = await startUi({ responses: [reply({ text: "ok then" })] })
    try {
      await u.ready()
      await u.until((x) => x.includes("Ask chimp"), "first frame")
      const file = join(u.dir, "nope.png")
      // con texto antes: una entrada que empieza con "/" sería un comando
      await u.type("see ")
      await paste(u, file)
      await u.until((x) => x.includes("Could not attach") && x.includes("nope.png"), "notice and text")
      expect(notices(u, "Could not attach")).toHaveLength(1)
      expect(u.frame()).not.toContain("[Image #")
      // exactamente lo pegado, sin un espacio de más
      expect(inputText(u)).toBe(`see ${file}`)
      await u.key("return")
      await u.until((x) => x.includes("ok then"), "answer")
      const user = u.controller.agent!.messages.find((m) => m.role === "user")!
      expect(user.content).toContain(`see ${file}`)
      expect(userImages(u)).toHaveLength(0)
    } finally {
      await u.close()
    }
  })

  test("pasted plain text goes in as is, without chips", async () => {
    const u = await startUi({ responses: [] })
    try {
      await u.ready()
      await u.until((x) => x.includes("Ask chimp"), "first frame")
      await paste(u, "just some words.png and more")
      await u.until((x) => x.includes("just some words.png and more"), "text")
      expect(u.frame()).not.toContain("[Image #")
    } finally {
      await u.close()
    }
  })

  test("multi-line plain text and a mixed paste (an image path and a word) follow the normal paste", async () => {
    const u = await startUi({ responses: [] })
    try {
      await u.ready()
      await u.until((x) => x.includes("Ask chimp"), "first frame")
      const file = join(u.dir, "a.png")
      writeFileSync(file, PNG_1x1)
      await paste(u, "first line\nsecond line.png")
      await u.until((x) => x.includes("second line.png"), "multi-line text")
      expect(inputText(u)).toBe("first line\nsecond line.png")
      await paste(u, ` ${file} word`)
      await u.until((x) => x.includes("word"), "mixed text")
      expect(inputText(u)).toBe(`first line\nsecond line.png ${file} word`)
      expect(u.frame()).not.toContain("[Image #")
      expect(notices(u, "Could not attach")).toHaveLength(0)
    } finally {
      await u.close()
    }
  })

  test("Alt+V attaches the clipboard image; without one it says so", async () => {
    const u = await startUi({ responses: [] })
    try {
      await u.ready()
      await u.until((x) => x.includes("Ask chimp"), "first frame")
      u.clipboard.image = PNG_1x1
      await altV(u)
      await u.until((x) => x.includes("[Image #1]"), "chip")
      // la tecla no llega al editor como una "v"
      expect(inputText(u)).toBe("[Image #1] ")
      u.clipboard.image = null
      await altV(u)
      await u.until((x) => x.includes("no image in the clipboard"), "notice")
      expect(inputText(u)).toBe("[Image #1] ")
    } finally {
      await u.close()
    }
  })

  test("an empty paste attaches the clipboard image; without one it does nothing", async () => {
    const u = await startUi({ responses: [] })
    try {
      await u.ready()
      await u.until((x) => x.includes("Ask chimp"), "first frame")
      u.clipboard.image = null
      const probe = spyReadImage(u)
      await paste(u, "")
      // la lectura del portapapeles termina (sin imagen): nada más queda pendiente
      expect(probe.calls()).toBe(1)
      await act(async () => {
        await probe.last()
      })
      expect(notices(u, "no image")).toHaveLength(0)
      expect(inputText(u)).toBe("")
      u.clipboard.image = PNG_1x1
      await paste(u, "")
      await u.until((x) => x.includes("[Image #1]"), "chip")
      expect(notices(u, "no image")).toHaveLength(0)
    } finally {
      await u.close()
    }
  })

  test("a whitespace-only paste is a normal paste: the clipboard image is not read", async () => {
    const u = await startUi({ responses: [] })
    try {
      await u.ready()
      await u.until((x) => x.includes("Ask chimp"), "first frame")
      u.clipboard.image = PNG_1x1
      const probe = spyReadImage(u)
      await u.type("a")
      await paste(u, "  \n")
      await u.type("b")
      await u.until((x) => x.includes("b"), "text after the paste")
      expect(probe.calls()).toBe(0)
      expect(inputText(u)).toBe("a  \nb")
      expect(u.frame()).not.toContain("[Image #")
    } finally {
      await u.close()
    }
  })

  test("an image that arrives after Enter is dropped with a notice (no chip in the new input, not sent)", async () => {
    const u = await startUi({ responses: [reply({ text: "text only" })] })
    try {
      await u.ready()
      await u.until((x) => x.includes("Ask chimp"), "first frame")
      let release!: (b: Uint8Array | null) => void
      const pending = new Promise<Uint8Array | null>((r) => {
        release = r
      })
      u.clipboard.readImage = () => pending
      await u.type("hello")
      await altV(u)
      await u.key("return")
      await u.until((x) => x.includes("text only") && !u.controller.busy, "answer")
      await act(async () => {
        release(PNG_1x1)
        await pending
      })
      await u.until((x) => x.includes(LATE_WARN), "late notice")
      expect(notices(u, LATE_WARN)).toHaveLength(1)
      expect(inputText(u)).toBe("")
      expect(userImages(u)).toHaveLength(0)
    } finally {
      await u.close()
    }
  })

  test("a returned question with [Image #1] plus a new paste: the new chip is [Image #2], the only image sent; the dangling chip is noticed", async () => {
    const u = await startUi({ responses: [reply({ text: "got it" })] })
    try {
      await u.ready()
      await u.until((x) => x.includes("Ask chimp"), "first frame")
      await act(async () => {
        u.store.dispatch({ type: "user-returned", text: "see [Image #1] and " })
      })
      await u.until((x) => x.includes("see [Image #1] and"), "returned question")
      u.clipboard.image = PNG_1x1
      await altV(u)
      await u.until((x) => x.includes("[Image #2]"), "new chip")
      expect(inputText(u)).toBe("see [Image #1] and [Image #2] ")
      await u.key("return")
      await u.until((x) => x.includes("got it"), "answer")
      expect(userImages(u)).toEqual([expect.objectContaining({ type: "image", alt: "Image #2" })])
      expect(notices(u, "Image #1 is not attached (paste it again).")).toHaveLength(1)
    } finally {
      await u.close()
    }
  })

  test("a history entry with [Image #1] plus a new paste: the new chip is [Image #2], the only image sent", async () => {
    const u = await startUi({ responses: [reply({ text: "first seen" }), reply({ text: "second seen" })] })
    try {
      await u.ready()
      await u.until((x) => x.includes("Ask chimp"), "first frame")
      u.clipboard.image = PNG_1x1
      await u.type("look ")
      await altV(u)
      await u.until((x) => x.includes("[Image #1]"), "chip")
      await u.key("return")
      await u.until((x) => x.includes("first seen") && !u.controller.busy, "first answer")
      await u.key("up")
      await u.until(() => inputText(u) === "look [Image #1] ", "history entry")
      u.clipboard.image = PNG_2x1
      await altV(u)
      await u.until((x) => x.includes("[Image #2]"), "new chip")
      expect(inputText(u)).toBe("look [Image #1] [Image #2] ")
      await u.key("return")
      await u.until((x) => x.includes("second seen"), "second answer")
      const second = u.controller.agent!.messages.filter((m) => m.role === "user")[1]!
      const imgs = second.parts?.filter((p) => p.type === "image") ?? []
      expect(imgs).toEqual([expect.objectContaining({ type: "image", alt: "Image #2" })])
      expect(notices(u, "Image #1 is not attached")).toHaveLength(1)
    } finally {
      await u.close()
    }
  })

  test("a chip deleted from the text before Enter sends no image", async () => {
    const u = await startUi({ responses: [reply({ text: "no picture" })] })
    try {
      await u.ready()
      await u.until((x) => x.includes("Ask chimp"), "first frame")
      u.clipboard.image = PNG_1x1
      await altV(u)
      await u.until((x) => x.includes("[Image #1]"), "chip")
      for (let i = 0; i < "[Image #1] ".length; i++) await u.key((m) => m.pressBackspace())
      await u.type("hello")
      await u.until((x) => x.includes("hello") && !x.includes("[Image #1]"), "chip gone")
      await u.key("return")
      await u.until((x) => x.includes("no picture"), "answer")
      expect(userImages(u)).toHaveLength(0)
      expect(u.frame()).not.toContain("▣")
    } finally {
      await u.close()
    }
  })

  test("right-click without a selection attaches a clipboard image (and pastes no text)", async () => {
    const u = await startUi({ responses: [] })
    try {
      await u.ready()
      await u.until((x) => x.includes("Ask chimp"), "first frame")
      u.clipboard.image = PNG_1x1
      u.clipboard.text = "should not be pasted"
      await act(async () => {
        await u.t.mockMouse.click(5, 5, 2)
      })
      await u.until((x) => x.includes("[Image #1]"), "chip")
      expect(u.frame()).not.toContain("should not be pasted")
    } finally {
      await u.close()
    }
  })

  test("a chip bound in the draft does not travel with a recalled history entry that has the same-looking chip", async () => {
    const u = await startUi({ responses: [reply({ text: "old entry sent" })], history: memHistory(["look [Image #1]"]) })
    try {
      await u.ready()
      await u.until((x) => x.includes("Ask chimp"), "first frame")
      u.clipboard.image = PNG_1x1
      await altV(u)
      // el contador empieza arriba del historial: la ficha nueva no es la #1 de la entrada vieja
      await u.until((x) => x.includes("[Image #2]"), "chip")
      await u.key("up")
      await u.until(() => inputText(u) === "look [Image #1]", "history entry")
      await u.key("return")
      await u.until((x) => x.includes("old entry sent"), "answer")
      expect(userImages(u)).toHaveLength(0)
      expect(notices(u, "Image #1 is not attached (paste it again).")).toHaveLength(1)
    } finally {
      await u.close()
    }
  })

  test("a returned question with [Image #1] keeps the bound chip's own number: only that image is sent, #1 is noticed", async () => {
    const u = await startUi({ responses: [reply({ text: "first seen" }), reply({ text: "second seen" })] })
    try {
      await u.ready()
      await u.until((x) => x.includes("Ask chimp"), "first frame")
      u.clipboard.image = PNG_1x1
      await u.type("see ")
      await altV(u)
      await u.until((x) => x.includes("[Image #1]"), "first chip")
      await u.key("return")
      await u.until((x) => x.includes("first seen") && !u.controller.busy, "first answer")
      u.clipboard.image = PNG_2x1
      await altV(u)
      await u.until(() => inputText(u) === "[Image #2] ", "second chip")
      // la pregunta devuelta llega después de la ficha ligada
      await act(async () => {
        u.store.dispatch({ type: "user-returned", text: "see [Image #1]" })
      })
      await u.until(() => inputText(u) === "see [Image #1]\n[Image #2] ", "returned question before the chip")
      await u.key("return")
      await u.until((x) => x.includes("second seen"), "second answer")
      const second = u.controller.agent!.messages.filter((m) => m.role === "user")[1]!
      const imgs = second.parts?.filter((p) => p.type === "image") ?? []
      expect(imgs).toEqual([expect.objectContaining({ type: "image", alt: "Image #2" })])
      // la imagen nueva (la 2×1), no la del primer mensaje
      const first = userImages(u)[0]!
      expect(imgs[0]!.type === "image" && first.type === "image" && imgs[0]!.ref.sha256 !== first.ref.sha256).toBe(true)
      expect(notices(u, "Image #1 is not attached (paste it again).")).toHaveLength(1)
    } finally {
      await u.close()
    }
  })

  test("the chip counter is not reset after a submit: the next pasted image is [Image #2]", async () => {
    const u = await startUi({ responses: [reply({ text: "seen" })] })
    try {
      await u.ready()
      await u.until((x) => x.includes("Ask chimp"), "first frame")
      u.clipboard.image = PNG_1x1
      await altV(u)
      await u.until((x) => x.includes("[Image #1]"), "chip")
      await u.key("return")
      await u.until((x) => x.includes("seen") && !u.controller.busy, "answer")
      expect(inputText(u)).toBe("")
      await altV(u)
      await u.until(() => inputText(u) === "[Image #2] ", "next chip")
    } finally {
      await u.close()
    }
  })

  test("the chip counter starts above the history: with [Image #7] in it, the first chip is [Image #8]; huge numbers are ignored", async () => {
    const u = await startUi({ responses: [], history: memHistory(["a [Image #7]", "b [Image #3]", "typed [Image #99999999]"]) })
    try {
      await u.ready()
      await u.until((x) => x.includes("Ask chimp"), "first frame")
      u.clipboard.image = PNG_1x1
      await altV(u)
      await u.until(() => inputText(u) === "[Image #8] ", "chip above the history")
    } finally {
      await u.close()
    }
  })

  test("right-click then Enter before the clipboard is read: no chip and no text in the next input, one late notice", async () => {
    const u = await startUi({ responses: [reply({ text: "text only" })] })
    try {
      await u.ready()
      await u.until((x) => x.includes("Ask chimp"), "first frame")
      let releaseImage!: (b: Uint8Array | null) => void
      let releaseText!: (t: string | null) => void
      const image = new Promise<Uint8Array | null>((r) => {
        releaseImage = r
      })
      const text = new Promise<string | null>((r) => {
        releaseText = r
      })
      u.clipboard.readImage = () => image
      u.clipboard.readText = () => text
      await u.type("hello")
      await act(async () => {
        await u.t.mockMouse.click(5, 5, 2)
      })
      await u.key("return")
      await u.until((x) => x.includes("text only") && !u.controller.busy, "answer")
      await act(async () => {
        releaseImage(PNG_1x1)
        releaseText("late words")
        await Promise.all([image, text])
      })
      await u.until((x) => x.includes(LATE_WARN), "late notice")
      expect(notices(u, LATE_WARN)).toHaveLength(1)
      expect(inputText(u)).toBe("")
      expect(userImages(u)).toHaveLength(0)
      expect(u.frame()).not.toContain("late words")
    } finally {
      await u.close()
    }
  })

  test("right-click text that arrives after Enter is dropped with a notice", async () => {
    const u = await startUi({ responses: [reply({ text: "text only" })] })
    try {
      await u.ready()
      await u.until((x) => x.includes("Ask chimp"), "first frame")
      let releaseText!: (t: string | null) => void
      const text = new Promise<string | null>((r) => {
        releaseText = r
      })
      u.clipboard.image = null
      u.clipboard.readText = () => text
      await u.type("hello")
      await act(async () => {
        await u.t.mockMouse.click(5, 5, 2)
      })
      await u.key("return")
      await u.until((x) => x.includes("text only") && !u.controller.busy, "answer")
      await act(async () => {
        releaseText("late words")
        await text
      })
      await u.until((x) => x.includes(LATE_TEXT_WARN), "late notice")
      expect(notices(u, LATE_TEXT_WARN)).toHaveLength(1)
      expect(inputText(u)).toBe("")
    } finally {
      await u.close()
    }
  })

  test("a Windows path goes through the input's PathEnv (wslpath)", async () => {
    const dir = tempDir()
    const file = join(dir, "a.png")
    writeFileSync(file, PNG_1x1)
    const calls: string[] = []
    const wslpath = (w: string) => {
      calls.push(w)
      return w === "C:\\shots\\a.png" ? file : null
    }
    const u = await startUi({ responses: [], pathEnv: { wslpath } })
    try {
      await u.ready()
      await u.until((x) => x.includes("Ask chimp"), "first frame")
      await paste(u, "C:\\shots\\a.png")
      await u.until((x) => x.includes("[Image #1]"), "chip")
      expect(u.frame()).not.toContain("shots")
      // una sola conversión por ruta pegada (wslpath es un proceso)
      expect(calls).toEqual(["C:\\shots\\a.png"])
      // una que no se puede adjuntar entra como se pegó (la ruta de Windows, no la convertida)
      await paste(u, "C:\\gone\\b.png")
      await u.until((x) => x.includes("Could not attach") && x.includes("[Image #1] C:\\gone\\b.png"), "original text and notice")
      expect(notices(u, "Could not attach /mnt/c/gone/b.png")).toHaveLength(1)
    } finally {
      await u.close()
    }
  })
})
