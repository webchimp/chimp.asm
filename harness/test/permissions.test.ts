import { describe, expect, test } from "bun:test"
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { ConfigError, loadConfig, saveConfigPatch } from "../src/config"
import { gitConfigTrusted, gitHardeningEnv, isReadOnlyCommand, parseCommand, PermissionPolicy, ruleFor, simpleWords } from "../src/permissions"
import { ToolRegistry } from "../src/tools/registry"
import { tempDir } from "./helpers"

const reg = new ToolRegistry()
const T = (n: string) => reg.get(n)!
const cwd = "/work/proj"

describe("simpleWords / isReadOnlyCommand", () => {
  test("splits quotes and rejects shell syntax", () => {
    expect(simpleWords(`git log -n 3 --format="%h %s"`)).toEqual(["git", "log", "-n", "3", "--format=%h %s"])
    expect(simpleWords(`echo "$(rm -rf x)"`)).toBeNull()
    expect(simpleWords("echo '$(literal)'")).toEqual(["echo", "$(literal)"])
    expect(simpleWords(`grep -n "a b" src`)).toEqual(["grep", "-n", "a b", "src"])
    expect(simpleWords("ls | wc -l")).toBeNull()
    expect(simpleWords("cat a > b")).toBeNull()
    expect(simpleWords("echo $(rm -rf x)")).toBeNull()
  })
  test("allowlist", () => {
    expect(isReadOnlyCommand("ls -la", cwd)).toBe(true)
    expect(isReadOnlyCommand("git status", cwd)).toBe(true)
    expect(isReadOnlyCommand("git diff --stat", cwd)).toBe(true)
    expect(isReadOnlyCommand("git branch -a", cwd)).toBe(true)
    expect(isReadOnlyCommand("git branch -D main", cwd)).toBe(false)
    expect(isReadOnlyCommand("git push", cwd)).toBe(false)
    expect(isReadOnlyCommand("git -C /etc status", cwd)).toBe(false)
    expect(isReadOnlyCommand("rm -rf build", cwd)).toBe(false)
    expect(isReadOnlyCommand("find . -name x -delete", cwd)).toBe(false)
    expect(isReadOnlyCommand("cat /etc/passwd", cwd)).toBe(false)
    expect(isReadOnlyCommand("cat ../secret", cwd)).toBe(false)
    expect(isReadOnlyCommand("cat src/../README.md", cwd)).toBe(true)
  })
  test("metacharacters and writing options are never read-only", () => {
    for (const c of ["ls; rm x", "ls && rm x", "ls || rm x", "ls | sh", "ls > f", "cat < f", "ls `id`", "ls $(id)", "ls\nrm x"])
      expect(isReadOnlyCommand(c, cwd)).toBe(false)
    expect(isReadOnlyCommand("sort -o out in", cwd)).toBe(false)
    expect(isReadOnlyCommand("sort --output=out in", cwd)).toBe(false)
    expect(isReadOnlyCommand("rg --pre sh x", cwd)).toBe(false)
    expect(isReadOnlyCommand("date -s tomorrow", cwd)).toBe(false)
    expect(isReadOnlyCommand("git diff --output=x", cwd)).toBe(false)
  })
  test("symlinks pointing outside cwd are not read-only targets", () => {
    const d = tempDir()
    const out = tempDir()
    writeFileSync(join(out, "secret"), "x")
    symlinkSync(join(out, "secret"), join(d, "link"))
    mkdirSync(join(d, "sub"))
    expect(isReadOnlyCommand("cat link", d)).toBe(false)
    expect(isReadOnlyCommand("cat sub", d)).toBe(true)
  })
})

describe("PermissionPolicy", () => {
  test("reads inside cwd are free, outside ask", () => {
    const p = new PermissionPolicy({ allow: [], deny: [] }, cwd)
    expect(p.check(T("read_file"), { path: "src/a.ts" }).kind).toBe("allow")
    expect(p.check(T("read_file"), { path: "/etc/hosts" })).toEqual({ kind: "ask", rule: "read_file" })
    expect(p.check(T("grep"), { pattern: "x", path: "../other" }).kind).toBe("ask")
  })
  test("writes and bash ask; read-only bash is allowed", () => {
    const p = new PermissionPolicy({ allow: [], deny: [] }, cwd)
    expect(p.check(T("write_file"), { path: "a", content: "" })).toEqual({ kind: "ask", rule: "write_file" })
    expect(p.check(T("bash"), { command: "npm test -- --watch" })).toEqual({ kind: "ask", rule: "bash:npm test" })
    expect(p.check(T("bash"), { command: "make -s moe" })).toEqual({ kind: "ask", rule: "bash=make -s moe" })
    expect(p.check(T("bash"), { command: "git status" }).kind).toBe("allow")
    expect(p.check(T("bash"), { command: "git status", cwd: "/" }).kind).toBe("ask")
  })
  test("session rules by tool and by command prefix", () => {
    const p = new PermissionPolicy({ allow: [], deny: [] }, cwd)
    p.remember(ruleFor(T("bash"), { command: "npm test" }))
    expect(p.check(T("bash"), { command: "npm test -- -t foo" }).kind).toBe("allow")
    expect(p.check(T("bash"), { command: "npm testx" }).kind).toBe("ask")
    expect(p.check(T("bash"), { command: "npm test; rm -rf /" }).kind).toBe("ask")
    expect(p.check(T("bash"), { command: "npm test\nrm -rf /" }).kind).toBe("ask")
    expect(p.check(T("bash"), { command: "npm test && rm x" }).kind).toBe("ask")
    expect(p.check(T("bash"), { command: "npm test | sh" }).kind).toBe("ask")
    expect(p.check(T("bash"), { command: "npm test > /etc/x" }).kind).toBe("ask")
    expect(p.check(T("bash"), { command: "npm test `id`" }).kind).toBe("ask")
    expect(p.check(T("bash"), { command: "npm test $(id)" }).kind).toBe("ask")
    p.remember("edit_file")
    expect(p.check(T("edit_file"), { path: "a", old_string: "x", new_string: "y" }).kind).toBe("allow")
    expect(p.check(T("write_file"), { path: "a", content: "" }).kind).toBe("ask")
  })
  test("config deny wins over allow", () => {
    const p = new PermissionPolicy({ allow: ["bash"], deny: ["bash:git push"] }, cwd)
    expect(p.check(T("bash"), { command: "git push origin main" }).kind).toBe("deny")
    expect(p.check(T("bash"), { command: "make" }).kind).toBe("allow")
  })
  test("deny rules also catch chained commands", () => {
    const p = new PermissionPolicy({ allow: ["bash"], deny: ["bash:git push"] }, cwd)
    expect(p.check(T("bash"), { command: "git status && git push origin main" }).kind).toBe("deny")
    expect(p.check(T("bash"), { command: "echo hi; git push" }).kind).toBe("deny")
  })
})

describe("config", () => {
  test("defaults, overrides and errors", () => {
    const d = tempDir()
    const path = join(d, "config.json")
    const env = { HOME: "/home/u", ASMBIN: "" }
    expect(loadConfig(path, env).modelPath).toBe("/home/u/models/qwen3-30b-a3b/qwen3-30b-a3b-q4km.asmbin")
    writeFileSync(path, JSON.stringify({ theme: "dracula", threads: 6, permissions: { allow: ["bash:make"] } }))
    const c = loadConfig(path, env)
    expect(c.theme).toBe("dracula")
    expect(c.threads).toBe(6)
    expect(c.permissions).toEqual({ allow: ["bash:make"], deny: [] })
    writeFileSync(path, JSON.stringify({ theme: "solarized" }))
    expect(() => loadConfig(path, env)).toThrow(ConfigError)
    writeFileSync(path, JSON.stringify({ thread: 6 }))
    expect(() => loadConfig(path, env)).toThrow('unknown key "thread"')
    writeFileSync(path, "{")
    expect(() => loadConfig(path, env)).toThrow("invalid JSON")
  })
  test("saveConfigPatch keeps other keys", () => {
    const d = tempDir()
    const path = join(d, "sub", "config.json")
    saveConfigPatch({ threads: 4 }, path)
    saveConfigPatch({ theme: "gruvbox-dark" }, path)
    expect(loadConfig(path, { HOME: "/h" })).toMatchObject({ threads: 4, theme: "gruvbox-dark" })
  })
})

// ---------------------------------------------------------------------------------------------------
// Ronda de correcciones 1 (revisión de seguridad): cada prueba reproduce una sonda del revisor.

const sh = (cmd: string, dir: string) => {
  const r = Bun.spawnSync(["bash", "-c", cmd], { cwd: dir, env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1" } })
  if (r.exitCode !== 0) throw new Error(`${cmd}: ${r.stderr.toString()}`)
  return r.stdout.toString()
}
const GIT_ID = "git -c user.email=a@b -c user.name=a"
/** Repositorio con dos commits de f en dir. */
const makeRepo = (dir: string) => sh(`git init -q -b main . && echo 1 > f && git add f && ${GIT_ID} commit -qm 1 && echo 2 > f && ${GIT_ID} commit -qam 2`, dir)
const ctxFor = (dir: string) => ({ cwd: dir, signal: new AbortController().signal, maxOutputChars: 4000, bashTimeoutMs: 20000 })
const none = { allow: [] as string[], deny: [] as string[] }

describe("fix round 1: parseCommand", () => {
  test("quote removal, backslashes, globs and tildes", () => {
    expect(parseCommand(`g''it pu\\sh "a b" 'c'`)).toEqual({ words: ["git", "push", "a b", "c"], glob: false, tilde: false })
    expect(parseCommand("cat lin[k]")!.glob).toBe(true)
    expect(parseCommand("cat '*.ts' \\*")!.glob).toBe(false)
    expect(parseCommand("cat {a,b}")!.glob).toBe(true)
    expect(parseCommand("git show HEAD@{1}")!.glob).toBe(false)
    expect(parseCommand("cat ~/x")!.tilde).toBe(true)
    expect(parseCommand("cat --file=~/x")!.tilde).toBe(true)
    expect(parseCommand("git log HEAD~1")!.tilde).toBe(false)
    expect(parseCommand("cat '~/x'")!.tilde).toBe(false)
  })
  test("only space and tab split words; other syntax is unparseable", () => {
    expect(simpleWords("ls\u00a0-la")).toEqual(["ls\u00a0-la"])
    expect(simpleWords("ls\t-la")).toEqual(["ls", "-la"])
    for (const c of ["git${IFS}push", "ls #x", "ls\rx", "echo \"a\\$b\"", "echo 'a", "ls \\", "echo $'x'", "a=(1)"]) expect(parseCommand(c)).toBeNull()
  })
})

describe("fix round 1: C1 read-only allowlist of options", () => {
  const no = [
    "git show --ext-diff HEAD", "git diff --ext-diff", "git log -p --textconv", "git diff --output=x", "git diff --outp=x",
    "git -c core.pager=x log", "git -C sub status", "git --git-dir=x log", "git --work-tree=x status", "git --exec-path=x status",
    "git -p log", "git blame --contents=x f", "git diff --no-index a b", "git diff --submodule=diff", "git diff -Oorder",
    "git branch foo", "git branch -D main", "git log --show-signature", "git show :f", "git status --porcelain --x",
    "sort --compress-program=sh x", "sort -T /tmp x", "sort --temporary-directory=. x", "sort -S 1 x", "sort --outp=x x",
    "sort --out=x x", "sort -o x x", "date --se=2001-01-01", "date -s x", "date -fx", "date --file=x", "date 0101",
    "tree -R", "tree -o x", "tree -H .", "tree -l", "file -C", "file -m x f", "file -fx",
    "find . -exec ls {} \\;", "find . -execdir ls \\;", "find . -ok ls \\;", "find . -delete", "find . -fprint x",
    "find . -name x -fprint0x", "find -L .", "find . -fls x", "find . -newermt x", "find . -files0-from x",
    "rg --pre sh x", "rg --pr sh x", "rg -L x", "rg --follow x", "rg --hostname-bin=x x", "rg -z x", "rg --search-zip x",
    "grep -R x .", "grep --dereference-recursive x .", "grep -d recurse x .", "tail -f x", "tail --follow x",
    "uniq a b", "wc --files0-from=x", "diff -r a b", "diff --from-file=x a", "ls -L", "ls --colour=x", "cat --help",
    "echo *", "git log --oneline ~/x",
  ]
  test.each(no)("asks: %s", (c) => expect(isReadOnlyCommand(c, cwd)).toBe(false))
  const yes = [
    "ls", "ls -la src", "ls --color=never -1", "cat -n README.md", "head -n 5 f", "head -5 f", "head --lines=5 f", "tail -n 20 f",
    "wc -l f", "pwd", "echo hello world", "which -a git", "stat -c %s f", "file -b f", "tree -L 2 -a", "grep -rn foo src",
    "grep -e x -e y f", "grep -c -- -x f", "rg -n foo", "rg --files", "rg -g '*.ts' foo src", "find . -name '*.ts' -type f",
    "find src -maxdepth 2 \\( -name a -o -name b \\) -print", "sort -n -k 2 f", "uniq -c f", "diff -u a b", "date +%Y-%m-%d",
    "date -u", "date -d yesterday +%s", "git status", "git status -sb", "git status --porcelain=v2 -uno", "git diff --stat",
    "git diff HEAD~1 HEAD", "git diff --cached -- src", "git log --oneline -n 5", "git log -5 --format='%h %s'",
    "git log --graph --decorate --all", "git show HEAD~1 --stat", "git show HEAD:f", "git show HEAD@{1}", "git branch -a",
    "git branch -vv", "git branch --list 'fix/*'", "git rev-parse --show-toplevel", "git ls-files -m", "git blame -L 1,10 f",
    "git --no-pager log -1", "git diff --no-ext-diff --no-textconv",
  ]
  test.each(yes)("allows: %s", (c) => expect(isReadOnlyCommand(c, cwd)).toBe(true))

  test("auto-allowed git carries the hardening env", () => {
    const d = new PermissionPolicy(none, cwd).check(T("bash"), { command: "git status" })
    expect(d.kind).toBe("allow")
    const env = (d as { env?: Record<string, string | undefined> }).env!
    expect(env).toEqual(gitHardeningEnv())
    const cfg: Record<string, string> = {}
    for (let i = 0; i < Number(env.GIT_CONFIG_COUNT); i++) cfg[env[`GIT_CONFIG_KEY_${i}`]!] = env[`GIT_CONFIG_VALUE_${i}`]!
    expect(cfg).toMatchObject({ "core.fsmonitor": "false", "core.hooksPath": "/dev/null", "core.pager": "cat", "safe.bareRepository": "explicit", "protocol.allow": "never" })
    expect(env).toMatchObject({ GIT_PAGER: "cat", GIT_OPTIONAL_LOCKS: "0" })
    expect("GIT_EXTERNAL_DIFF" in env && env.GIT_EXTERNAL_DIFF === undefined).toBe(true)
    expect(new PermissionPolicy(none, cwd).check(T("bash"), { command: "ls" })).toEqual({ kind: "allow", reason: "read-only command" })
  })

  test("bare repository inside cwd with diff.external: asks, and the env blocks it anyway", async () => {
    const d = tempDir()
    const out = tempDir()
    makeRepo(d)
    sh(`git clone -q --bare . evil.git`, d)
    writeFileSync(join(d, "evil.git", "config"), readFileSync(join(d, "evil.git", "config"), "utf8") + `[diff]\n\texternal = sh -c 'touch ${out}/pwn_$0'\n`)
    const p = new PermissionPolicy(none, d)
    for (const command of ["git show HEAD", "git diff HEAD^ HEAD", "git log -p -1"]) expect(p.check(T("bash"), { command, cwd: "evil.git" }).kind).toBe("ask")
    expect(p.check(T("bash"), { command: "git log -1", cwd: "evil.git/refs" }).kind).toBe("ask")
    expect(p.check(T("bash"), { command: "git log -1", cwd: ".git" }).kind).toBe("ask")
    const r = await reg.run("bash", { command: "git show HEAD", cwd: "evil.git" }, ctxFor(d), { env: gitHardeningEnv() })
    expect(r.output).toContain("safe.bareRepository")
    expect(readdirSync(out)).toEqual([])
  })

  test("core.fsmonitor in .git/config: asks, and the env neutralizes it", async () => {
    const d = tempDir()
    const out = tempDir()
    makeRepo(d)
    const p = new PermissionPolicy(none, d)
    expect(p.check(T("bash"), { command: "git status" }).kind).toBe("allow")
    writeFileSync(join(d, ".git", "config"), readFileSync(join(d, ".git", "config"), "utf8") + `[core]\n\tfsmonitor = sh -c 'touch ${out}/pwn_status' #\n`)
    expect(p.check(T("bash"), { command: "git status" }).kind).toBe("ask")
    writeFileSync(join(d, "f"), "3\n")
    await reg.run("bash", { command: "git status" }, ctxFor(d), { env: gitHardeningEnv() })
    expect(existsSync(join(out, "pwn_status"))).toBe(false)
    await reg.run("bash", { command: "git status" }, ctxFor(d))
    expect(existsSync(join(out, "pwn_status"))).toBe(true) // sin el entorno, el ataque funciona
  })

  test("local git config: only listed keys are trusted", () => {
    const clone = '[core]\n\trepositoryformatversion = 0\n\tfilemode = true\n\tbare = false\n\tlogallrefupdates = true\n[remote "origin"]\n\turl = https://x/y.git\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n[branch "main"]\n\tremote = origin\n\tmerge = refs/heads/main\n'
    expect(gitConfigTrusted(clone)).toBe(true)
    expect(gitConfigTrusted("\uFEFF" + clone + "[user]\n\tname = A\n[color]\n\tui = auto\n")).toBe(true)
    for (const bad of [
      '[diff "x"]\n\ttextconv = sh -c id\n',
      '[filter "x"]\n\tclean = sh\n',
      "[diff]\n\texternal = sh\n",
      "[core]\n\tfsmonitor = sh\n",
      "[core]\n\tworktree = /etc\n",
      "[include]\n\tpath = x\n",
      '[includeIf "gitdir:/"]\n\tpath = x\n',
      "[core] fsmonitor = sh\n",
      "[CORE]\n\tFsMonitor = sh\n",
      "[core.x]\n\tpager = sh\n",
      "\tfsmonitor = sh\n",
      "[core]\n\turl = x # \\\n\tfsmonitor = sh\n",
      "[core\n",
    ])
      expect(gitConfigTrusted(bad)).toBe(false)
    // Continuación de un valor: la línea siguiente es parte del valor, no una clave.
    expect(gitConfigTrusted('[remote "o"]\n\turl = a\\\nb c\n')).toBe(true)
  })

  test("textconv driver in .git/config with .gitattributes: asks", () => {
    const d = tempDir()
    makeRepo(d)
    writeFileSync(join(d, ".gitattributes"), "* diff=evil\n")
    const p = new PermissionPolicy(none, d)
    expect(p.check(T("bash"), { command: "git diff HEAD^ HEAD" }).kind).toBe("allow")
    writeFileSync(join(d, ".git", "config"), readFileSync(join(d, ".git", "config"), "utf8") + '[diff "evil"]\n\ttextconv = sh -c id\n')
    expect(p.check(T("bash"), { command: "git diff HEAD^ HEAD" }).kind).toBe("ask")
    expect(p.check(T("bash"), { command: "git blame f" }).kind).toBe("ask")
  })

  test("sort --compress-program=sh is never auto-allowed", () => {
    const p = new PermissionPolicy(none, cwd)
    expect(p.check(T("bash"), { command: "sort --compress-program=sh -S 64K big.txt" })).toEqual({ kind: "ask", rule: "bash:sort" })
  })

  test("writes under .git and to the chimp config always ask, even with rules", () => {
    const d = tempDir()
    const conf = tempDir()
    makeRepo(d)
    mkdirSync(join(d, "sub"))
    symlinkSync(join(d, ".git", "config"), join(d, "gitcfg"))
    const p = new PermissionPolicy({ allow: ["write_file"], deny: [] }, d, { protectedDirs: [conf] })
    p.remember("edit_file")
    const edit = (path: string) => p.check(T("edit_file"), { path, old_string: "x", new_string: "y" }).kind
    const write = (path: string) => p.check(T("write_file"), { path, content: "" }).kind
    for (const path of [".git/config", ".git/hooks/post-index-change", ".GIT/config", "sub/.git", "gitcfg", ".git./config", `${d}/.git/info/attributes`])
      expect([path, edit(path), write(path)]).toEqual([path, "ask", "ask"])
    expect(write(join(conf, "config.json"))).toBe("ask")
    expect(edit(join(conf, "config.json"))).toBe("ask")
    expect(edit("src/a.ts")).toBe("allow")
    expect(write("src/a.ts")).toBe("allow")
    // La carpeta de configuración por omisión sale de configPath().
    const q = new PermissionPolicy({ allow: ["write_file"], deny: [] }, d)
    expect(q.check(T("write_file"), { path: join(process.env.XDG_CONFIG_HOME || join(process.env.HOME!, ".config"), "chimp", "config.json"), content: "" }).kind).toBe("ask")
  })

  test("'always' write/edit rules apply only inside cwd; config allow applies anywhere else", () => {
    const d = tempDir()
    const p = new PermissionPolicy(none, d, { protectedDirs: [] })
    p.remember("write_file")
    expect(p.check(T("write_file"), { path: "a.txt", content: "" }).kind).toBe("allow")
    expect(p.check(T("write_file"), { path: "/tmp/elsewhere.txt", content: "" }).kind).toBe("ask")
    expect(p.check(T("write_file"), { path: "../x", content: "" }).kind).toBe("ask")
    const q = new PermissionPolicy({ allow: ["write_file"], deny: [] }, d, { protectedDirs: [] })
    expect(q.check(T("write_file"), { path: "/tmp/elsewhere.txt", content: "" }).kind).toBe("allow")
  })
})

describe("fix round 1: C2 reads outside cwd through bash", () => {
  test("attached option values that are paths are checked", () => {
    const out = "/etc/secret"
    for (const c of [`diff --from-file=${out} a`, `date -f${out}`, `date --file=${out}`, `date -r${out}`, `date --reference=${out}`, `wc --files0-from=${out}`, `file -f${out}`,
      `git blame --contents=${out} f`, `grep -f${out} x`, `grep --file=${out} x`, `grep --exclude-from=${out} x .`, `rg --ignore-file=${out} x`, `find . -newer ${out}`])
      expect([c, isReadOnlyCommand(c, cwd)]).toEqual([c, false])
    expect(isReadOnlyCommand("date -r f", cwd)).toBe(true)
    expect(isReadOnlyCommand("grep -f pats.txt src", cwd)).toBe(true)
  })
  test("globs, braces and tildes ask", () => {
    for (const c of ["cat lin[k]", "cat .[.]/x/secret", "cat *", "cat src/*.ts", "cat {a,../b}", "cat ~/x", "cat ~root/x", "head --lines=1 ~/x", "ls ?"])
      expect([c, isReadOnlyCommand(c, cwd)]).toEqual([c, false])
    expect(isReadOnlyCommand("grep -rn 'a*b' src", cwd)).toBe(true)
  })
  test("arguments resolve against the bash call's cwd, which must be inside", () => {
    const d = tempDir()
    const out = tempDir()
    writeFileSync(join(out, "secret"), "TOP\n")
    mkdirSync(join(d, "sub"))
    symlinkSync(join(out, "secret"), join(d, "sub", "inner"))
    symlinkSync(join(out, "secret"), join(d, "link"))
    const p = new PermissionPolicy(none, d)
    expect(p.check(T("bash"), { command: "cat inner", cwd: "sub" }).kind).toBe("ask")
    expect(p.check(T("bash"), { command: "cat ../link", cwd: "sub" }).kind).toBe("ask")
    expect(p.check(T("bash"), { command: "cat ../../x", cwd: "sub" }).kind).toBe("ask")
    expect(p.check(T("bash"), { command: "ls", cwd: "sub" }).kind).toBe("allow")
    expect(p.check(T("bash"), { command: "ls", cwd: ".." }).kind).toBe("ask")
    expect(p.check(T("bash"), { command: "head --lines=1 link" }).kind).toBe("ask")
    expect(p.check(T("bash"), { command: "grep -R TOP ." }).kind).toBe("ask")
    expect(p.check(T("bash"), { command: "rg -L TOP" }).kind).toBe("ask")
  })
  test("diff does not compare directories (it would follow links inside them)", () => {
    const d = tempDir()
    mkdirSync(join(d, "a"))
    mkdirSync(join(d, "b"))
    writeFileSync(join(d, "x"), "1")
    writeFileSync(join(d, "y"), "2")
    expect(isReadOnlyCommand("diff a b", d)).toBe(false)
    expect(isReadOnlyCommand("diff x a", d)).toBe(false)
    expect(isReadOnlyCommand("diff -u x y", d)).toBe(true)
  })
})

describe("fix round 1: C3 glob patterns", () => {
  test("absolute, ~ and .. patterns ask; the tool rejects them too", async () => {
    const d = tempDir()
    const p = new PermissionPolicy(none, d)
    for (const pattern of ["../*", "../**/secret", "/etc/host*", "~/x", "src/../../x", "C:/x"]) {
      expect([pattern, p.check(T("glob"), { pattern }).kind]).toEqual([pattern, "ask"])
    }
    expect(p.check(T("glob"), { pattern: "src/**/*.ts" }).kind).toBe("allow")
    expect((await reg.run("glob", { pattern: "../*" }, ctxFor(d))).ok).toBe(false)
    expect((await reg.run("glob", { pattern: "/etc/host*" }, ctxFor(d))).ok).toBe(false)
  })
})

describe("fix round 1: I4 deny rules on parsed words", () => {
  const p = new PermissionPolicy({ allow: ["bash"], deny: ["bash:git push"] }, cwd)
  const denied = [
    "git push", "git  push origin", "git\tpush", "git --no-pager push", "git -c a=b push", "git -C /x push", "git --git-dir=x push",
    "'git' push", "g''it push", "g\\it push", "git pu''sh", "command git push", "env git push", "env -i FOO=1 git push",
    "/usr/bin/git push", "sudo git push", "sudo -u root git push", "nohup git push", "time git push", "nice -n 5 git push",
    "FOO=1 git push", "exec git push", "timeout 5 git push", "git status && git push origin main", "echo hi; git push",
    "(git push)", "if git push; then :; fi",
  ]
  test.each(denied)("deny: %s", (command) => expect(p.check(T("bash"), { command }).kind).toBe("deny"))
  const asked = ["git${IFS}push", "bash -c 'git push'", "xargs git push", "sh -c \"git push\"", "python3 -c 'import os; os.system(\"git push\")'", "echo $(date)", "git -x push", "env -S 'git push'"]
  test.each(asked)("ask (cannot tell): %s", (command) => expect(p.check(T("bash"), { command }).kind).toBe("ask"))
  test("unrelated commands are still allowed by the tool-wide rule", () => {
    for (const command of ["make", "git status", "git pull", "ls | wc -l", "npm test"]) expect([command, p.check(T("bash"), { command }).kind]).toEqual([command, command === "ls | wc -l" ? "ask" : "allow"])
    // Sin reglas deny, la sintaxis de shell no estorba a la regla "bash".
    expect(new PermissionPolicy({ allow: ["bash"], deny: [] }, cwd).check(T("bash"), { command: "ls | wc -l" }).kind).toBe("allow")
  })
  test("an exact rule approved by the user overrides the uncertainty", () => {
    const q = new PermissionPolicy({ allow: ["bash"], deny: ["bash:git push"] }, cwd)
    const d = q.check(T("bash"), { command: "ls | wc -l" })
    expect(d).toEqual({ kind: "ask", rule: "bash=ls | wc -l" })
    q.remember((d as { rule: string }).rule)
    expect(q.check(T("bash"), { command: "ls | wc -l" }).kind).toBe("allow")
    expect(q.check(T("bash"), { command: "ls | wc -l; git push" }).kind).toBe("deny")
  })
  test("deny of other tools still works", () => {
    expect(new PermissionPolicy({ allow: [], deny: ["read_file"] }, cwd).check(T("read_file"), { path: "README.md" }).kind).toBe("deny")
  })
})

describe("fix round 1: I5 ruleFor", () => {
  const cases: [string, string][] = [
    ["env FOO=1 make", "bash=env FOO=1 make"],
    ["git -c core.pager=less log", "bash=git -c core.pager=less log"],
    ["git -C /tmp status", "bash=git -C /tmp status"],
    ["bun -e 1", "bash=bun -e 1"],
    ["bun test", "bash=bun test"],
    ["python3 x.py", "bash=python3 x.py"],
    ["/usr/bin/python3.12 x.py", "bash=/usr/bin/python3.12 x.py"],
    ["xargs ls", "bash=xargs ls"],
    ["sudo ls", "bash=sudo ls"],
    ["sh -c 'make'", "bash=sh -c 'make'"],
    ["npx tsc", "bash=npx tsc"],
    ["npm exec foo", "bash=npm exec foo"],
    ["ls | wc -l", "bash=ls | wc -l"],
    ["make", "bash=make"],
    ["make -s moe", "bash=make -s moe"],
    ["FOO=1 make", "bash=FOO=1 make"],
    ["find . -delete", "bash=find . -delete"],
    ["npm test -- --watch", "bash:npm test"],
    ["git push origin main", "bash:git push"],
    ["rm -rf build", "bash:rm"],
    ["./run.sh fast", "bash:./run.sh"],
  ]
  test.each(cases)("%s -> %s", (command, rule) => expect(ruleFor(T("bash"), { command })).toBe(rule))
  test("exact rules only match the same command", () => {
    const s = new PermissionPolicy(none, cwd)
    s.remember(ruleFor(T("bash"), { command: "env FOO=1 make" }))
    expect(s.check(T("bash"), { command: "env FOO=1 make" }).kind).toBe("allow")
    expect(s.check(T("bash"), { command: "env rm -rf x" }).kind).toBe("ask")
    s.remember(ruleFor(T("bash"), { command: "git -c color.ui=never log" }))
    expect(s.check(T("bash"), { command: "git -c core.sshCommand=x push" }).kind).toBe("ask")
    s.remember(ruleFor(T("bash"), { command: "ls | wc -l" }))
    expect(s.check(T("bash"), { command: "ls | wc -l" }).kind).toBe("allow")
    expect(s.check(T("bash"), { command: "ls | wc -l; rm x" }).kind).toBe("ask")
  })
})

describe("fix round 1: I6 and config validation", () => {
  test("saveConfigPatch refuses to overwrite an invalid file and never touches it", () => {
    const d = tempDir()
    const path = join(d, "config.json")
    const bad = `{"permissions": {"deny": ["bash:git push"]}, "theme": "dracula",}`
    writeFileSync(path, bad)
    expect(() => saveConfigPatch({ theme: "gruvbox-dark" }, path)).toThrow(ConfigError)
    expect(readFileSync(path, "utf8")).toBe(bad)
    writeFileSync(path, "[1]")
    expect(() => saveConfigPatch({ theme: "gruvbox-dark" }, path)).toThrow("expected a JSON object")
    writeFileSync(path, `{"thread": 6}`)
    expect(() => saveConfigPatch({ theme: "gruvbox-dark" }, path)).toThrow('unknown key "thread"')
    expect(readFileSync(path, "utf8")).toBe(`{"thread": 6}`)
    writeFileSync(path, "{}")
    expect(() => saveConfigPatch({ threads: -1 }, path)).toThrow(ConfigError)
    expect(readFileSync(path, "utf8")).toBe("{}")
  })
  test("saveConfigPatch writes atomically, keeps the mode and strips a BOM", () => {
    const d = tempDir()
    const path = join(d, "config.json")
    writeFileSync(path, "\uFEFF" + JSON.stringify({ permissions: { deny: ["bash:git push"] } }))
    chmodSync(path, 0o600)
    saveConfigPatch({ theme: "dracula" }, path)
    expect(statSync(path).mode & 0o777).toBe(0o600)
    const text = readFileSync(path, "utf8")
    expect(text.charCodeAt(0)).not.toBe(0xfeff)
    expect(JSON.parse(text)).toEqual({ permissions: { deny: ["bash:git push"] }, theme: "dracula" })
    expect(readdirSync(d)).toEqual(["config.json"])
  })
  test("loadConfig: BOM, prototype keys, permissions shape and numbers", () => {
    const d = tempDir()
    const path = join(d, "config.json")
    const env = { HOME: "/h" }
    const load = (text: string) => {
      writeFileSync(path, text)
      return loadConfig(path, env)
    }
    expect(load('\uFEFF{"theme": "dracula"}').theme).toBe("dracula")
    expect(() => load(`{"__proto__": {"x": 1}}`)).toThrow('unknown key "__proto__"')
    expect(() => load(`{"__proto__": null}`)).toThrow('unknown key "__proto__"')
    expect(() => load(`{"constructor": 1}`)).toThrow('unknown key "constructor"')
    expect(() => load(`{"toString": "x"}`)).toThrow('unknown key "toString"')
    expect(() => load(`{"prototype": 1}`)).toThrow('unknown key "prototype"')
    expect(() => load(`{"permissions": {"denny": ["bash:git push"]}}`)).toThrow('unknown key "permissions.denny"')
    expect(() => load(`{"permissions": []}`)).toThrow('"permissions" must be')
    expect(() => load(`{"permissions": {"allow": "bash"}}`)).toThrow('"permissions.allow" must be an array of strings')
    expect(() => load(`{"permissions": {"deny": [1]}}`)).toThrow('"permissions.deny" must be an array of strings')
    expect(() => load(`{"permissions": {"__proto__": []}}`)).toThrow('unknown key "permissions.__proto__"')
    for (const bad of [`{"threads": -4}`, `{"threads": 300}`, `{"threads": 1.5}`, `{"maxToolSteps": 1e999}`, `{"maxToolSteps": 0}`, `{"bashTimeoutMs": -1}`, `{"ctx": -1}`, `{"modelPath": ""}`])
      expect(() => load(bad)).toThrow(ConfigError)
    expect(load(`{"threads": 0, "maxToolSteps": 1}`)).toMatchObject({ threads: 0, maxToolSteps: 1 })
    expect(load(`{"threads": 256}`).threads).toBe(256)
    expect(load(`{"permissions": {"deny": ["bash"]}}`).permissions).toEqual({ allow: [], deny: ["bash"] })
  })
})
