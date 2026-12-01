// router/classify.ts — clasificación determinista sin gastar peticiones (spec SP5 §8.2).
export const FAST_MAX_CHARS = 300
export const FAST_MAX_TOKENS = 7000
/** max_tokens de una petición fast (Task 30): con los 8,192 del ciclo ninguna petición cabría en los 7,000 de §8.2 ni en
 * los 8K por petición de Groq (prompt + max_tokens), primero de la cadena fast. Una pregunta corta no necesita más. */
export const FAST_MAX_OUTPUT_TOKENS = 2048

/** `fast` solo si el mensaje es corto, sin @adjuntos, sin skill y la petición estimada (sistema, herramientas cortas,
 * historial, mensaje y el max_tokens de fast) cabe en FAST_MAX_TOKENS. */
export function classify(o: { text: string; mentions: boolean; skill: boolean; estimate: number }): "fast" | "heavy" {
  return o.text.length <= FAST_MAX_CHARS && !o.mentions && !o.skill && o.estimate <= FAST_MAX_TOKENS ? "fast" : "heavy"
}
