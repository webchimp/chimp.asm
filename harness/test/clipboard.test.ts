import { describe, expect, test } from "bun:test"
import { copyText, defaultClipboardDeps, isWsl, readClipboardImage, readClipboardText, utf16leWithBom, type ClipboardDeps } from "../src/clipboard"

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
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3])
    const ok = fakeDeps({ result: { code: 0, stdout: new TextEncoder().encode(Buffer.from(png).toString("base64") + "\r\n") } })
    expect([...(await readClipboardImage(ok.deps))!]).toEqual([...png])
    expect(ok.calls[0]!.argv).toContain("-STA")
    expect(await readClipboardImage(fakeDeps({ result: { code: 3, stdout: new Uint8Array() } }).deps)).toBeNull()
    expect(await readClipboardImage(fakeDeps({ result: { code: 0, stdout: new TextEncoder().encode("not base64!") } }).deps)).toBeNull()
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
