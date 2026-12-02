// job_output y job_kill: leer y detener los trabajos en segundo plano (bash con run_in_background; tools/jobs.ts).
// job_output solo lee (el registro privado del trabajo y /proc); job_kill solo detiene trabajos que chimp lanzó en esta
// corrida (por id, nunca un pid cualquiera).
import { jobStatusLine, portsPhrase, type JobManager } from "./jobs"
import { ToolError, type Tool, type ToolContext } from "./types"
import { int, str } from "./util"

const TAIL_DEFAULT = 50
const TAIL_MAX = 500

function manager(ctx: ToolContext): JobManager {
  if (!ctx.jobs) throw new ToolError("background jobs are not available here")
  return ctx.jobs
}

function find(m: JobManager, id: string) {
  const job = m.get(id)
  if (!job) {
    const known = m.list().map((j) => j.id)
    throw new ToolError(`no background job "${id}"${known.length ? ` (jobs: ${known.join(", ")})` : " (no jobs were started)"}`)
  }
  return job
}

export const jobOutput: Tool = {
  spec: {
    name: "job_output",
    description:
      "Show the status of a background job started with bash run_in_background (running or exited, uptime, the TCP ports it listens on) and the last lines of its output.",
    parameters: {
      type: "object",
      properties: {
        id: { type: "string", description: 'The job id, e.g. "job-1".' },
        tail_lines: { type: "integer", description: `How many of the last output lines to show (default ${TAIL_DEFAULT}, max ${TAIL_MAX}).` },
      },
      required: ["id"],
    },
  },
  short: { description: "Status, ports and last output lines of a background job.", params: { id: "Job id (job-1).", tail_lines: "Lines (default 50)." } },
  kind: "read",
  icon: "⚙",
  summary: (a) => str(a, "id"),
  paths: () => [],
  async run(a, ctx) {
    const m = manager(ctx)
    const job = find(m, str(a, "id"))
    const n = Math.min(TAIL_MAX, Math.max(1, int(a, "tail_lines", TAIL_DEFAULT)))
    const tail = m.read(job, { lines: n, from: "tail", maxChars: Math.max(200, ctx.maxOutputChars - 400) })
    return { ok: true, output: `${jobStatusLine(m, job)}\n${tail ? `Last output:\n${tail}` : "No output yet."}` }
  },
}

export const jobKill: Tool = {
  spec: {
    name: "job_kill",
    description: "Stop a background job started with bash run_in_background (its whole process group, children included).",
    parameters: {
      type: "object",
      properties: { id: { type: "string", description: 'The job id, e.g. "job-1".' } },
      required: ["id"],
    },
  },
  short: { description: "Stop a background job and its children.", params: { id: "Job id (job-1)." } },
  kind: "exec",
  icon: "⚙",
  summary: (a) => str(a, "id"),
  paths: () => [],
  async run(a, ctx) {
    const m = manager(ctx)
    const job = find(m, str(a, "id"))
    const r = await m.kill(job.id)
    if (!r || r.was === "not running") return { ok: true, output: `${job.id} was not running. ${jobStatusLine(m, job)}` }
    const still = m.alive(job)
    const ports = r.ports.length ? ` ${portsPhrase(r.ports).replace(/^p/, "P")} no longer listening.` : ""
    return { ok: !still, output: still ? `${job.id} could not be stopped (pid ${job.pid}).` : `${job.id} stopped (pid ${job.pid}).${ports}` }
  },
}

/** Las dos herramientas de los trabajos (el controlador las agrega a las de siempre). */
export const JOB_TOOLS: Tool[] = [jobOutput, jobKill]
