import { afterEach, describe, expect, test } from "bun:test"
import { createEgress } from "../src/net/egress"
import { OpenAICompatProvider } from "../src/providers/openai-compat"
import { groqProfile } from "../src/providers/profiles/groq"
import { nvidiaProfile } from "../src/providers/profiles/nvidia"
import type { ProviderProfile } from "../src/providers/profiles/types"
import { ProviderError, type GenRequest } from "../src/providers/types"
import { chunk, DONE, startFakeOpenAI, type FakeServer } from "./fixtures/fake-openai"

let server: FakeServer | null = null
afterEach(() => server?.stop())
const mk = (profile: ProviderProfile, steps: Parameters<typeof startFakeOpenAI>[0], level: "no-train" | "any" = "any") => {
  server = startFakeOpenAI(steps)
  const egress = createEgress({ level: () => level, consent: async () => true, secretValues: () => [], webInLocal: false })
  return new OpenAICompatProvider({ profile, key: "x".repeat(20), egress, level: () => level, baseUrl: server.url })
}
const tools = [{ name: "read_file", description: "r", parameters: { type: "object" as const, properties: {} } }]
const req = (model: string, o: Partial<GenRequest> = {}): GenRequest => ({ conv: { messages: [{ role: "system", content: "" }, { role: "user", content: "hi" }] }, model, tools, maxTokens: 4096, think: true, class: "heavy", system: "S", ...o })
const errKind = async (p: OpenAICompatProvider, model: string) => {
  try {
    await p.generate(req(model), () => {}, new AbortController().signal)
  } catch (e) {
    return (e as ProviderError).cls.kind
  }
  return "none"
}

describe("nvidia profile", () => {
  test("no penalties, reasoning_content kept for the next turn, trains", async () => {
    const p = mk(nvidiaProfile, [{ kind: "sse", events: [chunk({ reasoning_content: "k" }), chunk({ content: "ok" }, "stop"), DONE] }])
    const r = await p.generate(req("moonshotai/kimi-k3.1-pro", { think: false }), () => {}, new AbortController().signal)
    const body = server!.requests[0]!.body
    expect(body.presence_penalty).toBeUndefined()
    expect(body.frequency_penalty).toBeUndefined()
    expect(r.msg.extras).toMatchObject({ data: { message: { reasoning_content: "k" } } })
    expect(nvidiaProfile.dataPolicy("x", "any")).toBe("trains")
  })
  test("a 403 or 404 on first use means no free access to that model", async () => {
    expect(await errKind(mk(nvidiaProfile, [{ kind: "json", status: 403, body: { detail: "Function not found for account" } }]), "z-ai/glm-5.3-flash")).toBe("catalog")
  })
})

describe("groq profile", () => {
  test("reasoning_format parsed/hidden, no parallel calls on gpt-oss, no-train", async () => {
    const p = mk(groqProfile, [{ kind: "sse", events: [chunk({ content: "ok" }, "stop"), DONE] }, { kind: "sse", events: [chunk({ content: "ok" }, "stop"), DONE] }], "no-train")
    await p.generate(req("openai/gpt-oss-120b"), () => {}, new AbortController().signal)
    await p.generate(req("qwen/qwen3.8-27b", { think: false }), () => {}, new AbortController().signal)
    expect(server!.requests[0]!.body).toMatchObject({ reasoning_format: "parsed", parallel_tool_calls: false })
    expect(server!.requests[1]!.body.reasoning_format).toBe("hidden")
    expect(server!.requests[1]!.body.parallel_tool_calls).toBeUndefined()
    expect(groqProfile.dataPolicy("x", "no-train")).toBe("no-train")
    expect(groqProfile.limits.tpmPerRequest).toBe(8000)
  })
  test("413 TPM is a size error, 400 tool_use_failed a tool-call error, 498 transient", async () => {
    expect(await errKind(mk(groqProfile, [{ kind: "json", status: 413, body: { error: { message: "Request too large for model in organization on tokens per minute (TPM): Limit 8000" } } }]), "m")).toBe("size")
    expect(await errKind(mk(groqProfile, [{ kind: "json", status: 400, body: { error: { message: "Failed to call a function", code: "tool_use_failed" } } }]), "m")).toBe("tool-call")
    expect(await errKind(mk(groqProfile, [{ kind: "json", status: 498, body: "flex tier capacity exceeded" }]), "m")).toBe("transient")
  })
})
