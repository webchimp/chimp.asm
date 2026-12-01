// router/classify.ts — clasificación determinista sin gastar peticiones (spec SP5 §8.2).
export const FAST_MAX_CHARS = 300
export const FAST_MAX_TOKENS = 7000

/** `fast` solo si el mensaje es corto, sin @adjuntos, sin skill y la petición estimada cabe en FAST_MAX_TOKENS. */
export function classify(o: { text: string; mentions: boolean; skill: boolean; estimate: number }): "fast" | "heavy" {
  return o.text.length <= FAST_MAX_CHARS && !o.mentions && !o.skill && o.estimate <= FAST_MAX_TOKENS ? "fast" : "heavy"
}
