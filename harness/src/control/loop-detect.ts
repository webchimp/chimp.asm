// Llamadas repetidas (spec SP5 §14.5). Huella = nombre + argumentos en JSON canónico. Dentro de un turno, si la misma
// huella ya corrió `warnAt - 1` veces SEGUIDAS con el mismo resultado, la siguiente no corre (el modelo recibe una nota);
// a la `askAt` se pregunta al usuario (continuar / detener el turno). Un resultado distinto (el archivo cambió, las pruebas
// después de editar) reinicia la cuenta.
//
// Detalles:
// - "Seguidas" = sin otra llamada (otra huella) en medio, dentro de la misma respuesta o entre respuestas del turno.
// - El mismo resultado se cuenta hacia atrás desde el último que corrió: A, B, A, A todavía corre la siguiente A (la B
//   reinicia la cuenta); las omitidas (sin resultado) no la cortan ni la suman.
// - La pregunta cuenta las llamadas seguidas con la huella desde el último cambio de resultado, también las omitidas: si
//   el modelo insiste pese a la nota, a la quinta decide el usuario. Resultados que cambian cada vez (sondear un
//   servidor) nunca omiten ni preguntan. Continuar reinicia la cuenta de esa huella.
// - Va primera en la lista de guardias: una llamada omitida no pasa por el permiso ni por el respaldo.
import type { GuardCall, GuardCheck, ToolGuard } from "../core/tool-runner"
import type { CallResult } from "../providers/types"

/** La regla del diálogo de llamadas repetidas (no es un permiso: el modo bypass también la pregunta). */
export const REPEATED_CALL_RULE = "repeated-call"

export function canonicalJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(",")}]`
  if (v && typeof v === "object") {
    const o = v as Record<string, unknown>
    return `{${Object.keys(o)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k])}`)
      .join(",")}}`
  }
  return JSON.stringify(v) ?? "null"
}

export const fingerprint = (name: string, args: unknown) => `${name} ${canonicalJson(args)}`

export const LOOP_NOTE = (tool: string, n: number, summary: string) =>
  `You already called ${tool} with these exact arguments ${n} times; the result was: ${summary}. Do something different or ask the user.`

/** Caracteres del resultado anterior que van en la nota. */
const SUMMARY_CHARS = 300

/** Recorta a n caracteres sin partir un par sustituto. */
function cut(s: string, n: number): string {
  if (s.length <= n) return s
  let k = n
  const c = s.charCodeAt(k - 1)
  if (c >= 0xd800 && c <= 0xdbff) k--
  return s.slice(0, k) + " …"
}

export class LoopDetector implements ToolGuard {
  readonly name = "loop-detect"
  /** Huella y resultado de cada llamada del turno, en orden (las omitidas llevan resultado null). */
  private seen: { fp: string; result: string | null }[] = []
  /** Huella de cada llamada que pasó por check en la respuesta en curso (por id de tarjeta). */
  private pending = new Map<string, string>()

  constructor(
    private o: {
      warnAt: number
      askAt: number
      ask: (c: GuardCall, n: number) => Promise<"continue" | "stop">
      stop: () => void
    },
  ) {}

  turnStart(): void {
    this.seen = []
    this.pending.clear()
  }

  turnEnd(): void {
    this.seen = []
    this.pending.clear()
  }

  async check(c: GuardCall): Promise<GuardCheck | void> {
    const fp = fingerprint(c.name, c.args)
    this.pending.set(c.id, fp)
    // hacia atrás, las llamadas seguidas con esta huella desde el último cambio de resultado: `run` las cuenta todas
    // (también las omitidas) e `identical` las que corrieron (todas con el mismo resultado, `last`)
    let run = 0
    let identical = 0
    let last: string | null = null
    for (let i = this.seen.length - 1; i >= 0 && this.seen[i]!.fp === fp; i--) {
      const r = this.seen[i]!.result
      if (r !== null) {
        if (last === null) last = r
        else if (r !== last) break
        identical++
      }
      run++
    }
    if (run + 1 >= this.o.askAt) {
      if ((await this.o.ask(c, run + 1)) === "stop") {
        this.o.stop()
        return { kind: "skip", output: "Error: the user stopped the turn after repeated identical calls." }
      }
      this.seen = this.seen.filter((s) => s.fp !== fp)
      return
    }
    if (last !== null && identical >= this.o.warnAt - 1) return { kind: "skip", output: LOOP_NOTE(c.name, identical, cut(last, SUMMARY_CHARS)) }
  }

  /** `calls` son solo las que llegaron a la etapa de guardias; `c.index` las alinea con `results`. */
  async afterBatch(calls: GuardCall[], results: CallResult[]): Promise<void> {
    for (const c of calls) {
      const fp = this.pending.get(c.id)
      const r = results[c.index]
      if (fp !== undefined && r) this.seen.push({ fp, result: r.status === "skipped" ? null : r.content })
    }
    this.pending.clear()
  }
}
