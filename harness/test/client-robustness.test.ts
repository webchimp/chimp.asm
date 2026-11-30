import { afterEach, describe, expect, test } from "bun:test"
import { join } from "node:path"
import { EngineClient, EngineCrashed, EngineError, EngineProtocolError } from "../src/engine/client"
import { startFake } from "./helpers"

const GREEDY = { max: 0, temp: 0, topP: 1, seed: 1, stop: [] as number[] }
let open: EngineClient[] = []
/** Motor falso; con `prime` alimenta un prompt (sin logits el GEN responde ERR STATE). */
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

describe("EngineClient robustness", () => {
  test("a throwing onToken rejects the GEN with that error, stops generation and the client keeps serving", async () => {
    const c = await start({ responses: ["abcdef".repeat(50), "zz"], tokDelayMs: 2 })
    let calls = 0
    const r = await Promise.race([
      c
        .gen(GREEDY, () => {
          calls++
          throw new Error("boom en UI")
        })
        .then(
          () => "resolved",
          (e) => (e as Error).message,
        ),
      Bun.sleep(3000).then(() => "HANG"),
    ])
    expect(r).toBe("boom en UI")
    expect(calls).toBe(1) // tras el primer error ya no se llama al callback
    expect(c.alive).toBe(true)
    const info = await c.info()
    expect(Number(info.pos)).toBe(c.pos) // pos consistente con la caché del motor
    const r2 = await c.gen(GREEDY)
    expect(r2.text).toBe("zz<|im_end|>")
  })

  test("a throwing onToken on the flush delivery also rejects (no hang)", async () => {
    const c = await start({ responses: ["a😀"] })
    const e = await c
      .gen({ ...GREEDY, max: 3 }, (t) => {
        if (t.flush) throw new Error("flush boom")
      })
      .catch((x) => x)
    expect((e as Error).message).toBe("flush boom")
    expect(await c.info()).toBeDefined()
  })

  test("final decoder flush bytes reach onToken so pieces.join() equals text", async () => {
    const c = await start({ responses: ["a😀"] })
    const pieces: string[] = []
    const r = await c.gen({ ...GREEDY, max: 3 }, (t) => pieces.push(t.text))
    expect(pieces.join("")).toBe(r.text)
  })

  test("an engine dying during a 4 MiB FEED rejects with EngineCrashed, without unhandled rejections", async () => {
    const unhandled: unknown[] = []
    const h = (e: unknown) => unhandled.push(e)
    process.on("unhandledRejection", h)
    try {
      const c = await EngineClient.start({ command: ["bash", "-c", "echo 'READY ctx=8 vocab=1 threads=1'; sleep 0.2; exit 4"] })
      const e = await Promise.race([c.feed("x".repeat(4 * 1024 * 1024)).catch((x) => x), Bun.sleep(5000).then(() => "HANG")])
      expect(e).toBeInstanceOf(EngineCrashed)
      expect(c.alive).toBe(false)
      expect(await c.info().catch((x) => x)).toBeInstanceOf(EngineCrashed)
      await c.quit() // no lanza
      await Bun.sleep(300)
      expect(unhandled).toEqual([])
    } finally {
      process.off("unhandledRejection", h)
    }
  })

  test("the epipe repro script exits 0 and prints no unhandled rejection", async () => {
    const p = Bun.spawn([process.execPath, join(import.meta.dir, "epipe-repro.ts")], { stdout: "pipe", stderr: "pipe" })
    const [out, code] = await Promise.all([new Response(p.stdout).text(), p.exited])
    expect(out).not.toContain("unhandledRejection")
    expect(out).not.toContain("uncaughtException")
    expect(out).toContain("feed -> EngineCrashed")
    expect(code).toBe(0)
  })

  test("start() of a missing command rejects (async) instead of throwing", async () => {
    let threwSync = false
    let p: Promise<EngineClient> | undefined
    try {
      p = EngineClient.start({ command: ["/no/existe/asm-moe"] })
    } catch {
      threwSync = true
    }
    expect(threwSync).toBe(false)
    expect(await p!.then(() => "ok", () => "rejected")).toBe("rejected")
  })

  test("start() timeoutMs and AbortSignal kill the process and reject", async () => {
    const t0 = Date.now()
    const e1 = await EngineClient.start({ command: ["bash", "-c", "sleep 30"], timeoutMs: 150 }).catch((x) => x)
    expect(e1).toBeInstanceOf(EngineCrashed)
    expect((e1 as Error).message).toContain("not ready")
    const ac = new AbortController()
    setTimeout(() => ac.abort(), 100)
    const e2 = await EngineClient.start({ command: ["bash", "-c", "sleep 30"], signal: ac.signal }).catch((x) => x)
    expect(e2).toBeInstanceOf(EngineCrashed)
    expect((e2 as Error).message).toContain("aborted")
    const e3 = await EngineClient.start({ command: ["bash", "-c", "sleep 30"], signal: AbortSignal.abort() }).catch((x) => x)
    expect(e3).toBeInstanceOf(EngineCrashed)
    expect(Date.now() - t0).toBeLessThan(5000)
  })

  test("READY without ctx or vocab is a protocol error", async () => {
    const e = await EngineClient.start({ command: ["bash", "-c", "echo 'READY threads=1'; sleep 5"] }).catch((x) => x)
    expect(e).toBeInstanceOf(EngineProtocolError)
    const e2 = await EngineClient.start({ command: ["bash", "-c", "echo 'READY ctx=8 threads=1'; sleep 5"] }).catch((x) => x)
    expect(e2).toBeInstanceOf(EngineProtocolError)
  })

  test("an event with no command in flight is a fatal desync", async () => {
    const c = await EngineClient.start({
      command: ["bash", "-c", "echo 'READY ctx=8 vocab=1 threads=1'; sleep 0.1; echo 'FED 1 1'; sleep 5"],
    })
    const crashed: EngineCrashed[] = []
    c.onCrash((e) => crashed.push(e))
    for (let i = 0; i < 100 && c.alive; i++) await Bun.sleep(20)
    expect(c.alive).toBe(false)
    expect(crashed[0]).toBeInstanceOf(EngineProtocolError)
    expect((crashed[0] as Error).message).toContain("no command in flight")
  })

  test("a throwing onCrash listener does not break the others", async () => {
    const c = await start({ responses: ["abcdef"], crashOnGen: 1 })
    let second = false
    c.onCrash(() => {
      throw new Error("listener roto")
    })
    c.onCrash(() => (second = true))
    await c.gen(GREEDY).catch(() => {})
    expect(second).toBe(true)
  })

  test("FEED + interrupt() -> EngineError INT and pos unchanged", async () => {
    const c = await start({ feedDelayMs: 5 }, false)
    await c.feed("ab")
    const before = c.pos
    const p = c.feed("y".repeat(2000))
    expect(c.interrupt()).toBe(true) // el comando aún no salía: queda pendiente y se manda al ir en camino
    const e = await p.catch((x) => x)
    expect(e).toBeInstanceOf(EngineError)
    expect((e as EngineError).code).toBe("INT")
    expect(c.pos).toBe(before)
    expect(Number((await c.info()).pos)).toBe(before)
  })

  test("interrupt() right after gen() (before the command is written) still interrupts it", async () => {
    const c = await start({ responses: ["x".repeat(400)], tokDelayMs: 5 })
    const p = c.gen(GREEDY)
    expect(c.interrupt()).toBe(true)
    const r = await p
    expect(r.reason).toBe("int")
    expect(r.tokens).toBeLessThan(400)
    expect(c.interrupt()).toBe(false)
  })

  test("interrupt() with nothing to interrupt returns false", async () => {
    const c = await start({})
    expect(c.interrupt()).toBe(false)
    const p = c.tokenize("x")
    expect(c.interrupt()).toBe(false)
    await p
  })

  test("ERR STATE: GEN before FEED, after RESET and after a backward TRUNC", async () => {
    const c = await start({ responses: ["a", "b", "c", "d"] }, false)
    const state = async () => (await c.gen(GREEDY).catch((x) => x)) as EngineError
    let e = await state()
    expect(e).toBeInstanceOf(EngineError)
    expect(e.code).toBe("STATE")
    await c.feed("hello")
    expect((await c.gen(GREEDY)).text).toBe("a<|im_end|>") // el ERR STATE no consumió el guion
    await c.reset()
    expect((await state()).code).toBe("STATE")
    await c.feed("hello")
    await c.trunc(2)
    expect((await state()).code).toBe("STATE")
    await c.feed("more")
    expect((await c.gen(GREEDY)).reason).toBe("eos")
    await c.trunc(c.pos) // TRUNC a la misma posición no quita los logits
    expect((await c.gen(GREEDY)).reason).toBe("eos")
  })

  test("ERR ARG for TRUNC past pos", async () => {
    const c = await start({}, false)
    const e = await c.trunc(5).catch((x) => x)
    expect(e).toBeInstanceOf(EngineError)
    expect((e as EngineError).code).toBe("ARG")
  })

  test("ERR BIG for payloads over 1 MiB (read and dropped), FEED and TOKENIZE", async () => {
    const c = await start({}, false)
    const big = "z".repeat(1048576 + 1)
    const e1 = await c.feed(big).catch((x) => x)
    expect((e1 as EngineError).code).toBe("BIG")
    expect((e1 as EngineError).args).toEqual(["1048576"])
    const e2 = await c.tokenize(big).catch((x) => x)
    expect((e2 as EngineError).code).toBe("BIG")
    expect(await c.info()).toEqual({ pos: "0", ctx: "4096", vocab: "151936", threads: "1", gen: "0" }) // sigue sincronizado
  })

  test("stderr tail before READY is complete even under load (50 in parallel)", async () => {
    const runs = await Promise.all(
      Array.from({ length: 50 }, () =>
        EngineClient.start({ command: ["bash", "-c", "echo 'no existe el modelo' >&2; exit 2"] }).catch((x) => x as EngineCrashed),
      ),
    )
    for (const e of runs) expect((e as EngineCrashed).stderrTail).toEqual(["no existe el modelo"])
  })

  test("a late SIGINT after END does not interrupt the next GEN", async () => {
    for (let k = 0; k < 10; k++) {
      const c = await start({ responses: ["ab", "cdefghij"], tokDelayMs: 1 })
      await c.gen(GREEDY, (t) => {
        if (t.id === 151645) c.interrupt()
      })
      expect((await c.gen(GREEDY)).reason).toBe("eos")
      await c.quit()
    }
  })
})
