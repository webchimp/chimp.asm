import { describe, expect, test } from "bun:test"
import { act } from "react"
import { helpText } from "../src/app/commands"
import { startUi } from "./ui-helpers"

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
      await u.until((x) => x.includes("copied"), "copied notice")
      expect(u.clipboard.copied.at(-1)).toBe("Commands")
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
  })
})
