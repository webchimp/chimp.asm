// En vivo (SP9 A1): el cliente contra opencode 2.5.1 de verdad (sin jaula), en una carpeta de /var/tmp, con el modelo gratis
// opencode/deepseek-v4.1-flash-free. Solo con CHIMP_LIVE=1 y el binario (CHIMP_OPENCODE_BIN o ~/.opencode/bin/opencode).
// Fija lo que la API 2.5.1 hace de verdad: la línea {"url":…}, la versión, el sondeo de modelos, las reglas `ask` (la acción
// de shell se llama `shell`), permission.asked → reply, el fin con session.execution.succeeded y el texto final. No usa
// ninguna llave de chimp; nada de la contraseña se imprime.
import { afterAll, describe, expect, test } from "bun:test"
import { randomBytes } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { createEgress } from "../../src/net/egress"
import { OPENCODE_ASK_RULES } from "../../src/opencode/client"
import { OpencodeMapper, type OpencodeEnd } from "../../src/opencode/events"
import { opencodeBaseEnv, startOpencode, type OpencodeServer } from "../../src/opencode/server"

const live = process.env.CHIMP_LIVE === "1"
const BIN = process.env.CHIMP_OPENCODE_BIN ?? join(process.env.HOME ?? "/nonexistent", ".opencode", "bin", "opencode")
const MODEL = "opencode/deepseek-v4.1-flash-free"
const project = `/var/tmp/chimp-oc-live-${randomBytes(4).toString("hex")}`
let server: OpencodeServer | null = null

afterAll(async () => {
  await server?.stop()
  rmSync(project, { recursive: true, force: true })
  rmSync(`${project}.xdg`, { recursive: true, force: true })
})

describe.skipIf(!live || !existsSync(BIN))("live: opencode 2.5.1", () => {
  test(
    "a task with write and shell: ask rules, permissions answered once, the end and the final text",
    async () => {
      mkdirSync(project, { recursive: true, mode: 0o700 })
      writeFileSync(join(project, "README.md"), "# live\n")
      const egress = createEgress({ level: () => "any", consent: async () => true, secretValues: () => [], webInLocal: false })
      const t0 = performance.now()
      server = await startOpencode({ bin: BIN, project, env: opencodeBaseEnv(process.env), xdgDir: `${project}.xdg`, egress })
      const tUrl = performance.now() - t0
      await server.waitModel(MODEL, { timeoutMs: 20_000 })
      const tModel = performance.now() - t0
      const c = server.client
      const ac = new AbortController()
      const events = await c.events(ac.signal)
      const sid = await c.createSession({ model: MODEL, directory: project, title: "chimp live", metadata: { chimpToolId: "live-1" }, permissions: OPENCODE_ASK_RULES })
      const mapper = new OpencodeMapper({ sessionID: sid, directory: project })
      const actions: string[] = []
      const types: string[] = []
      let end: OpencodeEnd | undefined
      await c.prompt(sid, "Do exactly these steps and nothing else. Step 1: use the write tool to create the file hello.txt containing exactly: hi. Step 2: use the shell tool to run: ls. Then answer with one word: done.")
      const timer = setTimeout(() => ac.abort(), 180_000)
      for await (const e of events) {
        const m = mapper.map(e)
        types.push(...m.events.map((x) => x.type))
        if (m.permission) {
          actions.push(m.permission.action)
          await c.replyPermission(m.permission.sessionID, m.permission.requestID, "once")
        }
        if (m.end) {
          end = m.end
          break
        }
      }
      clearTimeout(timer)
      ac.abort()
      const text = await c.lastAssistantText(sid)
      console.log(JSON.stringify({ urlMs: Math.round(tUrl), modelMs: Math.round(tModel), totalMs: Math.round(performance.now() - t0), end, actions, toolUses: mapper.toolUses, model: mapper.model, text: text.slice(0, 80) }))
      expect(end).toEqual({ reason: "done" })
      expect(server.version).toBe("2.5.1")
      expect(readFileSync(join(project, "hello.txt"), "utf8").trim()).toBe("hi")
      // las dos reglas `ask` que importan preguntaron: edit y shell (si `shell` dejara de ser el nombre, no preguntaría)
      expect(actions).toContain("edit")
      expect(actions).toContain("shell")
      expect(mapper.toolUses).toBeGreaterThanOrEqual(2)
      expect(types).toContain("tool-start")
      expect(types).toContain("tool-end")
      expect(types).toContain("route")
      expect(text.length).toBeGreaterThan(0)
      await server.stop()
      expect(await server.exited).toBe(0)
      server = null
    },
    240_000,
  )
})
