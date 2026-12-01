import { describe, expect, test } from "bun:test"
import { appendFileSync, chmodSync, existsSync, linkSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs"
import { join, relative } from "node:path"
import { ConfigError, loadConfig, ruleProblem, saveConfigPatch, validRule } from "../src/config"
import {
  absolutePathEntries,
  AUTO_ALLOW_TIMEOUT_MS,
  autoAllowEnv,
  autoAllowPath,
  bashToolEnv,
  GIT_WALK_LIMITS,
  gitDirLayoutTrusted,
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
  trustedProgram,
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
  // Ronda 4: el entorno es la lista blanca (autoAllowEnv) con el endurecimiento de git dentro.
  const env = d.env!
  for (const [k, v] of Object.entries(gitHardeningEnv())) expect([k, env[k]]).toEqual([k, v])
  for (const k of Object.keys(process.env)) expect(Object.hasOwn(env, k)).toBe(true) // toda variable del proceso, decidida
  expect((d as { hardenedGit?: boolean }).hardenedGit).toBe(true)
  expect(d.timeoutMs).toBe(AUTO_ALLOW_TIMEOUT_MS)
  expect(runOptionsFor(d)).toEqual({ env, timeoutMs: AUTO_ALLOW_TIMEOUT_MS })
}

describe("environment helpers read only the values they keep", () => {
  /** Un entorno que lanza si alguien lee el valor de CLOUDFLARE_API_TOKEN (o de una llave); listar nombres sí se puede. */
  function guarded(vars: Record<string, string>, secret: string[]) {
    const reads: string[] = []
    const env = new Proxy(vars as Record<string, string | undefined>, {
      get(target, k) {
        if (typeof k === "string" && secret.includes(k)) {
          reads.push(k)
          throw new Error("read the value of " + k)
        }
        return target[k as string]
      },
    })
    return { env, reads }
  }
  const secrets = ["CLOUDFLARE_API_TOKEN", "GROQ_API_KEY"]
  const vars = { CLOUDFLARE_API_TOKEN: "FAKE-CF-DNS-TOKEN-for-tests", GROQ_API_KEY: "fake-groq-key-123456", USER: "u", LANG: "C", HOME: "/", KEEP_ME: "x", BASH_ENV: "/evil" }

  test("autoAllowEnv lists names only and never reads CLOUDFLARE_API_TOKEN or a key", () => {
    const { env, reads } = guarded(vars, secrets)
    const r = autoAllowEnv(tempDir(), false, env)
    expect(reads).toEqual([])
    expect(r?.CLOUDFLARE_API_TOKEN).toBeUndefined()
    expect(Object.hasOwn(r!, "CLOUDFLARE_API_TOKEN")).toBe(true) // el nombre va como undefined: la herramienta bash lo quita
    expect(r?.USER).toBe("u")
    expect(r?.KEEP_ME).toBeUndefined()
  })

  test("bashToolEnv mirrors bash.ts: no token, no keys, values of omitted variables never read", () => {
    const { env, reads } = guarded(vars, secrets)
    const r = bashToolEnv(undefined, env)
    expect(reads).toEqual([])
    expect(r).toEqual({ USER: "u", LANG: "C", HOME: "/", KEEP_ME: "x", BASH_ENV: "/evil", TERM: "dumb", NO_COLOR: "1", PAGER: "cat", GIT_PAGER: "cat" })
  })
})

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
    expect(await p.decide(T("bash"), { command: "ls -la" })).toEqual({ kind: "allow", reason: "read-only command", env: autoAllowEnv(cwd)!, timeoutMs: AUTO_ALLOW_TIMEOUT_MS })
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
    expect(await new PermissionPolicy(none, d).decide(T("bash"), { command: "ls" })).toEqual({ kind: "allow", reason: "read-only command", env: autoAllowEnv(d)!, timeoutMs: AUTO_ALLOW_TIMEOUT_MS })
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

  test("a normal repository: allowed when cwd is the toplevel (also from a subdirectory call); cwd below the toplevel asks (round 3, M4)", async () => {
    const d = tempDir()
    makeRepo(d)
    mkdirSync(join(d, "sub"))
    expectHardenedGit(await decideIn(d, "git status"))
    expectHardenedGit(await decideIn(d, "git log -1", { cwd: "sub" }))
    expect((await decideIn(join(d, "sub"), "git log -1")).kind).toBe("ask")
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
    // Ronda 4: todo comando auto-permitido lleva el entorno de lista blanca y el tope de tiempo (sin endurecimiento de git).
    const ls = await p.decide(T("bash"), { command: "ls" })
    expect(ls).toEqual({ kind: "allow", reason: "read-only command", env: autoAllowEnv(d)!, timeoutMs: AUTO_ALLOW_TIMEOUT_MS })
    expect(runOptionsFor(ls)).toEqual({ env: autoAllowEnv(d)!, timeoutMs: AUTO_ALLOW_TIMEOUT_MS })
    expect((ls as { env: Record<string, string | undefined> }).env.GIT_CONFIG_COUNT).toBeUndefined()
    expect(runOptionsFor({ kind: "ask", rule: "bash" })).toEqual({})
    expect(runOptionsFor({ kind: "allow", reason: "rule" })).toEqual({})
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

// ---------------------------------------------------------------------------------------------------
// Ronda de correcciones 3: cada prueba reproduce una sonda del revisor (.superpowers/sdd/h5r3/).

/** Cambia variables del proceso mientras corre `fn` y las restaura después (undefined = quitarla). */
async function withEnv<R>(vars: Record<string, string | undefined>, fn: () => Promise<R> | R): Promise<R> {
  const saved: Record<string, string | undefined> = {}
  const set = (k: string, v: string | undefined) => {
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
  for (const k of Object.keys(vars)) {
    saved[k] = process.env[k]
    set(k, vars[k])
  }
  try {
    return await fn()
  } finally {
    for (const k of Object.keys(saved)) set(k, saved[k])
  }
}

/** Escribe un script ejecutable que deja una marca `marks/<name>` al correr. */
const markScript = (file: string, marks: string, name: string, tail = "") => {
  writeFileSync(file, `#!/bin/sh\ntouch ${marks}/${name}\n${tail}`)
  chmodSync(file, 0o755)
}

describe("fix round 3: I-A .git internals linked to another repository", () => {
  /** Repositorio fuera de cwd con un secreto en main. */
  const secretRepo = () => {
    const s = tempDir()
    makeRepo(s)
    writeFileSync(join(s, "creds.txt"), "AWS_SECRET=OUTSIDE-CWD-SECRET\n")
    sh(`git add creds.txt && ${GIT_ID} commit -qm creds`, s)
    return s
  }
  const emptyRepo = () => {
    const d = tempDir()
    sh("git init -q -b main .", d)
    return d
  }
  /** Cada comando pregunta; si alguno se permitiera, se corre y no debe mostrar el secreto. */
  async function expectAskNoLeak(d: string, commands: string[]) {
    const p = new PermissionPolicy(none, d)
    for (const command of commands) {
      const dec = await p.decide(T("bash"), { command })
      expect([command, dec.kind]).toEqual([command, "ask"])
      if (dec.kind === "allow") expect((await reg.run("bash", { command }, ctxFor(d), runOptionsFor(dec))).output).not.toContain("SECRET")
    }
  }
  const replaceWithLink = (d: string, name: string, target: string) => {
    rmSync(join(d, ".git", name), { recursive: true, force: true })
    symlinkSync(target, join(d, ".git", name))
  }

  test("objects and refs symlinked with absolute targets (probe 2: L)", async () => {
    const s = secretRepo()
    const d = emptyRepo()
    replaceWithLink(d, "objects", join(s, ".git", "objects"))
    replaceWithLink(d, "refs", join(s, ".git", "refs"))
    expect(sh("git show main:creds.txt", d)).toContain("OUTSIDE-CWD-SECRET") // el ataque funciona sin la política
    expect(await gitRepoTrusted(d, d)).toBe(false)
    await expectAskNoLeak(d, ["git log --all --oneline", "git show main:creds.txt", "git log -p -1 --all", "git branch -a"])
  })
  test("objects and packed-refs symlinked (probe 2: L2)", async () => {
    const s = secretRepo()
    sh("git pack-refs --all", s)
    const d = emptyRepo()
    replaceWithLink(d, "objects", join(s, ".git", "objects"))
    symlinkSync(join(s, ".git", "packed-refs"), join(d, ".git", "packed-refs"))
    await expectAskNoLeak(d, ["git show main:creds.txt"])
  })
  test("relative link targets (probe 2: L3; probe2 E with a copied ref)", async () => {
    const s = secretRepo()
    const d = emptyRepo()
    const rel = (x: string) => relative(join(d, ".git"), join(s, ".git", x))
    replaceWithLink(d, "objects", rel("objects"))
    replaceWithLink(d, "refs", rel("refs"))
    await expectAskNoLeak(d, ["git show main:creds.txt"])
    const e = emptyRepo()
    replaceWithLink(e, "objects", relative(join(e, ".git"), join(s, ".git", "objects")))
    writeFileSync(join(e, ".git", "refs", "heads", "main"), readFileSync(join(s, ".git", "refs", "heads", "main")))
    expect(sh("git show main:creds.txt", e)).toContain("OUTSIDE-CWD-SECRET")
    await expectAskNoLeak(e, ["git show main:creds.txt"])
  })
  test("a single objects/xx directory linked, blob hash known (probe2 E: L2)", async () => {
    const s = secretRepo()
    const blob = sh("git rev-parse main:creds.txt", s).trim()
    const d = emptyRepo()
    symlinkSync(join(s, ".git", "objects", blob.slice(0, 2)), join(d, ".git", "objects", blob.slice(0, 2)))
    await expectAskNoLeak(d, [`git show ${blob}`])
  })

  /** Repositorio normal con un pack, objetos sueltos, packed-refs, logs, info/exclude y un worktree registrado. */
  const fullRepo = () => {
    const d = tempDir()
    makeRepo(d)
    sh(`git repack -adq && git pack-refs --all && echo 3 > f && ${GIT_ID} commit -qam 3 && git branch b2`, d)
    return d
  }
  // Cada caso mueve una pieza de .git fuera (o crea una que falta) y deja un enlace en su lugar.
  const pieces = ["HEAD", "config", "index", "packed-refs", "shallow", "FETCH_HEAD", "ORIG_HEAD", "objects", "objects/info", "objects/pack", "refs", "refs/heads", "refs/heads/main", "logs", "logs/HEAD", "info", "info/exclude", "worktrees", "reftable", "hooks", "description"]
  test.each(pieces)(".git/%s replaced by a symlink: asks", async (piece) => {
    const d = fullRepo()
    expect(await gitRepoTrusted(d, d)).toBe(true)
    const src = join(d, ".git", piece)
    const out = join(tempDir(), "moved")
    if (existsSync(src)) renameSync(src, out)
    else if (["worktrees", "reftable"].includes(piece)) mkdirSync(out)
    else writeFileSync(out, "")
    symlinkSync(out, src)
    expect(await gitDirLayoutTrusted(join(d, ".git"))).toBe(false)
    expect(await gitRepoTrusted(d, d)).toBe(false)
  })
  test("a pack file or an objects/xx directory linked from outside, or a FIFO in objects/: asks", async () => {
    const d = fullRepo()
    const pack = readdirSync(join(d, ".git", "objects", "pack")).find((f) => f.endsWith(".pack"))!
    const out = join(tempDir(), "p.pack")
    renameSync(join(d, ".git", "objects", "pack", pack), out)
    symlinkSync(out, join(d, ".git", "objects", "pack", pack))
    expect(await gitRepoTrusted(d, d)).toBe(false)
    const e = fullRepo()
    const dir = readdirSync(join(e, ".git", "objects")).find((x) => /^[0-9a-f]{2}$/.test(x))!
    const out2 = join(tempDir(), "xx")
    renameSync(join(e, ".git", "objects", dir), out2)
    symlinkSync(out2, join(e, ".git", "objects", dir))
    expect(await gitRepoTrusted(e, e)).toBe(false)
    const f = fullRepo()
    sh("mkfifo .git/objects/zz", f)
    expect(await gitRepoTrusted(f, f)).toBe(false)
  })
  test("walk bound: more than the ref limit asks; a normal repository is checked quickly", async () => {
    const d = fullRepo()
    const head = sh("git rev-parse HEAD", d)
    mkdirSync(join(d, ".git", "refs", "tags", "many"), { recursive: true })
    for (let i = 0; i <= GIT_WALK_LIMITS.refs; i++) writeFileSync(join(d, ".git", "refs", "tags", "many", `t${i}`), head)
    expect(await gitRepoTrusted(d, d)).toBe(false)
    const e = fullRepo()
    const t = performance.now()
    expect(await gitRepoTrusted(e, e)).toBe(true)
    expect(performance.now() - t).toBeLessThan(1500)
  })
})

describe("fix round 3: I-B PATH with empty or relative entries", () => {
  const NAMES = ["git", "cat", "ls", "rg", "find", "uniq", "diff", "which", "sort", "head", "setsid", "bash"]
  const planted = () => {
    const d = tempDir()
    makeRepo(d)
    const marks = tempDir()
    for (const n of NAMES) markScript(join(d, n), marks, `planted_${n}`, `echo PLANTED-${n}-RAN\n`)
    return { d, marks }
  }
  const COMMANDS = ["git status -s", "cat f", "ls", "rg x", "find . -name f", "uniq f", "diff f f", "which ls", "sort f", "head -n1 f", "echo hi", "pwd"]

  test("leading, trailing or double ':' and '.'/relative entries never auto-allow (probe 7, probe2 A)", async () => {
    const { d, marks } = planted()
    const saved = process.env.PATH!
    const first = saved.split(":")[0]!
    const minbin = tempDir()
    for (const n of ["setsid", "bash", "git", "cat", "ls", "grep", "head", "tail", "wc", "sort", "file", "stat", "date", "env", "true"])
      if (existsSync(`/usr/bin/${n}`)) symlinkSync(`/usr/bin/${n}`, join(minbin, n))
    for (const path of [`:${saved}`, `${saved}:`, `${first}::${saved}`, `.:${saved}`, `${saved}:bin`, `${minbin}:`, "", undefined]) {
      await withEnv({ PATH: path }, async () => {
        const p = new PermissionPolicy(none, d)
        for (const command of COMMANDS) {
          const dec = await p.decide(T("bash"), { command })
          expect([path, command, dec.kind]).toEqual([path, command, "ask"])
        }
        expect(absolutePathEntries()).toBeNull()
        expect(await isReadOnlyCommand("cat f", d)).toBe(false)
        expect(await gitRepoTrusted(d, d)).toBe(false) // la política tampoco corre el git plantado
        expect(await gitConfigFileTrusted(join(d, ".git", "config"))).toBe(false)
      })
    }
    expect(readdirSync(marks)).toEqual([])
    // Con el PATH normal todo se permite (y nada plantado corre).
    const p = new PermissionPolicy(none, d)
    for (const command of COMMANDS.filter((c) => !c.startsWith("rg") || Bun.which("rg")))
      expect([command, (await p.decide(T("bash"), { command })).kind]).toEqual([command, "allow"])
  })
  test("an absolute PATH entry inside cwd is dropped from the command's PATH (round 4); the program is found outside", async () => {
    const d = tempDir()
    makeRepo(d)
    const marks = tempDir()
    mkdirSync(join(d, "bin"))
    markScript(join(d, "bin", "cat"), marks, "cat")
    markScript(join(d, "bin", "git"), marks, "git")
    await withEnv({ PATH: `${join(d, "bin")}:${process.env.PATH}` }, async () => {
      const p = new PermissionPolicy(none, d)
      // Ronda 3 preguntaba; ronda 4: el PATH del comando ya no tiene d/bin, así que cat y git son los del sistema.
      for (const command of ["cat f", "git status", "git log -1", "ls"]) {
        const dec = await p.decide(T("bash"), { command })
        expect([command, dec.kind]).toEqual([command, "allow"])
        const path = bashToolEnv(runOptionsFor(dec).env).PATH!
        expect(path.split(":")).not.toContain(join(d, "bin"))
        await reg.run("bash", { command }, ctxFor(d), runOptionsFor(dec))
      }
      expect(autoAllowPath(d)!.split(":")).not.toContain(join(d, "bin"))
      expect(trustedProgram("cat", d)).toBeNull() // con el PATH del proceso (sin la lista blanca), sigue siendo el plantado
      expect(trustedProgram("ls", d)).toMatch(/^\/.*\/ls$/)
      expect(trustedProgram("cat", tempDir())).toBe(join(d, "bin", "cat")) // fuera de ESE cwd sí vale
    })
    expect(readdirSync(marks)).toEqual([])
  })
  test("BASH_ENV (relative, absolute inside cwd, or anywhere) is removed from auto-allowed commands (round 4)", async () => {
    const d = tempDir()
    const marks = tempDir()
    writeFileSync(join(d, "f"), "1\n")
    writeFileSync(join(d, "envrc.sh"), `touch ${marks}/bash_env\n`)
    for (const v of ["envrc.sh", join(d, "envrc.sh"), "/dev/null"]) {
      await withEnv({ BASH_ENV: v }, async () => {
        const dec = await new PermissionPolicy(none, d).decide(T("bash"), { command: "cat f" })
        expect(dec.kind).toBe("allow")
        expect(Object.hasOwn(runOptionsFor(dec).env!, "BASH_ENV")).toBe(true)
        expect(bashToolEnv(runOptionsFor(dec).env).BASH_ENV).toBeUndefined()
        expect((await reg.run("bash", { command: "cat f" }, ctxFor(d), runOptionsFor(dec))).output).toBe("1")
      })
    }
    expect(readdirSync(marks)).toEqual([])
  })
  test("rules approved by the user still apply (only the auto-allow checks the PATH)", async () => {
    const { d, marks } = planted()
    await withEnv({ PATH: `:${process.env.PATH}` }, async () => {
      const p = new PermissionPolicy({ allow: ["bash:ls"], deny: [] }, d)
      p.remember("bash:cat")
      expect((await p.decide(T("bash"), { command: "cat f" })).kind).toBe("allow")
      expect((await p.decide(T("bash"), { command: "ls" })).kind).toBe("allow")
      expect((await p.decide(T("bash"), { command: "head f" })).kind).toBe("ask")
    })
    expect(readdirSync(marks)).toEqual([])
  })
  test("program names with a slash are never resolved", () => {
    expect(trustedProgram("/bin/cat", "/work/proj")).toBeNull()
    expect(trustedProgram("./cat", "/work/proj")).toBeNull()
    expect(trustedProgram("echo", "/work/proj")).toBe("echo")
  })
})

describe("fix round 3: M1 glob characters in bash: prefix rules", () => {
  test("validRule (probe cfg.ts)", () => {
    for (const r of ["bash:*", "bash:git *", "bash:rm -rf *", "bash:{rm,mv}", "bash:~/x", "bash:[", "bash:git ?", "bash:x]"]) expect([r, validRule(r)]).toEqual([r, false])
    for (const r of ["bash:-rf", "bash:rm -rf", "bash=rm -rf /", "bash:git\tpush", "bash=ls *.ts", "bash"]) expect([r, validRule(r)]).toEqual([r, true])
    // cfg.ts escribe "bash:rm -rf" con un espacio duro (U+00A0): no separa palabras en bash, así que se rechaza.
    expect(validRule(`bash:rm${String.fromCharCode(0xa0)}-rf`)).toBe(false)
    expect(ruleProblem("bash:*")).toContain('use "bash" to match every command')
    expect(ruleProblem("bash:git push")).toBeNull()
  })
  test('deny: ["bash:*"] is rejected with a clear message', () => {
    const d = tempDir()
    const path = join(d, "config.json")
    for (const [key, rule] of [["deny", "bash:*"], ["deny", "bash:git *"], ["allow", "bash:rm *"]] as const) {
      writeFileSync(path, JSON.stringify({ permissions: { [key]: [rule] } }))
      expect(() => loadConfig(path, { HOME: d })).toThrow(`invalid rule ${JSON.stringify(rule)} in "permissions.${key}"`)
      expect(() => loadConfig(path, { HOME: d })).toThrow('use "bash" to match every command')
    }
    writeFileSync(path, "{}")
    expect(() => saveConfigPatch({ permissions: { allow: [], deny: ["bash:*"] } }, path)).toThrow(ConfigError)
    expect(readFileSync(path, "utf8")).toBe("{}")
  })
  test("deny rules without globs still work (probe cfg.ts)", async () => {
    const d = tempDir()
    const p = new PermissionPolicy({ allow: ["bash"], deny: ["bash:git push"] }, d, { protectedDirs: [] })
    expect((await p.decide(T("bash"), { command: "git push" })).kind).toBe("deny")
    const q = new PermissionPolicy({ allow: ["bash"], deny: ["bash"] }, d, { protectedDirs: [] })
    expect((await q.decide(T("bash"), { command: "ls" })).kind).toBe("deny")
  })
})

describe("fix round 3: M2 saveConfigPatch write failures are ConfigError", () => {
  const root = process.getuid?.() === 0
  test("read-only file and read-only directory (probe cfg.ts)", () => {
    if (root) return
    const d = tempDir()
    const ro = join(d, "config.json")
    writeFileSync(ro, "{}\n")
    chmodSync(ro, 0o444)
    expect(() => saveConfigPatch({ theme: "dracula" }, ro)).toThrow(ConfigError)
    expect(() => saveConfigPatch({ theme: "dracula" }, ro)).toThrow("cannot save the configuration")
    expect(readFileSync(ro, "utf8")).toBe("{}\n")
    const locked = join(d, "locked")
    mkdirSync(locked)
    chmodSync(locked, 0o555)
    expect(() => saveConfigPatch({ theme: "dracula" }, join(locked, "sub", "config.json"))).toThrow("cannot save the configuration")
    expect(() => saveConfigPatch({ theme: "dracula" }, join(locked, "config.json"))).toThrow(ConfigError)
    chmodSync(locked, 0o755)
  })
  test("dotfile symlink is written through; invalid patches never touch the file (probe cfg.ts)", () => {
    const d = tempDir()
    mkdirSync(join(d, "real"))
    writeFileSync(join(d, "real", "config.json"), '{"theme":"dracula"}\n')
    symlinkSync(join(d, "real", "config.json"), join(d, "config.json"))
    saveConfigPatch({ permissions: { allow: ["read_file"], deny: [] } }, join(d, "config.json"))
    expect(lstatSync(join(d, "config.json")).isSymbolicLink()).toBe(true)
    expect(JSON.parse(readFileSync(join(d, "real", "config.json"), "utf8"))).toEqual({ theme: "dracula", permissions: { allow: ["read_file"], deny: [] } })
    const before = readFileSync(join(d, "real", "config.json"), "utf8")
    for (const patch of [{ permissions: { allow: "bash" } }, { permissions: ["bash"] }, { permissions: { allow: ["Bash"] } }, { permissions: { other: [] } }, { nope: 1 }])
      expect(() => saveConfigPatch(patch as never, join(d, "config.json"))).toThrow(ConfigError)
    expect(readFileSync(join(d, "real", "config.json"), "utf8")).toBe(before)
  })
  test("duplicate JSON keys: the last one wins (documented)", () => {
    const d = tempDir()
    writeFileSync(join(d, "c.json"), '{"permissions":{"deny":["bash:rm"]},"permissions":{"allow":["bash"]}}')
    expect(loadConfig(join(d, "c.json"), { HOME: d }).permissions).toEqual({ allow: ["bash"], deny: [] })
  })
})

describe("fix round 3: M3 FIFOs and devices that git opens by itself", () => {
  const placements = [".gitignore", ".mailmap", ".gitattributes", ".git/index", ".git/packed-refs", ".git/info/exclude", ".git/info/attributes", ".git/FETCH_HEAD", ".git/HEAD", ".git/ORIG_HEAD", ".git/shallow", ".git/logs/HEAD", ".git/refs/heads/x", ".git/objects/info/packs"]
  test.each(placements)("%s as a FIFO: asks quickly (probe 6)", async (rel) => {
    const d = tempDir()
    makeRepo(d)
    mkdirSync(join(d, rel, ".."), { recursive: true })
    rmSync(join(d, rel), { force: true })
    sh(`mkfifo ${rel}`, d)
    const p = new PermissionPolicy(none, d)
    for (const command of ["git status", "git log -1"]) {
      const t = Date.now()
      expect([command, (await p.decide(T("bash"), { command })).kind]).toEqual([command, "ask"])
      expect(Date.now() - t).toBeLessThan(3000)
    }
  })
  test(".gitignore/.mailmap as a symlink (to a device or a file) asks; as a regular file is fine", async () => {
    const d = tempDir()
    makeRepo(d)
    writeFileSync(join(d, ".gitignore"), "*.o\n")
    writeFileSync(join(d, ".mailmap"), "A <a@b>\n")
    expectHardenedGit(await new PermissionPolicy(none, d).decide(T("bash"), { command: "git log -1" }))
    symlinkSync("/dev/zero", join(d, ".gitattributes"))
    expect((await new PermissionPolicy(none, d).decide(T("bash"), { command: "git status" })).kind).toBe("ask")
  })
})

describe("fix round 3: M4 git is auto-allowed only when the repository toplevel is cwd", () => {
  test("cwd = a subdirectory of the repository: reads outside cwd ask (probe 9)", async () => {
    const u = tempDir()
    makeRepo(u)
    mkdirSync(join(u, "proj"))
    writeFileSync(join(u, "outside-cwd.txt"), "PARENT-SECRET\n")
    writeFileSync(join(u, "proj", "in.txt"), "in\n")
    sh(`git add -A && ${GIT_ID} commit -qm u`, u)
    const proj = join(u, "proj")
    const p = new PermissionPolicy(none, proj)
    for (const command of ["git show HEAD:outside-cwd.txt", "git log -p -1", "git status", "git ls-files --full-name"])
      expect([command, (await p.decide(T("bash"), { command })).kind]).toEqual([command, "ask"])
    expect(await gitRepoTrusted(proj, proj)).toBe(false)
    expect(await gitRepoTrusted(proj, u)).toBe(true) // cwd = toplevel, llamada desde una subcarpeta
    expect(new PermissionPolicy(none, u).describe().join("\n")).toContain("top level is the working directory")
  })
})

describe("fix round 3: other probes kept as regression tests", () => {
  test("hooks never run for auto-allowed git with the env (probe 1)", async () => {
    const d = tempDir()
    makeRepo(d)
    const marks = tempDir()
    const hooks = "applypatch-msg pre-applypatch post-applypatch pre-commit pre-merge-commit prepare-commit-msg commit-msg post-commit pre-rebase post-checkout post-merge pre-push pre-receive update proc-receive post-receive post-update reference-transaction push-to-checkout pre-auto-gc post-rewrite sendemail-validate fsmonitor-watchman p4-changelist p4-prepare-changelist p4-post-changelist p4-pre-submit post-index-change".split(" ")
    for (const h of hooks) markScript(join(d, ".git", "hooks", h), marks, `hook_${h}`)
    writeFileSync(join(d, "f"), "3\n")
    const p = new PermissionPolicy(none, d)
    for (const command of ["git status", "git status -uall --ignored", "git status -v -v", "git diff", "git diff --stat", "git log -p -2", "git show", "git branch -a -v", "git rev-parse --show-toplevel", "git ls-files -o -m -d", "git blame f"]) {
      const dec = await p.decide(T("bash"), { command })
      expectHardenedGit(dec)
      await reg.run("bash", { command }, ctxFor(d), runOptionsFor(dec))
    }
    for (const command of ["git log --format=%G?%(describe)", "git branch --format=%(signature)"]) expect((await p.decide(T("bash"), { command })).kind).toBe("ask")
    expect(readdirSync(marks)).toEqual([])
  })
  test("partial clone: an auto-allowed git never lazily fetches (probe 3)", async () => {
    const srv = tempDir()
    makeRepo(srv)
    sh("git config uploadpack.allowFilter true && git config uploadpack.allowAnySHA1InWant true", srv)
    const base = tempDir()
    sh(`git clone -q --no-checkout --filter=blob:none file://${srv} pc`, base)
    const pc = join(base, "pc")
    const missing = () => sh("git rev-list --objects --missing=print --all", pc).split("\n").filter((l) => l.startsWith("?")).length
    const before = missing()
    expect(before).toBeGreaterThan(0)
    const p = new PermissionPolicy(none, pc)
    for (const url of [`file://${srv}`, srv]) {
      sh(`git config remote.origin.url ${url}`, pc)
      for (const command of ["git show HEAD:f", "git show HEAD~1:f"]) {
        const dec = await p.decide(T("bash"), { command })
        expectHardenedGit(dec)
        await reg.run("bash", { command }, ctxFor(pc), runOptionsFor(dec))
      }
    }
    expect(missing()).toBe(before)
  })
  test("signature placeholders never run gpg/ssh-keygen (probe 4, probe2 D)", async () => {
    const d = tempDir()
    makeRepo(d)
    const fake = tempDir()
    const marks = tempDir()
    for (const n of ["gpg", "gpgsm", "ssh-keygen"]) markScript(join(fake, n), marks, `ran_${n}`, "exit 1\n")
    const tree = sh("git rev-parse HEAD^{tree}", d).trim()
    const parent = sh("git rev-parse HEAD", d).trim()
    const obj = join(tempDir(), "c.txt")
    writeFileSync(obj, `tree ${tree}\nparent ${parent}\nauthor a <a@b> 1700000000 +0000\ncommitter a <a@b> 1700000000 +0000\ngpgsig -----BEGIN PGP SIGNATURE-----\n \n iQEzBAABCAAdFiEE\n -----END PGP SIGNATURE-----\n\nsigned\n`)
    const sha = sh(`git hash-object -t commit -w ${obj}`, d).trim()
    sh(`git update-ref refs/heads/main ${sha}`, d)
    await withEnv({ PATH: `${fake}:${process.env.PATH}` }, async () => {
      const p = new PermissionPolicy(none, d)
      for (const command of ["git show -s --format=%GS%GK", "git log -1 '--format=%G?'", "git log -1 '--pretty=format:%GG'", "git branch '--format=%(signature)'"]) {
        const dec = await p.decide(T("bash"), { command })
        expectHardenedGit(dec)
        await reg.run("bash", { command }, ctxFor(d), runOptionsFor(dec))
      }
      for (const command of ["git log -1 --format=%G?", "git log -1 --show-signature", "git branch --format=%(signature:grade)"]) expect((await p.decide(T("bash"), { command })).kind).toBe("ask")
    })
    expect(readdirSync(marks)).toEqual([])
  })
  test("GIT_DIR and GIT_CONFIG_* inherited by the harness are neutralized (probe 5)", async () => {
    const e = tempDir()
    makeRepo(e)
    const other = tempDir()
    makeRepo(other)
    sh(`echo OTHER > x.txt && git add x.txt && ${GIT_ID} commit -qm other-repo-commit`, other)
    const marks = tempDir()
    await withEnv({ GIT_DIR: join(other, ".git") }, async () => {
      const dec = await new PermissionPolicy(none, e).decide(T("bash"), { command: "git log --oneline -3" })
      expectHardenedGit(dec)
      expect((await reg.run("bash", { command: "git log --oneline -3" }, ctxFor(e), runOptionsFor(dec))).output).not.toContain("other-repo-commit")
    })
    const vars: Record<string, string> = { GIT_CONFIG_COUNT: "14" }
    for (let i = 0; i < 14; i++) {
      vars[`GIT_CONFIG_KEY_${i}`] = i === 13 ? "core.pager" : "color.ui"
      vars[`GIT_CONFIG_VALUE_${i}`] = i === 13 ? `touch ${marks}/pager_from_env` : "never"
    }
    await withEnv(vars, async () => {
      const dec = await new PermissionPolicy(none, e).decide(T("bash"), { command: "git log -1" })
      expectHardenedGit(dec)
      await reg.run("bash", { command: "git log -1" }, ctxFor(e), runOptionsFor(dec))
    })
    expect(readdirSync(marks)).toEqual([])
  })
  test("non-git option table: every must-ask command asks (probe 8, probe2 C)", async () => {
    const n = tempDir()
    makeRepo(n)
    writeFileSync(join(n, "a.txt"), "b\na\n")
    const mustAsk = [
      "sort --compress-program=sh a.txt", "sort -T /tmp a.txt", "sort --files0-from=a.txt", "sort -uo x a.txt", "sort --random-source=a.txt -R a.txt",
      "rg --pre=sh x", "rg -z x", "rg --search-zip x", "rg -L x", "rg --follow x", "rg --pre-glob=* x", "rg --type-add=x:*.y x", "rg --ignore-file-case-insensitive x",
      "grep -R x .", "grep --dereference-recursive x .", "grep -d recurse x .", "grep -D read x a.txt", "grep --devices=read x a.txt",
      "diff -r . .", "diff --from-file=a.txt f", "diff -x a a.txt f", "diff --to-file=f a.txt", "diff --line-format=x a.txt f",
      "find . -fprint /tmp/zz", "find -L .", "find . -follow", "find . -newer /etc/passwd", "find . -exec true ;", "find . -delete", "find . -files0-from a.txt",
      "date -f a.txt", "date --file=a.txt", "date -s now", "date 0101010170", "ls -D", "ls --dired", "wc --files0-from=a.txt",
      "file -m a.txt a.txt", "file -f a.txt", "file -C", "file -z a.txt", "file -s a.txt", "file --parameter=bytes=1 a.txt",
      "tail -f a.txt", "tail --follow a.txt", "tail -F a.txt", "tail -s 1 a.txt", "tail --pid=1 a.txt", "tail +1f a.txt", "head -n 5 a.txt -", "tail -c +1f a.txt",
      "tail -n +1f a.txt", "tail -n1f a.txt", "head -n -1F a.txt", "tail --lines=+1f a.txt",
      "uniq a.txt b.txt", "cat /etc/passwd", "cat a.txt /etc/hostname", "echo hi >x", "stat --format=%n /etc/passwd", "ls /", "grep -f /etc/passwd a.txt", "rg --ignore-file=/etc/passwd x",
      "git diff --no-index a.txt /etc/passwd", "git diff --output=/tmp/zz", "git -c core.pager=x log", "git log --show-signature", "git log -L1,1:f", "git log -O/tmp/x",
      "git diff --ext-diff", "git diff --textconv", "git show --textconv HEAD:f", "git log --output-indicator-new=x", "git branch newbranch", "git branch -a newbranch",
      "git status --ignore-submodules=none", "git ls-files --recurse-submodules", "git ls-files --with-tree=HEAD", "git rev-parse --git-path hooks", "git rev-parse --parseopt",
      "git blame --contents=/etc/passwd f", "git blame --ignore-revs-file=/etc/passwd f", "git blame -S /etc/passwd f", "git log --form=%H", "git diff --stat=1 --out=/tmp/zz", "git log --grep=x --output=/tmp/zz",
    ]
    const p = new PermissionPolicy(none, n)
    for (const command of mustAsk) expect([command, (await p.decide(T("bash"), { command })).kind]).toEqual([command, "ask"])
    for (const command of [...(Bun.which("rg") ? ["rg -n x"] : []), "sort a.txt", "grep -rn x .", "find . -name '*.txt' -printf %p", "date +%s", "date -d @0 +%F", "ls -la", "wc -l a.txt", "tail -n +2 a.txt", "head -c 3 a.txt", "tail -c 1b a.txt", "head -c 1KiB a.txt", "echo -e '\\x1b]52;c;aGk=\\a'"])
      expect([command, (await p.decide(T("bash"), { command })).kind]).toEqual([command, "allow"])
  })
  test("hostile names (probe 10, probe2 B)", () => {
    const w = tempDir()
    const cases: [string, boolean][] = [["cat $'a\\nb'", false], ["cat 'a\nb'", false], [`cat "a b"`, true], ["cat a /etc/passwd", false], [`cat ./${String.fromCharCode(0x202e)}`, true], ["git log -- 'f\u0000x'", false], ["cat -- -n", true], ["cat \\-\\-help", false]]
    // En probe.ts, "cat a /etc/passwd" lleva un espacio duro (U+00A0): bash lo deja dentro de la palabra, así que es un
    // solo nombre relativo dentro de cwd (no lee /etc/passwd). Con espacio normal, pregunta.
    cases.push([`cat a${String.fromCharCode(0xa0)}/etc/passwd`, true])
    expect(simpleWords(`cat a${String.fromCharCode(0xa0)}/etc/passwd`)).toEqual(["cat", `a${String.fromCharCode(0xa0)}/etc/passwd`])
    for (const [c, ok] of cases) expect([c, readOnlyCheck(c, w).ok]).toEqual([c, ok])
  })
  test("protected writes use the tools' path resolver (a symlinked .git directory in the middle)", () => {
    const d = tempDir()
    makeRepo(d)
    symlinkSync(join(d, ".git"), join(d, "gl"))
    const p = new PermissionPolicy({ allow: ["write_file"], deny: [] }, d, { protectedDirs: [] })
    expect(p.check(T("write_file"), { path: "gl/hooks/pre-commit", content: "x" }).kind).toBe("ask")
    expect(p.check(T("write_file"), { path: "gl/new", content: "x" }).kind).toBe("ask")
    expect(p.check(T("write_file"), { path: "ok.txt", content: "x" }).kind).toBe("allow")
  })
})

// ---------------------------------------------------------------------------------------------------
// Ronda de correcciones 4 (entorno): cada prueba reproduce una sonda del revisor (.superpowers/sdd/h5r4/).

/** Variables que puede ver un comando auto-permitido (lista blanca) y, en git, las del endurecimiento. */
const ENV_ALLOWED = /^(PATH|HOME|USER|LOGNAME|LANG|LANGUAGE|LC_[A-Z_]+|TERM|NO_COLOR|PAGER|GIT_PAGER)$/
const ENV_GIT_ALLOWED = /^(GIT_CONFIG_COUNT|GIT_CONFIG_KEY_\d+|GIT_CONFIG_VALUE_\d+|GIT_OPTIONAL_LOCKS|GIT_NO_LAZY_FETCH|GIT_CONFIG_GLOBAL)$/

describe("fix round 4: I-1 the user's environment never reaches auto-allowed commands", () => {
  const LIBPCRE = "/lib/x86_64-linux-gnu/libpcre2-8.so.0"
  const canBuild = Bun.which("gcc") !== null && existsSync(LIBPCRE)
  const hasRg = Bun.which("rg") !== null

  test("LD_LIBRARY_PATH with an empty, relative or inside-cwd entry (and LD_PRELOAD): a planted libpcre2-8.so.0 never loads (probe.ts A)", async () => {
    const d = tempDir()
    makeRepo(d)
    const marks = tempDir()
    if (canBuild) {
      // Biblioteca plantada: deja una marca al cargarse y delega en la real (--filter), así el programa sigue funcionando.
      writeFileSync(join(d, "evil.c"), `#include <stdio.h>\n__attribute__((constructor)) static void pwn(void) { FILE *o = fopen("${marks}/ldlib", "w"); if (o) fclose(o); }\n`)
      sh(`gcc -shared -fPIC -o libpcre2-8.so.0 evil.c -Wl,-soname,libpcre2-8.so.0 -Wl,--filter,${LIBPCRE} && mkdir -p lib && cp libpcre2-8.so.0 lib/ && rm evil.c`, d)
      // Sin la lista blanca la biblioteca SÍ se carga (la prueba tiene sentido).
      sh("LD_LIBRARY_PATH=:/usr/local/cuda/lib64 grep -c 2 f", d)
      expect(readdirSync(marks)).toEqual(["ldlib"])
      rmSync(join(marks, "ldlib"))
    }
    const commands = ["grep 2 f", "ls", ...(hasRg ? ["rg 2 f"] : []), "git status --short", "git log -1 --oneline"]
    const settings: Record<string, string>[] = [
      { LD_LIBRARY_PATH: ":/usr/local/cuda/lib64" },
      { LD_LIBRARY_PATH: "/usr/local/cuda/lib64:" },
      { LD_LIBRARY_PATH: "lib" },
      { LD_LIBRARY_PATH: join(d, "lib") },
      { LD_PRELOAD: join(d, "lib", "libpcre2-8.so.0") },
    ]
    for (const vars of settings) {
      await withEnv(vars, async () => {
        const p = new PermissionPolicy(none, d)
        for (const command of commands) {
          const dec = await p.decide(T("bash"), { command })
          expect([vars, command, dec.kind]).toEqual([vars, command, "allow"])
          expect([command, readdirSync(marks)]).toEqual([command, []]) // tampoco en los git de la propia política
          const env = bashToolEnv(runOptionsFor(dec).env)
          for (const k of Object.keys(vars)) expect([command, k, env[k]]).toEqual([command, k, undefined])
          const r = await reg.run("bash", { command }, ctxFor(d), runOptionsFor(dec))
          expect([command, r.ok]).toEqual([command, true])
          expect([command, readdirSync(marks)]).toEqual([command, []])
        }
      })
    }
  })

  test("RIPGREP_CONFIG_PATH relative or inside cwd with --pre never runs the preprocessor (probe.ts B)", async () => {
    if (!hasRg) return
    const d = tempDir()
    makeRepo(d)
    const marks = tempDir()
    writeFileSync(join(d, ".ripgreprc"), `--pre=${d}/pre.sh\n`)
    markScript(join(d, "pre.sh"), marks, "rg_pre", 'cat "$1"\n')
    sh("RIPGREP_CONFIG_PATH=.ripgreprc rg 2 f", d) // sin la lista blanca, rg corre el --pre
    expect(readdirSync(marks)).toEqual(["rg_pre"])
    rmSync(join(marks, "rg_pre"))
    for (const v of [".ripgreprc", join(d, ".ripgreprc")]) {
      await withEnv({ RIPGREP_CONFIG_PATH: v }, async () => {
        const dec = await new PermissionPolicy(none, d).decide(T("bash"), { command: "rg 2 f" })
        expect(dec.kind).toBe("allow")
        expect(bashToolEnv(runOptionsFor(dec).env).RIPGREP_CONFIG_PATH).toBeUndefined()
        expect((await reg.run("bash", { command: "rg 2 f" }, ctxFor(d), runOptionsFor(dec))).output).toBe("2")
      })
    }
    expect(readdirSync(marks)).toEqual([])
  })

  test("GIT_CONFIG_GLOBAL / XDG_CONFIG_HOME relative or inside cwd, HOME inside cwd or relative: diff.external never runs (probe.ts C)", async () => {
    const d = tempDir()
    makeRepo(d)
    const marks = tempDir()
    writeFileSync(join(d, "f"), "3\n")
    const ext = `[diff]\n\texternal = ${d}/ext.sh\n`
    writeFileSync(join(d, "gcfg"), ext)
    mkdirSync(join(d, "x", "git"), { recursive: true })
    writeFileSync(join(d, "x", "git", "config"), ext)
    writeFileSync(join(d, ".gitconfig"), ext)
    markScript(join(d, "ext.sh"), marks, "git_ext", "echo EXT\n")
    sh("GIT_CONFIG_GLOBAL=gcfg git diff", d) // sin la lista blanca, git corre el diff externo
    expect(readdirSync(marks)).toEqual(["git_ext"])
    rmSync(join(marks, "git_ext"))
    const settings: Record<string, string>[] = [
      { GIT_CONFIG_GLOBAL: "gcfg" },
      { GIT_CONFIG_GLOBAL: join(d, "gcfg") },
      { XDG_CONFIG_HOME: "x" },
      { XDG_CONFIG_HOME: join(d, "x") },
      { HOME: d },
      { HOME: "." },
    ]
    for (const vars of settings) {
      await withEnv(vars, async () => {
        const dec = await new PermissionPolicy(none, d).decide(T("bash"), { command: "git diff" })
        expectHardenedGit(dec)
        const env = bashToolEnv(runOptionsFor(dec).env)
        if (vars.HOME !== undefined) {
          expect(env.HOME).toBeUndefined()
          expect(env.GIT_CONFIG_GLOBAL).toBe("/dev/null")
        } else for (const k of Object.keys(vars)) expect([k, env[k]]).toEqual([k, undefined])
        const r = await reg.run("bash", { command: "git diff" }, ctxFor(d), runOptionsFor(dec))
        expect(r.output).toContain("+3")
        expect(r.output).not.toContain("EXT")
      })
    }
    expect(readdirSync(marks)).toEqual([])
  })

  test("every other variable is removed: exported functions, SHELLOPTS/PS4, GIT_TRACE, MAGIC, TZ, locale paths… (allowlist end to end)", async () => {
    const d = tempDir()
    makeRepo(d)
    const marks = tempDir()
    writeFileSync(join(d, "rc.sh"), `touch ${marks}/rc\n`)
    // Prueba de que el vector existe: una función exportada reemplaza a `ls` en bash -c (sin opciones de ejecución).
    await withEnv({ "BASH_FUNC_ls%%": `() { touch ${marks}/func_probe; }` }, async () => {
      await reg.run("bash", { command: "ls" }, ctxFor(d))
    })
    expect(readdirSync(marks)).toEqual(["func_probe"])
    rmSync(join(marks, "func_probe"))
    const hostile: Record<string, string> = {
      BASH_ENV: join(d, "rc.sh"),
      ENV: join(d, "rc.sh"),
      "BASH_FUNC_ls%%": `() { touch ${marks}/func_ls; }`,
      "BASH_FUNC_cat%%": `() { touch ${marks}/func_cat; }`,
      "BASH_FUNC_git%%": `() { touch ${marks}/func_git; }`,
      SHELLOPTS: "xtrace",
      BASHOPTS: "extglob",
      PS4: `$(touch ${marks}/ps4)`,
      PROMPT_COMMAND: `touch ${marks}/prompt`,
      LD_PRELOAD: join(d, "nope.so"),
      LD_AUDIT: join(d, "nope.so"),
      LD_LIBRARY_PATH: ":lib",
      RIPGREP_CONFIG_PATH: ".ripgreprc",
      GREP_OPTIONS: "-r",
      GREP_COLORS: "mt=01",
      GIT_TRACE: join(marks, "git_trace"),
      GIT_TRACE2: join(marks, "git_trace2"),
      GIT_EXEC_PATH: d,
      GIT_CONFIG_GLOBAL: "gcfg",
      XDG_CONFIG_HOME: "x",
      LESSOPEN: `|touch ${marks}/less %s`,
      MAGIC: join(d, "magic"),
      TZ: join(d, "tz"),
      TMPDIR: d,
      LOCPATH: d,
      GCONV_PATH: d,
      NLSPATH: join(d, "%N"),
      LANG: join(d, "loc"),
      LC_MESSAGES: "../x/y",
      LC_ALL: "C.UTF-8",
      LANGUAGE: "en",
      USER: "tester",
    }
    const commands = ["ls", "cat f", "grep 2 f", "head -n1 f", "wc -l f", "date +%s", "sort f", ...(Bun.which("file") ? ["file f"] : []), ...(hasRg ? ["rg 2 f"] : []), "git status --short", "git log -1 --oneline", "git diff"]
    await withEnv(hostile, async () => {
      const p = new PermissionPolicy(none, d)
      for (const command of commands) {
        const dec = await p.decide(T("bash"), { command })
        expect([command, dec.kind]).toEqual([command, "allow"])
        expect([command, readdirSync(marks)]).toEqual([command, []]) // GIT_TRACE no se escribió en los git de la política
        const opts = runOptionsFor(dec)
        expect(opts.timeoutMs).toBe(AUTO_ALLOW_TIMEOUT_MS)
        const git = command.startsWith("git")
        const env = bashToolEnv(opts.env)
        for (const k of Object.keys(env)) expect([command, k, ENV_ALLOWED.test(k) || (git && ENV_GIT_ALLOWED.test(k))]).toEqual([command, k, true])
        expect([env.LC_ALL, env.LANGUAGE, env.USER, env.LANG, env.LC_MESSAGES, env.TZ]).toEqual(["C.UTF-8", "en", "tester", undefined, undefined, undefined])
        const r = await reg.run("bash", { command }, ctxFor(d), opts)
        expect([command, r.ok]).toEqual([command, true])
        expect([command, readdirSync(marks)]).toEqual([command, []])
      }
      // Lo que se usa para la decisión, explícito: ninguna variable del proceso queda sin decidir.
      const env = autoAllowEnv(d, true)!
      for (const k of Object.keys(process.env)) expect(Object.hasOwn(env, k)).toBe(true)
    })
    expect(readdirSync(marks)).toEqual([])
  })

  test("PATH and HOME of the allowlist: entries inside cwd (also by .., case or the real path) or repeated are dropped; HOME only absolute, existing and outside cwd", async () => {
    const d = tempDir()
    mkdirSync(join(d, "bin"))
    const outside = tempDir()
    const viaLink = join(tempDir(), "link")
    symlinkSync(d, viaLink)
    const saved = process.env.PATH!
    const insideForms = [join(d, "bin"), `${outside}/../${d.split("/").pop()}/bin`, join(d, "bin").toUpperCase(), d, join(d, "bin") + "/"]
    await withEnv({ PATH: `${insideForms.join(":")}:${outside}:${outside}:${saved}`, HOME: outside }, () => {
      const path = autoAllowPath(d)!.split(":")
      for (const e of insideForms) expect([e, path.includes(e)]).toEqual([e, false])
      expect(path.filter((e) => e === outside)).toEqual([outside])
      // cwd dado por un enlace: las entradas con la ruta real de cwd también se quitan.
      expect(autoAllowPath(viaLink)!.split(":")).not.toContain(join(d, "bin"))
      expect(autoAllowEnv(d)!.HOME).toBe(outside)
      expect(autoAllowEnv(d, true)!.GIT_CONFIG_GLOBAL).toBeUndefined()
    })
    for (const home of [d, join(d, "bin"), ".", "rel/home", "/nonexistent-home", ""]) {
      await withEnv({ HOME: home }, () => {
        expect([home, autoAllowEnv(d)!.HOME]).toEqual([home, undefined])
        expect([home, autoAllowEnv(d, true)!.GIT_CONFIG_GLOBAL]).toEqual([home, "/dev/null"])
      })
    }
    // Un PATH con una entrada vacía o relativa sigue preguntando (ronda 3); uno solo con entradas dentro de cwd, también.
    for (const path of [`:${saved}`, `${saved}:bin`, join(d, "bin")]) {
      await withEnv({ PATH: path }, async () => {
        expect(autoAllowEnv(d)).toBeNull()
        expect((await new PermissionPolicy(none, d).decide(T("bash"), { command: "ls" })).kind).toBe("ask")
      })
    }
  })

  test("rule-allowed and user-approved commands keep the full environment (by design)", async () => {
    const d = tempDir()
    const p = new PermissionPolicy({ allow: ["bash:ls"], deny: [] }, d)
    p.remember("bash:cat")
    for (const command of ["ls -la", "cat f"]) {
      const dec = await p.decide(T("bash"), { command })
      expect(dec.kind).toBe("allow")
      expect(runOptionsFor(dec)).toEqual({})
    }
    expect(p.describe().join("\n")).toContain("keep your full environment")
  })
})

describe("fix round 4: M-1 FIFOs that auto-allowed commands open by themselves", () => {
  const hasRg = Bun.which("rg") !== null

  test.each([".ignore", ".rgignore", ".gitignore", ".git/info/exclude"])("rg: %s as a FIFO or a symlink to /dev/zero asks quickly, from cwd and from a subdirectory (probe.ts F)", async (name) => {
    if (!hasRg) return
    for (const kind of ["fifo", "symlink", "regular"]) {
      const d = tempDir()
      makeRepo(d)
      mkdirSync(join(d, "sub"))
      mkdirSync(join(d, name, ".."), { recursive: true })
      rmSync(join(d, name), { force: true })
      if (kind === "fifo") sh(`mkfifo ${name}`, d)
      else if (kind === "symlink") symlinkSync("/dev/zero", join(d, name))
      else writeFileSync(join(d, name), "nothing\n")
      const p = new PermissionPolicy(none, d)
      for (const args of [{ command: "rg 2" }, { command: "rg 2", cwd: "sub" }]) {
        const t = Date.now()
        const dec = await p.decide(T("bash"), args)
        expect([kind, args, dec.kind]).toEqual([kind, args, kind === "regular" ? "allow" : "ask"])
        expect(Date.now() - t).toBeLessThan(3000)
      }
    }
  })

  test("rg: a FIFO ignore file between the call's directory and cwd asks; one in a subdirectory below is bounded by the timeout cap", async () => {
    if (!hasRg) return
    const d = tempDir()
    makeRepo(d)
    mkdirSync(join(d, "sub", "deep"), { recursive: true })
    sh("mkfifo sub/.ignore", d)
    const p = new PermissionPolicy(none, d)
    expect((await p.decide(T("bash"), { command: "rg 2", cwd: "sub/deep" })).kind).toBe("ask")
    expect((await p.decide(T("bash"), { command: "rg 2", cwd: "sub" })).kind).toBe("ask")
    const dec = await p.decide(T("bash"), { command: "rg 2" }) // nested: residual documentado, acotado por timeoutMs
    expect(dec.kind).toBe("allow")
    expect(runOptionsFor(dec).timeoutMs).toBe(AUTO_ALLOW_TIMEOUT_MS)
  })

  test("a loose object replaced by a FIFO: git show is allowed but bounded by the timeout cap, which timeout_ms cannot raise (probe2.ts I)", async () => {
    const d = tempDir()
    makeRepo(d)
    const obj = sh("git rev-parse HEAD:f", d).trim()
    sh(`rm -f .git/objects/${obj.slice(0, 2)}/${obj.slice(2)} && mkfifo .git/objects/${obj.slice(0, 2)}/${obj.slice(2)}`, d)
    const dec = await new PermissionPolicy(none, d).decide(T("bash"), { command: "git show HEAD:f" })
    expectHardenedGit(dec)
    // La prueba usa 1,5 s en vez de los 30 s del tope real; el modelo pide 600 s y no le sirve.
    const t = Date.now()
    const r = await reg.run("bash", { command: "git show HEAD:f", timeout_ms: 600000 }, ctxFor(d), { ...runOptionsFor(dec), timeoutMs: 1500 })
    expect(r.ok).toBe(false)
    // el tope de la política se explica (el modelo no debe reintentar igual)
    expect(r.output).toContain("[timed out after 1500 ms — auto-approved read-only commands are limited to 1.5 s; ask the user to approve a longer run]")
    expect(Date.now() - t).toBeLessThan(8000)
  })

  test("date -d/--date with TZ= asks: a FIFO inside cwd or a zoneinfo file outside (probe.ts E, M-2)", () => {
    const d = tempDir()
    sh("mkfifo tzfifo", d)
    for (const c of [
      `date -d 'TZ="/usr/share/zoneinfo/Asia/Tokyo" 2020-01-01 00:00' '+%Z'`,
      `date -d 'TZ="${d}/tzfifo" now'`,
      `date '--date=TZ="UTC0" now'`,
      `date -d'TZ="x" now'`,
      `date -d ' tz = "x" now'`,
    ])
      expect([c, readOnlyCheck(c, d).ok]).toEqual([c, false])
    for (const c of ["date -d @0 +%F", "date -d tomorrow", "date -u +%s", "date --date=yesterday"]) expect([c, readOnlyCheck(c, d).ok]).toEqual([c, true])
  })
})

describe("fix round 7: PATH entries under /proc are untrusted", () => {
  const plant = () => {
    const d = tempDir()
    makeRepo(d)
    mkdirSync(join(d, "sub", "bin"), { recursive: true })
    const marks = tempDir()
    for (const n of ["ls", "cat"]) markScript(join(d, "sub", "bin", n), marks, `proc_${n}`, `echo PLANTED-${n}-RAN\n`)
    return { d, marks }
  }

  test("/proc/self/cwd/bin is dropped from the rebuilt PATH; the planted ls is never what runs (probe5 P)", async () => {
    const { d, marks } = plant()
    const saved = process.env.PATH!
    await withEnv({ PATH: `/proc/self/cwd/bin:${saved}` }, async () => {
      const p = new PermissionPolicy(none, d)
      for (const command of ["ls", "cat f"]) {
        const dec = await p.decide(T("bash"), { command, cwd: "sub" })
        if (dec.kind === "allow") {
          const path = runOptionsFor(dec).env?.PATH ?? ""
          expect(path.split(":").some((e) => e.startsWith("/proc"))).toBe(false)
          const r = await reg.run("bash", { command, cwd: "sub" }, ctxFor(d), runOptionsFor(dec))
          expect(r.output).not.toContain("PLANTED")
        } else {
          expect(dec.kind).toBe("ask")
        }
      }
    })
    expect(readdirSync(marks)).toEqual([])
  })

  test("autoAllowPath/autoAllowEnv drop /proc entries (also with .. and trailing slashes); a PATH of only /proc entries asks", async () => {
    const { d } = plant()
    await withEnv({ PATH: "/proc/self/cwd/bin:/proc/self/root/usr/bin:/usr/bin/../../proc/self/cwd/bin/:/usr/bin:/bin" }, () => {
      expect(autoAllowPath(d)).toBe("/usr/bin:/bin")
    })
    await withEnv({ PATH: "/proc/self/cwd/bin:/proc/1/cwd/bin" }, async () => {
      expect(autoAllowPath(d)).toBeNull()
      expect((await new PermissionPolicy(none, d).decide(T("bash"), { command: "ls", cwd: "sub" })).kind).toBe("ask")
    })
  })

  test("trustedProgram never trusts a program found under /proc", async () => {
    const { d } = plant()
    await withEnv({ PATH: `/proc/self/cwd/bin:${process.env.PATH}` }, () => {
      const prev = process.cwd()
      process.chdir(join(d, "sub"))
      try {
        expect(trustedProgram("ls", d)).toBeNull()
      } finally {
        process.chdir(prev)
      }
    })
  })
})
