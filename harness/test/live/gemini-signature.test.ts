// Firma de relleno de Gemini (spec SP5 §4.4, Task 34): una conversación cuya llamada y su resultado del turno en curso
// los generó OTRO modelo, mandada al flash-lite de Gemini (a) aplanada (Decisión 8) y (b) sin aplanar, con la firma de
// relleno que Google documenta para historiales ajenos en extra_content.google.thought_signature de la llamada. (a) debe
// responder; de (b) solo se registra si responde o da 400. Solo con CHIMP_LIVE=1 y la llave de Gemini: 2 peticiones.
import { describe, expect, test } from "bun:test"
import type { ToolSpec } from "../../src/agent/template"
import type { Msg } from "../../src/core/conversation"
import { ProviderError, type GenRequest } from "../../src/providers/types"
import { geminiFlashLite, hasProvider, live, liveProvider } from "./common"

/**
 * El valor de https://ai.google.dev/gemini-api/docs/thought-signatures (hoy redirige a
 * aistudio.google.com/docs/thought-signatures.md?generate-content=true), FAQ "How do I transfer history from a different
 * model…", consultado el 2026-12-02: "you can set the following dummy signatures of either
 * "context_engineering_is_the_way_to_go" or "skip_thought_signature_validator" in the thought signature field to skip
 * validation". CHIMP_LIVE_GEMINI_FILLER prueba otro.
 */
const FILLER = process.env.CHIMP_LIVE_GEMINI_FILLER ?? "skip_thought_signature_validator"

const READ_FILE: ToolSpec = {
  name: "read_file",
  description: "Read a text file of the project.",
  parameters: { type: "object", properties: { path: { type: "string", description: "Path of the file" } }, required: ["path"] },
}

/** La pregunta, la llamada de otro modelo (Groq) y su resultado: el turno en curso todavía no tiene respuesta. */
function foreignTurn(extras?: { key: string; data: unknown }): Msg[] {
  return [
    { role: "system", content: "" },
    { role: "user", content: "Read secret-word.txt with read_file and tell me the word." },
    { role: "assistant", content: "", toolCalls: [{ id: "call_f1", name: "read_file", arguments: { path: "secret-word.txt" } }], origin: { provider: "groq", model: "qwen/qwen3.8-27b" }, ...(extras ? { extras } : {}) },
    { role: "tool", content: "pineapple\n", toolCallId: "call_f1", name: "read_file", status: "ok" },
  ]
}

describe.skipIf(!live || !hasProvider("gemini"))("live: Gemini signature for a foreign history", () => {
  test("(a) flattened always answers; (b) the filler signature is recorded (answer or 400)", async () => {
    const p = liveProvider("gemini")
    const model = process.env.CHIMP_LIVE_GEMINI_MODEL ?? geminiFlashLite(await p.refreshModels())
    if (!model) throw new Error("gemini: no flash-lite model in /models")
    const req = (messages: Msg[], flatten: boolean): GenRequest => ({ conv: { messages }, model, tools: [READ_FILE], maxTokens: 256, think: false, class: "fast", system: "You are a coding agent. Use the tools.", ...(flatten ? { flatten: true } : {}) })
    const run = async (r: GenRequest) => {
      const t0 = performance.now()
      try {
        const g = await p.generate(r, () => {}, new AbortController().signal)
        return { ok: true as const, ms: Math.round(performance.now() - t0), finish: g.finish, text: g.msg.content.trim().slice(0, 80) }
      } catch (e) {
        return { ok: false as const, ms: Math.round(performance.now() - t0), status: e instanceof ProviderError ? e.status : undefined, kind: e instanceof ProviderError ? e.cls.kind : "?", error: (e as Error).message.slice(0, 200) }
      }
    }
    const a = await run(req(foreignTurn(), true))
    console.log(`live gemini (a) flattened · model ${model} · ${JSON.stringify(a)}`)
    // (b) la firma de relleno va en la llamada ajena como los extras del mismo "gemini:<modelo>" (así la traducción la
    // pone en extra_content de esa llamada); sin aplanar
    const b = await run(req(foreignTurn({ key: `gemini:${model}`, data: { calls: { call_f1: { extra_content: { google: { thought_signature: FILLER } } } } } }), false))
    console.log(`live gemini (b) filler signature "${FILLER}" · model ${model} · ${JSON.stringify(b)}`)
    // un 402 (proyecto con facturación y sin crédito: no hay capa gratis) no dice nada de la firma: se dice tal cual
    if (!a.ok && a.status === 402) throw new Error(`gemini answered 402 to both (the key's project has no free tier or credit): the signature check could not run`)
    expect(a.ok).toBe(true)
    // (b) solo se registra: responde, o lo rechaza con un 400 (cualquier otra cosa sí es una falla de la prueba)
    if (!b.ok) expect(b.status).toBe(400)
  }, 120_000)
})
