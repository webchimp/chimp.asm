// Encabezado: directorio, insignia del nivel de privacidad (y la del modo plan, "[plan]", y la del modo de permiso,
// "[edits]" o "[auto]", cuando aplican), modelo (o "proveedor · modelo" de la nube: quién ve los datos), medidor de
// contexto (color según ocupación), tok/s en vivo y razonamiento.
// Tres anchos: ≥ 100 columnas todo; 61–99 sin "ctx" ni cifras; ≤ 60 sin modelo local ni tok/s (las insignias, el modelo
// corto de la nube y "● think" siempre). Con la insignia del modo plan o la del modo de permiso, el diseño angosto empieza
// antes si el de en medio no cabe.
// Sin el motor local cargado (motor perezoso, spec §8.8) el medidor dice "○ local engine: not loaded" (o "◌ … loading")
// hasta que el modelo de la nube activo reporta su contexto.
import { homedir } from "node:os"
import { basename } from "node:path"
import type { PermissionMode } from "../../control/permission-modes"
import { fmtK, useUi } from "../context"
import type { UiState } from "../state"
import { cellWidth } from "../text"
import { mix, privacyColor } from "../theme"

export function shortPath(p: string, home = process.env.HOME ?? homedir()): string {
  return home && (p === home || p.startsWith(home + "/")) ? "~" + p.slice(home.length) : p
}

/** Barra de contexto de `cells` celdas: "ok" bajo 60 %, "warn" bajo 85 %, "err" desde 85 %. */
export function contextBar(pos: number, ctx: number, cells = 10): { bar: string; pct: number; level: "ok" | "warn" | "err" } {
  const raw = ctx > 0 && Number.isFinite(pos) ? pos / ctx : 0
  const pct = Math.min(1, Math.max(0, raw))
  const filled = Math.round(pct * cells)
  return { bar: "▰".repeat(filled) + "▱".repeat(cells - filled), pct, level: pct >= 0.85 ? "err" : pct >= 0.6 ? "warn" : "ok" }
}

/** Ancho desde el que caben las cifras del contexto ("27.0k/32.8k") y la etiqueta "ctx". */
export const WIDE = 100
/** Hasta este ancho (incluido) va el tercer nivel, el más corto. */
export const NARROW = 60

/** El modelo sin el prefijo de organización ni el sufijo ":free" ("meta-llama/llama-3.3-70b:free" → "llama-3.3-70b"). */
export function shortModel(m: string): string {
  return m.replace(/^.*\//, "").replace(/:free$/, "") || m
}

/** `s` en `w` celdas como mucho: cortada al final con "…". */
function cutTo(s: string, w: number): string {
  if (cellWidth(s) <= w) return s
  let out = ""
  let used = 0
  for (const ch of s) {
    const cw = cellWidth(ch)
    if (used + cw > w - 1) break
    out += ch
    used += cw
  }
  return out + "…"
}

/** `s` en `w` celdas como mucho: cortada a la mitad con "…" (se ven el principio y el final, p. ej. de un id de modelo). */
export function midCut(s: string, w: number): string {
  if (cellWidth(s) <= w) return s
  if (w <= 1) return "…".slice(0, Math.max(0, w))
  const chars = [...s]
  const headW = Math.ceil((w - 1) / 2)
  const tailW = w - 1 - headW
  let head = ""
  let used = 0
  for (const ch of chars) {
    const cw = cellWidth(ch)
    if (used + cw > headW) break
    head += ch
    used += cw
  }
  let tail = ""
  used = 0
  for (let i = chars.length - 1; i >= 0; i--) {
    const cw = cellWidth(chars[i]!)
    if (used + cw > tailW) break
    tail = chars[i]! + tail
    used += cw
  }
  return head + "…" + tail
}

/**
 * La carpeta en `w` celdas: entera; "…/" con los últimos segmentos que quepan; o el último segmento (cortado a la mitad
 * si ni él cabe). Nunca se pierde el nombre de la carpeta por mostrar el principio de la ruta.
 */
export function fitPath(p: string, w: number): string {
  if (cellWidth(p) <= w) return p
  const segs = p.split("/").filter(Boolean)
  const last = segs.at(-1) ?? p
  let tail = last
  for (let i = segs.length - 2; i >= 0; i--) {
    const next = segs[i] + "/" + tail
    if (cellWidth("…/" + next) > w) break
    tail = next
  }
  if (tail !== p && cellWidth("…/" + tail) <= w) return "…/" + tail
  return midCut(last, w)
}

/** La insignia del modo de permiso: "[edits]", "[auto]", "[bypass]" o nada (ask). */
export function permissionBadge(m: PermissionMode): string {
  return m === "ask" ? "" : `[${m}]`
}

/** Lo mínimo que se le deja al nombre de la carpeta frente al modelo de la nube. */
const DIR_KEEP = 24
/** Lo mínimo del modelo para mostrarlo junto al proveedor (con menos, solo el proveedor). */
const MODEL_MIN = 10

/**
 * Lo que cabe de "proveedor · modelo" en `avail` celdas: entero; el proveedor (cortado al final si es muy largo) y el
 * modelo cortado a la mitad; solo el proveedor (es quién ve los datos); o, en angosto, solo el modelo corto (spec:
 * insignia y modelo corto).
 */
export function cloudLabel(provider: string, model: string, avail: number, narrow: boolean): { provider?: string; model?: string } {
  const short = shortModel(model)
  if (narrow) return { model: midCut(short, Math.max(6, avail)) }
  if (cellWidth(provider) + 3 + cellWidth(short) <= avail) return { provider, model: short }
  const provRoom = avail - 3 - Math.min(cellWidth(short), MODEL_MIN)
  if (provRoom >= Math.min(cellWidth(provider), 8)) {
    const prov = cutTo(provider, provRoom)
    return { provider: prov, model: midCut(short, avail - 3 - cellWidth(prov)) }
  }
  return { provider: cutTo(provider, Math.max(4, avail)) }
}

/** El ancho de lo que dibuja cloudLabel. */
const labelWidth = (l: { provider?: string; model?: string }) =>
  (l.provider ? cellWidth(l.provider) : 0) + (l.provider && l.model ? 3 : 0) + (l.model ? cellWidth(l.model) : 0)

export function Header({ s }: { s: UiState }) {
  const { theme: t, width } = useUi()
  const wide = width >= WIDE
  const busy = s.status === "generating"
  const dir = wide ? shortPath(s.cwd) : basename(s.cwd) || s.cwd
  const level = s.privacy?.level
  const levelFg = level ? (privacyColor(t, level) ?? t.muted) : t.muted
  const badge = level ? `[${level}]` : ""
  // quién ve los datos: el proveedor de la nube y su modelo, o el modelo local
  const cloud = s.route && s.route.provider !== "local" ? s.route : null
  // motor perezoso (spec §8.8): sin el motor local, en lugar de su medidor va su estado; el medidor vuelve con el contexto
  // del modelo de la nube activo (evento context de su sesión)
  const noLocal = !s.engine.loaded
  const meter = !noLocal || (cloud !== null && s.ctx > 0)
  // el modo plan (spec §14.2): una insignia como la del nivel, en el ámbar del borde de la entrada; build no lleva nada
  const modeBadge = s.mode === "plan" ? "[plan]" : ""
  // el modo de permiso: "[edits]" en el acento y "[auto]" o "[bypass]" en rojo; "ask" (lo de siempre) no lleva nada
  const perm = permissionBadge(s.permissionMode)
  // auto: el rojo del borde de fondo y el rojo legible (errText) en el texto
  const permTint = s.permissionMode === "auto" || s.permissionMode === "bypass" ? t.err : t.accent
  const permFg = s.permissionMode === "auto" || s.permissionMode === "bypass" ? t.errText : t.accent
  const badgesW = cellWidth(badge) + cellWidth(modeBadge) + cellWidth(perm)
  /** La parte derecha (contexto, tok/s, modo) en el diseño angosto (`n`) o el de siempre; se mide para el modelo de la nube. */
  const right = (n: boolean) => {
    const cb = contextBar(s.pos, s.ctx, n ? 5 : 10)
    const engineText = s.engine.loading ? (n ? "◌ local: loading" : "◌ local engine: loading") : n ? "○ local: off" : "○ local engine: not loaded"
    const parts = [
      meter && wide ? `${fmtK(s.pos)}/${fmtK(s.ctx)} ` : "",
      meter ? cb.bar : engineText,
      meter ? ` ${Math.round(cb.pct * 100)}%` : "",
      meter && cb.level !== "ok" ? " /compact" : "",
      " · ",
      n ? "" : `${s.tokPerSec > 0 ? s.tokPerSec.toFixed(1) : "–"} tok/s · `,
      s.think ? "● think" : "○ no_think",
    ]
    return { cb, engineText, parts }
  }
  /** Lo mínimo que ocupa la fila sin la nube: carpeta (12), insignias, modelo local (8, no en angosto) y la derecha. */
  const need = (n: boolean, gap: number) => {
    const pieces = 3 + (level ? 1 : 0) + (modeBadge ? 1 : 0) + (perm ? 1 : 0) + (n ? 0 : 1)
    return 2 + cellWidth("◆ chimp") + Math.min(cellWidth(dir), 12) + badgesW + (n ? 0 : Math.min(cellWidth(s.model), 8)) + cellWidth(right(n).parts.join("")) + gap * (pieces - 1)
  }
  // con la insignia del modo plan o la del modo de permiso (sin la nube, que reparte su propio lugar) el diseño de siempre
  // puede no caber: se usa el angosto (sin el modelo local ni tok/s, medidor corto) y, si ni así cabe, las piezas van a un
  // espacio y la carpeta cede hasta 6 celdas, antes que cortar el medidor o "think". Sin esas insignias, nada cambia.
  const squeeze = (perm !== "" || modeBadge !== "") && !cloud
  const narrow = width <= NARROW || (squeeze && need(false, 2) > width)
  const tight = squeeze && need(narrow, 2) > width
  const gap = tight ? 1 : 2
  const { cb, engineText, parts: ctxParts } = right(narrow)
  const color = cb.level === "err" ? t.err : cb.level === "warn" ? t.warn : t.ok
  const children = 4 + (level ? 1 : 0) + (modeBadge ? 1 : 0) + (perm ? 1 : 0)
  const dirMin = Math.min(cellWidth(dir), cloud || tight ? 6 : 12)
  // con la nube, el lugar de la carpeta y del modelo se reparte aquí: primero se cortan modelo y proveedor, y la carpeta
  // conserva al menos su último segmento (hasta DIR_KEEP celdas; en angosto, lo que deje el modelo corto)
  const room = width - 2 - cellWidth("◆ chimp") - cellWidth(badge) - cellWidth(modeBadge) - cellWidth(perm) - cellWidth(ctxParts.join("")) - gap * (children - 1)
  const lastSeg = basename(s.cwd) || s.cwd
  const dirKeep = narrow
    ? Math.min(cellWidth(lastSeg), Math.max(6, room - Math.min(cellWidth(shortModel(cloud?.model ?? "")), MODEL_MIN)))
    : Math.min(cellWidth(lastSeg), DIR_KEEP)
  const cl = cloud ? cloudLabel(cloud.provider, cloud.model, room - dirKeep, narrow) : null
  const dirText = cl ? fitPath(dir, Math.max(1, room - labelWidth(cl))) : dir
  return (
    <box flexDirection="row" height={1} flexShrink={0} backgroundColor={t.panel} paddingLeft={1} paddingRight={1} gap={gap}>
      <text flexShrink={0} wrapMode="none">
        <span fg={t.accent}>
          <strong>◆ chimp</strong>
        </span>
      </text>
      {/* el directorio cede espacio primero (en angosto, solo su nombre) pero no desaparece; luego el modelo */}
      <text fg={t.muted} flexShrink={cl ? 0 : 1} flexGrow={narrow && !cloud ? 1 : 0} {...(cl ? {} : { minWidth: dirMin })} wrapMode="none" truncate>
        {dirText}
      </text>
      {/* la insignia del nivel de privacidad: nunca se corta */}
      {level ? (
        <text flexShrink={0} wrapMode="none">
          <span fg={levelFg} bg={mix(t.panel, levelFg, 0.16)}>
            <strong>{badge}</strong>
          </span>
        </text>
      ) : null}
      {/* la insignia del modo plan, junto a la del nivel: tampoco se corta */}
      {modeBadge ? (
        <text flexShrink={0} wrapMode="none">
          <span fg={t.warn} bg={mix(t.panel, t.warn, 0.16)}>
            <strong>{modeBadge}</strong>
          </span>
        </text>
      ) : null}
      {/* la insignia del modo de permiso (edits / auto), junto a las otras: tampoco se corta */}
      {perm ? (
        <text flexShrink={0} wrapMode="none">
          <span fg={permFg} bg={mix(t.panel, permTint, 0.16)}>
            <strong>{perm}</strong>
          </span>
        </text>
      ) : null}
      {cl ? (
        // ya medido con la carpeta: ninguno de los dos se corta aquí
        <text flexShrink={0} flexGrow={1} wrapMode="none">
          {cl.provider ? (
            <span fg={levelFg}>
              <strong>{cl.provider}</strong>
            </span>
          ) : null}
          {cl.provider && cl.model ? <span fg={t.muted}>{" · "}</span> : null}
          {cl.model ? <span fg={t.hl}>{cl.model}</span> : null}
        </text>
      ) : narrow ? null : (
        // el modelo local; apagado (muted) mientras su motor no está cargado
        <text fg={noLocal ? t.muted : t.hl} flexShrink={1} flexGrow={1} minWidth={Math.min(cellWidth(s.model), 8)} wrapMode="none" truncate>
          {s.model}
        </text>
      )}
      <text flexShrink={0} wrapMode="none">
        {ctxParts[0] ? <span fg={t.muted}>{ctxParts[0]}</span> : null}
        {meter ? (
          <>
            <span fg={color}>{cb.bar}</span>
            <span fg={cb.level === "ok" ? t.muted : cb.level === "err" ? t.errText : color}>{ctxParts[2]}</span>
            {/* desde el nivel ámbar, la salida a la mano */}
            {cb.level === "ok" ? null : <span fg={t.hl}>{" /compact"}</span>}
          </>
        ) : (
          // el estado del motor local: el círculo en su color (ámbar cargando) y el texto apagado
          <>
            <span fg={s.engine.loading ? t.warn : t.faint}>{engineText.slice(0, 1)}</span>
            <span fg={s.engine.loading ? t.warn : t.muted}>{engineText.slice(1)}</span>
          </>
        )}
        <span fg={t.muted}>{" · "}</span>
        {narrow ? null : <span fg={busy ? t.warn : t.muted}>{`${s.tokPerSec > 0 ? s.tokPerSec.toFixed(1) : "–"} tok/s`}</span>}
        {narrow ? null : <span fg={t.muted}>{" · "}</span>}
        <span fg={s.think ? t.hl : t.muted}>{s.think ? "● think" : "○ no_think"}</span>
      </text>
    </box>
  )
}
