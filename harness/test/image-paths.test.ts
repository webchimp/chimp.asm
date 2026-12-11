import { describe, expect, test } from "bun:test"
import { pastedImagePaths, splitPasted, toLocalPath } from "../src/input/image-paths"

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
