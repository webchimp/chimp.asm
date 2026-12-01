// Muestras para el estimador de tokens de la memoria (memory.ts, estimateTokens): las hostiles de la revisión de la
// Task 13 (mismo generador y semillas que .superpowers/sdd/r13-est.ts y r13-ws.ts) y dos párrafos de prosa. Cada una es
// el texto de UN archivo; lo que se tokeniza es memoryBlock(memoryFileBlock("AGENTS.md", texto)), como en el uso real.
// Las cuentas reales están en test/memory.test.ts (MEMORY_SAMPLES_REAL), medidas con llama-tokenize.

/** Las muestras hostiles; "end" al final porque fitMemory quita el espacio final de cada archivo. */
export function hostileMemorySamples(): Record<string, string> {
  let seed = 12345
  const rnd = () => ((seed = (seed * 1103515245 + 12345) >>> 0) / 4294967296)
  const pick = <T>(s: ArrayLike<T>): T => s[Math.floor(rnd() * s.length)]!
  const gen = (n: number, f: () => string) => Array.from({ length: n }, f).join("")
  const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"
  const LOW = "abcdefghijklmnopqrstuvwxyz"
  const PUN = "!@#$%^&*()_+-=[]{};:,.<>/?|~`\"'\\"
  const cp = (a: number, b: number) => () => String.fromCodePoint(a + Math.floor(rnd() * (b - a)))
  const h: Record<string, string> = {
    base64: gen(3000, () => pick(B64)),
    hex: gen(3000, () => pick("0123456789abcdef")),
    randlower: gen(3000, () => pick(LOW)),
    randmixed: gen(3000, () => pick(LOW + LOW.toUpperCase())),
    punct: gen(3000, () => pick(PUN)),
    cjk_common: gen(1000, cp(0x4e00, 0x9fff)),
    cjk_extB: gen(800, cp(0x20000, 0x2a6df)),
    emoji: gen(800, cp(0x1f300, 0x1f5ff)),
    cyrillic_words: gen(600, () => gen(1 + Math.floor(rnd() * 7), cp(0x430, 0x44f)) + " "),
    spaces: "a" + " ".repeat(3000) + "b",
    mixedws: gen(3000, () => pick(" \t\n")),
    tabs: "a" + "\t".repeat(3000) + "b",
    newlines: "a" + "\n".repeat(3000) + "b",
    wordsShort: gen(800, () => pick(LOW) + pick(LOW) + " "),
    accented: gen(3000, () => pick("áéíóúñüÁÉÍÓÚàèìòùâêîôûäëïöÿç")),
    digitsSpaced: gen(1500, () => pick("0123456789") + " "),
    zalgo: gen(800, () => pick(LOW) + String.fromCodePoint(0x300 + Math.floor(rnd() * 0x6f)) + String.fromCodePoint(0x300 + Math.floor(rnd() * 0x6f))),
    minjs: gen(300, () => pick(["a=b(c,d);", "if(x){y()}", "for(i=0;i<n;i++)", "x.y.z", "`${a}`", "=>{", "})(),", "!0", "void 0"])),
  }
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(h)) out[k] = `# AGENTS.md\n${v}\nend`
  // r13-ws.ts: un AGENTS.md de 200 KB de espacios, tabs y saltos al azar (semilla 7) y una tabla de números
  seed = 7
  out.ws200k = "Rule: be nice." + Array.from({ length: 200_000 }, () => " \t\n"[Math.floor(rnd() * 3)]).join("") + "end"
  out.table = `# AGENTS.md\n${Array.from({ length: 60 }, (_, i) => `| svc${i} | ${3000 + i} | ${8080 + i} | 1.${i}.0 |`).join("\n")}`
  return out
}

/** Prosa normal de una memoria de proyecto, en inglés y en español. */
export const PROSE_SAMPLES: Record<string, string> = {
  prose_en: `# Project Context

This is a TypeScript monorepo with two workspaces: the API (Express, PostgreSQL) and the front end (Nuxt 4).
Run the tests with \`yarn test\` from the root before you commit; the API tests need a local database, so start it
with \`docker compose up -d db\` first.

## Conventions

- Keep functions small and name them after what they do. Prefer early returns over nested conditions.
- Every new route needs a test that covers the happy path and at least one error.
- Do not edit generated files under src/generated; change the schema and run the generator instead.
- Write commit messages in the imperative mood, and keep the first line under 72 characters.
- When you are not sure how a module is used, search for its callers before changing its signature.
`,
  prose_es: `# Contexto del proyecto

Este repositorio es el sitio del despacho: Nuxt 4 con contenido en Markdown y un formulario de contacto que manda
correos por la API. Corre las pruebas con \`yarn test\` antes de cada commit y revisa el sitio en el celular.

## Convenciones

- Los textos del sitio van en español de México; los nombres de variables y funciones, en inglés.
- No inventes direcciones de imágenes ni de fuentes: usa los archivos del proyecto o marca claramente lo que falta.
- Las páginas nuevas llevan título, descripción y una imagen para compartir; revisa que el diseño funcione en móvil.
- Antes de cambiar un componente compartido, busca dónde se usa y prueba esas páginas también.
- Si una tarea toca la base de datos, pregunta primero: el servidor de pruebas comparte datos con producción.
`,
}
