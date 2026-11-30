import { mkdtempSync, writeFileSync } from "node:fs"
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
}

export function tempDir(prefix = "chimp-test-"): string {
  return mkdtempSync(join(tmpdir(), prefix))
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
  return cmd
}

export function startFake(o: FakeOpts = {}): Promise<EngineClient> {
  return EngineClient.start({ command: fakeCommand(o) })
}
