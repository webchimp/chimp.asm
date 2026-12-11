import { describe, expect, test } from "bun:test"
import { act } from "react"
import { helpText } from "../src/app/commands"
import { fakeClipboard, startUi } from "./ui-helpers"

/** Alto de la terminal de prueba: la salida de /help entera cabe (con 40 filas "Commands" queda arriba, fuera de la vista). */
const TALL = 100

/** La columna y la fila (0 = arriba a la izquierda) donde empieza `s` en el cuadro (la transcripción la antecede con "│ · "). */
const at = (frame: string, s: string): [number, number] => {
  const lines = frame.split("\n")
  const row = lines.findIndex((l) => l.includes(s))
  return [lines[row]!.indexOf(s), row]
}

describe("copy from the TUI", () => {
  test("a mouse selection is copied on release, with a short notice in the footer", async () => {
    const u = await startUi({ responses: [], height: TALL })
    try {
      await u.ready()
      u.controller.submit("/help")
      const f = await u.until((x) => x.includes("Commands"), "help")
      const [col, row] = at(f, "Commands")
      await act(async () => {
        await u.t.mockMouse.drag(col, row, col + 7, row)
      })
      const items = u.store.getState().items
      await u.until((x) => x.includes("copied 8 chars"), "copied notice")
      expect(u.clipboard.copied.at(-1)).toBe("Commands")
      // el aviso vive en el pie (flash), no en la transcripción
      expect(u.store.getState().flash?.text).toContain("copied 8 chars")
      expect(u.store.getState().items).toBe(items)
      expect(JSON.stringify(u.store.getState().items)).not.toContain("copied 8")
    } finally {
      await u.close()
    }
  })

  test("right-click copies the selection; without one it pastes the clipboard text into the input", async () => {
    const u = await startUi({ responses: [], height: TALL })
    try {
      await u.ready()
      u.controller.submit("/help")
      const f = await u.until((x) => x.includes("Commands"), "help")
      const [col, row] = at(f, "Commands")
      await act(async () => {
        await u.t.mockMouse.drag(col, row, col + 7, row)
      })
      await u.until((x) => x.includes("copied"), "first copy")
      const n = u.clipboard.copied.length
      await act(async () => {
        await u.t.mockMouse.click(col + 2, row, 2)
      })
      expect(u.clipboard.copied.length).toBe(n + 1)
      expect(u.clipboard.copied.at(-1)).toBe("Commands")
      // ya sin selección: pega
      u.clipboard.text = "pasted words"
      await act(async () => {
        await u.t.mockMouse.click(col + 2, row, 2)
      })
      await u.until((x) => x.includes("pasted words"), "pasted into the input")
    } finally {
      await u.close()
    }
  })

  test("right-click paste is sanitized like a normal paste", async () => {
    const u = await startUi({ responses: [], height: TALL })
    try {
      await u.ready()
      await u.until((x) => x.includes("Ask chimp"), "first frame")
      const raw = "a\x1b[31mred\x1b[0m\x07b"
      u.clipboard.text = raw
      await act(async () => {
        await u.t.mockMouse.click(5, 5, 2)
      })
      await u.until((x) => x.includes("aredb"), "right-click paste")
      expect(u.frame()).not.toContain("[31m")
      // la vía normal da lo mismo con los mismos bytes
      await act(async () => {
        await u.t.mockInput.pasteBracketedText(raw)
      })
      await u.until((x) => x.includes("aredbaredb"), "normal paste gives the same text")
    } finally {
      await u.close()
    }
  })

  test("right-click without a selection says 'nothing to paste' when the clipboard has no text", async () => {
    const u = await startUi({ responses: [], height: TALL })
    try {
      await u.ready()
      await u.until((x) => x.includes("Ask chimp"), "first frame")
      u.clipboard.text = null
      await act(async () => {
        await u.t.mockMouse.click(5, 5, 2)
      })
      await u.until((x) => x.includes("nothing to paste"), "nothing to paste notice")
    } finally {
      await u.close()
    }
  })

  test("a clipboard that throws never breaks the TUI", async () => {
    const clipboard = fakeClipboard()
    clipboard.readText = async () => {
      throw new Error("boom")
    }
    clipboard.copy = async () => {
      throw new Error("boom")
    }
    const u = await startUi({ responses: [], height: TALL, clipboard })
    try {
      await u.ready()
      await u.until((x) => x.includes("Ask chimp"), "first frame")
      await act(async () => {
        await u.t.mockMouse.click(5, 5, 2)
      })
      await u.until((x) => x.includes("nothing to paste"), "read failure notice")
      u.controller.submit("/help")
      const f = await u.until((x) => x.includes("Commands"), "help")
      const [col, row] = at(f, "Commands")
      await act(async () => {
        await u.t.mockMouse.drag(col, row, col + 7, row)
      })
      await u.until((x) => x.includes("could not copy"), "copy failure notice")
    } finally {
      await u.close()
    }
  })

  test("Ctrl+C with a selection copies and does not arm quitting; without one it arms as before", async () => {
    const u = await startUi({ responses: [], height: TALL })
    try {
      await u.ready()
      u.controller.submit("/help")
      const f = await u.until((x) => x.includes("Commands"), "help")
      const [col, row] = at(f, "Commands")
      await act(async () => {
        await u.t.mockMouse.drag(col, row, col + 7, row)
      })
      await u.until((x) => x.includes("copied"), "copied")
      const n = u.clipboard.copied.length
      await u.key((m) => m.pressCtrlC())
      expect(u.clipboard.copied.length).toBe(n + 1)
      expect(u.store.getState().exitArmed).toBe(false)
      await u.key((m) => m.pressCtrlC())
      expect(u.store.getState().exitArmed).toBe(true)
    } finally {
      await u.close()
    }
  })

  test("a failed copy says so; /help lists the mouse keys", async () => {
    const u = await startUi({ responses: [], height: TALL })
    try {
      await u.ready()
      u.clipboard.fail = true
      u.controller.submit("/help")
      const f = await u.until((x) => x.includes("Commands"), "help")
      const [col, row] = at(f, "Commands")
      await act(async () => {
        await u.t.mockMouse.drag(col, row, col + 7, row)
      })
      await u.until((x) => x.includes("could not copy"), "failure notice")
    } finally {
      await u.close()
    }
    expect(helpText()).toContain("select with the mouse")
    expect(helpText()).toContain("Right-click")
    expect(helpText()).toContain("copy the selection, or paste (an image or text) when nothing is selected")
  })
})
