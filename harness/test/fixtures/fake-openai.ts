// Servidor compatible con OpenAI para las pruebas (spec SP5 §17): Bun.serve en 127.0.0.1, un guion por petición POST de
// chat/completions; GET /models y /key devuelven lo que se le pase. Reproduce los quirks de la investigación: comentarios
// ":", usage en el último chunk, llamadas con y sin index, UTF-8 partido, errores como evento SSE, 429/413/400/401/402/404/5xx,
// cortes de conexión y cuelgues. `keepAliveMs`: tras los eventos no cierra; manda `: keepalive` cada tantos ms (un modelo que
// se quedó pensando detrás de una pasarela, SP7) hasta que el cliente cierra.
export type FakeStep =
  | { kind: "sse"; events?: (string | object)[]; raw?: Uint8Array[]; status?: number; headers?: Record<string, string>; delayMs?: number; cutAfter?: number; hangAfter?: boolean; keepAliveMs?: number }
  | { kind: "json"; status: number; body: unknown; headers?: Record<string, string> }
  | { kind: "hang" }

export interface FakeServer {
  url: string
  host: string
  requests: { method: string; path: string; headers: Record<string, string>; body: any }[]
  stop(): void
}

export const DONE = "data: [DONE]\n\n"
export const chunk = (delta: object, finish: string | null = null, extra: object = {}) => ({ id: "c", object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason: finish }], ...extra })
export const usageChunk = (prompt: number, completion: number) => ({ id: "c", object: "chat.completion.chunk", choices: [], usage: { prompt_tokens: prompt, completion_tokens: completion, total_tokens: prompt + completion } })

export function startFakeOpenAI(steps: FakeStep[] | ((n: number, body: any) => FakeStep), o: { models?: unknown; key?: unknown } = {}): FakeServer {
  const requests: FakeServer["requests"] = []
  let n = 0
  const enc = new TextEncoder()
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url)
      const body = req.method === "POST" ? await req.json().catch(() => null) : null
      requests.push({ method: req.method, path: url.pathname, headers: Object.fromEntries(req.headers), body })
      if (req.method === "GET" && url.pathname.endsWith("/models")) return Response.json(o.models ?? { data: [] })
      if (req.method === "GET" && url.pathname.endsWith("/key")) return Response.json(o.key ?? { data: {} })
      const step = typeof steps === "function" ? steps(n++, body) : steps[n++]
      if (!step) return new Response("no more steps", { status: 500 })
      if (step.kind === "json")
        return new Response(typeof step.body === "string" ? step.body : JSON.stringify(step.body), { status: step.status, headers: { "content-type": "application/json", ...step.headers } })
      if (step.kind === "hang") return new Promise<Response>(() => {})
      const parts = step.raw ?? (step.events ?? []).map((e) => enc.encode(typeof e === "string" ? e : `data: ${JSON.stringify(e)}\n\n`))
      let cancelled = false
      const stream = new ReadableStream<Uint8Array>({
        async start(ctrl) {
          for (let i = 0; i < parts.length; i++) {
            if (cancelled) return
            if (step.cutAfter !== undefined && i >= step.cutAfter) {
              ctrl.error(new Error("connection cut"))
              return
            }
            try {
              ctrl.enqueue(parts[i]!)
            } catch {
              return // el cliente cerró la conexión
            }
            if (step.delayMs) await Bun.sleep(step.delayMs)
          }
          if (step.keepAliveMs !== undefined) {
            while (!cancelled) {
              await Bun.sleep(step.keepAliveMs)
              if (cancelled) return
              try {
                ctrl.enqueue(enc.encode(": keepalive\n\n"))
              } catch {
                return // el cliente cerró la conexión
              }
            }
            return
          }
          if (step.hangAfter || cancelled) return
          try {
            ctrl.close()
          } catch {}
        },
        cancel() {
          cancelled = true
        },
      })
      return new Response(stream, { status: step.status ?? 200, headers: { "content-type": "text/event-stream", ...step.headers } })
    },
  })
  return { url: `http://127.0.0.1:${server.port}/v1`, host: `127.0.0.1:${server.port}`, requests, stop: () => server.stop(true) }
}
