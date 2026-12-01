// router/classify.ts — clasificación determinista sin gastar peticiones (spec SP5 §8.2).
export const FAST_MAX_CHARS = 300
export const FAST_MAX_TOKENS = 7000
/** max_tokens de una petición fast (Task 30): con los 8,192 del ciclo ninguna petición cabría en los 7,000 de §8.2 ni en
 * los 8K por petición de Groq (prompt + max_tokens), primero de la cadena fast. Una pregunta corta no necesita más. */
export const FAST_MAX_OUTPUT_TOKENS = 2048

/** Pedidos de trabajo (español e inglés): un mensaje corto como "haz un sitio web de…" no es una pregunta rápida, y con los
 * 2,048 tokens de fast un modelo que razona se queda sin salida antes de escribir el primer archivo. */
const ACTION =
  /\b(haz|hazme|hagan?|hacer|crea|creame|crear|escribe|escribir|genera|generar|construye|construir|implementa|implementar|agrega|agregar|añade|añadir|arregla|arreglar|corrige|corregir|refactoriza|refactorizar|modifica|modificar|cambia|cambiar|borra|borrar|elimina|eliminar|instala|instalar|ejecuta|ejecutar|corre|correr|programa|programar|diseña|diseñar|migra|migrar|actualiza|actualizar|make|create|write|build|implement|add|fix|refactor|change|update|delete|remove|install|run|generate|edit|design|migrate|scaffold|setup)\b/iu

/** `fast` solo si el mensaje es corto, sin @adjuntos, sin skill, no pide trabajo (ACTION) y la petición estimada (sistema,
 * herramientas cortas, historial, mensaje y el max_tokens de fast) cabe en FAST_MAX_TOKENS. */
export function classify(o: { text: string; mentions: boolean; skill: boolean; estimate: number }): "fast" | "heavy" {
  return o.text.length <= FAST_MAX_CHARS && !o.mentions && !o.skill && !ACTION.test(o.text) && o.estimate <= FAST_MAX_TOKENS ? "fast" : "heavy"
}
