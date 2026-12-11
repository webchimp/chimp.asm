import { describe, expect, test } from "bun:test"
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import { reply } from "./agent-helpers"
import { startUi } from "./ui-helpers"

/** Una PNG mínima de 1×1 (cabecera e IHDR): lo que storeImage necesita para aceptarla. */
const PNG_1x1 = (() => {
  const b = new Uint8Array(64)
  b.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52])
  new DataView(b.buffer).setUint32(16, 1)
  new DataView(b.buffer).setUint32(20, 1)
  return b
})()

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
      u.controller.submit("what is this [Image #1]", ["ref" in a ? a.ref : (null as never)])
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
      u.controller.submit("/help", ["ref" in a ? a.ref : (null as never)])
      await u.until((x) => x.includes("Images are only sent with messages.") && x.includes("Commands"), "warning and help")
      expect(u.controller.agent!.messages.some((m) => m.role === "user")).toBe(false)
    } finally {
      await u.close()
    }
  })

  test("images queued while busy go out with their message", async () => {
    const u = await startUi({ responses: [reply({ text: "first done" }), reply({ text: "second done" })], tokDelayMs: 30 })
    try {
      await u.ready()
      const a = await u.controller.attachImage({ bytes: PNG_1x1 })
      u.controller.submit("first")
      u.controller.submit("second [Image #1]", ["ref" in a ? a.ref : (null as never)])
      await u.until((x) => x.includes("second done"), "second answer")
      const users = u.controller.agent!.messages.filter((m) => m.role === "user")
      expect(users).toHaveLength(2)
      expect(users[0]!.parts?.some((p) => p.type === "image") ?? false).toBe(false)
      expect(users[1]!.parts?.filter((p) => p.type === "image")).toHaveLength(1)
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
