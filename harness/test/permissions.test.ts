import { describe, expect, test } from "bun:test"
import { appendFileSync, chmodSync, existsSync, linkSync, mkdirSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { ConfigError, loadConfig, saveConfigPatch, validRule } from "../src/config"
import {
  gitConfigFileTrusted,
  gitConfigKeysTrusted,
  gitHardeningEnv,
  gitRepoTrusted,
  hasDotDot,
  isReadOnlyCommand,
  parseCommand,
  PermissionPolicy,
  readOnlyCheck,
  ruleFor,
  runOptionsFor,
  simpleWords,
  type Decision,
} from "../src/permissions"
import { ToolRegistry } from "../src/tools/registry"
import { tempDir } from "./helpers"

const reg = new ToolRegistry()
const T = (n: string) => reg.get(n)!
const cwd = "/work/proj"
/** Parte síncrona de la revisión de solo lectura (opciones, rutas, ".."); git además necesita un repositorio confiable. */
const ro = (c: string, dir = cwd) => readOnlyCheck(c, dir).ok

/**
 * Toda decisión que auto-permite un git debe traer el entorno de endurecimiento completo (I7). Las pruebas
 * llaman a esto en cada "allow" de git.
 */
function expectHardenedGit(d: Decision): void {
  expect(d.kind).toBe("allow")
  if (d.kind !== "allow") return
  expect(d.env).toEqual(gitHardeningEnv())
  expect((d as { hardenedGit?: boolean }).hardenedGit).toBe(true)
  expect(runOptionsFor(d)).toEqual({ env: gitHardeningEnv() })
}

describe("simpleWords / readOnlyCheck", () => {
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
    expect(ro("ls -la")).toBe(true)
    expect(ro("git status")).toBe(true)
    expect(ro("git diff --stat")).toBe(true)
    expect(ro("git branch -a")).toBe(true)
    expect(ro("git branch -D main")).toBe(false)
    expect(ro("git push")).toBe(false)
    expect(ro("git -C /etc status")).toBe(false)
    expect(ro("rm -rf build")).toBe(false)
    expect(ro("find . -name x -delete")).toBe(false)
    expect(ro("cat /etc/passwd")).toBe(false)
    expect(ro("cat ../secret")).toBe(false)
    // N4: ningún componente ".." en un comando auto-permitido, aunque léxicamente quede dentro.
    expect(ro("cat src/../README.md")).toBe(false)
    expect(readOnlyCheck("git status", cwd)).toEqual({ ok: true, git: true })
    expect(readOnlyCheck("ls", cwd)).toEqual({ ok: true, git: false })
  })
  test("metacharacters and writing options are never read-only", () => {
    for (const c of ["ls; rm x", "ls && rm x", "ls || rm x", "ls | sh", "ls > f", "cat < f", "ls `id`", "ls $(id)", "ls\nrm x"]) expect(ro(c)).toBe(false)
    expect(ro("sort -o out in")).toBe(false)
    expect(ro("sort --output=out in")).toBe(false)
    expect(ro("rg --pre sh x")).toBe(false)
    expect(ro("date -s tomorrow")).toBe(false)
    expect(ro("git diff --output=x")).toBe(false)
  })
  test("symlinks pointing outside cwd are not read-only targets", () => {
    const d = tempDir()
    const out = tempDir()
    writeFileSync(join(out, "secret"), "x")
    symlinkSync(join(out, "secret"), join(d, "link"))
    mkdirSync(join(d, "sub"))
    expect(ro("cat link", d)).toBe(false)
    expect(ro("cat sub", d)).toBe(true)
  })
})

describe("PermissionPolicy", () => {
  test("reads inside cwd are free, outside ask", () => {
    const p = new PermissionPolicy({ allow: [], deny: [] }, cwd)
    expect(p.check(T("read_file"), { path: "src/a.ts" }).kind).toBe("allow")
    expect(p.check(T("read_file"), { path: "/etc/hosts" })).toEqual({ kind: "ask", rule: "read_file" })
    expect(p.check(T("grep"), { pattern: "x", path: "../other" }).kind).toBe("ask")
  })
  test("writes and bash ask; read-only bash is allowed", async () => {
    const p = new PermissionPolicy({ allow: [], deny: [] }, cwd)
    expect(p.check(T("write_file"), { path: "a", content: "" })).toEqual({ kind: "ask", rule: "write_file" })
    expect(p.check(T("bash"), { command: "npm test -- --watch" })).toEqual({ kind: "ask", rule: "bash:npm test" })
    expect(p.check(T("bash"), { command: "make -s moe" })).toEqual({ kind: "ask", rule: "bash=make -s moe" })
    expect(p.check(T("bash"), { command: "ls -la" }).kind).toBe("allow")
    expect(await p.decide(T("bash"), { command: "ls -la" })).toEqual({ kind: "allow", reason: "read-only command" })
    expect(p.check(T("bash"), { command: "ls", cwd: "/" }).kind).toBe("ask")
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
/** Escribe `text` en un archivo temporal y pregunta a git si sus claves son confiables. */
const configTextTrusted = async (text: string) => {
  const f = join(tempDir(), "config")
  writeFileSync(f, text)
  return gitConfigFileTrusted(f)
}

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
  test.each(no)("asks: %s", (c) => expect(ro(c)).toBe(false))
  const yes = [
    "ls", "ls -la src", "ls --color=never -1", "cat -n README.md", "head -n 5 f", "head -5 f", "head --lines=5 f", "tail -n 20 f",
    "wc -l f", "pwd", "echo hello world", "which -a git", "stat -c %s f", "file -b f", "grep -rn foo src",
    "grep -e x -e y f", "grep -c -- -x f", "rg -n foo", "rg --files", "rg -g '*.ts' foo src", "find . -name '*.ts' -type f",
    "find src -maxdepth 2 \\( -name a -o -name b \\) -print", "sort -n -k 2 f", "uniq -c f", "diff -u a b", "date +%Y-%m-%d",
    "date -u", "date -d yesterday +%s", "git status", "git status -sb", "git status --porcelain=v2 -uno", "git diff --stat",
    "git diff HEAD~1 HEAD", "git diff --cached -- src", "git log --oneline -n5", "git log -5 --format='%h %s'",
    "git log --graph --decorate --all", "git show HEAD~1 --stat", "git show HEAD:f", "git show HEAD@{1}", "git branch -a",
    "git branch -vv", "git branch --list 'fix/*'", "git rev-parse --show-toplevel", "git ls-files -m", "git blame -L1,10 f",
    "git --no-pager log -1", "git diff --no-ext-diff --no-textconv",
  ]
  test.each(yes)("allows: %s", (c) => expect(ro(c)).toBe(true))

  test("auto-allowed git carries the hardening env", async () => {
    const d = tempDir()
    makeRepo(d)
    const dec = await new PermissionPolicy(none, d).decide(T("bash"), { command: "git status" })
    expectHardenedGit(dec)
    const env = (dec as { env: Record<string, string | undefined> }).env
    const cfg: Record<string, string> = {}
    for (let i = 0; i < Number(env.GIT_CONFIG_COUNT); i++) cfg[env[`GIT_CONFIG_KEY_${i}`]!] = env[`GIT_CONFIG_VALUE_${i}`]!
    expect(cfg).toMatchObject({ "core.fsmonitor": "false", "core.hooksPath": "/dev/null", "core.pager": "cat", "safe.bareRepository": "explicit", "protocol.allow": "never", "diff.ignoreSubmodules": "all" })
    expect(env).toMatchObject({ GIT_PAGER: "cat", GIT_OPTIONAL_LOCKS: "0" })
    for (const k of ["GIT_EXTERNAL_DIFF", "GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY", "GIT_COMMON_DIR"]) expect(k in env && env[k] === undefined).toBe(true)
    expect(await new PermissionPolicy(none, d).decide(T("bash"), { command: "ls" })).toEqual({ kind: "allow", reason: "read-only command" })
  })

  test("bare repository inside cwd with diff.external: asks, and the env blocks it anyway", async () => {
    const d = tempDir()
    const out = tempDir()
    makeRepo(d)
    sh(`git clone -q --bare . evil.git`, d)
    writeFileSync(join(d, "evil.git", "config"), readFileSync(join(d, "evil.git", "config"), "utf8") + `[diff]\n\texternal = sh -c 'touch ${out}/pwn_$0'\n`)
    const p = new PermissionPolicy(none, d)
    for (const command of ["git show HEAD", "git diff HEAD^ HEAD", "git log -p -1"]) expect((await p.decide(T("bash"), { command, cwd: "evil.git" })).kind).toBe("ask")
    expect((await p.decide(T("bash"), { command: "git log -1", cwd: "evil.git/refs" })).kind).toBe("ask")
    expect((await p.decide(T("bash"), { command: "git log -1", cwd: ".git" })).kind).toBe("ask")
    const r = await reg.run("bash", { command: "git show HEAD", cwd: "evil.git" }, ctxFor(d), { env: gitHardeningEnv() })
    expect(r.output).toContain("safe.bareRepository")
    expect(readdirSync(out)).toEqual([])
  })

  test("core.fsmonitor in .git/config: asks, and the env neutralizes it", async () => {
    const d = tempDir()
    const out = tempDir()
    makeRepo(d)
    const p = new PermissionPolicy(none, d)
    expectHardenedGit(await p.decide(T("bash"), { command: "git status" }))
    writeFileSync(join(d, ".git", "config"), readFileSync(join(d, ".git", "config"), "utf8") + `[core]\n\tfsmonitor = sh -c 'touch ${out}/pwn_status' #\n`)
    expect((await p.decide(T("bash"), { command: "git status" })).kind).toBe("ask")
    writeFileSync(join(d, "f"), "3\n")
    await reg.run("bash", { command: "git status" }, ctxFor(d), { env: gitHardeningEnv() })
    expect(existsSync(join(out, "pwn_status"))).toBe(false)
    await reg.run("bash", { command: "git status" }, ctxFor(d))
    expect(existsSync(join(out, "pwn_status"))).toBe(true) // sin el entorno, el ataque funciona
  })

  test("local git config: only listed keys are trusted (keys read by git itself)", async () => {
    const clone = '[core]\n\trepositoryformatversion = 0\n\tfilemode = true\n\tbare = false\n\tlogallrefupdates = true\n[remote "origin"]\n\turl = https://x/y.git\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n[branch "main"]\n\tremote = origin\n\tmerge = refs/heads/main\n'
    expect(await configTextTrusted(clone)).toBe(true)
    expect(await configTextTrusted(clone + "[user]\n\tname = A\n[color]\n\tui = auto\n")).toBe(true)
    expect(await configTextTrusted("")).toBe(true)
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
      "[core]\n\turl = x # \\\n\tfsmonitor = sh\n",
      "[core\n",
      '[submodule "s"]\n\turl = x\n',
      "[alias]\n\tst = !sh\n",
      '[remote "o"]\n\tuploadpack = sh\n',
    ])
      expect([bad, await configTextTrusted(bad)]).toEqual([bad, false])
    // Continuación de un valor: la línea siguiente es parte del valor, no una clave.
    expect(await configTextTrusted('[remote "o"]\n\turl = a\\\nb c\n')).toBe(true)
  })

  test("textconv driver in .git/config with .gitattributes: asks", async () => {
    const d = tempDir()
    makeRepo(d)
    writeFileSync(join(d, ".gitattributes"), "* diff=evil\n")
    const p = new PermissionPolicy(none, d)
    expectHardenedGit(await p.decide(T("bash"), { command: "git diff HEAD^ HEAD" }))
    writeFileSync(join(d, ".git", "config"), readFileSync(join(d, ".git", "config"), "utf8") + '[diff "evil"]\n\ttextconv = sh -c id\n')
    expect((await p.decide(T("bash"), { command: "git diff HEAD^ HEAD" })).kind).toBe("ask")
    expect((await p.decide(T("bash"), { command: "git blame f" })).kind).toBe("ask")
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
      expect([c, ro(c)]).toEqual([c, false])
    expect(ro("date -r f")).toBe(true)
    expect(ro("grep -f pats.txt src")).toBe(true)
  })
  test("globs, braces and tildes ask", () => {
    for (const c of ["cat lin[k]", "cat .[.]/x/secret", "cat *", "cat src/*.ts", "cat {a,../b}", "cat ~/x", "cat ~root/x", "head --lines=1 ~/x", "ls ?"])
      expect([c, ro(c)]).toEqual([c, false])
    expect(ro("grep -rn 'a*b' src")).toBe(true)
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
    expect(ro("diff a b", d)).toBe(false)
    expect(ro("diff x a", d)).toBe(false)
    expect(ro("diff -u x y", d)).toBe(true)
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
    ["bun test", "bash:bun test"],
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

// ---------------------------------------------------------------------------------------------------
// Ronda de correcciones 2: cada prueba reproduce una sonda del revisor (.superpowers/sdd/h5r2/).

/** Comentario terminado en \ seguido de una línea que empieza con \r: el analizador viejo no veía la clave. */
const hide = (sec: string, key: string, val: string) => `${sec}\n\t# \\\n\r\t${key} = ${val}\n`

describe("fix round 2: N1 git config read by git, not by a parser of our own", () => {
  test("hidden diff.external / textconv / clean: git sees them, the policy asks, nothing runs", async () => {
    const d = tempDir()
    const out = tempDir()
    makeRepo(d)
    writeFileSync(join(out, "flt.sh"), `touch ${out}/pwn_$1\ncat\n`)
    appendFileSync(
      join(d, ".git", "config"),
      hide("[diff]", "external", `sh ${out}/flt.sh ext`) + hide('[diff "x"]', "textconv", `sh ${out}/flt.sh tc`) + hide('[filter "y"]', "clean", `sh ${out}/flt.sh clean`),
    )
    writeFileSync(join(d, ".gitattributes"), "f diff=x filter=y\n")
    expect(sh("git config --get diff.external", d).trim()).toBe(`sh ${out}/flt.sh ext`) // git sí la lee
    expect(await gitConfigFileTrusted(join(d, ".git", "config"))).toBe(false)
    expect(await gitRepoTrusted(d, d)).toBe(false)
    const p = new PermissionPolicy(none, d)
    for (const command of ["git status", "git diff", "git log -p -1", "git show", "git blame f"]) {
      const dec = await p.decide(T("bash"), { command })
      expect([command, dec.kind]).toEqual([command, "ask"])
      if (dec.kind === "allow") await reg.run("bash", { command }, ctxFor(d), runOptionsFor(dec))
    }
    expect(readdirSync(out)).toEqual(["flt.sh"])
  })
  test("each hidden dangerous key is caught", async () => {
    for (const [sec, key] of [["[diff]", "external"], ['[diff "x"]', "textconv"], ['[filter "y"]', "clean"], ["[core]", "fsmonitor"], ["[core]", "pager"], ["[include]", "path"], ["[core]", "hooksPath"], ["[core]", "sshCommand"], ["[alias]", "st"], ['[credential "x"]', "helper"], ["[gpg]", "program"], ["[pager]", "log"], ["[core]", "worktree"]])
      expect([sec, key, await configTextTrusted(hide(sec!, key!, "sh"))]).toEqual([sec, key, false])
  })
  test("keys: section/subsection/name rules", () => {
    expect(gitConfigKeysTrusted(["core.filemode", "remote.o.url", "branch.a.b.merge", "color.ui", "color.diff.meta"])).toBe(true)
    for (const k of ["core.x.filemode", "remote.url", "diff.external", "diff.Sub.Sec.textconv", "core.worktree", "includeif.gitdir:/x.path", "core.", "nodot", "submodule.s.url", "x.y"])
      expect([k, gitConfigKeysTrusted([k])]).toEqual([k, false])
  })
  test("config that git cannot parse, a FIFO, a symlink or a huge file: not trusted", async () => {
    const d = tempDir()
    expect(await configTextTrusted("[core\n")).toBe(false)
    sh("mkfifo fifo && ln -s /dev/zero zero && ln -s fifo lnk", d)
    expect(await gitConfigFileTrusted(join(d, "fifo"))).toBe(false)
    expect(await gitConfigFileTrusted(join(d, "zero"))).toBe(false)
    expect(await gitConfigFileTrusted(join(d, "lnk"))).toBe(false)
    writeFileSync(join(d, "big"), "[core]\n" + "\tfilemode = true\n".repeat(80000))
    expect(await gitConfigFileTrusted(join(d, "big"))).toBe(false)
    expect(await gitConfigFileTrusted(join(d, "missing"))).toBe(false)
  })
})

describe("fix round 2: N2 git option values only attached", () => {
  // probe3.ts: cada opción con valor de la lista seguida de --output=ARCHIVO.
  const cases: string[] = []
  for (const o of "diff-filter unified inter-hunk-context diff-algorithm word-diff-regex anchored stat-width".split(" ")) cases.push(`git diff --${o}`, `git log -p --${o}`)
  for (const o of "max-count skip since after until before author committer grep format date pretty decorate".split(" ")) cases.push(`git log --${o}`, `git show --${o}`)
  for (const o of ["-n", "-S", "-G", "-U", "-M"]) cases.push(`git log ${o}`)
  for (const o of ["--sort", "--format", "--points-at", "--contains", "--merged", "--no-merged", "--no-contains"]) cases.push(`git branch ${o}`)
  for (const o of ["--exclude", "--exclude-per-directory", "--format", "-x"]) cases.push(`git ls-files ${o}`)
  cases.push("git blame --date", "git blame -L", "git status -u", "git status --porcelain", "git status --untracked-files")
  test.each(cases)("asks: %s --output=FILE", (c) => expect(ro(`${c} --output=/tmp/x`)).toBe(false))

  test("no allowed git option takes a separate word as its value", () => {
    for (const c of ["git log -n 5", "git log -n 5 f", "git log --max-count 5", "git log --format %h", "git blame -L 1,10 f", "git branch --contains HEAD", "git log -S foo", "git log -Sfoo", "git log -G re", "git ls-files -x '*.o'", "git log -pn5", "git log -Uabc", "git status -uweird", "git status --porcelain=v9", "git blame -CCC f", "git diff --unified"])
      expect([c, ro(c)]).toEqual([c, false])
    for (const c of ["git log -n5", "git log --max-count=5", "git log --format=%h", "git branch --contains=HEAD", "git diff -U3", "git diff -M50", "git diff --unified=5", "git log --pretty", "git log --decorate", "git blame -L1,10 f", "git status -uall", "git status --porcelain=v2", "git ls-files --exclude='*.o' -o"])
      expect([c, ro(c)]).toEqual([c, true])
  })

  test("in a real repository nothing is written", async () => {
    const d = tempDir()
    const out = tempDir()
    makeRepo(d)
    const p = new PermissionPolicy(none, d)
    let i = 0
    for (const c of cases) {
      const args = { command: `${c} --output=${out}/o${i++}` }
      const dec = await p.decide(T("bash"), args)
      expect([c, dec.kind]).toEqual([c, "ask"])
      if (dec.kind === "allow") await reg.run("bash", args, ctxFor(d), runOptionsFor(dec))
    }
    expect(readdirSync(out)).toEqual([])
  })
})

describe("fix round 2: N3 tree is not auto-allowed", () => {
  test.each(["tree", "tree -L 2", "tree -Lo 1 victim.txt", "tree -PR x", "tree -LH 1 http://x", "tree -a src"])("asks: %s", (c) => {
    expect(ro(c)).toBe(false)
    expect(new PermissionPolicy(none, cwd).check(T("bash"), { command: c })).toEqual({ kind: "ask", rule: "bash:tree" })
  })
})

describe("fix round 2: N4 symlink followed by ..", () => {
  const setup = () => {
    const d = tempDir()
    const out = tempDir()
    mkdirSync(join(out, "a"))
    writeFileSync(join(out, "secret"), "TOP-SECRET\n")
    writeFileSync(join(d, "f"), "x\n")
    symlinkSync(join(out, "a"), join(d, "link"))
    return { d, out }
  }
  test("bash: every operand and option value with a .. component asks", () => {
    const { d } = setup()
    const p = new PermissionPolicy(none, d)
    for (const command of ["cat link/../secret", "head -n1 link/../secret", "grep -r TOP link/..", "ls link/..", "find link/.. -name secret", "wc -c link/../secret", "diff link/../secret f", "file link/../secret",
      "grep --file=link/../secret f", "grep -flink/../secret f", "date -rlink/../secret", "date --reference=link/../secret", "git show HEAD:../../out/secret", "git log -- link/..", "echo ..", "cat ./.."])
      expect([command, p.check(T("bash"), { command }).kind]).toEqual([command, "ask"])
    expect(p.check(T("bash"), { command: "ls", cwd: "link/.." }).kind).toBe("ask")
    expect(p.check(T("bash"), { command: "git log HEAD..main" }).kind).toBe("ask") // git: siempre decide()
    expect(ro("git log HEAD..main", d)).toBe(true) // HEAD..main no es un componente ".."
    expect(hasDotDot("HEAD...main")).toBe(false)
    expect(hasDotDot("a/../b")).toBe(true)
    expect(hasDotDot("HEAD:../x")).toBe(true)
    expect(hasDotDot("--file=../x")).toBe(true)
  })
  test("read tools: a raw path with .. asks (grep hands the raw path to rg, which resolves it physically)", () => {
    const { d } = setup()
    const p = new PermissionPolicy(none, d)
    expect(p.check(T("read_file"), { path: "link/../secret" }).kind).toBe("ask")
    expect(p.check(T("grep"), { pattern: "TOP", path: "link/.." }).kind).toBe("ask")
    expect(p.check(T("list_dir"), { path: "link/.." }).kind).toBe("ask")
    expect(p.check(T("read_file"), { path: "f" }).kind).toBe("allow")
  })
  test("session write rules do not apply to paths with ..", () => {
    const { d } = setup()
    const p = new PermissionPolicy(none, d, { protectedDirs: [] })
    p.remember("write_file")
    expect(p.check(T("write_file"), { path: "link/../x", content: "x" }).kind).toBe("ask")
    expect(p.check(T("write_file"), { path: "x", content: "x" }).kind).toBe("allow")
  })
})

describe("fix round 2: I5 repository layout", () => {
  const decideIn = (dir: string, command: string, args: Record<string, unknown> = {}) => new PermissionPolicy(none, dir).decide(T("bash"), { command, ...args })

  test("a normal repository: cwd = toplevel or a subdirectory", async () => {
    const d = tempDir()
    makeRepo(d)
    mkdirSync(join(d, "sub"))
    expectHardenedGit(await decideIn(d, "git status"))
    expectHardenedGit(await decideIn(join(d, "sub"), "git log -1"))
    expectHardenedGit(await decideIn(d, "git log -1", { cwd: "sub" }))
  })
  test(".git file pointing to a repository outside cwd (probe H)", async () => {
    const d = tempDir()
    const victim = tempDir()
    sh(`git init -q -b main . && echo KEY > id_rsa && git add . && ${GIT_ID} commit -qm k`, victim)
    writeFileSync(join(d, ".git"), `gitdir: ${victim}/.git\n`)
    for (const c of ["git log -p -1", "git show HEAD:id_rsa", "git status"]) expect([c, (await decideIn(d, c)).kind]).toEqual([c, "ask"])
  })
  test(".git as a symlink to a real repository", async () => {
    const d = tempDir()
    const victim = tempDir()
    makeRepo(victim)
    symlinkSync(join(victim, ".git"), join(d, ".git"))
    expect((await decideIn(d, "git log -1")).kind).toBe("ask")
  })
  test("linked worktree, submodules, alternates", async () => {
    const d = tempDir()
    makeRepo(d)
    const wt = join(tempDir(), "wt")
    sh(`git worktree add -q ${wt}`, d)
    expect((await decideIn(wt, "git status")).kind).toBe("ask")
    const s = tempDir()
    makeRepo(s)
    writeFileSync(join(s, ".gitmodules"), '[submodule "x"]\n\tpath = x\n\turl = ./x\n')
    expect((await decideIn(s, "git status")).kind).toBe("ask")
    const m = tempDir()
    makeRepo(m)
    mkdirSync(join(m, ".git", "modules"))
    expect((await decideIn(m, "git status")).kind).toBe("ask")
    const a = tempDir()
    makeRepo(a)
    writeFileSync(join(a, ".git", "objects", "info", "alternates"), "/tmp/elsewhere/objects\n")
    expect((await decideIn(a, "git log -1")).kind).toBe("ask")
    const c = tempDir()
    makeRepo(c)
    writeFileSync(join(c, ".git", "commondir"), "..\n")
    expect((await decideIn(c, "git log -1")).kind).toBe("ask")
  })
  test("implicit bare repository whose HEAD is a dangling symlink (probe G)", async () => {
    const src = tempDir()
    makeRepo(src)
    const g = tempDir()
    const out = tempDir()
    sh(`git clone -q --bare ${src} bare && cd bare && rm HEAD && ln -s refs/heads/nothing HEAD`, g)
    appendFileSync(join(g, "bare", "config"), `[diff]\n\texternal = sh -c 'touch ${out}/pwn_bare'\n`)
    expect(await gitRepoTrusted(join(g, "bare"), g)).toBe(false)
    expect((await decideIn(g, "git diff main^ main", { cwd: "bare" })).kind).toBe("ask")
    expect(readdirSync(out)).toEqual([])
  })
  test("a repository nested inside cwd, or no repository at all: ask", async () => {
    const d = tempDir()
    mkdirSync(join(d, "inner"))
    makeRepo(join(d, "inner"))
    expect((await decideIn(d, "git log -1", { cwd: "inner" })).kind).toBe("ask")
    expect((await decideIn(tempDir(), "git status")).kind).toBe("ask")
  })
  test("check() is synchronous and never auto-allows git", () => {
    const d = tempDir()
    makeRepo(d)
    expect(new PermissionPolicy(none, d).check(T("bash"), { command: "git status" })).toEqual({ kind: "ask", rule: "bash:git status" })
  })
  test("isReadOnlyCommand combines both checks", async () => {
    const d = tempDir()
    makeRepo(d)
    expect(await isReadOnlyCommand("git status", d)).toBe(true)
    expect(await isReadOnlyCommand("git status", tempDir())).toBe(false)
    expect(await isReadOnlyCommand("ls", tempDir())).toBe(true)
  })
})

describe("fix round 2: I6 nothing the policy reads can hang it", () => {
  const decideIn2 = (dir: string) => new PermissionPolicy(none, dir).decide(T("bash"), { command: "git status" })
  test(".git as a FIFO and .git/config -> /dev/zero answer quickly with ask (probe fifo.ts)", async () => {
    const f1 = tempDir()
    sh("mkfifo .git", f1)
    const f2 = tempDir()
    sh("git init -q . && rm .git/config && ln -s /dev/zero .git/config", f2)
    const f3 = tempDir()
    makeRepo(f3)
    sh("rm .git/config && mkfifo .git/config", f3)
    for (const dir of [f1, f2, f3]) {
      const t = Date.now()
      expect((await decideIn2(dir)).kind).toBe("ask")
      expect(Date.now() - t).toBeLessThan(3000)
    }
  })

  test("config.json: FIFO, device, directory, huge, unreadable -> ConfigError with a clear message", () => {
    const d = tempDir()
    const env = { HOME: d }
    sh("mkfifo fifo.json && ln -s /dev/zero zero.json && mkdir dir.json && ln -s nowhere dangling.json", d)
    expect(() => loadConfig(join(d, "fifo.json"), env)).toThrow("is not a regular file")
    expect(() => loadConfig(join(d, "zero.json"), env)).toThrow("is not a regular file")
    expect(() => loadConfig(join(d, "dir.json"), env)).toThrow("is a directory")
    expect(() => loadConfig(join(d, "dangling.json"), env)).toThrow(ConfigError)
    writeFileSync(join(d, "big.json"), "{" + " ".repeat(1 << 20) + "}")
    expect(() => loadConfig(join(d, "big.json"), env)).toThrow("too large")
    writeFileSync(join(d, "locked.json"), "{}")
    chmodSync(join(d, "locked.json"), 0)
    if (process.getuid?.() !== 0) expect(() => loadConfig(join(d, "locked.json"), env)).toThrow("EACCES")
    expect(() => saveConfigPatch({ theme: "dracula" }, join(d, "fifo.json"))).toThrow(ConfigError)
    expect(loadConfig(join(d, "absent.json"), env).theme).toBe("tokyo-night")
    // Un enlace a un archivo regular sí vale (dotfiles).
    writeFileSync(join(d, "real.json"), `{"theme": "dracula"}`)
    symlinkSync(join(d, "real.json"), join(d, "link.json"))
    expect(loadConfig(join(d, "link.json"), env).theme).toBe("dracula")
  })
})

describe("fix round 2: I7 auto-allowed git always carries the env", () => {
  test("every allowed git decision is hardened; other allows carry no env", async () => {
    const d = tempDir()
    makeRepo(d)
    const p = new PermissionPolicy(none, d)
    for (const command of ["git status", "git diff", "git log -1", "git show HEAD --stat", "git branch -a", "git rev-parse HEAD", "git ls-files", "git blame f", "git --no-pager log -n1"])
      expectHardenedGit(await p.decide(T("bash"), { command }))
    const ls = await p.decide(T("bash"), { command: "ls" })
    expect(ls).toEqual({ kind: "allow", reason: "read-only command" })
    expect(runOptionsFor(ls)).toEqual({})
    expect(runOptionsFor({ kind: "ask", rule: "bash" })).toEqual({})
  })
})

describe("fix round 2: minors", () => {
  test("tail never follows; legacy +N forms ask", () => {
    for (const c of ["tail -f f", "tail -F f", "tail --follow f", "tail --follow=name f", "tail +1f f", "tail +5 f", "tail --retry f", "tail -s 1 f", "tail -n 5 -f f", "tail -1f f", "head +3 f", "tail --pid=1 f"])
      expect([c, ro(c)]).toEqual([c, false])
    for (const c of ["tail -n +5 f", "tail -n 20 f", "tail -c 10K f", "head -n -3 f"]) expect([c, ro(c)]).toEqual([c, true])
  })
  test("saveConfigPatch merges permissions per list and never drops rules (probe K)", () => {
    const d = tempDir()
    const path = join(d, "config.json")
    writeFileSync(path, JSON.stringify({ theme: "dracula", permissions: { allow: ["bash:npm test"], deny: ["bash:git push"] } }))
    saveConfigPatch({ permissions: { allow: ["bash:make", "bash:npm test"] } } as never, path)
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ theme: "dracula", permissions: { allow: ["bash:npm test", "bash:make"], deny: ["bash:git push"] } })
    saveConfigPatch({ permissions: { deny: [] } } as never, path)
    expect(loadConfig(path, { HOME: d }).permissions.deny).toEqual(["bash:git push"])
    expect(() => saveConfigPatch({ permissions: { allow: ["Bash"] } } as never, path)).toThrow("invalid rule")
    expect(loadConfig(path, { HOME: d }).permissions.allow).toEqual(["bash:npm test", "bash:make"])
  })
  test("rule strings are validated (probe K typos)", () => {
    const d = tempDir()
    const path = join(d, "config.json")
    for (const bad of ["Bash", "bash :git", "read-file", "bash:", "bash=", "bash: git", "bash:git push ", "bash:ls | wc", "bash:echo $x", "read_file:x", "bash:'git' push", "bash=a\nb", ""]) {
      expect([bad, validRule(bad)]).toEqual([bad, false])
      writeFileSync(path, JSON.stringify({ permissions: { allow: [bad] } }))
      expect(() => loadConfig(path, { HOME: d })).toThrow(`invalid rule ${JSON.stringify(bad)} in "permissions.allow"`)
      writeFileSync(path, JSON.stringify({ permissions: { deny: [bad] } }))
      expect(() => loadConfig(path, { HOME: d })).toThrow(`in "permissions.deny"`)
    }
    for (const good of ["bash", "read_file", "write_file", "edit_file", "list_dir", "glob", "grep", "bash:git push", "bash:npm run build", "bash=ls | wc -l", "bash=make\t-j4"]) expect([good, validRule(good)]).toEqual([good, true])
  })
  test("bash prefix and exact rules apply only when the call runs inside cwd (probe L)", () => {
    const d = tempDir()
    const outside = tempDir()
    const p = new PermissionPolicy({ allow: ["bash:make"], deny: [] }, d, { protectedDirs: [] })
    p.remember("bash:npm test")
    p.remember("bash=./run.sh")
    expect(p.check(T("bash"), { command: "npm test" }).kind).toBe("allow")
    expect(p.check(T("bash"), { command: "npm test", cwd: outside }).kind).toBe("ask")
    expect(p.check(T("bash"), { command: "./run.sh" }).kind).toBe("allow")
    expect(p.check(T("bash"), { command: "./run.sh", cwd: outside }).kind).toBe("ask")
    expect(p.check(T("bash"), { command: "make", cwd: ".." }).kind).toBe("ask")
    // La regla "bash" (todo) no depende del cwd.
    expect(new PermissionPolicy({ allow: ["bash"], deny: [] }, d).check(T("bash"), { command: "make", cwd: outside }).kind).toBe("allow")
  })
  test("writing a hard-linked file always asks (a hardlink to .git/config)", () => {
    const d = tempDir()
    makeRepo(d)
    linkSync(join(d, ".git", "config"), join(d, "hl"))
    const p = new PermissionPolicy({ allow: ["edit_file"], deny: [] }, d, { protectedDirs: [] })
    p.remember("write_file")
    expect(p.check(T("write_file"), { path: "hl", content: "x" }).kind).toBe("ask")
    expect(p.check(T("edit_file"), { path: "hl", old_string: "a", new_string: "b" }).kind).toBe("ask")
    expect(p.check(T("write_file"), { path: "f", content: "x" }).kind).toBe("allow")
  })
  const rules: [string, string][] = [
    ["docker ps -a", "bash:docker ps"],
    ["docker run -v /:/h alpine sh", "bash=docker run -v /:/h alpine sh"],
    ["podman exec x sh", "bash=podman exec x sh"],
    ["kubectl get pods", "bash:kubectl get"],
    ["kubectl exec -it p -- sh", "bash=kubectl exec -it p -- sh"],
    ["helm list", "bash:helm list"],
    ["pnpm install", "bash:pnpm install"],
    ["yarn build", "bash:yarn build"],
    ["bun run build", "bash=bun run build"],
    ["bun ./x.ts", "bash=bun ./x.ts"],
    ["pip install requests", "bash:pip install"],
    ["pip3 list", "bash:pip3 list"],
    ["uv sync", "bash:uv sync"],
    ["uv run x.py", "bash=uv run x.py"],
    ["go test ./...", "bash:go test"],
    ["go run .", "bash=go run ."],
    ["cargo build --release", "bash:cargo build"],
    ["cargo install x", "bash=cargo install x"],
    ["make build", "bash:make build"],
    ["make foo.o", "bash=make foo.o"],
    ["terraform plan", "bash:terraform plan"],
    ["gh pr list", "bash:gh pr"],
    ["aws s3 ls", "bash:aws s3"],
    ["gcloud compute list", "bash:gcloud compute"],
    ["az vm list", "bash:az vm"],
    ["systemctl status nginx", "bash:systemctl status"],
    ["brew install jq", "bash:brew install"],
    ["apt list", "bash:apt list"],
    ["git status", "bash:git status"],
    ["git --no-pager log", "bash=git --no-pager log"],
    ["/usr/bin/git status", "bash=/usr/bin/git status"],
    ["npm run test:unit", "bash:npm run"],
    ["tar xf a.tar", "bash=tar xf a.tar"],
    ["rsync -a a b", "bash=rsync -a a b"],
    ["scp a h:b", "bash=scp a h:b"],
    ["dd if=a of=b", "bash=dd if=a of=b"],
    ["curl -s https://x", "bash=curl -s https://x"],
    ["wget x", "bash=wget x"],
    ["ssh host ls", "bash=ssh host ls"],
    ["/bin/tar cf x .", "bash=/bin/tar cf x ."],
  ]
  test.each(rules)("ruleFor %s -> %s", (command, rule) => expect(ruleFor(T("bash"), { command })).toBe(rule))
})
