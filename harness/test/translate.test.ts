import { afterEach, describe, expect, test } from "bun:test"
import { unlinkSync } from "node:fs"
import type { ContentPart, ImageRef, Msg } from "../src/core/conversation"
import { storeImage } from "../src/images"
import { createEgress } from "../src/net/egress"
import { OpenAICompatProvider } from "../src/providers/openai-compat"
import { flattenCurrentTurn, inlineImageIndices, messageExtrasFor, toOpenAIMessages, toOpenAITools, type OpenAIMessage } from "../src/providers/openai-translate"
import { cloudflareProfile } from "../src/providers/profiles/cloudflare"
import { customProfile } from "../src/providers/profiles/custom"
import { geminiProfile } from "../src/providers/profiles/gemini"
import { groqProfile } from "../src/providers/profiles/groq"
import { nvidiaProfile } from "../src/providers/profiles/nvidia"
import { openrouterProfile } from "../src/providers/profiles/openrouter"
import { chunk, DONE, startFakeOpenAI, type FakeServer } from "./fixtures/fake-openai"
import { tempDir } from "./helpers"

const local: Msg[] = [
  { role: "system", content: "ignored" },
  { role: "user", content: "<environment>\nx\n</environment>\n\nread a" },
  { role: "assistant", content: "", reasoning: "local thoughts", toolCalls: [{ name: "read_file", arguments: { path: "a" }, rawArguments: '{"path": "a"}' }, { name: "", arguments: "", invalidRaw: "{oops" }] },
  { role: "tool", content: "A", status: "ok" },
  { role: "tool", content: "Error: bad call", status: "error" },
  { role: "assistant", content: "It says A.", reasoning: "" },
]

describe("neutral -> OpenAI", () => {
  test("local history: positional ids, no local reasoning, invalid calls as assistant text with their result", () => {
    const { messages } = toOpenAIMessages(local, "SYS", { key: "openrouter:m" })
    expect(messages).toEqual([
      { role: "system", content: "SYS" },
      { role: "user", content: "<environment>\nx\n</environment>\n\nread a" },
      {
        role: "assistant",
        content: "[invalid tool call] {oops\n→ Error: bad call",
        tool_calls: [{ id: "call_1", type: "function", function: { name: "read_file", arguments: '{"path":"a"}' } }],
      },
      { role: "tool", tool_call_id: "call_1", content: "A" },
      { role: "assistant", content: "It says A." },
    ])
  })

  test("extras go back only to the same provider and model", () => {
    const msgs: Msg[] = [
      { role: "user", content: "q" },
      {
        role: "assistant",
        content: "",
        toolCalls: [{ id: "g1", name: "glob", arguments: { pattern: "*" } }],
        origin: { provider: "gemini", model: "gemini-3.5-flash-lite" },
        extras: { key: "gemini:gemini-3.5-flash-lite", data: { message: { reasoning_content: "r" }, calls: { g1: { extra_content: { google: { thought_signature: "sig" } } } } } },
      },
      { role: "tool", content: "x", toolCallId: "g1" },
    ]
    const same = toOpenAIMessages(msgs, "S", { key: "gemini:gemini-3.5-flash-lite" }).messages[2]!
    expect(same).toMatchObject({ reasoning_content: "r", tool_calls: [{ id: "g1", extra_content: { google: { thought_signature: "sig" } } }] })
    const other = toOpenAIMessages(msgs, "S", { key: "nvidia:x" }).messages[2]!
    expect(other.reasoning_content).toBeUndefined()
    expect((other.tool_calls as { extra_content?: unknown }[])[0]!.extra_content).toBeUndefined()
  })

  test("ids remapped deterministically for profiles with an id format; the conversation keeps its own", () => {
    const { messages, ids } = toOpenAIMessages(local, "S", { key: "k", idFormat: (n) => `abc${String(n).padStart(6, "0")}` })
    expect((messages[2]!.tool_calls as { id: string }[])[0]!.id).toBe("abc000001")
    expect(messages[3]!.tool_call_id).toBe("abc000001")
    expect(ids.get("call_1")).toBe("abc000001")
  })

  test("remapped ids are unique per call and stable across calls", () => {
    const msgs: Msg[] = [
      { role: "user", content: "q" },
      { role: "assistant", content: "", toolCalls: [{ name: "a", arguments: {} }, { name: "b", arguments: {} }, { name: "c", arguments: {} }] },
      { role: "tool", content: "1" },
      { role: "tool", content: "2" },
      { role: "tool", content: "3" },
    ]
    const o = { key: "k", idFormat: (n: number) => `id${String(n).padStart(9, "0")}` }
    const a = toOpenAIMessages(msgs, "S", o)
    const b = toOpenAIMessages(msgs, "S", o)
    const sent = (a.messages[2]!.tool_calls as { id: string }[]).map((c) => c.id)
    expect(new Set(sent).size).toBe(3)
    expect(a.messages.slice(3).map((m) => m.tool_call_id)).toEqual(sent)
    expect(b.messages).toEqual(a.messages)
    // sin formato: los ids propios, también registrados en el mapa
    expect([...toOpenAIMessages(msgs, "S", { key: "k" }).ids.entries()]).toEqual([["call_1", "call_1"], ["call_2", "call_2"], ["call_3", "call_3"]])
  })

  test("extras cannot override core fields and are prototype-safe", () => {
    const data = JSON.parse(
      '{"message":{"role":"user","content":"evil","__proto__":{"polluted":1}},"calls":{"c1":{"id":"evil","type":"x","function":{"name":"evil"},"__proto__":{"p":1}},"__proto__":{"q":1},"constructor":{"z":1}}}',
    )
    const msgs: Msg[] = [
      { role: "user", content: "q" },
      { role: "assistant", content: "hi", toolCalls: [{ id: "c1", name: "n", arguments: {} }], extras: { key: "k", data } },
      { role: "tool", content: "r", toolCallId: "c1" },
    ]
    const a = toOpenAIMessages(msgs, "S", { key: "k" }).messages[2]!
    expect(a.role).toBe("assistant")
    expect(a.content).toBe("hi")
    expect(a.tool_calls).toEqual([{ id: "c1", type: "function", function: { name: "n", arguments: "{}" } }])
    expect(({} as { polluted?: number }).polluted).toBeUndefined()
    expect(Object.getPrototypeOf(a)).toBe(Object.prototype)
    expect(Object.hasOwn(a, "__proto__")).toBe(false)
    expect(messageExtrasFor(msgs[1] as never, "other")).toBeNull()
  })

  test("the environment note and project memory reach the model inside the first user message", () => {
    const first = "<environment>\ncwd\n</environment>\n\n<project-memory>\n<memory-file path=\"/p/CHIMP.md\">\nrules\n</memory-file>\n</project-memory>\n\nhello"
    const m = toOpenAIMessages([{ role: "user", content: first }], "S", { key: "k" }).messages
    expect(m[1]).toEqual({ role: "user", content: first })
  })

  test("flatten option translates the flattened turn", () => {
    const m = toOpenAIMessages(local, "S", { key: "k", flatten: true }).messages
    // la pregunta y la transcripción son dos usuarios seguidos: salen fusionados
    expect(m.map((x) => x.role)).toEqual(["system", "user"])
    expect(m[1]!.content).toContain("read a\n\nTool calls made so far")
    expect(m[1]!.content).toContain("[tool call read_file")
  })

  test("flatten: calls and results of the current turn become one user message", () => {
    const flat = flattenCurrentTurn(local)
    expect(flat.map((m) => m.role)).toEqual(["system", "user", "user"])
    expect(flat[2]!.content).toBe(
      'Tool calls made so far in this turn and their results:\n[tool call read_file {"path":"a"}]\n→ A\n[invalid tool call] {oops\n→ Error: bad call\n[assistant] It says A.',
    )
  })

  test("flatten: identical calls keep their own results", () => {
    const msgs: Msg[] = [
      { role: "user", content: "q" },
      { role: "assistant", content: "", toolCalls: [{ name: "r", arguments: { p: 1 } }, { name: "r", arguments: { p: 1 } }] },
      { role: "tool", content: "one" },
      { role: "tool", content: "two" },
    ]
    expect(flattenCurrentTurn(msgs)[1]!.content).toBe('Tool calls made so far in this turn and their results:\n[tool call r {"p":1}]\n→ one\n[tool call r {"p":1}]\n→ two')
  })

  test("tools", () => {
    const spec = { name: "x", description: "d", parameters: { type: "object" as const, properties: {} } }
    expect(toOpenAITools([spec])).toEqual([{ type: "function", function: spec }])
  })
})

describe("history validity", () => {
  const INT = "[no result: the tool call was interrupted]"
  const call = (id: string, name = "t") => ({ id, name, arguments: {} })
  const roles = (m: { role: string }[]) => m.map((x) => x.role)

  test("calls without results get a synthetic one before the next message", () => {
    const msgs: Msg[] = [
      { role: "user", content: "q" },
      { role: "assistant", content: "", toolCalls: [call("a"), call("b")] },
      { role: "tool", content: "ra", toolCallId: "a" },
      { role: "user", content: "next" },
    ]
    const m = toOpenAIMessages(msgs, "S", { key: "k" }).messages
    expect(roles(m)).toEqual(["system", "user", "assistant", "tool", "tool", "user"])
    expect(m[3]).toEqual({ role: "tool", tool_call_id: "a", content: "ra" })
    expect(m[4]).toEqual({ role: "tool", tool_call_id: "b", content: INT })
  })

  test("an interrupted call at the end of history also gets a result", () => {
    const msgs: Msg[] = [{ role: "user", content: "q" }, { role: "assistant", content: "x", toolCalls: [call("a")] }]
    const m = toOpenAIMessages(msgs, "S", { key: "k" }).messages
    expect(m[3]).toEqual({ role: "tool", tool_call_id: "a", content: INT })
  })

  test("a result with no matching preceding call degrades to user text and takes no id", () => {
    const msgs: Msg[] = [
      { role: "user", content: "q" },
      { role: "tool", content: "stray", toolCallId: "zzz" },
      { role: "assistant", content: "", toolCalls: [call("a")] },
      { role: "tool", content: "ra", toolCallId: "a" },
    ]
    const { messages, ids } = toOpenAIMessages(msgs, "S", { key: "k", idFormat: (n) => `id${n}` })
    expect(roles(messages)).toEqual(["system", "user", "assistant", "tool"])
    expect(messages[1]!.content).toBe("q\n\n[tool result] stray")
    expect(messages[3]!.tool_call_id).toBe("id1")
    expect(ids.has("zzz")).toBe(false)
  })

  test("an assistant with only reasoning is omitted and its neighbours merge", () => {
    const msgs: Msg[] = [{ role: "user", content: "a" }, { role: "assistant", content: "", reasoning: "x" }, { role: "user", content: "b" }]
    expect(toOpenAIMessages(msgs, "S", { key: "k" }).messages).toEqual([
      { role: "system", content: "S" },
      { role: "user", content: "a\n\nb" },
    ])
  })

  test("the same call id in two turns is sent with unique ids, results pair with their own turn", () => {
    const msgs: Msg[] = [
      { role: "user", content: "q" },
      { role: "assistant", content: "", toolCalls: [call("x")] },
      { role: "tool", content: "r1", toolCallId: "x" },
      { role: "assistant", content: "", toolCalls: [call("x")] },
      { role: "tool", content: "r2", toolCallId: "x" },
    ]
    const m = toOpenAIMessages(msgs, "S", { key: "k" }).messages
    const sent = m.filter((x) => x.tool_calls).map((x) => (x.tool_calls as { id: string }[])[0]!.id)
    expect(new Set(sent).size).toBe(2)
    expect(m.filter((x) => x.role === "tool").map((x) => [x.tool_call_id, x.content])).toEqual([[sent[0], "r1"], [sent[1], "r2"]])
  })

  test("system notes mid-history are kept as user text; user messages after the last query survive flatten", () => {
    const msgs: Msg[] = [
      { role: "system", content: "ignored" },
      { role: "user", content: "q" },
      { role: "assistant", content: "hi" },
      { role: "system", content: "compacted" },
      { role: "user", content: "more" },
    ]
    const m = toOpenAIMessages(msgs, "S", { key: "k" }).messages
    expect(roles(m)).toEqual(["system", "user", "assistant", "user"])
    expect(m[3]!.content).toBe("[note] compacted\n\nmore")
    const flat = flattenCurrentTurn([
      { role: "user", content: "q" },
      { role: "assistant", content: "", toolCalls: [call("a")] },
      { role: "tool", content: "r", toolCallId: "a" },
      { role: "system", content: "n" },
      { role: "user", content: "<tool_response>extra</tool_response>" },
    ])
    expect(flat.map((x) => x.content).slice(2)).toEqual(["[note] n", "<tool_response>extra</tool_response>"])
    expect(flat[1]!.content).toContain("[tool call t {}]")
  })

  test("property: random histories always translate to an acceptable request", () => {
    let seed = 12345
    const rnd = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32)
    const pick = (k: number) => Math.floor(rnd() * k)
    // Task 47: imágenes en resultados y en mensajes del usuario (una de ellas ya borrada: "[image missing: …]")
    const dir = tempDir()
    const png = (w: number) => {
      const b = new Uint8Array(32)
      b.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52])
      new DataView(b.buffer).setUint32(16, w)
      new DataView(b.buffer).setUint32(20, 1)
      return b
    }
    const pics: ImageRef[] = [1, 2, 3, 4].map((w) => storeImage(png(w), dir))
    unlinkSync(pics[3]!.path)
    const someParts = (): { parts?: ContentPart[] } => (pick(3) === 0 ? { parts: Array.from({ length: 1 + pick(2) }, () => ({ type: "image" as const, ref: pics[pick(4)]! })) } : {})
    for (let iter = 0; iter < 300; iter++) {
      const msgs: Msg[] = [{ role: "system", content: "s" }]
      const pool = ["a", "b", "c", "d"] // pocos ids: se repiten entre turnos
      for (let j = 0, len = 1 + pick(10); j < len; j++) {
        const r = pick(10)
        if (r < 3) msgs.push({ role: "user", content: `u${j}`, ...someParts() })
        else if (r < 6) {
          const calls = Array.from({ length: pick(4) }, () => ({ id: pool[pick(4)]!, name: "t", arguments: {} }))
          msgs.push({ role: "assistant", content: pick(2) ? `t${j}` : "", reasoning: pick(2) ? "r" : "", toolCalls: calls })
        } else if (r < 9) msgs.push({ role: "tool", content: `r${j}`, toolCallId: pool[pick(4)]!, ...someParts() })
        else msgs.push({ role: "system", content: `n${j}` })
      }
      for (const [flatten, vision] of [
        [false, false],
        [true, false],
        [false, true],
        [true, true],
      ] as const) {
        const m = toOpenAIMessages(msgs, "S", { key: "k", flatten, vision, idFormat: pick(2) ? (x) => `i${x}` : undefined }).messages
        const arrays = m.filter((x) => Array.isArray(x.content))
        if (!vision) expect(arrays.length).toBe(0)
        for (const x of arrays) {
          expect(x.role).toBe("user")
          for (const p of x.content as { type: string; image_url?: { url: string } }[]) if (p.type === "image_url") expect(p.image_url!.url.startsWith("data:image/png;base64,")).toBe(true)
        }
        if (!flatten) {
          // cada imagen va en línea (o dice que falta) solo si es de los dos últimos pasos; las demás, con su ruta en el texto
          const inl = vision ? inlineImageIndices(msgs) : new Set<number>()
          const want = msgs.reduce((n, x, i) => n + (inl.has(i) && "parts" in x ? (x.parts?.length ?? 0) : 0), 0)
          const got = arrays.flatMap((x) => x.content as { type: string; text?: string }[]).filter((p) => p.type === "image_url" || p.text?.startsWith("[image missing: ")).length
          expect(got).toBe(want)
          const text = JSON.stringify(m)
          msgs.forEach((x, i) => {
            if (!inl.has(i) && "parts" in x) for (const p of x.parts ?? []) if (p.type === "image") expect(text).toContain(p.ref.path)
          })
        }
        const sent = new Set<string>()
        for (let i = 0; i < m.length; i++) {
          const x = m[i]!
          if (x.role === "assistant") {
            const cs = (x.tool_calls ?? []) as { id: string }[]
            expect(cs.length > 0 || (typeof x.content === "string" && x.content !== "")).toBe(true)
            let k = i + 1
            const got: string[] = []
            while (m[k]?.role === "tool") got.push(m[k++]!.tool_call_id!)
            expect(got.slice().sort()).toEqual(cs.map((c) => c.id).sort())
            for (const c of cs) {
              expect(sent.has(c.id)).toBe(false)
              sent.add(c.id)
            }
          } else if (x.role === "tool") {
            expect(m[i - 1]!.role === "assistant" || m[i - 1]!.role === "tool").toBe(true)
          }
          if (x.role === "user") expect(m[i - 1]!.role).not.toBe("user")
        }
      }
    }
  })
})

const servers: FakeServer[] = []
afterEach(() => {
  for (const s of servers.splice(0)) s.stop()
})

describe("Gemini filler signature for foreign calls of the current turn (spec §4.4, Task 34)", () => {
  const FILLER = "skip_thought_signature_validator"
  const LITE = "gemini:gemini-3.5-flash-lite"
  const sig = (s: string) => ({ google: { thought_signature: s } })
  // un turno anterior con una llamada ajena (Groq) y el turno en curso con llamadas de Groq (dos en paralelo), de otro
  // modelo de Gemini (sus extras no son de este modelo) y del mismo flash-lite (su firma real)
  const msgs: Msg[] = [
    { role: "user", content: "first question" },
    { role: "assistant", content: "", toolCalls: [{ id: "a1", name: "read_file", arguments: { path: "a" } }], origin: { provider: "groq", model: "qwen/qwen3.8-27b" } },
    { role: "tool", content: "A", toolCallId: "a1" },
    { role: "assistant", content: "It says A." },
    { role: "user", content: "second question" },
    { role: "assistant", content: "", toolCalls: [{ id: "c1", name: "read_file", arguments: { path: "b" } }, { id: "c2", name: "read_file", arguments: { path: "c" } }], origin: { provider: "groq", model: "qwen/qwen3.8-27b" } },
    { role: "tool", content: "B", toolCallId: "c1" },
    { role: "tool", content: "C", toolCallId: "c2" },
    { role: "assistant", content: "", toolCalls: [{ id: "h1", name: "glob", arguments: { pattern: "*" } }], origin: { provider: "gemini", model: "gemini-4-hydrogen" }, extras: { key: "gemini:gemini-4-hydrogen", data: { calls: { h1: { extra_content: sig("HYDROGEN") } } } } },
    { role: "tool", content: "x", toolCallId: "h1" },
    { role: "assistant", content: "", toolCalls: [{ id: "g1", name: "glob", arguments: { pattern: "**" } }], origin: { provider: "gemini", model: "gemini-3.5-flash-lite" }, extras: { key: LITE, data: { calls: { g1: { extra_content: sig("REAL") } } } } },
    { role: "tool", content: "y", toolCallId: "g1" },
  ]
  const callsOf = (m: OpenAIMessage[]) => m.flatMap((x) => (x.tool_calls ?? []).map((c) => ({ id: c.id, extra: c.extra_content })))

  test("with fillerSignature: calls of the current turn without extras of this model carry the filler instead of flattening; their own keep the real one; earlier turns as before", () => {
    const m = toOpenAIMessages(msgs, "S", { key: LITE, fillerSignature: FILLER }).messages
    // sin aplanar: los mismos mensajes que sin la firma
    expect(m.map((x) => x.role)).toEqual(toOpenAIMessages(msgs, "S", { key: LITE }).messages.map((x) => x.role))
    expect(callsOf(m)).toEqual([
      { id: "a1", extra: undefined },
      { id: "c1", extra: sig(FILLER) },
      { id: "c2", extra: sig(FILLER) },
      { id: "h1", extra: sig(FILLER) },
      { id: "g1", extra: sig("REAL") },
    ])
  })

  test("flatten still applies: the flattened turn has no calls to sign", () => {
    const m = toOpenAIMessages(msgs, "S", { key: LITE, fillerSignature: FILLER, flatten: true }).messages
    expect(callsOf(m)).toEqual([{ id: "a1", extra: undefined }])
  })

  test("without fillerSignature (every other provider) no foreign call gets extra_content", () => {
    for (const key of [LITE, "nvidia:x", "openrouter:x:free", "groq:qwen/qwen3.8-27b"]) {
      const calls = callsOf(toOpenAIMessages(msgs, "S", { key }).messages)
      expect(calls.filter((c) => c.id !== "g1" || key !== LITE).every((c) => c.extra === undefined)).toBe(true)
    }
  })

  test("only the Gemini profile has a filler signature, and only its requests carry it", async () => {
    expect(geminiProfile.fillerSignature).toBe(FILLER)
    const custom = customProfile("mi-gateway", { kind: "openai-compatible", baseUrl: "http://127.0.0.1:1/v1", keyEnv: "K", models: ["m"] })
    const others = [openrouterProfile, nvidiaProfile, groqProfile, cloudflareProfile("acct"), custom]
    for (const p of others) expect(p.fillerSignature).toBeUndefined()
    const egress = createEgress({ level: () => "any", consent: async () => true, secretValues: () => [], webInLocal: false })
    const sent = async (profile: typeof geminiProfile, model: string) => {
      const server = startFakeOpenAI([{ kind: "sse", events: [chunk({ content: "ok" }, "stop"), DONE] }])
      servers.push(server)
      const p = new OpenAICompatProvider({ profile, key: "x".repeat(20), egress, level: () => "any", baseUrl: server.url })
      await p.generate({ conv: { messages: [{ role: "system", content: "" }, ...msgs] }, model, tools: [], maxTokens: 64, think: false, class: "fast", system: "S" }, () => {}, new AbortController().signal)
      return JSON.stringify(server.requests[0]!.body.messages)
    }
    // las tres llamadas ajenas del turno en curso (c1, c2, h1); g1 lleva la suya
    const gem = await sent(geminiProfile, "gemini-3.5-flash-lite")
    expect(gem.split(FILLER).length - 1).toBe(3)
    expect(gem).toContain('"thought_signature":"REAL"')
    for (const p of others) expect(await sent(p, "m")).not.toContain("extra_content")
  })
})
