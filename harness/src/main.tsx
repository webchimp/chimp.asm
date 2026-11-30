#!/usr/bin/env bun
// chimp: abre la TUI en la carpeta del usuario, lanza el motor y conecta todo.
// Se lanza con bin/chimp, que corre Bun desde la carpeta del harness sin .env ni bunfig.toml (los de un
// repositorio ajeno inyectarían variables o código) y pasa la carpeta del usuario en CHIMP_CWD.
import { createCliRenderer } from "@opentui/core"
import { createRoot } from "@opentui/react"
import { existsSync, statSync } from "node:fs"
import { basename, dirname, isAbsolute, join, resolve } from "node:path"
import { Controller, readPersisted } from "./app/controller"
import { applyArgs, CliError, DEMO_SCRIPT, engineCommand, fakeEngineCommand, parseArgs, USAGE, type CliArgs } from "./cli"
import { configPath, ConfigError, dataDir, loadConfig, saveConfigPatch, type ChimpConfig } from "./config"
import { SessionStore } from "./sessions"
import { App } from "./ui/App"
import { HistoryFile } from "./ui/history-store"
import { GRAMMAR_DIR, GRAMMARS, registerGrammars, availableGrammars } from "./ui/parsers"
import { initialState, UiStore } from "./ui/state"

const HARNESS = dirname(import.meta.dir)

/** La carpeta del usuario: la que pasó bin/chimp (absoluta y existente) o la actual. */
function projectDir(): string {
  const v = process.env.CHIMP_CWD
  // se quita antes de que corra nada: los comandos del usuario no la necesitan
  delete process.env.CHIMP_CWD
  if (v && isAbsolute(v)) {
    try {
      if (statSync(v).isDirectory()) return v
    } catch {
      // no existe: la actual
    }
  }
  return process.cwd()
}

function size(path: string): number {
  try {
    return statSync(path).size
  } catch {
    return 0
  }
}

/** "engine 38 KB · 8 threads · ctx 32,768" para la pantalla de arranque. */
function engineInfo(path: string, threads: number, ctx: number): string {
  const kb = Math.round(size(path) / 1000)
  const th = threads > 0 ? `${threads} threads` : "default threads"
  return `engine ${kb} KB · ${th} · ctx ${(ctx > 0 ? ctx : 32768).toLocaleString("en-US")}`
}

function fail(msg: string): never {
  process.stderr.write(`chimp: ${msg}\n`)
  process.exit(1)
}

/** chimp --doctor: las rutas resueltas y si existen (0 si el motor y el modelo están, 1 si no). */
function doctor(cwd: string, config: ChimpConfig): number {
  const mark = (ok: boolean) => (ok ? "ok" : "MISSING")
  const cfg = configPath()
  const engineOk = existsSync(config.enginePath)
  const modelOk = existsSync(config.modelPath)
  const grammars = availableGrammars().length
  const lines = [
    "chimp doctor",
    `  project   ${cwd}`,
    `  config    ${cfg} (${existsSync(cfg) ? "found" : "not found: defaults"})`,
    `  data      ${dataDir()}`,
    `  engine    ${config.enginePath} (${engineOk ? `ok, ${Math.round(size(config.enginePath) / 1000)} KB` : mark(false)})`,
    `  model     ${config.modelPath} (${modelOk ? `ok, ${(size(config.modelPath) / 1e9).toFixed(1)} GB` : mark(false)})`,
    `  threads   ${config.threads || "engine default"} · ctx ${config.ctx || 32768} · theme ${config.theme} · think ${config.think ? "on" : "off"}`,
    `  grammars  ${grammars}/${GRAMMARS.length} in ${GRAMMAR_DIR}${grammars < GRAMMARS.length ? " (bun run fetch-grammars)" : ""}`,
    `  bun       ${Bun.version} (${process.execPath})`,
  ]
  console.log(lines.join("\n"))
  return engineOk && modelOk ? 0 : 1
}

async function main() {
  const cwd = projectDir()
  let args: CliArgs
  let config: ChimpConfig
  try {
    args = parseArgs(process.argv.slice(2))
    if (args.help) {
      console.log(USAGE)
      return
    }
    config = applyArgs(loadConfig(), args, cwd)
  } catch (e) {
    if (e instanceof CliError || e instanceof ConfigError) fail(e.message)
    throw e
  }
  if (args.doctor) process.exit(doctor(cwd, config))
  let command: string[]
  const fake = args.fake !== undefined
  if (fake) {
    const script = args.fake ? resolve(cwd, args.fake) : DEMO_SCRIPT
    if (!existsSync(script)) fail(`no such script: ${script}`)
    command = fakeEngineCommand(script)
  } else {
    if (!existsSync(config.enginePath)) fail(`engine not found: ${config.enginePath} (run "make moe" in the repo or pass --engine)`)
    if (!existsSync(config.modelPath)) fail(`model not found: ${config.modelPath} (set modelPath in ~/.config/chimp/config.json or pass --model)`)
    command = engineCommand(config)
  }
  const statePath = join(dataDir(), "state.json")
  const store = new UiStore(
    initialState({
      cwd,
      model: fake ? "fake-engine" : basename(config.modelPath).replace(/\.asmbin$/, ""),
      theme: config.theme,
      think: config.think,
      // sin progreso del motor (madvise de una sola vez): la barra se estima con la duración de la última precarga
      expectedLoadMs: fake ? 1200 : (readPersisted(statePath).lastLoadMs ?? 0),
      engine: fake ? "fake engine (development)" : engineInfo(config.enginePath, config.threads, config.ctx),
      modelBytes: fake ? 0 : size(config.modelPath),
    }),
  )
  // antes del primer render: el cliente de Tree-sitter lee las gramáticas al iniciarse
  registerGrammars()
  const renderer = await createCliRenderer({ exitOnCtrlC: false, targetFps: 30, useMouse: true })
  const controller = new Controller({
    config,
    cwd,
    engineCommand: command,
    // el motor no necesita la carpeta del usuario (las rutas son absolutas)
    engineCwd: HARNESS,
    store,
    sessions: new SessionStore(join(dataDir(), "sessions")),
    statePath,
    resume: args.resume,
    saveConfigPatch: (p) => saveConfigPatch(p),
    history: new HistoryFile(),
    onExit: () => {
      renderer.destroy()
      process.exit(0)
    },
  })
  for (const sig of ["SIGTERM", "SIGHUP"] as const) process.on(sig, () => void controller.exit())
  createRoot(renderer).render(<App store={store} actions={controller} />)
  await controller.start()
}

main().catch((e) => {
  process.stderr.write(`chimp: ${e instanceof Error ? (e.stack ?? e.message) : String(e)}\n`)
  process.exit(1)
})
