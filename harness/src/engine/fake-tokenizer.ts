// Tokenizador del motor falso: los tokens especiales de Qwen3 (ids reales 151643–151668) y,
// para el resto, un token por byte UTF-8 (id = valor del byte). Sirve para probar el harness sin modelo.

export const QWEN3_SPECIALS: readonly [string, number][] = [
  ["<|endoftext|>", 151643],
  ["<|im_start|>", 151644],
  ["<|im_end|>", 151645],
  ["<|object_ref_start|>", 151646],
  ["<|object_ref_end|>", 151647],
  ["<|box_start|>", 151648],
  ["<|box_end|>", 151649],
  ["<|quad_start|>", 151650],
  ["<|quad_end|>", 151651],
  ["<|vision_start|>", 151652],
  ["<|vision_end|>", 151653],
  ["<|vision_pad|>", 151654],
  ["<|image_pad|>", 151655],
  ["<|video_pad|>", 151656],
  ["<tool_call>", 151657],
  ["</tool_call>", 151658],
  ["<|fim_prefix|>", 151659],
  ["<|fim_middle|>", 151660],
  ["<|fim_suffix|>", 151661],
  ["<|fim_pad|>", 151662],
  ["<|repo_name|>", 151663],
  ["<|file_sep|>", 151664],
  ["<tool_response>", 151665],
  ["</tool_response>", 151666],
  ["<think>", 151667],
  ["</think>", 151668],
]

const enc = new TextEncoder()
const dec = new TextDecoder()
const byId = new Map(QWEN3_SPECIALS.map(([t, id]) => [id, t]))

export function fakeTokenize(text: string): number[] {
  const ids: number[] = []
  let plain = ""
  const flush = () => {
    if (plain) for (const b of enc.encode(plain)) ids.push(b)
    plain = ""
  }
  let i = 0
  outer: while (i < text.length) {
    if (text[i] === "<") {
      for (const [t, id] of QWEN3_SPECIALS) {
        if (text.startsWith(t, i)) {
          flush()
          ids.push(id)
          i += t.length
          continue outer
        }
      }
    }
    plain += text[i]
    i++
  }
  flush()
  return ids
}

export function fakeTokenBytes(id: number): Uint8Array {
  const s = byId.get(id)
  if (s !== undefined) return enc.encode(s)
  return new Uint8Array([id & 0xff])
}

export function fakeDetokenize(ids: number[]): string {
  const parts: number[] = []
  for (const id of ids) for (const b of fakeTokenBytes(id)) parts.push(b)
  return dec.decode(new Uint8Array(parts))
}
