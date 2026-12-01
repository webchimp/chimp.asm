#!/usr/bin/env bun
// Capturas de la TUI para revisión humana: escenarios con el motor falso en el renderer de prueba,
// guardados como texto (.txt) y como HTML con los colores del tema (.html).
// Uso: bun scripts/snapshot.tsx DIRECTORIO   (o: bun run snapshot DIRECTORIO)
import { rgbToHex, TextAttributes, type CapturedFrame } from "@opentui/core"
import { testRender } from "@opentui/react/test-utils"
import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { act } from "react"
import { THEME_NAMES } from "../src/config"
import { App, type AppActions } from "../src/ui/App"
import { initialState, UiStore } from "../src/ui/state"
import { reply } from "../test/agent-helpers"
import { pickerScene } from "../test/fixtures/picker-scene"
import { tempDir } from "../test/helpers"
import { makeImpeccableLike, makeSkill } from "../test/skill-helpers"
import { startUi, type UiRig } from "../test/ui-helpers"

const out = process.argv[2]
if (!out) {
  console.error("uso: bun scripts/snapshot.tsx DIRECTORIO")
  process.exit(1)
}
mkdirSync(out, { recursive: true })

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")

function toHtml(frame: CapturedFrame, title: string): string {
  const rows = frame.lines.map((l) =>
    l.spans
      .map((s) => {
        const css = [`color:${rgbToHex(s.fg)}`, `background:${rgbToHex(s.bg)}`]
        if (s.attributes & TextAttributes.BOLD) css.push("font-weight:bold")
        if (s.attributes & TextAttributes.ITALIC) css.push("font-style:italic")
        if (s.attributes & TextAttributes.UNDERLINE) css.push("text-decoration:underline")
        return `<span style="${css.join(";")}">${esc(s.text)}</span>`
      })
      .join(""),
  )
  return `<!doctype html><meta charset="utf-8"><title>${esc(title)}</title><body style="margin:0;background:#000"><pre style="font:14px/1.25 'Geist Mono',ui-monospace,monospace;margin:16px">${rows.join("\n")}</pre></body>\n`
}

async function save(name: string, t: UiRig["t"]) {
  await act(async () => {
    await t.renderOnce()
  })
  writeFileSync(join(out!, `${name}.txt`), t.captureCharFrame() + "\n")
  writeFileSync(join(out!, `${name}.html`), toHtml(t.captureSpans(), name))
  console.log(`${name}: ok`)
}

const SIZE = { width: 110, height: 34 }

// 1. Arranque (sin motor: el estado de la precarga a mano)
{
  const store = new UiStore(
    initialState({
      cwd: "/home/chimp/proj",
      model: "qwen3-30b-a3b-q4km",
      theme: "tokyo-night",
      think: true,
      expectedLoadMs: 42000,
      now: Date.now() - 17000,
      engine: "engine 38 KB · 8 threads · ctx 32,768",
      modelBytes: 18.6e9,
    }),
  )
  const noop: AppActions = { submit() {}, interrupt() {}, answerPermission() {}, answerChoice() {}, pickModel() {}, exit: async () => {}, searchFiles: async () => ({ paths: [], partial: false }) }
  const t = await testRender(<App store={store} actions={noop} animate={false} />, { ...SIZE, exitOnCtrlC: false })
  await save("01-splash", t)
  await t.dispose()
}

// 1b. Arranque, segunda fase: READY ya llegó y se lee el prompt de sistema (640 de 1,361 tokens en 96 s)
{
  const now = Date.now()
  const s0 = initialState({
    cwd: "/home/chimp/proj",
    model: "qwen3-30b-a3b-q4km",
    theme: "tokyo-night",
    think: true,
    expectedLoadMs: 42000,
    now: now - 98000,
    engine: "engine 38 KB · 8 threads · ctx 32,768",
    modelBytes: 18.6e9,
  })
  const store = new UiStore({ ...s0, loading: { ...s0.loading, loadedMs: 204, prefill: { done: 640, total: 1361, startedAt: now - 98000, at: now - 2000 } } })
  const noop: AppActions = { submit() {}, interrupt() {}, answerPermission() {}, answerChoice() {}, pickModel() {}, exit: async () => {}, searchFiles: async () => ({ paths: [], partial: false }) }
  const t = await testRender(<App store={store} actions={noop} animate={false} />, { width: 120, height: 40, exitOnCtrlC: false })
  await save("01b-splash-system-prompt", t)
  await t.dispose()
}

// 1c. Una lectura larga después del arranque: la fila de estado con su avance
{
  const r = await startUi({ responses: [], width: 120, height: 40 })
  await act(async () => {
    r.store.dispatch({ type: "status", status: "reading" })
    r.store.dispatch({ type: "prefill-progress", done: 0, total: 8000 })
    r.store.dispatch({ type: "prefill-progress", done: 3200, total: 8000 })
  })
  await save("01c-status-reading", r.t)
  r.store.dispatch({ type: "status", status: "idle" })
  await r.close()
}

// 2. Conversación con herramienta, Markdown y una edición como diff (los cuatro temas)
const convo = () => [
  reply({ think: "I should read the file first.", calls: [{ name: "read_file", arguments: { path: "README.md" } }] }),
  reply({ think: "Now fix the greeting.", calls: [{ name: "edit_file", arguments: { path: "README.md", old_string: "hello", new_string: "hello, world" } }] }),
  reply({
    think: "Summarize.",
    text: "Done. The README now says **hello, world**.\n\n```ts\nexport const greeting = \"hello, world\"\n```\n\n- one edit\n- no other files touched",
  }),
]
for (const theme of THEME_NAMES) {
  // un token cada 8 ms: tok/s creíbles en el encabezado (el motor falso sin pausa da cifras absurdas)
  const r = await startUi({ responses: convo(), tokDelayMs: 8, ...SIZE, config: { theme, permissions: { allow: ["edit_file"], deny: [] } } })
  await r.type("fix the greeting in README")
  await r.key((m) => m.pressEnter())
  await r.until((f) => f.includes("no other files touched") && f.includes("ready"), "conversation")
  await save(`02-conversation-${theme}`, r.t)
  if (theme === "tokyo-night") {
    await r.key((m) => m.pressKey("o", { ctrl: true }))
    await save("03-expanded", r.t)
  }
  await r.close()
}

// 3. Diálogo de permisos con un comando
{
  const r = await startUi({ responses: [reply({ think: "Run the tests.", calls: [{ name: "bash", arguments: { command: "make test && git status" } }] }), "Ok."], tokDelayMs: 8, ...SIZE })
  await r.type("run the tests")
  await r.key((m) => m.pressEnter())
  await r.until((f) => f.includes("Allow bash?") && f.includes("$ make test && git status"), "dialog")
  await save("04-permission", r.t)
  await r.key((m) => m.pressEscape())
  await r.close()
}

// 4. Paleta de comandos y autocompletado de rutas
{
  const r = await startUi({ responses: [], ...SIZE })
  await r.type("/")
  await r.until((f) => f.includes("/resume"), "palette")
  await save("05-palette", r.t)
  await r.key((m) => m.pressBackspace())
  await r.type("explain @READ")
  await r.until((f) => f.includes("@README.md"), "mention list")
  await save("06-mention", r.t)
  await r.close()
}

// 4b. La paleta con skills (Task 38): "✦ skill" y la pista de argumentos tenue; una skill que se llama como un comando de
// chimp aparece como /skill:<nombre>; con ↑ desde arriba, el final de la lista con la cuenta (los cuatro temas en "/re")
for (const theme of THEME_NAMES) {
  const dir = tempDir()
  writeFileSync(join(dir, "README.md"), "# demo\nhello\n")
  const sk = join(dir, ".claude", "skills")
  makeImpeccableLike(sk)
  makeSkill(sk, "review", { frontmatter: 'name: review\ndescription: "Review a pull request: correctness first, then the tests and the naming."\nargument-hint: "[pr number]"' })
  makeSkill(sk, "release-notes", { frontmatter: "name: release-notes\ndescription: Write the release notes from the commits since the last tag." })
  makeSkill(sk, "help", { frontmatter: "name: help\ndescription: The project's own onboarding guide for new contributors." })
  const r = await startUi({ responses: [], dir, ...SIZE, config: { theme } })
  await r.type("/re")
  await r.until((f) => f.includes("/review [pr number]"), "skills palette")
  await save(`05b-palette-skills-${theme}`, r.t)
  if (theme === "tokyo-night") {
    await r.key((m) => m.pressBackspace())
    await r.key((m) => m.pressBackspace())
    await r.key("up")
    await r.until((f) => f.includes("/skill:help") && f.includes("25/25"), "palette end")
    await save("05c-palette-skills-end", r.t)
  }
  await r.close()
}

// 4c. La paleta con comandos propios (Task 39): "⌘ cmd" (los del proyecto con "(project)") junto a "✦ skill"; un comando
// tapado por una skill aparece como /cmd:<nombre>
{
  const dir = tempDir()
  writeFileSync(join(dir, "README.md"), "# demo\nhello\n")
  makeSkill(join(dir, ".claude", "skills"), "review", { frontmatter: 'name: review\ndescription: "Review a pull request: correctness first, then the tests and the naming."\nargument-hint: "[pr number]"' })
  const cmds = join(dir, ".claude", "commands")
  mkdirSync(join(cmds, "git"), { recursive: true })
  writeFileSync(join(cmds, "review.md"), "---\ndescription: The team's review checklist.\n---\nReview $ARGUMENTS\n")
  writeFileSync(join(cmds, "release.md"), '---\ndescription: Draft the release from the commits since the last tag.\nargument-hint: "[version]"\n---\nRelease $1\n')
  const win = tempDir()
  mkdirSync(join(win, "commands"), { recursive: true })
  writeFileSync(join(win, "commands", "refactor.md"), "---\ndescription: Refactor without changing behavior; tests first.\n---\nRefactor $ARGUMENTS\n")
  const base = { extraDirs: [join(win, "skills")], disabled: [], localMaxTokens: 1500, allow: {} }
  const r = await startUi({ responses: [], dir, ...SIZE, config: { skills: base } as never })
  await r.type("/re")
  await r.until((f) => f.includes("/cmd:review") && f.includes("/refactor"), "commands palette")
  await save("05d-palette-commands", r.t)
  await r.close()
}

// 5. Diálogo del nivel de privacidad (privacy.default "ask", proyecto sin nivel): sobre el arranque, local resaltado
{
  const r = await startUi({ responses: [], ...SIZE, interactive: true, config: { privacy: { default: "ask", projects: {} } } as never })
  await r.until((f) => f.includes("Privacy level for this project") && f.includes("[a] any"), "privacy dialog")
  await save("07-privacy-dialog", r.t)
  await r.key("escape")
  await r.ready()
  await r.close()
}
// 5b. El mismo diálogo en terminales bajas: el logo se achica o el arranque pasa a dos filas, sin encimarse
for (const [width, height] of [
  [80, 24],
  [60, 20],
] as const) {
  const r = await startUi({ responses: [], width, height, interactive: true, config: { privacy: { default: "ask", projects: {} } } as never })
  await r.until((f) => f.includes("Privacy level for this project") && f.includes("[a] any"), "privacy dialog")
  await save(`07b-privacy-dialog-${width}x${height}`, r.t)
  await r.key("escape")
  await r.ready()
  await r.close()
}

// 6. Diálogo de consentimiento de un proveedor (la primera vez que los datos irían a él)
{
  const r = await startUi({ responses: [], ...SIZE, config: { privacy: { default: "any", projects: {} } } as never })
  const answer = r.controller.askConsent("nvidia")
  await r.until((f) => f.includes("Send conversations and files to nvidia? (all projects)"), "consent dialog")
  await save("08-consent-dialog", r.t)
  await r.key("escape")
  await answer
  await r.close()
}

// 7. Cabecera con la insignia "any" y quién ve los datos (un modelo de la nube fijado), y el diálogo para aflojar el nivel
{
  const r = await startUi({ responses: [], ...SIZE, config: { privacy: { default: "any", projects: {} } } as never })
  await act(async () => {
    r.store.dispatch({ type: "route", provider: "openrouter", model: "meta-llama/llama-3.3-70b-instruct:free", reason: "pinned with /model", class: "heavy" })
    r.store.dispatch({ type: "privacy", level: "any", seenBy: "openrouter" })
  })
  r.controller.submit("/privacy")
  await r.until((f) => f.includes("[any]") && f.includes("Privacy level: any"), "any badge")
  await save("09-header-any-badge", r.t)
  await r.close()
}
{
  const r = await startUi({ responses: [], ...SIZE, config: { privacy: { default: "no-train", projects: {} } } as never })
  r.controller.submit("/privacy any")
  await r.until((f) => f.includes("Loosen the privacy level to any?"), "loosen dialog")
  await save("10-privacy-loosen", r.t)
  await r.key("escape")
  await r.close()
}

// 8. Selector de modelo (/model): agrupado por proveedor, estado, contexto y capacidades; el activo con ◆ (los cuatro
// temas a 120×40; 80×24 con la lista recortada alrededor del cursor; el filtro con "/")
const cloudHeader = async (r: UiRig) => {
  await act(async () => {
    r.store.dispatch({ type: "route", provider: "nvidia", model: "moonshotai/kimi-k3.1-pro", reason: "pinned with /model", class: "heavy" })
    r.store.dispatch({ type: "privacy", level: "any", seenBy: "nvidia" })
  })
}
for (const theme of THEME_NAMES) {
  const r = await startUi({ responses: [], width: 120, height: 40, config: { theme, privacy: { default: "any", projects: {} } } as never })
  await cloudHeader(r)
  await act(async () => r.store.dispatch({ type: "picker", picker: pickerScene() }))
  await r.until((f) => f.includes("Choose a model"), "picker")
  await save(`11-model-picker-${theme}`, r.t)
  if (theme === "tokyo-night") {
    await r.key((m) => m.pressKey("/"))
    await r.type("vl")
    await r.until((f) => f.includes("/ vl"), "picker filter")
    await save("11c-model-picker-filter", r.t)
  }
  await r.close()
}
for (const theme of ["tokyo-night", "gruvbox-dark"] as const) {
  const r = await startUi({ responses: [], width: 80, height: 24, config: { theme, privacy: { default: "any", projects: {} } } as never })
  await cloudHeader(r)
  await act(async () => r.store.dispatch({ type: "picker", picker: pickerScene() }))
  await r.until((f) => f.includes("Choose a model"), "picker")
  await save(`11b-model-picker-80x24-${theme}`, r.t)
  await r.close()
}

// 9. Fila de estado: la cuenta regresiva de una espera del ruteo y la línea de cuotas (ocupado y en reposo); el pie
// mientras el motor local carga
for (const [width, height, theme] of [
  [120, 40, "tokyo-night"],
  [120, 40, "catppuccin-mocha"],
  [80, 24, "dracula"],
] as const) {
  const r = await startUi({ responses: [], width, height, config: { theme, privacy: { default: "any", projects: {} } } as never })
  await cloudHeader(r)
  await act(async () => {
    r.store.dispatch({ type: "user", id: "u1", text: "refactor the parser and run the tests" })
    r.store.dispatch({ type: "status", status: "generating" })
    r.store.dispatch({ type: "provider-wait", provider: "nvidia", model: "moonshotai/kimi-k3.1-pro", untilMs: Date.now() + 12_400 })
    r.store.dispatch({ type: "quota", provider: "*", text: "nvidia 31/40 rpm · openrouter 37/50 today · gemini exhausted until 18:00" })
  })
  await r.until((f) => f.includes("waiting for nvidia"), "countdown")
  await save(`12-status-wait-quota-${width}x${height}-${theme}`, r.t)
  await act(async () => {
    r.store.dispatch({ type: "provider-wait", provider: "nvidia", model: "moonshotai/kimi-k3.1-pro", untilMs: 0 })
    r.store.dispatch({ type: "status", status: "idle" })
  })
  await r.until((f) => f.includes("quota left"), "idle quota")
  await save(`12b-status-idle-quota-${width}x${height}-${theme}`, r.t)
  if (width === 120) {
    await act(async () => r.store.dispatch({ type: "engine", loaded: false, loading: true, startedAt: Date.now() - 9000 }))
    await r.until((f) => f.includes("loading the local engine…"), "footer loading")
    await save(`13-footer-engine-loading-${theme}`, r.t)
    await act(async () => r.store.dispatch({ type: "engine", loaded: true, loading: false }))
  }
  await r.close()
}

// 10. Modo plan (Tab): la insignia [plan] junto a la del nivel y el borde de la entrada en ámbar; con la nube (120×40,
// los cuatro temas) y en angosto (60×20)
for (const [width, height, theme] of [
  [120, 40, "tokyo-night"],
  [120, 40, "dracula"],
  [120, 40, "catppuccin-mocha"],
  [120, 40, "gruvbox-dark"],
  [60, 20, "tokyo-night"],
] as const) {
  const r = await startUi({ responses: [], width, height, config: { theme, privacy: { default: "no-train", projects: {} } } as never })
  await act(async () => {
    r.store.dispatch({ type: "route", provider: "openrouter", model: "nvidia/nemotron-3-ultra-550b-a55b:free", reason: "heavy, first available", class: "heavy" })
    r.store.dispatch({ type: "privacy", level: "no-train", seenBy: "openrouter" })
  })
  await r.key((m) => m.pressTab())
  await r.until((f) => f.includes("[plan]") && f.includes("Plan mode"), "plan mode")
  await save(`14-plan-mode-${width}x${height}-${theme}`, r.t)
  await r.close()
}

// 11. Hooks (Task 41): la línea "hook <nombre> ✓ 120ms" bajo el resumen de la tarjeta (✗ si falló, con el texto para el
// modelo plegado y debajo con Ctrl+O), el aviso de un Stop que pidió seguir, el aviso del arranque de una fuente sin
// confianza, /hooks y el diálogo de /hooks trust
for (const theme of ["tokyo-night", "gruvbox-dark"] as const) {
  const dir = tempDir()
  writeFileSync(join(dir, "README.md"), "# demo\nhello\n")
  mkdirSync(join(dir, ".chimp"))
  writeFileSync(
    join(dir, ".chimp", "config.json"),
    JSON.stringify({
      hooks: {
        PostToolUse: [{ matcher: "Write|Edit", paths: ["**/*.ts"], hooks: [{ type: "command", command: 'npx eslint --fix "$FILE"' }] }],
        Stop: [{ hooks: [{ type: "command", command: "./scripts/check-tests.sh", timeout: 60 }] }],
      },
    }),
  )
  const hooks = { PostToolUse: [{ matcher: "Write|Edit", hooks: [{ type: "command", command: 'prettier --write "$FILE"' }] }], Stop: [], builtin: { linkCheck: true, impeccable: "auto", verify: "auto", format: false }, importClaude: false }
  const r = await startUi({ responses: [], dir, ...SIZE, config: { theme, hooks } as never })
  const diff = [
    "Index: src/greet.ts",
    "===================================================================",
    "--- src/greet.ts",
    "+++ src/greet.ts",
    "@@ -1,3 +1,3 @@",
    " // The greeting shown on the home page.",
    '-export const greeting = "hello"',
    '+export const greeting = "hello, world"',
    " export default greeting",
    "",
  ].join("\n")
  const lint = "[hook <project>/.chimp/config.json#1.1]\nsrc/greet.ts\n  2:39  error  Missing semicolon  semi\n\n✖ 1 problem (1 error, 0 warnings)"
  await act(async () => {
    r.store.dispatch({ type: "user", id: "u1", text: "fix the greeting in src/greet.ts" })
    r.store.dispatch({ type: "tool-start", id: "t1", name: "edit_file", icon: "✎", summary: "src/greet.ts", args: {} })
    r.store.dispatch({ type: "tool-status", id: "t1", status: "running" })
    r.store.dispatch({ type: "hook-start", toolId: "t1", name: "config#1.1" })
    r.store.dispatch({ type: "hook-end", toolId: "t1", name: "config#1.1", ok: true, ms: 120 })
    r.store.dispatch({ type: "hook-start", toolId: "t1", name: "<project>/.chimp/config.json#1.1" })
    r.store.dispatch({ type: "hook-end", toolId: "t1", name: "<project>/.chimp/config.json#1.1", ok: false, ms: 1840, text: lint })
    r.store.dispatch({ type: "tool-end", id: "t1", ok: true, denied: false, output: `Edited src/greet.ts.\n\n${lint}`, display: { kind: "diff", path: "src/greet.ts", diff, filetype: "typescript" }, durationMs: 14 })
    r.store.dispatch({ type: "notice", level: "info", text: "Hook config Stop#1.1 asked to continue: run the tests before you finish" })
  })
  await r.until((f) => f.includes("hook config#1.1") && f.includes("asked to continue"), "tool hooks")
  await save(`15-tool-hooks-${theme}`, r.t)
  if (theme === "tokyo-night") {
    await r.key((m) => m.pressKey("o", { ctrl: true }))
    await r.until((f) => f.includes("Missing semicolon"), "hook text expanded")
    await save("15b-tool-hooks-expanded", r.t)
    await r.key((m) => m.pressKey("o", { ctrl: true }))
    await act(async () => r.store.dispatch({ type: "clear-items" }))
    r.controller.submit("/hooks")
    await r.until((f) => f.includes("waiting for /hooks trust") && f.includes("Built-in:"), "/hooks")
    await save("16-hooks-list", r.t)
    r.controller.submit("/hooks trust")
    await r.until((f) => f.includes("Run these hooks?"), "trust dialog")
    await save("16b-hooks-trust-dialog", r.t)
    await r.key("escape")
  }
  await r.close()
}

// 12. Verificación después de editar (Task 44): la línea "hook verify ✗" bajo la tarjeta de la última edición de la
// respuesta (plegada y con Ctrl+O) y el diálogo de permiso con el argv exacto del verificador
{
  const dir = tempDir()
  writeFileSync(join(dir, "README.md"), "# demo\nhello\n")
  const r = await startUi({ responses: [], dir, ...SIZE, config: { theme: "tokyo-night" } as never })
  const tsc = "[hook verify]\n[verify tsc] src/greet.ts(2,14): error TS2322: Type 'number' is not assignable to type 'string'.\nsrc/home.ts(5,3): error TS2554: Expected 1 arguments, but got 0."
  await act(async () => {
    r.store.dispatch({ type: "user", id: "u1", text: "make the greeting a number" })
    r.store.dispatch({ type: "tool-start", id: "t1", name: "write_file", icon: "✎", summary: "src/greet.ts", args: {} })
    r.store.dispatch({ type: "tool-end", id: "t1", ok: true, denied: false, output: "Wrote src/greet.ts (2 lines).", durationMs: 9 })
    r.store.dispatch({ type: "hook-start", toolId: "t1", name: "verify" })
    r.store.dispatch({ type: "hook-end", toolId: "t1", name: "verify", ok: false, ms: 2140, text: tsc })
  })
  await r.until((f) => f.includes("hook verify"), "verify line")
  await save("17-tool-verify", r.t)
  await r.key((m) => m.pressKey("o", { ctrl: true }))
  await r.until((f) => f.includes("TS2322"), "verify text expanded")
  await save("17b-tool-verify-expanded", r.t)
  await r.key((m) => m.pressKey("o", { ctrl: true }))
  await act(async () => {
    r.store.dispatch({
      type: "permission",
      request: {
        id: "t1",
        tool: "verify",
        icon: "✓",
        summary: "tsc after edits",
        preview: { kind: "command", command: `${r.projectRoot}/node_modules/.bin/tsc --noEmit -p ${r.projectRoot}/tsconfig.json`, cwd: r.projectRoot },
        note: "chimp runs this check after the edits of a reply, with a minimal environment (no API keys) and a 30 s limit; its errors go to the model. Run it now (y), after every reply this session (a), or turn it off for this session (n)? Esc skips only this time.",
        rule: `verify:${r.projectRoot}/node_modules/.bin/tsc --noEmit`,
        escSkips: true,
      },
    })
  })
  await r.until((f) => f.includes("Allow verify?") && f.includes("--noEmit"), "verify dialog")
  await save("17c-verify-permission", r.t)
  await act(async () => r.store.dispatch({ type: "permission", request: null }))
  await r.close()
}

// 13. Imágenes en la conversación (Task 47): una línea "▣ desktop.jpg 1440×900 · 184 KB" por imagen en la tarjeta de la
// herramienta; el renderer de prueba no anuncia enlaces (OSC 8), así que la ruta va en gris después; una imagen cuyo
// archivo ya no está (sesión retomada) dice "missing"
for (const theme of ["tokyo-night", "gruvbox-dark"] as const) {
  const r = await startUi({ responses: [], ...SIZE, config: { theme } })
  const dir = "/home/chimp/.local/share/chimp/images"
  const ref = (sha: string, w: number, h: number, bytes: number) => ({ path: `${dir}/${sha}.jpg`, sha256: sha, mime: "image/jpeg" as const, width: w, height: h, bytes })
  await act(async () => {
    r.store.dispatch({ type: "user", id: "u1", text: "check the landing page on desktop and mobile" })
    r.store.dispatch({ type: "tool-start", id: "t1", name: "screenshot", icon: "▣", summary: "http://localhost:3000", args: {} })
    r.store.dispatch({ type: "tool-status", id: "t1", status: "running" })
    r.store.dispatch({ type: "tool-end", id: "t1", ok: true, denied: false, output: "Screenshot of http://localhost:3000\nTitle: Bacalar Grill Fest\n[desktop] console: 0 errors · broken images: 1 (/img/hero.jpg)", durationMs: 2140 })
    r.store.dispatch({ type: "image", toolId: "t1", ref: ref("3f".repeat(32), 1440, 900, 188_416), label: "desktop.jpg" })
    r.store.dispatch({ type: "image", toolId: "t1", ref: ref("9c".repeat(32), 390, 3120, 2_516_582), label: "mobile.jpg" })
  })
  // una tarjeta como la arma /resume (history.ts) cuando el archivo de la imagen ya no está
  const items = r.store.getState().items
  await act(async () =>
    r.store.dispatch({
      type: "set-items",
      items: [
        ...items,
        { kind: "tool", id: "h9", name: "view_image", icon: "▣", summary: "docs/mockup.png", status: "ok", startedAt: 0, durationMs: 0, output: "", images: [{ label: "docs/mockup.png", ref: { ...ref("d0".repeat(32), 1280, 720, 96_256), path: `${dir}/${"d0".repeat(32)}.png`, mime: "image/png" }, missing: true }] },
      ],
    }),
  )
  await r.until((f) => f.includes("▣ desktop.jpg") && f.includes("missing"), "image lines")
  await save(`18-tool-images-${theme}`, r.t)
  await r.close()
}

// 14. Modos de permiso (Shift+Tab): [edits] en el acento y [auto] en rojo junto a las otras insignias, el borde de la entrada
// del mismo color, el aviso de una línea y el pie con "shift+tab permissions"; en 120, 80 y 60 columnas, con y sin plan
for (const [width, height, theme, presses, plan] of [
  [120, 40, "tokyo-night", 1, false],
  [120, 40, "tokyo-night", 2, false],
  [120, 40, "dracula", 2, false],
  [120, 40, "gruvbox-dark", 2, true],
  [80, 24, "tokyo-night", 2, true],
  [60, 20, "catppuccin-mocha", 2, true],
] as const) {
  const r = await startUi({ responses: [], width, height, config: { theme } })
  await r.ready()
  if (plan) await r.key((m) => m.pressTab())
  for (let i = 0; i < presses; i++) await r.key((m) => m.pressTab({ shift: true }))
  const badge = presses === 1 ? "[edits]" : "[auto]"
  await r.until((f) => f.split("\n")[0]!.includes(badge), "permission badge")
  await save(`19-permissions-${badge.slice(1, -1)}${plan ? "-plan" : ""}-${width}x${height}-${theme}`, r.t)
  await r.close()
}

// 14b. Lo que sigue preguntando en auto: el diálogo con la nota de una línea que dice por qué
{
  const r = await startUi({ responses: [reply({ think: "Install it.", calls: [{ name: "bash", arguments: { command: "sudo apt install ripgrep" } }] }), "Ok."], tokDelayMs: 8, ...SIZE })
  await r.ready()
  await r.key((m) => m.pressTab({ shift: true }))
  await r.key((m) => m.pressTab({ shift: true }))
  await r.type("install ripgrep")
  await r.key("return")
  await r.until((f) => f.includes("Still asks in auto mode"), "rail dialog")
  await save("19-permissions-auto-still-asks", r.t)
  await r.close()
}
process.exit(0)
