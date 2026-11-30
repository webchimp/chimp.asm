import { describe, expect, test } from "bun:test"
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import type { AgentEvent, PermissionReply, PermissionRequest } from "../src/agent/events"
import { defaultConfig } from "../src/config"
import { CANCELLED_NOTE, DENIED_SKIP_NOTE, SKIPPED_NOTE, ToolRunner, type ToolGuard } from "../src/core/tool-runner"
import * as agentMod from "../src/agent/agent"
import { PermissionPolicy } from "../src/permissions"
import type { RunCall } from "../src/providers/types"
import { ToolRegistry } from "../src/tools/registry"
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
})
