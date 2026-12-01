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

/** El archivo de estado del controlador (lastLoadMs), dentro de la carpeta de trabajo del rig. */
export const STATE_FILE = ".state.json"

export interface UiRig {
  t: Awaited<ReturnType<typeof testRender>>
  store: UiStore
  controller: Controller
  /** controller.start() (ya resuelta salvo con `waitStart: false`). */
  started: Promise<void>
  dir: string
  sessionsDir: string
  exited: () => boolean
  /** Cuántas veces se llamó onExit. */
  exitCalls: () => number
  /** Los argumentos de cada llamada a onExit (código y error). */
  exitArgs: () => { code: number; error?: unknown }[]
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
  /** Carpeta de datos de chimp (respaldos de /undo); por omisión un temporal aparte (nunca la del usuario). */
  dataDir?: string
  resume?: string
  saveConfigPatch?: (p: Partial<ChimpConfig>) => void
  /** Registro de comandos del motor falso (--log). */
  log?: string
  /** El motor falso sale con código 3 en ese GEN. */
  crashOnGen?: number
  /** Precarga simulada del motor falso (ms antes del READY). */
  loadMs?: number
  /** Espera máxima del READY (ControllerOptions.readyTimeoutMs). */
  readyTimeoutMs?: number
  /** Tamaño del modelo (ControllerOptions.modelBytes). */
  modelBytes?: number
  /** ControllerOptions.recordLoadMs. */
  recordLoadMs?: boolean
  /** El motor falso lee cada token del FEED en este tiempo (prefill lento). */
  feedDelayMs?: number
  /** false: no espera a que termine controller.start() (para ver el splash); `started` es su promesa. */
  waitStart?: boolean
}): Promise<UiRig> {
  const dir = o.dir ?? tempDir()
  if (!o.dir) await Bun.write(join(dir, "README.md"), "# demo\nhello\n")
  const config = { ...defaultConfig({ HOME: dir }), ...o.config }
  const store = new UiStore(initialState({ cwd: dir, model: "fake-engine", theme: config.theme, think: config.think, expectedLoadMs: 1000, now: 0 }))
  const exits: { code: number; error?: unknown }[] = []
  const sessionsDir = o.sessionsDir ?? join(dir, ".sessions")
  const controller = new Controller({
    config,
    cwd: dir,
    engineCommand: fakeCommand({ responses: o.responses, tokDelayMs: o.tokDelayMs, ctx: 32768, log: o.log, crashOnGen: o.crashOnGen, loadMs: o.loadMs, feedDelayMs: o.feedDelayMs }),
    ...(o.readyTimeoutMs !== undefined ? { readyTimeoutMs: o.readyTimeoutMs } : {}),
    ...(o.modelBytes !== undefined ? { modelBytes: o.modelBytes } : {}),
    ...(o.recordLoadMs !== undefined ? { recordLoadMs: o.recordLoadMs } : {}),
    store,
    sessions: new SessionStore(sessionsDir),
    statePath: join(dir, STATE_FILE),
    dataDir: o.dataDir ?? tempDir("chimp-data-"),
    protectedDirs: [join(dir, ".config", "chimp")],
    ...(o.resume !== undefined ? { resume: o.resume } : {}),
    ...(o.saveConfigPatch ? { saveConfigPatch: o.saveConfigPatch } : {}),
    onExit: (code, error) => {
      exits.push(error === undefined ? { code } : { code, error })
    },
  })
  const t = await testRender(<App store={store} actions={controller} animate={false} permissionArmMs={0} />, {
    width: o.width ?? 100,
    height: o.height ?? 40,
    exitOnCtrlC: false,
  })
  let started: Promise<void> = Promise.resolve()
  if (o.waitStart === false) started = controller.start()
  else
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
    started,
    dir,
    sessionsDir,
    exited: () => exits.length > 0,
    exitCalls: () => exits.length,
    exitArgs: () => [...exits],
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
