// FNV-1a de 64 bits, el mismo de moe/kvfile.asm: el `hash` de SAVED / LOADED son los ids como u32 little endian.
const OFFSET = 0xcbf29ce484222325n
const PRIME = 0x100000001b3n
const MASK = 0xffffffffffffffffn

export function fnv1a64(bytes: Uint8Array, h: bigint = OFFSET): bigint {
  for (const b of bytes) h = ((h ^ BigInt(b)) * PRIME) & MASK
  return h
}

export function idsHash(ids: readonly number[]): bigint {
  const buf = new Uint8Array(ids.length * 4)
  const dv = new DataView(buf.buffer)
  ids.forEach((id, i) => dv.setUint32(i * 4, id, true))
  return fnv1a64(buf)
}
