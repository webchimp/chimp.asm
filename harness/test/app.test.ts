import { describe, expect, test } from "bun:test"
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { helpText, matchCommands, parseCommand } from "../src/app/commands"
import { itemsFromMessages } from "../src/app/history"
import { expandMentions, FileIndex, mentionQuery, rankPaths, replaceMention } from "../src/app/mentions"
import { tempDir } from "./helpers"

describe("commands", () => {
  test("match and parse", () => {
    expect(matchCommands("th").map((c) => c.name)).toEqual(["think", "theme"])
    expect(matchCommands("").length).toBe(10)
    expect(parseCommand("/theme dracula")).toEqual({ name: "theme", arg: "dracula" })
    expect(parseCommand("/Resume  ")).toEqual({ name: "resume", arg: "" })
    expect(parseCommand("hello /x")).toBeNull()
    expect(helpText()).toContain("/resume [id]")
  })
})

describe("mentions", () => {
  test("query, ranking and replacement", () => {
    expect(mentionQuery("look at @src/ma")).toBe("src/ma")
    expect(mentionQuery("mail me@x.com")).toBeNull()
    expect(mentionQuery("@")).toBe("")
    const files = ["docs/main.md", "src/main.tsx", "src/app/main-menu.ts", "README.md"]
    expect(rankPaths(files, "main")).toEqual(["docs/main.md", "src/main.tsx", "src/app/main-menu.ts"])
    expect(replaceMention("see @src/ma", "src/main.tsx")).toBe("see @src/main.tsx ")
  })
  test("fuzzy: subsequence matches rank after substring matches", () => {
    const files = ["src/app/controller.ts", "src/ctl.ts", "x/c-t-l.txt"]
    expect(rankPaths(files, "ctl")).toEqual(["src/ctl.ts", "x/c-t-l.txt", "src/app/controller.ts"])
    expect(rankPaths(files, "zzz")).toEqual([])
  })
  test("file index skips .git and node_modules; mentions attach file contents", async () => {
    const d = tempDir()
    mkdirSync(join(d, ".git"))
    mkdirSync(join(d, "node_modules", "x"), { recursive: true })
    writeFileSync(join(d, ".git", "HEAD"), "x")
    writeFileSync(join(d, "node_modules", "x", "i.js"), "x")
    writeFileSync(join(d, "a.txt"), "AAA\n")
    expect(await new FileIndex(d).all()).toEqual(["a.txt"])
    const msg = expandMentions("explain @a.txt and @missing.txt", d)
    expect(msg).toBe('explain @a.txt and @missing.txt\n\nAttached files:\n<file path="a.txt">\nAAA\n\n</file>')
    expect(expandMentions("no mentions", d)).toBe("no mentions")
  })
  test("mentions refuse outside cwd, ~, binaries, directories, and cut big files", () => {
    const root = tempDir()
    const d = join(root, "proj")
    mkdirSync(join(d, "sub"), { recursive: true })
    writeFileSync(join(root, "secret.txt"), "SECRET")
    writeFileSync(join(d, "bin.dat"), Buffer.from([1, 2, 0, 3]))
    writeFileSync(join(d, "big.txt"), "y".repeat(100_000))
    writeFileSync(join(d, "ok.txt"), "fine")
    const t = "@../secret.txt @" + join(root, "secret.txt") + " @~/x @bin.dat @sub @ok.txt"
    expect(expandMentions(t, d)).toBe(`${t}\n\nAttached files:\n<file path="ok.txt">\nfine\n</file>`)
    const big = expandMentions("@big.txt", d)
    expect(big).toContain("[file cut")
    expect(big.length).toBeLessThan(41_000 + 200)
    try {
      symlinkSync(join(root, "secret.txt"), join(d, "link.txt"))
      symlinkSync(join(d, "ok.txt"), join(d, "inlink.txt"))
      expect(expandMentions("@link.txt", d)).toBe("@link.txt")
      expect(expandMentions("@inlink.txt", d)).toContain("fine")
    } catch {
      // sin permiso para enlaces simbólicos
    }
  })
  test.skipIf(process.platform === "win32")("a FIFO mention does not block", () => {
    const d = tempDir()
    const p = Bun.spawnSync(["mkfifo", join(d, "pipe")])
    if (p.exitCode !== 0) return
    expect(expandMentions("@pipe", d)).toBe("@pipe")
  })
})

describe("history", () => {
  test("messages become transcript items with tool names", () => {
    const items = itemsFromMessages([
      { role: "system", content: "s" },
      { role: "user", content: "q" },
      { role: "assistant", content: "", reasoning: "r", toolCalls: [{ name: "read_file", arguments: { path: "a.txt" } }] },
      { role: "tool", content: "     1\tA" },
      { role: "assistant", content: "done", reasoning: "" },
    ])
    expect(items.map((i) => i.kind)).toEqual(["user", "assistant", "tool", "assistant"])
    expect(items[2]).toMatchObject({ name: "read_file", summary: "a.txt", status: "ok" })
    expect(new Set(items.map((i) => i.id)).size).toBe(4)
  })
  test("tool statuses from error text, invalid calls and bash summaries", () => {
    const items = itemsFromMessages([
      {
        role: "assistant",
        content: "",
        toolCalls: [
          { name: "bash", arguments: { command: "ls" }, rawArguments: '{"command": "ls"}' },
          { name: "", arguments: "", invalidRaw: "{oops" },
          { name: "write_file", arguments: { path: "x" } },
          { name: "read_file", arguments: { path: "y" } },
        ],
      },
      { role: "tool", content: "Error: exit 1" },
      { role: "tool", content: "Error: call is not valid JSON" },
      { role: "tool", content: "Error: the user denied this tool call. Do not retry it; ask the user how to continue." },
      { role: "tool", content: "Error: interrupted by the user before this call ran." },
    ])
    const tools = items.filter((i) => i.kind === "tool")
    expect(tools.map((t) => (t as { status: string }).status)).toEqual(["error", "error", "denied", "skipped"])
    expect(tools[0]).toMatchObject({ name: "bash", summary: "ls" })
    expect(tools[1]).toMatchObject({ name: "invalid" })
  })
})
