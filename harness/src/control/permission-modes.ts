// Modos de permiso (ask / edits / auto): cuánto pregunta chimp en esta sesión. Shift+Tab los recorre y /permissions los
// muestra o fija; nunca se guardan en la sesión (cada arranque empieza en `permissions.mode` de la configuración del
// USUARIO, "ask" por omisión; la del proyecto no puede fijarlo).
//
// - ask: lo de siempre.
// - edits: write_file / edit_file dentro del proyecto (la carpeta de trabajo o la raíz del proyecto, por ruta real) no
//   preguntan; lo demás, como en ask.
// - auto: no hay diálogos de permiso para el trabajo normal: escrituras dentro del proyecto o de /tmp, todo bash, web_fetch,
//   web_search, screenshot, las skills y los `!` de skills y comandos. Siguen preguntando (con una nota de una línea que
//   dice por qué): escrituras, lecturas y rutas de bash que caen fuera del proyecto y de /tmp; bash destructivo o de
//   sistema (bashRail); las escrituras protegidas de siempre (.git, la configuración de chimp, las carpetas de skills,
//   enlaces duros); un comando que podría esquivar una regla deny. Encima siguen, sin cambios, las guardias del
//   ToolRunner: el modo plan niega, los archivos sensibles preguntan con la nube activa, egress y el consentimiento.
//
// - bypass: solo con `chimp --dangerously-skip-permissions` (nunca desde config.json ni con /permissions en una corrida sin
//   la bandera): el controlador contesta "esta vez" a todo diálogo de permiso, como si el usuario apretara y (mismo
//   entorno, mismos respaldos de /undo). Las reglas deny y el modo plan siguen negando; el aviso de llamadas repetidas
//   sigue preguntando (no es un permiso).
//
// bashRail es de mejor esfuerzo, como las reglas deny: lee las palabras del comando (también tras ; | && y dentro de
// $(…), `…`, <(…), `sh -c '…'`, eval y find -exec), no lo que hace un intérprete (python -c, node -e) ni un script. Ante
// la duda (un rm -r sobre una ruta con $VAR) pregunta.
import { homedir } from "node:os"
import { basename, resolve } from "node:path"
import { isInside } from "../tools/util"

export type PermissionMode = "ask" | "edits" | "auto" | "bypass"
/** Los modos que se fijan en config.json o con /permissions (bypass solo con la bandera de la línea de comandos). */
export const PERMISSION_MODES: readonly PermissionMode[] = ["ask", "edits", "auto"]

/** El motivo de una decisión "allow" que dio el modo (ni una regla ni el clasificador de solo lectura). */
export const MODE_ALLOW_REASON: Record<"edits" | "auto", string> = {
  edits: "permission mode: edits",
  auto: "permission mode: auto",
}

/** ¿La decisión la permitió el modo de permiso? (las guardias la tratan como una aprobación del usuario) */
export function isModeAllow(d: { kind: string; reason?: string }): boolean {
  return d.kind === "allow" && (d.reason === MODE_ALLOW_REASON.edits || d.reason === MODE_ALLOW_REASON.auto)
}

export function isPermissionMode(x: unknown): x is PermissionMode {
  return typeof x === "string" && (PERMISSION_MODES as readonly string[]).includes(x)
}

/** Shift+Tab: ask → edits → auto → ask; con `bypassAllowed` (la corrida usó --dangerously-skip-permissions), auto →
 * bypass → ask. */
export function nextPermissionMode(m: PermissionMode, bypassAllowed = false): PermissionMode {
  const cycle: readonly PermissionMode[] = bypassAllowed ? [...PERMISSION_MODES, "bypass"] : PERMISSION_MODES
  return cycle[(cycle.indexOf(m) + 1) % cycle.length]!
}

/** La línea de la transcripción al cambiar de modo. */
export function permissionModeNotice(m: PermissionMode): string {
  if (m === "bypass")
    return "Permissions: bypass (--dangerously-skip-permissions) — chimp never asks: every tool call runs without a dialog, outside the project too; deny rules and plan mode still deny."
  if (m === "auto") return "Permissions: auto — chimp runs commands and edits files without asking; destructive or outside-the-project actions still ask."
  if (m === "edits") return "Permissions: edits — chimp edits files inside the project without asking; commands and everything else still ask."
  return "Permissions: ask — chimp asks before it edits files or runs commands."
}

/** Lo que sigue preguntando en auto (para /permissions y las pruebas). */
export const AUTO_STILL_ASKS = [
  "writes, edits, reads and bash paths outside the project and /tmp",
  "sudo/su/doas",
  "rm -r outside the project, on the project itself or on a path it cannot resolve",
  "mkfs, fdisk and similar, dd to a device, chmod/chown -R on /",
  "git push --force/--delete, git reset --hard, git clean",
  "shutdown/reboot, crontab -r",
  "a download piped into a shell (curl | sh)",
  "writes inside .git, the chimp configuration, skill folders and hard-linked files",
  "commands that may dodge a deny rule",
]

/** Lo que permite cada modo (/permissions). */
export function permissionModeLines(m: PermissionMode): string[] {
  const head = `mode: ${m} (shift+tab or /permissions ask|edits|auto; each launch starts at the config default)`
  if (m === "bypass")
    return [
      `mode: bypass (chimp --dangerously-skip-permissions; shift+tab or /permissions ask|edits|auto|bypass in this run only)`,
      "  every permission dialog is answered yes (once) without showing it: writes, edits and bash anywhere, protected files, sensitive files sent to a cloud model, verifiers and formatters",
      "  unchanged: deny rules deny, plan mode denies writes, /undo snapshots, the minimal environment of approved commands, privacy consent; the repeated-call warning still asks",
    ]
  if (m === "ask") return [head, "  asks before writes, edits and commands that are not read-only"]
  if (m === "edits") return [head, "  write_file and edit_file inside the project do not ask", "  commands and everything else ask as in ask mode"]
  return [
    head,
    "  allowed without asking: writes and edits inside the project or /tmp, every bash command, web_fetch, web_search, screenshot, skills and the ! lines of skills and commands",
    `  still asks: ${AUTO_STILL_ASKS.join("; ")}`,
    "  unchanged: plan mode denies writes, sensitive files ask before going to a cloud model, deny rules deny, privacy consent",
  ]
}

/** La nota del diálogo cuando el modo no basta: una línea, con el modo. */
export function stillAsksNote(m: PermissionMode, why: string): string {
  return `Still asks in ${m} mode: ${why}.`
}

// ---------------------------------------------------------------------------------------------------
// Rutas: ¿dentro del proyecto?

/** Dispositivos que un comando normal usa sin salir del proyecto (2>/dev/null, < /dev/zero…). */
const SAFE_DEVICES = /^\/dev\/(null|zero|stdin|stdout|stderr|tty|u?random|fd\/\d+)$/

/** El HOME (para ~ y $HOME). */
function home(): string {
  return process.env.HOME || homedir()
}

/** ¿`p` (absoluta) queda dentro de alguna raíz (ruta real; isInside sigue enlaces)? */
export function insideRoots(p: string, roots: string[]): boolean {
  return roots.some((r) => isInside(p, r))
}

/** ¿`p` (absoluta) está dentro de /tmp (no /tmp mismo)? */
export function inTmp(p: string): boolean {
  const n = resolve(p)
  return n !== "/tmp" && isInside(n, "/tmp")
}

// ---------------------------------------------------------------------------------------------------
// Palabras de un comando de shell (aproximadas, para las guardas)

/** Marca de una expansión que no se sabe resolver ($VAR, $(…), `…`). */
const DYN = "\u0000"

interface Segment {
  /** Palabras sin comillas, con ~, $HOME y $PWD expandidos y DYN en lugar de lo que no se sabe. */
  words: string[]
  /** Destinos de redirecciones (> x, < x, 2>> x…). */
  redirects: string[]
  /** Llega por una tubería desde el segmento anterior. */
  piped: boolean
}

/** Lee hasta el ")" que cierra (con paréntesis anidados y comillas); el cuerpo y el índice del ")". */
function untilClose(s: string, i: number): { body: string; end: number } {
  let depth = 1
  for (let j = i; j < s.length; j++) {
    const c = s[j]!
    if (c === "\\") {
      j++
      continue
    }
    if (c === "'") {
      const k = s.indexOf("'", j + 1)
      if (k < 0) break
      j = k
      continue
    }
    if (c === '"') {
      let k = j + 1
      while (k < s.length && s[k] !== '"') k += s[k] === "\\" ? 2 : 1
      j = k
      continue
    }
    if (c === "(") depth++
    else if (c === ")" && --depth === 0) return { body: s.slice(i, j), end: j }
  }
  return { body: s.slice(i), end: s.length }
}

/** Una expansión $… desde `i` (s[i] === "$"): lo que aporta a la palabra y dónde sigue. */
function dollar(s: string, i: number, dir: string, subs: string[]): { text: string; next: number } {
  const n = s[i + 1]
  if (n === "(") {
    if (s[i + 2] === "(") {
      const { end } = untilClose(s, i + 3)
      return { text: DYN, next: Math.min(s.length, end + 2) }
    }
    const { body, end } = untilClose(s, i + 2)
    subs.push(body)
    return { text: DYN, next: end + 1 }
  }
  const named = (name: string) => (name === "HOME" ? home() : name === "PWD" ? dir : DYN)
  if (n === "{") {
    const end = s.indexOf("}", i + 2)
    return { text: end < 0 ? DYN : named(s.slice(i + 2, end)), next: end < 0 ? s.length : end + 1 }
  }
  const m = /^[A-Za-z_][A-Za-z0-9_]*|^[0-9@*#?$!-]/.exec(s.slice(i + 1))
  if (!m) return { text: "$", next: i + 1 }
  return { text: named(m[0]), next: i + 1 + m[0].length }
}

/**
 * Parte un comando en segmentos (; && || | & saltos de línea, subshells) con sus palabras y redirecciones, más los cuerpos
 * de $(…), `…`, <(…) y >(…) (comandos aparte). El cuerpo de un here-document no son comandos: se salta.
 */
export function shellSegments(command: string, dir: string): { segments: Segment[]; subs: string[] } {
  const segments: Segment[] = []
  const subs: string[] = []
  let cur: Segment = { words: [], redirects: [], piped: false }
  let word: string | null = null
  let redirect: "path" | "skip" | "heredoc" | null = null
  const heredocs: { delim: string; strip: boolean }[] = []
  let heredocStrip = false
  const endWord = () => {
    if (word === null) return
    if (redirect === "path") cur.redirects.push(word)
    else if (redirect === "heredoc") heredocs.push({ delim: word, strip: heredocStrip })
    else if (redirect !== "skip") cur.words.push(word)
    redirect = null
    word = null
  }
  const endSeg = (piped: boolean) => {
    endWord()
    if (cur.words.length || cur.redirects.length) segments.push(cur)
    cur = { words: [], redirects: [], piped }
  }
  const s = command
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]!
    if (ch === " " || ch === "\t") {
      endWord()
      continue
    }
    if (ch === "\n" || ch === ";") {
      endSeg(false)
      if (ch === "\n") {
        // el cuerpo de cada here-document pendiente, hasta su línea de cierre
        for (const h of heredocs.splice(0)) {
          let j = i + 1
          for (;;) {
            const nl = s.indexOf("\n", j)
            const line = s.slice(j, nl < 0 ? s.length : nl)
            if ((h.strip ? line.replace(/^\t+/, "") : line) === h.delim || nl < 0) {
              i = nl < 0 ? s.length : nl
              break
            }
            j = nl + 1
          }
        }
      }
      continue
    }
    if (ch === "&") {
      if (s[i + 1] === "&") {
        i++
        endSeg(false)
      } else if (s[i + 1] === ">") {
        endWord()
        i += s[i + 2] === ">" ? 2 : 1
        redirect = "path"
      } else endSeg(false)
      continue
    }
    if (ch === "|") {
      if (s[i + 1] === "|") {
        i++
        endSeg(false)
      } else {
        if (s[i + 1] === "&") i++
        endSeg(true)
      }
      continue
    }
    if (ch === ">" || ch === "<") {
      // 2>x, 1>>x: el número es del descriptor, no una palabra
      if (word !== null && /^\d+$/.test(word)) word = null
      endWord()
      if (s[i + 1] === "(") {
        // <(…) y >(…): un comando aparte
        const { body, end } = untilClose(s, i + 2)
        subs.push(body)
        word = DYN
        i = end
        continue
      }
      if (ch === "<" && s[i + 1] === "<") {
        if (s[i + 2] === "<") {
          // <<< texto: no es una ruta
          i += 2
          redirect = "skip"
        } else {
          i++
          heredocStrip = s[i + 1] === "-"
          if (heredocStrip) i++
          redirect = "heredoc"
        }
        continue
      }
      if (s[i + 1] === ">" || s[i + 1] === "|") i++
      if (s[i + 1] === "&") {
        // >&2, 2>&1, >&-: duplica un descriptor
        i++
        redirect = "skip"
        continue
      }
      redirect = "path"
      continue
    }
    if (ch === "(" || ch === ")") {
      endSeg(false)
      continue
    }
    if (ch === "#" && word === null) {
      const nl = s.indexOf("\n", i)
      i = nl < 0 ? s.length : nl - 1
      continue
    }
    if (ch === "'") {
      const j = s.indexOf("'", i + 1)
      word = (word ?? "") + (j < 0 ? s.slice(i + 1) : s.slice(i + 1, j))
      i = j < 0 ? s.length : j
      continue
    }
    if (ch === '"') {
      let w: string = word ?? ""
      let j = i + 1
      for (; j < s.length && s[j] !== '"'; j++) {
        const c = s[j]!
        if (c === "\\" && j + 1 < s.length) w += s[++j]!
        else if (c === "$") {
          const d = dollar(s, j, dir, subs)
          w += d.text
          j = d.next - 1
        } else if (c === "`") {
          const k = s.indexOf("`", j + 1)
          subs.push(k < 0 ? s.slice(j + 1) : s.slice(j + 1, k))
          w += DYN
          j = k < 0 ? s.length : k
        } else w += c
      }
      word = w
      i = j
      continue
    }
    if (ch === "\\") {
      if (s[i + 1] === "\n") {
        i++
        continue
      }
      word = (word ?? "") + (s[i + 1] ?? "")
      i++
      continue
    }
    if (ch === "`") {
      const k = s.indexOf("`", i + 1)
      subs.push(k < 0 ? s.slice(i + 1) : s.slice(i + 1, k))
      word = (word ?? "") + DYN
      i = k < 0 ? s.length : k
      continue
    }
    if (ch === "$") {
      if (s[i + 1] === "'") {
        // $'…' (ANSI-C): literal para lo que importa aquí
        const j = s.indexOf("'", i + 2)
        word = (word ?? "") + (j < 0 ? s.slice(i + 2) : s.slice(i + 2, j))
        i = j < 0 ? s.length : j
        continue
      }
      const d = dollar(s, i, dir, subs)
      word = (word ?? "") + d.text
      i = d.next - 1
      continue
    }
    word = (word ?? "") + ch
  }
  endSeg(false)
  return { segments, subs }
}

// ---------------------------------------------------------------------------------------------------
// Programas

/** Envolturas que ejecutan el comando que sigue, con las opciones que toman un valor en la palabra siguiente. */
const WRAPPERS: Record<string, string> = {
  env: "uCS",
  nohup: "",
  time: "fo",
  nice: "n",
  ionice: "cnp",
  timeout: "sk",
  stdbuf: "ioe",
  command: "",
  builtin: "",
  exec: "a",
  xargs: "adEILnPs",
  setsid: "",
  "!": "",
  then: "",
  do: "",
  else: "",
  elif: "",
  if: "",
  while: "",
  until: "",
  "{": "",
}
/** Programas que corren el comando como otro usuario. */
const AS_ROOT = new Set(["sudo", "su", "doas", "pkexec", "run0"])
/** Intérpretes de shell (-c '…' se analiza como comando). */
const SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh", "mksh", "fish", "ash"])
/** Intérpretes que ejecutan lo que se les manda por una tubería. */
const isInterpreter = (p: string) => SHELLS.has(p) || /^(python[0-9.]*|perl|ruby|node|nodejs|bun|deno|php|lua)$/.test(p)
const DISK_TOOLS = /^(mkfs(\..+)?|mke2fs|mkswap|wipefs|fdisk|sfdisk|cfdisk|gdisk|sgdisk|parted|blkdiscard)$/
const POWER = new Set(["shutdown", "reboot", "poweroff", "halt"])
const DOWNLOADERS = new Set(["curl", "wget"])
const isAssignment = (w: string) => /^[A-Za-z_][A-Za-z0-9_]*\+?=/.test(w)

/** Quita asignaciones y envolturas (con sus opciones; timeout con su duración, nice -n N…). */
function realCommand(words: string[]): string[] {
  let w = words.slice()
  for (let guard = 0; guard < 16 && w.length; guard++) {
    while (w.length && isAssignment(w[0]!)) w.shift()
    if (!w.length) break
    const p = basename(w[0]!)
    if (!Object.hasOwn(WRAPPERS, p)) break
    const valued = WRAPPERS[p]!
    let i = 1
    while (i < w.length && w[i]!.startsWith("-") && w[i] !== "-") {
      const a = w[i++]!
      if (a === "--") break
      if (/^-[A-Za-z]$/.test(a) && valued.includes(a[1]!)) i++
    }
    if (p === "env") while (i < w.length && isAssignment(w[i]!)) i++
    if (p === "timeout" && i < w.length) i++ // la duración
    w = w.slice(i)
  }
  return w
}

/** ~ y ~/x son el HOME; ~usuario, el de otro (fuera del proyecto de todos modos). */
function expandTilde(t: string): string {
  if (!t.startsWith("~")) return t
  const m = /^~([A-Za-z0-9._-]*)/.exec(t)!
  return (m[1] ? `/home/${m[1]}` : home()) + t.slice(m[0].length)
}

/** Las palabras que pueden ser rutas en una palabra: ella misma y, con "=", su valor (--file=/x, of=/dev/sda, VAR=/x). */
function pathish(text: string): string[] {
  const out: string[] = []
  if (!text.startsWith("-")) out.push(expandTilde(text))
  const eq = text.indexOf("=")
  if (eq > 0) out.push(expandTilde(text.slice(eq + 1)))
  return out
}

/** ¿Una palabra "parece" una ruta que hay que revisar? Absoluta, o con un componente `..`. */
function looksLikePath(t: string): boolean {
  if (t === "" || t.includes(DYN)) return false
  return t.startsWith("/") || t.split("/").includes("..")
}

/** Cómo se muestra una ruta en la nota (el HOME como ~, lo desconocido como $…). */
function shown(t: string): string {
  const h = home()
  const x = t.replaceAll(DYN, "$…")
  return h && h !== "/" && (x === h || x.startsWith(h + "/")) ? "~" + x.slice(h.length) : x
}

interface RailContext {
  /** Carpeta donde corre el comando. */
  dir: string
  /** Raíces del proyecto (carpeta de trabajo y raíz del proyecto). */
  roots: string[]
}

/** ¿Una ruta (ya expandida) está fuera del proyecto y de /tmp? */
function outsideAll(t: string, c: RailContext): boolean {
  if (SAFE_DEVICES.test(t)) return false
  const abs = resolve(c.dir, t)
  return !insideRoots(abs, c.roots) && !inTmp(abs)
}

/** ¿La ruta es la del proyecto mismo (o una carpeta que lo contiene)? */
function wholeProject(abs: string, c: RailContext): boolean {
  return c.roots.some((r) => isInside(r, abs))
}

/** ¿Alguna opción corta (también juntas: -rf) o larga de la lista? */
function hasFlag(args: string[], short: string, long: string[]): boolean {
  for (const a of args) {
    if (a === "--") break
    if (a.startsWith("--")) {
      if (long.includes(a.split("=")[0]!)) return true
    } else if (a.startsWith("-") && a.length > 1 && [...a.slice(1)].some((c) => short.includes(c))) return true
  }
  return false
}

/** Los operandos (lo que no empieza con "-", y todo tras "--"). */
function operands(args: string[]): string[] {
  const out: string[] = []
  let all = false
  for (const a of args) {
    if (!all && a === "--") {
      all = true
      continue
    }
    if (all || !a.startsWith("-") || a === "-") out.push(a)
  }
  return out
}

/** El índice del texto de `sh -c TEXTO` (también -lc, -ec…), o -1. */
function dashC(args: string[]): number {
  const k = args.findIndex((a) => /^-[a-z]*c[a-z]*$/.test(a))
  return k >= 0 && k + 1 < args.length ? k + 1 : -1
}

/** Motivo por el que un programa con sus argumentos sigue preguntando en auto, o null. */
function programRail(prog: string, args: string[], c: RailContext, depth: number): string | null {
  if (AS_ROOT.has(prog)) return `${prog} runs the command as another user`
  if (DISK_TOOLS.test(prog)) return `${prog} formats or partitions a disk`
  if (POWER.has(prog) || prog === "telinit" || (prog === "init" && /^[06]$/.test(args[0] ?? ""))) return `${prog} stops or restarts the machine`
  if (prog === "systemctl" && args.some((a) => /^(poweroff|reboot|halt|kexec|suspend|hibernate|rescue|emergency)$/.test(a))) return "systemctl stops or restarts the machine"
  if (prog === "crontab" && hasFlag(args, "r", [])) return "crontab -r deletes your crontab"
  if (prog === "dd") {
    const of = args.find((a) => a.startsWith("of="))?.slice(3)
    if (of && of.startsWith("/dev/") && !SAFE_DEVICES.test(of)) return `dd writes to a device (${of})`
  }
  if ((prog === "chmod" || prog === "chown" || prog === "chgrp") && hasFlag(args, "R", ["--recursive"])) {
    if (operands(args).some((o) => !o.includes(DYN) && resolve(c.dir, expandTilde(o)) === "/")) return `${prog} -R on /`
  }
  if (prog === "rm" && hasFlag(args, "rR", ["--recursive"])) {
    for (const o0 of operands(args)) {
      const o = expandTilde(o0)
      if (o.includes(DYN)) return `rm -r on a path chimp cannot resolve (${shown(o)})`
      if (/(^|\/)\.\*$/.test(o)) return `rm -r on ${o} (it can match ..)`
      const abs = resolve(c.dir, o)
      if (abs === "/") return "rm -r on /"
      // el HOME (o una carpeta que lo contiene) siempre pregunta, también si el HOME está en /tmp
      const h = home()
      const homeAbs = h && h !== "/" ? resolve(h) : null
      if (homeAbs && abs === homeAbs) return `rm -r on your home folder (${shown(o0)})`
      if (outsideAll(o, c)) return `rm -r on ${shown(abs)}, outside the project`
      if (homeAbs && isInside(homeAbs, abs)) return `rm -r on ${shown(abs)}, which contains your home folder`
      if (wholeProject(abs, c)) return `rm -r on the whole project (${shown(o0)})`
    }
  }
  if (prog === "git") {
    // opciones globales (-C <ruta>, -c x=y, --git-dir …): las rutas ya se revisaron como palabras
    let i = 0
    while (i < args.length && args[i]!.startsWith("-")) i += /^(-C|-c|--git-dir|--work-tree|--namespace|--exec-path|--config-env)$/.test(args[i]!) ? 2 : 1
    const sub = args[i]
    const rest = args.slice(i + 1)
    if (sub === "push") {
      if (hasFlag(rest, "f", ["--force", "--force-with-lease", "--force-if-includes", "--mirror"]) || rest.some((a) => a.startsWith("+")))
        return "git push --force rewrites the remote history"
      if (hasFlag(rest, "d", ["--delete", "--prune"]) || rest.some((a) => a.startsWith(":"))) return "git push --delete deletes branches on the remote"
    }
    if (sub === "reset" && rest.includes("--hard")) return "git reset --hard discards uncommitted work that /undo may not cover"
    if (sub === "clean" && !hasFlag(rest, "n", ["--dry-run"])) return "git clean deletes untracked files that /undo may not cover"
  }
  // sh -c '…', bash -lc "…", eval …: el texto se analiza como comando
  if (SHELLS.has(prog)) {
    const k = dashC(args)
    if (k >= 0) return railAt(args[k]!, c, depth + 1)
  }
  if (prog === "eval" && args.length) return railAt(args.join(" "), c, depth + 1)
  if (prog === "find") {
    // find … -exec cmd {} ; : el comando de -exec se revisa como un segmento más
    for (let i = 0; i < args.length; i++) {
      if (!/^-(exec|execdir|ok|okdir)$/.test(args[i]!)) continue
      const end = args.findIndex((a, j) => j > i && (a === ";" || a === "+"))
      const r = segmentRail(args.slice(i + 1, end < 0 ? undefined : end), [], c, depth + 1)
      if (r) return r
    }
  }
  return null
}

/** Motivo de un segmento (palabras y redirecciones), o null. */
function segmentRail(words: string[], redirects: string[], c: RailContext, depth: number): string | null {
  const cmd = realCommand(words)
  const progIdx = words.length - cmd.length
  if (cmd.length) {
    const r = programRail(basename(cmd[0]!), cmd.slice(1), c, depth)
    if (r) return r
  }
  for (const r0 of redirects) {
    const r = expandTilde(r0)
    if (looksLikePath(r) && outsideAll(r, c)) return `${shown(resolve(c.dir, r))} is outside the project`
  }
  for (let i = 0; i < words.length; i++) {
    if (i === progIdx) continue // el programa (/usr/bin/git) no es un operando
    for (const t of pathish(words[i]!)) if (looksLikePath(t) && outsideAll(t, c)) return `${shown(resolve(c.dir, t))} is outside the project`
  }
  return null
}

/** Tope de anidamiento ($(…) dentro de sh -c dentro de $(…)…). */
const MAX_DEPTH = 4

function railAt(command: string, c: RailContext, depth: number): string | null {
  if (depth > MAX_DEPTH) return "the command nests too deep for chimp to check"
  const p = shellSegments(command, c.dir)
  for (const s of p.segments) {
    const r = segmentRail(s.words, s.redirects, c, depth)
    if (r) return r
  }
  for (const body of p.subs) {
    const r = railAt(body, c, depth + 1)
    if (r) return r
  }
  // una descarga que va a un intérprete: curl … | sh, bash <(curl …), sh -c "$(wget -O- …)"
  const progs = p.segments.map((s) => {
    const w = realCommand(s.words)
    return w.length ? basename(w[0]!) : ""
  })
  const downloads = (body: string) => shellSegments(body, c.dir).segments.some((s) => DOWNLOADERS.has(basename(realCommand(s.words)[0] ?? "")))
  for (let i = 0; i < p.segments.length; i++) {
    if (!isInterpreter(progs[i]!)) continue
    for (let j = i; j > 0 && p.segments[j]!.piped; j--) if (DOWNLOADERS.has(progs[j - 1]!)) return "a download is piped into a shell"
    if (p.segments[i]!.words.some((w) => w.includes(DYN)) && p.subs.some(downloads)) return "a download is run by a shell"
  }
  return null
}

/**
 * Auto: el motivo por el que un bash sigue preguntando (una frase corta), o null si el modo lo permite. `dir` es la carpeta
 * donde corre (ya resuelta) y `roots` las raíces del proyecto. Ver la cabecera: de mejor esfuerzo.
 */
export function bashRail(command: string, dir: string, roots: string[]): string | null {
  if (!insideRoots(dir, roots) && !inTmp(dir)) return `${shown(dir)} is outside the project`
  return railAt(command, { dir, roots }, 0)
}

// ---------------------------------------------------------------------------------------------------
// Archivos sensibles con la nube (un bash que el modo permitió)

/**
 * Con la nube activa, un bash que permitió el modo auto (cualquier comando, no solo los de la lista de solo lectura): ¿nombra
 * un archivo sensible (en cualquier palabra o redirección, también en $(…) y sh -c) o lee recursivamente una carpeta
 * (grep -r, rg)? Más amplio que cloudReadRisk, que solo entiende los comandos de la lista.
 */
export function autoCloudRisk(
  command: string,
  dir: string,
  sensitive: (abs: string) => boolean,
  depth = 0,
): { kind: "sensitive"; path: string } | { kind: "recursive"; prog: string } | null {
  if (depth > MAX_DEPTH) return null
  const p = shellSegments(command, dir)
  for (const s of p.segments) {
    for (const t of [...s.words.flatMap(pathish), ...s.redirects.map(expandTilde)]) {
      if (t === "" || t.includes(DYN)) continue
      if (sensitive(resolve(dir, t))) return { kind: "sensitive", path: shown(t) }
    }
    const cmd = realCommand(s.words)
    const prog = cmd.length ? basename(cmd[0]!) : ""
    const args = cmd.slice(1)
    if (prog === "rg" && !args.includes("--files")) return { kind: "recursive", prog }
    if ((prog === "grep" || prog === "egrep" || prog === "fgrep") && hasFlag(args, "rR", ["--recursive", "--dereference-recursive"])) return { kind: "recursive", prog }
    if (SHELLS.has(prog)) {
      const k = dashC(args)
      if (k >= 0) {
        const r = autoCloudRisk(args[k]!, dir, sensitive, depth + 1)
        if (r) return r
      }
    }
  }
  for (const body of p.subs) {
    const r = autoCloudRisk(body, dir, sensitive, depth + 1)
    if (r) return r
  }
  return null
}
