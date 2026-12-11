import { describe, expect, test } from "bun:test"
import { defaultPathEnv, pastedImagePaths, splitPasted, toLocalPath } from "../src/input/image-paths"

const env = { distro: "Ubuntu", home: "/home/u" }

describe("pasted image paths", () => {
  test("splitPasted: spaces separate, quotes group", () => {
    expect(splitPasted(`"C:\\My Shots\\a.png" C:\\b.jpg  '/tmp/c d.webp'`)).toEqual(["C:\\My Shots\\a.png", "C:\\b.jpg", "/tmp/c d.webp"])
    expect(splitPasted("   ")).toEqual([])
  })
  test("toLocalPath: Windows drive, UNC of this distro, Linux, ~ and file://", () => {
    expect(toLocalPath("C:\\Users\\x\\Pictures\\a.png", env)).toBe("/mnt/c/Users/x/Pictures/a.png")
    expect(toLocalPath("d:/work/b.PNG", env)).toBe("/mnt/d/work/b.PNG")
    expect(toLocalPath("\\\\wsl.localhost\\Ubuntu\\home\\u\\c.png", env)).toBe("/home/u/c.png")
    expect(toLocalPath("\\\\wsl$\\ubuntu\\tmp\\d.png", env)).toBe("/tmp/d.png")
    expect(toLocalPath("\\\\wsl.localhost\\Debian\\tmp\\d.png", env)).toBeNull()
    expect(toLocalPath("/mnt/c/x.png", env)).toBe("/mnt/c/x.png")
    expect(toLocalPath("~/shots/e.png", env)).toBe("/home/u/shots/e.png")
    expect(toLocalPath("file:///C:/Users/x/f%20g.png", env)).toBe("/mnt/c/Users/x/f g.png")
    expect(toLocalPath("file:///home/u/h.png", env)).toBe("/home/u/h.png")
    expect(toLocalPath("relative/a.png", env)).toBeNull()
  })
  test("toLocalPath uses wslpath for drive paths when given", () => {
    expect(toLocalPath("C:\\a.png", { ...env, wslpath: (w) => (w === "C:\\a.png" ? "/c/a.png" : null) })).toBe("/c/a.png")
    expect(toLocalPath("C:\\a.png", { ...env, wslpath: () => null })).toBe("/mnt/c/a.png")
  })
  test("pastedImagePaths: all tokens must be image paths", () => {
    expect(pastedImagePaths(`"C:\\My Shots\\a.png" /tmp/b.JPG`, env)).toEqual(["/mnt/c/My Shots/a.png", "/tmp/b.JPG"])
    expect(pastedImagePaths("C:\\a.png and more text", env)).toBeNull()
    expect(pastedImagePaths("/tmp/a.gif", env)).toBeNull()
    expect(pastedImagePaths("hello", env)).toBeNull()
    expect(pastedImagePaths("", env)).toBeNull()
  })
})

describe("pasted image paths: review fixes", () => {
  test("wslpath solo corre para fichas de imagen", () => {
    const calls: string[] = []
    const spy = { ...env, wslpath: (w: string) => (calls.push(w), null) }
    expect(pastedImagePaths("C:\\logs\\x.log C:\\a.png", spy)).toBeNull()
    expect(calls).toEqual([])
    expect(pastedImagePaths("C:\\a.png D:\\b.png", spy)).toEqual(["/mnt/c/a.png", "/mnt/d/b.png"])
    expect(calls).toEqual(["C:\\a.png", "D:\\b.png"])
  })
  test("file:// con host", () => {
    expect(toLocalPath("file://localhost/C:/x.png", env)).toBe("/mnt/c/x.png")
    expect(toLocalPath("file://localhost/home/u/x.png", env)).toBe("/home/u/x.png")
    expect(toLocalPath("file://server/share/a.png", env)).toBeNull()
    expect(toLocalPath("file://wsl.localhost/Ubuntu/home/u/a.png", env)).toBe("/home/u/a.png")
    expect(toLocalPath("file://wsl$/ubuntu/tmp/a.png", env)).toBe("/tmp/a.png")
    expect(toLocalPath("file://wsl.localhost/Debian/home/u/a.png", env)).toBeNull()
  })
  test("UNC de WSL con diagonales normales", () => {
    expect(toLocalPath("//wsl.localhost/Ubuntu/home/u/a.png", env)).toBe("/home/u/a.png")
    expect(toLocalPath("//wsl$/Ubuntu/tmp/a.png", env)).toBe("/tmp/a.png")
    expect(toLocalPath("//wsl.localhost/Debian/tmp/a.png", env)).toBeNull()
    expect(toLocalPath("//server/share/a.png", env)).toBeNull()
  })
  test("formas de lo pegado", () => {
    expect(pastedImagePaths("C:\\a.png\r\nD:\\b.jpg\r\n", env)).toEqual(["/mnt/c/a.png", "/mnt/d/b.jpg"])
    expect(pastedImagePaths("/tmp/a.png\n/tmp/b.png\n", env)).toEqual(["/tmp/a.png", "/tmp/b.png"])
    expect(pastedImagePaths(`"C:\\O'Brien\\a.png"`, env)).toEqual(["/mnt/c/O'Brien/a.png"])
    expect(pastedImagePaths("C:\\My Shots\\a.png", env)).toBeNull()
    expect(pastedImagePaths(`""`, env)).toBeNull()
    expect(toLocalPath("D:\\work\\a.png", env)).toBe("/mnt/d/work/a.png")
    expect(toLocalPath("C:foo.png", env)).toBeNull()
  })
  test("wslpath con ruta relativa o basura cae a la conversion directa", () => {
    expect(toLocalPath("C:\\a.png", { ...env, wslpath: () => "relative/a.png" })).toBe("/mnt/c/a.png")
  })
  test("defaultPathEnv toma distro y home del entorno", () => {
    const e = defaultPathEnv()
    expect(e.distro).toBe(process.env.WSL_DISTRO_NAME)
    expect(e.home).toBe(process.env.HOME)
    expect(["function", "undefined"]).toContain(typeof e.wslpath)
  })
})
