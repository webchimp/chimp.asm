// Trabajos en segundo plano (bash con run_in_background, job_output, job_kill; tools/jobs.ts) y el aviso nuevo de los
// procesos que deja un comando normal. Cada prueba mata lo que lanzó (afterEach: dispose de sus administradores).
import { afterEach, describe, expect, test } from "bun:test"
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import type { AgentEvent, PermissionRequest } from "../src/agent/events"
import { systemPrompt } from "../src/agent/prompt"
import { COMMANDS } from "../src/app/commands"
import { defaultConfig } from "../src/config"
import { PlanModeGuard, PLAN_DENIED } from "../src/control/modes"
import { ToolRunner, type GuardCall } from "../src/core/tool-runner"
import { PermissionPolicy, type Decision } from "../src/permissions"
import type { RunCall } from "../src/providers/types"
import { bash, stoppedWarning } from "../src/tools/bash"
import { jobKill, jobOutput, JOB_TOOLS } from "../src/tools/job-tools"
import { JobManager, LOG_CUT_NOTE } from "../src/tools/jobs"
import { sessionMembers } from "../src/tools/procs"
import { ALL_TOOLS, ToolRegistry } from "../src/tools/registry"
import { makeScreenshotTool } from "../src/tools/screenshot"
import type { ToolContext } from "../src/tools/types"
import { jobsLabel } from "../src/ui/components/StatusRow"
import { initialState, reduce } from "../src/ui/state"
import { tempDir } from "./helpers"

const managers: JobManager[] = []
afterEach(() => {
  for (const m of managers.splice(0)) m.dispose()
})

function mgr(o: ConstructorParameters<typeof JobManager>[0] = {}): JobManager {
  const m = new JobManager({ baseDir: tempDir("chimp-jobs-test-"), ...o })
  managers.push(m)
  return m
}

const reg = new ToolRegistry([...ALL_TOOLS, ...JOB_TOOLS])

function ctxFor(dir: string, jobs?: JobManager): ToolContext {
  return { cwd: dir, signal: new AbortController().signal, maxOutputChars: 20000, bashTimeoutMs: 120000, ...(jobs ? { jobs } : {}) }
}

/** Un puerto libre de 127.0.0.1 (lo abre y lo cierra el sistema). */
function freePort(): number {
  const s = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } })
  const p = s.port
  s.stop(true)
  return p
}

const pidAlive = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

async function until(f: () => boolean | Promise<boolean>, ms = 5000): Promise<boolean> {
  const end = Date.now() + ms
  while (Date.now() < end) {
    if (await f()) return true
    await Bun.sleep(50)
  }
  return f()
}

async function reachable(url: string): Promise<boolean> {
  try {
    const r = await fetch(url)
    await r.arrayBuffer()
    return r.ok
  } catch {
    return false
  }
}

describe("background jobs: bash run_in_background", () => {
  test("the job stays alive after the tool returns, is listed and is reported with id, pid and log", async () => {
    const dir = tempDir()
    const m = mgr()
    const t0 = Date.now()
    const r = await reg.run("bash", { command: "echo hello-from-job; sleep 30", run_in_background: true }, ctxFor(dir, m))
    expect(Date.now() - t0).toBeLessThan(4000)
    expect(r.ok).toBe(true)
    expect(r.output).toMatch(/^job-1 running \(pid \d+\) · up \d+s · no listening TCP port · log: \//)
    expect(r.output).toContain("Output so far:\nhello-from-job")
    expect(r.output).toContain("check with job_output before saying it runs")
    const job = m.get("job-1")!
    expect(m.list().map((j) => j.id)).toEqual(["job-1"])
    await Bun.sleep(300)
    expect(m.alive(job)).toBe(true)
    expect(m.running()).toBe(1)
    // registro privado: archivo 0600 en una carpeta 0700
    expect(statSync(job.logPath).mode & 0o777).toBe(0o600)
    expect(statSync(join(job.logPath, "..")).mode & 0o777).toBe(0o700)
    expect(m.get("1")).toBe(job)
    expect(m.get("#1")).toBe(job)
  })

  test("detects the port of a python3 -m http.server and the server answers after the call returns", async () => {
    const dir = tempDir()
    writeFileSync(join(dir, "index.html"), "<h1>salchichas</h1>")
    const m = mgr()
    const port = freePort()
    const r = await reg.run("bash", { command: `python3 -m http.server ${port} --bind 127.0.0.1`, run_in_background: true }, ctxFor(dir, m))
    const job = m.get("job-1")!
    // un servidor lento puede tardar más que la espera de la herramienta: job_output lo ve después
    if (!r.output.includes(`listening on 127.0.0.1:${port}`)) await until(() => m.ports(job).length > 0)
    expect(m.ports(job)).toEqual([`127.0.0.1:${port}`])
    expect(await reachable(`http://127.0.0.1:${port}/`)).toBe(true)
    const out = await reg.run("job_output", { id: "job-1" }, ctxFor(dir, m))
    expect(out.output).toContain(`listening on 127.0.0.1:${port}`)
  })

  test("detects a Bun.serve server too (a child of the job's shell)", async () => {
    const dir = tempDir()
    const port = freePort()
    writeFileSync(join(dir, "srv.ts"), `Bun.serve({ hostname: "127.0.0.1", port: ${port}, fetch: () => new Response("ok") })\n`)
    const m = mgr()
    await reg.run("bash", { command: `echo starting; ${JSON.stringify(process.execPath)} srv.ts`, run_in_background: true }, ctxFor(dir, m))
    const job = m.get("job-1")!
    expect(await until(() => m.ports(job).includes(`127.0.0.1:${port}`))).toBe(true)
    expect(await reachable(`http://127.0.0.1:${port}/`)).toBe(true)
  })

  test("job_output shows the status and only the last lines", async () => {
    const dir = tempDir()
    const m = mgr()
    await reg.run("bash", { command: "for i in $(seq 1 100); do echo line$i; done; sleep 30", run_in_background: true }, ctxFor(dir, m))
    const r = await reg.run("job_output", { id: "job-1", tail_lines: 3 }, ctxFor(dir, m))
    expect(r.ok).toBe(true)
    expect(r.output).toMatch(/^job-1 running \(pid \d+\)/)
    expect(r.output).toEndWith("Last output:\nline98\nline99\nline100")
    expect(r.output).not.toContain("line97")
    const bad = await reg.run("job_output", { id: "job-9" }, ctxFor(dir, m))
    expect(bad).toEqual({ ok: false, output: 'Error: no background job "job-9" (jobs: job-1)' })
    expect((await reg.run("job_output", { id: "job-1" }, ctxFor(dir))).output).toBe("Error: background jobs are not available here")
  })

  test("a job that exits early is reported as exited with its code and output", async () => {
    const dir = tempDir()
    const m = mgr()
    const r = await reg.run("bash", { command: "echo boom >&2; exit 3", run_in_background: true }, ctxFor(dir, m))
    expect(r.ok).toBe(false)
    expect(r.output).toMatch(/^job-1 exited \(pid \d+\) · exit code 3 after \d+s; nothing from it is running · log: /)
    expect(r.output).toContain("Output so far:\nboom")
    expect(m.running()).toBe(0)
  })

  test("job_kill stops the whole job: its children and a grandchild that moved to another process group", async () => {
    const dir = tempDir()
    const m = mgr()
    const port = freePort()
    // un hijo en segundo plano, un nieto que cambia de grupo (setpgid) y un servidor
    const cmd = [
      `(python3 -c 'import os, time; os.setpgid(0, 0); open("gc.pid", "w").write(str(os.getpid())); time.sleep(300)' &)`,
      "sleep 300 & echo $! > child.pid",
      `python3 -m http.server ${port} --bind 127.0.0.1`,
    ].join("; ")
    await reg.run("bash", { command: cmd, run_in_background: true }, ctxFor(dir, m))
    const job = m.get("job-1")!
    expect(await until(() => existsSync(join(dir, "gc.pid")) && existsSync(join(dir, "child.pid")) && m.ports(job).length > 0)).toBe(true)
    const gc = Number(readFileSync(join(dir, "gc.pid"), "utf8"))
    const child = Number(readFileSync(join(dir, "child.pid"), "utf8"))
    expect([pidAlive(gc), pidAlive(child)]).toEqual([true, true])
    const r = await reg.run("job_kill", { id: "job-1" }, ctxFor(dir, m))
    expect(r).toEqual({ ok: true, output: `job-1 stopped (pid ${job.pid}). Port ${port} is no longer listening.` })
    expect(await until(() => !pidAlive(gc) && !pidAlive(child))).toBe(true)
    expect(sessionMembers(job.pid)).toEqual([])
    expect(m.state(job)).toBe("killed")
    expect(await reachable(`http://127.0.0.1:${port}/`)).toBe(false)
    expect((await reg.run("job_kill", { id: "job-1" }, ctxFor(dir, m))).output).toStartWith("job-1 was not running.")
  })

  test("dispose (chimp exit) kills every job and removes the logs", async () => {
    const dir = tempDir()
    const m = mgr()
    await reg.run("bash", { command: "sleep 300 & echo $! > a.pid; sleep 300", run_in_background: true }, ctxFor(dir, m))
    const job = m.get("job-1")!
    expect(await until(() => existsSync(join(dir, "a.pid")))).toBe(true)
    const a = Number(readFileSync(join(dir, "a.pid"), "utf8"))
    m.dispose()
    expect(await until(() => !pidAlive(a) && !pidAlive(job.pid))).toBe(true)
    expect(existsSync(job.logPath)).toBe(false)
    expect(() => m.start({ argv: ["/bin/true"], command: "true", cwd: dir, env: {} })).toThrow("chimp is exiting")
  })

  test("the process exit hook kills the jobs of a chimp that exits (process.exit) without dispose", async () => {
    const dir = tempDir()
    const script = join(dir, "exit.ts")
    const jobsPath = join(import.meta.dir, "..", "src", "tools", "jobs.ts")
    writeFileSync(
      script,
      [
        `import { JobManager } from ${JSON.stringify(jobsPath)}`,
        `const m = new JobManager({ baseDir: ${JSON.stringify(dir)} })`,
        `const j = m.start({ argv: ["/usr/bin/setsid", "/bin/bash", "-c", "--", "sleep 300 & echo $! > ${join(dir, "bg.pid")}; sleep 300"], command: "x", cwd: ${JSON.stringify(dir)}, env: { PATH: "/usr/bin:/bin" } })`,
        `await Bun.write(${JSON.stringify(join(dir, "main.pid"))}, String(j.pid))`,
        `while (!(await Bun.file(${JSON.stringify(join(dir, "bg.pid"))}).exists())) await Bun.sleep(20)`,
        "process.exit(0)",
      ].join("\n"),
    )
    const p = Bun.spawn([process.execPath, script], { cwd: dir, env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: dir }, stdout: "ignore", stderr: "pipe" })
    expect(await p.exited).toBe(0)
    const main = Number(readFileSync(join(dir, "main.pid"), "utf8"))
    const bg = Number(readFileSync(join(dir, "bg.pid"), "utf8"))
    expect(await until(() => !pidAlive(main) && !pidAlive(bg))).toBe(true)
  })

  test("the environment of a job has no keys and no CLOUDFLARE_API_TOKEN", async () => {
    const dir = tempDir()
    const m = mgr()
    process.env.MY_GW_KEY_FOR_JOBS = "gw-secret"
    try {
      const ctx = { ...ctxFor(dir, m), childEnvDeny: ["MY_GW_KEY_FOR_JOBS"] }
      await bash.run({ command: "env > env.txt; sleep 30", run_in_background: true }, ctx, { env: { CLOUDFLARE_API_TOKEN: "FAKE-CF-DNS-TOKEN-for-tests", GROQ_API_KEY: "x", JOB_MARK: "1" } })
      expect(await until(() => existsSync(join(dir, "env.txt")) && readFileSync(join(dir, "env.txt"), "utf8").includes("JOB_MARK"))).toBe(true)
      const env = readFileSync(join(dir, "env.txt"), "utf8")
      expect(env).not.toContain("CLOUDFLARE_API_TOKEN")
      expect(env).not.toContain("GROQ_API_KEY")
      expect(env).not.toContain("gw-secret")
      expect(env).toContain("TERM=dumb")
    } finally {
      delete process.env.MY_GW_KEY_FOR_JOBS
    }
  })

  test("at most `max` live jobs at a time", async () => {
    const dir = tempDir()
    const m = mgr({ max: 2 })
    // los dos lugares se llenan con el administrador: cada bash con run_in_background espera BACKGROUND_WAIT_MS (1,5 s)
    // con un trabajo vivo, y tres seguidos (4,5 s de espera fija) se pasaban del tope de 5 s en una máquina cargada
    for (let i = 0; i < 2; i++) m.start({ argv: ["/usr/bin/setsid", "/bin/sleep", "30"], command: "sleep 30", cwd: dir, env: { PATH: "/usr/bin:/bin" } })
    expect(m.running()).toBe(2)
    // el tercero lo rechaza bash al momento, sin esperar
    const r = await reg.run("bash", { command: "sleep 30", run_in_background: true }, ctxFor(dir, m))
    expect(r).toEqual({ ok: false, output: "Error: too many background jobs (2 running, at most 2); stop one with job_kill first" })
    await m.kill("job-1")
    expect((await reg.run("bash", { command: "sleep 30", run_in_background: true }, ctxFor(dir, m))).output).toStartWith("job-3 running")
  })

  test("the log is capped: only the last bytes stay, with a note about the cut", async () => {
    const dir = tempDir()
    const m = mgr({ logCap: 64 << 10, logKeep: 32 << 10 })
    await reg.run("bash", { command: "for i in $(seq 1 20000); do echo line-$i-xxxxxxxxxxxxxxxxxxxxxxxx; done; echo END; sleep 30", run_in_background: true }, ctxFor(dir, m))
    const job = m.get("job-1")!
    expect(await until(() => readFileSync(job.logPath, "utf8").includes("END"))).toBe(true)
    const text = readFileSync(job.logPath, "utf8")
    expect(text.length).toBeLessThanOrEqual(64 << 10)
    expect(text).toStartWith(LOG_CUT_NOTE)
    expect(text).toEndWith("line-20000-xxxxxxxxxxxxxxxxxxxxxxxx\nEND\n")
    expect(text).not.toContain("line-1-x")
    expect(text.slice(LOG_CUT_NOTE.length)).toMatch(/^line-\d+-x{24}\n/)
  })

  test("an auto-approved read-only command keeps the policy time limit as its lifetime", async () => {
    const dir = tempDir()
    const m = mgr()
    const r = await bash.run({ command: "sleep 30", run_in_background: true }, ctxFor(dir, m), { timeoutMs: 1800 })
    expect(r.output).toContain("It will be stopped after 2 s (auto-approved read-only command).")
    const job = m.get("job-1")!
    expect(await until(() => !m.alive(job), 5000)).toBe(true)
    expect(m.state(job)).toBe("killed")
  })

  test("without a job manager the call fails with a clear error", async () => {
    const r = await reg.run("bash", { command: "sleep 1", run_in_background: true }, ctxFor(tempDir()))
    expect(r).toEqual({ ok: false, output: "Error: background jobs are not available here; run the command without run_in_background" })
  })
})

describe("foreground bash: background processes stopped at the end", () => {
  test("a server started with & is stopped, and the warning says so at the start, with the port", async () => {
    const dir = tempDir()
    const port = freePort()
    const r = await reg.run("bash", { command: `nohup python3 -m http.server ${port} --bind 127.0.0.1 > /dev/null 2>&1 & sleep 1; echo started` }, ctxFor(dir))
    expect(r.output).toStartWith(stoppedWarning([`127.0.0.1:${port}`]))
    expect(r.output).toStartWith("WARNING: the background process(es) you started were stopped when this command finished — nothing started here is still running (e.g. no server is listening).")
    expect(r.output).toContain(`Port ${port} is no longer listening. Use run_in_background: true to keep a server running.`)
    expect(r.output).toEndWith("\n\nstarted")
    expect(await reachable(`http://127.0.0.1:${port}/`)).toBe(false)
  })

  test("a command without background processes has no warning", async () => {
    const r = await reg.run("bash", { command: "echo plain" }, ctxFor(tempDir()))
    expect(r).toEqual({ ok: true, output: "plain" })
  })
})

describe("background jobs: permissions, plan mode, prompt and UI", () => {
  const bashCall = (args: Record<string, unknown>): GuardCall => ({ id: "t1", tool: bash, name: "bash", args, index: 0 })

  test("plan mode denies run_in_background even for a read-only command, allows job_output and denies job_kill", async () => {
    const dir = tempDir()
    const g = new PlanModeGuard({ mode: () => "plan", cwd: dir, project: dir })
    const ro: Decision = { kind: "allow", reason: "read-only command" }
    expect(await g.check(bashCall({ command: "ls" }), ro)).toBeUndefined()
    expect(await g.check(bashCall({ command: "ls", run_in_background: true }), ro)).toEqual({ kind: "deny", output: `Error: ${PLAN_DENIED}.` })
    expect(await g.check(bashCall({ command: "python3 -m http.server 8000", run_in_background: true }), { kind: "ask", rule: "bash:python3" })).toEqual({ kind: "deny", output: `Error: ${PLAN_DENIED}.` })
    expect(await g.check({ id: "t2", tool: jobOutput, name: "job_output", args: { id: "job-1" }, index: 0 }, { kind: "allow", reason: "x" })).toBeUndefined()
    expect(await g.check({ id: "t3", tool: jobKill, name: "job_kill", args: { id: "job-1" }, index: 0 }, { kind: "allow", reason: "x" })).toEqual({ kind: "deny", output: `Error: ${PLAN_DENIED}.` })
  })

  test("run_in_background follows the decision of the command: ask by default, allowed in auto, rails still ask", async () => {
    const dir = tempDir()
    const ask = new PermissionPolicy({ allow: [], deny: [] }, dir, { protectedDirs: [join(dir, ".cfg")] })
    expect((await ask.decide(bash, { command: "python3 -m http.server 8000", run_in_background: true })).kind).toBe("ask")
    const auto = new PermissionPolicy({ allow: [], deny: [], mode: "auto" }, dir, { protectedDirs: [join(dir, ".cfg")] })
    expect(await auto.decide(bash, { command: "python3 -m http.server 8000", run_in_background: true })).toMatchObject({ kind: "allow" })
    expect(await auto.decide(bash, { command: "npm run dev", run_in_background: true })).toMatchObject({ kind: "allow" })
    expect((await auto.decide(bash, { command: "sudo python3 -m http.server 80", run_in_background: true })).kind).toBe("ask")
    const deny = new PermissionPolicy({ allow: [], deny: ["bash:python3"] }, dir, { protectedDirs: [join(dir, ".cfg")] })
    expect((await deny.decide(bash, { command: "python3 -m http.server 8000", run_in_background: true })).kind).toBe("deny")
    // job_output lee; job_kill solo detiene trabajos de chimp: ninguno pregunta
    expect((await ask.decide(jobOutput, { id: "job-1" })).kind).toBe("allow")
    expect((await ask.decide(jobKill, { id: "job-1" })).kind).toBe("allow")
  })

  test("through the ToolRunner: the approved background command runs as a job of the host's manager", async () => {
    const dir = tempDir()
    const m = mgr()
    const config = defaultConfig({ HOME: dir })
    const asks: PermissionRequest[] = []
    const events: AgentEvent[] = []
    let seq = 0
    const runner = new ToolRunner({
      cwd: dir,
      config,
      tools: reg,
      policy: new PermissionPolicy(config.permissions, dir, { protectedDirs: [join(dir, ".config", "chimp")] }),
      ask: async (r) => {
        asks.push(r)
        return "once"
      },
      emit: (e) => events.push(e),
      safeEmit: (e) => events.push(e),
      id: (p) => `${p}${++seq}`,
      interrupted: false,
      signal: new AbortController().signal,
      maxOutputChars: () => 20000,
      jobs: m,
    })
    const call: RunCall = { ok: true, name: "bash", arguments: { command: "sleep 30", run_in_background: true }, raw: "" }
    const res = await runner.run([call, { ok: true, name: "job_output", arguments: { id: "job-1" }, raw: "" }])
    expect(asks.map((a) => a.summary)).toEqual(["[background] sleep 30"])
    expect(res.map((x) => x.status)).toEqual(["ok", "ok"])
    expect(res[0]!.content).toStartWith("job-1 running")
    expect(m.running()).toBe(1)
  })

  test("the prompt line: cloud names job_output, local only run_in_background", () => {
    const local = systemPrompt({ kind: "local", tools: ALL_TOOLS.map((t) => t.spec.name) })
    expect(local).toContain("- Use bash for tests, builds and git (run_in_background: true for servers; check before saying one runs); no interactive commands.")
    expect(local).not.toContain("job_output")
    const cloud = systemPrompt({ kind: "cloud", provider: "p", model: "m", tools: [...ALL_TOOLS, ...JOB_TOOLS].map((t) => t.spec.name) })
    expect(cloud).toContain(
      "- Use bash for tests, builds and git; avoid interactive commands. To keep a server or watcher running, use bash with run_in_background: true; check it with job_output; never claim something is running without checking.",
    )
    // sin job_output (no debería pasar en la nube), la línea no la nombra
    expect(systemPrompt({ kind: "cloud", provider: "p", model: "m", tools: ["bash"] })).toContain("run_in_background: true; never claim something is running without checking.")
  })

  test("the short bash spec keeps run_in_background as one boolean parameter; job tools stay out of the local preamble", () => {
    const short = new ToolRegistry(undefined, { variant: "short" }).specs().find((s) => s.name === "bash")!
    // sin descripción en la corta (la regla del prompt lo explica); la completa (nube) sí la tiene
    expect(short.parameters.properties.run_in_background).toEqual({ type: "boolean" })
    expect(bash.spec.parameters.properties.run_in_background!.description).toContain("job_output")
    const local = new ToolRegistry([...ALL_TOOLS, ...JOB_TOOLS], { variant: "short", cloudOnly: JOB_TOOLS.map((t) => t.spec.name) })
    expect(local.specs().map((s) => s.name)).not.toContain("job_output")
    expect(local.specs("full", { cloud: true }).map((s) => s.name)).toEqual(expect.arrayContaining(["job_output", "job_kill"]))
  })

  test("status row label, UI state and the /jobs command", () => {
    expect([jobsLabel(0), jobsLabel(1), jobsLabel(3)]).toEqual(["", "⚙ 1 job", "⚙ 3 jobs"])
    const s0 = initialState({ cwd: "/x", model: "m", theme: "tokyo-night", think: false, expectedLoadMs: 0 })
    expect(s0.jobs).toBe(0)
    const s1 = reduce(s0, { type: "jobs", running: 2 })
    expect(s1.jobs).toBe(2)
    expect(reduce(s1, { type: "jobs", running: 2 })).toBe(s1)
    expect(COMMANDS.find((c) => c.name === "jobs")).toEqual({ name: "jobs", args: "[kill <id>]", help: "List the background jobs (id, status, uptime, ports, command); kill stops one" })
  })

  test("screenshot can capture the localhost page of a job-started static server (fake capture)", async () => {
    const dir = tempDir()
    writeFileSync(join(dir, "index.html"), "<title>Salchichas</title><h1>dachshunds</h1>")
    const m = mgr()
    const port = freePort()
    await reg.run("bash", { command: `python3 -m http.server ${port} --bind 127.0.0.1`, run_in_background: true }, ctxFor(dir, m))
    const job = m.get("job-1")!
    expect(await until(() => m.ports(job).length > 0)).toBe(true)
    const JPEG_1x1 = new Uint8Array([0xff, 0xd8, 0xff, 0xc0, 0, 17, 8, 0, 1, 0, 1, 3, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1, 0xff, 0xd9])
    const seen: string[] = []
    const tool = makeScreenshotTool({
      browser: async () => ({}) as never,
      level: () => "local",
      imagesDir: join(tempDir(), "img"),
      // la captura falsa pide la página de verdad al servidor del trabajo
      launchCapture: async (_b, o) => {
        const body = await (await fetch(o.url)).text()
        seen.push(`${o.viewport.name} ${body.includes("dachshunds") ? "page" : "no page"}`)
        return { jpeg: JPEG_1x1, report: { title: "Salchichas", consoleErrors: [], failedRequests: [], brokenImages: [], overflowX: false, fontsNotLoaded: [], blockedRemote: [] } }
      },
    })
    const r = await tool.run({ url: `http://127.0.0.1:${port}/` }, ctxFor(dir, m))
    expect(seen).toEqual(["desktop page", "mobile page"])
    expect(r.output).toContain("Title: Salchichas")
    expect(r.parts?.filter((p) => p.type === "image").length).toBe(2)
  })
})
