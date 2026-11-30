import { appendFileSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { EngineClient } from "../src/engine/client"

export const FAKE_ENGINE = join(import.meta.dir, "..", "src", "engine", "fake-engine.ts")

/** `marked`: la respuesta se tokeniza en modo marcado ("\0<think>" es el especial; "<think>" solo, texto). */
export type ScriptItem = string | { text: string; stop?: "eos" | "limit"; marked?: boolean }

export interface FakeOpts {
  responses?: ScriptItem[]
  ctx?: number
  loadMs?: number
  tokDelayMs?: number
  feedDelayMs?: number
  crashOnGen?: number
  log?: string
  /** Solo prueba: el motor emite una línea de protocolo inválida en el primer GEN. */
  badLineOnGen?: boolean
  /** Identidad del "modelo" (`--model-id`): activa batch/kvfmt/model en INFO y LOAD. */
  modelId?: string
  /** `--kvfmt` (1 por omisión en el motor falso). */
  kvfmt?: string
}

/**
 * Limpieza de los temporales de la corrida. bun test no emite "exit" ni "beforeExit", y un `afterAll` en este
 * módulo solo correría con el primer archivo que lo importa (el módulo se evalúa una vez por corrida). Por eso
 * cada tempDir() se anota en una lista y un proceso aparte (test/reap-temp.sh, en su propia sesión) espera a
 * que termine este proceso y borra esas carpetas. CHIMP_KEEP_TEMP=1 las conserva (para revisar una falla).
 */
const TEMP_LIST = join(tmpdir(), `.chimp-test-dirs-${process.pid}`)
const KEEP_TEMP = process.env.CHIMP_KEEP_TEMP === "1"
if (!KEEP_TEMP) {
  try {
    Bun.spawn(["setsid", "/bin/bash", join(import.meta.dir, "reap-temp.sh"), String(process.pid), TEMP_LIST, tmpdir()], {
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
    }).unref()
  } catch {
    // sin setsid/bash los temporales se quedan; las pruebas no dependen de esto
  }
}

/** Un directorio temporal nuevo en /tmp; se borra cuando termina la corrida (ver arriba). */
export function tempDir(prefix = "chimp-test-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  if (!KEEP_TEMP) appendFileSync(TEMP_LIST, dir + "\n")
  return dir
}

/** Comando para lanzar el motor falso con un guion. */
export function fakeCommand(o: FakeOpts = {}): string[] {
  const dir = tempDir("chimp-fake-")
  const script = join(dir, "script.json")
  writeFileSync(script, JSON.stringify({ responses: o.responses ?? [] }))
  const cmd = [process.execPath, FAKE_ENGINE, "--script", script, "--ctx", String(o.ctx ?? 4096)]
  if (o.loadMs) cmd.push("--load-ms", String(o.loadMs))
  if (o.tokDelayMs) cmd.push("--tok-delay-ms", String(o.tokDelayMs))
  if (o.feedDelayMs) cmd.push("--feed-delay-ms", String(o.feedDelayMs))
  if (o.crashOnGen) cmd.push("--crash-on-gen", String(o.crashOnGen))
  if (o.log) cmd.push("--log", o.log)
  if (o.badLineOnGen) cmd.push("--bad-line-on-gen")
  if (o.modelId !== undefined) cmd.push("--model-id", o.modelId)
  if (o.kvfmt !== undefined) cmd.push("--kvfmt", o.kvfmt)
  return cmd
}

export function startFake(o: FakeOpts = {}): Promise<EngineClient> {
  return EngineClient.start({ command: fakeCommand(o) })
}
