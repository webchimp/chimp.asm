// Servidor estático de solo lectura para capturar un HTML local (spec SP5 §13.2): 127.0.0.1, puerto aleatorio, nada fuera de
// la carpeta, ni .git, .env*, ocultos ni nombres sensibles (credentials.json, *.pem…); vive lo que dura la captura. Es el único archivo de src/ que puede usar Bun.serve
// (test/architecture.test.ts).
//
// Invariantes:
// - Solo GET y HEAD (otro método: 405); nunca escribe.
// - Ningún segmento de la ruta pedida ni de la ruta real (después de seguir enlaces) empieza con "." (ocultos, .git, .env*,
//   "..") ni tiene nombre sensible (SENSITIVE_GLOBS de control/sensitive-names.ts), y la ruta real queda dentro de la carpeta (un
//   enlace hacia fuera da 404).
// - Sin listados de carpetas: una carpeta sirve su index.html o 404. Solo archivos regulares.
// - El tipo lo pone Bun.file por la extensión; nosniff y sin caché.
import { realpathSync, statSync } from "node:fs"
import { join, normalize, relative, sep } from "node:path"
import { sensitiveName } from "../control/sensitive-names"

const NOT_FOUND = () => new Response("not found", { status: 404, headers: { "content-type": "text/plain; charset=utf-8" } })
/** Oculto (".algo", ".git", ".env*", "..") o de nombre sensible (credentials.json, *.pem, *secret*, id_*…: SENSITIVE_GLOBS),
 * en cualquier segmento. */
const hidden = (rel: string) => rel.split(/[\\/]/).some((seg) => seg.startsWith(".") || (seg !== "" && sensitiveName(seg)))

export function serveFolder(root0: string): { url: string; stop(): void } {
  const root = realpathSync(root0)
  /** La ruta real de `p` si es un archivo regular dentro de la carpeta y sin segmentos ocultos; si no, null. */
  const resolveFile = (p: string): string | null => {
    let real: string
    try {
      real = realpathSync(p)
    } catch {
      return null
    }
    const r = relative(root, real)
    if (r === ".." || r.startsWith(".." + sep) || r.startsWith("/") || hidden(r)) return null
    try {
      const st = statSync(real)
      if (st.isDirectory()) return r === "" || !hidden(r) ? resolveFile(join(real, "index.html")) : null
      return st.isFile() ? real : null
    } catch {
      return null
    }
  }
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      if (req.method !== "GET" && req.method !== "HEAD") return new Response("read-only", { status: 405, headers: { allow: "GET, HEAD" } })
      let rel: string
      try {
        rel = normalize(decodeURIComponent(new URL(req.url).pathname)).replace(/^\/+/, "")
      } catch {
        return NOT_FOUND()
      }
      if (rel.includes("\0") || rel.startsWith("..") || hidden(rel)) return NOT_FOUND()
      const file = resolveFile(join(root, rel))
      if (!file) return NOT_FOUND()
      const body = Bun.file(file)
      return new Response(body, { headers: { "content-type": body.type || "application/octet-stream", "cache-control": "no-store", "x-content-type-options": "nosniff" } })
    },
  })
  return { url: `http://127.0.0.1:${server.port}`, stop: () => void server.stop(true) }
}
