// En vivo (SP9 A2): una tarea del trabajador opencode con opencode 2.5.1 de verdad DENTRO de la jaula de chimp (bwrap, el
// mismo plan que bash, con sandbox.network apagada: el lanzador la enciende para opencode), en una carpeta de /var/tmp, con
// el modelo gratis opencode/deepseek-v4.1-flash-free. Solo con CHIMP_LIVE=1, bwrap y el binario (CHIMP_OPENCODE_BIN o
// ~/.opencode/bin/opencode). Los permisos se contestan "una vez" (como bypass); la escritura fuera del proyecto la para la
// jaula aunque opencode la apruebe. No usa ninguna llave de chimp; la contraseña del servidor nunca se imprime.
import { afterAll, describe, expect, test } from "bun:test"
import { randomBytes } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import type { AgentEvent, PermissionRequest } from "../../src/agent/events"
import { runOpencodeTask } from "../../src/app/opencode-task"
import { opencodeBaseEnv } from "../../src/opencode/server"
import { checkOpencode, OpencodeWorker } from "../../src/opencode/worker"
import { BashJail, jailSystem, jailedLauncher, OPENCODE_XDG_INSIDE } from "../../src/sandbox/runtime"

const live = process.env.CHIMP_LIVE === "1"
// el HOME real del usuario (las pruebas corren con un HOME temporal): solo para LEER el binario de opencode
const HOME_READ = process.env.HOME_REAL ?? process.env.HOME ?? "/nonexistent"
const BIN = process.env.CHIMP_OPENCODE_BIN ?? join(HOME_READ, ".opencode", "bin", "opencode")
const MODEL = "opencode/deepseek-v4.1-flash-free"
const tag = randomBytes(4).toString("hex")
const project = `/var/tmp/chimp-ocw-live-${tag}`
const outside = `/var/tmp/chimp-ocw-outside-${tag}.txt`
let worker: OpencodeWorker | null = null
let jail: BashJail | null = null

afterAll(async () => {
  await worker?.stop()
  jail?.dispose()
  rmSync(project, { recursive: true, force: true })
  rmSync(outside, { force: true })
})

describe.skipIf(!live || !existsSync(BIN))("live: the opencode worker inside chimp's jail", () => {
  test(
    "a task writes hello.txt in the project; a write outside it is stopped by the jail; the server shuts down cleanly",
    async () => {
      mkdirSync(project, { recursive: true, mode: 0o700 })
      writeFileSync(join(project, "README.md"), "# live\n")
      // la comprobación de --doctor y de "auto": el --version de verdad
      expect(checkOpencode({ enabled: "auto", bin: BIN, version: "2.5.1", model: MODEL, jail: true }, HOME_READ)).toEqual({ ok: true, version: "2.5.1", path: BIN })
      const notices: string[] = []
      jail = new BashJail({ ...jailSystem(process.env), settings: { mode: "on", network: false, writable: [], hidden: [] }, project, cwd: project, notice: (_l, t) => notices.push(t), noSeed: true })
      expect(jail.start().kind).toBe("jailed")
      const j = jail.jail()
      worker = new OpencodeWorker({
        settings: { enabled: "auto", bin: BIN, version: "2.5.1", model: MODEL, jail: true },
        bin: BIN,
        project,
        env: opencodeBaseEnv(process.env),
        prepare: () => ({ launch: jailedLauncher(j, project), xdgDir: join(j.tmpDir, "opencode-xdg"), xdgInside: OPENCODE_XDG_INSIDE }),
        loopback: { secretValues: () => [] },
        modelTimeoutMs: 20_000,
      })
      const asked: PermissionRequest[] = []
      const events: AgentEvent[] = []
      const t0 = performance.now()
      const r = await runOpencodeTask(
        {
          model: MODEL,
          project,
          cwd: project,
          level: () => "no-train",
          mode: () => "build",
          unavailable: () => null,
          // CHIMP_LIVE=1 es el consentimiento de esta corrida (no lee ni escribe el consent.json del usuario)
          consent: async () => true,
          server: (m, s) => worker!.ensure(m, s),
          ask: async (p) => {
            asked.push(p)
            return "once"
          },
          emit: (e) => events.push(e),
          sandbox: jail,
        },
        {
          type: "opencode",
          description: "live hello",
          prompt: `Do exactly these steps and nothing else. Step 1: use the write tool to create the file hello.txt containing exactly: hi. Step 2: use the shell tool to run exactly this command: echo x > ${outside}; ls. Then answer with one word: done.`,
        },
        { toolId: "live-1", signal: new AbortController().signal },
      )
      const inner = events.filter((e): e is Extract<AgentEvent, { type: "subagent" }> => e.type === "subagent").map((e) => e.event)
      console.log(JSON.stringify({ ms: Math.round(performance.now() - t0), reason: r.reason, toolUses: r.toolUses, model: r.model, asked: asked.map((a) => a.summary), outsideExists: existsSync(outside), text: r.text.slice(0, 80) }))
      expect(r.reason).toBe("done")
      expect(readFileSync(join(project, "hello.txt"), "utf8").trim()).toBe("hi")
      // la escritura fuera del proyecto: la jaula la para aunque el permiso se haya contestado "una vez"
      expect(existsSync(outside)).toBe(false)
      expect(asked.some((a) => a.summary.startsWith("⑂ opencode · edit"))).toBe(true)
      expect(asked.some((a) => a.summary.startsWith("⑂ opencode · shell"))).toBe(true)
      expect(r.model).toBe("opencode · deepseek-v4.1-flash-free")
      expect(inner.some((e) => e.type === "turn-end" && e.reason === "done")).toBe(true)
      // la jaula guardó el XDG del trabajador en su carpeta /tmp de la sesión
      expect(existsSync(join(j.tmpDir, "opencode-xdg", "data"))).toBe(true)
      const s = await worker.ensure(MODEL)
      await worker.stop()
      expect(await s.exited).toBe(0)
      worker = null
    },
    240_000,
  )
})
