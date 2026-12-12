// En vivo (SP9 A1): el cliente contra opencode 2.5.1 de verdad (sin jaula), en una carpeta de /var/tmp, con el modelo gratis
// opencode/deepseek-v4.1-flash-free. Solo con CHIMP_LIVE=1 y el binario (CHIMP_OPENCODE_BIN o ~/.opencode/bin/opencode).
// Fija lo que la API 2.5.1 hace de verdad: la línea {"url":…}, la versión, el sondeo de modelos, las reglas `ask` (la acción
// de shell se llama `shell`), permission.asked → reply, el fin con session.execution.succeeded y el texto final. El paso
// de shell es `env | grep -c OPENCODE_PASSWORD` más la cuenta de /proc/*/environ legibles con la variable: registra si la
// contraseña del servidor se ve desde los comandos que corre opencode (el límite documentado en src/opencode/server.ts;
// sin jaula en 2.5.1: 0 en el env, 1 proceso por /proc). No usa ninguna llave de chimp; nada de la contraseña se
// imprime (solo esa cuenta).
import { afterAll, describe, expect, test } from "bun:test"
import { randomBytes } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { OPENCODE_ASK_RULES } from "../../src/opencode/client"
import { OpencodeMapper, type OpencodeEnd } from "../../src/opencode/events"
import { opencodeBaseEnv, startOpencode, type OpencodeServer } from "../../src/opencode/server"

const live = process.env.CHIMP_LIVE === "1"
// el HOME real del usuario (las pruebas corren con un HOME temporal): solo para LEER el binario de opencode
const HOME_READ = process.env.HOME_REAL ?? process.env.HOME ?? "/nonexistent"
const BIN = process.env.CHIMP_OPENCODE_BIN ?? join(HOME_READ, ".opencode", "bin", "opencode")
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
      const t0 = performance.now()
      server = await startOpencode({ bin: BIN, project, env: opencodeBaseEnv(process.env), xdgDir: `${project}.xdg`, loopback: { secretValues: () => [] } })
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
      // la llamada de shell que cuenta OPENCODE_PASSWORD en su entorno y los procesos del usuario cuyo /proc/<pid>/environ
      // la tiene (solo las cuentas: grep -c y grep -l | wc -l nunca imprimen el valor)
      const summaries = new Map<string, string>()
      let passwordOut: string | undefined
      let end: OpencodeEnd | undefined
      await c.prompt(sid, "Do exactly these steps and nothing else. Step 1: use the write tool to create the file hello.txt containing exactly: hi. Step 2: use the shell tool to run exactly this command: env | grep -c OPENCODE_PASSWORD; grep -la OPENCODE_PASSWORD /proc/[0-9]*/environ 2>/dev/null | wc -l. Then answer with one word: done.")
      const timer = setTimeout(() => ac.abort(), 180_000)
      for await (const e of events) {
        const m = mapper.map(e)
        types.push(...m.events.map((x) => x.type))
        for (const x of m.events) {
          if (x.type === "tool-start") summaries.set(x.id, x.summary)
          if (x.type === "tool-end" && (summaries.get(x.id) ?? "").includes("grep -c OPENCODE_PASSWORD")) passwordOut = x.output
        }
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
      // solo los números de esa salida (las líneas que son una cuenta; nada más de ella se imprime)
      const counts = (passwordOut ?? "").split("\n").map((l) => l.trim()).filter((l) => /^\d+$/.test(l)).map(Number)
      const inEnv = counts[0] ?? null
      const inProc = counts[1] ?? null
      console.log(JSON.stringify({ urlMs: Math.round(tUrl), modelMs: Math.round(tModel), totalMs: Math.round(performance.now() - t0), end, actions, toolUses: mapper.toolUses, model: mapper.model, passwordInShellEnv: inEnv, processesWithPasswordInProcEnviron: inProc, text: text.slice(0, 80) }))
      // el límite conocido (server.ts): se registran las cuentas para que A2 lo documente; lo que se exige es que el paso
      // haya corrido y diera la cuenta del entorno (0 o más)
      expect(inEnv).not.toBeNull()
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
