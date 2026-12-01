// Puntos de control de /undo (spec SP5 §14.1): uno por turno del usuario. Antes de la primera escritura del turno a una
// ruta se guarda su estado (o "no existía"); los cambios de bash llegan por el git aparte. Al cerrar el turno se guarda
// el estado "después" de cada archivo tocado (para /redo).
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
import { randomBytes } from "node:crypto"
import { lstatSync, realpathSync } from "node:fs"
import { posix } from "node:path"
import type { PermissionReply } from "../agent/events"
import type { Decision } from "../permissions"
import type { GuardBefore, GuardCall, GuardCheck, ToolGuard } from "../core/tool-runner"
import type { ToolOutput } from "../tools/types"
import { isInside, targetIdentity } from "../tools/util"
import type { BlobRead, TreeSnapshot, TreeSnapshotter } from "./snapshot-git"
import { BackupFailed, OutsideProject, TooLarge, UnsafeTarget, type FileState, type SnapshotStore } from "./snapshots"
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

export class CheckpointRecorder {
  private cur: OpenTurn | null = null

  constructor(private store: SnapshotStore) {}

  begin(question: string, msgIndex: number): void {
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
    if (!c) return null
    const add = (entry: string) => pushUncovered(c, entry)
    let extraFiles = 0
    for (const [path, b] of c.before) {
      let after: FileState | null
      try {
        after = this.afterState(path)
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

  turnEnd(): void {
    this.reset()
  }

  private reset(): void {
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
      if (d.kind === "ask") this.asked.add(c.id)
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
