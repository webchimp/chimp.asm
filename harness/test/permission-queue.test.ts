import { describe, expect, test } from "bun:test"
import { act } from "react"
import type { PermissionReply, PermissionRequest } from "../src/agent/events"
import { ARM_MS } from "../src/ui/components/PermissionDialog"
import { fakeClock, startUi, type UiRig } from "./ui-helpers"

// La cola de diálogos de permiso (spec SP6 §4.4): una petición nueva ya no cancela la abierta; Esc (la señal abortada
// de una petición) cancela solo esa; salir o el motor caído cancelan todas.

const req = (id: string): PermissionRequest => ({
  id,
  tool: "bash",
  icon: "$",
  summary: `echo ${id}`,
  preview: { kind: "command", command: `echo ${id}`, cwd: "." },
  rule: `bash:echo ${id}`,
})

/** El `ask` privado del controlador (el que usan el agente y los verificadores). */
const ask = (u: UiRig, id: string, signal: AbortSignal): Promise<PermissionReply> => u.controller["ask"](req(id), signal)

/** Lo que resolvió una promesa, o "open" si sigue pendiente. */
async function settled(p: Promise<PermissionReply>): Promise<PermissionReply | "open"> {
  return Promise.race([p, Bun.sleep(10).then(() => "open" as const)])
}

const shown = (u: UiRig) => u.store.getState().permission?.id ?? null

/** La clave del diálogo visible (única en el controlador: el id de una petición puede repetirse entre agentes). */
const dialog = (u: UiRig) => u.store.getState().permission?.dialogId ?? null

describe("permission dialogs queue", () => {
  test("a new request waits behind the open one; answering shows the next; aborting the next closes it", async () => {
    const u = await startUi({ responses: [] })
    try {
      await u.ready()
      const s1 = new AbortController()
      const s2 = new AbortController()
      const p1 = ask(u, "c1", s1.signal)
      const p2 = ask(u, "c2", s2.signal)
      expect(shown(u)).toBe("c1")
      expect(await settled(p1)).toBe("open")
      expect(await settled(p2)).toBe("open")
      const d1 = dialog(u)
      expect(d1).toBeString()
      // el id de la petición no es la clave del diálogo: no cuenta
      u.controller.answerPermission("once", "c1")
      expect(await settled(p1)).toBe("open")
      expect(shown(u)).toBe("c1")
      u.controller.answerPermission("once")
      expect(await p1).toBe("once")
      expect(shown(u)).toBe("c2")
      expect(dialog(u)).not.toBe(d1)
      // una respuesta tardía con la clave del diálogo anterior no contesta la siguiente
      u.controller.answerPermission("once", d1!)
      expect(await settled(p2)).toBe("open")
      s2.abort()
      expect(await p2).toBe("cancelled")
      expect(shown(u)).toBeNull()
    } finally {
      await u.close()
    }
  })

  test("Esc of a waiting request removes only it; Esc of the visible one shows the next", async () => {
    const u = await startUi({ responses: [] })
    try {
      await u.ready()
      const s = [new AbortController(), new AbortController(), new AbortController()]
      const p = s.map((c, i) => ask(u, `c${i + 1}`, c.signal))
      expect(shown(u)).toBe("c1")
      // la del medio se cancela sin que la visible cambie
      s[1]!.abort()
      expect(await p[1]!).toBe("cancelled")
      expect(shown(u)).toBe("c1")
      expect(await settled(p[0]!)).toBe("open")
      // la visible: se cancela y aparece la siguiente viva (la tercera)
      s[0]!.abort()
      expect(await p[0]!).toBe("cancelled")
      expect(shown(u)).toBe("c3")
      u.controller.answerPermission("deny")
      expect(await p[2]!).toBe("deny")
      expect(shown(u)).toBeNull()
    } finally {
      await u.close()
    }
  })

  test("the dialog's Esc answers the visible one (deny) and the next shows", async () => {
    const u = await startUi({ responses: [] })
    try {
      await u.ready()
      const p1 = ask(u, "c1", new AbortController().signal)
      const p2 = ask(u, "c2", new AbortController().signal)
      u.controller.answerPermission("esc", dialog(u)!)
      expect(await p1).toBe("deny")
      expect(shown(u)).toBe("c2")
      u.controller.answerPermission("session", dialog(u)!)
      expect(await p2).toBe("session")
      expect(shown(u)).toBeNull()
    } finally {
      await u.close()
    }
  })

  test("bypass answers once without queueing (the open dialog stays as it is)", async () => {
    const u = await startUi({ responses: [] })
    try {
      await u.ready()
      const p1 = ask(u, "c1", new AbortController().signal)
      u.controller.policy.mode = "bypass"
      expect(await ask(u, "c2", new AbortController().signal)).toBe("once")
      expect(shown(u)).toBe("c1")
      expect(await settled(p1)).toBe("open")
      u.controller.answerPermission("once")
      expect(await p1).toBe("once")
      expect(shown(u)).toBeNull()
    } finally {
      await u.close()
    }
  })

  test("exit cancels every request (the open one and the waiting ones)", async () => {
    const u = await startUi({ responses: [] })
    try {
      await u.ready()
      const p = [ask(u, "c1", new AbortController().signal), ask(u, "c2", new AbortController().signal), ask(u, "c3", new AbortController().signal)]
      const order: string[] = []
      p.forEach((x, i) => void x.then(() => order.push(`c${i + 1}`)))
      // el diálogo se cierra una sola vez (sin mostrar de paso las que esperaban)
      const shownOnCancel: (string | null)[] = []
      const dispatch = u.store.dispatch
      u.store.dispatch = (a) => {
        if (a.type === "permission") shownOnCancel.push(a.request?.id ?? null)
        dispatch(a)
      }
      await u.controller.exit()
      expect(await Promise.all(p)).toEqual(["cancelled", "cancelled", "cancelled"])
      expect(order).toEqual(["c1", "c2", "c3"])
      expect(shownOnCancel).toEqual([null])
      expect(shown(u)).toBeNull()
    } finally {
      await u.close()
    }
  })

  test("a dead engine (local session) cancels every request", async () => {
    const u = await startUi({ responses: [] })
    try {
      await u.ready()
      const p = [ask(u, "c1", new AbortController().signal), ask(u, "c2", new AbortController().signal)]
      expect(shown(u)).toBe("c1")
      ;(u.controller.engine as unknown as { proc: { kill(s: string): void } }).proc.kill("SIGKILL")
      expect(await Promise.all(p)).toEqual(["cancelled", "cancelled"])
      expect(shown(u)).toBeNull()
      await u.until(() => u.store.getState().items.some((it) => it.kind === "notice" && it.text.startsWith("Engine restarted")), "restart")
    } finally {
      await u.close()
    }
  })
})

// Cada diálogo de la cola tiene su propia clave (dialogId) y la interfaz contesta con ella: una tecla en búfer (dos
// teclas en el mismo trozo de la entrada, antes de que React desmonte el diálogo contestado) nunca contesta la
// siguiente petición, y la siguiente se monta de nuevo (vuelve a armarse) aunque traiga el mismo id.
describe("permission dialog keys", () => {
  /** La app con el armado real de los diálogos y un reloj que solo avanza a mano. */
  async function armedUi() {
    const clock = fakeClock()
    const u = await startUi({ responses: [], permissionArmMs: ARM_MS, armClock: clock })
    await u.ready()
    const advance = (ms: number) => act(async () => void clock.advance(ms))
    return { u, advance }
  }

  test("two keys in one chunk answer only the visible request; the next one mounts unarmed", async () => {
    const { u, advance } = await armedUi()
    try {
      const p1 = ask(u, "c1", new AbortController().signal)
      const p2 = ask(u, "c2", new AbortController().signal)
      await u.until((f) => f.includes("echo c1"), "first dialog")
      await advance(ARM_MS)
      await u.type("yy")
      expect(await p1).toBe("once")
      await u.until((f) => f.includes("echo c2"), "second dialog")
      expect(await settled(p2)).toBe("open")
      // recién montado: sin armar, una "y" no cuenta
      await u.type("y")
      expect(await settled(p2)).toBe("open")
      await advance(ARM_MS)
      await u.type("y")
      expect(await p2).toBe("once")
      expect(shown(u)).toBeNull()
    } finally {
      await u.close()
    }
  })

  test("two Esc in one chunk answer only the visible request", async () => {
    const { u, advance } = await armedUi()
    try {
      const p1 = ask(u, "c1", new AbortController().signal)
      const p2 = ask(u, "c2", new AbortController().signal)
      await u.until((f) => f.includes("echo c1"), "first dialog")
      await advance(ARM_MS)
      // las dos en el mismo trozo: un Esc suelto (\x1b) llega con retraso (el lector espera por si es una secuencia) y
      // dos juntos son Alt+Esc; con el protocolo de teclado de kitty (CSI 27 u) cada Esc llega en el acto, antes de que
      // React desmonte el diálogo contestado
      await u.key((m) => {
        m.pressKey("\x1b[27u")
        m.pressKey("\x1b[27u")
      })
      expect(await p1).toBe("deny")
      await u.until((f) => f.includes("echo c2"), "second dialog")
      await Bun.sleep(50)
      expect(await settled(p2)).toBe("open")
      expect(shown(u)).toBe("c2")
      await advance(ARM_MS)
      await u.type("a")
      expect(await p2).toBe("session")
    } finally {
      await u.close()
    }
  })

  test("two queued requests with the same id are two dialogs: the second mounts again and re-arms", async () => {
    const { u, advance } = await armedUi()
    try {
      const p1 = ask(u, "c1", new AbortController().signal)
      const p2 = ask(u, "c1", new AbortController().signal)
      await u.until((f) => f.includes("echo c1"), "first dialog")
      const d1 = dialog(u)
      await advance(ARM_MS)
      await u.type("y")
      expect(await p1).toBe("once")
      expect(shown(u)).toBe("c1")
      expect(dialog(u)).not.toBe(d1)
      // otro diálogo (otra clave): se montó de nuevo y no está armado
      await u.type("y")
      expect(await settled(p2)).toBe("open")
      await advance(ARM_MS)
      await u.type("n")
      expect(await p2).toBe("deny")
      expect(shown(u)).toBeNull()
    } finally {
      await u.close()
    }
  })
})
