// La aplicación: arranque o (encabezado, transcripción, permiso/entrada, pie) y las teclas globales.
import type { ScrollBoxRenderable } from "@opentui/core"
import { useKeyboard, useRenderer } from "@opentui/react"
import { useEffect, useMemo, useRef } from "react"
import type { PermissionAnswer } from "../permissions"
import { Footer } from "./components/Footer"
import { Header } from "./components/Header"
import { InputBar, type InputActions } from "./components/InputBar"
import { PermissionDialog } from "./components/PermissionDialog"
import { Splash } from "./components/Splash"
import { Transcript } from "./components/Transcript"
import { Ticker, TickDriver, UiContext } from "./context"
import { useUiState, type UiStore } from "./state"
import { syntaxStyleFor, THEMES } from "./theme"

export interface AppActions extends InputActions {
  submit(text: string): void
  interrupt(): void
  answerPermission(a: PermissionAnswer): void
  exit(): Promise<void>
}

export function App({ store, actions, animate = true }: { store: UiStore; actions: AppActions; animate?: boolean }) {
  const s = useUiState(store)
  const renderer = useRenderer()
  const theme = THEMES[s.theme]
  const syntax = useMemo(() => syntaxStyleFor(renderer, theme), [renderer, theme])
  const ticker = useMemo(() => new Ticker(), [])
  const ctx = useMemo(() => ({ theme, syntax, animate, ticker }), [theme, syntax, animate, ticker])
  const scrollRef = useRef<ScrollBoxRenderable>(null)
  const exitTimer = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(
    () => () => {
      if (exitTimer.current) clearTimeout(exitTimer.current)
    },
    [],
  )

  useKeyboard((k) => {
    const st = store.getState()
    if (k.ctrl && k.name === "c") {
      if (st.exitArmed || st.phase !== "ready") {
        void actions.exit()
        return
      }
      store.dispatch({ type: "exit-armed", on: true })
      if (exitTimer.current) clearTimeout(exitTimer.current)
      exitTimer.current = setTimeout(() => store.dispatch({ type: "exit-armed", on: false }), 2000)
      return
    }
    if (st.phase !== "ready" || st.permission) return
    // un Esc que ya usó la entrada (cerrar la lista de sugerencias) no interrumpe
    if (k.name === "escape") {
      if (!k.defaultPrevented && st.status !== "idle") actions.interrupt()
    } else if (k.name === "pageup") scrollRef.current?.scrollBy(-0.8, "viewport")
    else if (k.name === "pagedown") scrollRef.current?.scrollBy(0.8, "viewport")
    else if (k.ctrl && k.name === "o") store.dispatch({ type: "toggle-expanded" })
  })

  return (
    <UiContext.Provider value={ctx}>
      <TickDriver ticker={ticker} animate={animate} />
      <box flexDirection="column" width="100%" height="100%" backgroundColor={theme.bg}>
        {s.phase !== "ready" ? (
          <Splash s={s} />
        ) : (
          <>
            <Header s={s} />
            <Transcript s={s} scrollRef={scrollRef} />
            <box flexShrink={0} flexDirection="column" paddingLeft={1} paddingRight={1}>
              {s.permission ? <PermissionDialog key={s.permission.id} req={s.permission} onAnswer={(a) => actions.answerPermission(a)} /> : null}
              {/* oculta (no desmontada) mientras hay un permiso: conserva lo escrito y el historial */}
              <box visible={s.permission === null} flexShrink={0} flexDirection="column">
                <InputBar actions={actions} busy={s.status !== "idle"} disabled={s.permission !== null} />
              </box>
            </box>
            <Footer s={s} />
          </>
        )}
      </box>
    </UiContext.Provider>
  )
}
