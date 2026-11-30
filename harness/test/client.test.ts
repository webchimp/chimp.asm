import { afterEach, describe, expect, test } from "bun:test"
import { EngineClient, EngineCrashed, EngineError, EngineProtocolError } from "../src/engine/client"
import { fakeCommand, startFake } from "./helpers"

const GREEDY = { max: 0, temp: 0, topP: 1, seed: 1, stop: [] as number[] }
let open: EngineClient[] = []
/** Arranca el motor falso y alimenta un prompt: sin logits el GEN responde ERR STATE. */
async function start(o: Parameters<typeof startFake>[0] = {}, prime = true) {
  const c = await startFake(o)
  open.push(c)
  if (prime) await c.feed("hi")
  return c
}
afterEach(async () => {
  for (const c of open) await c.quit()
  open = []
})

describe("EngineClient with the fake engine", () => {
  test("READY, FEED, TOKENIZE, INFO", async () => {
    const c = await start({ ctx: 512 }, false)
    expect(c.ready.ctx).toBe(512)
    expect(c.ready.vocab).toBe(151936)
    const fed = await c.feed("<|im_start|>user\nhi<|im_end|>\n")
    expect(fed).toEqual({ tokens: 1 + 5 + 2 + 1 + 1, pos: 10 })
    expect(c.pos).toBe(10)
    expect(await c.tokenize("<think>")).toEqual([151667])
    expect(await c.info()).toEqual({ pos: "10", ctx: "512", vocab: "151936", threads: "1", gen: "0" })
  })

  test("GEN streams tokens, assembles UTF-8 and reports END", async () => {
    const c = await start({ responses: ["añ 😀"] })
    for (const id of [151645]) c.specialText.set(id, "<|im_end|>")
    const pieces: string[] = []
    const r = await c.gen(GREEDY, (t) => pieces.push(t.text))
    expect(r.reason).toBe("eos")
    expect(r.text).toBe("añ 😀<|im_end|>")
    expect(r.ids.at(-1)).toBe(151645)
    expect(r.tokens).toBe(r.ids.length)
    expect(pieces.join("")).toBe(r.text)
    expect(c.pos).toBe(r.pos)
  })

  test("GEN max gives END limit", async () => {
    const c = await start({ responses: ["abcdef"] })
    const r = await c.gen({ ...GREEDY, max: 3 })
    expect(r.reason).toBe("limit")
    expect(r.text).toBe("abc")
  })

  test("TRUNC, RESET and DUMP", async () => {
    const c = await start({ responses: ["xyz"] }, false)
    await c.feed("hello ")
    await c.gen(GREEDY)
    expect(await c.dump()).toBe("hello xyz<|im_end|>")
    expect(await c.trunc(6)).toBe(6)
    expect(await c.dump()).toBe("hello ")
    expect(await c.reset()).toBe(0)
    expect(c.pos).toBe(0)
  })

  test("ERR CTX rejects with EngineError and processes nothing", async () => {
    const c = await start({ ctx: 8 }, false)
    const e = await c.feed("0123456789").catch((x) => x)
    expect(e).toBeInstanceOf(EngineError)
    expect((e as EngineError).code).toBe("CTX")
    expect((e as EngineError).args).toEqual(["10", "8"])
    expect(await c.info()).toEqual({ pos: "0", ctx: "8", vocab: "151936", threads: "1", gen: "0" })
  })

  test("interrupt() sends SIGINT and GEN ends with reason int", async () => {
    const c = await start({ responses: ["x".repeat(500)], tokDelayMs: 5 })
    let n = 0
    const p = c.gen(GREEDY, () => {
      if (++n === 3) expect(c.interrupt()).toBe(true)
    })
    const r = await p
    expect(r.reason).toBe("int")
    expect(r.tokens).toBeLessThan(500)
    expect(c.interrupt()).toBe(false)
  })

  test("commands are serialized", async () => {
    const c = await start({ responses: ["ab", "cd"] })
    const [a, b, t] = await Promise.all([c.gen(GREEDY), c.gen(GREEDY), c.tokenize("x")])
    expect(a.text).toBe("ab<|im_end|>")
    expect(b.text).toBe("cd<|im_end|>")
    expect(t).toEqual([120])
  })

  test("a crash rejects the pending command and notifies onCrash", async () => {
    const c = await start({ responses: ["abcdef"], crashOnGen: 1 })
    let crashed: EngineCrashed | null = null
    c.onCrash((e) => (crashed = e))
    const e = await c.gen(GREEDY).catch((x) => x)
    expect(e).toBeInstanceOf(EngineCrashed)
    expect((e as EngineCrashed).exitCode).toBe(3)
    expect(crashed).not.toBeNull()
    expect(c.alive).toBe(false)
    expect(await c.info().catch((x) => x)).toBeInstanceOf(EngineCrashed)
    // los comandos pedidos después de la caída reciben el mismo error (con el código), no "code ?"
    expect(((await c.info().catch((x) => x)) as Error).message).toBe((e as Error).message)
    expect((e as Error).message).toStartWith("engine exited (code 3)")
  })

  test("an engine killed by a signal is reported with the signal name", async () => {
    const c = await start({ responses: ["abc"] })
    let crashed: EngineCrashed | null = null
    c.onCrash((e) => (crashed = e))
    ;(c as unknown as { proc: { kill(s: string): void } }).proc.kill("SIGKILL")
    for (let i = 0; i < 200 && crashed === null; i++) await Bun.sleep(10)
    expect(crashed!.message).toBe("engine exited (signal SIGKILL)")
    expect(crashed!.signal).toBe("SIGKILL")
    const later = (await c.feed("x").catch((x) => x)) as EngineCrashed
    expect(later.message).toBe("engine exited (signal SIGKILL)")
    expect(new EngineCrashed(null, []).message).toBe("engine exited")
  })

  test("start() rejects if the process dies before READY, with the stderr tail", async () => {
    const e = await EngineClient.start({ command: ["bash", "-c", "echo 'no existe el modelo' >&2; exit 2"] }).catch((x) => x)
    expect(e).toBeInstanceOf(EngineCrashed)
    expect((e as EngineCrashed).exitCode).toBe(2)
    expect((e as EngineCrashed).stderrTail).toEqual(["no existe el modelo"])
  })

  test("stderr lines before READY reach onStderr", async () => {
    const lines: string[] = []
    const c = await EngineClient.start({ command: fakeCommand({ loadMs: 40 }), onStderr: (l) => lines.push(l) })
    open.push(c)
    for (let i = 0; i < 100 && lines.length < 4; i++) await Bun.sleep(20) // stderr y stdout son tuberías distintas: sondear
    expect(lines).toEqual(["precarga 25%", "precarga 50%", "precarga 75%", "precarga 100%"])
  })

  test("a malformed protocol line is fatal: pending and later commands reject, onCrash fires", async () => {
    const c = await start({ responses: ["abc"], badLineOnGen: true })
    const crashed: EngineCrashed[] = []
    c.onCrash((e) => crashed.push(e))
    const e = await c.gen(GREEDY).catch((x) => x)
    expect(e).toBeInstanceOf(EngineProtocolError)
    expect(e).toBeInstanceOf(EngineCrashed)
    expect((e as EngineProtocolError).line).toContain("END")
    expect((e as Error).message).toContain("protocol")
    expect(crashed).toEqual([e as EngineCrashed])
    expect(c.alive).toBe(false)
    expect(await c.info().catch((x) => x)).toBeInstanceOf(EngineProtocolError)
  })

  test("start() rejects with EngineProtocolError if the first line is malformed", async () => {
    const e = await EngineClient.start({ command: ["bash", "-c", "echo 'READY ctx=abc'; sleep 5"] }).catch((x) => x)
    expect(e).toBeInstanceOf(EngineProtocolError)
  })
})
