// Permisos (spec §4.5): lectura libre dentro del directorio de trabajo; escribir, editar y bash
// preguntan, salvo reglas explícitas (config o "siempre en esta sesión") o comandos de solo lectura.
//
// Principio: auto-permitir es una comodidad; ante la duda se pregunta. La superficie auto-permitida es
// chica a propósito (pocos comandos, pocas opciones) en vez de un análisis ingenioso.
//
// Comandos de solo lectura: lista de comandos y, por cada uno, lista de opciones PERMITIDAS (una opción
// que no esté en la lista, o una abreviatura GNU como --outp, hace que se pregunte). Toda ruta (operandos
// y valores de opciones que son rutas) debe quedar dentro del cwd, resuelta desde el `cwd` de la llamada,
// y ninguna palabra puede tener un componente `..` (bash resuelve `enlace/..` físicamente).
// En git, el valor de una opción solo se acepta pegado (`--nombre=valor`, `-n5`): nunca se toma la palabra
// siguiente como valor, porque git y este analizador podrían no estar de acuerdo.
//
// Git de solo lectura: solo se auto-permite en `decide()` (asíncrono), después de verificar el repositorio
// con el propio git (`git config --file … --list -z` para la configuración local; `git rev-parse` para la
// forma del repositorio). La decisión lleva un entorno que neutraliza la configuración que ejecuta
// programas (Decision.env): el agente DEBE pasarlo a la herramienta bash en RunOptions.env.
// `check()` (síncrono) nunca auto-permite git: pregunta.
//
// Reglas "deny" de bash: se comparan con las palabras ya sin comillas, quitando envolturas (env, sudo,
// command, nohup, VAR=x…) y rutas (/usr/bin/git → git) y, para git, las opciones globales (-c, -C…).
// Son de mejor esfuerzo bajo una regla "bash" que lo permite todo: un intérprete (python -c, sh -c con
// texto armado, alias de git…) puede ejecutar cualquier cosa. Si existe alguna regla deny de bash y el
// comando tiene sintaxis que no se puede analizar ($, `, ;, |…) o menciona el prefijo negado en otro
// lugar, se pregunta en vez de permitir.
//
// Programa ejecutado: un comando auto-permitido solo se acepta si el PATH que usará la herramienta bash tiene
// solo entradas absolutas (una vacía o relativa es el directorio de la llamada: un `cat` plantado en el
// repositorio se ejecutaría) y si `setsid`, `bash` y el programa se encuentran fuera del directorio de trabajo.
//
// Entorno (ronda 4): TODO comando auto-permitido corre con un entorno de LISTA BLANCA (autoAllowEnv): PATH
// rehecho con las entradas absolutas fuera de cwd, HOME solo si es absoluto y fuera de cwd, USER, LOGNAME,
// LANG/LANGUAGE/LC_* sin `/`, TERM/NO_COLOR/PAGER/GIT_PAGER fijos y, en git, el endurecimiento. Toda otra
// variable del proceso va en Decision.env como `undefined` (la herramienta bash la quita): LD_*, BASH_ENV,
// BASH_FUNC_*, RIPGREP_CONFIG_PATH, GIT_*, XDG_*, TZ, MAGIC… Además, un tope de tiempo corto (timeoutMs).
// Los comandos permitidos por una regla o aprobados por el usuario conservan su entorno completo (a propósito).
//
// Modos de permiso (control/permission-modes.ts): sobre la decisión de arriba, edits y auto convierten algunas preguntas en
// "allow" (motivo MODE_ALLOW_REASON, sin `env`: el mismo entorno que un comando aprobado por el usuario, sin llaves). Las
// reglas deny y las preguntas `sticky` van antes y no se aflojan; lo que el modo no cubre pregunta con una nota.
import { accessSync, constants, lstatSync, realpathSync, statSync, type Dirent, type Stats } from "node:fs"
import { readdir } from "node:fs/promises"
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path"
import { configPath } from "./config"
import type { Args, Tool } from "./tools/types"
import { displayPath, isInside, resolvePath, targetIdentity } from "./tools/util"
import { childScrubNames, inheritEnv } from "./secrets"
import { isProcPath, rgIgnoreFilesRegular, rgIgnoreProblem } from "./tools/fsguard"
import { isLoopbackHost } from "./net/url-safety"
import { bashRail, inTmp, insideRoots, isPermissionMode, MODE_ALLOW_REASON, stillAsksNote, type PermissionMode } from "./control/permission-modes"
import { planSend, sendInput, type SendPlan, type SessionView } from "./term/send-plan"
export { isProcPath, rgIgnoreFilesRegular, rgIgnoreProblem }

export type GitEnv = Record<string, string | undefined>

/**
 * Permiso concedido. `env`: variables para la herramienta bash (RunOptions.env); `timeoutMs`: tope de tiempo
 * (RunOptions.timeoutMs). El agente debe pasar las dos tal cual (runOptionsFor(d)). Un comando auto-permitido
 * las trae siempre; uno permitido por una regla no trae ninguna (entorno completo del usuario).
 */
/** `session` (session_send y session_stop): lo que la política supo de la ventana al decidir (term/send-plan.ts); la
 * herramienta se niega a correr si la ventana cambió desde entonces (staleView). */
export type AllowDecision = { kind: "allow"; reason: string; env?: GitEnv; timeoutMs?: number; session?: SessionView }
/** Git de solo lectura auto-permitido: SIEMPRE trae el entorno de lista blanca con el endurecimiento (gitHardeningEnv()). */
export type GitAllowDecision = { kind: "allow"; reason: "read-only git command"; env: GitEnv; timeoutMs: number; hardenedGit: true }

/** `note`: por qué pregunta aunque el modo de permiso permitiría (una línea para el diálogo; ver control/permission-modes.ts).
 * `once`: el diálogo solo ofrece "esta vez" o "no" (un "siempre en esta sesión" no cubriría la llamada: `sandbox: false`
 * pregunta siempre). */
export type AskDecision = { kind: "ask"; rule: string; note?: string; once?: true; session?: SessionView }
export type Decision = AllowDecision | GitAllowDecision | { kind: "deny"; reason: string } | AskDecision

export type PermissionAnswer = "once" | "session" | "deny"

/** Tope de tiempo de un comando auto-permitido (un FIFO o un archivo enorme que el programa abre solo lo cuelga a lo más esto). */
export const AUTO_ALLOW_TIMEOUT_MS = 30_000

/** Opciones de ejecución que corresponden a una decisión: el entorno, el tope de tiempo y lo que la política supo de una
 * sesión de terminal (también en una pregunta aprobada). Usar en el agente. */
export function runOptionsFor(d: Decision): { env?: GitEnv; timeoutMs?: number; session?: SessionView } {
  const session = (d.kind === "allow" || d.kind === "ask") && "session" in d && d.session ? { session: d.session } : {}
  if (d.kind !== "allow") return session
  return { ...(d.env ? { env: d.env } : {}), ...(d.timeoutMs !== undefined ? { timeoutMs: d.timeoutMs } : {}), ...session }
}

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

/**
 * ¿Tiene un componente `..`? Se parte en / y \ y también en : y = (valores pegados como --file=../x o
 * revisiones de git como HEAD:../x). `HEAD..main` no es un componente `..`.
 */
export function hasDotDot(s: string): boolean {
  return s.split(/[\\/:=]/).includes("..")
}

// ---------------------------------------------------------------------------------------------------
// Lista de comandos de solo lectura, con sus opciones permitidas

/** Tipo del valor de una opción: "path" se comprueba con isInside; "text" es libre; una RegExp lo valida. */
type Val = "path" | "text" | RegExp

const DIGITS = /^\d+$/

interface CmdSpec {
  /** Letras sin argumento (se pueden juntar: -la). */
  flags?: string
  /** Letras con argumento obligatorio: pegado (-n5) o, si no es `gitStyle`, en la palabra siguiente (-n 5). */
  arg?: Record<string, Val>
  /** Letras con argumento opcional, solo pegado (-U3, -uno). */
  optArg?: Record<string, Val>
  /** Opciones largas sin argumento. Se comparan exactas: nada de abreviaturas GNU. */
  long?: string[]
  /** Opciones largas con argumento obligatorio (--n=v o, si no es `gitStyle`, --n v). */
  longArg?: Record<string, Val>
  /** Opciones largas con argumento opcional (--n o --n=v); nunca toman la palabra siguiente. */
  longOpt?: Record<string, Val>
  /** Acepta -NUM (head -5, grep -3, git log -5). */
  digits?: boolean
  /**
   * Reglas de git: un valor solo se acepta pegado (--nombre=valor; -n5 con la letra sola al inicio de la
   * palabra, sin juntarla con otras). Nunca se consume la palabra siguiente.
   */
  gitStyle?: boolean
  /** Qué son los operandos. */
  operands: "paths" | "text" | "none" | "pattern-paths" | "date" | "one-path" | "files" | "git" | "git-branch" | "head-tail"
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
  const strict = spec.gitStyle === true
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
        if (value === undefined && strict) return null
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
        if (strict && (j !== 1 || rest === "")) return null
        if (!take("-" + c, spec.arg[c]!, rest !== "" ? rest : args[++i])) return null
        break
      }
      if (spec.optArg && Object.hasOwn(spec.optArg, c)) {
        const rest = a.slice(j + 1)
        if (rest === "") opts.push({ name: "-" + c })
        else if (strict && j !== 1) return null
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
const digitsFor = (s: string): Record<string, Val> => Object.fromEntries(s.split(" ").map((k) => [k, DIGITS]))

/** head/tail: solo cuentas (-n 5, -n +5, -c 10K, -c 1MiB…) con sufijos de GNU, nunca modos de seguimiento ni la forma vieja +N. */
const COUNT = /^[+-]?\d+(b|[kKMGTPEZYRQ]|[kKMGTPEZYRQ]B|[KMGTPEZYRQ]iB)?$/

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
  head: { flags: "qvz", arg: { n: COUNT, c: COUNT }, long: ["quiet", "silent", "verbose", "zero-terminated"], longArg: { lines: COUNT, bytes: COUNT }, digits: true, operands: "head-tail" },
  tail: { flags: "qvz", arg: { n: COUNT, c: COUNT }, long: ["quiet", "silent", "verbose", "zero-terminated"], longArg: { lines: COUNT, bytes: COUNT }, digits: true, operands: "head-tail" },
  wc: { flags: "cmlwL", long: ["bytes", "chars", "lines", "words", "max-line-length"], longArg: texts("total"), operands: "paths" },
  pwd: { flags: "LP", operands: "none" },
  echo: { flags: "neE", operands: "text" },
  which: { flags: "as", operands: "text" },
  // file: sin -z/-Z (descomprime con programas externos), -s (dispositivos), -p (cambia la fecha de acceso), -f/-m/-C.
  file: {
    flags: "bhiLNnrE0",
    long: "brief mime mime-type mime-encoding dereference no-dereference no-pad print0 raw extension".split(" "),
    operands: "paths",
  },
  stat: { flags: "Lft", arg: texts("c"), long: ["dereference", "file-system", "terse"], longArg: texts("format printf"), operands: "paths" },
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

// git: subcomandos de solo lectura y sus opciones. Todas con gitStyle: valores solo pegados.

const GIT_DIFF_LONG = "patch no-patch raw patch-with-raw patch-with-stat numstat shortstat summary name-only name-status full-index no-color exit-code quiet no-renames text ignore-all-space ignore-space-change ignore-space-at-eol ignore-cr-at-eol ignore-blank-lines minimal patience histogram no-ext-diff no-textconv no-prefix function-context compact-summary find-copies-harder irreversible-delete".split(" ")
const GIT_DIFF_LONGOPT = texts("stat dirstat color color-moved color-words word-diff abbrev find-renames find-copies break-rewrites")
const GIT_DIFF_LONGARG = texts("diff-filter unified inter-hunk-context diff-algorithm word-diff-regex anchored stat-width")
const GIT_DIFF_FLAGS = "pusazRwbW"
const GIT_DIFF_OPTARG = digitsFor("U M C B l")
const GIT_LOG_LONG = "oneline graph all tags remotes abbrev-commit no-abbrev-commit no-decorate reverse first-parent merges no-merges follow relative-date topo-order date-order author-date-order left-right cherry-pick cherry-mark boundary full-history simplify-by-decoration source regexp-ignore-case extended-regexp fixed-strings perl-regexp all-match invert-grep children parents use-mailmap no-mailmap no-walk".split(" ")
const GIT_LOG_LONGARG = texts("max-count skip since after until before author committer grep format date")
const GIT_LOG_LONGOPT = texts("decorate pretty branches")

const gitLogSpec: CmdSpec = {
  flags: GIT_DIFF_FLAGS + "iEF",
  arg: digitsFor("n"),
  optArg: GIT_DIFF_OPTARG,
  long: [...GIT_DIFF_LONG, ...GIT_LOG_LONG],
  longArg: { ...GIT_DIFF_LONGARG, ...GIT_LOG_LONGARG },
  longOpt: { ...GIT_DIFF_LONGOPT, ...GIT_LOG_LONGOPT },
  digits: true,
  gitStyle: true,
  operands: "git",
}

const GIT_READ_ONLY: Record<string, CmdSpec> = {
  status: {
    flags: "sbvz",
    optArg: { u: /^(no|normal|all)$/ },
    long: ["short", "branch", "long", "verbose", "show-stash", "ahead-behind", "no-ahead-behind", "renames", "no-renames", "null", "no-column"],
    longOpt: { porcelain: /^v?[12]$/, "untracked-files": /^(no|normal|all)$/, ignored: /^(traditional|matching|no)$/, "find-renames": DIGITS },
    gitStyle: true,
    operands: "git",
  },
  diff: {
    flags: GIT_DIFF_FLAGS,
    optArg: GIT_DIFF_OPTARG,
    long: [...GIT_DIFF_LONG, "cached", "staged", "merge-base"],
    longArg: GIT_DIFF_LONGARG,
    longOpt: GIT_DIFF_LONGOPT,
    gitStyle: true,
    operands: "git",
  },
  log: gitLogSpec,
  show: gitLogSpec,
  branch: {
    flags: "arvl",
    long: ["all", "remotes", "list", "verbose", "show-current", "ignore-case", "omit-empty"],
    // --contains/--merged… toman la palabra siguiente en git: solo con =.
    longArg: texts("sort format points-at contains no-contains merged no-merged"),
    longOpt: texts("abbrev color"),
    gitStyle: true,
    operands: "git-branch",
  },
  "rev-parse": {
    flags: "q",
    long: "show-toplevel git-dir absolute-git-dir git-common-dir is-inside-work-tree is-inside-git-dir is-bare-repository is-shallow-repository show-prefix show-cdup verify quiet symbolic symbolic-full-name show-superproject-working-tree".split(" "),
    longOpt: texts("abbrev-ref short"),
    gitStyle: true,
    operands: "git",
  },
  "ls-files": {
    flags: "cdmoskiuvtfz",
    long: "cached deleted modified others ignored stage killed unmerged directory no-empty-directory eol full-name error-unmatch exclude-standard deduplicate".split(" "),
    longArg: texts("exclude exclude-per-directory format"),
    longOpt: texts("abbrev"),
    gitStyle: true,
    operands: "git",
  },
  blame: {
    flags: "bcflnpstwe",
    arg: { L: /^\d+(,[+-]?\d+)?$/ },
    optArg: digitsFor("M C"),
    long: "root show-stats porcelain line-porcelain incremental show-name show-number show-email no-textconv minimal".split(" "),
    longArg: texts("date"),
    longOpt: texts("abbrev"),
    gitStyle: true,
    operands: "git",
  },
}

/** Opciones globales de git (antes del subcomando) que se aceptan en un comando de solo lectura. */
const GIT_GLOBAL_OK = new Set(["--no-pager", "--no-optional-locks"])

/**
 * Configuración de git que se fuerza en los git de solo lectura (tiene prioridad sobre los archivos de
 * configuración): sin fsmonitor, hooks, paginador, firmas, transportes ni submódulos; repositorios
 * "bare" solo explícitos. diff.external no se puede anular (vacío rompe git diff): se cubre revisando
 * la configuración local (gitConfigKeysTrusted).
 */
const GIT_SAFE_CONFIG: [string, string][] = [
  ["core.fsmonitor", "false"],
  ["core.hooksPath", "/dev/null"],
  ["core.pager", "cat"],
  ["safe.bareRepository", "explicit"],
  ["diff.ignoreSubmodules", "all"],
  ["status.submoduleSummary", "false"],
  ["submodule.recurse", "false"],
  ["protocol.allow", "never"],
  ["log.showSignature", "false"],
  ["gpg.program", "false"],
  ["gpg.ssh.program", "false"],
  ["gpg.x509.program", "false"],
]

/** Variables de git que se quitan: cambian qué repositorio, índice u objetos se leen, o qué programa se ejecuta. */
const GIT_ENV_UNSET = "GIT_EXTERNAL_DIFF GIT_DIR GIT_WORK_TREE GIT_COMMON_DIR GIT_INDEX_FILE GIT_OBJECT_DIRECTORY GIT_ALTERNATE_OBJECT_DIRECTORIES GIT_NAMESPACE GIT_ATTR_SOURCE GIT_CONFIG_PARAMETERS GIT_SSH GIT_SSH_COMMAND GIT_ASKPASS".split(" ")

/** Entorno que acompaña a un git de solo lectura (Decision.env). */
export function gitHardeningEnv(): GitEnv {
  const env: GitEnv = {
    GIT_CONFIG_COUNT: String(GIT_SAFE_CONFIG.length),
    GIT_PAGER: "cat",
    PAGER: "cat",
    GIT_OPTIONAL_LOCKS: "0",
    GIT_NO_LAZY_FETCH: "1",
  }
  for (const k of GIT_ENV_UNSET) env[k] = undefined
  GIT_SAFE_CONFIG.forEach(([k, v], i) => {
    env[`GIT_CONFIG_KEY_${i}`] = k
    env[`GIT_CONFIG_VALUE_${i}`] = v
  })
  return env
}

/**
 * Claves que se aceptan en la configuración LOCAL del repositorio (.git/config, config.worktree). Esa
 * configuración viene con el repositorio (un tar, un repositorio dentro del proyecto…) y puede definir
 * programas: diff.<x>.textconv, filter.<x>.clean, diff.external, include.path… Cualquier clave fuera de
 * esta lista hace que el git de solo lectura pregunte. `sub`: la sección lleva subsección (remote.<x>.url).
 */
const GIT_LOCAL_CONFIG_OK: Record<string, { sub: boolean; names: Set<string> | "any" }> = {
  core: { sub: false, names: new Set("repositoryformatversion filemode bare logallrefupdates ignorecase precomposeunicode symlinks autocrlf eol safecrlf quotepath checkstat trustctime sharedrepository untrackedcache splitindex commitgraph multipackindex compression loosecompression abbrev preloadindex fscache longpaths sparsecheckout sparsecheckoutcone".split(" ")) },
  remote: { sub: true, names: new Set("url pushurl fetch push tagopt prune prunetags mirror skipdefaultupdate skipfetchall promisor partialclonefilter".split(" ")) },
  branch: { sub: true, names: new Set("remote pushremote merge rebase description".split(" ")) },
  user: { sub: false, names: new Set("name email signingkey useconfigonly".split(" ")) },
  extensions: { sub: false, names: new Set("objectformat worktreeconfig partialclone refstorage preciousobjects".split(" ")) },
  pull: { sub: false, names: new Set(["rebase", "ff"]) },
  push: { sub: false, names: new Set(["default", "autosetupremote", "followtags"]) },
  fetch: { sub: false, names: new Set(["prune", "prunetags", "writecommitgraph"]) },
  init: { sub: false, names: new Set(["defaultbranch"]) },
  gc: { sub: false, names: new Set(["auto", "autopacklimit", "autodetach"]) },
  maintenance: { sub: false, names: new Set(["auto", "strategy"]) },
  index: { sub: false, names: new Set(["version", "skiphash"]) },
  feature: { sub: false, names: new Set(["manyfiles", "experimental"]) },
  lfs: { sub: false, names: new Set(["repositoryformatversion"]) },
  color: { sub: false, names: "any" },
}

/** Por si la lista crece: nombres que nunca se aceptan (sección.nombre, sin la subsección). */
const GIT_CONFIG_DANGER = /^(include|includeif|filter|diff|alias|pager|gpg|credential|url|safe|uploadpack|submodule)\.|textconv|external|fsmonitor|hookspath|sshcommand|askpass|editor|program|command|proxy|^core\.(worktree|pager|attributesfile|excludesfile)$/

/** ¿Todas las claves (como las lista `git config --list`: sección.[subsección.]nombre) están en la lista? */
export function gitConfigKeysTrusted(keys: string[]): boolean {
  for (const key of keys) {
    const first = key.indexOf(".")
    const last = key.lastIndexOf(".")
    if (first <= 0 || last === key.length - 1) return false
    const section = key.slice(0, first).toLowerCase()
    const name = key.slice(last + 1).toLowerCase()
    const hasSub = last > first
    if (GIT_CONFIG_DANGER.test(`${section}.${name}`)) return false
    const ok = Object.hasOwn(GIT_LOCAL_CONFIG_OK, section) ? GIT_LOCAL_CONFIG_OK[section]! : null
    if (!ok) return false
    if (ok.names !== "any" && (ok.sub !== hasSub || !ok.names.has(name))) return false
  }
  return true
}

/** Tope de los archivos que la política le pide a git leer (.git/config). */
const MAX_GIT_FILE = 1 << 20
/** Tope de cada git que corre la política para verificar un repositorio. */
export const GIT_PROBE_TIMEOUT_MS = 2000

/** PATH fijo de los git que corre la propia política (el binario va por ruta absoluta; git no busca nada más ahí). */
const PROBE_PATH = "/usr/local/bin:/usr/bin:/bin"

/** Solo las variables con valor (para Bun.spawn). */
function definedOnly(env: GitEnv): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(env)) if (v !== undefined) out[k] = v
  return out
}

/**
 * Entorno MÍNIMO y fijo de `git config --file` cuando lo corre la política: nada del entorno del usuario (ni LD_*,
 * ni BASH_ENV, ni GIT_*, ni HOME), sin configuración de sistema ni global, con el endurecimiento.
 */
function probeEnv(): Record<string, string> {
  return definedOnly({ PATH: PROBE_PATH, LANG: "C", ...gitHardeningEnv(), GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" })
}

// ---------------------------------------------------------------------------------------------------
// El programa que ejecutará bash (PATH)

/** Builtins de bash de la lista: no se buscan en el PATH. */
const BASH_BUILTINS = new Set(["echo", "pwd"])

/** Valor de una variable en el entorno de la herramienta bash: el del proceso con `extra` (Decision.env) encima. */
function effectiveVar(name: string, extra?: GitEnv): string | undefined {
  return extra && Object.hasOwn(extra, name) ? extra[name] : process.env[name]
}

/**
 * Entradas del PATH que usará la herramienta bash, solo si TODAS son absolutas. null si el PATH falta, está
 * vacío o tiene una entrada vacía (`:x`, `x:`, `a::b`) o relativa (`.`, `bin`): bash las busca desde el
 * directorio de la llamada, donde el repositorio puede plantar un `cat` o un `git`.
 */
export function absolutePathEntries(extra?: GitEnv): string[] | null {
  const path = effectiveVar("PATH", extra)
  if (!path) return null
  const entries = path.split(":")
  return entries.every((e) => e.startsWith("/")) ? entries : null
}

/** ¿`p` es absoluta y ni su texto ni su ruta real quedan dentro de `cwd`? */
function outsideCwd(p: string, cwd: string): boolean {
  if (!p.startsWith("/")) return false
  const lexCwd = cwd.replace(/\/+$/, "")
  if (p === lexCwd || p.startsWith(lexCwd + "/")) return false
  return !isInside(p, cwd)
}

/**
 * ¿La entrada de PATH `p` queda, por su TEXTO, fuera de `roots`? Sin `..`, y comparando sin distinguir mayúsculas
 * (drvfs en /mnt/x no las distingue; en otro sistema solo puede quitar de más). Sin llamadas al sistema: con el
 * PATH de WSL (más de 100 entradas en /mnt/c) un stat por entrada costaba ~1,5 s por decisión.
 */
function pathEntryOutside(p: string, roots: string[]): boolean {
  if (!p.startsWith("/") || p.split("/").includes("..") || isProcPath(p)) return false
  const a = resolve(p).toLowerCase()
  return roots.every((r) => {
    const c = resolve(r).toLowerCase().replace(/\/+$/, "")
    return !(a === c || a.startsWith(c + "/"))
  })
}

/**
 * PATH de un comando auto-permitido: las entradas del PATH (todas absolutas; si no, null) que por su texto quedan
 * fuera de cwd (y de su ruta real), sin repetir. Las de dentro (node_modules/.bin, ./bin…) se quitan: ahí el
 * repositorio puede plantar el programa. Que el programa que bash encontrará con este PATH no sea, por un enlace,
 * un archivo de dentro de cwd lo revisa trustedProgram (ruta real). null si no queda ninguna.
 */
export function autoAllowPath(cwd: string, extra?: GitEnv): string | null {
  const entries = absolutePathEntries(extra)
  if (!entries) return null
  return keepOutsideEntries(entries, cwd)
}

/** Las entradas de PATH que quedan fuera de cwd (texto y ruta real), sin repetir; null si no queda ninguna. */
function keepOutsideEntries(entries: string[], cwd: string): string | null {
  let real = cwd
  try {
    real = realpathSync(cwd)
  } catch {
    // cwd no existe: solo el texto
  }
  const kept = [...new Set(entries.filter((e) => pathEntryOutside(e, [cwd, real])))]
  return kept.length ? kept.join(":") : null
}

/**
 * El PATH de un proceso que corre comandos que la política auto-permitió resolviendo con autoAllowPath (el trabajador
 * opencode): la misma regla, pero quitando las entradas vacías o relativas (`.`, `node_modules/.bin`) en vez de
 * rechazar todo el PATH. null si no queda ninguna.
 */
export function workerPath(path: string, cwd: string): string | null {
  return keepOutsideEntries(path.split(":").filter((e) => e.startsWith("/")), cwd)
}

/** Variables del usuario que se conservan en un comando auto-permitido, si su valor no tiene `/` ni caracteres de control. */
const ENV_KEEP = /^(USER|LOGNAME|LANG|LANGUAGE|LC_[A-Z_]+)$/
const ENV_SAFE_VALUE = /^[^/\x00-\x1f\x7f]*$/
/** Lo que la herramienta bash fija de todos modos (se repite para que la lista blanca sea completa). */
const BASH_TOOL_FIXED: GitEnv = { TERM: "dumb", NO_COLOR: "1", PAGER: "cat", GIT_PAGER: "cat" }

/**
 * Entorno de LISTA BLANCA de un comando auto-permitido (Decision.env), o null si el PATH no sirve (falta, está
 * vacío o tiene una entrada vacía/relativa: se pregunta). Toda variable del proceso que no esté en la lista va
 * como `undefined` (la herramienta bash la quita): LD_LIBRARY_PATH/LD_PRELOAD (una biblioteca plantada en el
 * repositorio), BASH_ENV/ENV/BASH_FUNC_* (código de bash), RIPGREP_CONFIG_PATH (--pre), GIT_CONFIG_GLOBAL,
 * XDG_CONFIG_HOME (diff.external), GIT_TRACE (escribe archivos), TZ, MAGIC, LOCPATH, GCONV_PATH, TMPDIR…
 * Se conservan: PATH (autoAllowPath), HOME (solo absoluto, existente y fuera de cwd; si no, se quita y git
 * usa GIT_CONFIG_GLOBAL=/dev/null), USER, LOGNAME, LANG, LANGUAGE y LC_* (sin `/`: un nombre de locale con `/`
 * es una ruta), TERM/NO_COLOR/PAGER/GIT_PAGER como los fija bash.ts y, si `git`, gitHardeningEnv().
 */
export function autoAllowEnv(cwd: string, git = false, source: Record<string, string | undefined> = process.env): GitEnv | null {
  const path = autoAllowPath(cwd)
  if (path === null) return null
  const env: GitEnv = {}
  // solo los NOMBRES de todo el entorno; el valor se lee solo de las variables que se conservan (nunca el de
  // CLOUDFLARE_API_TOKEN ni el de una llave)
  for (const k of Reflect.ownKeys(source)) {
    if (typeof k !== "string") continue
    env[k] = undefined
    if (!ENV_KEEP.test(k)) continue
    const v = source[k]
    if (v !== undefined && ENV_SAFE_VALUE.test(v)) env[k] = v
  }
  env.PATH = path
  const home = source.HOME
  if (home && outsideCwd(home, cwd) && isDir(home)) env.HOME = home
  Object.assign(env, BASH_TOOL_FIXED)
  if (git) {
    Object.assign(env, gitHardeningEnv())
    if (env.HOME === undefined) env.GIT_CONFIG_GLOBAL = "/dev/null"
  }
  return env
}

/**
 * El entorno que verá el comando: el del proceso sin llaves ni CLOUDFLARE_API_TOKEN (inheritEnv, como bash.ts: no lee
 * los valores que omite), lo fijo de bash.ts y `extra` encima (undefined quita).
 */
export function bashToolEnv(extra?: GitEnv, source: Record<string, string | undefined> = process.env): Record<string, string | undefined> {
  return definedOnly({ ...inheritEnv(childScrubNames({}), source), ...BASH_TOOL_FIXED, ...extra })
}

/** Como bash: el primer archivo regular ejecutable `<entrada>/<prog>` del PATH, o null. */
function lookPath(prog: string, entries: string[]): string | null {
  for (const e of entries) {
    const f = join(e, prog)
    try {
      if (!statSync(f).isFile()) continue
      accessSync(f, constants.X_OK)
      return f
    } catch {
      // no está aquí, o no es ejecutable
    }
  }
  return null
}

/**
 * El programa que ejecutará bash para `prog` si es confiable, o null: `prog` sin `/`, PATH solo con entradas
 * absolutas, BASH_ENV (lo lee `bash -c`) ausente o absoluto, y el archivo encontrado (ruta real) fuera de `cwd`.
 * Para un builtin (echo, pwd) devuelve el nombre.
 */
export function trustedProgram(prog: string, cwd: string, extra?: GitEnv): string | null {
  if (prog === "" || prog.includes("/")) return null
  const entries = absolutePathEntries(extra)
  if (!entries) return null
  const bashEnv = effectiveVar("BASH_ENV", extra)
  if (bashEnv && !bashEnv.startsWith("/")) return null
  if (BASH_BUILTINS.has(prog)) return prog
  const found = lookPath(prog, entries)
  if (!found || isProcPath(found)) return null
  try {
    if (isInside(realpathSync(found), cwd)) return null
  } catch {
    return null
  }
  return found
}

/** ¿La herramienta bash ejecutaría `prog` (y antes setsid y bash) desde fuera de `cwd`? */
function launchTrusted(prog: string, cwd: string, extra?: GitEnv): boolean {
  return ["setsid", "bash", prog].every((p) => trustedProgram(p, cwd, extra) !== null)
}

/** Tope de la salida que se lee de un git de la política. */
const MAX_PROBE_OUTPUT = 1 << 20

/** Tope de lo que se guarda del error estándar (el resto se lee y se tira, para que el proceso no se trabe). */
const MAX_BOUNDED_STDERR = 64 << 10

/**
 * Resultado de runBoundedRaw: el proceso terminó (con su código) o no se pudo lanzar, venció el tope, la salida pasó de
 * su tope en bytes o de su tope de registros (`records`).
 */
export type BoundedRun = { ok: true; code: number; stdout: Uint8Array; stderr: string } | { ok: false; why: "spawn" | "timeout" | "output" | "records" }

/**
 * Corre `argv` (ruta absoluta) sin entrada (o con los bytes de `input` como entrada estándar), con tope de tiempo y de
 * salida (`maxOutput` bytes, 1 MiB por omisión), y
 * devuelve la salida en bytes, el código y, con `stderr: true`, hasta 64 KiB del error estándar. Con `maxRecords`, la
 * salida se cuenta al vuelo en registros terminados en NUL (`-z`) y pasar de ese número la corta (`records`), sin suponer
 * cuánto mide cada uno. El proceso va en su propio grupo (setsid): al vencer el tope o pasar la salida del suyo se mata
 * el GRUPO entero y se deja de leer, así que un nieto que se queda con la salida abierta no alarga la espera.
 */
export async function runBoundedRaw(
  argv: string[],
  o: { cwd: string; env: Record<string, string>; timeoutMs: number; maxOutput?: number; maxRecords?: number; stderr?: boolean; input?: Uint8Array },
): Promise<BoundedRun> {
  const max = o.maxOutput ?? MAX_PROBE_OUTPUT
  const startProc = () =>
    Bun.spawn(argv, { cwd: o.cwd, env: o.env, stdin: o.input ?? "ignore", stdout: "pipe", stderr: o.stderr ? "pipe" : "ignore", detached: true })
  let proc: ReturnType<typeof startProc>
  try {
    proc = startProc()
  } catch {
    return { ok: false, why: "spawn" }
  }
  const reader = proc.stdout.getReader()
  const errReader = o.stderr && proc.stderr instanceof ReadableStream ? proc.stderr.getReader() : null
  let stopped: "timeout" | "output" | "records" | null = null
  const stop = (why: "timeout" | "output" | "records") => {
    if (stopped) return
    stopped = why
    try {
      process.kill(-proc.pid, "SIGKILL")
    } catch {
      // el grupo ya no existe
    }
    proc.kill("SIGKILL")
    reader.cancel().catch(() => {})
    errReader?.cancel().catch(() => {})
  }
  const timer = setTimeout(() => stop("timeout"), o.timeoutMs)
  // El error estándar se lee a la par (si no, un proceso que escribe mucho ahí se traba y vence el tope).
  const errChunks: Uint8Array[] = []
  const errDone = (async () => {
    if (!errReader) return
    let kept = 0
    try {
      for (;;) {
        const r = await errReader.read()
        if (r.done || stopped) break
        if (kept < MAX_BOUNDED_STDERR) {
          const part = r.value.subarray(0, MAX_BOUNDED_STDERR - kept)
          errChunks.push(part)
          kept += part.length
        }
      }
    } catch {
      // cancelado
    }
  })()
  try {
    const chunks: Uint8Array[] = []
    let total = 0
    let records = 0
    for (;;) {
      const r = await reader.read()
      if (r.done || stopped) break
      total += r.value.length
      if (total > max) {
        stop("output")
        break
      }
      if (o.maxRecords !== undefined) {
        for (let i = r.value.indexOf(0); i >= 0; i = r.value.indexOf(0, i + 1)) records++
        if (records > o.maxRecords) {
          stop("records")
          break
        }
      }
      chunks.push(r.value)
    }
    if (stopped) return { ok: false, why: stopped }
    const code = await proc.exited
    await errDone
    if (stopped) return { ok: false, why: stopped }
    return { ok: true, code, stdout: new Uint8Array(Buffer.concat(chunks)), stderr: Buffer.concat(errChunks).toString("utf8") }
  } catch {
    return { ok: false, why: stopped ?? "timeout" }
  } finally {
    // Tras una salida normal no se mata el grupo: si ya no queda nadie en él, su número podría ser ya de otro proceso.
    clearTimeout(timer)
  }
}

/**
 * Corre `argv` (ruta absoluta) sin entrada, con tope de tiempo y de salida (1 MiB); la salida estándar si termina bien
 * (código 0), o null. Ver runBoundedRaw (grupo de procesos propio, se mata entero al vencer el tope).
 */
export async function runBounded(argv: string[], o: { cwd: string; env: Record<string, string>; timeoutMs: number }): Promise<string | null> {
  const r = await runBoundedRaw(argv, o)
  return r.ok && r.code === 0 ? Buffer.from(r.stdout).toString("utf8") : null
}

/** Corre git (ruta absoluta) sin entrada, con tope de tiempo; la salida estándar si termina bien, o null. */
function runGit(git: string, args: string[], cwd: string, env: Record<string, string>): Promise<string | null> {
  return runBounded([git, ...args], { cwd, env, timeoutMs: GIT_PROBE_TIMEOUT_MS })
}

const lst = (p: string): Stats | null => {
  try {
    return lstatSync(p)
  } catch {
    return null
  }
}

/**
 * ¿La configuración local en `file` solo usa claves de la lista? Las claves las da el analizador del
 * propio git (`git config --file … --no-includes --list -z`, solo ese archivo), no uno propio. El archivo
 * debe ser regular (no enlace, FIFO ni dispositivo) y de a lo más 1 MiB. Error o tope de tiempo → false.
 */
export async function gitConfigFileTrusted(file: string, git?: string): Promise<boolean> {
  const st = lst(file)
  if (!st || !st.isFile() || st.size > MAX_GIT_FILE) return false
  // Sin `git` dado: el primero de un PATH con solo entradas absolutas (nunca uno buscado desde un directorio relativo).
  const entries = git ? null : absolutePathEntries()
  const bin = git ?? (entries ? lookPath("git", entries) : null)
  if (!bin) return false
  const out = await runGit(bin, ["config", "--file", file, "--no-includes", "--list", "-z"], "/", probeEnv())
  if (out === null) return false
  const keys = out.split("\0").filter((e) => e !== "").map((e) => e.split("\n", 1)[0]!)
  return gitConfigKeysTrusted(keys)
}

/** ¿`p` está dentro de `root` (las dos rutas ya reales)? */
function within(p: string, root: string): boolean {
  const rel = relative(root, p)
  return rel === "" || (rel !== ".." && !rel.startsWith(".." + sep) && !isAbsolute(rel))
}

/** ¿Parece una carpeta de git (HEAD y objects/refs/commondir)? Solo lstat: un HEAD enlace colgante cuenta. */
function looksLikeGitDir(d: string): boolean {
  return lst(join(d, "HEAD")) !== null && (lst(join(d, "objects")) !== null || lst(join(d, "refs")) !== null || lst(join(d, "commondir")) !== null)
}

/** Topes del recorrido de .git: entradas por carpeta de referencias/estado, en objects/, y profundidad. */
export const GIT_WALK_LIMITS = { refs: 5000, objects: 20000, depth: 32 }

/** Carpetas de .git que se recorren completas (git las lee en status/log/branch…). objects/ va aparte. */
const GIT_WALKED_DIRS = new Set(["refs", "logs", "info", "worktrees", "reftable", "rebase-merge", "rebase-apply", "sequencer"])

/** Archivos del toplevel que git abre por su cuenta: deben faltar o ser archivos regulares (no enlace, FIFO…). */
const GIT_WORKTREE_FILES = [".gitignore", ".gitattributes", ".mailmap"]

/** Tipo de una entrada sin seguir enlaces; si readdir no lo sabe (DT_UNKNOWN), con lstat. */
function entryKind(e: Dirent, p: string): "dir" | "file" | "other" {
  if (e.isDirectory()) return "dir"
  if (e.isFile()) return "file"
  if (e.isSymbolicLink() || e.isFIFO() || e.isSocket() || e.isCharacterDevice() || e.isBlockDevice()) return "other"
  const st = lst(p)
  return st?.isDirectory() ? "dir" : st?.isFile() ? "file" : "other"
}

/**
 * Recorre `dir` sin seguir enlaces: ¿solo hay carpetas y archivos regulares? false si hay un enlace, FIFO,
 * dispositivo o socket, si no se puede leer, o si pasa de `budget.n` entradas o de `depth` niveles.
 */
async function onlyRegularTree(dir: string, budget: { n: number }, depth: number): Promise<boolean> {
  let entries: Dirent[]
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch {
    return false
  }
  budget.n -= entries.length
  if (budget.n < 0) return false
  const subdirs: string[] = []
  for (const e of entries) {
    const p = join(dir, e.name)
    const kind = entryKind(e, p)
    if (kind === "other") return false
    if (kind === "dir") {
      if (depth <= 0) return false
      subdirs.push(p)
    }
  }
  // En paralelo: en drvfs (/mnt/…) cada readdir tarda ~3 ms; el tope de entradas limita cuántos hay.
  return (await Promise.all(subdirs.map((s) => onlyRegularTree(s, budget, depth - 1)))).every(Boolean)
}

/**
 * objects/: cada entrada (las hasta 256 carpetas ??, pack, info…) es carpeta real o archivo regular, con el
 * tipo que da un solo readdir (lstat solo si el sistema no lo da). pack/, info/ y cualquier otra carpeta que
 * no sea ?? se recorren completas. El CONTENIDO de cada ?? (objetos sueltos) no se lista: en drvfs cuesta ~3 ms
 * por carpeta (~800 ms en total); un objeto suelto enlazado de otro repositorio exige conocer su hash (riesgo
 * residual documentado).
 */
async function objectsTrusted(dir: string): Promise<boolean> {
  let entries: Dirent[]
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch {
    return false
  }
  const budget = { n: GIT_WALK_LIMITS.objects - entries.length }
  if (budget.n < 0) return false
  const walks: Promise<boolean>[] = []
  for (const e of entries) {
    const p = join(dir, e.name)
    const kind = entryKind(e, p)
    if (kind === "other") return false
    if (kind === "dir" && !/^[0-9a-f]{2}$/.test(e.name)) walks.push(onlyRegularTree(p, budget, 3))
  }
  return (await Promise.all(walks)).every(Boolean)
}

/**
 * I-A/M3: la carpeta de git `gitdir` (real, no enlace) no lleva a git fuera de ella ni lo cuelga. Sin seguir
 * enlaces: cada entrada de primer nivel (HEAD, config, index, packed-refs, shallow, FETCH_HEAD…) es archivo
 * regular o carpeta; refs, logs, info, worktrees, reftable y el estado de rebase/cherry-pick se recorren
 * completos (tope de entradas); objects/ con objectsTrusted. Como ningún componente revisado es un enlace, la
 * ruta real de todo queda dentro de `gitdir`. hooks/ y otras carpetas no se recorren (los hooks están
 * desactivados por el entorno; git no lee lo demás), pero deben ser carpetas reales.
 */
export async function gitDirLayoutTrusted(gitdir: string): Promise<boolean> {
  let top: Dirent[]
  try {
    top = await readdir(gitdir, { withFileTypes: true })
  } catch {
    return false
  }
  if (top.length > GIT_WALK_LIMITS.refs) return false
  const walks: Promise<boolean>[] = []
  const has = { HEAD: false, objects: false, refs: false }
  for (const e of top) {
    const p = join(gitdir, e.name)
    const kind = entryKind(e, p)
    if (kind === "other") return false
    // git necesita HEAD (archivo), objects y refs (carpetas); si faltan no es un repositorio que se reconozca aquí.
    if (e.name === "HEAD") has.HEAD = kind === "file"
    if (kind !== "dir") continue
    if (e.name === "objects") {
      has.objects = true
      walks.push(objectsTrusted(p))
    } else if (GIT_WALKED_DIRS.has(e.name)) {
      if (e.name === "refs") has.refs = true
      walks.push(onlyRegularTree(p, { n: GIT_WALK_LIMITS.refs }, GIT_WALK_LIMITS.depth))
    }
  }
  if (!has.HEAD || !has.objects || !has.refs) return false
  return (await Promise.all(walks)).every(Boolean)
}

/**
 * ¿Es seguro auto-permitir un git de solo lectura que corre en `dir` (dentro de `cwd`)? Solo si:
 * - el toplevel del repositorio ES el directorio de trabajo (M4): con cwd en una subcarpeta, git mostraría
 *   contenido de fuera de cwd; un repositorio anidado dentro de cwd tampoco;
 * - `.git` es una carpeta real (no archivo `gitdir:`, no enlace) y nada entre `dir` y cwd parece carpeta de
 *   git (repositorios "bare");
 * - no es un worktree enlazado (commondir), no tiene submódulos (.gitmodules, .git/modules) ni objetos
 *   prestados (objects/info/alternates);
 * - dentro de .git no hay enlaces, FIFOs ni dispositivos (gitDirLayoutTrusted), y .gitignore, .gitattributes
 *   y .mailmap del toplevel faltan o son archivos regulares;
 * - el `git` que se ejecutará (PATH) es confiable y está fuera de cwd (trustedProgram);
 * - .git/config y .git/config.worktree, leídos por git, solo tienen claves de la lista;
 * - `git rev-parse` (con el mismo entorno de lista blanca que tendrá el comando, autoAllowEnv) confirma: no bare, no dentro de la carpeta de git,
 *   toplevel y carpeta de git iguales a los encontrados.
 * Cualquier error o tope de tiempo → false (se pregunta).
 */
export async function gitRepoTrusted(dir: string, cwd: string): Promise<boolean> {
  let d: string
  let c: string
  try {
    d = realpathSync(dir)
    c = realpathSync(cwd)
  } catch {
    return false
  }
  if (hasGitComponent(d) || !within(d, c)) return false
  for (let x = d; x !== c; x = dirname(x)) {
    if (lst(join(x, ".git")) || looksLikeGitDir(x)) return false // repositorio anidado o "bare" dentro de cwd
    if (dirname(x) === x) return false
  }
  const gitdir = join(c, ".git")
  if (!lst(gitdir)?.isDirectory()) return false
  for (const extra of ["commondir", "modules", join("objects", "info", "alternates")]) if (lst(join(gitdir, extra))) return false
  if (lst(join(c, ".gitmodules"))) return false
  for (const name of GIT_WORKTREE_FILES) {
    const st = lst(join(c, name))
    if (st && !st.isFile()) return false
  }
  // El git (y su entorno) que usará el comando: lista blanca, nunca LD_*, BASH_ENV ni GIT_* del usuario.
  const env = autoAllowEnv(c, true)
  const git = env && trustedProgram("git", c, env)
  if (!env || !git) return false
  // El recorrido de .git y la lectura de la configuración por git, en paralelo.
  const configs = ["config", "config.worktree"].map((n) => join(gitdir, n)).filter((f) => lst(f))
  const checks = await Promise.all([gitDirLayoutTrusted(gitdir), ...configs.map((f) => gitConfigFileTrusted(f, git))])
  if (!checks.every(Boolean)) return false
  const out = await runGit(git, ["rev-parse", "--is-bare-repository", "--is-inside-git-dir", "--show-toplevel", "--absolute-git-dir"], d, definedOnly(env))
  if (out === null) return false
  const lines = out.split("\n")
  if (lines.length < 4 || lines[0] !== "false" || lines[1] !== "false") return false
  try {
    return realpathSync(lines[2]!) === c && realpathSync(lines[3]!) === gitdir
  } catch {
    return false
  }
}

export interface ReadOnlyResult {
  /** Comando de la lista, con opciones permitidas y rutas dentro de cwd. */
  ok: boolean
  /** Es un git: además hay que verificar el repositorio (gitRepoTrusted) y pasar gitHardeningEnv(). */
  git: boolean
}

/**
 * Parte síncrona de la revisión de solo lectura: ¿es un comando de la lista, con opciones permitidas, sin
 * `..` y sin rutas fuera de cwd? `dir` es la carpeta donde corre (el `cwd` de la llamada a bash, ya
 * resuelto); por omisión, cwd. Para git, `ok` NO basta: falta gitRepoTrusted (ver isReadOnlyCommand).
 */
export function readOnlyCheck(command: string, cwd: string, dir: string = cwd): ReadOnlyResult {
  const no = { ok: false, git: false }
  const parsed = parseCommand(command)
  if (!parsed || parsed.glob || parsed.tilde) return no
  if (!isInside(dir, cwd)) return no
  const [prog, ...rest] = parsed.words as [string, ...string[]]
  if (rest.some(hasDotDot)) return no
  const inside = (p: string) => p !== "" && !hasDotDot(p) && isInside(resolvePath(p, dir), cwd)
  const check = (v: string, kind: Val) => !hasDotDot(v) && (kind === "path" ? inside(v) : kind === "text" ? true : kind.test(v))
  if (prog === "find") return { ok: findReadOnly(rest, inside), git: false }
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
    return { ok: true, git: true }
  }
  if (!Object.hasOwn(READ_ONLY, prog)) return no
  const spec = READ_ONLY[prog]!
  const p = parseOpts(spec, rest, check)
  if (!p) return no
  const ops = p.operands
  const ok = (b: boolean) => ({ ok: b, git: false })
  switch (spec.operands) {
    case "none":
      return ok(ops.length === 0)
    case "text":
      return ok(true)
    case "date":
      // M-2: `-d 'TZ="/ruta" …'` hace que date abra ese archivo (fuera de cwd, o un FIFO que lo cuelga): se pregunta.
      if (p.opts.some((o) => (o.name === "-d" || o.name === "--date") && /TZ\s*=/i.test(o.value ?? ""))) return ok(false)
      return ok(ops.every((o) => o.startsWith("+")))
    case "one-path":
      return ok(ops.length <= 1 && ops.every(inside))
    case "head-tail":
      // "+N" como operando es la forma vieja de tail (+1f sigue el archivo): se pregunta. "-" (entrada estándar), también.
      return ok(ops.every((o) => !o.startsWith("+") && o !== "-" && inside(o)))
    case "pattern-paths": {
      const given = p.opts.some((o) => ["-e", "-f", "--regexp", "--file", "--files"].includes(o.name))
      return ok((given ? ops : ops.slice(1)).every(inside))
    }
    case "files":
      // diff lee los archivos de dentro de dos carpetas siguiendo enlaces: solo archivos.
      return ok(ops.every((o) => inside(o) && !isDir(resolvePath(o, dir))))
    default:
      return ok(ops.every(inside))
  }
}

/** Programas de la lista que muestran lo que leen (ls, stat, file, find, wc, which… solo dan nombres, metadatos o cuentas). */
const CONTENT_READERS = new Set(["cat", "head", "tail", "grep", "rg", "sort", "uniq", "diff"])
/** Subcomandos de git que muestran el contenido de los archivos que nombran (status, ls-files y branch solo dan nombres). */
const GIT_CONTENT = new Set(["diff", "log", "show", "blame"])

/** El tipo del valor de una opción ya analizada ("-f", "--file") en su lista; undefined si no lleva valor. */
function optKind(spec: CmdSpec, name: string): Val | undefined {
  if (name.startsWith("--")) {
    const n = name.slice(2)
    return (spec.longArg && Object.hasOwn(spec.longArg, n) ? spec.longArg[n] : undefined) ?? (spec.longOpt && Object.hasOwn(spec.longOpt, n) ? spec.longOpt[n] : undefined)
  }
  const c = name.slice(1)
  return (spec.arg && Object.hasOwn(spec.arg, c) ? spec.arg[c] : undefined) ?? (spec.optArg && Object.hasOwn(spec.optArg, c) ? spec.optArg[c] : undefined)
}

/** Lo que un comando de solo lectura podría mandar a la nube: un archivo con nombre sensible, o todo lo de una carpeta. */
export type CloudReadRisk = { kind: "sensitive"; path: string } | { kind: "recursive"; prog: string } | null

/**
 * I1 (revisión final SP5): con la sesión de la nube activa, la salida de un comando de solo lectura auto-permitido viaja al
 * proveedor. ¿Muestra el contenido de un archivo sensible (`cat .env`, `head -n 5 .env`, `git show HEAD:.env`,
 * `grep X .env`) o lee recursivamente una carpeta (`grep -r X .`, `rg X`, `rg -uu X dir`)? `dir` es la carpeta donde corre
 * (las rutas relativas se resuelven ahí) y `sensitive` recibe la ruta absoluta (control/sensitive.ts: el nombre o el de su
 * destino real). Los programas que solo dan nombres o metadatos (ls, stat, file, find, wc…) no cuentan. null: nada que
 * preguntar (o no es un comando de la lista: la política ya pregunta).
 */
export function cloudReadRisk(command: string, dir: string, sensitive: (abs: string) => boolean): CloudReadRisk {
  const parsed = parseCommand(command)
  if (!parsed) return null
  const [prog, ...rest] = parsed.words as [string, ...string[]]
  let spec: CmdSpec
  let args: string[]
  if (prog === "git") {
    let i = 0
    while (i < rest.length && GIT_GLOBAL_OK.has(rest[i]!)) i++
    const sub = rest[i]
    if (!sub || !GIT_CONTENT.has(sub) || !Object.hasOwn(GIT_READ_ONLY, sub)) return null
    spec = GIT_READ_ONLY[sub]!
    args = rest.slice(i + 1)
  } else if (CONTENT_READERS.has(prog) && Object.hasOwn(READ_ONLY, prog)) {
    spec = READ_ONLY[prog]!
    args = rest
  } else return null
  // git: "HEAD:.env" o "HEAD~1:config/.env" nombran un archivo después del último ":"
  const named = (o: string) => (prog === "git" && o.includes(":") ? o.slice(o.lastIndexOf(":") + 1) : o)
  const isSensitive = (o: string) => o !== "" && o !== "-" && (sensitive(resolve(dir, o)) || sensitive(resolvePath(o, dir)))
  const p = parseOpts(spec, args, () => true)
  if (!p) {
    // opciones fuera de la lista (la política pregunta, pero una regla del usuario como "bash:grep" pudo permitirlo): sin
    // saber qué es operando, se revisa cada palabra y se supone lo peor de grep -R/rg
    for (const w of args) if (!w.startsWith("-") && isSensitive(named(w))) return { kind: "sensitive", path: w }
    if (prog === "rg" || (prog === "grep" && args.some((w) => /^-[^-]*[rR]/.test(w) || w === "--recursive" || w === "--dereference-recursive"))) return { kind: "recursive", prog }
    return null
  }
  const has = (...names: string[]) => p.opts.some((o) => names.includes(o.name))
  // rg --files solo lista nombres
  if (prog === "rg" && has("--files")) return null
  let paths = p.operands
  if (spec.operands === "pattern-paths" && !has("-e", "-f", "--regexp", "--file")) paths = paths.slice(1)
  const valued = p.opts.filter((o) => o.value !== undefined && optKind(spec, o.name) === P).map((o) => o.value!)
  // la ruta como se escribió (su nombre) y la física (el destino de un enlace también cuenta)
  for (const o of [...paths.map(named), ...valued]) if (isSensitive(o)) return { kind: "sensitive", path: o }
  // lecturas recursivas: grep -r/-R (sin rutas, la carpeta actual) y rg (siempre recursivo sobre carpetas o sin rutas)
  const overDir = paths.length === 0 || paths.some((o) => isDir(resolvePath(o, dir)))
  if (prog === "grep" && has("-r", "-R", "--recursive") && overDir) return { kind: "recursive", prog }
  if (prog === "rg" && overDir) return { kind: "recursive", prog }
  return null
}

/**
 * ¿Es un comando de solo lectura de la lista, sin rutas fuera de cwd, cuyo programa se encuentra fuera de cwd
 * en un PATH de solo entradas absolutas y, si es git, en un repositorio confiable?
 */
export async function isReadOnlyCommand(command: string, cwd: string, dir: string = cwd): Promise<boolean> {
  const a = autoAllowSync(command, cwd, dir)
  return a !== null && (!a.git || (await gitRepoTrusted(dir, cwd)))
}

/**
 * Parte síncrona del auto-permiso de un comando de bash: comando de la lista (readOnlyCheck), entorno de lista
 * blanca (autoAllowEnv; null si el PATH no sirve), setsid/bash/programa encontrados con ESE PATH fuera de cwd y,
 * para rg, archivos de ignorar regulares. Devuelve el entorno que debe llevar la decisión, o null (preguntar).
 * Para git falta además gitRepoTrusted.
 */
function autoAllowSync(command: string, cwd: string, dir: string): { git: boolean; env: GitEnv } | null {
  const r = readOnlyCheck(command, cwd, dir)
  if (!r.ok) return null
  const env = autoAllowEnv(cwd, r.git)
  if (!env) return null
  const prog = parseCommand(command)!.words[0]!
  if (!launchTrusted(prog, cwd, env)) return null
  if (prog === "rg" && !rgIgnoreFilesRegular(dir, cwd)) return null
  return { git: r.git, env }
}

function isDir(p: string): boolean {
  try {
    return statSync(p).isDirectory()
  } catch {
    return false
  }
}

// ---------------------------------------------------------------------------------------------------
// Reglas de "siempre en esta sesión"

/**
 * Programas que lanzan otros programas o código arbitrario: con ellos un prefijo no limita nada, así
 * que "siempre" guarda el comando exacto.
 */
const LAUNCHERS = new Set(
  "env xargs sudo doas su nohup time nice ionice timeout stdbuf setsid chroot command builtin exec eval source . sh bash zsh dash ksh mksh fish csh tcsh busybox node nodejs deno npx bunx pnpx uvx perl ruby php lua luajit ssh watch script flock parallel awk gawk mawk nawk sed find strace ltrace gdb valgrind unbuffer expect tmux screen nsenter unshare firejail systemd-run run-parts wsl cmd powershell pwsh ! coproc [[ { if while until for case select function".split(" "),
)
const isLauncher = (w: string) => LAUNCHERS.has(w) || /^python[0-9.]*$/.test(w) || /^pypy[0-9.]*$/.test(w)
/** Programas que copian, transfieren o escriben donde se les diga: "siempre" solo para el comando exacto. */
const EXACT_ONLY = new Set(["tar", "rsync", "scp", "dd", "curl", "wget", "ssh"])
/** CLIs con subcomandos: la regla es de dos palabras (git status, docker ps, make <objetivo>). */
const MULTIPLEXERS = new Set("git docker podman kubectl helm npm pnpm yarn bun pip pip3 uv go cargo make terraform gh aws gcloud az systemctl brew apt".split(" "))
/** Subcomandos que ejecutan paquetes, archivos o programas cualesquiera: regla exacta. */
const SUB_LAUNCHERS: Record<string, Set<string>> = {
  npm: new Set(["exec", "x", "explore"]),
  pnpm: new Set(["exec", "dlx"]),
  yarn: new Set(["exec", "dlx", "node"]),
  bun: new Set(["x", "run", "exec"]),
  uv: new Set(["run", "tool"]),
  go: new Set(["run", "generate", "tool"]),
  cargo: new Set(["install"]),
  docker: new Set(["run", "exec"]),
  podman: new Set(["run", "exec"]),
  kubectl: new Set(["exec", "run", "debug"]),
}
/** Un subcomando "simple" (o un objetivo de make): sin rutas, puntos, comodines ni opciones. */
const PLAIN_SUB = /^[A-Za-z][A-Za-z0-9_-]*(:[A-Za-z0-9_-]+)*$/
const isAssignment = (w: string) => /^[A-Za-z_][A-Za-z0-9_]*\+?=/.test(w)

/** web_fetch: la regla por dominio `web_fetch:<host[:puerto]>` (el host como lo deja URL: minúsculas, punycode, sin el
 * puerto por omisión), o null si la URL no se puede leer. */
function webRule(args: Args): string | null {
  try {
    return `web_fetch:${new URL(String(args.url ?? "").trim()).host}`
  } catch {
    return null
  }
}

/** ¿La URL de web_fetch es de esta máquina (localhost, 127/8, ::1…)? Una URL que no se puede leer cuenta como sí. */
function webLoopback(args: Args): boolean {
  try {
    return isLoopbackHost(new URL(String(args.url ?? "").trim()).hostname)
  } catch {
    return true
  }
}

/**
 * Regla de "siempre en esta sesión": la herramienta, o para bash el prefijo del comando (`bash:rm`,
 * `bash:docker ps`) o, si un prefijo no limitaría nada (intérpretes, envolturas, copias/transferencias,
 * opciones o rutas en la segunda palabra, sintaxis de shell), el comando exacto (`bash=<comando>`).
 */
export function ruleFor(tool: Tool, args: Args): string {
  if (tool.spec.name === "web_fetch") return webRule(args) ?? "web_fetch"
  // las sesiones de terminal (SP10): las reglas de bash sobre el comando de session_start o el texto de session_send
  if (SESSION_SHELL.has(tool.spec.name)) return bashRuleFor(shellText(tool.spec.name, args))
  if (tool.spec.name !== "bash") return tool.spec.name
  return bashRuleFor(String(args.command ?? ""))
}

/** Las herramientas de las sesiones de terminal que la política trata como bash (su comando o su texto). */
const SESSION_SHELL = new Set(["session_start", "session_send"])

/** Lo que la política trata como el comando de bash: `command` de bash y de session_start, `text` de session_send. */
function shellText(name: string, args: Args): string {
  return String((name === "session_send" ? args.text : args.command) ?? "")
}

/** La regla de "siempre en esta sesión" de un comando de bash (ver ruleFor). */
function bashRuleFor(command: string): string {
  const cmd = command.trim()
  const exact = "bash=" + cmd
  const parsed = parseCommand(cmd)
  if (!parsed) return exact
  const w = parsed.words
  const w0 = w[0]!
  const plain = (x: string | undefined) => x !== undefined && x !== "" && !x.startsWith("-") && !/[*?[\]{}~=\\'"]/.test(x)
  const base = basename(w0)
  if (!plain(w0) || isAssignment(w0) || isLauncher(base) || EXACT_ONLY.has(base)) return exact
  if (MULTIPLEXERS.has(base)) {
    if (w0 !== base) return exact // /usr/bin/git …: no se generaliza
    const sub = w[1]
    if (sub === undefined || !PLAIN_SUB.test(sub) || SUB_LAUNCHERS[w0]?.has(sub)) return exact
    return `bash:${w0} ${sub}`
  }
  return "bash:" + w0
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

/** ¿Algún componente es una carpeta .git (también .GIT, ".git." o el nombre corto GIT~1 de Windows)? */
function hasGitComponent(p: string): boolean {
  return p.split(/[\\/]/).some((c) => {
    const n = c.toLowerCase().replace(/[. ]+$/, "")
    return n === ".git" || /^git~\d+$/.test(n)
  })
}

// ---------------------------------------------------------------------------------------------------

/** ¿Una regla de bash con prefijo (`bash:…`) o exacta (`bash=…`) permite el comando? (no la regla "bash") */
function matchesBashRule(rule: string, args: Args): boolean {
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
  /**
   * Raíces de solo lectura (Task 36: las carpetas de las skills, ya con su ruta real): leer dentro no pregunta, escribir
   * dentro siempre pregunta. Cada ruta se compara por su ruta real (isInside): un enlace o un `..` que sale de la raíz no
   * cuenta como dentro. La guarda de archivos sensibles (control/sensitive.ts) sigue aplicando encima.
   */
  readRoots?: () => string[]
  /**
   * La raíz del proyecto (realpath; null mientras no se conoce): con la carpeta de trabajo, lo que los modos edits y auto
   * cuentan como "dentro del proyecto".
   */
  projectRoot?: () => string | null
  /**
   * La jaula de bash está configurada (activa, o con `sandbox.mode` "on" sin servir): entonces `sandbox: false` siempre
   * pregunta (OUTSIDE_SANDBOX_NOTE). Sin jaula, ese parámetro no cambia nada (como antes).
   */
  sandboxed?: () => boolean
  /**
   * Las sesiones de terminal (SP10): lo que se sabe de la ventana `name` de chimp (TerminalSessions.view; undefined si no se
   * sabe): si corre en la jaula (con la jaula configurada, escribir en una que no, o que no se conoce, pregunta siempre,
   * como `sandbox: false`), su carpeta (la de las reglas y los modos; sin ella pregunta), lo escrito sin Enter (el texto
   * nuevo se evalúa junto con eso: term/send-plan.ts) y si la creó el modelo en esta corrida (session_stop). Con ella,
   * /permissions describe las reglas de las sesiones.
   */
  sessionWindow?: (name: string) => SessionView | undefined
}

/** La nota (y el porqué de la pregunta fija) de un bash con `sandbox: false`. */
export const OUTSIDE_SANDBOX_NOTE = "⚠ outside the sandbox: this command runs outside chimp's sandbox (keys and ~/.ssh visible, can write anywhere)"
/** La nota de un texto para una sesión de terminal que corre fuera de la jaula (o que no se sabe si corre en ella). */
export const OUTSIDE_SESSION_NOTE = "⚠ outside the sandbox: this terminal session runs outside chimp's sandbox (keys and ~/.ssh visible, can write anywhere), so what is typed into it runs there"
/** La nota (y el porqué de la pregunta fija, una vez) de un session_send que edita o vuelve a correr una línea que chimp no
 * ve (term/send-plan.ts). */
export function unseenNote(why: string): string {
  return `edits or re-runs a line chimp can not see: ${why}`
}
/** La nota de un session_stop de una sesión que el modelo no creó en esta corrida. */
export const NOT_MODEL_SESSION_NOTE = "the model did not start this terminal session in this run (an earlier run, or you with /sessions new)"
/** La nota de un session_send a una ventana cuya carpeta no se sabe. */
export const UNKNOWN_SESSION_DIR = "the folder of this terminal session is not known (a line may have changed it)"

/** Resultado intermedio: un git de solo lectura que falta verificar (gitRepoTrusted). */
type Pending = { kind: "git"; dir: string; rule: string; env: GitEnv }
/** Una pregunta que ningún modo de permiso afloja (`sticky`: el porqué, para la nota del diálogo; `note`: la nota que
 * lleva también en el modo ask). */
type Sticky = { kind: "ask"; rule: string; sticky: string; note?: string; once?: true }

/** Herramientas que una regla de skill puede nombrar sola (allowed-tools traducidas o skills.allow). */
const SKILL_TOOL_RULES = new Set(["read_file", "write_file", "edit_file", "glob", "grep", "list_dir"])

/**
 * ¿Una regla de turno (allowed-tools de una skill personal) es aceptable? Solo herramientas de archivos y prefijos `bash:`
 * analizables; nunca "bash" (todo), `bash=`, web_fetch ni web_search. Defensa extra: translateAllowedTools ya las filtra.
 */
function turnRuleOk(r: string): boolean {
  if (SKILL_TOOL_RULES.has(r)) return true
  if (!r.startsWith("bash:")) return false
  const p = parseCommand(r.slice(5).trim())
  return p !== null && !p.glob && !p.tilde
}

export class PermissionPolicy {
  readonly sessionRules = new Set<string>()
  /** allowed-tools de las skills personales cargadas en el turno en curso (Task 37): valen hasta que el turno termina. */
  private turnRules = new Set<string>()
  /** skills.allow de las skills activas (de la configuración del usuario), por skill. */
  private skillRules = new Map<string, string[]>()
  private protectedDirs: string[]
  private readRoots: () => string[]
  private projectRoot: () => string | null
  private sandboxed: () => boolean
  private sessionWindow: ((name: string) => SessionView | undefined) | null
  /**
   * El modo de permiso de esta sesión (control/permission-modes.ts): empieza en `permissions.mode` de la configuración del
   * usuario ("ask" si falta o no es válido) y lo cambian Shift+Tab y /permissions. Nunca se guarda en la sesión.
   */
  mode: PermissionMode
  constructor(
    private cfg: { allow: string[]; deny: string[]; mode?: PermissionMode },
    private cwd: string,
    opts: PolicyOptions = {},
  ) {
    this.protectedDirs = opts.protectedDirs ?? [dirname(configPath())]
    this.readRoots = opts.readRoots ?? (() => [])
    this.projectRoot = opts.projectRoot ?? (() => null)
    this.sandboxed = opts.sandboxed ?? (() => false)
    this.sessionWindow = opts.sessionWindow ?? null
    this.mode = isPermissionMode(cfg.mode) ? cfg.mode : "ask"
  }

  /** Lo que los modos edits y auto cuentan como el proyecto: la carpeta de trabajo y la raíz del proyecto. */
  private projectRoots(): string[] {
    const root = this.projectRoot()
    return root && root !== this.cwd ? [this.cwd, root] : [this.cwd]
  }

  /**
   * ¿Escribir en `p` deja el archivo dentro del proyecto (o, con `tmp`, de /tmp)? Por la ruta y por el destino real de la
   * escritura (targetIdentity: sigue un enlace final; uno colgante cuenta como fuera).
   */
  private writeInside(p: string, roots: string[], tmp: boolean): boolean {
    const target = targetIdentity(p)
    if (!target.startsWith("/")) return false
    if (roots.some((r) => isInside(p, r) && isInside(target, r))) return true
    return tmp && inTmp(p) && inTmp(target)
  }

  /**
   * Aplica el modo de permiso a una pregunta de la política. edits: write_file / edit_file dentro del proyecto. auto: además
   * escrituras en /tmp, lecturas dentro del proyecto o de /tmp, todo bash salvo lo que bashRail detiene y las demás
   * herramientas (web_fetch, web_search, screenshot…). Lo que el modo no cubre sigue preguntando, con una nota que dice
   * por qué. Las preguntas `sticky` (escrituras protegidas, un comando que podría esquivar una regla deny) nunca se aflojan.
   */
  private applyMode(tool: Tool, args: Args, r: AskDecision | Sticky): Decision {
    const m = this.mode
    const covers = m === "auto" || (m === "edits" && tool.kind === "write")
    if ("sticky" in r) {
      const once = r.once ? { once: true as const } : {}
      return covers ? { kind: "ask", rule: r.rule, note: stillAsksNote(m, r.sticky), ...once } : { kind: "ask", rule: r.rule, ...(r.note ? { note: r.note } : {}), ...once }
    }
    if (!covers) return r
    const roots = this.projectRoots()
    const allow: Decision = { kind: "allow", reason: MODE_ALLOW_REASON[m as "edits" | "auto"] }
    const outside = (p: string) => stillAsksNote(m, `${displayPath(p, this.cwd)} is outside the project${m === "edits" ? "" : " and /tmp"}`)
    let paths: string[]
    try {
      paths = tool.paths(args, this.cwd)
    } catch {
      return r
    }
    if (tool.kind === "write") {
      if (paths.length === 0) return r
      const out = paths.find((p) => !this.writeInside(p, roots, m === "auto"))
      return out === undefined ? allow : { ...r, note: outside(out) }
    }
    if (tool.spec.name === "bash" || SESSION_SHELL.has(tool.spec.name)) {
      // las sesiones de terminal: los mismos rieles sobre su comando o la línea que corre; session_send en la carpeta de
      // la ventana (sin ella, pregunta)
      const cmd = this.shellLine(tool.spec.name, args)
      let dir = paths[0] ?? this.cwd
      if (tool.spec.name === "session_send") {
        const w = this.sendDir(args)
        if (w === null) return { kind: "ask", rule: "bash=" + cmd.trim(), note: stillAsksNote(m, UNKNOWN_SESSION_DIR) }
        dir = w
      }
      const why = bashRail(cmd, dir, roots)
      // la regla exacta: "esta sesión" en este diálogo no debe permitir otros comandos con el mismo prefijo
      return why === null ? allow : { kind: "ask", rule: "bash=" + cmd.trim(), note: stillAsksNote(m, why) }
    }
    if (tool.kind === "read") {
      const out = paths.find((p) => !insideRoots(p, roots) && !inTmp(p))
      return out === undefined ? allow : { ...r, note: outside(out) }
    }
    return allow
  }

  /** Una decisión de la política con el modo de permiso aplicado. */
  private withMode(tool: Tool, args: Args, r: Decision | Sticky): Decision {
    return r.kind === "ask" ? this.applyMode(tool, args, r) : r
  }

  /** Motivo por el que una escritura siempre pregunta (.git, configuración de chimp, enlace duro), o null. */
  private protectedWrite(paths: string[]): string | null {
    for (const p of paths) {
      // Donde terminaría la escritura, con el mismo resolvedor que las herramientas (sigue un enlace final;
      // un enlace colgante incluye su destino en el texto).
      const real = targetIdentity(p)
      if (hasGitComponent(p) || hasGitComponent(real)) return "writes inside a .git directory always ask"
      for (const d of this.protectedDirs) if (isInside(p, d)) return "writes to the chimp configuration always ask"
      for (const r of this.readRoots()) if (isInside(p, r)) return "writes inside a skill folder always ask"
      try {
        // Un enlace duro puede ser .git/config u otro archivo protegido con otro nombre.
        const st = statSync(p)
        if (st.isFile() && st.nlink > 1) return "writes to hard-linked files always ask"
      } catch {
        // no existe todavía
      }
    }
    return null
  }

  /** Toda la política salvo la verificación de repositorio de git, que es asíncrona. */
  private evaluate(tool: Tool, args: Args): Decision | Pending | Sticky {
    const name = tool.spec.name
    for (const r of this.cfg.deny) if (r === name) return { kind: "deny", reason: `denied by rule "${r}" in config.json` }
    // job_kill solo detiene un trabajo que chimp lanzó en esta corrida (por id): no pregunta (el modo plan lo niega aparte)
    if (name === "job_kill") return { kind: "allow", reason: "stops a background job chimp started" }
    // las sesiones de terminal (SP10): leer no pregunta; las teclas que no pueden correr una línea (C-c, C-d, C-z, C-l,
    // Escape) tampoco (el modo plan niega todo menos session_read aparte)
    if (name === "session_read") return { kind: "allow", reason: "reads chimp's terminal sessions" }
    const plan = name === "session_send" ? this.sendPlan(args) : null
    if (plan && plan.line === "" && !plan.unseen) return { kind: "allow", reason: "control keys only" }
    // session_send: la carpeta de la ventana (sin ella, nada cuenta como dentro del directorio de trabajo)
    const sendDir = name === "session_send" ? this.sendDir(args) : null
    const paths = name === "session_send" ? (sendDir === null ? [] : [sendDir]) : tool.paths(args, this.cwd)
    const inCwd = name === "session_send" ? sendDir !== null && isInside(sendDir, this.cwd) : paths.every((p) => isInside(p, this.cwd))
    // las reglas de skills (allowed-tools de este turno y skills.allow) valen como las de sesión, y solo dentro del directorio
    // de trabajo. Nunca saltan una guardia: el modo plan, los archivos sensibles y egress van después, en el ToolRunner.
    const skillScoped: [string, string][] = inCwd ? this.skillRuleEntries() : []
    const rules: [string, string][] = [...this.cfg.allow.map((r): [string, string] => [r, "config"]), ...[...this.sessionRules].map((r): [string, string] => [r, "session"]), ...skillScoped]
    if (name === "session_stop") {
      // como job_kill, solo las que el modelo creó en esta corrida; las de una corrida anterior o las que creó el usuario
      // (/sessions new) preguntan (una regla "session_stop" las permite)
      if (this.sessionWindow?.(String(args.name ?? ""))?.agent === true) return { kind: "allow", reason: "stops a terminal session the model started in this run" }
      for (const [r, src] of rules) if (r === name) return { kind: "allow", reason: `rule "${r}" (${src})` }
      return { kind: "ask", rule: name, note: NOT_MODEL_SESSION_NOTE }
    }
    // session_start (su comando) y session_send (su texto) van como bash (SP10 §3): las reglas `bash:` deny/allow, los
    // modos y los rieles de auto; nunca el auto-permiso de los comandos de solo lectura (una sesión no tiene el tope de
    // tiempo ni el entorno mínimo de esos comandos: lo que se escribe en ella sigue corriendo)
    if (name === "bash" || SESSION_SHELL.has(name)) {
      const session = name !== "bash"
      // session_send: la línea que la terminal va a correr (lo escrito antes sin Enter más el texto), no solo el texto
      const cmd = plan ? plan.line : shellText(name, args)
      const asBash: Args = { command: cmd }
      const exact = cmd.trim() === "" ? name : "bash=" + cmd.trim()
      const d: DenyResult = cmd.trim() === "" ? (this.cfg.deny.includes("bash") ? { kind: "deny", rule: "bash" } : { kind: "none" }) : bashDeny(this.cfg.deny, cmd)
      if (d.kind === "deny") return { kind: "deny", reason: `denied by rule "${d.rule}" in config.json` }
      // fuera de la jaula: siempre pregunta (ni las reglas allow, ni los comandos de solo lectura, ni edits/auto la aflojan;
      // en bypass el controlador contesta como a todo lo demás). Escribir en una sesión que corre fuera de la jaula (o de
      // la que no se sabe) es un comando nuevo fuera de ella: igual. Lo que chimp no ve (teclas que editan o recorren el
      // historial, un Enter suelto…) también, una vez
      const once: string[] = []
      if (this.sandboxed()) {
        if (name === "session_send" && this.sessionWindow?.(String(args.name ?? ""))?.jailed !== true) once.push(OUTSIDE_SESSION_NOTE)
        if (name !== "session_send" && args.sandbox === false) return { kind: "ask", rule: exact, sticky: OUTSIDE_SANDBOX_NOTE, note: OUTSIDE_SANDBOX_NOTE, once: true }
      }
      if (plan?.unseen) once.push(unseenNote(plan.unseen))
      if (once.length) return { kind: "ask", rule: exact, sticky: once.join("\n"), note: once.join("\n"), once: true }
      // lo que cambia la shell para las líneas siguientes (alias, trap, bind, PROMPT_COMMAND…) siempre pregunta
      if (plan?.hooks) {
        const why = `${plan.hooks}, which chimp can not check`
        return { kind: "ask", rule: exact, sticky: why, note: why }
      }
      if (d.kind === "uncertain") {
        // Solo una regla exacta aprobada por el usuario permite un comando que podría esquivar una regla deny.
        if (inCwd) for (const [r, src] of rules) if (r.startsWith("bash=") && matchesBashRule(r, asBash)) return { kind: "allow", reason: `rule "${r}" (${src})` }
        return { kind: "ask", rule: "bash=" + cmd.trim(), sticky: "the command may run something a deny rule in your config blocks" }
      }
      for (const [r, src] of rules) if (r === "bash") return { kind: "allow", reason: `rule "${r}" (${src})` }
      // Las reglas de prefijo o exactas valen solo si la llamada corre dentro del directorio de trabajo.
      if (inCwd) for (const [r, src] of rules) if (matchesBashRule(r, asBash)) return { kind: "allow", reason: `rule "${r}" (${src})` }
      if (!session && inCwd && !hasDotDot(String(args.cwd ?? ""))) {
        const dir = paths[0] ?? this.cwd
        // I-B/ronda 4: solo con el entorno de lista blanca y si bash encontraría el programa (y setsid y bash) con
        // ESE PATH fuera de cwd. La decisión lleva el entorno y el tope de tiempo.
        const auto = autoAllowSync(cmd, this.cwd, dir)
        if (auto)
          return auto.git
            ? { kind: "git", dir, rule: ruleFor(tool, args), env: auto.env }
            : { kind: "allow", reason: "read-only command", env: auto.env, timeoutMs: AUTO_ALLOW_TIMEOUT_MS }
      }
      return { kind: "ask", rule: session ? bashRuleFor(cmd) : ruleFor(tool, args) }
    }
    if (name === "web_fetch") {
      // por dominio (Task 42): "web_fetch:<host>" permite o niega ese host; "web_fetch" permite todos salvo localhost, que
      // solo pasa con el permiso explícito del diálogo o con una regla de ese mismo host. Nunca se auto-permite.
      const rule = ruleFor(tool, args)
      const same = (r: string) => r.toLowerCase() === rule
      for (const r of this.cfg.deny) if (same(r)) return { kind: "deny", reason: `denied by rule "${r}" in config.json` }
      const loop = webLoopback(args)
      for (const [r, src] of rules) if (same(r) || (r === name && !loop)) return { kind: "allow", reason: `rule "${r}" (${src})` }
      return { kind: "ask", rule }
    }
    const rawPath = String(args.path ?? "")
    if (tool.kind === "write") {
      const prot = this.protectedWrite(paths)
      if (prot) return { kind: "ask", rule: name, sticky: prot }
      for (const r of this.cfg.allow) if (r === name) return { kind: "allow", reason: `rule "${r}" (config)` }
      // "siempre en esta sesión" para escribir solo vale dentro del directorio de trabajo y sin "..".
      if (inCwd && !hasDotDot(rawPath)) {
        for (const r of this.sessionRules) if (r === name) return { kind: "allow", reason: `rule "${r}" (session)` }
        for (const [r, src] of skillScoped) if (r === name) return { kind: "allow", reason: `rule "${r}" (${src})` }
      }
      return { kind: "ask", rule: name }
    }
    for (const [r, src] of rules) if (r === name) return { kind: "allow", reason: `rule "${r}" (${src})` }
    if (tool.kind === "read") {
      if (name === "glob") {
        // La herramienta ya rechaza estos patrones; aquí, por si acaso, se pregunta.
        const pattern = String(args.pattern ?? "")
        if (isAbsolute(pattern) || /^[A-Za-z]:/.test(pattern) || /^[\\/~]/.test(pattern) || pattern.includes("..")) return { kind: "ask", rule: name, sticky: "the glob pattern leaves the working directory" }
      }
      // "enlace/.." se resuelve léxicamente aquí, pero físicamente si la ruta llega cruda a otro programa (rg).
      if (hasDotDot(rawPath)) return { kind: "ask", rule: name }
      // raíces de solo lectura (las carpetas de las skills): por ruta real, sin `..` (arriba); sin rutas no cuenta
      if (!inCwd && paths.length > 0) {
        const roots = this.readRoots()
        if (roots.length > 0 && paths.every((p) => roots.some((r) => isInside(p, r)))) return { kind: "allow", reason: "read inside a skill folder" }
      }
      if (inCwd) return { kind: "allow", reason: "read inside the working directory" }
      return { kind: "ask", rule: name }
    }
    return { kind: "ask", rule: ruleFor(tool, args) }
  }

  /**
   * La decisión completa (usar esta en el agente). Asíncrona porque un git de solo lectura se verifica
   * corriendo git (configuración local y forma del repositorio, con tope de 2 s por proceso). Todo comando
   * auto-permitido trae `env` (lista blanca) y `timeoutMs`; un git, además, `hardenedGit`. El agente los pasa a la
   * herramienta con runOptionsFor(d), justo antes de cada ejecución (M5).
   */
  async decide(tool: Tool, args: Args): Promise<Decision> {
    const r = this.evaluate(tool, args)
    if (r.kind !== "git") return this.carry(tool, args, this.withMode(tool, args, r))
    if (await gitRepoTrusted(r.dir, this.cwd)) return { kind: "allow", reason: "read-only git command", env: r.env, timeoutMs: AUTO_ALLOW_TIMEOUT_MS, hardenedGit: true }
    return this.withMode(tool, args, { kind: "ask", rule: r.rule })
  }

  /**
   * Versión síncrona y más estricta de decide(): igual en todo, salvo que un git de solo lectura nunca se
   * auto-permite (pregunta), porque verificar el repositorio requiere correr git. El modo de permiso se aplica igual.
   */
  check(tool: Tool, args: Args): Decision {
    const r = this.evaluate(tool, args)
    return this.carry(tool, args, this.withMode(tool, args, r.kind === "git" ? { kind: "ask", rule: r.rule } : r))
  }

  /** session_send y session_stop: la decisión lleva lo que se supo de la ventana (la herramienta revisa que siga igual). */
  private carry(tool: Tool, args: Args, d: Decision): Decision {
    const n = tool.spec.name
    if ((n !== "session_send" && n !== "session_stop") || d.kind === "deny") return d
    const v = this.sessionWindow?.(String(args.name ?? ""))
    return v ? ({ ...d, session: v } as Decision) : d
  }

  /** Lo que una llamada a session_send hace correr, sobre lo que chimp escribió antes en esa ventana sin Enter. */
  private sendPlan(args: Args): SendPlan {
    const v = this.sessionWindow?.(String(args.name ?? ""))
    return planSend(v ? v.pending : null, sendInput(args))
  }

  /** La carpeta de la ventana de un session_send (la de su arranque mientras ninguna línea pudo cambiarla), o null. */
  private sendDir(args: Args): string | null {
    return this.sessionWindow?.(String(args.name ?? ""))?.cwd ?? null
  }

  /** El comando que la política evalúa: el de bash y session_start, la línea de session_send. */
  private shellLine(name: string, args: Args): string {
    return name === "session_send" ? this.sendPlan(args).line : shellText(name, args)
  }

  /** Lo que la guarda de archivos sensibles revisa de un session_send: la línea que corre (o, si chimp no la ve, el texto). */
  sessionLine(args: Args): string {
    return this.sendPlan(args).line || sendInput(args).text
  }

  remember(rule: string): void {
    this.sessionRules.add(rule)
  }

  /** Las allowed-tools de una skill personal cargada en este turno (solo las aceptables: turnRuleOk). */
  addTurnRules(rules: string[]): void {
    for (const r of rules) if (turnRuleOk(r)) this.turnRules.add(r)
  }
  /** Fin del turno (o empieza otra operación): las allowed-tools dejan de valer. */
  clearTurnRules(): void {
    this.turnRules.clear()
  }
  /** Las de `skills.allow` de una skill (de la configuración del usuario) mientras esté activa; null las quita. */
  setSkillRules(name: string, rules: string[] | null): void {
    if (rules && rules.length > 0) this.skillRules.set(name, [...rules])
    else this.skillRules.delete(name)
  }
  /** Las reglas de turno vigentes (para /permissions y las pruebas). */
  get activeTurnRules(): string[] {
    return [...this.turnRules]
  }
  /** Las reglas de skills.allow vigentes, por skill. */
  get activeSkillRules(): Record<string, string[]> {
    return Object.fromEntries(this.skillRules)
  }

  private skillRuleEntries(): [string, string][] {
    return [
      ...[...this.turnRules].map((r): [string, string] => [r, "skill (this turn)"]),
      ...[...this.skillRules].flatMap(([n, rs]) => rs.map((r): [string, string] => [r, `skills.allow of ${n}`])),
    ]
  }

  describe(): string[] {
    const skillAllow = [...this.skillRules].map(([n, rs]) => `${n}: ${rs.join(", ")}`)
    return [
      `config allow: ${this.cfg.allow.join(", ") || "(none)"}`,
      `config deny: ${this.cfg.deny.join(", ") || "(none)"}`,
      `session: ${[...this.sessionRules].join(", ") || "(none)"}`,
      // solo con reglas de skills activas (así no cambia la lista de siempre)
      ...(this.turnRules.size > 0 ? [`skill allowed-tools (this turn only): ${[...this.turnRules].join(", ")}`] : []),
      ...(skillAllow.length > 0 ? [`skills.allow (active skills): ${skillAllow.join("; ")}`] : []),
      `always allowed: reads inside ${this.cwd}; read-only commands (${Object.keys(READ_ONLY).join(", ")}, find) with listed options only, when PATH has only absolute entries and the program is found outside the working directory; they run with a minimal environment (PATH outside the working directory, HOME, USER, LOGNAME, locale; no LD_*, BASH_ENV, GIT_*, XDG_*, RIPGREP_CONFIG_PATH…) and a ${AUTO_ALLOW_TIMEOUT_MS / 1000} s timeout`,
      "commands allowed by a rule or approved by you keep your full environment",
      `read-only git (${Object.keys(GIT_READ_ONLY).join("/")}) only when the repository's top level is the working directory itself (not a parent), with a plain .git directory (no symlinks, FIFOs or devices inside, no worktree/submodules/alternates) and a trusted local config; otherwise it asks`,
      "always asked: writes inside .git directories, to hard-linked files and to the chimp configuration",
      // solo con la jaula (así no cambia la lista de siempre)
      ...(this.sandboxed() ? ["always asked: bash with sandbox: false (outside the sandbox), in every mode and over any allow rule"] : []),
      'web_fetch: asks per domain (rules "web_fetch" or "web_fetch:<host>"); localhost only with its own rule or your explicit approval',
      'web_search: asks (rule "web_search"); only the query leaves the machine',
      "bash with run_in_background follows the decision of the command itself; job_output (read) and job_kill (only jobs chimp started) do not ask",
      // solo con las sesiones de terminal (así no cambia la lista de siempre)
      ...(this.sessionWindow
        ? [
            `terminal sessions: session_start (its command) and session_send (the line the terminal runs: what chimp typed before without Enter plus the new text, in the session's starting folder) follow the bash rules and modes, never the read-only auto-allow${this.sandboxed() ? "; session_start with sandbox: false and text for a session outside the sandbox always ask" : ""}`,
            "terminal sessions: keys that edit, complete or recall a line (Up, Down, Tab, Left, Right, BSpace), Enter without text, text over a line chimp can not see, history expansion (!) and lines that change the shell for later lines (alias, trap, bind, PROMPT_COMMAND…) always ask; C-c, C-d, C-z, C-l and Escape do not; session_read does not; session_stop asks for sessions the model did not start in this run",
            'terminal sessions: only bash: rules count for session_start and session_send (an allow rule "session_start" allows nothing; a deny rule with the tool name denies it)',
          ]
        : []),
      // solo con skills (así no cambia la lista de siempre)
      ...(this.readRoots().length > 0 ? [`skill folders (${this.readRoots().length}): reads inside do not ask; writes inside always ask`] : []),
    ]
  }
}
