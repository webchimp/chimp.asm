// Encabezado: directorio, insignia del nivel de privacidad, modelo (o "proveedor · modelo" de la nube: quién ve los
// datos), medidor de contexto (color según ocupación), tok/s en vivo y modo.
// Tres anchos: ≥ 100 columnas todo; 61–99 sin "ctx" ni cifras; ≤ 60 sin modelo local ni tok/s (la insignia, el modelo
// corto de la nube y el modo "● think" siempre).
import { homedir } from "node:os"
import { basename } from "node:path"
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

/**
 * Lo que cabe de "proveedor · modelo" en `avail` celdas: entero; el modelo cortado (el proveedor nunca: es quién ve los
 * datos); solo el proveedor; o, en angosto, solo el modelo corto (spec: insignia y modelo corto).
 */
export function cloudLabel(provider: string, model: string, avail: number, narrow: boolean): { provider?: string; model?: string } {
  const short = shortModel(model)
  if (narrow) return { model: cutTo(short, Math.max(6, avail)) }
  if (cellWidth(provider) + 3 + cellWidth(short) <= avail) return { provider, model: short }
  const room = avail - cellWidth(provider) - 3
  if (room >= 8) return { provider, model: cutTo(short, room) }
  return { provider: cutTo(provider, Math.max(4, avail)) }
}

export function Header({ s }: { s: UiState }) {
  const { theme: t, width } = useUi()
  const wide = width >= WIDE
  const narrow = width <= NARROW
  const cb = contextBar(s.pos, s.ctx, narrow ? 5 : 10)
  const color = cb.level === "err" ? t.err : cb.level === "warn" ? t.warn : t.ok
  const busy = s.status === "generating"
  const dir = wide ? shortPath(s.cwd) : basename(s.cwd) || s.cwd
  const level = s.privacy?.level
  const levelFg = level ? (privacyColor(t, level) ?? t.muted) : t.muted
  const badge = level ? `[${level}]` : ""
  // la parte derecha (contexto, tok/s, modo): se mide para saber cuánto queda para el modelo de la nube
  const ctxParts = [
    wide ? `${fmtK(s.pos)}/${fmtK(s.ctx)} ` : "",
    cb.bar,
    ` ${Math.round(cb.pct * 100)}%`,
    cb.level === "ok" ? "" : " /compact",
    " · ",
    narrow ? "" : `${s.tokPerSec > 0 ? s.tokPerSec.toFixed(1) : "–"} tok/s · `,
    s.think ? "● think" : "○ no_think",
  ]
  // quién ve los datos: el proveedor de la nube y su modelo (lo que quepa, sin cortes a la mitad), o el modelo local
  const cloud = s.route && s.route.provider !== "local" ? s.route : null
  const dirMin = Math.min(cellWidth(dir), cloud ? 6 : 12)
  const children = 4 + (level ? 1 : 0)
  const avail = width - 2 - cellWidth("◆ chimp") - dirMin - cellWidth(badge) - cellWidth(ctxParts.join("")) - 2 * (children - 1)
  const cl = cloud ? cloudLabel(cloud.provider, cloud.model, avail, narrow) : null
  return (
    <box flexDirection="row" height={1} flexShrink={0} backgroundColor={t.panel} paddingLeft={1} paddingRight={1} gap={2}>
      <text flexShrink={0} wrapMode="none">
        <span fg={t.accent}>
          <strong>◆ chimp</strong>
        </span>
      </text>
      {/* el directorio cede espacio primero (en angosto, solo su nombre) pero no desaparece; luego el modelo */}
      <text fg={t.muted} flexShrink={1} flexGrow={narrow && !cloud ? 1 : 0} minWidth={dirMin} wrapMode="none" truncate>
        {dir}
      </text>
      {/* la insignia del nivel de privacidad: nunca se corta */}
      {level ? (
        <text flexShrink={0} wrapMode="none">
          <span fg={levelFg} bg={mix(t.panel, levelFg, 0.16)}>
            <strong>{badge}</strong>
          </span>
        </text>
      ) : null}
      {cl ? (
        // ya medido: no se corta aquí (el directorio cede lo que falte)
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
        <text fg={t.hl} flexShrink={1} flexGrow={1} minWidth={Math.min(cellWidth(s.model), 8)} wrapMode="none" truncate>
          {s.model}
        </text>
      )}
      <text flexShrink={0} wrapMode="none">
        {ctxParts[0] ? <span fg={t.muted}>{ctxParts[0]}</span> : null}
        <span fg={color}>{cb.bar}</span>
        <span fg={cb.level === "ok" ? t.muted : cb.level === "err" ? t.errText : color}>{ctxParts[2]}</span>
        {/* desde el nivel ámbar, la salida a la mano */}
        {cb.level === "ok" ? null : <span fg={t.hl}>{" /compact"}</span>}
        <span fg={t.muted}>{" · "}</span>
        {narrow ? null : <span fg={busy ? t.warn : t.muted}>{`${s.tokPerSec > 0 ? s.tokPerSec.toFixed(1) : "–"} tok/s`}</span>}
        {narrow ? null : <span fg={t.muted}>{" · "}</span>}
        <span fg={s.think ? t.hl : t.muted}>{s.think ? "● think" : "○ no_think"}</span>
      </text>
    </box>
  )
}
