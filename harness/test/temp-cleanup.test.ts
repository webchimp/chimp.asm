import { describe, expect, test } from "bun:test"
import { readdirSync } from "node:fs"
import { join } from "node:path"
import { tempDir } from "./helpers"

const HARNESS = join(import.meta.dir, "..")

/**
 * Corre test/fixtures/temp-leak.ts con `bun test` desde harness/ (toma bunfig.toml) y un TMPDIR propio. Sin setsid en el
 * PATH no hay proceso de limpieza aparte (test/reap-temp.sh): lo que quede al salir es lo que no borró la propia corrida.
 */
async function runFixture(env: Record<string, string> = {}): Promise<{ code: number; left: string[]; out: string }> {
  const tmp = tempDir("chimp-tmpdir-")
  const p = Bun.spawn([process.execPath, "test", "./test/fixtures/temp-leak.ts"], {
    cwd: HARNESS,
    env: { HOME: process.env.HOME ?? tmp, PATH: "/nonexistent", TMPDIR: tmp, NO_COLOR: "1", ...env },
    stdout: "pipe",
    stderr: "pipe",
  })
  const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()])
  const code = await p.exited
  return { code, left: readdirSync(tmp).sort(), out: out + err }
}

describe("test temporaries", () => {
  test("a bun test run deletes every tempDir() it made when it ends (read-only subfolders too), with no helper process", async () => {
    const r = await runFixture()
    expect([r.code, r.out.includes("1 pass")]).toEqual([0, true])
    expect(r.left).toEqual([])
  })

  test("CHIMP_KEEP_TEMP=1 keeps them (to look at a failure)", async () => {
    const r = await runFixture({ CHIMP_KEEP_TEMP: "1" })
    expect(r.code).toBe(0)
    expect(r.left.filter((n) => n.startsWith("chimp-")).length).toBe(3)
    expect(r.left.some((n) => n.startsWith(".chimp-test-dirs-"))).toBe(false)
  })
})
