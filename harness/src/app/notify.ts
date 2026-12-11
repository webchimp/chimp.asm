// Avisos cuando un turno largo termina o espera al usuario (SP7 bloque 1, tarea 4). Sección `notify` de config.json
// (solo la del usuario): `bell` (BEL), `desktop` (notificación de escritorio y progreso en la pestaña), `minTurnSeconds` y
// `onWaiting`. Más el hook `Notification` (configuración del usuario o fuentes confiadas con /hooks trust), para mandar un
// Telegram o un ntfy con un `curl`.
//
// Cuándo: al terminar un turno (done, error o límite de pasos; Esc no) o, con `onWaiting`, al abrirse un diálogo
// (permiso, opciones, llamadas repetidas) a mitad de un turno, si el usuario lleva al menos `minTurnSeconds` sin
// intervenir (y, sin esperar, los avisos "warn" o "error" de la red de seguridad de git de la jaula de bash: kind "git"):
// la cuenta empieza con el turno y vuelve a empezar cada vez que contesta un diálogo (si acaba de contestar,
// está viendo la pantalla). Un aviso de espera también reinicia la cuenta: uno por tramo. Los subagentes no avisan (sus
// eventos llegan envueltos y el controlador no los cuenta como turno); sus diálogos sí, porque esperan al usuario en la
// interfaz del padre.
//
// Las secuencias (Windows Terminal, finales de 2026):
// - BEL (\x07): todas las terminales. En Windows Terminal, con `bellStyle` "taskbar" parpadea la barra de tareas y con
//   "notification" muestra un aviso (con el título de la pestaña).
// - OSC 777 ; notify ; título ; cuerpo BEL (la de urxvt): Windows Terminal la muestra como notificación de Windows desde
//   la 1.26 (PR microsoft/terminal#20012, junio 2026), solo con `compatibility.allowOSC777: true` en el perfil y solo si
//   la ventana no tiene el foco; al hacer clic, trae esa ventana. https://github.com/microsoft/terminal/pull/20012
//   También la entienden kitty, Ghostty, WezTerm, foot y urxvt; las demás ignoran un OSC desconocido. No se usa OSC 9
//   (notificación de iTerm2): en Windows Terminal OSC 9 es la familia de ConEmu y no muestra nada; mandar las dos daría
//   dos avisos en una terminal que entiende ambas.
// - OSC 9 ; 4 ; estado ; progreso BEL (ConEmu): el anillo de la pestaña y el progreso de la barra de tareas de Windows
//   Terminal (desde la 1.6). Estado 3 = indeterminado mientras corre el turno, 0 = quitarlo al terminar.
//   https://learn.microsoft.com/en-us/windows/terminal/tutorials/progress-bar-sequences
//   Solo con WT_SESSION (Windows Terminal; WSL la hereda): en iTerm2 viejo o kitty, OSC 9 es una notificación y el
//   progreso saldría como un aviso "4;3;0".
// Se escriben por la sesión nativa del renderer de OpenTUI (rendererWriter): esos bytes van en la misma cola ordenada que
// los cuadros, así que nunca caen a mitad de un dibujo. renderer.triggerNotification() no sirve aquí: solo escribe si
// detectó que la terminal anuncia notificaciones (OSC 99), y Windows Terminal no lo anuncia.
import { basename } from "node:path"
import type { TurnEndReason } from "../agent/events"
import { matches, type HookResult, type HookSpec } from "../hooks/runner"

export interface NotifySettings {
  bell: boolean
  desktop: boolean
  minTurnSeconds: number
  onWaiting: boolean
}
/** `git`: un aviso de la red de seguridad de git de la jaula de bash (sandbox/git.ts GIT_NOTIFY_KIND), nivel warn o error. */
export type NotifyKind = "done" | "error" | "limit" | "waiting" | "git"

export const NOTIFY_DEFAULTS: NotifySettings = { bell: true, desktop: true, minTurnSeconds: 20, onWaiting: true }

export const BEL = "\x07"
/** Notificación de escritorio (OSC 777 de urxvt; Windows Terminal ≥ 1.26 con compatibility.allowOSC777). */
export const osc777 = (title: string, body: string) => `\x1b]777;notify;${title};${body}${BEL}`
/** Progreso indeterminado en la pestaña y la barra de tareas (OSC 9;4 de ConEmu, Windows Terminal). */
export const PROGRESS_BUSY = `\x1b]9;4;3;0${BEL}`
export const PROGRESS_CLEAR = `\x1b]9;4;0;0${BEL}`

const TEXT_MAX = 200
/** El texto de una notificación: sin caracteres de control (cortarían la secuencia), sin ";" (separa los campos de OSC
 * 777: Windows Terminal tomaría solo el primer pedazo), en una línea y con tope. */
export function notifyText(s: string): string {
  const one = s
    .replace(/[\x00-\x1f\x7f-\x9f]+/g, " ")
    .replace(/;/g, ",")
    .replace(/ {2,}/g, " ")
    .trim()
  return one.length > TEXT_MAX ? one.slice(0, TEXT_MAX) : one
}

/** "25 s", "2 min 5 s", "1 h 3 min". */
export function fmtDuration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000))
  if (s < 60) return `${s} s`
  if (s < 3600) return s % 60 ? `${Math.floor(s / 60)} min ${s % 60} s` : `${s / 60} min`
  const m = Math.floor(s / 60) % 60
  return m ? `${Math.floor(s / 3600)} h ${m} min` : `${Math.floor(s / 3600)} h`
}

/** El título de la notificación: "chimp · <carpeta>" (con varias pestañas se sabe cuál fue). */
export const notifyTitle = (cwd: string) => notifyText(`chimp · ${basename(cwd) || cwd}`)

/**
 * Escribe secuencias por la sesión nativa del renderer de OpenTUI (`nativeSession.write`, la que usa OpenTUI para sus
 * propios bytes fuera del cuadro): en orden con los cuadros, sin romper el dibujo. Es un campo privado de la 0.9.10 (una
 * prueba verifica que exista): sin él, o si la terminal ya se cerró, no escribe nada.
 */
export function rendererWriter(renderer: unknown): (seq: string) => unknown {
  const session = (renderer as { nativeSession?: { write?: (b: Uint8Array) => boolean } } | null)?.nativeSession
  if (!session || typeof session.write !== "function") return () => {}
  const enc = new TextEncoder()
  return (seq) => {
    try {
      // false: la cola nativa está llena y la secuencia se perdió (quien la necesite puede reintentarla)
      return session.write!(enc.encode(seq))
    } catch {
      // la terminal se cerró: un aviso menos
      return true
    }
  }
}

export interface NotifierOptions {
  settings: () => NotifySettings
  /** Escribe a la terminal (rendererWriter); sin él no se escribe nada (pruebas). */
  write?: (seq: string) => unknown
  /** Reloj monótono en ms (por omisión performance.now(): el del sistema puede saltar en WSL). */
  now?: () => number
  /** Hay Windows Terminal (WT_SESSION): solo entonces el progreso OSC 9;4. */
  progress?: boolean
  /** El título de la notificación de escritorio. */
  title: string
  /** Los hooks vigentes (solo cuentan los de evento Notification). */
  hooks: () => HookSpec[]
  /** Corre un hook (runHook con su cwd, su entorno mínimo y su tope de tiempo). */
  runHook: (h: HookSpec, input: Record<string, unknown>) => Promise<HookResult>
  /** La entrada JSON del hook (notificationInput). */
  input: (kind: NotifyKind, message: string) => Record<string, unknown>
  /** Lo que el hook le dice al usuario (un fallo, un tope de tiempo, su systemMessage). */
  notice: (text: string, level: "info" | "warn") => void
}

export class Notifier {
  /** Desde cuándo el usuario no interviene en el turno en curso (null: no hay turno). */
  private since: number | null = null
  private progressOn = false
  /** El quitar-progreso (OSC 9;4;0) se perdió por cola llena: se reintenta en el siguiente tick y en el siguiente idle. */
  private clearLost = false
  private closed = false
  constructor(private o: NotifierOptions) {}

  private now(): number {
    return this.o.now ? this.o.now() : performance.now()
  }
  /** false si el escritor avisa que la cola está llena (la secuencia se perdió). */
  private write(seq: string): boolean {
    return this.o.write?.(seq) !== false
  }
  /** Reintenta el quitar-progreso perdido (si no empezó otro progreso entretanto); true si ya no queda pendiente. */
  private retryClear(): boolean {
    if (!this.clearLost) return true
    if (this.progressOn || this.write(PROGRESS_CLEAR)) this.clearLost = false
    return !this.clearLost
  }
  private settings(): NotifySettings {
    return this.o.settings() ?? NOTIFY_DEFAULTS
  }

  /** Empieza un turno (o una operación ocupada como /compact); si ya corre uno, nada. */
  turnStart(): void {
    if (this.closed || this.since !== null) return
    this.since = this.now()
    if (this.o.progress && this.settings().desktop) {
      this.write(PROGRESS_BUSY)
      this.progressOn = true
      this.clearLost = false
    }
  }

  /** El usuario contestó un diálogo: la cuenta vuelve a empezar. */
  attended(): void {
    if (this.since !== null) this.since = this.now()
  }

  /** El turno terminó: avisa si duró lo suficiente sin el usuario (Esc no avisa: el usuario está ahí). */
  turnEnd(reason: TurnEndReason): void {
    const since = this.since
    this.idle()
    if (since === null || this.closed || reason === "interrupted") return
    const ms = this.now() - since
    if (ms < this.settings().minTurnSeconds * 1000) return
    const d = fmtDuration(ms)
    const text = reason === "done" ? `Done after ${d}` : reason === "error" ? `Stopped with an error after ${d}` : `Stopped at the step limit after ${d}`
    this.alert(reason, text)
  }

  /** La operación ocupada terminó (también sin turn-end, p. ej. /compact): se quita el progreso. */
  idle(): void {
    this.since = null
    if (this.progressOn) {
      this.progressOn = false
      if (!this.write(PROGRESS_CLEAR)) {
        this.clearLost = true
        setTimeout(() => void this.retryClear(), 0)
      }
    } else this.retryClear()
  }

  /** Se abrió un diálogo que espera al usuario a mitad de un turno (`what`: "allow bash?", el título del diálogo). */
  waiting(what: string): void {
    if (this.closed || this.since === null || !this.settings().onWaiting) return
    const now = this.now()
    if (now - this.since < this.settings().minTurnSeconds * 1000) return
    // uno por tramo: el siguiente aviso de espera necesita otros minTurnSeconds sin el usuario
    this.since = now
    this.alert("waiting", `Waiting for you: ${what}`)
  }

  /** Un aviso de la red de seguridad de git (nivel warn o error) después de un comando en la jaula: siempre (no depende
   * de cuánto lleve el turno), con el kind "git" para los hooks Notification. */
  git(message: string): void {
    if (this.closed) return
    this.alert("git", message)
  }

  /** chimp sale: se quita el progreso y ya no hay avisos. */
  close(): void {
    this.idle()
    this.closed = true
  }

  private alert(kind: NotifyKind, message: string): void {
    const s = this.settings()
    const text = notifyText(message)
    if (s.bell) this.write(BEL)
    if (s.desktop) this.write(osc777(notifyText(this.o.title), text))
    // los hooks Notification, en segundo plano y en paralelo (cada uno con su tope): nunca esperan ni bloquean nada
    for (const h of this.o.hooks()) {
      if (h.event !== "Notification" || !matches(h, kind, [])) continue
      void this.o
        .runHook(h, this.o.input(kind, text))
        .then((r) => {
          if (r.toUser) this.o.notice(r.toUser, r.ok ? "info" : "warn")
        })
        .catch(() => {})
    }
  }
}
