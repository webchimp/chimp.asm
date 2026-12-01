// Selector de modelo (/model sin argumento): una lista modal anclada abajo (el mismo marco que los diálogos), agrupada por
// proveedor con un encabezado por grupo y su nota (cuota que queda, "no key"). Columnas: modelo · estado · contexto · lo
// que sabe hacer (tools, vision). El modelo activo lleva "◆ active"; los que no se pueden elegir van atenuados y el
// cursor los salta.
// - Teclas: ↑/↓ o k/j mueven, PgUp/PgDn de a una página, Enter fija, `a` vuelve al ruteo automático, Esc cierra sin
//   cambiar nada. "/" filtra escribiendo (Esc borra el filtro; otro Esc cierra).
// - Las teclas que eligen no cuentan los primeros `armMs` (como en los diálogos): un Enter que venía de la entrada no
//   fija nada por accidente. Esc y moverse valen desde el principio.
// - Contexto: la ventana que chimp usa por petición (§9: tope por petición, compactación y lo aprendido tras un 413) y,
//   en terminales anchas, la ventana del modelo según su lista o el catálogo.
import { useKeyboard } from "@opentui/react"
import { useEffect, useRef, useState } from "react"
import { fmtCtx, type PickerItem } from "../../router/usage"
import { useUi } from "../context"
import type { PickerState } from "../state"
import { cellWidth, showControls } from "../text"
import { privacyColor, type Theme } from "../theme"
import type { ArmClock } from "./ChoiceDialog"
import { ARM_MS, dialogCols } from "./PermissionDialog"

const REAL_CLOCK: ArmClock = {
  now: () => Date.now(),
  setTimeout: (f, ms) => setTimeout(f, ms),
  clearTimeout: (id) => clearTimeout(id as ReturnType<typeof setTimeout>),
}

/** El punto y el color de un estado. */
export function statusMark(status: string, t: Theme): { mark: string; fg: string } {
  if (status === "ok" || status === "on") return { mark: "●", fg: t.ok }
  if (status === "not tried yet") return { mark: "○", fg: t.muted }
  if (status.startsWith("cooldown")) return { mark: "◐", fg: t.warn }
  if (status.startsWith("exhausted")) return { mark: "◌", fg: t.err }
  if (status.startsWith("loading")) return { mark: "◌", fg: t.accent }
  if (status.startsWith("not loaded")) return { mark: "○", fg: t.muted }
  if (status.startsWith("disabled")) return { mark: "✕", fg: t.err }
  return { mark: "–", fg: t.faint }
}

/** Recorta a `w` celdas con "…" al final (sin partir un carácter ancho). */
export function clip(s: string, w: number): string {
  if (w <= 0) return ""
  if (cellWidth(s) <= w) return s
  let out = ""
  for (const ch of s) {
    if (cellWidth(out + ch) > w - 1) break
    out += ch
  }
  return out + "…"
}
const pad = (s: string, w: number) => s + " ".repeat(Math.max(0, w - cellWidth(s)))
const padLeft = (s: string, w: number) => " ".repeat(Math.max(0, w - cellWidth(s))) + s

/** Anchos de las columnas para `cols` celdas interiores. */
export function pickerColumns(cols: number): { name: number; status: number; ctx: number; caps: number; wideCtx: boolean } {
  const wideCtx = cols >= 96
  // 30: "○ not loaded (loads on select)" entero en terminales anchas
  const status = cols >= 110 ? 30 : cols >= 100 ? 26 : cols >= 70 ? 21 : 15
  const ctx = wideCtx ? 13 : 6
  const caps = cols >= 64 ? 12 : 3
  const name = Math.max(8, cols - 2 - status - ctx - caps - 3)
  return { name, status, ctx, caps, wideCtx }
}

/** ¿El item pasa el filtro? (proveedor, modelo o la referencia, sin mayúsculas). */
const matches = (it: PickerItem, q: string) => !q || `${it.ref} ${it.model}`.toLowerCase().includes(q.toLowerCase())

/** Filas que el selector deja para la lista con la terminal de `height` filas (cabecera, pie, marco y fila de estado). */
export function pickerListRows(height: number): number {
  return Math.max(4, height - 12)
}

type Line = { kind: "header"; provider: string } | { kind: "item"; i: number }

export function ModelPicker({
  picker,
  onPick,
  armMs = ARM_MS,
  clock = REAL_CLOCK,
}: {
  picker: PickerState
  /** La referencia elegida, "auto", o null (Esc: cerrar sin cambiar). */
  onPick: (ref: string | null) => void
  armMs?: number
  clock?: ArmClock
}) {
  const { theme: t, width, height } = useUi()
  const [sel, setSel] = useState(picker.selected)
  const [filter, setFilter] = useState<string | null>(null)
  const mountedAt = useRef(clock.now())
  const [armed, setArmed] = useState(armMs <= 0)
  const armedRef = useRef(armMs <= 0)
  useEffect(() => {
    if (armed) return
    const id = clock.setTimeout(
      () => {
        armedRef.current = true
        setArmed(true)
      },
      Math.max(0, armMs - (clock.now() - mountedAt.current)),
    )
    return () => clock.clearTimeout(id)
  }, [armed, armMs, clock])

  const items = picker.items
  const q = filter ?? ""
  const visible = items.map((it, i) => ({ it, i })).filter((x) => matches(x.it, q))
  const pickable = visible.filter((x) => x.it.selectable).map((x) => x.i)
  // el cursor siempre en uno elegible y visible (si el filtro lo escondió, el primero que quede)
  const cur = pickable.includes(sel) ? sel : (pickable[0] ?? -1)

  // con la actualización funcional: dos teclas en el mismo lote mueven dos veces
  const move = (d: number) => {
    if (!pickable.length) return
    const n = pickable.length
    setSel((prev) => {
      const at = pickable.indexOf(pickable.includes(prev) ? prev : pickable[0]!)
      return pickable[(((at + d) % n) + n) % n]!
    })
  }
  const ready = () => armedRef.current || clock.now() - mountedAt.current >= armMs

  useKeyboard((k) => {
    if (k.ctrl || k.meta) return
    if (k.name === "escape") {
      if (filter !== null && filter !== "") return setFilter("")
      if (filter !== null) return setFilter(null)
      return onPick(null)
    }
    if (k.name === "up" || (filter === null && k.name === "k") || (k.name === "tab" && k.shift)) return move(-1)
    if (k.name === "down" || (filter === null && k.name === "j") || k.name === "tab") return move(1)
    if (k.name === "pageup") return move(-5)
    if (k.name === "pagedown") return move(5)
    if (k.name === "home") return setSel(pickable[0] ?? -1)
    if (k.name === "end") return setSel(pickable.at(-1) ?? -1)
    if (k.name === "return") {
      if (!ready() || cur < 0) return
      return onPick(items[cur]!.ref)
    }
    if (filter !== null) {
      if (k.name === "backspace") return setFilter((f) => (f ?? "").slice(0, -1))
      const ch = k.sequence
      if (ch && ch.length === 1 && ch >= " " && ch !== "\x7f") setFilter((f) => (f ?? "") + ch)
      return
    }
    if (k.sequence === "/" || k.name === "/" || k.name === "slash") return setFilter("")
    if (k.name === "a") {
      if (!ready() || !items.some((it) => it.ref === "auto" && it.selectable)) return
      return onPick("auto")
    }
  })

  const cols = dialogCols(width)
  const c = pickerColumns(cols)
  // las líneas (encabezados de grupo y modelos) y la ventana que se dibuja alrededor del cursor
  const lines: Line[] = []
  let last = ""
  for (const { it, i } of visible) {
    if (it.provider !== last && it.provider !== "auto" && it.provider !== "local") lines.push({ kind: "header", provider: it.provider })
    last = it.provider
    lines.push({ kind: "item", i })
  }
  const budget = pickerListRows(height)
  const curLine = Math.max(0, lines.findIndex((l) => l.kind === "item" && l.i === cur))
  let start = 0
  if (lines.length > budget) {
    start = Math.min(Math.max(0, curLine - Math.floor(budget / 2)), lines.length - budget)
    // un encabezado justo arriba de la ventana se muestra con su primer modelo
    if (start > 0 && lines[start - 1]?.kind === "header" && curLine - start < budget - 1) start--
  }
  const shown = lines.slice(start, start + budget)
  const above = start
  const below = Math.max(0, lines.length - start - budget)

  const level = picker.level
  const levelFg = level ? (privacyColor(t, level) ?? t.accent) : t.accent
  const fgDim = armed ? t.muted : t.faint

  const itemRow = (it: PickerItem, i: number) => {
    const on = i === cur && armed
    const current = it.ref === picker.current
    const dim = !it.selectable
    const sm = statusMark(it.status, t)
    const nameFg = dim ? t.faint : on ? t.fg : current ? t.accent : t.fg
    const special = it.ref === "auto" || it.ref === "local"
    const tag = current ? " ◆" : ""
    const label = special ? `${it.ref === "auto" ? "auto" : "local"}  ${it.model}` : it.model
    const name = clip(showControls(label), c.name - cellWidth(tag))
    const usable = it.window ?? it.context
    const ctxText =
      it.ref === "auto"
        ? ""
        : c.wideCtx && it.context > 0 && usable > 0 && usable < it.context
          ? `${fmtCtx(usable)} / ${fmtCtx(it.context)}`
          : it.context > 0
            ? fmtCtx(usable)
            : "?"
    const caps =
      it.ref === "auto" ? ["", ""] : c.caps >= 12 ? [it.tools ? "tools" : "", it.vision ? "vision" : ""] : [it.tools ? "t" : "", it.vision ? "v" : ""]
    const bg = on ? t.selBg : t.panel
    return (
      <box key={`i${i}`} height={1} flexShrink={0} flexDirection="row" backgroundColor={bg}>
        <text wrapMode="none">
          <span fg={on ? t.accent : t.faint} bg={bg}>
            {on ? "❯ " : "  "}
          </span>
          <span fg={nameFg} bg={bg}>
            {special ? (
              <>
                <strong>{name.slice(0, it.ref === "auto" ? 4 : 5)}</strong>
                {name.slice(it.ref === "auto" ? 4 : 5)}
              </>
            ) : current || on ? (
              <strong>{name}</strong>
            ) : (
              name
            )}
          </span>
          <span fg={t.accent} bg={bg}>
            {tag}
          </span>
          <span bg={bg}>{" ".repeat(Math.max(0, c.name - cellWidth(name) - cellWidth(tag)) + 1)}</span>
          <span fg={dim ? t.faint : sm.fg} bg={bg}>{`${sm.mark} `}</span>
          <span fg={dim ? t.faint : it.status === "ok" || it.status === "on" ? t.fg : t.muted} bg={bg}>
            {pad(clip(it.status, c.status - 2), c.status - 2)}
          </span>
          <span fg={dim ? t.faint : t.fg} bg={bg}>{` ${padLeft(ctxText, c.ctx)}`}</span>
          <span fg={dim ? t.faint : t.ok} bg={bg}>{` ${caps[0]}`}</span>
          <span fg={dim ? t.faint : t.hl} bg={bg}>{`${caps[0] && caps[1] ? " " : ""}${caps[1]}`}</span>
        </text>
      </box>
    )
  }

  const headerRow = (provider: string, key: string) => {
    const name = ` ${provider} `
    const full = picker.notes && Object.hasOwn(picker.notes, provider) ? showControls(picker.notes[provider]!) : ""
    // la nota se recorta (al final) para dejar el nombre y un tramo de raya
    const note = full ? clip(full, cols - cellWidth(name) - 6) : ""
    const noteFg = /^(no key|no consent)/.test(note) ? t.faint : /exhausted/.test(note) ? t.warn : t.muted
    const fill = Math.max(1, cols - cellWidth(name) - (note ? cellWidth(note) + 2 : 0) - 1)
    return (
      <box key={key} height={1} flexShrink={0} flexDirection="row">
        <text wrapMode="none">
          <span fg={t.border}>{"─"}</span>
          <span fg={t.hl}>
            <strong>{name}</strong>
          </span>
          <span fg={t.border}>{"─".repeat(fill)}</span>
          <span fg={noteFg}>{note ? ` ${note} ` : ""}</span>
        </text>
      </box>
    )
  }

  const n = items.filter((it) => it.selectable && it.ref !== "auto").length
  const hint =
    filter !== null
      ? `type to filter · ↑↓ move · enter pin · esc ${filter ? "clear" : "done"}`
      : width <= 80
        ? "↑↓ move · enter pin · a auto · / filter · esc"
        : "↑↓ / jk move · enter pin · a auto · / filter · esc close"
  const scroll = [above ? `↑${above}` : "", below ? `↓${below}` : ""].filter(Boolean).join(" ")
  // la primera fila: el activo y cuántos hay, sin pisar "privacy <nivel>" (primero se va la cuenta, luego se recorta el activo)
  const top = (() => {
    const room = cols - (level ? cellWidth(`privacy ${level}`) + 2 : 0) - cellWidth("active ")
    const active = showControls(picker.active ?? picker.current)
    const count = ` · ${n} model${n === 1 ? "" : "s"} available`
    if (cellWidth(active + count) <= room) return { active, count }
    return { active: clip(active, room), count: "" }
  })()
  return (
    <box
      border
      borderStyle="rounded"
      borderColor={t.accent}
      title={" ◆ Choose a model "}
      titleColor={t.accent}
      flexDirection="column"
      paddingLeft={1}
      paddingRight={1}
      backgroundColor={t.panel}
      flexShrink={0}
    >
      <box height={1} flexShrink={0} flexDirection="row">
        <text wrapMode="none" flexGrow={1} flexShrink={1}>
          <span fg={t.muted}>{"active "}</span>
          <span fg={t.fg}>
            <strong>{top.active}</strong>
          </span>
          <span fg={t.faint}>{top.count}</span>
        </text>
        {level ? (
          <text wrapMode="none" flexShrink={0}>
            <span fg={t.muted}>{"privacy "}</span>
            <span fg={levelFg}>
              <strong>{level}</strong>
            </span>
          </text>
        ) : null}
      </box>
      {filter !== null ? (
        <box height={1} flexShrink={0}>
          <text wrapMode="none" truncate>
            <span fg={t.accent}>{"/ "}</span>
            <span fg={t.fg}>{showControls(filter)}</span>
            <span fg={t.accent}>{"▏"}</span>
            <span fg={t.faint}>{`  ${pickable.length} match${pickable.length === 1 ? "" : "es"}`}</span>
          </text>
        </box>
      ) : null}
      <box height={1} flexShrink={0}>
        <text wrapMode="none" fg={t.faint}>
          {`  ${pad("model", c.name)} ${pad("status", c.status)} ${padLeft(c.wideCtx ? "usable/max" : "ctx", c.ctx)} ${c.caps >= 12 ? "can" : ""}`.trimEnd()}
        </text>
      </box>
      {shown.length === 0 ? (
        <text fg={t.muted} wrapMode="none">
          {"  nothing matches the filter"}
        </text>
      ) : (
        shown.map((l, j) => (l.kind === "header" ? headerRow(l.provider, `h${start + j}`) : itemRow(items[l.i]!, l.i)))
      )}
      <box height={1} flexShrink={0} flexDirection="row">
        <text fg={fgDim} wrapMode="none" truncate flexGrow={1} flexShrink={1}>
          {hint}
        </text>
        {scroll ? (
          <text fg={t.muted} wrapMode="none" flexShrink={0}>
            {` ${scroll} more`}
          </text>
        ) : null}
      </box>
    </box>
  )
}
