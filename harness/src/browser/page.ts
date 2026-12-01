// Una captura (spec SP5 §13.1, §13.3): viewport, navegación, espera, reporte de texto (título, errores de consola, peticiones
// fallidas, imágenes rotas, desbordamiento horizontal, fuentes sin cargar) y JPEG calidad 85.
//
// Invariantes:
// - Cada captura va en un contexto de navegador nuevo (sin cookies, caché ni almacenamiento de la anterior) que se desecha al
//   terminar, con o sin error.
// - Nivel local (`blockRemote`): toda petición que no sea a loopback se corta en Fetch.requestPaused (failRequest) y se
//   lista en `blockedRemote`; además el contexto usa un proxy muerto (127.0.0.1:9), y Chrome nunca manda loopback a un
//   proxy: lo que la intercepción no viera (un worker, un iframe en otro proceso) tampoco sale. (El spec dice
//   Network.setBlockedURLs; Fetch.requestPaused deja pasar localhost y lista exactamente lo bloqueado: mismo efecto, más
//   preciso.)
// - Otros niveles (`allowRequest`): cada petición de la página pasa por la regla de la herramienta (sin direcciones
//   privadas: la misma comprobación que web_fetch, con su límite conocido de DNS rebinding); las negadas van en
//   `blockedPrivate`. El resto sale directo del navegador, NO por net/egress.ts.
// - Una respuesta a Fetch que falla (la pestaña ya se cerró) nunca queda como rechazo sin atrapar.
// - El modo reducido (Chrome de Windows) no tiene CDP: solo la imagen (PNG) y `reduced: true`.
import { isLoopbackHost } from "../net/url-safety"
import { Browser } from "./launch"

export interface PageReport {
  title: string
  consoleErrors: string[]
  failedRequests: { url: string; status: number | string }[]
  brokenImages: string[]
  overflowX: boolean
  fontsNotLoaded: string[]
  blockedRemote: string[]
  /** Peticiones de la página a direcciones privadas negadas (niveles que no son local). */
  blockedPrivate?: string[]
  /** Modo reducido (Chrome de Windows): sin reporte de consola ni de red. */
  reduced?: boolean
}
export const VIEWPORTS = {
  desktop: { name: "desktop", width: 1440, height: 900, mobile: false },
  mobile: { name: "mobile", width: 390, height: 844, mobile: true },
} as const
export type Viewport = { name: string; width: number; height: number; mobile: boolean }

/** Altura máxima de una captura de página completa y espera extra máxima (spec §13.1). */
export const FULL_PAGE_MAX_PX = 4000
export const WAIT_MAX_MS = 10_000
/** Cuánto se espera el evento load antes de capturar lo que haya. */
const LOAD_TIMEOUT_MS = 15_000
/** Tope de cada lista del reporte (una página con miles de errores no llena el contexto). */
const LIST_MAX = 50
/** Un proxy al que nada responde: en el nivel local, lo que no es loopback no tiene a dónde ir. */
const DEAD_PROXY = "http://127.0.0.1:9"

const REPORT_JS = `(async () => {
  try { await Promise.race([document.fonts.ready, new Promise((r) => setTimeout(r, 2000))]) } catch {}
  const imgs = [...document.images].filter((i) => i.complete && i.naturalWidth === 0 && (i.currentSrc || i.src)).map((i) => i.currentSrc || i.src)
  const fonts = [...document.fonts].filter((f) => f.status === "error" || f.status === "loading").map((f) => String(f.family).replace(/^["']|["']$/g, ""))
  return JSON.stringify({ title: document.title, brokenImages: [...new Set(imgs)], overflowX: document.documentElement.scrollWidth > window.innerWidth, fontsNotLoaded: [...new Set(fonts)] })
})()`

const interrupted = () => new Error("interrupted by the user")

/** `p`, o un error en cuanto `signal` se aborta. */
function abortable<T>(p: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return p
  if (signal.aborted) return Promise.reject(interrupted())
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(interrupted())
    signal.addEventListener("abort", onAbort, { once: true })
    p.then(
      (v) => {
        signal.removeEventListener("abort", onAbort)
        resolve(v)
      },
      (e) => {
        signal.removeEventListener("abort", onAbort)
        reject(e)
      },
    )
  })
}

const cap = <T>(xs: T[]) => xs.slice(0, LIST_MAX)

export async function capture(
  b: Browser,
  o: {
    url: string
    viewport: Viewport
    fullPage: boolean
    waitMs: number
    blockRemote: boolean
    /** Fuera del nivel local: ¿puede la página pedir esta URL? (false: se corta y va en blockedPrivate) */
    allowRequest?: (url: string) => Promise<boolean>
    signal?: AbortSignal
  },
): Promise<{ jpeg: Uint8Array; report: PageReport }> {
  if (b.reduced) {
    const png = await Browser.screenshotOnly(b.path, o.url, o.viewport, { blockRemote: o.blockRemote, ...(o.signal ? { signal: o.signal } : {}) })
    return { jpeg: png, report: { title: "", consoleErrors: [], failedRequests: [], brokenImages: [], overflowX: false, fontsNotLoaded: [], blockedRemote: [], reduced: true } }
  }
  const c = b.cdp
  const { browserContextId } = await c.send<{ browserContextId: string }>("Target.createBrowserContext", {
    disposeOnDetach: true,
    ...(o.blockRemote ? { proxyServer: DEAD_PROXY } : {}),
  })
  let targetId: string | null = null
  const consoleErrors: string[] = []
  const failed = new Map<string, { url: string; status: number | string }>()
  const urls = new Map<string, string>()
  const blocked: string[] = []
  const blockedPrivate: string[] = []
  const loads = new Set<string>()
  let s = ""
  const off: (() => void)[] = []
  try {
    targetId = (await c.send<{ targetId: string }>("Target.createTarget", { url: "about:blank", browserContextId })).targetId
    s = (await c.send<{ sessionId: string }>("Target.attachToTarget", { targetId, flatten: true })).sessionId
    const reply = (method: string, params: Record<string, unknown>) => void c.send(method, params, s).catch(() => {})
    off.push(
      c.on("Runtime.consoleAPICalled", (p, sid) => {
        if (sid === s && p.type === "error" && consoleErrors.length < LIST_MAX)
          consoleErrors.push((p.args ?? []).map((a: { value?: unknown; description?: string }) => String(a.value ?? a.description ?? "")).join(" ").slice(0, 300))
      }),
      c.on("Runtime.exceptionThrown", (p, sid) => {
        if (sid === s && consoleErrors.length < LIST_MAX) consoleErrors.push(String(p.exceptionDetails?.exception?.description ?? p.exceptionDetails?.text ?? "exception").split("\n")[0]!.slice(0, 300))
      }),
      c.on("Network.requestWillBeSent", (p, sid) => {
        if (sid === s) urls.set(p.requestId, p.request.url)
      }),
      c.on("Network.responseReceived", (p, sid) => {
        if (sid === s && p.response.status >= 400) failed.set(p.requestId, { url: p.response.url, status: p.response.status })
      }),
      c.on("Network.loadingFailed", (p, sid) => {
        if (sid === s && !p.canceled) failed.set(p.requestId, { url: urls.get(p.requestId) ?? "?", status: p.blockedReason ?? p.errorText ?? "failed" })
      }),
      c.on("Page.lifecycleEvent", (p, sid) => {
        if (sid === s && p.name === "load") loads.add(p.loaderId)
      }),
      c.on("Fetch.requestPaused", (p, sid) => {
        if (sid !== s) return
        const url = String(p.request?.url ?? "")
        const go = () => reply("Fetch.continueRequest", { requestId: p.requestId })
        const stop = () => reply("Fetch.failRequest", { requestId: p.requestId, errorReason: "BlockedByClient" })
        let host = ""
        try {
          const u = new URL(url)
          if (u.protocol === "data:" || u.protocol === "blob:") return go()
          host = u.hostname
        } catch {
          return stop()
        }
        if (o.blockRemote) {
          if (isLoopbackHost(host)) return go()
          blocked.push(url)
          return stop()
        }
        if (!o.allowRequest) return go()
        o.allowRequest(url).then(
          (ok) => {
            if (ok) return go()
            blockedPrivate.push(url)
            stop()
          },
          () => {
            blockedPrivate.push(url)
            stop()
          },
        )
      }),
    )
    await c.send("Page.enable", {}, s)
    await c.send("Page.setLifecycleEventsEnabled", { enabled: true }, s)
    await c.send("Runtime.enable", {}, s)
    await c.send("Network.enable", {}, s)
    if (o.blockRemote || o.allowRequest) await c.send("Fetch.enable", { patterns: [{ urlPattern: "*", requestStage: "Request" }] }, s)
    await c.send("Emulation.setDeviceMetricsOverride", { width: o.viewport.width, height: o.viewport.height, deviceScaleFactor: 1, mobile: o.viewport.mobile }, s)
    if (o.viewport.mobile) await c.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 }, s)
    const nav = await abortable(c.send<{ loaderId?: string; errorText?: string }>("Page.navigate", { url: o.url }, s), o.signal)
    if (nav.errorText) throw new Error(`could not open ${o.url}: ${nav.errorText}${blockedPrivate.length ? " (a private address was blocked)" : ""}`)
    const until = Date.now() + LOAD_TIMEOUT_MS
    while (Date.now() < until && !(nav.loaderId ? loads.has(nav.loaderId) : loads.size > 0)) await abortable(Bun.sleep(25), o.signal)
    if (o.waitMs > 0) await abortable(Bun.sleep(Math.min(WAIT_MAX_MS, o.waitMs)), o.signal)
    const ev = await abortable(c.send<{ result: { value?: string } }>("Runtime.evaluate", { expression: REPORT_JS, returnByValue: true, awaitPromise: true }, s), o.signal)
    const r = JSON.parse(ev.result.value ?? "{}") as Partial<Pick<PageReport, "title" | "brokenImages" | "overflowX" | "fontsNotLoaded">>
    let clip: Record<string, unknown> | undefined
    if (o.fullPage) {
      const m = await c.send<{ cssContentSize: { width: number; height: number } }>("Page.getLayoutMetrics", {}, s)
      clip = { x: 0, y: 0, width: o.viewport.width, height: Math.max(1, Math.min(FULL_PAGE_MAX_PX, Math.ceil(m.cssContentSize.height))), scale: 1 }
    }
    const shot = await abortable(c.send<{ data: string }>("Page.captureScreenshot", { format: "jpeg", quality: 85, ...(clip ? { clip, captureBeyondViewport: true } : {}) }, s), o.signal)
    // lo que se cortó a propósito no es una "petición fallida" (ya va en su propia lista)
    const cut = new Set([...blocked, ...blockedPrivate])
    return {
      jpeg: new Uint8Array(Buffer.from(shot.data, "base64")),
      report: {
        title: String(r.title ?? "").slice(0, 200),
        consoleErrors: cap(consoleErrors),
        failedRequests: cap([...failed.values()].filter((f) => !cut.has(f.url))),
        brokenImages: cap((r.brokenImages ?? []).map(String)),
        overflowX: r.overflowX === true,
        fontsNotLoaded: cap((r.fontsNotLoaded ?? []).map(String)),
        blockedRemote: cap([...new Set(blocked)]),
        ...(blockedPrivate.length ? { blockedPrivate: cap([...new Set(blockedPrivate)]) } : {}),
      },
    }
  } finally {
    for (const u of off) u()
    if (targetId) await c.send("Target.closeTarget", { targetId }).catch(() => {})
    await c.send("Target.disposeBrowserContext", { browserContextId }).catch(() => {})
  }
}
