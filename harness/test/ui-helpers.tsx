// La aplicación completa (controlador + TUI) contra el motor falso, en el renderer de prueba de OpenTUI.
import { testRender } from "@opentui/react/test-utils"
import { join } from "node:path"
import { act } from "react"
import { Controller } from "../src/app/controller"
import { defaultConfig, type ChimpConfig } from "../src/config"
import { SessionStore } from "../src/sessions"
import { App } from "../src/ui/App"
import { initialState, UiStore } from "../src/ui/state"
import { fakeCommand, tempDir, type ScriptItem } from "./helpers"

export interface UiRig {
  t: Awaited<ReturnType<typeof testRender>>
  store: UiStore
  controller: Controller
  dir: string
  sessionsDir: string
  exited: () => boolean
  /** Cuántas veces se llamó onExit. */
  exitCalls: () => number
  frame: () => string
  type: (s: string) => Promise<void>
  key: (f: (m: UiRig["t"]["mockInput"]) => void | Promise<void>) => Promise<void>
  until: (pred: (frame: string) => boolean, what?: string) => Promise<string>
  close: () => Promise<void>
}

export async function startUi(o: {
  responses: ScriptItem[]
  tokDelayMs?: number
  width?: number
  height?: number
  config?: Partial<ChimpConfig>
  /** Carpeta de trabajo ya creada (por omisión, un temporal con README.md). */
  dir?: string
  /** Carpeta de sesiones (por omisión, dentro del temporal): dos rigs pueden compartirla. */
  sessionsDir?: string
  resume?: string
  saveConfigPatch?: (p: Partial<ChimpConfig>) => void
  /** Registro de comandos del motor falso (--log). */
  log?: string
  /** El motor falso sale con código 3 en ese GEN. */
  crashOnGen?: number
}): Promise<UiRig> {
  const dir = o.dir ?? tempDir()
  if (!o.dir) await Bun.write(join(dir, "README.md"), "# demo\nhello\n")
  const config = { ...defaultConfig({ HOME: dir }), ...o.config }
  const store = new UiStore(initialState({ cwd: dir, model: "fake-engine", theme: config.theme, think: config.think, expectedLoadMs: 1000, now: 0 }))
  let exits = 0
  const sessionsDir = o.sessionsDir ?? join(dir, ".sessions")
  const controller = new Controller({
    config,
    cwd: dir,
    engineCommand: fakeCommand({ responses: o.responses, tokDelayMs: o.tokDelayMs, ctx: 32768, log: o.log, crashOnGen: o.crashOnGen }),
    store,
    sessions: new SessionStore(sessionsDir),
    statePath: join(dir, ".state.json"),
    protectedDirs: [join(dir, ".config", "chimp")],
    ...(o.resume !== undefined ? { resume: o.resume } : {}),
    ...(o.saveConfigPatch ? { saveConfigPatch: o.saveConfigPatch } : {}),
    onExit: () => {
      exits++
    },
  })
  const t = await testRender(<App store={store} actions={controller} animate={false} permissionArmMs={0} />, {
    width: o.width ?? 100,
    height: o.height ?? 40,
    exitOnCtrlC: false,
  })
  await act(async () => {
    await controller.start()
  })
  /** El cuadro actual; null si el renderer está a media escritura (OutputBusy): se reintenta. */
  const capture = (): string | null => {
    try {
      return t.captureCharFrame()
    } catch (e) {
      if (String(e).includes("OutputBusy")) return null
      throw e
    }
  }
  const rig: UiRig = {
    t,
    store,
    controller,
    dir,
    sessionsDir,
    exited: () => exits > 0,
    exitCalls: () => exits,
    frame: () => capture() ?? "",
    type: async (s) => {
      await act(async () => {
        await t.mockInput.typeText(s)
      })
    },
    key: async (f) => {
      await act(async () => {
        await f(t.mockInput)
      })
    },
    until: async (pred, what = "frame condition") => {
      for (let i = 0; i < 500; i++) {
        await act(async () => {
          await t.renderOnce()
        })
        const f = capture()
        if (f !== null && pred(f)) return f
        await act(async () => {
          await Bun.sleep(10)
        })
      }
      throw new Error(`timed out waiting for ${what}. Last frame:\n${capture()}`)
    },
    close: async () => {
      await act(async () => {
        await controller.exit()
      })
      await t.dispose()
    },
  }
  return rig
}
