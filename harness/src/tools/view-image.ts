// view_image (spec SP5 §13.1): muestra al modelo una PNG/JPEG/WebP de la carpeta (o de .impeccable/, donde impeccable deja
// sus capturas). Es la forma de reusar `impeccable shot` / `first-viewport`.
//
// Invariantes:
// - Solo dentro de la carpeta de trabajo, de <proyecto>/.impeccable o del almacén de imágenes (las capturas anteriores: el
//   marcador de un paso viejo nombra su ruta ahí, spec §13.4), resolviendo enlaces (isInside). Fuera de la carpeta de
//   trabajo el permiso de lectura pregunta como en read_file.
// - Solo .png, .jpg, .jpeg y .webp, y el contenido tiene que serlo (storeImage lee la cabecera); a lo más IMAGE_MAX_BYTES.
// - Se lee sin bloquear (un FIFO con nombre de imagen no cuelga el turno: O_NONBLOCK y fstat de archivo regular).
// - La imagen va por referencia al almacén (images.ts), nunca en base64; la salida es su marcador de texto (lo que lee un
//   modelo que no ve) y `parts` lleva la imagen.
// - Tipo lectura (el modo plan la permite); nunca se registra para el motor local (no ve): el controlador la deja solo
//   para la nube.
import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs"
import { extname, join } from "node:path"
import { IMAGE_MAX_BYTES, imageMarker, storeImage } from "../images"
import { ToolError, type Tool } from "./types"
import { isInside, resolvePath, str } from "./util"

/** Las extensiones que se tratan como imagen (view_image y las @menciones). */
export const IMAGE_EXTS = [".png", ".jpg", ".jpeg", ".webp"]
export const isImagePath = (p: string) => IMAGE_EXTS.includes(extname(p).toLowerCase())

/**
 * Los bytes de un archivo regular de a lo más `max` bytes, sin bloquear con un FIFO (O_NONBLOCK, fstat). Lanza un Error
 * con el motivo en inglés ("file not found", "permission denied", "not a regular file", "larger than … MB").
 */
export function readImageFile(abs: string, max = IMAGE_MAX_BYTES): Uint8Array {
  let fd: number
  try {
    fd = openSync(abs, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0))
  } catch (e) {
    // "file not found" solo si no existe; otro fallo dice el motivo (permisos, o el código del error)
    const code = (e as NodeJS.ErrnoException).code
    if (code === "ENOENT") throw new Error("file not found")
    if (code === "EACCES" || code === "EPERM") throw new Error("permission denied")
    throw new Error(`could not open it (${code ?? (e instanceof Error ? e.message : String(e))})`)
  }
  try {
    const st = fstatSync(fd)
    if (!st.isFile()) throw new Error("not a regular file")
    if (st.size > max) throw new Error(`the image is larger than ${Math.round(max / 1048576)} MB`)
    const b = new Uint8Array(st.size)
    let off = 0
    while (off < b.length) {
      const n = readSync(fd, b, off, b.length - off, off)
      if (n <= 0) break
      off += n
    }
    return off === b.length ? b : b.subarray(0, off)
  } finally {
    closeSync(fd)
  }
}

/** `project`: la raíz del proyecto (su .impeccable/ también vale); por omisión la carpeta de trabajo. */
export function makeViewImageTool(o: { imagesDir: string; project?: () => string }): Tool {
  const roots = (cwd: string) => [cwd, join(o.project?.() ?? cwd, ".impeccable"), o.imagesDir]
  return {
    spec: {
      name: "view_image",
      description: "Look at a PNG, JPEG or WebP image in the working directory (for example a screenshot an earlier command saved).",
      parameters: { type: "object", properties: { path: { type: "string", description: "Image path inside the working directory." } }, required: ["path"] },
    },
    short: { description: "Look at an image file.", params: { path: "Image path." } },
    kind: "read",
    icon: "▣",
    summary: (a) => str(a, "path"),
    paths: (a, cwd) => [resolvePath(str(a, "path"), cwd)],
    async run(a, ctx) {
      const raw = str(a, "path")
      if (!raw) throw new ToolError("give the path of a PNG, JPEG or WebP image")
      if (raw.startsWith("~")) throw new ToolError("paths starting with ~ are not supported; give a path inside the working directory")
      const p = resolvePath(raw, ctx.cwd)
      if (!roots(ctx.cwd).some((r) => isInside(p, r))) throw new ToolError("the image must be inside the working directory")
      if (!isImagePath(p)) throw new ToolError("not a PNG, JPEG or WebP image (only .png, .jpg, .jpeg and .webp)")
      let bytes: Uint8Array
      try {
        bytes = readImageFile(p)
      } catch (e) {
        throw new ToolError(`${raw}: ${(e as Error).message}`)
      }
      let ref
      try {
        ref = storeImage(bytes, o.imagesDir)
      } catch {
        throw new ToolError("not a PNG, JPEG or WebP image")
      }
      return { ok: true, output: imageMarker(ref, raw), parts: [{ type: "image", ref, alt: raw }] }
    },
  }
}
