// Lo que una llamada a session_send hace correr en la terminal de una ventana (SP10 §3). La política tiene que evaluar
// EXACTAMENTE la línea que la terminal va a ejecutar, no el pedazo de esta llamada: "r" sin Enter y luego "m -rf build"
// corren `rm -rf build`, y unas teclas que editan (BSpace, Left…) cambian una línea ya aprobada sin que chimp vea el
// resultado.
//
// - Por ventana, chimp recuerda lo que escribió sin Enter (el pendiente: "" nada; null: no se sabe). El texto nuevo se
//   evalúa junto con el pendiente: con Enter (o un salto de línea en el texto) es la línea que corre; con `enter: false`,
//   la que queda escrita (en un programa que lee tecla por tecla, como un `read -n1` o vim, el texto actúa sin Enter: por
//   eso también se evalúa).
// - Lo que chimp no ve pregunta siempre (una vez): las teclas que editan, recorren el historial o completan (Up, Down,
//   Tab, Left, Right, BSpace), un Enter sin texto, texto con caracteres de control (un \t completa, un \x1b[A es Up, un
//   \x10 es el historial), texto escrito sobre un pendiente que no se sabe, y la expansión del historial de bash (`!!`,
//   `!rm`, `^a^b`, fc).
// - Sin preguntar, solo las teclas que no pueden ejecutar una línea nueva: C-c (vacía la línea), C-d, C-z, C-l y Escape.
//   C-d y C-z sobre una línea con texto, y Escape (en readline es el prefijo Meta: Esc . inserta el último argumento),
//   dejan el pendiente desconocido: lo que se escriba después pregunta hasta un C-c.
// - Lo que cambia la shell para las líneas siguientes (alias, funciones, trap, bind, PROMPT_COMMAND, PS1, source…)
//   pregunta siempre: después, una línea inocente podría correr lo que ese cambio esconde.
// - La ventana no tiene por qué ser una shell (un REPL, un servidor que lee su entrada, vim): chimp no sabe qué programa lee
//   la línea, así que siempre la evalúa como un comando de bash. En un REPL casi nada coincide con una regla `bash:`, así que
//   pregunta (el lado seguro); una regla deny `bash:rm` también niega una línea de REPL que empiece con `rm` (sin daño). La
//   jaula de la ventana encierra lo que el programa haga.
// - Lo que el usuario escribe a mano en la ventana (adjuntado con tmux) chimp no lo ve: es suyo.
import type { Args } from "../tools/types"

/** Las teclas que no pueden ejecutar una línea nueva: no preguntan. */
export const QUIET_KEYS: readonly string[] = ["C-c", "C-d", "C-z", "C-l", "Escape"]

/** Lo que chimp sabe de una ventana propia (la política decide con esto y la ejecución revisa que siga igual). */
export interface SessionView {
  /** El pid del panel cuando chimp supo de la ventana (otro pid: la ventana se creó otra vez). */
  pid: number | null
  jailed: boolean
  /** La carpeta con la que arrancó, mientras ninguna línea pudo cambiarla (null: no se sabe). */
  cwd: string | null
  /** Lo que chimp escribió sin Enter desde la última línea ("" nada; null: no se sabe). */
  pending: string | null
  /** La creó el modelo (session_start) en esta corrida de chimp. */
  agent: boolean
}

export interface SendInput {
  text: string
  keys: string[]
  enter: boolean
}

/** Los argumentos de session_send como los usa la herramienta (texto solo si es cadena; `enter` por omisión con texto). */
export function sendInput(a: Args): SendInput {
  const text = typeof a.text === "string" ? a.text : ""
  const keys = Array.isArray(a.keys) ? a.keys.filter((k): k is string => typeof k === "string") : []
  const enter = typeof a.enter === "boolean" ? a.enter : text !== ""
  return { text, keys, enter }
}

export interface SendPlan {
  /** Lo que la política evalúa como un comando de bash: las líneas que corren y, si la llamada escribe texto, la que queda
   * escrita, unidas con \n. De una línea que chimp no conoce entera, lo que esta llamada escribió en ella (las reglas deny
   * lo revisan igual; `unseen` ya pregunta). "" si la llamada no escribe texto ni corre una línea visible. */
  line: string
  /** Por qué chimp no ve lo que va a correr (pregunta siempre, una vez), o null. */
  unseen: string | null
  /** Por qué la línea cambia la shell para las líneas siguientes (pregunta siempre), o null. */
  hooks: string | null
  /** Corre al menos una línea (Enter o un salto de línea en el texto). */
  submits: boolean
  /** Lo escrito sin Enter al terminar (null: no se sabe). */
  after: string | null
  /** La carpeta de la ventana puede cambiar (cd, una línea que chimp no ve, source…): desde ahí no se sabe. */
  moves: boolean
}

/** Caracteres de control que la terminal interpreta como teclas (todo C0 salvo \n y \r, DEL y C1): \t completa, \x1b
 * empieza Up/Down/Meta, \x10 y \x12 recorren el historial, \x0f corre una línea del historial, \x15 borra la línea… */
const CONTROL = /[\u0000-\u0009\u000b\u000c\u000e-\u001f\u007f-\u009f]/
const CONTROL_ALL = /[\u0000-\u0009\u000b\u000c\u000e-\u001f\u007f-\u009f]/g

/** Las teclas que editan, recorren el historial o completan (preguntan siempre). */
const EDIT_KEYS = new Set(["Up", "Down", "Tab", "Left", "Right", "BSpace"])

/** La expansión del historial de bash (shell interactiva): `!!`, `!-2`, `!rm`, `!$`, `^viejo^nuevo` y fc. */
function historyUse(line: string): string | null {
  if (/![^\s=(]/.test(line)) return "bash history expansion (!) runs a line from the history"
  if (/(^|\n)\s*\^/.test(line)) return "^old^new re-runs the previous line"
  if (/(^|[\s;&|(`])fc(\s|$|[;&|)])/.test(line)) return "fc re-runs lines from the history"
  return null
}

/** Lo que cambia la shell para las líneas siguientes: alias, funciones, trap, bind, enable, complete, source y `.`, y las
 * variables que la shell corre o expande en cada prompt. */
function shellHooks(line: string): string | null {
  const m = /(^|[\s;&|(){}`])(alias|trap|bind|enable|complete|source|function)(\s|$)/.exec(line)
  if (m) return `${m[2]} changes what later lines run`
  if (/(^|[\s;&|(){}`])\.\s+\S/.test(line)) return ". (source) changes what later lines run"
  if (/(^|[\s;&|(){}`])(PROMPT_COMMAND|PS0|PS1|PS2|PS4|BASH_ENV|ENV)\+?=/.test(line)) return "a prompt or startup variable runs code before later lines"
  if (/[A-Za-z_][\w.:-]*\s*\(\s*\)\s*[{(]/.test(line)) return "a function definition changes what later lines run"
  return null
}

/** cd, pushd o popd en la línea: la carpeta de la ventana cambia. */
const MOVES = /(^|[\s;&|(){}`])(cd|pushd|popd)(\s|$|[;&|)])/

/**
 * Lo que la llamada hace correr: el texto (cada \n o \r es un Enter), luego las teclas en orden y luego el Enter de
 * `enter`, sobre el pendiente de la ventana.
 */
export function planSend(pending: string | null, input: SendInput): SendPlan {
  let line: string | null = pending
  // lo que esta llamada escribió en la línea actual: lo único que chimp ve de una línea que no conoce entera (las reglas
  // deny y la guarda de archivos sensibles lo revisan igual; la pregunta fija ya está)
  let typed = ""
  const ran: { line: string | null; typed: string }[] = []
  let unseen: string | null = null
  const note = (why: string) => {
    unseen ??= why
  }
  const submit = () => {
    ran.push({ line, typed })
    // la línea se manda y la siguiente empieza vacía
    line = ""
    typed = ""
  }
  if (input.text) {
    if (line === null) note("text typed over a line chimp can not see (send C-c first to clear it)")
    if (CONTROL.test(input.text)) note("the text has control characters, which the terminal reads as keys")
    const parts = input.text.split(/\r|\n/)
    parts.forEach((p, i) => {
      line = line === null ? null : line + p
      // lo que se ve de un texto con caracteres de control, sin ellos (van a un diálogo)
      typed += p.replace(CONTROL_ALL, "?")
      if (i < parts.length - 1) submit()
    })
    // con caracteres de control la línea no se sabe (un \x15 la borra, un \x10 trae otra del historial)
    if (CONTROL.test(input.text)) line = null
  }
  for (const k of input.keys) {
    if (k === "Enter") submit()
    else if (k === "C-c") {
      line = ""
      typed = ""
    } else if (k === "C-d" || k === "C-z") line = line === "" ? "" : null
    else if (k === "Escape") line = null
    else if (k === "C-l") continue
    else {
      if (EDIT_KEYS.has(k)) note(`${k} edits, completes or recalls a line chimp can not see`)
      else note(`${k} is not a key chimp knows`)
      line = null
    }
  }
  if (input.enter) submit()
  const submits = ran.length > 0
  if (ran.some((r) => r.line === null)) note("a line chimp can not see would run")
  if (submits && !input.text) note("Enter without text runs a line chimp did not type in this call")
  const shown = (l: string | null, t: string) => (l !== null ? l : t)
  const last = input.text ? shown(line, typed) : ""
  const visible = [...ran.map((r) => shown(r.line, r.typed)).filter((x, i) => x !== "" || ran[i]!.line !== null), ...(last !== "" ? [last] : [])]
  const joined = visible.join("\n")
  if (submits && joined.trim() === "") note("Enter on an empty line answers whatever the program in the window is asking")
  const hist = historyUse(joined)
  if (hist) note(hist)
  const hooks = shellHooks(joined)
  const moves = (submits && unseen !== null) || hooks !== null || ran.some((r) => MOVES.test(shown(r.line, r.typed)))
  return { line: joined, unseen, hooks, submits, after: line, moves }
}

/** ¿Cambió la ventana desde que la política decidió? (el motivo, o null). Solo cuenta lo que la decisión dio por sabido. */
export function staleView(assumed: SessionView, now: SessionView | undefined): string | null {
  if (!now) return null
  if (assumed.pid !== null && now.pid !== assumed.pid) return "it was started again"
  if (assumed.jailed && !now.jailed) return "it now runs outside the sandbox"
  if (assumed.cwd !== null && now.cwd !== assumed.cwd) return "its folder is no longer known"
  if (assumed.pending !== null && now.pending !== assumed.pending) return "what is typed in it changed"
  if (assumed.agent && !now.agent) return "it is no longer one the model started in this run"
  return null
}
