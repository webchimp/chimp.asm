// Puntos de control de /undo (spec SP5 §14.1): uno por turno del usuario. Antes de la primera escritura del turno a una
// ruta se guarda su estado (o "no existía"); los cambios de bash llegan por el git aparte, también los de los `!`
// aprobados de skills y comandos (`exec`: ToolRunner.execBash; los de `/skill` y `/comando` corren al empezar su turno,
// antes de que su mensaje esté en la conversación). Al cerrar el turno se guarda el estado "después" de cada archivo
// tocado (para /redo).
//
// Nunca se declara cubierto algo que no lo está: toda ruta que el turno tocó y no se pudo respaldar (el usuario aceptó
// seguir sin respaldo, un bash sin git o con los respaldos apagados, un archivo que era un enlace simbólico, demasiado
// grande o ilegible en el git aparte, o cuyo estado "después" no se pudo leer) va en `uncovered` con el motivo, para que
// /undo lo diga. Un error al leer el estado "después" nunca se registra como "el turno lo borró". Si algún bash del turno
// quedó sin cubrir, el punto lleva `partial` (sus "antes" son relativos a lo que sí se cubrió).
//
// Respaldo fallido de write_file / edit_file: se pregunta "¿seguir sin respaldo?" y la respuesta vale como la del
// permiso (negar omite el resto de la respuesta; cancelado = omitida; Esc = omitida). "Esta sesión" solo deja de
// preguntar para la MISMA clase de motivo (fuera del proyecto, demasiado grande, no es un archivo regular, error de
// disco): aprobar uno nunca calla los otros. Una escritura fuera del proyecto que el usuario ya aprobó en el diálogo del
// permiso (que lo avisa) no vuelve a preguntar: se anota como no cubierta.
//
// /undo y /redo (applyCheckpoint): restauran SOLO los archivos del punto, siempre con SnapshotStore.restore() sobre la
// ruta real registrada (nunca a través de un enlace, nunca fuera del proyecto, nunca git checkout). Cada archivo va por
// separado: una falla en uno se informa y los demás siguen. Si un archivo ya no está como lo dejó el turno (o /undo),
// se pregunta antes de sobrescribirlo; un archivo con otros enlaces duros solo se restaura (rompiendo el enlace) si el
// usuario lo acepta con un aviso que lo explica. Un respaldo que ya no está en el almacén se informa y el archivo no se
// toca. Limpieza (pruneStore): se conservan los objetos de los puntos que quedan por la política (turnos, días, tamaño)
// contando los de TODAS las sesiones del proyecto y los vivos en memoria, con la gracia de una hora de forget().
import { randomBytes } from "node:crypto"
import { closeSync, constants, existsSync, fstatSync, lstatSync, openSync, readSync, realpathSync, type Stats } from "node:fs"
import { join, posix } from "node:path"
import type { PermissionReply } from "../agent/events"
import type { Decision } from "../permissions"
import type { GuardBefore, GuardCall, GuardCheck, ToolGuard } from "../core/tool-runner"
import type { ToolOutput } from "../tools/types"
import { isInside, targetIdentity } from "../tools/util"
import { isModeAllow } from "./permission-modes"
import type { BlobRead, TreeSnapshot, TreeSnapshotter } from "./snapshot-git"
import { SIGNAL_KEYS } from "../term/tmux"
import {
  BackupFailed,
  ensurePrivateDir,
  FORGET_GRACE_MS,
  HardLinked,
  OutsideProject,
  sizeText,
  TargetChanged,
  TooLarge,
  UnsafeTarget,
  writeBytesAtomic,
  type FileState,
  type SnapshotStore,
} from "./snapshots"
import { CHECKPOINT_LIMITS, isCleanAbsolutePath, type Checkpoint, type FileChange } from "./types"

export interface Snapshots {
  store: SnapshotStore
  tree: TreeSnapshotter | null
  recorder: CheckpointRecorder
  /** La raíz del proyecto (projectRoot, en realpath). */
  project: string
}

const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e))

/** Largo máximo de cada entrada de `uncovered` (un comando enorme no necesita ir entero para decir que no se cubrió). */
const UNCOVERED_ENTRY_CHARS = 2000
/** Archivos por tanda al pasar del git aparte al almacén lo que cambió un bash (entre tandas se atiende un Esc). */
export const BASH_BLOB_BATCH = 500

/** Recorta un texto a n caracteres sin partir un par sustituto, con "…" al final si se cortó. */
function clip(s: string, n: number): string {
  if (s.length <= n) return s
  let k = n - 1
  const c = s.charCodeAt(k - 1)
  if (c >= 0xd800 && c <= 0xdbff) k--
  return s.slice(0, k) + "…"
}

interface OpenTurn {
  cp: Checkpoint
  /** Estado al empezar el turno de cada ruta tocada (null = no existía). */
  before: Map<string, FileState | null>
  /** Rutas tocadas sin respaldo: su estado al empezar el turno se perdió (ninguna escritura posterior lo reemplaza). */
  lost: Set<string>
  /** Entradas de `uncovered` que no cupieron en el tope. */
  overflow: number
}

/** Agrega una entrada a `uncovered` (recortada, sin repetir); la última posición del tope queda para el resumen. */
function pushUncovered(c: OpenTurn, entry: string): void {
  const e = clip(entry, UNCOVERED_ENTRY_CHARS)
  if (c.cp.uncovered.includes(e)) return
  if (c.cp.uncovered.length < CHECKPOINT_LIMITS.uncovered - 1) c.cp.uncovered.push(e)
  else c.overflow++
}

/** Bytes que lee a lo más cada peek() (el guardado a media vuelta no debe costar como leer el proyecto entero). */
export const PEEK_MAX_BYTES = 50 << 20
/** Un archivo modificado hace menos de esto se vuelve a leer en cada peek(): podría cambiar otra vez sin que cambie su
 * fecha (la resolución de la fecha de algunos sistemas de archivos es de 1-2 s). */
const PEEK_RACY_MS = 2000

/** Lo que peek() ya leyó de una ruta: si su lstat sigue igual, el siguiente peek usa ese "después" sin leerla. */
interface PeekSeen {
  dev: number
  ino: number
  size: number
  mtimeMs: number
  ctimeMs: number
  /** st_mode completo (tipo y permisos). */
  stMode: number
  state: FileState
}

const sameStat = (s: PeekSeen, st: Stats) =>
  s.dev === st.dev && s.ino === st.ino && s.size === st.size && s.mtimeMs === st.mtimeMs && s.ctimeMs === st.ctimeMs && s.stMode === st.mode

/** Un "después" que peek() no leyó: pasaba de los bytes que lee por guardado. */
const OVER_BUDGET = Symbol("over budget")

export class CheckpointRecorder {
  private cur: OpenTurn | null = null
  /** Lo que vio el último peek() del turno abierto (se vacía al abrir y cerrar cada turno). */
  private seen = new Map<string, PeekSeen>()
  private peekBytes: number

  constructor(
    private store: SnapshotStore,
    o: { /** Bytes que lee a lo más cada peek() (por omisión PEEK_MAX_BYTES; pruebas). */ peekBytes?: number } = {},
  ) {
    this.peekBytes = o.peekBytes ?? PEEK_MAX_BYTES
  }

  begin(question: string, msgIndex: number): void {
    this.seen.clear()
    this.cur = {
      cp: {
        id: randomBytes(6).toString("hex"),
        at: new Date().toISOString(),
        question: clip(question, CHECKPOINT_LIMITS.questionChars),
        msgIndex,
        files: [],
        uncovered: [],
      },
      before: new Map(),
      lost: new Set(),
      overflow: 0,
    }
  }

  /** ¿Hay un turno abierto? */
  get active(): boolean {
    return this.cur !== null
  }

  /** ¿El turno abierto ya cambió algún archivo con respaldo (que /undo puede restaurar)? */
  get hasBackedUpChanges(): boolean {
    return this.cur !== null && this.cur.before.size > 0
  }

  /** ¿Ya se sabe (o ya se perdió) el estado de `path` al empezar el turno? */
  known(path: string): boolean {
    return this.cur !== null && (this.cur.before.has(path) || this.cur.lost.has(path))
  }

  /** Antes de escribir `path` (ruta real): guarda su estado la primera vez del turno. Lanza BackupFailed / TooLarge. */
  beforeWrite(path: string): void {
    if (!this.cur || this.known(path)) return
    this.cur.before.set(path, this.store.capture(path))
  }

  /** Un archivo que cambió un bash: su estado previo ya está en el almacén (o null si no existía). */
  noteTreeChange(path: string, before: FileState | null): void {
    if (!this.cur || this.known(path)) return
    this.cur.before.set(path, before)
  }

  /** Algo del turno que /undo no cubre (un comando de bash, con el motivo si se sabe). */
  noteUncovered(entry: string): void {
    if (this.cur) pushUncovered(this.cur, entry)
  }

  /** Una ruta que el turno tocó sin respaldo: /undo no la restaura y lo dice. */
  noteUncoveredPath(path: string, reason: string): void {
    if (!this.cur) return
    this.markLost(path)
    this.noteUncovered(`${path} (${reason})`)
  }

  /** Una ruta sin respaldo que ya se informó en otra entrada (p. ej. un resumen "N archivos más"). */
  markLost(path: string): void {
    if (!this.cur || this.cur.before.has(path)) return
    this.cur.lost.add(path)
  }

  /** Un bash del turno quedó (todo o en parte) sin cubrir: los "antes" del punto son relativos a lo que sí se cubrió. */
  markPartial(): void {
    if (this.cur) this.cur.cp.partial = true
  }

  /** El mensaje del turno abierto quedó en `msgIndex` (empezó antes de tenerlo: los `!` de `/skill` o `/comando`). */
  setIndex(msgIndex: number): void {
    if (this.cur) this.cur.cp.msgIndex = msgIndex
  }

  /** Una compactación reescribió la conversación: el turno ya no se puede quitar de ella. */
  invalidateIndex(): void {
    if (this.cur) this.cur.cp.msgIndex = -1
  }

  /**
   * El estado "después" de una ruta registrada (real). No se sigue un enlace que apareció durante el turno ni una
   * carpeta del camino que se cambió por un enlace: eso sería el contenido de OTRO archivo. Un archivo que pasa del tope
   * se descarta por su tamaño (lstat) sin leerlo: TooLarge. Lanza si no se puede saber.
   */
  private afterState(path: string): FileState | null {
    let st = null
    try {
      st = lstatSync(path)
    } catch {
      // no existe (o no se puede ver): capture() lo dice
    }
    if (st?.isSymbolicLink()) throw new BackupFailed("it is now a symbolic link")
    if (st?.isFile() && st.size > this.store.maxFileBytes) throw new TooLarge("larger than the backup size limit")
    const t = targetIdentity(path)
    if (t !== path) throw new BackupFailed(`a folder in its path changed (it now leads to ${t})`)
    // TooLarge también si creció entre el lstat y la lectura (capture lo corta sin leerlo entero)
    return this.store.capture(path)
  }

  /** Cierra el turno. null si no cambió ningún archivo ni hubo nada sin cubrir. */
  end(): Checkpoint | null {
    const c = this.cur
    this.cur = null
    this.seen.clear()
    return c ? this.close(c) : null
  }

  /**
   * El turno abierto como si se cerrara ahora, sin cerrarlo (el guardado de la sesión a media vuelta, SP7 Task 3): el
   * mismo id que dará end(), los archivos que cambiaron hasta ahora con su "después" ya en el almacén (/redo tras
   * retomar la sesión lo necesita). El turno abierto no cambia. null sin turno abierto o si todavía no cambió nada.
   *
   * Barato en árboles grandes: un archivo cuyo lstat no cambió desde el peek anterior no se vuelve a leer ni a guardar
   * (su "después" es el de entonces); de los demás se leen a lo más `peekBytes` por peek y los que no caben van en
   * `uncovered` con el motivo. Con `unfinishedAt` (Agent.openCheckpoint) el punto nunca se presenta como completo: lleva
   * primero la nota "el turno seguía cuando se guardó (hora)" y `partial`, para que /undo lo diga si el proceso murió (el
   * guardado del final del turno lo reemplaza).
   */
  peek(o: { unfinishedAt?: string } = {}): Checkpoint | null {
    const cur = this.cur
    if (!cur) return null
    const c: OpenTurn = { ...cur, cp: { ...cur.cp, files: [...cur.cp.files], uncovered: [...cur.cp.uncovered] } }
    if (o.unfinishedAt !== undefined) {
      // primero (antes del tope): la nota nunca se pierde entre las demás
      c.cp.uncovered.unshift(`the turn was still running when this was saved (${o.unfinishedAt}); changes after that are not covered`)
      if (c.cp.uncovered.length > CHECKPOINT_LIMITS.uncovered - 1) {
        c.cp.uncovered.pop()
        c.overflow++
      }
      c.cp.partial = true
    }
    const cp = this.close(c, { left: this.peekBytes })
    // solo la nota: todavía no cambió nada
    if (cp && o.unfinishedAt !== undefined && cp.files.length === 0 && cp.uncovered.length === 1) return null
    return cp
  }

  /**
   * El "después" de una ruta para peek(): el del peek anterior si su lstat no cambió (sin leerla); si no, se lee
   * (afterState) gastando su tamaño de `budget`, u OVER_BUDGET si ya no cabe. Un archivo recién modificado no se recuerda.
   */
  private peekAfter(path: string, budget: { left: number }, now: number): FileState | null | typeof OVER_BUDGET {
    let st: Stats | null = null
    try {
      st = lstatSync(path)
    } catch {
      // no existe (o no se puede ver): afterState lo dice
    }
    if (st?.isFile()) {
      const s = this.seen.get(path)
      // la carpeta del camino también se revisa: un camino que ahora lleva a otro lado no es el mismo archivo
      if (s && sameStat(s, st) && this.store.has(s.state.sha) && targetIdentity(path) === path) return s.state
      if (st.size <= this.store.maxFileBytes) {
        if (st.size > budget.left) return OVER_BUDGET
        budget.left -= st.size
      }
    }
    this.seen.delete(path)
    const after = this.afterState(path)
    // el lstat es de antes de leerla: si cambió mientras tanto, el siguiente peek ve otro lstat y la vuelve a leer
    if (after && st?.isFile() && now - st.mtimeMs >= PEEK_RACY_MS)
      this.seen.set(path, { dev: st.dev, ino: st.ino, size: st.size, mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs, stMode: st.mode, state: after })
    return after
  }

  /**
   * Los "después" de `c` y su punto de control (end y peek; `c` ya está fuera del recorder o es una copia). Con `budget`
   * (peek) se reutiliza lo que no cambió desde el peek anterior y se leen a lo más `budget.left` bytes.
   */
  private close(c: OpenTurn, budget?: { left: number }): Checkpoint | null {
    const add = (entry: string) => pushUncovered(c, entry)
    const now = Date.now()
    let extraFiles = 0
    for (const [path, b] of c.before) {
      let after: FileState | null
      try {
        const a = budget ? this.peekAfter(path, budget, now) : this.afterState(path)
        if (a === OVER_BUDGET) {
          add(`${path} (not read for this save during the turn: over the ${sizeText(this.peekBytes)} it reads per save; /undo will not restore it from this save)`)
          continue
        }
        after = a
      } catch (e) {
        // no se sabe cómo quedó: nunca "el turno lo borró". Demasiado grande: sin su hash /undo no puede comprobar que
        // sigue como lo dejó el turno, así que tampoco lo restaura
        if (e instanceof TooLarge) add(`${path} (too large after the turn: larger than the backup size limit; /undo will not restore it)`)
        else add(`${path} (could not read it after the turn: ${errMsg(e)}; /undo will not restore it)`)
        continue
      }
      if (b?.sha === after?.sha && b?.mode === after?.mode) continue
      if (c.cp.files.length >= CHECKPOINT_LIMITS.files) {
        extraFiles++
        continue
      }
      const f: FileChange = { path, before: b?.sha ?? null, after: after?.sha ?? null }
      if (b) f.modeBefore = b.mode
      if (after) f.modeAfter = after.mode
      c.cp.files.push(f)
    }
    if (extraFiles > 0) add(`${extraFiles} more changed file${extraFiles === 1 ? "" : "s"} (over the limit of one checkpoint)`)
    if (c.overflow > 0) c.cp.uncovered.push(`… and ${c.overflow} more not covered`)
    return c.cp.files.length > 0 || c.cp.uncovered.length > 0 ? c.cp : null
  }
}

const isAutoReadOnly = (d: Decision) => d.kind === "allow" && (d.reason === "read-only command" || d.reason === "read-only git command")

/** La umask del proceso (con la que bash crea los archivos). */
function currentUmask(): number {
  try {
    return process.umask() & 0o777
  } catch {
    return 0o077
  }
}

/** Modo que se repone para el contenido previo de un archivo que cambió un bash. El git aparte solo guarda el bit de
 * ejecución (644/755): se usan los permisos actuales del archivo con ese bit; si ya no existe (el bash lo borró), los
 * de un archivo nuevo (0666 o, si era ejecutable, 0777, menos la umask), como lo volvería a crear el usuario. */
function bashBeforeMode(abs: string, exec: boolean): number {
  try {
    const st = lstatSync(abs)
    if (st.isFile()) {
      const cur = st.mode & 0o1777
      return exec ? cur | 0o100 : cur & ~0o111
    }
  } catch {
    // ya no existe
  }
  return (exec ? 0o777 : 0o666) & ~currentUmask()
}

/** Clase del motivo de un respaldo fallido: "esta sesión" en su diálogo solo vale para la misma clase. */
type NoBackupClass = "outside" | "too-large" | "unsafe" | "io"

/** Cómo se nombra cada clase en el diálogo. */
const CLASS_TEXT: Record<NoBackupClass, string> = {
  outside: "outside the project",
  "too-large": "too large",
  unsafe: "not a regular file",
  io: "backup error",
}

function classOf(e: BackupFailed | TooLarge): NoBackupClass {
  if (e instanceof TooLarge) return "too-large"
  if (e instanceof OutsideProject) return "outside"
  if (e instanceof UnsafeTarget) return "unsafe"
  return "io"
}

/** Lo que se anota de una ruta fuera del proyecto escrita sin respaldo. */
const OUTSIDE_NOTE = "outside the project, not backed up"

/** Guarda lo que van a tocar write_file / edit_file / bash (ToolGuard). */
export class SnapshotGuard implements ToolGuard {
  readonly name = "snapshots"
  /** Los comandos `!` aprobados de skills y comandos se respaldan como un bash del modelo (y /undo los restaura). */
  readonly exec = true
  private readOnly = new Set<string>()
  private trees = new Map<string, TreeSnapshot>()
  /** Llamadas de write_file / edit_file que pasaron por el diálogo del permiso (el usuario las aprobó ahí). */
  private asked = new Set<string>()
  /** Clases de respaldo fallido que el usuario aprobó para esta sesión ("esta sesión" en su diálogo). */
  private approved = new Set<NoBackupClass>()
  /** La raíz del proyecto en realpath (las rutas del git aparte son relativas a ella). */
  private root: string

  constructor(
    private o: {
      recorder: CheckpointRecorder
      store: SnapshotStore
      tree: TreeSnapshotter | null
      project: string
      /** La carpeta de trabajo: las rutas de las herramientas son relativas a ella. */
      cwd: string
      /**
       * Pregunta "¿seguir sin respaldo?" (`what`: la clase del motivo, para el resumen). "once"/"session" = correr sin
       * respaldo; "deny" = no correr (como negar el permiso); "cancelled" = el diálogo se cerró sin respuesta; null = Esc.
       */
      confirm: (c: GuardCall, text: string, what: string) => Promise<PermissionReply | null>
      /** Cuántos Esc lleva la operación en curso: uno nuevo mientras se guarda lo que cambió un bash lo corta. */
      escapes?: () => number
      /** Archivos por tanda al leer del git aparte lo que cambió un bash (por omisión BASH_BLOB_BATCH; pruebas). */
      blobBatch?: number
    },
  ) {
    let root = o.project
    try {
      root = realpathSync(o.project)
    } catch {
      // se queda como vino
    }
    this.root = root
  }

  turnStart(question: string, msgIndex: number): void {
    this.reset()
    this.o.recorder.begin(question, msgIndex)
  }

  /** El turno empezó antes de su mensaje (`/skill`, `/comando`: sus `!` corren al armarlo): ya está en `msgIndex`. */
  turnIndex(msgIndex: number): void {
    this.o.recorder.setIndex(msgIndex)
  }

  turnEnd(): void {
    this.reset()
  }

  protected reset(): void {
    this.readOnly.clear()
    this.trees.clear()
    this.asked.clear()
  }

  /** Las rutas de una escritura que caen fuera del proyecto (el almacén no las respalda). */
  private outsidePaths(c: GuardCall): string[] {
    const project = this.o.store.project
    if (project === undefined) return []
    const out: string[] = []
    try {
      for (const p of c.tool.paths(c.args, this.o.cwd)) {
        let t: string
        try {
          t = targetIdentity(p)
        } catch {
          continue
        }
        if (t.startsWith("/") && !isInside(t, project)) out.push(p)
      }
    } catch {
      // argumentos que no dan rutas: la herramienta fallará sola
    }
    return out
  }

  async check(c: GuardCall, d: Decision): Promise<GuardCheck | void> {
    if (c.name === "write_file" || c.name === "edit_file") {
      // aprobada en el diálogo, o por el modo de permiso (auto permite /tmp, fuera del proyecto: se anota sin otro diálogo)
      if (d.kind === "ask" || isModeAllow(d)) this.asked.add(c.id)
      const outside = this.outsidePaths(c)
      if (outside.length > 0) return { kind: "note", note: `/undo will not cover ${outside.join(", ")}: it is outside the project, so it is not backed up.` }
      return
    }
    if (c.name !== "bash") return
    if (isAutoReadOnly(d)) {
      this.readOnly.add(c.id)
      return
    }
    let av: { ok: true } | { ok: false; reason: string }
    try {
      av = this.o.tree ? await this.o.tree.available() : { ok: false, reason: "git is not installed" }
    } catch (e) {
      av = { ok: false, reason: errMsg(e) }
    }
    if (!av.ok) return { kind: "note", note: `/undo does not cover what this command does (${av.reason}).` }
  }

  /** Un bash que /undo no cubre (todo o en parte): se anota y el punto queda como parcial. */
  private bashGap(entry: string): void {
    this.o.recorder.noteUncovered(entry)
    this.o.recorder.markPartial()
  }

  async beforeRun(c: GuardCall): Promise<GuardBefore | void> {
    const rec = this.o.recorder
    if (c.name === "write_file" || c.name === "edit_file") {
      for (const p of c.tool.paths(c.args, this.o.cwd)) {
        const real = targetIdentity(p)
        const key = isCleanAbsolutePath(real) ? real : p
        if (rec.known(key)) continue
        try {
          rec.beforeWrite(real)
        } catch (e) {
          if (!(e instanceof BackupFailed || e instanceof TooLarge)) throw e
          const cls = classOf(e)
          const why = errMsg(e)
          // fuera del proyecto y ya aprobada en el diálogo del permiso (que avisó que /undo no la cubre): sin otro diálogo
          if (cls === "outside" && this.asked.has(c.id)) {
            rec.noteUncoveredPath(key, OUTSIDE_NOTE)
            continue
          }
          if (!this.approved.has(cls)) {
            const a = await this.o.confirm(
              c,
              `Could not back up ${p} (${why}). Run without a backup? /undo will not cover this file. "This session" stops asking only when a backup fails for the same reason (${CLASS_TEXT[cls]}).`,
              CLASS_TEXT[cls],
            )
            if (a === null) return { kind: "skip" }
            if (a === "cancelled") return { kind: "cancelled" }
            if (a !== "once" && a !== "session")
              return {
                kind: "deny",
                output: `Error: not run: chimp could not back up ${p} (${why}) and the user chose not to run it without a backup. Do not retry it; ask the user how to continue.`,
              }
            if (a === "session") this.approved.add(cls)
          }
          rec.noteUncoveredPath(key, cls === "outside" ? OUTSIDE_NOTE : `no backup: ${why}`)
        }
      }
      return
    }
    // las sesiones de terminal (SP10): lo que corre en una ventana sigue después de la llamada (y de chimp): /undo no lo
    // cubre; el punto de control lo dice (parcial, con el comando)
    if ((c.name === "session_start" || c.name === "session_send") && rec.active) {
      // de session_send, el texto o, sin él, las teclas que pueden correr una línea (Up y Enter vuelven a correr la anterior)
      // (el Enter de `enter` cuenta: {keys: ["C-c"], enter: true} corre la línea que hubiera)
      const text = String(c.args.text ?? "")
      const enter = typeof c.args.enter === "boolean" ? c.args.enter : text !== ""
      const keys = [...(Array.isArray(c.args.keys) ? c.args.keys.map(String) : []), ...(enter ? ["Enter"] : [])].filter((k) => !SIGNAL_KEYS.includes(k)).join(" ")
      const what = (c.name === "session_send" ? text || keys : String(c.args.command ?? "")).split("\n")[0]!
      if (what) this.bashGap(`${what} (terminal session "${String(c.args.name ?? "")}": /undo does not cover what runs in a terminal session)`)
      return
    }
    if (c.name !== "bash" || this.readOnly.has(c.id) || !rec.active) return
    const cmd = String(c.args.command ?? "")
    if (!this.o.tree) {
      this.bashGap(`${cmd} (git is not installed)`)
      return
    }
    let t: Awaited<ReturnType<TreeSnapshotter["snapshot"]>>
    try {
      t = await this.o.tree.snapshot()
    } catch (e) {
      t = { ok: false, reason: errMsg(e) }
    }
    if (t.ok) this.trees.set(c.id, t)
    else this.bashGap(`${cmd} (${t.reason})`)
  }

  async afterRun(c: GuardCall, _out: ToolOutput): Promise<string | void> {
    if (c.name !== "bash") return
    const before = this.trees.get(c.id)
    if (before === undefined || !this.o.tree) return
    this.trees.delete(c.id)
    const cmd = String(c.args.command ?? "")
    // el Esc que cortó el comando no corta su respaldo (lo que alcanzó a cambiar se registra); uno nuevo, sí
    const escapes = this.o.escapes ?? (() => 0)
    const esc0 = escapes()
    try {
      await this.recordBash(this.o.tree, cmd, before, () => escapes() > esc0)
    } catch (e) {
      // snapshot() o diff() fallaron: lo que no se alcanzó a registrar queda sin cubrir
      this.bashGap(`${cmd} (${errMsg(e)})`)
    }
  }

  /** Lo que cambió un bash: el contenido previo de cada archivo pasa del git aparte al almacén, por tandas. */
  private async recordBash(tree: TreeSnapshotter, cmd: string, before: TreeSnapshot, stop: () => boolean): Promise<void> {
    const rec = this.o.recorder
    const after = await tree.snapshot()
    if (!after.ok) {
      this.bashGap(`${cmd} (${after.reason})`)
      return
    }
    const d = await tree.diff(before.tree, after.tree)
    // rutas que el respaldo no cubre (repositorios anidados, carpetas ilegibles, nombres que no son UTF-8): solo se
    // muestran, nunca se usan como rutas
    const gaps = [...new Set([...before.uncovered, ...after.uncovered, ...d.uncovered])]
    if (gaps.length) this.bashGap(`${cmd} (not covered: ${gaps.join(", ")})`)
    const toRead: string[] = []
    const absOf = new Map<string, string>()
    for (const ch of d.changes) {
      const abs = posix.join(this.root, ch.path)
      if (!isCleanAbsolutePath(abs) || !abs.startsWith(this.root + "/")) {
        this.bashGap(`${cmd} (not covered: ${ch.path})`)
        continue
      }
      if (rec.known(abs)) continue
      if (ch.status === "A") {
        rec.noteTreeChange(abs, null)
        continue
      }
      toRead.push(ch.path)
      absOf.set(ch.path, abs)
    }
    const plural = (n: number) => `${n} changed file${n === 1 ? "" : "s"}`
    /** Rutas que ya no se leerán: sin "antes" (ninguna escritura posterior del turno les pone uno de medio turno). */
    const lose = (rels: readonly string[], why: string) => {
      if (rels.length === 0) return
      for (const rel of rels) rec.markLost(absOf.get(rel)!)
      this.bashGap(`${cmd} (${plural(rels.length)} not backed up: ${why})`)
    }
    const size = Math.max(1, this.o.blobBatch ?? BASH_BLOB_BATCH)
    for (let i = 0; i < toRead.length; i += size) {
      if (stop()) {
        lose(toRead.slice(i), "interrupted")
        return
      }
      const part = toRead.slice(i, i + size)
      const done = new Set<string>()
      let left: string[]
      try {
        left = await tree.blobs(before.tree, part, { maxBytes: this.o.store.maxFileBytes, stop }, (rel, b) => {
          done.add(rel)
          this.recordBlob(absOf.get(rel)!, b)
        })
      } catch (e) {
        lose(
          part.filter((rel) => !done.has(rel)),
          errMsg(e),
        )
        continue
      }
      if (left.length > 0) {
        lose([...left, ...toRead.slice(i + size)], "interrupted")
        return
      }
    }
  }

  /** El contenido previo de un archivo que cambió un bash, del git aparte al almacén (o sin cubrir, con el motivo). */
  private recordBlob(abs: string, b: BlobRead): void {
    const rec = this.o.recorder
    const gap = (why: string) => {
      rec.noteUncoveredPath(abs, why)
      rec.markPartial()
    }
    if (b === null) return gap("it is not in the backup")
    if ("tooLarge" in b) return gap("larger than the backup size limit")
    // un enlace simbólico no se guarda como archivo con su destino de contenido
    if (b.symlink) return gap("it was a symbolic link")
    let sha: string
    try {
      sha = this.o.store.put(b.bytes)
    } catch (e) {
      return gap(`no backup: ${errMsg(e)}`)
    }
    rec.noteTreeChange(abs, { sha, mode: bashBeforeMode(abs, b.mode === 0o755) })
  }
}

/**
 * La guardia de respaldos de un subagente (spec SP6 §4.2): comparte el recorder del padre y sus escrituras se registran en
 * el punto de control ABIERTO del turno del padre (un /undo del padre las revierte junto con las suyas). Sus `turnStart`
 * y `turnIndex` no abren ni mueven nada (el turno del hijo no es un turno del usuario) y su `turnEnd` no cierra nada (eso
 * lo hace el padre al terminar su turno); solo se limpia el estado de las llamadas del hijo. Sin un turno abierto en el
 * recorder no se respalda nada (y no se pregunta: el recorder no lee ninguna ruta).
 */
export class JoinedSnapshotGuard extends SnapshotGuard {
  override turnStart(_question: string, _msgIndex: number): void {
    this.reset()
  }

  override turnIndex(_msgIndex: number): void {
    // el índice del punto de control es el del mensaje del padre
  }
}

// ---------- /undo y /redo ----------

export interface UndoReport {
  edited: number
  created: number
  deleted: number
  /** Rutas que el usuario decidió no sobrescribir (las cambió después del turno, o un Esc cerró la pregunta). */
  skipped: string[]
  /** Rutas cuyo respaldo ya no está en el almacén (limpieza) o nunca se guardó: no se tocaron. */
  missing: string[]
  /** Rutas que no se pudieron restaurar, con el motivo ("<ruta> (motivo)"): no se tocaron. */
  failed: string[]
  /** Lo que el turno hizo y /undo no cubre (comandos o rutas con su motivo; solo para mostrar). */
  uncovered: string[]
  /** Algún bash del turno quedó sin cubrir (todo o en parte): el turno solo se respaldó en parte. */
  partial: boolean
  /** El turno también se quitó de la conversación (/undo) o se volvió a poner (/redo). */
  rewound: boolean
  /** Turnos del usuario que se quitaron (o volvieron) a la conversación: el del punto y los que vinieron después. */
  turns: number
  /** Los archivos que quedaron como pedía la operación (/redo vuelve a aplicar solo estos). */
  applied: FileChange[]
}

/** La pregunta al usuario por un archivo; `why` dice qué pasó ("it changed after the turn", enlaces duros…). */
export type ConfirmOverwrite = (path: string, why: string) => Promise<boolean>

/** Lo que dice la pregunta de un archivo con otros enlaces duros (la consecuencia de aceptar). */
export const HARD_LINK_WHY =
  "it has other hard links. Restoring it gives this name its own copy of the backup and breaks the link: the other names (maybe outside the project) keep their current content"

const changedKind = (e: unknown) => e instanceof TargetChanged || e instanceof UnsafeTarget

/** confirm() que lanza o contesta otra cosa que true cuenta como "no". */
async function askUser(confirm: ConfirmOverwrite, path: string, why: string): Promise<boolean> {
  try {
    return (await confirm(path, why)) === true
  } catch {
    return false
  }
}

/** Un archivo del punto (cada uno por separado: lo que pase aquí nunca corta el resto de la operación). */
async function applyFile(store: SnapshotStore, f: FileChange, dir: "undo" | "redo", confirm: ConfirmOverwrite, rep: UndoReport): Promise<void> {
  const undo = dir === "undo"
  const expected = undo ? f.after : f.before
  const target = undo ? f.before : f.after
  const mode = undo ? f.modeBefore : f.modeAfter
  const state: FileState | null = target === null ? null : { sha: target, mode: mode ?? 0o644 }
  const since = undo ? "after the turn" : "after /undo"
  const fail = (e: unknown) => rep.failed.push(`${f.path} (${clip(errMsg(e), 500)})`)
  // sin el respaldo no hay nada que restaurar: se dice y el archivo no se toca (ni se pregunta por él)
  if (target !== null && !store.has(target)) {
    rep.missing.push(f.path)
    return
  }
  /** El usuario ya aceptó sobrescribir lo que hay ahora. */
  let approved = false
  /** El usuario aceptó romper los enlaces duros (nunca sin preguntar). */
  let breakLinks = false
  for (let attempt = 0; attempt < 3; attempt++) {
    let now: string | null
    try {
      now = store.current(f.path)
    } catch (e) {
      if (!changedKind(e)) return void fail(e)
      // ahora es un enlace, una carpeta de su camino cambió, ya no es un archivo regular…: cuenta como un cambio
      // posterior; aunque el usuario acepte, restore() nunca escribe a través de eso (queda en `failed` con el motivo)
      if (approved) return void fail(e)
      if (!(await askUser(confirm, f.path, `it changed ${since} (${clip(errMsg(e), 300)})`))) return void rep.skipped.push(f.path)
      approved = true
      continue
    }
    // ya está como lo deja la operación: nada que perder, no se pregunta
    if (now !== expected && now !== target && !approved) {
      const why = now === null ? `it was deleted ${since}` : expected === null ? `it was created ${since}` : `it changed ${since}`
      if (!(await askUser(confirm, f.path, why))) return void rep.skipped.push(f.path)
      approved = true
    }
    try {
      store.restore(f.path, state, now, breakLinks ? { breakLinks: true } : {})
    } catch (e) {
      if (e instanceof HardLinked && !breakLinks) {
        if (!(await askUser(confirm, f.path, HARD_LINK_WHY))) return void rep.skipped.push(f.path)
        breakLinks = true
        continue
      }
      // cambió entre la revisión y la escritura (restore no tocó nada): se revisa y se pregunta otra vez
      if (changedKind(e) && attempt < 2) {
        approved = false
        continue
      }
      return void fail(e)
    }
    if (f.before === null) rep.created++
    else if (f.after === null) rep.deleted++
    else rep.edited++
    rep.applied.push(f)
    return
  }
  fail(new Error(`it kept changing while /${dir} was restoring it`))
}

/**
 * Restaura SOLO los archivos del punto de control: "undo" deja el estado `before`, "redo" el `after`. Si un archivo ya
 * no está como lo dejó el turno (o como lo dejó /undo), pregunta antes de sobrescribirlo. Nunca usa git checkout ni
 * toca archivos que el turno no tocó; cada archivo va por separado (una falla no corta los demás).
 */
export async function applyCheckpoint(store: SnapshotStore, cp: Checkpoint, dir: "undo" | "redo", confirm: ConfirmOverwrite): Promise<UndoReport> {
  const rep: UndoReport = {
    edited: 0,
    created: 0,
    deleted: 0,
    skipped: [],
    missing: [],
    failed: [],
    uncovered: [...cp.uncovered],
    partial: cp.partial === true,
    rewound: false,
    turns: 0,
    applied: [],
  }
  for (const f of cp.files) {
    try {
      await applyFile(store, f, dir, confirm, rep)
    } catch (e) {
      rep.failed.push(`${f.path} (${clip(errMsg(e), 500)})`)
    }
  }
  return rep
}

/** Hasta `max` elementos y "… and N more". */
function some(list: readonly string[], max: number): string[] {
  return list.length > max ? [...list.slice(0, max), `… and ${list.length - max} more`] : [...list]
}

/**
 * Lo que hizo /undo o /redo, para mostrar: "Undid 3 files (2 edited, 1 created) and removed the turn from the
 * conversation." más, si hace falta, lo que no se sobrescribió, lo que no tenía respaldo, lo que falló y lo que /undo
 * no cubre ("this turn was only partially backed up"). `base`: las rutas dentro de ella se muestran relativas.
 */
export function summarize(r: UndoReport, dir: "undo" | "redo", base?: string): string {
  const show = (p: string) => (base && p.startsWith(base + "/") ? p.slice(base.length + 1) : p)
  const n = r.edited + r.created + r.deleted
  const parts = [r.edited ? `${r.edited} edited` : "", r.created ? `${r.created} created` : "", r.deleted ? `${r.deleted} deleted` : ""].filter(Boolean)
  const files = `${n} file${n === 1 ? "" : "s"}${parts.length ? ` (${parts.join(", ")})` : ""}`
  const turns = r.turns > 1 ? `${r.turns} turns (that one and the ones after it)` : "the turn"
  const conv = dir === "undo" ? `removed ${turns} from the conversation; your message is back in the input` : `put ${turns} back in the conversation (read again before the next message)`
  const none = `No files were ${dir === "undo" ? "restored" : "redone"}.`
  const head =
    n > 0
      ? `${dir === "undo" ? "Undid" : "Redid"} ${files}${r.rewound ? ` and ${conv}` : ""}.`
      : r.rewound
        ? `${conv[0]!.toUpperCase()}${conv.slice(1)}. ${none}`
        : none
  const lines = [head]
  if (dir === "undo" && !r.rewound) lines.push("The conversation was summarized or reloaded after that turn (or its message never reached it), so it was not rewound: only the files were restored.")
  const list = (title: string, items: readonly string[]) => {
    if (items.length) lines.push(title, ...some(items, 20).map((x) => `  ${x}`))
  }
  list(`Kept your later changes (not overwritten):`, r.skipped.map(show))
  list(`No backup left (cleaned up or never saved), not touched:`, r.missing.map(show))
  list(`Could not ${dir}:`, r.failed.map(show))
  if (dir === "undo") {
    if (r.partial) {
      if (r.uncovered.length) list("This turn was only partially backed up; /undo did not cover:", r.uncovered)
      else lines.push("This turn was only partially backed up.")
    } else list("Not covered by /undo:", r.uncovered)
  }
  return lines.join("\n")
}

// ---------- índice del almacén y limpieza ----------

export interface StoreIndexEntry {
  id: string
  /** ISO 8601. */
  at: string
  /** Objetos que usa el punto (antes y después de cada archivo). */
  shas: string[]
}

const INDEX_FILE = "index.json"
const INDEX_MAX_BYTES = 64 << 20
const SHA_HEX = /^[0-9a-f]{64}$/
const ENTRY_ID = /^[A-Za-z0-9_-]{1,100}$/
const indexPath = (root: string) => join(root, INDEX_FILE)

/** Los objetos que usa un punto (solo los de archivos dentro de `project`, si se da; las rutas ya son reales). */
export function checkpointShas(cp: Checkpoint, project?: string): string[] {
  const out = new Set<string>()
  for (const f of cp.files) {
    if (project !== undefined && f.path !== project && !f.path.startsWith(project.endsWith("/") ? project : project + "/")) continue
    if (f.before !== null) out.add(f.before)
    if (f.after !== null) out.add(f.after)
  }
  return [...out]
}

/** Lee el archivo regular `path` sin seguir un enlace (a lo más `max` bytes); null si no existe o no se puede. */
function readPrivate(path: string, max: number): string | null {
  let fd: number
  try {
    fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
  } catch {
    return null
  }
  try {
    const st = fstatSync(fd)
    if (!st.isFile() || st.size > max) return null
    const buf = Buffer.alloc(st.size)
    let off = 0
    while (off < buf.length) {
      const n = readSync(fd, buf, off, buf.length - off, null)
      if (n <= 0) break
      off += n
    }
    return buf.subarray(0, off).toString("utf8")
  } catch {
    return null
  } finally {
    closeSync(fd)
  }
}

/** Las entradas bien formadas de `<root>/index.json` ([] si no hay o está dañado). */
export function readIndex(root: string): StoreIndexEntry[] {
  const text = readPrivate(indexPath(root), INDEX_MAX_BYTES)
  if (text === null) return []
  let v: unknown
  try {
    v = JSON.parse(text)
  } catch {
    return []
  }
  if (!Array.isArray(v)) return []
  const out: StoreIndexEntry[] = []
  for (const e of v) {
    if (!e || typeof e !== "object") continue
    const x = e as Record<string, unknown>
    if (typeof x.id !== "string" || !ENTRY_ID.test(x.id) || typeof x.at !== "string" || Number.isNaN(Date.parse(x.at)) || !Array.isArray(x.shas)) continue
    out.push({ id: x.id, at: x.at, shas: x.shas.filter((s): s is string => typeof s === "string" && SHA_HEX.test(s)) })
  }
  return out
}

function writeIndex(root: string, list: readonly StoreIndexEntry[]): void {
  ensurePrivateDir(root)
  writeBytesAtomic(indexPath(root), new TextEncoder().encode(JSON.stringify(list) + "\n"), 0o600)
}

/**
 * Anota un punto de control en el índice del proyecto (para la limpieza). Uno sin objetos no se anota (no crea nada en
 * disco). Varias instancias pueden pisarse al reescribirlo: por eso la limpieza también lee los puntos de las sesiones.
 */
export function appendIndex(root: string, cp: Checkpoint): void {
  const shas = checkpointShas(cp)
  if (shas.length === 0) return
  const list = readIndex(root).filter((e) => e.id !== cp.id)
  list.push({ id: cp.id, at: cp.at, shas })
  writeIndex(root, list)
}

/**
 * Limpieza (spec §14.1). `entries`: los puntos conocidos del proyecto (index.json más los de TODAS sus sesiones; un id
 * repetido se junta). Se conservan los últimos `keepTurns` o los de los últimos `keepDays` días; luego se quitan los más
 * viejos mientras los objetos que usan pasen de `maxStoreBytes` (queda al menos el más nuevo). Los objetos de `live`
 * (puntos en memoria, la pila de /redo) nunca se borran. Los demás objetos se borran con forget(), que respeta la gracia
 * de una hora (otra instancia puede estar usándolos). El índice queda con los puntos conservados (más los que otra
 * instancia haya agregado entre tanto). Devuelve cuántos objetos borró.
 */
export function pruneStore(
  store: SnapshotStore,
  entries: readonly StoreIndexEntry[],
  keep: { keepTurns: number; keepDays: number; maxStoreBytes: number },
  now = Date.now(),
  o: { live?: Iterable<string>; graceMs?: number } = {},
): number {
  const byId = new Map<string, StoreIndexEntry>()
  for (const e of entries) {
    const had = byId.get(e.id)
    byId.set(e.id, had ? { id: e.id, at: had.at > e.at ? had.at : e.at, shas: [...new Set([...had.shas, ...e.shas])] } : { id: e.id, at: e.at, shas: [...e.shas] })
  }
  const all = [...byId.values()].sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0))
  const minAt = new Date(now - keep.keepDays * 86_400_000).toISOString()
  const kept = all.filter((e, i) => i >= all.length - keep.keepTurns || e.at >= minAt)
  const live = new Set(o.live ?? [])
  // tamaño: cuenta de referencias de los puntos conservados; los objetos vivos cuentan siempre
  const sizes = store.objectSizes()
  const refs = new Map<string, number>()
  let bytes = 0
  for (const sha of live) bytes += sizes.get(sha) ?? 0
  const add = (sha: string) => {
    const r = refs.get(sha) ?? 0
    refs.set(sha, r + 1)
    if (r === 0 && !live.has(sha)) bytes += sizes.get(sha) ?? 0
  }
  const drop = (sha: string) => {
    const r = refs.get(sha) ?? 0
    if (r <= 1) {
      refs.delete(sha)
      if (r === 1 && !live.has(sha)) bytes -= sizes.get(sha) ?? 0
    } else refs.set(sha, r - 1)
  }
  for (const e of kept) for (const s of e.shas) add(s)
  while (kept.length > 1 && bytes > keep.maxStoreBytes) for (const s of kept.shift()!.shas) drop(s)
  const keepSet = new Set<string>([...live, ...refs.keys()])
  const removed = store.forget(keepSet, { graceMs: o.graceMs ?? FORGET_GRACE_MS })
  // el índice: lo conservado y lo que otra instancia anotó mientras tanto
  const considered = new Set(all.map((e) => e.id))
  const fresh = readIndex(store.root).filter((e) => !considered.has(e.id))
  if (existsSync(store.root)) writeIndex(store.root, [...kept, ...fresh])
  return removed
}
