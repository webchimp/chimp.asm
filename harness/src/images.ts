// Almacén de imágenes (spec SP5 §4.1, §13.3): la imagen vive en disco (<datos>/images/<sha256>.<ext>, 0600, carpeta 0700),
// nunca en base64 dentro de la sesión; cada lectura verifica el hash.
//
// Invariantes:
// - Solo PNG, JPEG y WebP (imageInfo lee la cabecera) y a lo más IMAGE_MAX_BYTES; el nombre es el sha256 del contenido.
// - Nunca se sigue un enlace simbólico del almacén: la carpeta no puede ser un enlace (ensurePrivateDir, lstat) y el archivo
//   se abre con O_NOFOLLOW; solo archivos regulares (un FIFO no se abre bloqueando: O_NONBLOCK).
// - Escribir es atómico (temporal + rename, que reemplaza un enlace en vez de seguirlo); si ya está el mismo contenido
//   (mismo hash), no se vuelve a escribir.
// - readImage() lanza si el archivo no existe, no es regular, cambió de tamaño o su hash no coincide: quien lo use (la
//   traducción a OpenAI) lo cambia por "[image missing: <ruta>]".
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from "node:fs"
import { basename, dirname, join } from "node:path"
import { ensurePrivateDir, sha256Hex, writeBytesAtomic } from "./control/snapshots"
import type { ContentPart, ImageMime, ImageRef } from "./core/conversation"
import { imageInfo } from "./images-info"
import { chimpDataDir } from "./xdg"

/** Tope de una imagen guardada o leída (el de los proveedores de visión más comunes). */
export const IMAGE_MAX_BYTES = 20 * 1024 * 1024

const EXT: Record<ImageMime, string> = { "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp" }
const NOFOLLOW = constants.O_NOFOLLOW ?? 0
const NONBLOCK = constants.O_NONBLOCK ?? 0

/** <XDG_DATA_HOME (solo si es absoluta) o ~/.local/share>/chimp/images. */
export function imagesDir(env: Record<string, string | undefined> = process.env): string {
  return join(chimpDataDir(env), "images")
}

/** Lee un archivo del almacén sin seguir enlaces: regular, a lo más `max` bytes. */
function readNoFollow(path: string, max: number): Uint8Array {
  if (lstatSync(dirname(path)).isSymbolicLink()) throw new Error(`the image folder of ${path} is a symbolic link`)
  const fd = openSync(path, constants.O_RDONLY | NOFOLLOW | NONBLOCK)
  try {
    const st = fstatSync(fd)
    if (!st.isFile()) throw new Error(`the image ${path} is not a regular file`)
    if (st.size > max) throw new Error(`the image ${path} is larger than ${Math.round(max / 1048576)} MB`)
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

/** Guarda la imagen por su contenido (<sha256>.<ext>, 0600) y regresa su referencia. Error si no es PNG, JPEG o WebP. */
export function storeImage(bytes: Uint8Array, dir = imagesDir()): ImageRef {
  if (bytes.length > IMAGE_MAX_BYTES) throw new Error(`the image is larger than ${IMAGE_MAX_BYTES / 1048576} MB`)
  const info = imageInfo(bytes)
  if (!info || info.width <= 0 || info.height <= 0) throw new Error("not a PNG, JPEG or WebP image")
  const sha256 = sha256Hex(bytes)
  const path = join(dir, `${sha256}.${EXT[info.mime]}`)
  ensurePrivateDir(dir)
  const ref: ImageRef = { path, sha256, mime: info.mime, width: info.width, height: info.height, bytes: bytes.length }
  // el mismo contenido ya guardado (y sano, 0600): nada que escribir
  let have = false
  try {
    const st = lstatSync(path)
    have = st.isFile() && st.size === bytes.length && (st.mode & 0o777) === 0o600 && sha256Hex(readNoFollow(path, IMAGE_MAX_BYTES)) === sha256
  } catch {
    have = false
  }
  if (!have) writeBytesAtomic(path, bytes, 0o600)
  return ref
}

/** Los bytes de la imagen; lanza si falta, no es un archivo regular o no coincide con su hash. */
export function readImage(ref: ImageRef): Uint8Array {
  const b = readNoFollow(ref.path, IMAGE_MAX_BYTES)
  if (sha256Hex(b) !== ref.sha256) throw new Error(`the image ${ref.path} does not match its hash`)
  return b
}

/** El marcador de texto de una imagen (lo que ve un modelo que no ve, y el motor local). */
export const imageMarker = (ref: ImageRef, label?: string) => `[image ${label ? `${label} ` : ""}${ref.path} ${ref.width}x${ref.height}, ${Math.round(ref.bytes / 1024)} KB]`

/** La imagen como data URL (para un modelo que ve); lanza como readImage. */
export const dataUrl = (ref: ImageRef) => `data:${ref.mime};base64,${Buffer.from(readImage(ref)).toString("base64")}`

const imageParts = (parts: readonly ContentPart[] | undefined) => (parts ?? []).filter((p): p is Extract<ContentPart, { type: "image" }> => p.type === "image")

/**
 * El contenido más un marcador por cada imagen de `parts` que el contenido todavía no nombra (las herramientas de imagen
 * ya escriben el suyo en la salida: no se repite). Determinista y sin leer el disco (la caché del motor local depende de
 * que el mismo mensaje se vea siempre igual).
 */
export function withImageMarkers(content: string, parts: readonly ContentPart[] | undefined): string {
  let out = content
  for (const p of imageParts(parts)) if (!out.includes(p.ref.path)) out += `${out ? "\n" : ""}${imageMarker(p.ref, p.alt)}`
  return out
}

const escRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")

/** El nombre corto de una imagen para la UI: el del marcador que escribió la herramienta ("desktop.jpg"), su `alt` o el
 * nombre del archivo. */
export function imageLabel(content: string, p: { ref: ImageRef; alt?: string }): string {
  const m = new RegExp(`\\[image ([^\\]\\n]+?) ${escRe(p.ref.path)} `).exec(content)
  return m?.[1] ?? p.alt ?? basename(p.ref.path)
}

/** Las imágenes de un mensaje (sus partes de imagen). */
export const imagesOf = (m: { parts?: readonly ContentPart[] }): ImageRef[] => imageParts(m.parts).map((p) => p.ref)
