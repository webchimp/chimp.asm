// Los cuatro temas de la terminal del sitio (site/assets/site.css, --t-*), con los colores extra
// que necesita la TUI (error, bordes, fondos del diff).
import { RGBA, SyntaxStyle, type CliRenderer, type StyleDefinition } from "@opentui/core"
import type { ThemeName } from "../config"

export interface Theme {
  name: ThemeName
  label: string
  /** --t-bg */
  bg: string
  /** --t-bar */
  panel: string
  /** --t-fg */
  fg: string
  /** --t-com */
  muted: string
  /** --t-ok */
  ok: string
  /** --t-cmd */
  accent: string
  /** --t-acc */
  warn: string
  /** --t-hl */
  hl: string
  err: string
  border: string
  addBg: string
  removeBg: string
  selBg: string
  /** Texto secundario más tenue que `muted` (nunca el atributo DIM): mix(muted, bg, .25), ≥ 3:1 sobre bg. */
  faint: string
  /** Fondo de los mensajes del usuario: el fondo con un toque del acento. */
  userBg: string
  /** Texto de error de tamaño normal (cuerpo de una tarjeta fallida, avisos, diálogo): `err` llevado hacia `fg` lo
   * justo para ≥ 4.5:1 sobre bg y panel. Los íconos y bordes siguen en `err` puro. */
  errText: string
}

function rgb(c: string): [number, number, number] {
  const n = parseInt(c.slice(1), 16)
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255]
}

/** Color entre `a` (k = 0) y `b` (k = 1), en hex "#rrggbb". */
export function mix(a: string, b: string, k: number): string {
  const x = rgb(a)
  const y = rgb(b)
  const kk = Math.min(1, Math.max(0, k))
  return "#" + x.map((v, i) => Math.round(v + (y[i]! - v) * kk).toString(16).padStart(2, "0")).join("")
}

/** Luminancia relativa (WCAG 2). */
function luminance(c: string): number {
  const [r, g, b] = rgb(c).map((v) => {
    const s = v / 255
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4
  })
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!
}

/** Razón de contraste WCAG entre dos colores (1 a 21). */
export function contrast(a: string, b: string): number {
  const la = luminance(a)
  const lb = luminance(b)
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05)
}

type BaseTheme = Omit<Theme, "faint" | "userBg" | "errText">

/** Contraste mínimo del texto de tamaño normal (WCAG AA). */
export const BODY_CONTRAST = 4.5

/** `c` mezclado hacia `toward` en pasos de 5 % hasta leerse ≥ `min` sobre todos los fondos (sin cambio si ya se lee). */
export function readable(c: string, toward: string, backgrounds: string[], min = BODY_CONTRAST): string {
  for (let k = 0; k <= 1; k = Math.round((k + 0.05) * 100) / 100) {
    const x = mix(c, toward, k)
    if (backgrounds.every((b) => contrast(x, b) >= min)) return x
  }
  return toward
}

function derive(t: BaseTheme): Theme {
  return {
    ...t,
    faint: mix(t.muted, t.bg, 0.25),
    userBg: mix(t.bg, t.accent, 0.07),
    errText: readable(t.err, t.fg, [t.bg, t.panel]),
  }
}

const BASE: Record<ThemeName, BaseTheme> = {
  "tokyo-night": {
    name: "tokyo-night",
    label: "Tokyo Night",
    bg: "#1a1b26",
    panel: "#16161e",
    fg: "#c0caf5",
    muted: "#8089b3",
    ok: "#9ece6a",
    accent: "#7aa2f7",
    warn: "#e0af68",
    hl: "#bb9af7",
    err: "#f7768e",
    border: "#3b4261",
    addBg: "#20303b",
    removeBg: "#37222c",
    selBg: "#283457",
  },
  dracula: {
    name: "dracula",
    label: "Dracula",
    bg: "#282a36",
    panel: "#21222c",
    fg: "#f8f8f2",
    muted: "#8a98c8",
    ok: "#50fa7b",
    accent: "#bd93f9",
    warn: "#f1fa8c",
    hl: "#ff79c6",
    err: "#ff5555",
    border: "#44475a",
    addBg: "#253b2f",
    removeBg: "#422a33",
    selBg: "#44475a",
  },
  "catppuccin-mocha": {
    name: "catppuccin-mocha",
    label: "Catppuccin Mocha",
    bg: "#1e1e2e",
    panel: "#181825",
    fg: "#cdd6f4",
    muted: "#9399b2",
    ok: "#a6e3a1",
    accent: "#89b4fa",
    warn: "#f9e2af",
    hl: "#cba6f7",
    err: "#f38ba8",
    border: "#45475a",
    addBg: "#243330",
    removeBg: "#3b2635",
    selBg: "#45475a",
  },
  "gruvbox-dark": {
    name: "gruvbox-dark",
    label: "Gruvbox Dark",
    bg: "#282828",
    panel: "#1d2021",
    fg: "#ebdbb2",
    muted: "#a89984",
    ok: "#b8bb26",
    accent: "#83a598",
    warn: "#fabd2f",
    hl: "#d3869b",
    err: "#fb4934",
    border: "#504945",
    addBg: "#32361a",
    removeBg: "#3c1f1e",
    selBg: "#504945",
  },
}

export const THEMES: Record<ThemeName, Theme> = {
  "tokyo-night": derive(BASE["tokyo-night"]),
  dracula: derive(BASE.dracula),
  "catppuccin-mocha": derive(BASE["catppuccin-mocha"]),
  "gruvbox-dark": derive(BASE["gruvbox-dark"]),
}

/** El color de un nivel de privacidad (insignia de la cabecera y diálogos): local verde, no-train el azul del tema
 * (`accent`), any ámbar; undefined si no es un nivel. */
export function privacyColor(t: Theme, level: string): string | undefined {
  return level === "local" ? t.ok : level === "no-train" ? t.accent : level === "any" ? t.warn : undefined
}

/** Estilos por "scope" de Tree-sitter (código y Markdown) con los colores del tema. */
export function syntaxStyles(t: Theme): Record<string, StyleDefinition> {
  const c = (h: string) => RGBA.fromHex(h)
  return {
    default: { fg: c(t.fg) },
    keyword: { fg: c(t.accent), bold: true },
    "keyword.import": { fg: c(t.hl) },
    string: { fg: c(t.ok) },
    "string.special": { fg: c(t.warn) },
    comment: { fg: c(t.muted), italic: true },
    number: { fg: c(t.warn) },
    boolean: { fg: c(t.warn) },
    constant: { fg: c(t.warn) },
    "constant.builtin": { fg: c(t.warn) },
    function: { fg: c(t.hl) },
    "function.call": { fg: c(t.hl) },
    "function.method": { fg: c(t.hl) },
    "function.builtin": { fg: c(t.hl) },
    type: { fg: c(t.accent) },
    "type.builtin": { fg: c(t.accent) },
    constructor: { fg: c(t.accent) },
    variable: { fg: c(t.fg) },
    "variable.builtin": { fg: c(t.err) },
    "variable.parameter": { fg: c(t.fg) },
    property: { fg: c(t.fg) },
    operator: { fg: c(t.muted) },
    punctuation: { fg: c(t.muted) },
    "punctuation.bracket": { fg: c(t.muted) },
    "punctuation.delimiter": { fg: c(t.muted) },
    tag: { fg: c(t.err) },
    attribute: { fg: c(t.warn) },
    "markup.heading": { fg: c(t.accent), bold: true },
    "markup.heading.1": { fg: c(t.accent), bold: true },
    "markup.heading.2": { fg: c(t.accent), bold: true },
    "markup.heading.3": { fg: c(t.hl), bold: true },
    "markup.strong": { bold: true },
    "markup.bold": { bold: true },
    "markup.italic": { italic: true },
    // tachado en el color tenue (nunca el atributo DIM, que cada terminal pinta distinto)
    "markup.strikethrough": { fg: c(t.faint), strikethrough: true },
    "markup.raw": { fg: c(t.warn) },
    "markup.raw.block": { fg: c(t.fg) },
    "markup.link": { fg: c(t.accent), underline: true },
    "markup.link.url": { fg: c(t.accent), underline: true },
    "markup.link.label": { fg: c(t.accent) },
    "markup.list": { fg: c(t.hl) },
    "markup.quote": { fg: c(t.muted), italic: true },
    conceal: { fg: c(t.muted) },
  }
}

const cache = new WeakMap<CliRenderer, Map<ThemeName, SyntaxStyle>>()

/** Un SyntaxStyle por tema y renderer; se crean una vez y viven lo que vive el renderer. */
export function syntaxStyleFor(renderer: CliRenderer, t: Theme): SyntaxStyle {
  let m = cache.get(renderer)
  if (!m) {
    m = new Map()
    cache.set(renderer, m)
  }
  let s = m.get(t.name)
  if (!s) {
    s = SyntaxStyle.fromStyles(syntaxStyles(t), renderer.nativeScene)
    m.set(t.name, s)
  }
  return s
}
