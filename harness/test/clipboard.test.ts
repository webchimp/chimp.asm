import { describe, expect, test } from "bun:test"
import { copyText, defaultClipboardDeps, isWsl, readClipboardImage, readClipboardText, runWithTimeout, utf16leWithBom, type ClipboardDeps } from "../src/clipboard"

type Call = { argv: string[]; stdin: Uint8Array | null; timeoutMs: number; env: Record<string, string> }
function fakeDeps(o: { wsl?: boolean; result?: { code: number; stdout: Uint8Array } | null; exe?: (n: string) => string | null } = {}) {
  const calls: Call[] = []
  const deps: ClipboardDeps = {
    wsl: o.wsl ?? true,
    exe: o.exe ?? ((n) => (n === "clip" ? "/mnt/c/Windows/System32/clip.exe" : "/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe")),
    env: { PATH: "/usr/bin:/bin", WSL_INTEROP: "/run/WSL/1_interop" },
    run: async (argv, x) => {
      calls.push({ argv, ...x })
      return o.result === undefined ? { code: 0, stdout: new Uint8Array() } : o.result
    },
  }
  return { deps, calls }
}

describe("clipboard", () => {
  test("isWsl: WSL_DISTRO_NAME or the WSLInterop binfmt entry", () => {
    expect(isWsl({ WSL_DISTRO_NAME: "Ubuntu" }, () => false)).toBe(true)
    expect(isWsl({}, (p) => p === "/proc/sys/fs/binfmt_misc/WSLInterop")).toBe(true)
    expect(isWsl({}, () => false)).toBe(false)
  })
  test("utf16leWithBom: BOM FF FE then UTF-16LE (accents survive clip.exe)", () => {
    expect([...utf16leWithBom("é")]).toEqual([0xff, 0xfe, 0xe9, 0x00])
  })
  test("copyText in WSL: OSC 52 and clip.exe with UTF-16LE, explicit env, 5 s limit", async () => {
    const { deps, calls } = fakeDeps()
    const osc: string[] = []
    expect(await copyText("hola ñ", { osc52: (t) => (osc.push(t), true), deps })).toBe(true)
    expect(osc).toEqual(["hola ñ"])
    expect(calls).toHaveLength(1)
    expect(calls[0]!.argv).toEqual(["/mnt/c/Windows/System32/clip.exe"])
    expect([...calls[0]!.stdin!]).toEqual([...utf16leWithBom("hola ñ")])
    expect(calls[0]!.timeoutMs).toBe(5000)
    expect(calls[0]!.env).toEqual(deps.env)
  })
  test("copyText outside WSL: only OSC 52; empty text copies nothing; a failing clip.exe still counts OSC 52", async () => {
    const off = fakeDeps({ wsl: false })
    expect(await copyText("x", { osc52: () => true, deps: off.deps })).toBe(true)
    expect(off.calls).toHaveLength(0)
    const any = fakeDeps()
    expect(await copyText("", { osc52: () => true, deps: any.deps })).toBe(false)
    expect(any.calls).toHaveLength(0)
    const bad = fakeDeps({ result: null })
    expect(await copyText("x", { osc52: () => true, deps: bad.deps })).toBe(true)
    expect(await copyText("x", { osc52: () => false, deps: bad.deps })).toBe(false)
  })
  test("readClipboardText: powershell Get-Clipboard -Raw as UTF-8, CRLF -> LF; null outside WSL, on failure or empty", async () => {
    const ok = fakeDeps({ result: { code: 0, stdout: new TextEncoder().encode("línea 1\r\nlínea 2") } })
    expect(await readClipboardText(ok.deps)).toBe("línea 1\nlínea 2")
    const argv = ok.calls[0]!.argv
    expect(argv[0]).toEndWith("powershell.exe")
    expect(argv).toContain("-NoProfile")
    expect(argv.at(-1)).toContain("Get-Clipboard -Raw")
    expect(argv.at(-1)).toContain("UTF8")
    expect(await readClipboardText(fakeDeps({ wsl: false }).deps)).toBeNull()
    expect(await readClipboardText(fakeDeps({ result: { code: 1, stdout: new Uint8Array() } }).deps)).toBeNull()
    expect(await readClipboardText(fakeDeps({ result: { code: 0, stdout: new Uint8Array() } }).deps)).toBeNull()
    expect(await readClipboardText(fakeDeps({ exe: () => null }).deps)).toBeNull()
  })
  test("readClipboardImage: base64 PNG from powershell -STA; exit 3 (no image) -> null", async () => {
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4])
    const ok = fakeDeps({ result: { code: 0, stdout: new TextEncoder().encode(Buffer.from(png).toString("base64") + "\r\n") } })
    expect([...(await readClipboardImage(ok.deps))!]).toEqual([...png])
    expect(ok.calls[0]!.argv).toContain("-STA")
    expect(await readClipboardImage(fakeDeps({ result: { code: 3, stdout: new Uint8Array() } }).deps)).toBeNull()
    expect(await readClipboardImage(fakeDeps({ result: { code: 0, stdout: new TextEncoder().encode("not base64!") } }).deps)).toBeNull()
  })
  test("readClipboardImage: base64 length not a multiple of 4, wrong signature or over 20 MB -> null", async () => {
    const b64 = (u: Uint8Array) => Buffer.from(u).toString("base64")
    const say = (s: string) => fakeDeps({ result: { code: 0, stdout: new TextEncoder().encode(s) } }).deps
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4])
    expect(await readClipboardImage(say(b64(png).slice(0, -1)))).toBeNull()
    expect(await readClipboardImage(say(b64(new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4]))))).toBeNull()
    const big = new Uint8Array(20 * 1024 * 1024 + 1)
    big.set([0x89, 0x50, 0x4e, 0x47])
    expect(await readClipboardImage(say(b64(big)))).toBeNull()
  })
  test("readClipboardText: only CRLF becomes LF, a lone CR stays", async () => {
    const r = fakeDeps({ result: { code: 0, stdout: new TextEncoder().encode("a\r\nb\rc") } })
    expect(await readClipboardText(r.deps)).toBe("a\nb\rc")
  })
  test("copyText: a runner that throws still returns the OSC 52 result", async () => {
    const { deps } = fakeDeps()
    deps.run = async () => {
      throw new Error("boom")
    }
    expect(await copyText("x", { osc52: () => true, deps })).toBe(true)
    expect(await copyText("x", { osc52: () => false, deps })).toBe(false)
    const t = fakeDeps()
    t.deps.exe = () => {
      throw new Error("boom")
    }
    expect(await copyText("x", { osc52: () => true, deps: t.deps })).toBe(true)
  })
  test("utf16leWithBom: a non-BMP character is a surrogate pair", () => {
    expect([...utf16leWithBom("😀")]).toEqual([0xff, 0xfe, 0x3d, 0xd8, 0x00, 0xde])
  })
  test("defaultClipboardDeps().env: only PATH plus WSL_INTEROP/WSL_DISTRO_NAME, never keys or WSLENV", () => {
    const keep = { i: process.env.WSL_INTEROP, k: process.env.GROQ_API_KEY, w: process.env.WSLENV }
    try {
      process.env.WSL_INTEROP = "/run/WSL/1_interop"
      process.env.GROQ_API_KEY = "gsk_fake"
      process.env.WSLENV = "FOO/p"
      const env = defaultClipboardDeps().env
      expect(env.PATH).toBe("/usr/bin:/bin")
      expect(env.WSL_INTEROP).toBe("/run/WSL/1_interop")
      expect(env.GROQ_API_KEY).toBeUndefined()
      expect(env.WSLENV).toBeUndefined()
      for (const k of Object.keys(env)) expect(["PATH", "WSL_INTEROP", "WSL_DISTRO_NAME"]).toContain(k)
    } finally {
      for (const [n, v] of [["WSL_INTEROP", keep.i], ["GROQ_API_KEY", keep.k], ["WSLENV", keep.w]] as const) {
        if (v === undefined) delete process.env[n]
        else process.env[n] = v
      }
    }
  })
})

describe.skipIf(process.platform === "win32")("runWithTimeout (real processes)", () => {
  const env = { PATH: "/usr/bin:/bin" }
  test("a hung child is killed at the limit and resolves null quickly", async () => {
    const t0 = Date.now()
    expect(await runWithTimeout(["/bin/sh", "-c", "sleep 5"], { stdin: null, timeoutMs: 200, env })).toBeNull()
    expect(Date.now() - t0).toBeLessThan(1500)
  })
  test("a child that holds the pipe open after the shell dies still times out", async () => {
    const t0 = Date.now()
    expect(await runWithTimeout(["/bin/sh", "-c", "sleep 5 & wait"], { stdin: null, timeoutMs: 200, env })).toBeNull()
    expect(Date.now() - t0).toBeLessThan(1500)
  })
  test("stdout and exit code come back", async () => {
    const r = await runWithTimeout(["/bin/sh", "-c", "printf hi"], { stdin: null, timeoutMs: 5000, env })
    expect(r?.code).toBe(0)
    expect(new TextDecoder().decode(r!.stdout)).toBe("hi")
  })
  test("a nonexistent binary -> null", async () => {
    expect(await runWithTimeout(["/nonexistent/chimp-nope"], { stdin: null, timeoutMs: 1000, env })).toBeNull()
  })
  test("stdin bytes reach the child", async () => {
    const r = await runWithTimeout(["/bin/cat"], { stdin: new TextEncoder().encode("ping"), timeoutMs: 5000, env })
    expect(new TextDecoder().decode(r!.stdout)).toBe("ping")
  })
})

describe.skipIf(process.env.CHIMP_CLIPBOARD_LIVE !== "1")("clipboard (live, WSL)", () => {
  test("clip.exe then Get-Clipboard round-trips accents and newlines", async () => {
    const d = defaultClipboardDeps()
    expect(d.wsl).toBe(true)
    const text = `chimp ñandú ${Date.now()}\nsegunda línea`
    expect(await copyText(text, { deps: d })).toBe(true)
    expect(await readClipboardText(d)).toBe(text)
  }, 20_000)
})
