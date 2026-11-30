// Permisos (spec §4.5): lectura libre dentro del directorio de trabajo; escribir, editar y bash
// preguntan, salvo reglas explícitas (config o "siempre en esta sesión") o comandos de solo lectura.
//
// Comandos de solo lectura: lista de comandos y, por cada uno, lista de opciones PERMITIDAS (una opción
// que no esté en la lista, o una abreviatura GNU como --outp, hace que se pregunte). Toda ruta (operandos
// y valores de opciones que son rutas) debe quedar dentro del cwd, resuelta desde el `cwd` de la llamada.
// Los git de solo lectura llevan además un entorno que neutraliza la configuración que ejecuta programas
// (Decision.env, que el agente pasa a la herramienta bash en RunOptions.env).
//
// Reglas "deny" de bash: se comparan con las palabras ya sin comillas, quitando envolturas (env, sudo,
// command, nohup, VAR=x…) y rutas (/usr/bin/git → git) y, para git, las opciones globales (-c, -C…).
// Son de mejor esfuerzo bajo una regla "bash" que lo permite todo: un intérprete (python -c, sh -c con
// texto armado, alias de git…) puede ejecutar cualquier cosa. Si existe alguna regla deny de bash y el
// comando tiene sintaxis que no se puede analizar ($, `, ;, |…) o menciona el prefijo negado en otro
// lugar, se pregunta en vez de permitir.
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs"
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path"
import { configPath } from "./config"
import type { Args, Tool } from "./tools/types"
import { isInside, resolvePath } from "./tools/util"

export type Decision =
  /** `env`: variables para la herramienta bash (RunOptions.env); el agente debe pasarlas tal cual. */
  | { kind: "allow"; reason: string; env?: Record<string, string | undefined> }
  | { kind: "deny"; reason: string }
  | { kind: "ask"; rule: string }

export type PermissionAnswer = "once" | "session" | "deny"

// ---------------------------------------------------------------------------------------------------
// Palabras de un comando

export interface ParsedCommand {
  /** Palabras con las comillas y barras invertidas ya quitadas. */
  words: string[]
  /** Alguna palabra tiene comodines sin comillas (* ? [) o llaves que bash expande ({a,b}, {1..3}). */
  glob: boolean
  /** Alguna palabra tiene una ~ que bash expande (al inicio, o tras = o :). */
  tilde: boolean
}

/** Caracteres que hacen que el comando no sea "simple": tuberías, listas, redirecciones, expansiones, subshells. */
const SHELL_META = new Set([";", "&", "|", "<", ">", "(", ")", "`", "$"])

/**
 * Divide un comando en palabras como bash (solo espacio y tabulador separan; otros espacios Unicode son
 * parte de la palabra). null si tiene sintaxis que no se analiza aquí: metacaracteres, $ o ` (también
 * entre comillas dobles), comillas sin cerrar, saltos de línea u otros caracteres de control, o un
 * comentario (# al inicio de una palabra).
 */
export function parseCommand(command: string): ParsedCommand | null {
  const words: string[] = []
  let glob = false
  let tilde = false
  let cur = ""
  let skel = "" // la palabra con lo entrecomillado reemplazado por \0, para ver qué expande bash
  let inWord = false
  const end = () => {
    if (!inWord) return
    if (/[*?[]/.test(skel) || /\{[^]*(,|\.\.)[^]*\}/.test(skel)) glob = true
    if (skel.startsWith("~") || /[=:]~/.test(skel)) tilde = true
    words.push(cur)
    cur = ""
    skel = ""
    inWord = false
  }
  const s = command
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]!
    const code = ch.charCodeAt(0)
    if (ch === " " || ch === "\t") {
      end()
      continue
    }
    if (code < 0x20 || code === 0x7f) return null
    if (SHELL_META.has(ch)) return null
    if (ch === "#" && !inWord) return null
    inWord = true
    if (ch === "'") {
      const j = s.indexOf("'", i + 1)
      if (j < 0) return null
      const lit = s.slice(i + 1, j)
      if (/[\x00-\x08\x0a-\x1f\x7f]/.test(lit)) return null
      cur += lit
      skel += "\0".repeat(lit.length)
      i = j
      continue
    }
    if (ch === '"') {
      let j = i + 1
      for (; j < s.length && s[j] !== '"'; j++) {
        const c = s[j]!
        const cc = c.charCodeAt(0)
        if (c === "$" || c === "`" || (cc < 0x20 && c !== "\t") || cc === 0x7f) return null
        if (c === "\\") {
          const n = s[j + 1]
          if (n === undefined) return null
          if (n === '"' || n === "\\") {
            cur += n
            j++
          } else if (n === "$" || n === "`" || n === "\n") return null
          else cur += "\\"
        } else cur += c
        skel += "\0"
      }
      if (j >= s.length) return null
      i = j
      continue
    }
    if (ch === "\\") {
      const n = s[i + 1]
      if (n === undefined) return null
      const nc = n.charCodeAt(0)
      if (nc < 0x20 || nc === 0x7f) return null
      cur += n
      skel += "\0"
      i++
      continue
    }
    cur += ch
    skel += ch
  }
  end()
  return words.length ? { words, glob, tilde } : null
}

/** Las palabras de un comando simple; null si usa sintaxis de shell (tuberías, redirecciones, $…). */
export function simpleWords(command: string): string[] | null {
  return parseCommand(command)?.words ?? null
}

// ---------------------------------------------------------------------------------------------------
// Lista de comandos de solo lectura, con sus opciones permitidas

/** Tipo del valor de una opción: "path" se comprueba con isInside; "text" es libre. */
type Val = "path" | "text"

interface CmdSpec {
  /** Letras sin argumento (se pueden juntar: -la). */
  flags?: string
  /** Letras con argumento obligatorio, pegado (-n5) o en la palabra siguiente (-n 5). */
  arg?: Record<string, Val>
  /** Letras con argumento opcional, solo pegado (-U3, -uno). */
  optArg?: Record<string, Val>
  /** Opciones largas sin argumento. Se comparan exactas: nada de abreviaturas GNU. */
  long?: string[]
  /** Opciones largas con argumento obligatorio (--n=v o --n v). */
  longArg?: Record<string, Val>
  /** Opciones largas con argumento opcional (--n o --n=v). */
  longOpt?: Record<string, Val>
  /** Acepta -NUM (head -5, grep -3, git log -5). */
  digits?: boolean
  /** Qué son los operandos. */
  operands: "paths" | "text" | "none" | "pattern-paths" | "date" | "one-path" | "files" | "git" | "git-branch"
}

interface ParsedOpts {
  /** Nombre canónico de cada opción usada ("-n", "--lines") y su valor. */
  opts: { name: string; value?: string }[]
  operands: string[]
}

/** Analiza las opciones de un comando contra su lista; null si hay alguna que no está permitida. */
function parseOpts(spec: CmdSpec, args: string[], check: (v: string, kind: Val) => boolean): ParsedOpts | null {
  const opts: ParsedOpts["opts"] = []
  const operands: string[] = []
  const take = (name: string, kind: Val, value: string | undefined): boolean => {
    if (value === undefined || !check(value, kind)) return false
    opts.push({ name, value })
    return true
  }
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!
    if (a === "--") {
      operands.push(...args.slice(i + 1))
      break
    }
    if (a === "-" || !a.startsWith("-")) {
      operands.push(a)
      continue
    }
    if (a.startsWith("--")) {
      const eq = a.indexOf("=")
      const name = eq < 0 ? a.slice(2) : a.slice(2, eq)
      const value = eq < 0 ? undefined : a.slice(eq + 1)
      if (spec.long?.includes(name) && value === undefined) opts.push({ name: "--" + name })
      else if (spec.longArg && Object.hasOwn(spec.longArg, name)) {
        if (!take("--" + name, spec.longArg[name]!, value ?? args[++i])) return null
      } else if (spec.longOpt && Object.hasOwn(spec.longOpt, name)) {
        if (value === undefined) opts.push({ name: "--" + name })
        else if (!take("--" + name, spec.longOpt[name]!, value)) return null
      } else return null
      continue
    }
    if (spec.digits && /^-\d+$/.test(a)) {
      opts.push({ name: "-NUM", value: a.slice(1) })
      continue
    }
    for (let j = 1; j < a.length; j++) {
      const c = a[j]!
      if (spec.flags?.includes(c)) {
        opts.push({ name: "-" + c })
        continue
      }
      if (spec.arg && Object.hasOwn(spec.arg, c)) {
        const rest = a.slice(j + 1)
        if (!take("-" + c, spec.arg[c]!, rest !== "" ? rest : args[++i])) return null
        break
      }
      if (spec.optArg && Object.hasOwn(spec.optArg, c)) {
        const rest = a.slice(j + 1)
        if (rest === "") opts.push({ name: "-" + c })
        else if (!take("-" + c, spec.optArg[c]!, rest)) return null
        break
      }
      return null
    }
  }
  return { opts, operands }
}

const T: Val = "text"
const P: Val = "path"
const texts = (s: string): Record<string, Val> => Object.fromEntries(s.split(" ").map((k) => [k, T]))

/** Comandos de solo lectura (GNU coreutils, grep, ripgrep, findutils, git). */
const READ_ONLY: Record<string, CmdSpec> = {
  ls: {
    flags: "aAbBcCdfFgGhHiklmnNopqQrRsStuUvxX1Z",
    long: "all almost-all escape directory human-readable si inode numeric-uid-gid literal recursive reverse size full-time group-directories-first ignore-backups no-group dereference-command-line quote-name hide-control-chars show-control-chars".split(" "),
    longArg: texts("sort time-style quoting-style format time width ignore hide indicator-style block-size tabsize"),
    longOpt: texts("color classify hyperlink"),
    operands: "paths",
  },
  cat: { flags: "AbeEnstTuv", long: "show-all number-nonblank show-ends number squeeze-blank show-tabs show-nonprinting".split(" "), operands: "paths" },
  head: { flags: "qvz", arg: texts("n c"), long: ["quiet", "silent", "verbose", "zero-terminated"], longArg: texts("lines bytes"), digits: true, operands: "paths" },
  tail: { flags: "qvz", arg: texts("n c"), long: ["quiet", "silent", "verbose", "zero-terminated"], longArg: texts("lines bytes"), digits: true, operands: "paths" },
  wc: { flags: "cmlwL", long: ["bytes", "chars", "lines", "words", "max-line-length"], longArg: texts("total"), operands: "paths" },
  pwd: { flags: "LP", operands: "none" },
  echo: { flags: "neE", operands: "text" },
  which: { flags: "as", operands: "text" },
  file: {
    flags: "bhiLkNnprszE0",
    arg: texts("F e"),
    long: "brief mime mime-type mime-encoding dereference no-dereference keep-going no-pad print0 raw special-files uncompress extension".split(" "),
    longArg: texts("separator exclude"),
    operands: "paths",
  },
  stat: { flags: "Lft", arg: texts("c"), long: ["dereference", "file-system", "terse"], longArg: texts("format printf"), operands: "paths" },
  tree: {
    flags: "adfxiqNQpugshDFvtcrUCnAJXS",
    arg: texts("L P I"),
    long: "noreport dirsfirst filesfirst prune matchdirs ignore-case du si inodes device".split(" "),
    longArg: texts("charset filelimit timefmt sort"),
    operands: "paths",
  },
  grep: {
    flags: "iyvnclLhHoqswxrEFGPaIzZbUT",
    arg: { e: T, f: P, m: T, A: T, B: T, C: T },
    long: "ignore-case no-ignore-case invert-match line-number count files-with-matches files-without-match no-filename with-filename only-matching quiet silent no-messages word-regexp line-regexp recursive extended-regexp fixed-strings basic-regexp perl-regexp text null null-data byte-offset initial-tab line-buffered".split(" "),
    longArg: { regexp: T, file: P, "exclude-from": P, "max-count": T, "after-context": T, "before-context": T, context: T, include: T, exclude: T, "exclude-dir": T, "binary-files": T, label: T },
    longOpt: texts("color colour"),
    digits: true,
    operands: "pattern-paths",
  },
  rg: {
    flags: "acFHIilnNopqsSuUvwx0.",
    arg: { e: T, f: P, g: T, t: T, T: T, m: T, A: T, B: T, C: T, j: T, M: T, d: T, E: T, r: T },
    long: "hidden no-hidden no-ignore no-ignore-vcs no-ignore-parent no-ignore-dot no-ignore-global no-ignore-files files files-with-matches files-without-match count count-matches json vimgrep heading no-heading line-number no-line-number with-filename no-filename fixed-strings ignore-case smart-case case-sensitive word-regexp line-regexp multiline multiline-dotall invert-match only-matching text stats trim no-messages null quiet column no-column byte-offset one-file-system no-config pcre2 crlf passthru no-follow".split(" "),
    longArg: { regexp: T, file: P, glob: T, iglob: T, type: T, "type-not": T, "max-count": T, "after-context": T, "before-context": T, context: T, "max-depth": T, "max-filesize": T, "max-columns": T, sort: T, sortr: T, threads: T, encoding: T, replace: T, color: T, colors: T, "ignore-file": P, engine: T, "path-separator": T },
    operands: "pattern-paths",
  },
  sort: {
    flags: "bcCdfgiMhnrsuVz",
    arg: texts("k t"),
    long: "ignore-leading-blanks dictionary-order ignore-case general-numeric-sort ignore-nonprinting month-sort human-numeric-sort numeric-sort reverse version-sort stable unique zero-terminated debug".split(" "),
    longArg: texts("key field-separator sort"),
    longOpt: texts("check"),
    operands: "paths",
  },
  uniq: { flags: "cdDiuz", arg: texts("f s w"), long: ["count", "repeated", "unique", "ignore-case", "zero-terminated"], longArg: texts("skip-fields skip-chars check-chars"), longOpt: texts("all-repeated group"), operands: "one-path" },
  diff: {
    flags: "abBdEiNpqstTuwyZ",
    arg: { U: T, C: T, W: T, I: T, F: T, L: T },
    long: "text ignore-case ignore-all-space ignore-space-change ignore-blank-lines ignore-tab-expansion ignore-trailing-space strip-trailing-cr brief report-identical-files side-by-side minimal speed-large-files expand-tabs initial-tab suppress-common-lines show-c-function new-file unidirectional-new-file left-column suppress-blank-empty no-dereference normal".split(" "),
    longArg: { label: T, width: T, "ignore-matching-lines": T, "show-function-line": T, tabsize: T },
    longOpt: texts("unified context color"),
    operands: "files",
  },
  date: { flags: "uR", arg: { d: T, r: P }, optArg: texts("I"), long: ["utc", "universal", "rfc-email", "debug"], longArg: { date: T, reference: P, "rfc-3339": T }, longOpt: texts("iso-8601"), operands: "date" },
}

/** Primarias de find permitidas: sin argumento, o con un argumento de texto o de ruta. */
const FIND_NOARG = new Set("-print -print0 -prune -quit -true -false -not -and -or -a -o -empty -readable -writable -executable -nouser -nogroup -ls -depth -mount -xdev -daystart -noleaf -ignore_readdir_race -noignore_readdir_race -warn -nowarn ! , ( )".split(" "))
const FIND_TEXT = new Set("-name -iname -path -ipath -wholename -iwholename -regex -iregex -lname -ilname -type -xtype -maxdepth -mindepth -size -mtime -mmin -atime -amin -ctime -cmin -perm -user -group -uid -gid -links -inum -printf -regextype -used".split(" "))
const FIND_PATH = new Set(["-newer", "-anewer", "-cnewer", "-samefile"])

function findReadOnly(args: string[], inside: (p: string) => boolean): boolean {
  let i = 0
  // Opciones iniciales: -H y -P (no -L, que sigue enlaces; no -D ni -O).
  while (i < args.length && (args[i] === "-H" || args[i] === "-P")) i++
  // Puntos de partida: hasta la primera palabra de la expresión.
  for (; i < args.length; i++) {
    const a = args[i]!
    if (a.startsWith("-") || a === "!" || a === "(" || a === ")" || a === ",") break
    if (!inside(a)) return false
  }
  for (; i < args.length; i++) {
    const a = args[i]!
    if (FIND_NOARG.has(a)) continue
    if (FIND_TEXT.has(a)) {
      if (++i >= args.length) return false
      continue
    }
    if (FIND_PATH.has(a)) {
      if (++i >= args.length || !inside(args[i]!)) return false
      continue
    }
    return false
  }
  return true
}

// git: subcomandos de solo lectura y sus opciones

const GIT_DIFF_LONG = "patch no-patch raw patch-with-raw patch-with-stat numstat shortstat summary name-only name-status full-index no-color exit-code quiet no-renames text ignore-all-space ignore-space-change ignore-space-at-eol ignore-cr-at-eol ignore-blank-lines minimal patience histogram no-ext-diff no-textconv no-prefix function-context compact-summary find-copies-harder irreversible-delete".split(" ")
const GIT_DIFF_LONGOPT = texts("stat dirstat color color-moved color-words word-diff abbrev find-renames find-copies break-rewrites")
const GIT_DIFF_LONGARG = texts("diff-filter unified inter-hunk-context diff-algorithm word-diff-regex anchored stat-width")
const GIT_DIFF_FLAGS = "pusazRwbW"
const GIT_DIFF_OPTARG = texts("U M C B l")
const GIT_LOG_LONG = "oneline graph all tags remotes abbrev-commit no-abbrev-commit no-decorate reverse first-parent merges no-merges follow relative-date topo-order date-order author-date-order left-right cherry-pick cherry-mark boundary full-history simplify-by-decoration source regexp-ignore-case extended-regexp fixed-strings perl-regexp all-match invert-grep children parents use-mailmap no-mailmap no-walk".split(" ")
const GIT_LOG_LONGARG = texts("max-count skip since after until before author committer grep format date")
const GIT_LOG_LONGOPT = texts("decorate pretty branches")

const gitLogSpec: CmdSpec = {
  flags: GIT_DIFF_FLAGS + "iEF",
  arg: texts("n S G"),
  optArg: GIT_DIFF_OPTARG,
  long: [...GIT_DIFF_LONG, ...GIT_LOG_LONG],
  longArg: { ...GIT_DIFF_LONGARG, ...GIT_LOG_LONGARG },
  longOpt: { ...GIT_DIFF_LONGOPT, ...GIT_LOG_LONGOPT },
  digits: true,
  operands: "git",
}

const GIT_READ_ONLY: Record<string, CmdSpec> = {
  status: {
    flags: "sbvz",
    optArg: texts("u"),
    long: ["short", "branch", "long", "verbose", "show-stash", "ahead-behind", "no-ahead-behind", "renames", "no-renames", "null", "no-column"],
    longOpt: texts("porcelain untracked-files ignored ignore-submodules find-renames"),
    operands: "git",
  },
  diff: {
    flags: GIT_DIFF_FLAGS,
    optArg: GIT_DIFF_OPTARG,
    long: [...GIT_DIFF_LONG, "cached", "staged", "merge-base"],
    longArg: GIT_DIFF_LONGARG,
    longOpt: GIT_DIFF_LONGOPT,
    operands: "git",
  },
  log: gitLogSpec,
  show: gitLogSpec,
  branch: {
    flags: "arvl",
    long: ["all", "remotes", "list", "verbose", "show-current", "ignore-case", "omit-empty"],
    longArg: texts("sort format points-at"),
    longOpt: texts("contains no-contains merged no-merged abbrev color"),
    operands: "git-branch",
  },
  "rev-parse": {
    flags: "q",
    long: "show-toplevel git-dir absolute-git-dir git-common-dir is-inside-work-tree is-inside-git-dir is-bare-repository is-shallow-repository show-prefix show-cdup verify quiet symbolic symbolic-full-name show-superproject-working-tree".split(" "),
    longOpt: texts("abbrev-ref short"),
    operands: "git",
  },
  "ls-files": {
    flags: "cdmoskiuvtfz",
    arg: texts("x"),
    long: "cached deleted modified others ignored stage killed unmerged directory no-empty-directory eol full-name error-unmatch exclude-standard deduplicate".split(" "),
    longArg: texts("exclude exclude-per-directory format"),
    longOpt: texts("abbrev"),
    operands: "git",
  },
  blame: {
    flags: "bcflnpstwe",
    arg: texts("L"),
    optArg: texts("M C"),
    long: "root show-stats porcelain line-porcelain incremental show-name show-number show-email no-textconv minimal".split(" "),
    longArg: texts("date"),
    longOpt: texts("abbrev"),
    operands: "git",
  },
}

/** Opciones globales de git (antes del subcomando) que se aceptan en un comando de solo lectura. */
const GIT_GLOBAL_OK = new Set(["--no-pager", "--no-optional-locks"])

/**
 * Configuración de git que se fuerza en los git de solo lectura (tiene prioridad sobre los archivos de
 * configuración): sin fsmonitor, hooks, paginador, firmas, transportes ni submódulos; repositorios
 * "bare" solo explícitos. diff.external no se puede anular (vacío rompe git diff): se cubre revisando
 * la configuración local (gitConfigTrusted).
 */
const GIT_SAFE_CONFIG: [string, string][] = [
  ["core.fsmonitor", "false"],
  ["core.hooksPath", "/dev/null"],
  ["core.pager", "cat"],
  ["safe.bareRepository", "explicit"],
  ["diff.ignoreSubmodules", "all"],
  ["protocol.allow", "never"],
  ["log.showSignature", "false"],
  ["gpg.program", "false"],
  ["gpg.ssh.program", "false"],
  ["gpg.x509.program", "false"],
]

/** Entorno que acompaña a un git de solo lectura (Decision.env). */
export function gitHardeningEnv(): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = {
    GIT_CONFIG_COUNT: String(GIT_SAFE_CONFIG.length),
    GIT_PAGER: "cat",
    PAGER: "cat",
    GIT_OPTIONAL_LOCKS: "0",
    GIT_NO_LAZY_FETCH: "1",
    GIT_EXTERNAL_DIFF: undefined,
    GIT_DIR: undefined,
    GIT_WORK_TREE: undefined,
    GIT_CONFIG_PARAMETERS: undefined,
  }
  GIT_SAFE_CONFIG.forEach(([k, v], i) => {
    env[`GIT_CONFIG_KEY_${i}`] = k
    env[`GIT_CONFIG_VALUE_${i}`] = v
  })
  return env
}

/**
 * Claves que se aceptan en la configuración LOCAL del repositorio (.git/config, config.worktree). Esa
 * configuración viene con el repositorio (un tar, un repositorio "bare" dentro del proyecto…) y puede
 * definir programas: diff.<x>.textconv, filter.<x>.clean, diff.external, include.path… Cualquier
 * sección o clave fuera de esta lista hace que el git de solo lectura pregunte.
 */
const GIT_LOCAL_CONFIG_OK: Record<string, Set<string> | "any"> = {
  core: new Set("repositoryformatversion filemode bare logallrefupdates ignorecase precomposeunicode symlinks autocrlf eol safecrlf quotepath checkstat trustctime sharedrepository untrackedcache splitindex commitgraph multipackindex compression loosecompression abbrev preloadindex fscache longpaths sparsecheckout sparsecheckoutcone".split(" ")),
  remote: new Set("url pushurl fetch push tagopt prune prunetags mirror skipdefaultupdate skipfetchall promisor partialclonefilter".split(" ")),
  branch: new Set("remote pushremote merge rebase description".split(" ")),
  user: new Set("name email signingkey useconfigonly".split(" ")),
  extensions: new Set("objectformat worktreeconfig partialclone refstorage preciousobjects".split(" ")),
  submodule: new Set("url active branch ignore shallow".split(" ")),
  pull: new Set(["rebase", "ff"]),
  push: new Set(["default", "autosetupremote", "followtags"]),
  fetch: new Set(["prune", "prunetags", "writecommitgraph"]),
  init: new Set(["defaultbranch"]),
  gc: new Set(["auto", "autopacklimit", "autodetach"]),
  maintenance: new Set(["auto", "strategy"]),
  index: new Set(["version", "skiphash"]),
  feature: new Set(["manyfiles", "experimental"]),
  lfs: new Set(["repositoryformatversion"]),
  color: "any",
}

/** ¿La configuración local de git solo usa claves de la lista? (texto de .git/config) */
export function gitConfigTrusted(text: string): boolean {
  let section: string | null = null
  let continued = false
  for (const raw of text.replace(/^\uFEFF/, "").split("\n")) {
    let s = raw.replace(/^[ \t]+/, "").replace(/\r$/, "")
    const wasContinued = continued
    continued = /(^|[^\\])(\\\\)*\\$/.test(s)
    if (s === "" || s[0] === "#" || s[0] === ";") continue
    if (s[0] === "[") {
      const m = /^\[[ \t]*([A-Za-z0-9.-]+)(?:[ \t]+"(?:[^"\\\n]|\\.)*")?[ \t]*\]/.exec(s)
      if (!m) return false
      section = m[1]!.toLowerCase().split(".")[0]!
      s = s.slice(m[0].length).replace(/^[ \t]+/, "")
      if (s === "" || s[0] === "#" || s[0] === ";") continue
    }
    const k = /^([A-Za-z][A-Za-z0-9-]*)[ \t]*(=|$|[#;])/.exec(s)
    if (!k) {
      if (wasContinued) continue // resto de un valor que terminaba en \
      return false
    }
    if (section === null) return false
    const ok = GIT_LOCAL_CONFIG_OK[section]
    if (!ok || (ok !== "any" && !ok.has(k[1]!.toLowerCase()))) return false
  }
  return true
}

function isDir(p: string): boolean {
  try {
    return statSync(p).isDirectory()
  } catch {
    return false
  }
}

function isFile(p: string): boolean {
  try {
    return statSync(p).isFile()
  } catch {
    return false
  }
}

/** ¿Parece una carpeta de git (como la reconoce git: HEAD y objects/ o commondir)? */
function looksLikeGitDir(d: string): boolean {
  return isFile(join(d, "HEAD")) && (isDir(join(d, "objects")) || isFile(join(d, "commondir"))) && (isDir(join(d, "refs")) || isFile(join(d, "commondir")))
}

/**
 * ¿Es seguro auto-permitir un git de solo lectura que corre en `dir`? Se busca el repositorio como git
 * (subiendo desde dir); se pregunta si dir está dentro de una carpeta de git o de un repositorio "bare",
 * o si la configuración local (config, config.worktree y la del commondir) tiene claves fuera de la lista.
 */
export function gitRepoTrusted(dir: string): boolean {
  let d = dir
  try {
    d = realpathSync(dir)
  } catch {
    // no existe: git fallará solo
  }
  for (;;) {
    if (hasGitComponent(d)) return false
    const dotgit = join(d, ".git")
    if (existsSync(dotgit)) {
      let gitdir: string
      if (isDir(dotgit)) {
        if (!looksLikeGitDir(dotgit)) return false
        gitdir = dotgit
      } else {
        let text: string
        try {
          text = readFileSync(dotgit, "utf8")
        } catch {
          return false
        }
        const m = /^gitdir: (.+?)\r?\n?$/.exec(text)
        if (!m) return false
        gitdir = resolve(d, m[1]!)
      }
      const files = [join(gitdir, "config"), join(gitdir, "config.worktree")]
      const cd = join(gitdir, "commondir")
      if (existsSync(cd)) {
        try {
          const common = resolve(gitdir, readFileSync(cd, "utf8").trim())
          files.push(join(common, "config"), join(common, "config.worktree"))
        } catch {
          return false
        }
      }
      for (const f of files) {
        if (!existsSync(f)) continue
        try {
          if (!gitConfigTrusted(readFileSync(f, "utf8"))) return false
        } catch {
          return false
        }
      }
      return true
    }
    if (looksLikeGitDir(d)) return false // repositorio "bare" o dentro de una carpeta de git
    const parent = dirname(d)
    if (parent === d) return true // no hay repositorio: git falla sin ejecutar nada
    d = parent
  }
}

export interface ReadOnlyResult {
  ok: boolean
  /** Entorno para la herramienta bash (git). */
  env?: Record<string, string | undefined>
}

/**
 * ¿Es un comando de solo lectura de la lista, con opciones permitidas y sin rutas fuera de cwd?
 * `dir` es la carpeta donde corre (el `cwd` de la llamada a bash, ya resuelto); por omisión, cwd.
 */
export function readOnlyCheck(command: string, cwd: string, dir: string = cwd): ReadOnlyResult {
  const no = { ok: false }
  const parsed = parseCommand(command)
  if (!parsed || parsed.glob || parsed.tilde) return no
  if (!isInside(dir, cwd)) return no
  const [prog, ...rest] = parsed.words as [string, ...string[]]
  const inside = (p: string) => p !== "" && isInside(resolvePath(p, dir), cwd)
  const check = (v: string, kind: Val) => kind === "text" || inside(v)
  if (prog === "find") return { ok: findReadOnly(rest, inside) }
  if (prog === "git") {
    let i = 0
    while (i < rest.length && GIT_GLOBAL_OK.has(rest[i]!)) i++
    const sub = rest[i]
    if (!sub || !Object.hasOwn(GIT_READ_ONLY, sub)) return no
    const spec = GIT_READ_ONLY[sub]!
    const p = parseOpts(spec, rest.slice(i + 1), check)
    if (!p) return no
    if (spec.operands === "git-branch" && p.operands.length && !p.opts.some((o) => o.name === "-l" || o.name === "--list")) return no
    if (spec.operands === "git" && p.operands.some((o) => o.startsWith(":") || !inside(o))) return no
    if (!gitRepoTrusted(dir)) return no
    return { ok: true, env: gitHardeningEnv() }
  }
  if (!Object.hasOwn(READ_ONLY, prog)) return no
  const spec = READ_ONLY[prog]!
  const p = parseOpts(spec, rest, check)
  if (!p) return no
  const ops = p.operands
  switch (spec.operands) {
    case "none":
      return { ok: ops.length === 0 }
    case "text":
      return { ok: true }
    case "date":
      return { ok: ops.every((o) => o.startsWith("+")) }
    case "one-path":
      return { ok: ops.length <= 1 && ops.every(inside) }
    case "pattern-paths": {
      const given = p.opts.some((o) => ["-e", "-f", "--regexp", "--file", "--files"].includes(o.name))
      return { ok: (given ? ops : ops.slice(1)).every(inside) }
    }
    case "files":
      // diff lee los archivos de dentro de dos carpetas siguiendo enlaces: solo archivos.
      return { ok: ops.every((o) => inside(o) && !isDir(resolvePath(o, dir))) }
    default:
      return { ok: ops.every(inside) }
  }
}

/** ¿Es un comando de solo lectura de la lista permitida, sin rutas fuera de cwd? */
export function isReadOnlyCommand(command: string, cwd: string, dir: string = cwd): boolean {
  return readOnlyCheck(command, cwd, dir).ok
}

// ---------------------------------------------------------------------------------------------------
// Reglas de "siempre en esta sesión"

/**
 * Programas que lanzan otros programas o código arbitrario: con ellos un prefijo no limita nada, así
 * que "siempre" guarda el comando exacto.
 */
const LAUNCHERS = new Set(
  "env xargs sudo doas su nohup time nice ionice timeout stdbuf setsid chroot command builtin exec eval source . sh bash zsh dash ksh mksh fish csh tcsh busybox node nodejs bun deno npx bunx pnpx perl ruby php lua luajit ssh watch script flock parallel awk gawk mawk nawk sed find strace ltrace gdb valgrind unbuffer expect tmux screen nsenter unshare firejail systemd-run run-parts wsl cmd powershell pwsh ! coproc [[ { if while until for case select function".split(" "),
)
const isLauncher = (w: string) => LAUNCHERS.has(w) || /^python[0-9.]*$/.test(w) || /^pypy[0-9.]*$/.test(w)
/** Programas cuya regla es de dos palabras (git status, npm test). */
const TWO_WORD = new Set(["git", "npm", "pnpm", "yarn", "make", "cargo"])
/** Subcomandos que ejecutan paquetes o programas cualesquiera. */
const SUB_LAUNCHERS: Record<string, Set<string>> = {
  npm: new Set(["exec", "x", "explore"]),
  pnpm: new Set(["exec", "dlx"]),
  yarn: new Set(["exec", "dlx", "node"]),
  cargo: new Set(["install"]),
  git: new Set([]),
  make: new Set([]),
}
const isAssignment = (w: string) => /^[A-Za-z_][A-Za-z0-9_]*\+?=/.test(w)

/**
 * Regla de "siempre en esta sesión": la herramienta, o para bash el prefijo del comando (`bash:npm test`)
 * o, si un prefijo no limitaría nada (intérpretes, envolturas, opciones en la segunda palabra, sintaxis
 * de shell), el comando exacto (`bash=<comando>`).
 */
export function ruleFor(tool: Tool, args: Args): string {
  if (tool.spec.name !== "bash") return tool.spec.name
  const cmd = String(args.command ?? "").trim()
  const exact = "bash=" + cmd
  const parsed = parseCommand(cmd)
  if (!parsed) return exact
  const w = parsed.words
  const w0 = w[0]!
  const plain = (x: string | undefined) => x !== undefined && x !== "" && !x.startsWith("-") && !/[*?[\]{}~=\\'"]/.test(x)
  if (!plain(w0) || isAssignment(w0) || isLauncher(basename(w0))) return exact
  if (!TWO_WORD.has(w0)) return "bash:" + w0
  if (!plain(w[1]) || SUB_LAUNCHERS[w0]?.has(w[1]!)) return exact
  return `bash:${w0} ${w[1]}`
}

// ---------------------------------------------------------------------------------------------------
// Reglas deny: envolturas, opciones globales de git y búsqueda heurística

/** Opciones con argumento de cada envoltura que se quita al comparar con una regla deny. */
const WRAPPERS: Record<string, { flags: string; arg: string; longArg?: string[]; long?: string[] }> = {
  command: { flags: "pvV", arg: "" },
  builtin: { flags: "", arg: "" },
  exec: { flags: "cl", arg: "a" },
  env: { flags: "i0v", arg: "uC", longArg: ["unset", "chdir"], long: ["ignore-environment", "null", "debug"] },
  nohup: { flags: "", arg: "" },
  time: { flags: "pav", arg: "fo", longArg: ["format", "output"], long: ["portability", "append", "verbose", "quiet"] },
  sudo: { flags: "AbEHkKnPSsilv", arg: "ugpCDrtTUh", longArg: ["user", "group", "prompt", "close-from", "chdir", "role", "type", "command-timeout", "other-user", "host"], long: ["askpass", "background", "preserve-env", "set-home", "non-interactive", "preserve-groups", "stdin", "shell", "login"] },
  doas: { flags: "ns", arg: "uC" },
  nice: { flags: "", arg: "n", longArg: ["adjustment"] },
  ionice: { flags: "t", arg: "cnp", longArg: ["class", "classdata"] },
  setsid: { flags: "cfw", arg: "", long: ["ctty", "fork", "wait"] },
  stdbuf: { flags: "", arg: "ioe", longArg: ["input", "output", "error"] },
  timeout: { flags: "v", arg: "sk", longArg: ["signal", "kill-after"], long: ["preserve-status", "foreground", "verbose"] },
  ...Object.fromEntries("! if then else elif while until do".split(" ").map((k) => [k, { flags: "", arg: "" }])),
}

/** Opciones globales de git con argumento en la palabra siguiente (o pegado con =). */
const GIT_GLOBAL_ARG = new Set(["-c", "-C", "--git-dir", "--work-tree", "--namespace", "--exec-path", "--config-env", "--super-prefix", "--list-cmds", "--attr-source"])

/** Quita las opciones globales de git: devuelve el índice del subcomando o -1 si hay algo desconocido. */
function skipGitGlobals(w: string[], i: number): number {
  while (i < w.length && w[i]!.startsWith("-")) {
    const a = w[i]!
    const name = a.includes("=") ? a.slice(0, a.indexOf("=")) : a
    if (GIT_GLOBAL_ARG.has(name)) i += a.includes("=") || (a.startsWith("-c") && a.length > 2) ? 1 : 2
    else if (/^-c./.test(a) || /^-C./.test(a)) i++
    else if (a.startsWith("--") || /^-[pPh]$/.test(a)) i++
    else return -1
  }
  return i
}

/**
 * Palabras "efectivas" de un comando para compararlo con una regla deny: sin asignaciones VAR=x, sin
 * envolturas conocidas, con la ruta quitada del programa y, en git, sin opciones globales.
 * `sure` es false si quedó algo que no se supo interpretar (una opción desconocida de una envoltura).
 */
function effectiveWords(words: string[]): { words: string[]; sure: boolean } {
  let w = words.slice()
  let sure = true
  for (let guard = 0; guard < 32 && w.length; guard++) {
    while (w.length && isAssignment(w[0]!)) w.shift()
    if (!w.length) break
    const prog = basename(w[0]!)
    const spec = WRAPPERS[prog]
    if (!spec) break
    let i = 1
    while (i < w.length && w[i]!.startsWith("-") && w[i] !== "-") {
      const a = w[i]!
      if (a === "--") {
        i++
        break
      }
      if (a.startsWith("--")) {
        const name = a.slice(2).split("=")[0]!
        if (spec.longArg?.includes(name)) i += a.includes("=") ? 1 : 2
        else if (spec.long?.includes(name)) i++
        else {
          sure = false
          i++
        }
        continue
      }
      if (prog === "nice" && /^-\d+$/.test(a)) {
        i++
        continue
      }
      let j = 1
      let consumed = 1
      for (; j < a.length; j++) {
        const c = a[j]!
        if (spec.arg.includes(c)) {
          if (j === a.length - 1) consumed = 2
          break
        }
        if (!spec.flags.includes(c)) sure = false
      }
      i += consumed
    }
    if (prog === "timeout" && i < w.length) i++ // la duración
    w = w.slice(i)
  }
  if (!w.length) return { words: w, sure }
  w[0] = basename(w[0]!)
  if (w[0] === "git") {
    const k = skipGitGlobals(w, 1)
    if (k < 0) return { words: w, sure: false }
    w = ["git", ...w.slice(k)]
  }
  return { words: w, sure }
}

function startsWithWords(cmd: string[], prefix: string[]): boolean {
  return prefix.length > 0 && prefix.length <= cmd.length && prefix.every((p, i) => cmd[i] === p)
}

/** Átomos de un comando para la búsqueda heurística: cada palabra partida en lo que no es nombre/opción. */
function atoms(words: string[]): string[] {
  return words.flatMap((w) => w.split(/[^\p{L}\p{N}._\/+:@%^-]+/u)).filter((a) => a !== "").map((a) => (a.includes("/") ? basename(a) || a : a))
}

/** ¿Aparece la secuencia `rule` en `xs` (con las opciones globales de git saltadas tras "git")? */
function containsSequence(xs: string[], rule: string[]): boolean {
  for (let i = 0; i < xs.length; i++) {
    if (xs[i] !== rule[0]) continue
    let j = i + 1
    if (rule[0] === "git") {
      const k = skipGitGlobals(xs, j)
      if (k >= 0) j = k
    }
    if (rule.slice(1).every((r, n) => xs[j + n] === r)) return true
  }
  return false
}

type DenyResult = { kind: "deny"; rule: string } | { kind: "uncertain" } | { kind: "none" }

function bashDeny(rules: string[], command: string): DenyResult {
  const cmd = command.trim()
  const prefixRules = rules.filter((r) => r.startsWith("bash:") || r.startsWith("bash="))
  for (const r of rules) if (r === "bash") return { kind: "deny", rule: r }
  if (!prefixRules.length) return { kind: "none" }
  const parsed = parseCommand(cmd)
  // Con sintaxis de shell se prueba además cada parte separada por ; & | && || o salto de línea (sin
  // paréntesis ni llaves alrededor): partir de más solo puede encontrar más coincidencias.
  const segments = parsed
    ? [parsed.words]
    : cmd
        .split(/\|\||&&|[;|&\n]/)
        .map((s) => parseCommand(s.replace(/^[\s(){}]+|[\s(){}]+$/g, "")))
        .filter((p): p is ParsedCommand => p !== null)
        .map((p) => p.words)
  const effs = segments.map(effectiveWords)
  let uncertain = !parsed || effs.some((e) => !e.sure)
  for (const r of prefixRules) {
    if (r.startsWith("bash=")) {
      if (cmd === r.slice(5).trim()) return { kind: "deny", rule: r }
      continue
    }
    const text = r.slice(5).trim()
    if (!text) continue
    const rp = parseCommand(text)
    if (!rp) {
      if (cmd.includes(text)) uncertain = true
      continue
    }
    const rw = effectiveWords(rp.words).words
    if (effs.some((e) => startsWithWords(e.words, rw))) return { kind: "deny", rule: r }
    // Heurística: el prefijo negado aparece en otro lugar (sh -c '…', xargs, python -c…).
    const source = parsed ? parsed.words : cmd.split(/[ \t\n]+/)
    if (containsSequence(atoms(source), atoms(rw))) uncertain = true
  }
  return uncertain ? { kind: "uncertain" } : { kind: "none" }
}

// ---------------------------------------------------------------------------------------------------
// Rutas protegidas para escritura

/** Como isInside: la ruta real siguiendo enlaces, o la del primer ancestro que exista. */
function realish(p: string): string {
  let cur = p
  const rest: string[] = []
  while (!existsSync(cur)) {
    const parent = dirname(cur)
    if (parent === cur) break
    rest.unshift(basename(cur))
    cur = parent
  }
  let base = cur
  try {
    base = realpathSync(cur)
  } catch {
    // sin permiso: se usa tal cual
  }
  return rest.length ? resolve(base, ...rest) : base
}

/** ¿Algún componente es una carpeta .git (también .GIT, ".git." o el nombre corto GIT~1 de Windows)? */
function hasGitComponent(p: string): boolean {
  return p.split(/[\\/]/).some((c) => {
    const n = c.toLowerCase().replace(/[. ]+$/, "")
    return n === ".git" || /^git~\d+$/.test(n)
  })
}

// ---------------------------------------------------------------------------------------------------

function matchesAllow(rule: string, tool: Tool, args: Args): boolean {
  const name = tool.spec.name
  if (rule === name) return true
  if (name !== "bash") return false
  const cmd = String(args.command ?? "").trim()
  if (rule.startsWith("bash=")) return cmd !== "" && cmd === rule.slice(5).trim()
  if (!rule.startsWith("bash:")) return false
  const prefix = parseCommand(rule.slice(5).trim())
  const parsed = parseCommand(cmd)
  return prefix !== null && parsed !== null && startsWithWords(parsed.words, prefix.words)
}

export interface PolicyOptions {
  /** Carpetas donde escribir siempre pregunta (por omisión, la de config.json de chimp). */
  protectedDirs?: string[]
}

export class PermissionPolicy {
  readonly sessionRules = new Set<string>()
  private protectedDirs: string[]
  constructor(
    private cfg: { allow: string[]; deny: string[] },
    private cwd: string,
    opts: PolicyOptions = {},
  ) {
    this.protectedDirs = opts.protectedDirs ?? [dirname(configPath())]
  }

  /** Motivo por el que una escritura siempre pregunta (.git, configuración de chimp), o null. */
  private protectedWrite(paths: string[]): string | null {
    for (const p of paths) {
      const real = realish(p)
      if (hasGitComponent(p) || hasGitComponent(real)) return "writes inside a .git directory always ask"
      for (const d of this.protectedDirs) if (isInside(p, d)) return "writes to the chimp configuration always ask"
    }
    return null
  }

  check(tool: Tool, args: Args): Decision {
    const name = tool.spec.name
    for (const r of this.cfg.deny) if (r === name) return { kind: "deny", reason: `denied by rule "${r}" in config.json` }
    const rules = [...this.cfg.allow.map((r) => [r, "config"] as const), ...[...this.sessionRules].map((r) => [r, "session"] as const)]
    if (name === "bash") {
      const cmd = String(args.command ?? "")
      const d = bashDeny(this.cfg.deny, cmd)
      if (d.kind === "deny") return { kind: "deny", reason: `denied by rule "${d.rule}" in config.json` }
      if (d.kind === "uncertain") {
        // Solo una regla exacta aprobada por el usuario permite un comando que podría esquivar una regla deny.
        for (const [r, src] of rules) if (r.startsWith("bash=") && matchesAllow(r, tool, args)) return { kind: "allow", reason: `rule "${r}" (${src})` }
        return { kind: "ask", rule: "bash=" + cmd.trim() }
      }
    }
    const paths = tool.paths(args, this.cwd)
    if (tool.kind === "write") {
      if (this.protectedWrite(paths)) return { kind: "ask", rule: name }
      for (const r of this.cfg.allow) if (matchesAllow(r, tool, args)) return { kind: "allow", reason: `rule "${r}" (config)` }
      // "siempre en esta sesión" para escribir solo vale dentro del directorio de trabajo.
      if (paths.every((p) => isInside(p, this.cwd)))
        for (const r of this.sessionRules) if (matchesAllow(r, tool, args)) return { kind: "allow", reason: `rule "${r}" (session)` }
      return { kind: "ask", rule: name }
    }
    for (const [r, src] of rules) if (matchesAllow(r, tool, args)) return { kind: "allow", reason: `rule "${r}" (${src})` }
    if (tool.kind === "read") {
      if (name === "glob") {
        // La herramienta ya rechaza estos patrones; aquí, por si acaso, se pregunta.
        const pattern = String(args.pattern ?? "")
        if (isAbsolute(pattern) || /^[A-Za-z]:/.test(pattern) || /^[\\/~]/.test(pattern) || pattern.includes("..")) return { kind: "ask", rule: name }
      }
      if (paths.every((p) => isInside(p, this.cwd))) return { kind: "allow", reason: "read inside the working directory" }
      return { kind: "ask", rule: name }
    }
    if (name === "bash" && paths.every((p) => isInside(p, this.cwd))) {
      const ro = readOnlyCheck(String(args.command ?? ""), this.cwd, paths[0] ?? this.cwd)
      if (ro.ok) return ro.env ? { kind: "allow", reason: "read-only command", env: ro.env } : { kind: "allow", reason: "read-only command" }
    }
    return { kind: "ask", rule: ruleFor(tool, args) }
  }

  remember(rule: string): void {
    this.sessionRules.add(rule)
  }

  describe(): string[] {
    return [
      `config allow: ${this.cfg.allow.join(", ") || "(none)"}`,
      `config deny: ${this.cfg.deny.join(", ") || "(none)"}`,
      `session: ${[...this.sessionRules].join(", ") || "(none)"}`,
      `always allowed: reads inside ${this.cwd}; read-only commands (${Object.keys(READ_ONLY).join(", ")}, find, git ${Object.keys(GIT_READ_ONLY).join("/")}) with listed options only`,
      "always asked: writes inside .git directories and to the chimp configuration",
    ]
  }
}
