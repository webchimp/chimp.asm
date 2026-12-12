// En vivo (SP9 B2): chimp como proveedor de opencode 2.5.1 de punta a punta, con los subcomandos reales. En un HOME
// temporal (nunca el del usuario: el real solo se LEE) copia config.json, secrets.json y consent.json de chimp (0600, en
// carpetas 0700), arranca `chimp serve-api --port P` con ese HOME, corre `chimp --setup-opencode --port P` (dos veces: la
// segunda no cambia nada) y luego `opencode run --standalone --format json -m chimp/auto` con ese mismo HOME en una carpeta temporal,
// con un prompt que necesita una herramienta (leer un archivo con una palabra al azar). Exige la palabra en la respuesta,
// una herramienta completada y las líneas de serve-api de esas peticiones (chimp/auto … 200). Solo con CHIMP_LIVE=1, el
// binario de opencode (CHIMP_OPENCODE_BIN o ~/.opencode/bin/opencode del HOME real) y la config real de chimp. Lo que
// imprime pasa por un filtro con la llave de la API y las de los proveedores.
import { afterAll, describe, expect, test } from "bun:test"
import { randomBytes } from "node:crypto"
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"

const live = process.env.CHIMP_LIVE === "1"
// el HOME real del usuario: solo para LEER (el binario de opencode y la config de chimp)
const HOME_READ = process.env.HOME_REAL ?? process.env.HOME ?? "/nonexistent"
const BIN = process.env.CHIMP_OPENCODE_BIN ?? join(HOME_READ, ".opencode", "bin", "opencode")
const REAL_CHIMP_CONFIG = join(HOME_READ, ".config", "chimp")
const COPIED = ["config.json", "secrets.json", "consent.json"]
const MAIN = join(import.meta.dir, "..", "..", "src", "main.tsx")
const HARNESS = join(import.meta.dir, "..", "..")
const ready = live && existsSync(BIN) && COPIED.every((f) => existsSync(join(REAL_CHIMP_CONFIG, f)))

// la única carpeta que esta prueba crea y borra (todo lo demás vive dentro)
let root: string | undefined
const stops: (() => Promise<void> | void)[] = []
afterAll(async () => {
  for (const s of stops.splice(0).reverse()) await s()
  if (root) rmSync(root, { recursive: true, force: true })
})

/** Un puerto libre de 127.0.0.1 (lo abre y lo cierra el sistema). */
function freePort(): number {
  const s = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } })
  const p = s.port
  s.stop(true)
  return p
}

/** Lee un stream por líneas hacia `lines`; `until` espera una línea que cumpla `re` (o el tope). */
function pumpLines(stream: ReadableStream<Uint8Array>, lines: string[]) {
  const waiters: { re: RegExp; resolve: (ok: boolean) => void }[] = []
  const check = () => {
    for (const w of waiters.splice(0)) if (lines.some((l) => w.re.test(l))) w.resolve(true)
    else waiters.push(w)
  }
  const done = (async () => {
    const dec = new TextDecoder()
    let buf = ""
    for await (const chunk of stream) {
      buf += dec.decode(chunk, { stream: true })
      let i
      while ((i = buf.indexOf("\n")) >= 0) {
        lines.push(buf.slice(0, i))
        buf = buf.slice(i + 1)
      }
      check()
    }
    if (buf) lines.push(buf)
    for (const w of waiters.splice(0)) w.resolve(lines.some((l) => w.re.test(l)))
  })()
  return {
    done,
    until: (re: RegExp, ms: number) =>
      new Promise<boolean>((resolve) => {
        if (lines.some((l) => re.test(l))) return resolve(true)
        const w = { re, resolve }
        waiters.push(w)
        setTimeout(() => {
          const k = waiters.indexOf(w)
          if (k >= 0) waiters.splice(k, 1)
          resolve(lines.some((l) => re.test(l)))
        }, ms)
      }),
  }
}

/** Una línea de `opencode run --format json`. */
type RunEvent = { type: string; part?: { tool?: string; text?: string; state?: { status?: string } }; error?: unknown }

describe.skipIf(!ready)("live: opencode 2.5.1 with chimp as its provider", () => {
  test(
    "chimp serve-api + chimp --setup-opencode: opencode run -m chimp/auto answers a prompt that needs a tool",
    async () => {
      root = mkdtempSync("/var/tmp/chimp-oc-b2-")
      const home = join(root, "home")
      const project = join(root, "project")
      const chimpCfg = join(home, ".config", "chimp")
      for (const d of [home, join(home, ".config"), chimpCfg, project]) mkdirSync(d, { recursive: true, mode: 0o700 })
      // la config de chimp del usuario, copiada (lectura del HOME real, escritura solo en el temporal)
      for (const f of COPIED) {
        copyFileSync(join(REAL_CHIMP_CONFIG, f), join(chimpCfg, f))
        chmodSync(join(chimpCfg, f), 0o600)
      }
      // los valores que nunca deben salir en lo que imprime la prueba
      const secretValues = (): string[] => {
        const out: string[] = []
        try {
          const s = JSON.parse(readFileSync(join(chimpCfg, "secrets.json"), "utf8")) as Record<string, unknown>
          for (const v of Object.values(s)) if (typeof v === "string" && v.length >= 8) out.push(v)
        } catch {
          // sin llaves que filtrar
        }
        const keyFile = join(chimpCfg, "api-key")
        if (existsSync(keyFile)) out.push(readFileSync(keyFile, "utf8").trim())
        return out
      }
      const redact = (s: string) => secretValues().reduce((t, v) => t.split(v).join("[REDACTED]"), s)
      const word = `quokka-${randomBytes(3).toString("hex")}`
      writeFileSync(join(project, "secret-word.txt"), `${word}\n`)
      // solo lo necesario del entorno; HOME es el temporal y sin XDG_*: todo queda bajo él
      const env = { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home, LANG: "C.UTF-8", TERM: "dumb" }
      const chimp = (args: string[]) => [process.execPath, "--no-env-file", "--config=/dev/null", MAIN, ...args]
      const t0 = performance.now()

      // 1. chimp serve-api en un puerto libre, con el HOME temporal
      const port = freePort()
      const server = Bun.spawn(chimp(["serve-api", "--port", String(port)]), {
        cwd: HARNESS,
        env: { ...env, CHIMP_CWD: project },
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      })
      stops.push(async () => {
        if (server.exitCode !== null) return
        server.kill("SIGTERM")
        const quit = await Promise.race([server.exited.then(() => true), Bun.sleep(5000).then(() => false)])
        if (!quit) server.kill("SIGKILL")
      })
      const logs: string[] = []
      const serverErr = pumpLines(server.stderr, logs)
      void new Response(server.stdout).text()
      const listening = await serverErr.until(/^chimp serve-api: listening on /, 60_000)
      if (!listening) console.log(redact(logs.join("\n")))
      expect(listening).toBe(true)

      // 2. chimp --setup-opencode --port P (con el servidor arriba: sus modelos y límites), y otra vez (nada cambia)
      const setup = async () => {
        const p = Bun.spawn(chimp(["--setup-opencode", "--port", String(port)]), { cwd: HARNESS, env: { ...env, CHIMP_CWD: project }, stdin: "ignore", stdout: "pipe", stderr: "pipe" })
        const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited])
        return { out, err, code }
      }
      const first = await setup()
      // primero el código y stderr: si falló (p. ej. serve-api sin modelos), el motivo sale en el error de la prueba
      expect({ code: first.code, err: redact(first.err) }).toEqual({ code: 0, err: "" })
      const second = await setup()
      const ocPath = join(home, ".config", "opencode", "opencode.json")
      const written = JSON.parse(readFileSync(ocPath, "utf8"))
      const keyFile = join(chimpCfg, "api-key")
      expect(first.out).toContain(`created ${ocPath}`)
      expect(first.out).not.toContain("not running")
      expect(second.code).toBe(0)
      expect(second.out).toContain("nothing changed")
      expect(written.providers.chimp.settings).toMatchObject({ baseURL: `http://127.0.0.1:${port}/v1`, apiKey: `{file:${keyFile}}` })
      expect(Object.keys(written.providers.chimp.models)).toContain("auto")
      // la llave no se copió al opencode.json ni salió en lo que dijo
      const apiKey = readFileSync(keyFile, "utf8").trim()
      expect(readFileSync(ocPath, "utf8")).not.toContain(apiKey)
      expect(first.out + second.out).not.toContain(apiKey)

      // 3. opencode con ese HOME (lee su opencode.json y, por {file:…}, la llave de chimp); --standalone: un servidor
      // privado que se va con el proceso, no el servicio de fondo de opencode
      const proc = Bun.spawn(
        [BIN, "run", "--standalone", "--format", "json", "-m", "chimp/auto", "Use your read tool to read the file secret-word.txt in the current folder, then reply with exactly the word it contains and nothing else."],
        { cwd: project, env, stdin: "ignore", stdout: "pipe", stderr: "pipe" },
      )
      stops.push(() => {
        if (proc.exitCode === null) proc.kill("SIGKILL")
      })
      const timer = setTimeout(() => proc.kill("SIGTERM"), 240_000)
      const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited])
      clearTimeout(timer)
      const events: RunEvent[] = out
        .split("\n")
        .filter((l) => l.trim().startsWith("{"))
        .flatMap((l) => {
          try {
            return [JSON.parse(l) as RunEvent]
          } catch {
            return []
          }
        })
      const tools = events.filter((e) => e.type === "tool_use").map((e) => `${e.part?.tool}:${e.part?.state?.status}`)
      const text = events
        .filter((e) => e.type === "text")
        .map((e) => e.part?.text ?? "")
        .join("")
      const served = logs.filter((l) => /^serve-api: chimp\/auto \S+ 200 \d+ ms$/.test(l))
      console.log(
        redact(
          JSON.stringify({
            port,
            models: Object.keys(written.providers.chimp.models),
            setup: first.out.split("\n").slice(0, 4),
            exit: code,
            totalMs: Math.round(performance.now() - t0),
            types: [...new Set(events.map((e) => e.type))],
            tools,
            text: text.slice(0, 80),
            serveApi: logs.filter((l) => l.startsWith("serve-api:")).slice(-8),
            errors: events.filter((e) => e.type === "error").map((e) => JSON.stringify(e.error).slice(0, 300)),
            stderr: code === 0 ? undefined : err.slice(-600),
          }),
        ),
      )
      expect(code).toBe(0)
      expect(tools.some((t) => t.endsWith(":completed"))).toBe(true)
      expect(text).toContain(word)
      // al menos dos peticiones a chimp/auto: la que pide la herramienta y la que contesta con su resultado
      expect(served.length).toBeGreaterThanOrEqual(2)
    },
    300_000,
  )
})
