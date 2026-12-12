// La aplicación: arranque o (encabezado, transcripción, estado, permiso/entrada, pie) y las teclas globales.
import type { MouseEvent, ScrollBoxRenderable, Selection } from "@opentui/core"
import { useKeyboard, useRenderer, useTerminalDimensions } from "@opentui/react"
import { useEffect, useMemo, useRef } from "react"
import type { DialogAnswer } from "../agent/events"
import { systemClipboard, type Clipboard } from "../clipboard"
import type { PathEnv } from "../input/image-paths"
import { Footer } from "./components/Footer"
import { Header } from "./components/Header"
import { InputBar, type InputActions, type PastedImage } from "./components/InputBar"
import { ChoiceDialog, choiceDialogRows } from "./components/ChoiceDialog"
import { ModelPicker } from "./components/ModelPicker"
import { ARM_MS, PermissionDialog, type ArmClock, type PermissionDialogApi } from "./components/PermissionDialog"
import { Splash } from "./components/Splash"
import { StatusRow } from "./components/StatusRow"
import { Transcript, useTranscriptWindow, WINDOW_ITEMS } from "./components/Transcript"
import { Ticker, TickDriver, UiContext, useHyperlinks, type InputShared } from "./context"
import { useUiState, type UiStore } from "./state"
import { syntaxStyleFor, THEMES } from "./theme"

export interface AppActions extends InputActions {
  submit(text: string, images?: PastedImage[]): void
  interrupt(): void
  /** "esc": Esc en el diálogo (un "no", o con escSkips solo saltar esta vez). `id`: la clave del diálogo que contesta
   * (`dialogId`); una respuesta de otro diálogo (una tecla en búfer del ya contestado) se ignora. */
  answerPermission(a: DialogAnswer, id?: string): void
  /** La tecla elegida en el diálogo de opciones `id` (null: Esc). */
  answerChoice(id: string, key: string | null): void
  /** Lo elegido en el selector de modelo: una referencia ("proveedor:modelo" o "local"), "auto", o null (Esc: cerrar). */
  pickModel(ref: string | "auto" | null): void
  exit(): Promise<void>
}

export function App({
  store,
  actions,
  animate = true,
  permissionArmMs = ARM_MS,
  armClock,
  windowItems = WINDOW_ITEMS,
  clipboard,
  pathEnv,
}: {
  store: UiStore
  actions: AppActions
  animate?: boolean
  /** Cuánto tarda el diálogo de permiso en aceptar y/a/n/Enter (las pruebas lo bajan a 0). */
  permissionArmMs?: number
  /** El reloj de ese armado en los diálogos (las pruebas pasan uno falso; por omisión, el real). */
  armClock?: ArmClock
  /** Items de la transcripción que se dibujan de entrada. */
  windowItems?: number
  /** El portapapeles (las pruebas pasan uno falso; por omisión, el del sistema con el OSC 52 del renderer). */
  clipboard?: Clipboard
  /** Cómo la entrada convierte las rutas pegadas (las pruebas pasan uno fijo; por omisión, defaultPathEnv). */
  pathEnv?: PathEnv
}) {
  const s = useUiState(store)
  const renderer = useRenderer()
  // la única suscripción al tamaño de la terminal: los componentes lo leen de UiCtx
  const { width, height } = useTerminalDimensions()
  const theme = THEMES[s.theme]
  const syntax = useMemo(() => syntaxStyleFor(renderer, theme), [renderer, theme])
  const ticker = useMemo(() => new Ticker(), [])
  const input = useMemo<InputShared>(() => ({ listOpen: false }), [])
  const links = useHyperlinks()
  const clip = useMemo(() => clipboard ?? systemClipboard((t) => renderer.copyToClipboardOSC52(t)), [clipboard, renderer])
  const ctx = useMemo(
    () => ({ theme, syntax, animate, ticker, input, clipboard: clip, width, height, links }),
    [theme, syntax, animate, ticker, input, clip, width, height, links],
  )
  const scrollRef = useRef<ScrollBoxRenderable>(null)
  const dialogRef = useRef<PermissionDialogApi>(null)
  // la clave del diálogo de permiso abierto: lo monta de nuevo (y lo vuelve a armar) para cada petición de la cola,
  // aunque dos traigan el mismo id, y su respuesta solo cuenta para él
  const permissionKey = s.permission ? (s.permission.dialogId ?? s.permission.id) : undefined
  const exitTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const exiting = useRef(false)
  const win = useTranscriptWindow(s.items, scrollRef, windowItems)
  // el motor local cargándose después del arranque (motor perezoso): la precarga en la fila de estado
  const engineLoad = useMemo(
    () => (s.engine.loading ? { startedAt: s.engine.startedAt, expectedMs: s.loading.expectedMs, modelBytes: s.loading.modelBytes } : null),
    [s.engine, s.loading.expectedMs, s.loading.modelBytes],
  )

  const flashTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const alive = useRef(true)
  /** Copia y lo dice en el pie unos 2 s. */
  const tell = (text: string) => {
    // una copia/lectura que termina después de desmontar no despacha ni arma el temporizador
    if (!alive.current) return
    store.dispatch({ type: "flash", text })
    if (flashTimer.current) clearTimeout(flashTimer.current)
    flashTimer.current = setTimeout(() => store.dispatch({ type: "flash", text: null }), 2000)
  }
  const copyAndTell = (text: string) => {
    clip.copy(text).then(
      (ok) => tell(ok ? `copied ${text.length} chars` : "could not copy to the clipboard"),
      () => tell("could not copy to the clipboard"),
    )
  }
  const selectedText = () => (renderer.hasSelection ? (renderer.getSelection()?.getSelectedText() ?? "") : "")

  // copiar al soltar una selección del mouse (spec SP6 §2.2)
  useEffect(() => {
    const onSel = (sel: Selection | null) => {
      const text = sel?.getSelectedText() ?? ""
      if (text) copyAndTell(text)
    }
    renderer.on("selection", onSel)
    return () => {
      renderer.off("selection", onSel)
    }
  }, [renderer, clip])

  // la selección con los colores del tema
  useEffect(() => {
    renderer.setSelectionColors(theme.selBg, theme.fg)
  }, [renderer, theme])

  /** Clic derecho: con selección la copia (y la limpia); sin ella adjunta la imagen del portapapeles como una ficha
   * [Image #n] o, si no hay imagen, pega su texto en la entrada. */
  const onRightClick = (e: MouseEvent) => {
    if (e.button !== 2) return
    const text = selectedText()
    if (text) {
      copyAndTell(text)
      renderer.clearSelection()
      return
    }
    // la entrada lee el portapapeles (con su contador de envíos de este momento); sin entrada montada ni se lee
    void input.pasteClipboard?.().then(
      (pasted) => {
        if (!pasted) tell("nothing to paste")
      },
      () => tell("nothing to paste"),
    )
  }

  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
      if (exitTimer.current) clearTimeout(exitTimer.current)
      if (flashTimer.current) clearTimeout(flashTimer.current)
    }
  }, [])

  useKeyboard((k) => {
    const st = store.getState()
    // Ctrl+C con una selección del mouse la copia (no arma la salida)
    if (k.ctrl && k.name === "c") {
      const text = selectedText()
      if (text) {
        copyAndTell(text)
        renderer.clearSelection()
        return
      }
    }
    if (k.ctrl && k.name === "c") {
      // una sola salida aunque lleguen más Ctrl+C mientras se cierra
      if (exiting.current) return
      if (st.exitArmed || st.phase !== "ready") {
        exiting.current = true
        void actions.exit()
        return
      }
      store.dispatch({ type: "exit-armed", on: true })
      if (exitTimer.current) clearTimeout(exitTimer.current)
      exitTimer.current = setTimeout(() => store.dispatch({ type: "exit-armed", on: false }), 2000)
      return
    }
    // un diálogo de opciones abierto (también sobre el arranque) o el selector de modelo se quedan con las teclas
    if (st.choice && !st.permission) return
    if (st.picker && !st.permission && st.phase === "ready") return
    if (st.phase !== "ready") {
      // leyendo el prompt de sistema (el motor ya dijo READY): Esc la salta; se lee antes del primer mensaje
      if (k.name === "escape" && st.phase === "loading" && st.loading.loadedMs !== undefined) actions.interrupt()
      return
    }
    if (st.permission) {
      // con el permiso abierto, PgUp/PgDn mueven su vista previa (el resto de las teclas son del diálogo)
      if (k.name === "pageup" || k.name === "pagedown") {
        dialogRef.current?.page(k.name === "pageup" ? -1 : 1)
        k.preventDefault()
      }
      return
    }
    if (k.name === "escape") {
      // un Esc con la lista "/" o "@" abierta solo la cierra (InputBar); nunca interrumpe
      if (!k.defaultPrevented && !input.listOpen && st.status !== "idle") actions.interrupt()
    } else if (k.name === "pageup") {
      // ya arriba del todo y con items fuera de la ventana: se dibujan otros tantos (la vista no se mueve)
      if (!win.loadEarlier()) scrollRef.current?.scrollBy(-0.8, "viewport")
    } else if (k.name === "pagedown") scrollRef.current?.scrollBy(0.8, "viewport")
    else if (k.ctrl && k.name === "o") store.dispatch({ type: "toggle-expanded" })
  })

  return (
    <UiContext.Provider value={ctx}>
      <TickDriver ticker={ticker} animate={animate} />
      <box flexDirection="column" width="100%" height="100%" backgroundColor={theme.bg} onMouseDown={onRightClick}>
        {s.phase !== "ready" ? (
          <>
            {/* el logo se achica (o el arranque pasa a dos filas) para que el diálogo no lo tape */}
            <Splash s={s} reserve={s.choice ? choiceDialogRows(s.choice, width, theme) : 0} />
            {/* el nivel de privacidad se pregunta mientras el motor carga el modelo */}
            {s.choice ? (
              <box flexShrink={0} flexDirection="column" paddingLeft={1} paddingRight={1}>
                <ChoiceDialog key={s.choice.id} req={s.choice} onAnswer={(k) => actions.answerChoice(s.choice!.id, k)} armMs={permissionArmMs} clock={armClock} />
              </box>
            ) : null}
          </>
        ) : (
          <>
            <Header s={s} />
            <Transcript s={s} scrollRef={scrollRef} start={win.start} />
            <box flexShrink={0} flexDirection="column" paddingLeft={1} paddingRight={1}>
              <StatusRow
                status={s.status}
                busySince={s.busySince}
                queued={s.queued.length}
                cacheValid={s.cacheValid}
                width={width}
                prefill={s.prefill}
                engineLoad={engineLoad}
                wait={s.wait}
                quota={s.quotas["*"] ?? ""}
                jobs={s.jobs}
                sessions={s.sessions}
              />
              {s.permission ? (
                <PermissionDialog key={permissionKey} req={s.permission} onAnswer={(a) => actions.answerPermission(a, permissionKey)} apiRef={dialogRef} armMs={permissionArmMs} clock={armClock} />
              ) : s.choice ? (
                <ChoiceDialog key={s.choice.id} req={s.choice} onAnswer={(k) => actions.answerChoice(s.choice!.id, k)} armMs={permissionArmMs} clock={armClock} />
              ) : s.picker ? (
                <ModelPicker picker={s.picker} onPick={(ref) => actions.pickModel(ref)} armMs={permissionArmMs} clock={armClock} />
              ) : null}
              {/* oculta (no desmontada) mientras hay un diálogo: conserva lo escrito y el historial */}
              <box visible={s.permission === null && s.choice === null && s.picker === null} flexShrink={0} flexDirection="column">
                <InputBar actions={actions} busy={s.status !== "idle"} disabled={s.permission !== null || s.choice !== null || s.picker !== null} restore={s.inputRestore} plan={s.mode === "plan"} permissions={s.permissionMode} pathEnv={pathEnv} />
              </box>
            </box>
            <Footer s={s} />
          </>
        )}
      </box>
    </UiContext.Provider>
  )
}
