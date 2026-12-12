// La aplicación completa (controlador + TUI) contra el motor falso, en el renderer de prueba de OpenTUI.
import { testRender } from "@opentui/react/test-utils"
import { existsSync, readFileSync, realpathSync } from "node:fs"
import { join } from "node:path"
import { act } from "react"
import { Controller, type ControllerOptions } from "../src/app/controller"
import type { Clipboard } from "../src/clipboard"
import { defaultConfig, saveConfigPatch, type ChimpConfig } from "../src/config"
import type { PathEnv } from "../src/input/image-paths"
import { ConsentStore } from "../src/privacy"
import type { ProviderSet } from "../src/providers/registry"
import { SessionStore } from "../src/sessions"
import type { InputHistory } from "../src/ui/history-store"
import { App } from "../src/ui/App"
import type { ArmClock } from "../src/ui/components/PermissionDialog"
import { initialState, UiStore } from "../src/ui/state"
import { fakeCommand, tempDir, type ScriptItem } from "./helpers"

/**
 * Un reloj de armado que solo avanza con `advance` (dentro de act; la prueba dibuja después): el armado de 400 ms se
 * prueba sin depender del reloj real (en una máquina cargada, montar y teclear ya puede pasar de 400 ms).
 */
export function fakeClock(start = 1_000): ArmClock & { advance(ms: number): void } {
  let now = start
  const timers: { at: number; f: () => void; id: number }[] = []
  let nextId = 0
  return {
    now: () => now,
    setTimeout: (f, ms) => {
      timers.push({ at: now + ms, f, id: ++nextId })
      return nextId
    },
    clearTimeout: (id) => {
      const i = timers.findIndex((x) => x.id === id)
      if (i >= 0) timers.splice(i, 1)
    },
    advance: (ms) => {
      now += ms
      for (const x of timers.filter((x) => x.at <= now)) {
        timers.splice(timers.indexOf(x), 1)
        x.f()
      }
    },
  }
}

/** El archivo de estado del controlador (lastLoadMs), dentro de la carpeta de trabajo del rig. */
export const STATE_FILE = ".state.json"

/** Un portapapeles en memoria: lo copiado se anota en `copied`; `text`/`image` son lo que se lee; `fail` hace fallar la copia. */
export interface FakeClipboard extends Clipboard {
  copied: string[]
  text: string | null
  image: Uint8Array | null
  fail: boolean
}

export function fakeClipboard(): FakeClipboard {
  const c: FakeClipboard = {
    copied: [],
    text: null,
    image: null,
    fail: false,
    copy: async (t) => {
      if (c.fail) return false
      c.copied.push(t)
      return true
    },
    readText: async () => c.text,
    readImage: async () => c.image,
  }
  return c
}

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
  /** Una tecla por nombre ("escape", "return", "up"…) o una función con el mockInput. */
  key: (f: string | ((m: UiRig["t"]["mockInput"]) => void | Promise<void>)) => Promise<void>
  until: (pred: (frame: string) => boolean, what?: string) => Promise<string>
  /** Espera a que la app esté lista (el motor y el prompt de sistema; después de un diálogo de privacidad). */
  ready: () => Promise<void>
  close: () => Promise<void>
  /** Igual que close(). */
  stop: () => Promise<void>
  /** El config.json temporal que escribe el saveConfigPatch del rig ({} si todavía no existe). */
  savedConfig: () => any
  /** El consent.json temporal del rig. */
  consent: () => ConsentStore
  /** La raíz del proyecto del rig (la carpeta de trabajo temporal, en realpath). */
  projectRoot: string
  /** El trust.json temporal de los hooks (Task 41). */
  trustPath: string
  /** El portapapeles falso de la App (nunca el del sistema). */
  clipboard: FakeClipboard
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
  /** ControllerOptions.skipPermissions (chimp --dangerously-skip-permissions). */
  skipPermissions?: boolean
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
  /** ControllerOptions.interactive (por omisión false: un nivel "ask" queda en local sin diálogo). Con true, startUi
   * espera hasta que start() termina o abre un diálogo de opciones. */
  interactive?: boolean
  /** Proveedores de la nube (ControllerOptions.providers; pruebas: contra el servidor falso). */
  providers?: ProviderSet
  /** Antes de arrancar: p. ej. consentimientos guardados en el consent.json del rig. */
  beforeStart?: (o: { consent: ConsentStore; dataDir: string }) => void
  /** El portapapeles de la App (por omisión uno falso: las pruebas nunca tocan el del sistema). */
  clipboard?: FakeClipboard
  /** Cómo la entrada convierte las rutas pegadas (InputBar `pathEnv`); por omisión, el del sistema. */
  pathEnv?: PathEnv
  /** El historial de la entrada (ControllerOptions.history); por omisión ninguno (solo el de la sesión). */
  history?: InputHistory
  /** El armado de los diálogos (0 por omisión en las pruebas; ARM_MS con `armClock` para probarlo). */
  permissionArmMs?: number
  /** El reloj de ese armado (fakeClock). */
  armClock?: ArmClock
  /** ControllerOptions.terminalWrite (los avisos de app/notify.ts): por omisión ninguno (no se escribe nada). */
  terminalWrite?: (seq: string) => void
  /** ControllerOptions.terminalProgress. */
  terminalProgress?: boolean
  /** ControllerOptions.now (el reloj de los avisos). */
  now?: () => number
  /** ControllerOptions.sandbox (la jaula de bash); por omisión ninguna (bash sin jaula, como antes). */
  sandbox?: ControllerOptions["sandbox"]
  /** ControllerOptions.terminal (las sesiones de terminal, SP10); por omisión ninguna (sin sesiones, como antes). */
  terminal?: ControllerOptions["terminal"]
}): Promise<UiRig> {
  const clipboard = o.clipboard ?? fakeClipboard()
  const dir = o.dir ?? tempDir()
  if (!o.dir) await Bun.write(join(dir, "README.md"), "# demo\nhello\n")
  const config = { ...defaultConfig({ HOME: dir }), ...o.config }
  // configuración y consentimiento en una carpeta temporal aparte (nunca los de ~/.config/chimp)
  const cfgDir = tempDir("chimp-config-")
  const cfgPath = join(cfgDir, "config.json")
  const consent = new ConsentStore(join(cfgDir, "consent.json"))
  const store = new UiStore(initialState({ cwd: dir, model: "fake-engine", theme: config.theme, think: config.think, expectedLoadMs: 1000, now: 0 }))
  const exits: { code: number; error?: unknown }[] = []
  const sessionsDir = o.sessionsDir ?? join(dir, ".sessions")
  const dataDir = o.dataDir ?? tempDir("chimp-data-")
  o.beforeStart?.({ consent, dataDir })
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
    dataDir,
    ...(o.providers ? { providers: o.providers } : {}),
    protectedDirs: [join(dir, ".config", "chimp")],
    ...(o.resume !== undefined ? { resume: o.resume } : {}),
    ...(o.skipPermissions ? { skipPermissions: true } : {}),
    ...(o.history ? { history: o.history } : {}),
    saveConfigPatch: o.saveConfigPatch ?? ((p) => saveConfigPatch(p, cfgPath)),
    consent,
    // la confianza de los hooks (Task 41), también en la carpeta temporal (nunca ~/.config/chimp/trust.json)
    trustPath: join(cfgDir, "trust.json"),
    interactive: o.interactive ?? false,
    ...(o.terminalWrite ? { terminalWrite: o.terminalWrite } : {}),
    ...(o.terminalProgress ? { terminalProgress: true } : {}),
    ...(o.now ? { now: o.now } : {}),
    ...(o.sandbox ? { sandbox: o.sandbox } : {}),
    ...(o.terminal ? { terminal: o.terminal } : {}),
    onExit: (code, error) => {
      exits.push(error === undefined ? { code } : { code, error })
    },
  })
  const t = await testRender(
    <App
      store={store}
      actions={controller}
      animate={false}
      permissionArmMs={o.permissionArmMs ?? 0}
      {...(o.armClock ? { armClock: o.armClock } : {})}
      clipboard={clipboard}
      {...(o.pathEnv ? { pathEnv: o.pathEnv } : {})}
    />,
    {
    width: o.width ?? 100,
    height: o.height ?? 40,
    exitOnCtrlC: false,
  })
  let started: Promise<void> = Promise.resolve()
  if (o.waitStart === false) started = controller.start()
  else {
    // hasta que termine start() o abra un diálogo (el del nivel de privacidad espera una tecla)
    let done = false
    started = controller.start().finally(() => {
      done = true
    })
    await act(async () => {
      while (!done && !store.getState().choice) await Bun.sleep(5)
      // un error de start() sale aquí, como antes
      if (done) await started
    })
  }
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
        if (typeof f !== "string") await f(t.mockInput)
        else if (f === "escape") t.mockInput.pressEscape()
        else if (f === "return" || f === "enter") t.mockInput.pressEnter()
        else if (f === "up" || f === "down" || f === "left" || f === "right") t.mockInput.pressArrow(f)
        else t.mockInput.pressKey(f)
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
    ready: async () => {
      for (let i = 0; i < 1000 && store.getState().phase !== "ready"; i++) {
        if (store.getState().phase === "failed") throw new Error(`chimp failed to start: ${store.getState().loading.error}`)
        await act(async () => {
          await Bun.sleep(10)
        })
      }
      if (store.getState().phase !== "ready") throw new Error("timed out waiting for the app to be ready")
    },
    close: async () => {
      await act(async () => {
        await controller.exit()
      })
      await t.dispose()
    },
    stop: () => rig.close(),
    savedConfig: () => (existsSync(cfgPath) ? JSON.parse(readFileSync(cfgPath, "utf8")) : {}),
    consent: () => consent,
    projectRoot: realpathSync(dir),
    trustPath: join(cfgDir, "trust.json"),
    clipboard,
  }
  return rig
}
