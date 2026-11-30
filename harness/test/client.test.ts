import { afterEach, describe, expect, test } from "bun:test"
import { statSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { EngineClient, EngineCrashed, EngineError, EngineProtocolError } from "../src/engine/client"
import { fnv1a64, idsHash } from "../src/engine/fnv"
import { fakeCommand, startFake, tempDir } from "./helpers"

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

describe("SAVE / LOAD (fake engine)", () => {
  test("FNV-1a 64 vectors", () => {
    expect(fnv1a64(new Uint8Array())).toBe(0xcbf29ce484222325n)
    expect(fnv1a64(new TextEncoder().encode("a"))).toBe(0xaf63dc4c8601ec8cn)
    expect(idsHash([0x61])).toBe(fnv1a64(new Uint8Array([0x61, 0, 0, 0])))
  })

  test("round trip, hash, INFO fields and errors", async () => {
    const dir = tempDir()
    const p = join(dir, "p.kvc")
    const a = await startFake({ modelId: "77", ctx: 64 })
    const b = await startFake({ modelId: "77", ctx: 64 })
    const c = await startFake({ modelId: "78", ctx: 64 })
    const small = await startFake({ modelId: "77", ctx: 2 })
    try {
      await a.mfeed("\0<|im_start|>system\nhi\0<|im_end|>\n")
      const n = a.pos
      const ids = await a.dumpIds()
      const s = await a.save(n, p)
      expect(s).toEqual({ count: n, bytes: statSync(p).size, hash: idsHash(ids).toString() })
      expect(statSync(p).mode & 0o777).toBe(0o600)
      expect(await b.load(p)).toEqual({ count: n, hash: s.hash })
      expect(b.pos).toBe(n)
      expect(await b.dumpIds()).toEqual(ids)
      expect(await b.info()).toMatchObject({ pos: String(n), batch: "256", kvfmt: "1", model: "77" })
      const err = (x: Promise<unknown>) => x.then(() => null, (e: EngineError) => [e.code, ...e.args].join(" "))
      expect(await err(c.load(p))).toBe("MODEL")
      expect(await err(c.load(join(dir, "missing.kvc")))).toBe("IO 2")
      expect(await err(c.load(dir))).toBe("IO 21")
      writeFileSync(join(dir, "bad.kvc"), "nope")
      expect(await err(c.load(join(dir, "bad.kvc")))).toBe("FORMAT")
      expect(await err(a.save(0, join(dir, "z.kvc")))).toBe("ARG")
      expect(await err(a.save(n + 1, join(dir, "z.kvc")))).toBe("ARG")
      expect(await err(a.save(n, join(dir, "no", "z.kvc")))).toBe("IO 2")
      expect(await err(small.load(p))).toBe(`CTX ${n} 2`)
    } finally {
      for (const e of [a, b, c, small]) await e.quit()
    }
  })

  test("an engine without --model-id keeps the old INFO and refuses LOAD", async () => {
    const e = await startFake()
    try {
      expect(await e.info()).toEqual({ pos: "0", ctx: "4096", vocab: "151936", threads: "1", gen: "0" })
      await e.feed("hi")
      const p = join(tempDir(), "own.kvc")
      await e.save(e.pos, p)
      const r = await e.load(p).then(() => null, (x: EngineError) => x.code)
      expect(r).toBe("MODEL")
    } finally {
      await e.quit()
    }
  })

  test("Esc never sends SIGINT to SAVE or LOAD", async () => {
    const dir = tempDir()
    const e = await startFake({ modelId: "1" })
    try {
      await e.mfeed("\0<|im_start|>x\n")
      const pr = e.save(e.pos, join(dir, "q.kvc"))
      expect(e.interrupt()).toBe(false)
      expect((await pr).count).toBe(e.pos)
    } finally {
      await e.quit()
    }
  })
})
