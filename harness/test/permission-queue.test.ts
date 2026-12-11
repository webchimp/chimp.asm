import { describe, expect, test } from "bun:test"
import type { PermissionReply, PermissionRequest } from "../src/agent/events"
import { startUi, type UiRig } from "./ui-helpers"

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
      // una respuesta con el id de la que espera (no la visible) no cuenta
      u.controller.answerPermission("once", "c2")
      expect(await settled(p2)).toBe("open")
      expect(shown(u)).toBe("c1")
      u.controller.answerPermission("once")
      expect(await p1).toBe("once")
      expect(shown(u)).toBe("c2")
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
      u.controller.answerPermission("esc", "c1")
      expect(await p1).toBe("deny")
      expect(shown(u)).toBe("c2")
      u.controller.answerPermission("session", "c2")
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
      await u.controller.exit()
      expect(await Promise.all(p)).toEqual(["cancelled", "cancelled", "cancelled"])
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
