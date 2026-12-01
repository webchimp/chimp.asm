// Tipo y dimensiones de una imagen por su cabecera (PNG, JPEG, WebP), sin decodificarla. Lo usa web_fetch para decir qué
// es una imagen de la web (tipo, ancho × alto) sin mandar los bytes al modelo.
import type { ImageMime } from "./core/conversation"

export function imageInfo(b: Uint8Array): { mime: ImageMime; width: number; height: number } | null {
  const u32 = (i: number) => ((b[i]! << 24) | (b[i + 1]! << 16) | (b[i + 2]! << 8) | b[i + 3]!) >>> 0
  const u16 = (i: number) => (b[i]! << 8) | b[i + 1]!
  const le16 = (i: number) => b[i]! | (b[i + 1]! << 8)
  const le24 = (i: number) => b[i]! | (b[i + 1]! << 8) | (b[i + 2]! << 16)
  const ascii = (from: number, to: number) => String.fromCharCode(...b.subarray(from, to))
  // PNG: firma de 8 bytes y el primer bloque, IHDR, con ancho y alto en big endian
  if (b.length >= 24 && b[0] === 0x89 && ascii(1, 4) === "PNG" && ascii(12, 16) === "IHDR") return { mime: "image/png", width: u32(16), height: u32(20) }
  // JPEG: se recorren los segmentos hasta un SOF (C0–CF salvo C4 DHT, C8 JPG y CC DAC): alto y ancho
  if (b.length >= 4 && b[0] === 0xff && b[1] === 0xd8) {
    let i = 2
    while (i + 8 < b.length) {
      if (b[i] !== 0xff) return null
      const m = b[i + 1]!
      // relleno (FF FF…) y marcadores sin longitud (RSTn, TEM)
      if (m === 0xff) {
        i++
        continue
      }
      if ((m >= 0xd0 && m <= 0xd7) || m === 0x01) {
        i += 2
        continue
      }
      if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) return { mime: "image/jpeg", height: u16(i + 5), width: u16(i + 7) }
      i += 2 + u16(i + 2)
    }
    return null
  }
  // WebP: RIFF…WEBP y el primer bloque (VP8 con pérdida, VP8L sin pérdida, VP8X extendido)
  if (b.length >= 30 && ascii(0, 4) === "RIFF" && ascii(8, 12) === "WEBP") {
    const kind = ascii(12, 16)
    if (kind === "VP8 ") return { mime: "image/webp", width: le16(26) & 0x3fff, height: le16(28) & 0x3fff }
    if (kind === "VP8L") {
      const v = (b[21]! | (b[22]! << 8) | (b[23]! << 16) | (b[24]! << 24)) >>> 0
      return { mime: "image/webp", width: (v & 0x3fff) + 1, height: ((v >>> 14) & 0x3fff) + 1 }
    }
    if (kind === "VP8X") return { mime: "image/webp", width: le24(24) + 1, height: le24(27) + 1 }
  }
  return null
}
