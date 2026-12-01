import { describe, expect, test } from "bun:test"
import { existsSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import type { AgentEvent, PermissionReply, PermissionRequest } from "../src/agent/events"
import { defaultConfig } from "../src/config"
import { CANCELLED_NOTE, DENIED_SKIP_NOTE, GUARD_RULE_PREFIX, SKIPPED_NOTE, ToolRunner, type ToolGuard } from "../src/core/tool-runner"
import * as agentMod from "../src/agent/agent"
import { SensitiveReadGuard } from "../src/control/sensitive"
import { AUTO_ALLOW_TIMEOUT_MS, PermissionPolicy, type Decision } from "../src/permissions"
import type { RunCall } from "../src/providers/types"
import { ToolRegistry } from "../src/tools/registry"
import type { RunOptions } from "../src/tools/types"
import { tempDir } from "./helpers"

function rig(answer: (r: PermissionRequest) => PermissionReply = () => "once") {
  const dir = tempDir()
  writeFileSync(join(dir, "a.txt"), "hello\n")
  const config = defaultConfig({ HOME: dir })
  const events: AgentEvent[] = []
  const asks: PermissionRequest[] = []
  let seq = 0
  const abort = new AbortController()
  const host = {
    cwd: dir,
    config,
    tools: new ToolRegistry(),
    policy: new PermissionPolicy(config.permissions, dir, { protectedDirs: [join(dir, ".config", "chimp")] }),
    ask: async (r: PermissionRequest) => {
      asks.push(r)
      return answer(r)
    },
    emit: (e: AgentEvent) => events.push(e),
    safeEmit: (e: AgentEvent) => events.push(e),
    id: (p: string) => `${p}${++seq}`,
    interrupted: false,
    signal: abort.signal,
    maxOutputChars: () => config.toolOutputMaxChars,
  }
  return { dir, host, events, asks, runner: new ToolRunner(host) }
}
const call = (name: string, args: Record<string, unknown>, callId?: string): RunCall => ({ ok: true, name, arguments: args, raw: "", ...(callId ? { callId } : {}) })

describe("ToolRunner", () => {
  test("notes are re-exported by the agent module", () => {
    expect(agentMod.SKIPPED_NOTE).toBe(SKIPPED_NOTE)
    expect(agentMod.DENIED_SKIP_NOTE).toBe(DENIED_SKIP_NOTE)
    expect(agentMod.CANCELLED_NOTE).toBe(CANCELLED_NOTE)
  })

  test("a read inside the folder runs without asking and keeps the call id", async () => {
    const r = rig()
    const res = await r.runner.run([call("read_file", { path: "a.txt" }, "call_7")])
    expect(res).toMatchObject([{ status: "ok", ran: true, callId: "call_7", name: "read_file" }])
    expect(res[0]!.content).toContain("hello")
    expect(r.asks).toEqual([])
    // "status" (tool) va antes de "tool-status" (running), como en el agente de antes
    expect(r.events.map((e) => e.type)).toEqual(["tool-start", "status", "tool-status", "tool-end"])
  })

  test("a denied write skips the rest of the reply", async () => {
    const r = rig(() => "deny")
    const res = await r.runner.run([call("write_file", { path: "b.txt", content: "x" }), call("read_file", { path: "a.txt" })])
    expect(res.map((x) => x.status)).toEqual(["denied", "skipped"])
    expect(res[1]!.content).toBe(DENIED_SKIP_NOTE)
  })

  test("guards: check can deny or skip without asking; afterRun appends; afterBatch sees all results", async () => {
    const r = rig()
    const seen: string[] = []
    const g: ToolGuard = {
      name: "test",
      check: async (c) => (c.name === "write_file" ? { kind: "deny", output: "Error: plan mode: not allowed." } : c.name === "glob" ? { kind: "skip", output: "repeated" } : undefined),
      afterRun: async (c) => (c.name === "read_file" ? "[hook test]\nok" : undefined),
      afterBatch: async (_calls, results) => {
        seen.push(...results.map((x) => x.status))
      },
    }
    r.runner.guards.push(g)
    const res = await r.runner.run([call("read_file", { path: "a.txt" }), call("write_file", { path: "b.txt", content: "x" }), call("glob", { pattern: "*" })])
    expect(res.map((x) => x.status)).toEqual(["ok", "denied", "skipped"])
    expect(res[0]!.content.endsWith("\n\n[hook test]\nok")).toBe(true)
    expect(res[1]!.content).toBe("Error: plan mode: not allowed.")
    expect(r.asks).toEqual([])
    expect(seen).toEqual(["ok", "denied", "skipped"])
  })

  test("guards: ask turns an allowed read into a dialog with a note; beforeRun can abort", async () => {
    const r = rig()
    r.runner.guards.push({ name: "sensitive", check: async (c) => (c.name === "read_file" ? { kind: "ask", note: "the content goes to nvidia", rule: "read_file=a.txt" } : undefined) })
    r.runner.guards.push({ name: "backup", beforeRun: async (c) => (c.name === "read_file" ? { kind: "abort", output: "Error: no backup." } : undefined) })
    const res = await r.runner.run([call("read_file", { path: "a.txt" })])
    expect(r.asks.length).toBe(1)
    expect(r.asks[0]!.note).toBe("the content goes to nvidia")
    expect(r.asks[0]!.rule).toBe("read_file=a.txt")
    expect(res).toMatchObject([{ status: "error", ran: false, content: "Error: no backup." }])
  })

  test("cancelled dialog skips the rest", async () => {
    const r = rig(() => "cancelled")
    const res = await r.runner.run([call("bash", { command: "touch z" }), call("read_file", { path: "a.txt" })])
    expect(res.map((x) => x.content)).toEqual([CANCELLED_NOTE, CANCELLED_NOTE])
  })

  test("a guard's own dialog in beforeRun answers like the permission dialog: deny, cancelled and Esc", async () => {
    const outcome = async (v: Awaited<ReturnType<NonNullable<ToolGuard["beforeRun"]>>>) => {
      const r = rig()
      let first = true
      r.runner.guards.push({ name: "backup", beforeRun: async () => (first ? ((first = false), v) : undefined) })
      return (await r.runner.run([call("read_file", { path: "a.txt" }), call("read_file", { path: "a.txt" })])).map((x) => [x.status, x.ran, x.content.slice(0, 40)])
    }
    expect(await outcome({ kind: "deny", output: "Error: not run: no backup." })).toEqual([
      ["denied", false, "Error: not run: no backup."],
      ["skipped", false, DENIED_SKIP_NOTE.slice(0, 40)],
    ])
    expect(await outcome({ kind: "cancelled" })).toEqual([
      ["skipped", false, CANCELLED_NOTE.slice(0, 40)],
      ["skipped", false, CANCELLED_NOTE.slice(0, 40)],
    ])
    const esc = await outcome({ kind: "skip" })
    expect(esc[0]).toEqual(["skipped", false, SKIPPED_NOTE.slice(0, 40)])
    // un Esc de la guardia solo omite su llamada (el Esc del usuario ya omite las demás por `interrupted`)
    expect(esc[1]!.slice(0, 2)).toEqual(["ok", true])
  })
})

describe("ToolRunner guards that fail or misbehave", () => {
  test("a throwing afterBatch keeps every result and its real status, with a note; later guards still run", async () => {
    const r = rig()
    const seen: string[] = []
    r.runner.guards.push({
      name: "boom",
      afterBatch: async (_calls, results) => {
        results[1]!.content = "garbage"
        results.pop()
        throw new Error("kaboom")
      },
    })
    r.runner.guards.push({ name: "after", afterBatch: async (_c, results) => void seen.push(...results.map((x) => x.status)) })
    const res = await r.runner.run([call("read_file", { path: "a.txt" }, "c1"), call("read_file", { path: "a.txt" }, "c2")])
    expect(res).toMatchObject([
      { status: "ok", ran: true, callId: "c1", name: "read_file" },
      { status: "ok", ran: true, callId: "c2", name: "read_file" },
    ])
    for (const x of res) {
      expect(x.content).toContain("hello")
      expect(x.content.endsWith("\n\n[guard boom failed: kaboom]")).toBe(true)
    }
    expect(seen).toEqual(["ok", "ok"])
  })

  test("afterBatch only changes content: statuses stay real and added text has no NUL", async () => {
    const r = rig()
    r.runner.guards.push({
      name: "verify",
      afterBatch: async (_calls, results) => {
        results[0]!.content += "\n\nchecks failed\u0000here"
        results[0]!.status = "error"
        results[0]!.ran = false
      },
    })
    const res = await r.runner.run([call("read_file", { path: "a.txt" })])
    expect(res).toMatchObject([{ status: "ok", ran: true }])
    expect(res[0]!.content).toContain("checks failed")
    expect(res[0]!.content.includes("\u0000")).toBe(false)
  })

  test("a throwing afterRun keeps the real output, ok and display, with a note", async () => {
    const r = rig()
    r.runner.guards.push({
      name: "bad",
      afterRun: async (_c, out) => {
        out.ok = false
        out.output = "replaced"
        throw new Error("nope")
      },
    })
    r.runner.guards.push({ name: "good", afterRun: async () => "[hook good]" })
    const res = await r.runner.run([call("read_file", { path: "a.txt" })])
    expect(res).toMatchObject([{ status: "ok", ran: true }])
    expect(res[0]!.content).toContain("hello")
    expect(res[0]!.content).not.toContain("replaced")
    expect(res[0]!.content.endsWith("\n\n[guard bad failed: nope]\n\n[hook good]")).toBe(true)
    const end = r.events.find((e) => e.type === "tool-end")
    expect(end).toMatchObject({ ok: true })
  })

  test("an Esc while beforeRun waits: the call does not run", async () => {
    const r = rig()
    r.runner.guards.push({
      name: "slow",
      beforeRun: async () => {
        r.host.interrupted = true
      },
    })
    const res = await r.runner.run([call("write_file", { path: "b.txt", content: "x" })])
    expect(res).toMatchObject([{ status: "skipped", ran: false, content: SKIPPED_NOTE }])
    expect(existsSync(join(r.dir, "b.txt"))).toBe(false)
  })

  test("a guard that turns allow into ask keeps the original run options for the approved run", async () => {
    const r = rig()
    const allow: Decision = { kind: "allow", reason: "read-only command", env: { PATH: "/usr/bin" }, timeoutMs: AUTO_ALLOW_TIMEOUT_MS }
    r.host.policy.decide = async () => allow
    const opts: (RunOptions | undefined)[] = []
    const run = r.host.tools.run.bind(r.host.tools)
    r.host.tools.run = (name, args, ctx, o) => {
      opts.push(o)
      return run(name, args, ctx, o)
    }
    r.runner.guards.push({ name: "sensitive", check: async () => ({ kind: "ask", note: "goes to the cloud", rule: "read_file=a.txt" }) })
    const res = await r.runner.run([call("read_file", { path: "a.txt" })])
    expect(r.asks.length).toBe(1)
    expect(res).toMatchObject([{ status: "ok" }])
    expect(opts).toEqual([{ env: { PATH: "/usr/bin" }, timeoutMs: AUTO_ALLOW_TIMEOUT_MS }])
  })

  test("I1: in the cloud an auto-allowed `cat .env` or `grep -r` asks with the sensitive guard's note (command preview); locally it just runs", async () => {
    const r = rig(() => "deny")
    writeFileSync(join(r.dir, ".env"), "DB_PASSWORD=hunter2hunter2\n")
    const allow: Decision = { kind: "allow", reason: "read-only command", env: { PATH: "/usr/bin:/bin" }, timeoutMs: AUTO_ALLOW_TIMEOUT_MS }
    r.host.policy.decide = async () => allow
    let target: string | null = "openrouter · m"
    r.runner.guards.push(new SensitiveReadGuard({ cwd: r.dir, target: () => target }))
    let res = await r.runner.run([call("bash", { command: "cat .env" })])
    expect(r.asks.length).toBe(1)
    expect(r.asks[0]!.preview).toMatchObject({ kind: "command", command: "cat .env" })
    expect(r.asks[0]!.note).toBe(".env looks like a sensitive file: its content would be sent to openrouter · m")
    expect(res[0]!.status).toBe("denied")
    expect(res[0]!.content).not.toContain("hunter2")
    await r.runner.run([call("bash", { command: "grep -r PASSWORD ." })])
    expect(r.asks.length).toBe(2)
    expect(r.asks[1]!.note).toContain("may send sensitive files such as .env to openrouter · m")
    // un archivo común no pregunta
    res = await r.runner.run([call("bash", { command: "cat a.txt" })])
    expect(r.asks.length).toBe(2)
    expect(res[0]!.content).toContain("hello")
    // con el motor local, igual que antes
    target = null
    res = await r.runner.run([call("bash", { command: "cat .env" })])
    expect(r.asks.length).toBe(2)
    expect(res[0]!.content).toContain("hunter2hunter2")
  })

  test("a guard rule answered for the session is namespaced and never widens the policy", async () => {
    const r = rig(() => "session")
    r.runner.guards.push({ name: "sensitive", check: async (c) => (c.name === "read_file" ? { kind: "ask", note: "n", rule: "write_file" } : undefined) })
    await r.runner.run([call("read_file", { path: "a.txt" })])
    expect(r.asks.map((a) => a.rule)).toEqual(["write_file"])
    expect([...r.host.policy.sessionRules]).toEqual([GUARD_RULE_PREFIX + "write_file"])
    // la misma guardia ya no pregunta; una escritura sigue preguntando (la regla de la guardia no la permite)
    await r.runner.run([call("read_file", { path: "a.txt" })])
    expect(r.asks.length).toBe(1)
    await r.runner.run([call("write_file", { path: "b.txt", content: "x" })])
    expect(r.asks.length).toBe(2)
    expect(r.asks[1]!.rule).toBe("write_file")
  })
})
