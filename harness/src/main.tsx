#!/usr/bin/env bun
// chimp: abre la TUI en la carpeta del usuario, lanza el motor y conecta todo.
// Se lanza con bin/chimp, que corre Bun desde la carpeta del harness sin .env ni bunfig.toml (los de un
// repositorio ajeno inyectarían variables o código) y pasa la carpeta del usuario en CHIMP_CWD.
import { createCliRenderer } from "@opentui/core"
import { createRoot } from "@opentui/react"
import { appendFileSync, existsSync, mkdirSync, statSync } from "node:fs"
import { homedir } from "node:os"
import { basename, dirname, isAbsolute, join, resolve } from "node:path"
import { runServeApi } from "./api/backend"
import { Controller, EXIT_SIGNALS, installProcessHandlers, readPersisted, readyTimeoutFor } from "./app/controller"
import { rendererWriter } from "./app/notify"
import { browserCacheDir, browserDoctor, findBrowser } from "./browser/launch"
import { Catalog, catalogCacheDir } from "./catalog/models-dev"
import { applyArgs, checkEngine, checkModel, CliError, DEMO_SCRIPT, engineCommand, fakeEngineCommand, paneDoctorLine, parseArgs, prefixLine, sessionsDoctorLine, USAGE, type Check, type CliArgs } from "./cli"
import { checkPane, launchWt } from "./term/pane"
import { checkTmux } from "./term/sessions"
import { chimpTmuxDir } from "./xdg"
import { appendDebug, cacheDir, configPath, ConfigError, dataDir, loadConfig, saveConfigPatch, type ChimpConfig } from "./config"
import { privacyLine, probeLines, providerLines, searchLine } from "./doctor-providers"
import { engineHasher, PrefixCache } from "./engine/prefix-cache"
import { createEgress } from "./net/egress"
import { runSetupOpencode } from "./opencode/setup"
import { ConsentStore, consentPath, consentProviders, OPENCODE_CONSENT, PrivacyState, resolvePrivacy } from "./privacy"
import { projectRoot } from "./project"
import { ProviderSet } from "./providers/registry"
import { doctorSandbox, jailSystem } from "./sandbox/runtime"
import { checkOpencode, opencodeDoctorLine } from "./opencode/worker"
import type { PrivacyLevel } from "./providers/types"
import { CHILD_ENV_DENY, checkKnownProvider, childScrubNames, readSecretInput, readSecretsFile, redactSecrets, removeKey, scrubEnv, Secrets, secretsPath, setKey } from "./secrets"
import { SessionStore } from "./sessions"
import { App } from "./ui/App"
import { HistoryFile } from "./ui/history-store"
import { GRAMMAR_DIR, GRAMMARS, registerGrammars, availableGrammars } from "./ui/parsers"
import { initialState, UiStore } from "./ui/state"
import { runSuspended } from "./ui/suspend"

const HARNESS = dirname(import.meta.dir)

/** La carpeta del usuario: la que pasó bin/chimp en CHIMP_CWD, o la actual si no hay CHIMP_CWD (arranque
 * directo con `bun src/main.tsx`). Una CHIMP_CWD relativa, inexistente o que no es una carpeta es un error:
 * nunca se cae a la carpeta actual (con bin/chimp sería la del harness). */
function projectDir(): string {
  const v = process.env.CHIMP_CWD
  // se quita antes de que corra nada: los comandos del usuario no la necesitan
  delete process.env.CHIMP_CWD
  if (v === undefined) return process.cwd()
  if (!isAbsolute(v)) fail(`CHIMP_CWD must be an absolute path (got ${JSON.stringify(v)})`)
  let dir = false
  try {
    dir = statSync(v).isDirectory()
  } catch {
    fail(`CHIMP_CWD does not exist: ${v}`)
  }
  if (!dir) fail(`CHIMP_CWD is not a folder: ${v}`)
  return v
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

/** chimp --doctor: las rutas resueltas y las comprobaciones baratas (el motor se puede ejecutar, el modelo
 * tiene la cabecera de .asmbin v3 y su tamaño); no lanza el motor ni carga el modelo. 0 si todo está bien.
 * Los proveedores: de dónde viene cada llave (nunca la llave), /models y /key (no gastan cuota) y el consentimiento;
 * con el proyecto en local (o en "ask", que sin elegir es local) no se contacta a nadie. `probe` (--probe): una llamada
 * mínima por modelo de las cadenas (o solo los nombrados). */
async function doctor(cwd: string, config: ChimpConfig, secrets: Secrets, probe?: string[]): Promise<number> {
  const cfg = configPath()
  const engine = checkEngine(config.enginePath)
  const model = checkModel(config.modelPath)
  const grammars = availableGrammars().length
  const show = (c: Check) => (c.ok ? c.detail : c.problem)
  const ready = readyTimeoutFor({
    minMs: config.readyTimeoutMs,
    modelBytes: model.ok ? size(config.modelPath) : 0,
    lastLoadMs: readPersisted(join(dataDir(), "state.json")).lastLoadMs,
  })
  const lines = [
    "chimp doctor",
    `  project   ${cwd}`,
    `  config    ${cfg} (${existsSync(cfg) ? "found" : "not found: defaults"})`,
    `  data      ${dataDir()}`,
    prefixLine(config, cacheDir()),
    `  engine    ${config.enginePath} (${show(engine)})`,
    `  model     ${config.modelPath} (${show(model)})`,
    `  threads   ${config.threads || "engine default"} · ctx ${config.ctx || 32768} · theme ${config.theme} · think ${config.think ? "on" : "off"}`,
    `  ready     ${ready ? `waits up to ${Math.ceil(ready / 1000)} s for the engine to load the model` : "waits for the engine without a time limit"} (--ready-timeout S)`,
    `  grammars  ${grammars}/${GRAMMARS.length} in ${GRAMMAR_DIR}${grammars < GRAMMARS.length ? " (bun run fetch-grammars)" : ""}`,
    `  bun       ${Bun.version} (${process.execPath})`,
  ]
  // los proveedores se arman como en el arranque, sin TUI: el consentimiento es solo lo guardado (sin diálogo)
  let project = cwd
  try {
    project = await projectRoot(cwd)
  } catch {
    // sin raíz: la carpeta actual
  }
  const resolved = resolvePrivacy(config.privacy, project)
  const level: PrivacyLevel = resolved.level === "ask" ? "local" : resolved.level
  const consent = new ConsentStore(consentPath())
  const egress = createEgress({ level: () => level, consent: async (p) => consent.get(p) === true, secretValues: () => secrets.values(), webInLocal: false })
  const catalog = new Catalog({ bundledPath: join(HARNESS, "assets", "models.json"), cachePath: join(catalogCacheDir(), "models-dev.json"), egress, level: () => level })
  catalog.load()
  const set = new ProviderSet({ secrets, egress, level: () => level, catalog, config })
  lines.push(...(await providerLines({ set, secrets, consent, config, level, probe: probe ?? false })))
  // --probe: después de /models (los comodines de las cadenas salen de esas listas); gasta una petición por modelo
  if (probe) lines.push(...(await probeLines({ set, config, level, named: probe, secretValues: secrets.values() })))
  lines.push(privacyLine(resolved, project), searchLine({ secrets, config, level }))
  // la jaula de bash (SP8): bwrap, su versión, el modo y la red, probada con el plan real del proyecto
  lines.push(doctorSandbox(config.sandbox, project, cwd))
  // el trabajador opencode (SP9 A2): el binario y su versión fija
  lines.push(opencodeDoctorLine(config.opencode, checkOpencode(config.opencode, process.env.HOME || homedir())))
  // las sesiones de terminal (SP10): tmux ≥ 3.3 de confianza (sin él, las herramientas session_* no se ofrecen)
  const tmux = checkTmux(config.sessions, { path: process.env.PATH, avoid: [project, cwd] })
  lines.push(sessionsDoctorLine(config.sessions, tmux, chimpTmuxDir()))
  // el panel lateral (SP10 §4): wt.exe resuelto (sin lanzarlo); sin sesiones no hay panel
  if (tmux.ok) lines.push(paneDoctorLine(config.sessions, checkPane(process.env, { avoid: [project, cwd] })))
  // el navegador de screenshot (spec §13.2): cuál, su versión y si arranca (lo lanza una vez y lo cierra)
  lines.push(await browserDoctor({ configured: config.browser.path, env: process.env, cacheDir: browserCacheDir(), cwd, allowWindows: config.browser.allowWindows, noSandbox: config.browser.noSandbox }))
  const problems = [
    ...(engine.ok ? [] : [`engine: ${engine.problem} (pass --engine or set enginePath)`]),
    ...(model.ok ? [] : [`model: ${model.problem} (pass --model or set modelPath / ASMBIN)`]),
  ]
  if (problems.length) lines.push("", "problems:", ...problems.map((p) => "  " + p))
  console.log(lines.join("\n"))
  return problems.length ? 1 : 0
}

/** chimp serve-api (spec SP9 §3): proveedores, ruteo y servidor en 127.0.0.1; el motor solo con --local. Sigue vivo
 * hasta SIGINT/SIGTERM/SIGHUP (apaga el servidor y el motor). */
async function serveApi(cwd: string, config: ChimpConfig, args: CliArgs, secrets: Secrets): Promise<void> {
  const s = args.serveApi!
  // las señales antes de cualquier arranque: un Ctrl+C mientras --local carga el motor corta esa carga (sin un motor
  // huérfano) y sale; ya escuchando, apaga el servidor y el motor
  const ac = new AbortController()
  let stop: (() => Promise<void>) | undefined
  let quitting = false
  const quit = () => {
    if (quitting) return
    quitting = true
    ac.abort()
    // todavía arrancando: runServeApi rechaza por la señal y se sale abajo
    if (stop) void stop().finally(() => process.exit(0))
  }
  for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.once(sig, quit)
  let engine: { command: string[]; cwd: string; timeoutMs: number } | undefined
  if (s.local) {
    if (args.fake !== undefined) {
      const script = args.fake ? resolve(cwd, args.fake) : DEMO_SCRIPT
      if (!existsSync(script)) fail(`no such script: ${script}`)
      engine = { command: fakeEngineCommand(script), cwd: HARNESS, timeoutMs: 0 }
    } else {
      if (!existsSync(config.enginePath)) fail(`engine not found: ${config.enginePath} (run "make moe" in the repo or pass --engine)`)
      if (!existsSync(config.modelPath)) fail(`model not found: ${config.modelPath} (set modelPath in ~/.config/chimp/config.json or pass --model)`)
      const timeoutMs = readyTimeoutFor({ minMs: config.readyTimeoutMs, modelBytes: size(config.modelPath), lastLoadMs: readPersisted(join(dataDir(), "state.json")).lastLoadMs })
      engine = { command: engineCommand(config), cwd: HARNESS, timeoutMs }
    }
  }
  // una línea por petición en stderr y en el log de depuración (sin contenido de la conversación ni llaves)
  const log = (line: string) => {
    process.stderr.write(`${line}\n`)
    try {
      appendDebug(join(dataDir(), "debug.log"), `${new Date().toISOString()} ${line}`)
    } catch {
      // sin registro
    }
  }
  try {
    const started = await runServeApi({
      config,
      secrets,
      harness: HARNESS,
      host: s.host,
      port: s.port,
      ...(s.privacy ? { privacy: s.privacy } : {}),
      ...(engine ? { engine } : {}),
      signal: ac.signal,
      log,
      say: (l) => process.stderr.write(`${l}\n`),
    })
    stop = started.stop
  } catch (e) {
    if (quitting) process.exit(0)
    fail(redactSecrets((e as Error).message, secrets.values()).text)
  }
  // la señal llegó justo al terminar de arrancar
  if (quitting) void stop!().finally(() => process.exit(0))
}

async function main() {
  // lo primero: CLOUDFLARE_API_TOKEN (el token de DNS del usuario) sale del entorno sin leerse; ningún hijo lo hereda
  scrubEnv(process.env, CHILD_ENV_DENY)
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
  // chimp --set-key P [--remove]: la llave se escribe sin eco y va a secrets.json (0600, escritura atómica); nunca se muestra
  if (args.setKey) {
    const path = secretsPath()
    try {
      if (args.setKey.remove) {
        console.log(removeKey(path, args.setKey.provider) ? `Removed the ${args.setKey.provider} key from ${path}.` : `No ${args.setKey.provider} key in ${path}.`)
      } else {
        // antes de pedir la llave: un nombre inválido o desconocido (errata) o un secrets.json rechazado se dicen sin
        // hacerla escribir
        checkKnownProvider(args.setKey.provider, config.providers)
        const current = readSecretsFile(path)
        if (current.kind === "refused") throw new Error(current.problem)
        process.stderr.write(`API key for ${args.setKey.provider} (not shown): `)
        const key = await readSecretInput(process.stdin as never, (s) => process.stderr.write(s))
        setKey(path, args.setKey.provider, key)
        console.log(`Saved the ${args.setKey.provider} key in ${path} (mode 0600).`)
      }
    } catch (e) {
      fail((e as Error).message)
    }
    return
  }
  // chimp --consent all|P [--remove]: el consentimiento global (consent.json, todos los proyectos), sin abrir la TUI
  if (args.consent) {
    const { target, remove } = args.consent
    try {
      // opencode no es un proveedor con llave (checkKnownProvider) pero sí un destino del consentimiento (OpenCode Zen)
      if (target !== "all" && target !== OPENCODE_CONSENT) checkKnownProvider(target, config.providers)
      const ids = target === "all" ? consentProviders(config.providers) : [target]
      const store = new ConsentStore(consentPath())
      for (const p of ids) store.set(p, !remove)
      console.log(
        remove
          ? `Consent withdrawn for: ${ids.join(", ")} (all projects; chimp asks no more and sends nothing to them).`
          : `Consent recorded for: ${ids.join(", ")} (all projects; chimp --consent <provider> --remove to withdraw).`,
      )
    } catch (e) {
      fail((e as Error).message)
    }
    return
  }
  // chimp --setup-opencode [--port N]: el proveedor chimp en el opencode.json del usuario (sin TUI, sin leer llaves de
  // proveedores; la de serve-api va por referencia y nunca se imprime)
  if (args.setupOpencode) {
    try {
      await runSetupOpencode({ port: args.setupOpencode.port, say: (l) => console.log(l) })
    } catch (e) {
      fail((e as Error).message)
    }
    return
  }
  const loaded = Secrets.load({ env: process.env, path: secretsPath(), providers: config.providers })
  // las llaves quedan en memoria; los procesos hijos (motor, git, bash, hooks, scripts) ya no las heredan, ni
  // CLOUDFLARE_API_TOKEN. Antes de esto no se lanza ningún proceso.
  scrubEnv(process.env, childScrubNames(config.providers))
  // chimp serve-api: el endpoint compatible con OpenAI, sin TUI y sin el motor (salvo --local)
  if (args.serveApi) return serveApi(cwd, config, args, loaded.secrets)
  if (args.doctor) process.exit(await doctor(cwd, config, loaded.secrets, args.probe))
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
  const modelBytes = fake ? 0 : size(config.modelPath)
  const store = new UiStore(
    initialState({
      cwd,
      model: fake ? "fake-engine" : basename(config.modelPath).replace(/\.asmbin$/, ""),
      theme: config.theme,
      think: config.think,
      // sin progreso del motor (madvise de una sola vez): la barra se estima con la duración de la última precarga
      expectedLoadMs: fake ? 1200 : (readPersisted(statePath).lastLoadMs ?? 0),
      engine: fake ? "fake engine (development)" : engineInfo(config.enginePath, config.threads, config.ctx),
      modelBytes,
    }),
  )
  // antes del primer render: el cliente de Tree-sitter lee las gramáticas al iniciarse
  registerGrammars()
  // las señales con las que OpenTUI restaura la terminal son exactamente las que cierran chimp (EXIT_SIGNALS)
  const renderer = await createCliRenderer({ exitOnCtrlC: false, targetFps: 30, useMouse: true, exitSignals: [...EXIT_SIGNALS] })
  activeRenderer = renderer
  // caché de prefijo: solo con el motor real (la clave incluye el hash de su binario). Si el binario no se puede
  // leer, sin caché: chimp arranca igual
  // las fallas de la caché van a un registro (también se avisa una vez en pantalla y en --doctor)
  const prefixLog = (line: string) => {
    try {
      const f = join(dataDir(), "prefix-cache.log")
      mkdirSync(dataDir(), { recursive: true })
      if (existsSync(f) && statSync(f).size > 1 << 20) return
      appendFileSync(f, `${new Date().toISOString()} ${line}\n`)
    } catch {
      // sin registro
    }
  }
  let prefixCache: PrefixCache | undefined
  if (!fake && config.prefixCache) {
    try {
      prefixCache = new PrefixCache({ dir: cacheDir(), maxBytes: config.prefixCacheMaxMB * 1048576, engineId: engineHasher(config.enginePath), log: prefixLog })
    } catch {
      prefixCache = undefined
    }
  }
  // log de depuración (errores de los proveedores, ya redactados): <dataDir>/debug.log, 0600, hasta 1 MiB
  const debugLog = (line: string) => {
    try {
      appendDebug(join(dataDir(), "debug.log"), `${new Date().toISOString()} ${line}`)
    } catch {
      // sin registro
    }
  }
  // privacidad del proyecto: con "ask", local hasta que el usuario elija en el diálogo del arranque (Controller.start)
  let project = cwd
  try {
    project = await projectRoot(cwd)
  } catch {
    // sin raíz: la carpeta actual
  }
  const resolved = resolvePrivacy(config.privacy, project)
  const privacy = new PrivacyState(resolved.level === "ask" ? { level: "local", source: `${resolved.source} (ask: local until chosen)` } : { level: resolved.level, source: resolved.source })
  const consent = new ConsentStore(consentPath())
  const secrets = loaded.secrets
  // el controlador se crea después (necesita egress): el diálogo de consentimiento lo abre cuando ya existe
  let controller: Controller | null = null
  const egress = createEgress({
    level: () => privacy.level,
    // una respuesta guardada (también la de chimp --consent o /privacy consent) vale sin preguntar; si no hay, el diálogo
    // (Esc: no se manda nada y no se guarda)
    consent: async (p) => {
      const known = consent.get(p)
      if (known !== undefined) return known
      return (await controller?.askConsent(p)) === true
    },
    secretValues: () => secrets.values(),
    // web_search: la única llave que puede ir en una petición de la web (egress solo la deja ir a api.search.brave.com)
    keyFor: (p) => secrets.get(p),
    webInLocal: config.web.inLocal,
    // web_search (tarea WS2): el SearXNG del usuario sale SOLO de su config.json (loadConfig); ningún archivo del
    // proyecto lo fija. Su origen exacto es el único al que una búsqueda puede ir por http o a una dirección privada.
    ...(config.web.search.searxng !== "" ? { searxngBase: config.web.search.searxng } : {}),
  })
  // el catálogo: la caché o la copia empaquetada ya; la descarga (models.dev, nunca en local) en segundo plano
  const catalog = new Catalog({ bundledPath: join(HARNESS, "assets", "models.json"), cachePath: join(catalogCacheDir(), "models-dev.json"), egress, level: () => privacy.level })
  catalog.load()
  void catalog.refresh()
  controller = new Controller({
    config,
    cwd,
    engineCommand: command,
    // el motor no necesita la carpeta del usuario (las rutas son absolutas)
    engineCwd: HARNESS,
    store,
    sessions: new SessionStore(join(dataDir(), "sessions")),
    statePath,
    modelBytes,
    // la precarga del motor falso no dice nada del modelo real: no se guarda
    recordLoadMs: !fake,
    prefixCache,
    // llaves de los proveedores (ya fuera de process.env) y los problemas de secrets.json, avisados al arrancar
    secrets,
    secretProblems: loaded.problems,
    // privacidad, consentimiento, salida HTTP y catálogo: los proveedores de la nube de /model
    privacy,
    // "ask": el diálogo del nivel al arrancar (solo con una terminal; sin ella, local en la sesión sin guardar)
    ...(resolved.level === "ask" ? { privacyAsk: resolved } : {}),
    interactive: process.stdin.isTTY === true,
    consent,
    egress,
    catalog,
    // /models de cada proveedor en caché 6 h (lo pide el controlador al arrancar, en segundo plano)
    modelsCacheDir: catalogCacheDir(),
    debugLog,
    // memoria global (~/.config/chimp/AGENTS.md o ~/.claude/CLAUDE.md)
    memoryHome: process.env.HOME || homedir(),
    memoryConfigDir: dirname(configPath()),
    resume: args.resume,
    skipPermissions: args.skipPermissions,
    saveConfigPatch: (p) => saveConfigPatch(p),
    // "history": false en config.json: historial solo en memoria (no se lee ni se escribe el archivo)
    history: new HistoryFile(undefined, undefined, { enabled: config.history }),
    // el navegador sin ventana de screenshot (spec §13.2); sin él, la herramienta no existe
    browserPath: findBrowser({ configured: config.browser.path, env: process.env, cacheDir: browserCacheDir(), cwd, allowWindows: config.browser.allowWindows }),
    // los avisos (notify): BEL y OSC por la sesión del renderer (en orden con los cuadros); el progreso OSC 9;4 solo en
    // Windows Terminal (WT_SESSION, que WSL hereda)
    terminalWrite: rendererWriter(renderer),
    terminalProgress: Boolean(process.env.WT_SESSION),
    // la jaula de bash (SP8): el modo y la red salen de config.sandbox
    sandbox: jailSystem(),
    // el trabajador opencode (SP9 A2): task type opencode si opencode.bin es la versión fija
    opencode: { home: process.env.HOME || homedir() },
    // las sesiones de terminal (SP10): el servidor de tmux propio del proyecto, con los sockets en la carpeta de estado
    // (que la jaula tapa)
    terminal: {
      stateDir: chimpTmuxDir(),
      // el panel lateral de Windows Terminal (wt.exe, fuera de la jaula, con su entorno mínimo)
      pane: { env: process.env, launch: launchWt },
      // /attach: tmux attach en esta terminal con la interfaz suspendida (OpenTUI suspend/resume)
      attach: (argv, env) => runSuspended(renderer, argv, env),
    },
    onExit: (code, error) => exitNow(code, error),
  })
  // señales de salida (también SIGINT: OpenTUI solo restaura la terminal con él) y errores no atrapados
  installProcessHandlers(process, controller)
  createRoot(renderer).render(<App store={store} actions={controller} />)
  await controller.start()
}

let activeRenderer: { destroy(): void } | null = null

/** Restaura la terminal (aunque destroy lance), escribe el error si lo hay y sale con `code`. */
function exitNow(code: number, error?: unknown): never {
  try {
    activeRenderer?.destroy()
  } catch {
    // la terminal puede estar cerrada (SIGHUP): salir igual
  }
  activeRenderer = null
  if (error !== undefined) {
    try {
      process.stderr.write(`chimp: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`)
    } catch {
      // sin stderr
    }
  }
  process.exit(code)
}

main().catch((e) => exitNow(1, e))
