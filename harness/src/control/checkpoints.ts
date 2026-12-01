// Puntos de control de /undo (spec SP5 §14.1): uno por turno del usuario. Antes de la primera escritura del turno a una
// ruta se guarda su estado (o "no existía"); los cambios de bash llegan por el git aparte. Al cerrar el turno se guarda
// el estado "después" de cada archivo tocado (para /redo).
//
// Nunca se declara cubierto algo que no lo está: toda ruta que el turno tocó y no se pudo respaldar (el usuario aceptó
// seguir sin respaldo, un bash sin git o con los respaldos apagados, un archivo que era un enlace simbólico, demasiado
// grande o ilegible en el git aparte, o cuyo estado "después" no se pudo leer) va en `uncovered` con el motivo, para que
// /undo lo diga. Un error al leer el estado "después" nunca se registra como "el turno lo borró".
import { randomBytes } from "node:crypto"
import { lstatSync, realpathSync } from "node:fs"
import { posix } from "node:path"
import type { Decision } from "../permissions"
import type { GuardBefore, GuardCall, GuardCheck, ToolGuard } from "../core/tool-runner"
import type { ToolOutput } from "../tools/types"
import { targetIdentity } from "../tools/util"
import type { TreeSnapshot, TreeSnapshotter } from "./snapshot-git"
import { BackupFailed, TooLarge, type FileState, type SnapshotStore } from "./snapshots"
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
/** Archivos cambiados por UN bash cuyo contenido previo se lee del git aparte (dos procesos de git por archivo). Los
 * que pasen de esto no se respaldan y se informan juntos en `uncovered`. */
export const MAX_BASH_BACKUPS = 2000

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

  /** Una compactación reescribió la conversación: el turno ya no se puede quitar de ella. */
  invalidateIndex(): void {
    if (this.cur) this.cur.cp.msgIndex = -1
  }

  /**
   * El estado "después" de una ruta registrada (real). No se sigue un enlace que apareció durante el turno ni una
   * carpeta del camino que se cambió por un enlace: eso sería el contenido de OTRO archivo. Lanza si no se puede saber.
   */
  private afterState(path: string): FileState | null {
    let isLink = false
    try {
      isLink = lstatSync(path).isSymbolicLink()
    } catch {
      // no existe (o no se puede ver): capture() lo dice
    }
    if (isLink) throw new BackupFailed("it is now a symbolic link")
    const t = targetIdentity(path)
    if (t !== path) throw new BackupFailed(`a folder in its path changed (it now leads to ${t})`)
    try {
      return this.store.capture(path)
    } catch (e) {
      // demasiado grande para guardarlo: /redo no podrá reponerlo, pero /undo sabe si cambió
      if (e instanceof TooLarge) return this.store.capture(path, { store: false })
      throw e
    }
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
        // no se sabe cómo quedó: nunca "el turno lo borró"
        add(`${path} (could not read it after the turn: ${errMsg(e)}; /undo will not restore it)`)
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

/** Modo que se repone para el contenido previo de un archivo que cambió un bash. El git aparte solo guarda el bit de
 * ejecución (644/755): se usan los permisos actuales del archivo con ese bit; si ya no existe, los más cerrados
 * (0600/0700), nunca más abiertos que lo que se sabe. */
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
  return exec ? 0o700 : 0o600
}

/** Guarda lo que van a tocar write_file / edit_file / bash (ToolGuard). */
export class SnapshotGuard implements ToolGuard {
  readonly name = "snapshots"
  private readOnly = new Set<string>()
  private trees = new Map<string, TreeSnapshot>()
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
      /** Pregunta "¿seguir sin respaldo?"; true = correr la herramienta sin respaldo. */
      confirm: (c: GuardCall, text: string) => Promise<boolean>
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
    this.readOnly.clear()
    this.trees.clear()
    this.o.recorder.begin(question, msgIndex)
  }

  turnEnd(): void {
    this.readOnly.clear()
    this.trees.clear()
  }

  async check(c: GuardCall, d: Decision): Promise<GuardCheck | void> {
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
          const why = errMsg(e)
          const go = await this.o.confirm(c, `Could not back up ${p} (${why}). Run without a backup? /undo will not cover this file.`)
          if (!go)
            return {
              kind: "abort",
              output: `Error: not run: chimp could not back up ${p} (${why}) and running without a backup was not approved.`,
            }
          rec.noteUncoveredPath(key, `no backup: ${why}`)
        }
      }
      return
    }
    if (c.name !== "bash" || this.readOnly.has(c.id) || !rec.active) return
    const cmd = String(c.args.command ?? "")
    if (!this.o.tree) {
      rec.noteUncovered(`${cmd} (git is not installed)`)
      return
    }
    let t: Awaited<ReturnType<TreeSnapshotter["snapshot"]>>
    try {
      t = await this.o.tree.snapshot()
    } catch (e) {
      t = { ok: false, reason: errMsg(e) }
    }
    if (t.ok) this.trees.set(c.id, t)
    else rec.noteUncovered(`${cmd} (${t.reason})`)
  }

  async afterRun(c: GuardCall, _out: ToolOutput): Promise<string | void> {
    if (c.name !== "bash") return
    const before = this.trees.get(c.id)
    if (before === undefined || !this.o.tree) return
    this.trees.delete(c.id)
    const cmd = String(c.args.command ?? "")
    try {
      await this.recordBash(this.o.tree, cmd, before)
    } catch (e) {
      // diff() o blob() fallaron: lo que no se alcanzó a registrar queda sin cubrir
      this.o.recorder.noteUncovered(`${cmd} (${errMsg(e)})`)
    }
  }

  /** Lo que cambió un bash: el contenido previo de cada archivo pasa del git aparte al almacén. */
  private async recordBash(tree: TreeSnapshotter, cmd: string, before: TreeSnapshot): Promise<void> {
    const rec = this.o.recorder
    const after = await tree.snapshot()
    if (!after.ok) {
      rec.noteUncovered(`${cmd} (${after.reason})`)
      return
    }
    const d = await tree.diff(before.tree, after.tree)
    // rutas que el respaldo no cubre (repositorios anidados, carpetas ilegibles, nombres que no son UTF-8): solo se
    // muestran, nunca se usan como rutas
    const gaps = [...new Set([...before.uncovered, ...after.uncovered, ...d.uncovered])]
    if (gaps.length) rec.noteUncovered(`${cmd} (not covered: ${gaps.join(", ")})`)
    let read = 0
    let skipped = 0
    for (const ch of d.changes) {
      const abs = posix.join(this.root, ch.path)
      if (!isCleanAbsolutePath(abs) || !abs.startsWith(this.root + "/")) {
        rec.noteUncovered(`${cmd} (not covered: ${ch.path})`)
        continue
      }
      if (rec.known(abs)) continue
      if (ch.status === "A") {
        rec.noteTreeChange(abs, null)
        continue
      }
      if (read >= MAX_BASH_BACKUPS) {
        skipped++
        rec.markLost(abs)
        continue
      }
      read++
      let b
      try {
        b = await tree.blob(before.tree, ch.path)
      } catch (e) {
        rec.noteUncoveredPath(abs, `its backup could not be read: ${errMsg(e)}`)
        continue
      }
      if (b === null) {
        rec.noteUncoveredPath(abs, "it is not in the backup")
        continue
      }
      // un enlace simbólico no se guarda como archivo con su destino de contenido
      if (b.symlink) {
        rec.noteUncoveredPath(abs, "it was a symbolic link")
        continue
      }
      if (b.bytes.length > this.o.store.maxFileBytes) {
        rec.noteUncoveredPath(abs, `larger than the backup size limit`)
        continue
      }
      let sha: string
      try {
        sha = this.o.store.put(b.bytes)
      } catch (e) {
        rec.noteUncoveredPath(abs, `no backup: ${errMsg(e)}`)
        continue
      }
      rec.noteTreeChange(abs, { sha, mode: bashBeforeMode(abs, b.mode === 0o755) })
    }
    if (skipped > 0) rec.noteUncovered(`${cmd} (${skipped} more changed file${skipped === 1 ? "" : "s"} not backed up: over ${MAX_BASH_BACKUPS} in one command)`)
  }
}
