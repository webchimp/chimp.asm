// screenshot (spec SP5 §13.1): url de localhost/127.0.0.1 (o pública si el nivel lo permite) o path de un HTML dentro de la
// carpeta; desktop 1440x900 y mobile 390x844 por omisión. Devuelve un reporte de texto que no necesita visión (eso solo ya
// habría delatado las imágenes inventadas de la primera prueba) y las imágenes (parts, por referencia; images.ts).
//
// Invariantes:
// - La URL que abre la herramienta sigue las reglas de web_fetch: http(s) sin credenciales; loopback siempre (el permiso
//   de la herramienta ya lo pidió); una pública solo fuera del nivel local y nunca una dirección privada, de enlace local
//   o de metadatos (checkPublicUrl, también para lo que la página pide después: page.ts). En el nivel local, todo lo que no
//   sea loopback se bloquea en el navegador y se lista.
// - `path`: un archivo dentro de la carpeta de trabajo, servido por static-server.ts (solo lectura, sin ocultos) mientras
//   dura la captura.
// - El tráfico del navegador no pasa por net/egress.ts (límite conocido, como bash): lo documenta page.ts.
// - Esc (ctx.signal) corta la captura y llama a onAbort (el controlador cierra el navegador: mata su grupo de procesos).
import { realpathSync, statSync } from "node:fs"
import { relative, resolve } from "node:path"
import { capture as realCapture, FULL_PAGE_MAX_PX, VIEWPORTS, WAIT_MAX_MS, type PageReport } from "../browser/page"
import { serveFolder } from "../browser/static-server"
import type { Browser } from "../browser/launch"
import type { ContentPart } from "../core/conversation"
import { imageMarker, storeImage } from "../images"
import { EgressDenied } from "../net/egress-error"
import { checkPublicUrl, defaultResolver, isLoopbackHost, type Resolver } from "../net/url-safety"
import type { PrivacyLevel } from "../providers/types"
import { ToolError, type Tool } from "./types"
import { bool, int, isInside, str } from "./util"
import { WEB_HEADER } from "./web-fetch"

function reportText(name: string, r: PageReport, local: boolean): string[] {
  const l = [`${name}:`]
  if (r.reduced) l.push("  reduced mode (Windows browser): no console or network report")
  if (r.brokenImages.length) l.push(`  Broken images: ${r.brokenImages.join(", ")}`)
  if (r.consoleErrors.length) l.push(`  Console errors: ${r.consoleErrors.slice(0, 10).join(" | ")}`)
  if (r.failedRequests.length) l.push(`  Failed requests: ${r.failedRequests.slice(0, 10).map((f) => `${f.url} (${f.status})`).join(", ")}`)
  if (r.overflowX) l.push(`  ${name}: the page is wider than the screen (horizontal scroll)`)
  if (r.fontsNotLoaded.length) l.push(`  Fonts not loaded: ${r.fontsNotLoaded.join(", ")}`)
  if (r.blockedRemote.length) l.push(`  Remote requests blocked${local ? " (local level)" : ""}: ${[...new Set(r.blockedRemote)].join(", ")}`)
  if (r.blockedPrivate?.length) l.push(`  Requests to private addresses blocked: ${r.blockedPrivate.join(", ")}`)
  if (l.length === 1) l.push("  no problems found in the page report")
  return l
}

/** La URL pedida, validada (http/https, sin credenciales; ver arriba). */
async function checkUrl(raw: string, level: PrivacyLevel, resolver: Resolver): Promise<URL> {
  let u: URL
  try {
    u = new URL(raw.trim())
  } catch {
    throw new ToolError("invalid URL (expected an absolute http or https URL)")
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") throw new ToolError(`only http and https URLs (got ${u.protocol})`)
  if (u.username !== "" || u.password !== "") throw new ToolError("the URL must not carry a user name or password")
  if (isLoopbackHost(u.hostname)) return u
  if (level === "local") throw new ToolError("public URLs are not allowed at the local level; serve the page locally (http://localhost:<port>) or pass path")
  try {
    await checkPublicUrl(u, { resolve: resolver })
  } catch (e) {
    throw new ToolError(e instanceof EgressDenied ? e.message : `cannot check ${u.host}: ${(e as Error).message}`)
  }
  return u
}

export function makeScreenshotTool(o: {
  browser: () => Promise<Browser | null>
  level: () => PrivacyLevel
  imagesDir: string
  launchCapture?: typeof realCapture
  /** Resolutor para comprobar que una URL pública no apunta a una dirección privada (pruebas: uno falso). */
  resolve?: Resolver
  /** Esc a media captura: el controlador cierra el navegador (mata su grupo de procesos). */
  onAbort?: () => void
}): Tool {
  const resolver = o.resolve ?? defaultResolver
  return {
    spec: {
      name: "screenshot",
      description:
        "Render a page in a headless browser (desktop 1440x900 and mobile 390x844) and report broken images, console errors, failed requests, horizontal overflow and fonts not loaded; returns the screenshots.",
      parameters: {
        type: "object",
        properties: {
          url: { type: "string", description: "http(s)://localhost or 127.0.0.1 URL (or a public one if the privacy level allows it)." },
          path: { type: "string", description: "HTML file inside the working directory." },
          viewports: { type: "array", items: { type: "string" }, description: 'Any of "desktop", "mobile" (default both).' },
          full_page: { type: "boolean", description: `Capture the whole page (up to ${FULL_PAGE_MAX_PX} px) instead of the first screen.` },
          wait_ms: { type: "integer", description: `Extra wait after load (max ${WAIT_MAX_MS}).` },
          focus: { type: "string", description: "What to look at." },
        },
      },
    },
    short: {
      description: "Render a page (desktop + mobile); report broken images, console errors, overflow.",
      params: { url: "localhost URL.", path: "HTML file.", viewports: "desktop/mobile.", full_page: "Whole page.", wait_ms: "Extra wait ms.", focus: "What to check." },
    },
    kind: "exec",
    icon: "▣",
    summary: (a) => str(a, "url") || str(a, "path"),
    paths: (a, cwd) => (str(a, "path") ? [resolve(cwd, str(a, "path"))] : []),
    async run(a, ctx) {
      const level = o.level()
      const local = level === "local"
      let url = str(a, "url")
      let stop: (() => void) | null = null
      let loopTop = true
      if (url) {
        const u = await checkUrl(url, level, resolver)
        url = u.toString()
        loopTop = isLoopbackHost(u.hostname)
      } else {
        const rawPath = str(a, "path")
        if (!rawPath) throw new ToolError("give a url or a path inside the working directory")
        const p = resolve(ctx.cwd, rawPath)
        if (!isInside(p, ctx.cwd)) throw new ToolError(`${rawPath} is outside the working directory`)
        let rel: string
        try {
          if (!statSync(p).isFile()) throw new ToolError(`${rawPath} is not a file`)
          rel = relative(realpathSync(ctx.cwd), realpathSync(p))
        } catch (e) {
          if (e instanceof ToolError) throw e
          throw new ToolError(`file not found: ${rawPath}`)
        }
        const s = serveFolder(ctx.cwd)
        stop = s.stop
        url = `${s.url}/${rel.split("/").map(encodeURIComponent).join("/")}`
      }
      try {
        const browser = await o.browser()
        if (!browser) throw new ToolError("no headless browser found (see chimp --doctor)")
        const asked = Array.isArray(a.viewports) ? (a.viewports as unknown[]).filter((v): v is "desktop" | "mobile" => v === "desktop" || v === "mobile") : []
        const names = asked.length ? [...new Set(asked)] : (["desktop", "mobile"] as const)
        // fuera del nivel local, lo que pide la página: loopback solo si la página misma es local; lo demás, sin
        // direcciones privadas (la misma regla que web_fetch)
        const allowRequest = local
          ? undefined
          : async (raw: string) => {
              const u = new URL(raw)
              if (isLoopbackHost(u.hostname)) return loopTop
              try {
                await checkPublicUrl(u, { resolve: resolver })
                return true
              } catch {
                return false
              }
            }
        const lines: string[] = []
        const parts: ContentPart[] = []
        const onAbort = () => o.onAbort?.()
        ctx.signal.addEventListener("abort", onAbort, { once: true })
        try {
          for (const name of names) {
            if (ctx.signal.aborted) throw new ToolError("interrupted by the user")
            const vp = VIEWPORTS[name]
            const r = await (o.launchCapture ?? realCapture)(browser, {
              url,
              viewport: vp,
              fullPage: bool(a, "full_page"),
              waitMs: Math.max(0, Math.min(WAIT_MAX_MS, int(a, "wait_ms", 0))),
              blockRemote: local,
              ...(allowRequest ? { allowRequest } : {}),
              signal: ctx.signal,
            })
            if (lines.length === 0 && r.report.title) lines.push(`Title: ${r.report.title}`)
            lines.push(...reportText(name, r.report, local))
            const ref = storeImage(r.jpeg, o.imagesDir)
            parts.push({ type: "image", ref, alt: `${name} ${vp.width}x${vp.height}` })
            lines.push(`  ${imageMarker(ref, `${name}.${ref.mime === "image/png" ? "png" : "jpg"}`)}`)
          }
        } finally {
          ctx.signal.removeEventListener("abort", onAbort)
        }
        const focus = str(a, "focus")
        // una página pública es contenido de la web (título y errores los escribe ella): no confiable
        const head = `${loopTop ? "" : `${WEB_HEADER}\n`}Screenshot of ${url}${focus ? ` (focus: ${focus})` : ""}`
        return { ok: true, output: `${head}\n${lines.join("\n")}`, parts }
      } catch (e) {
        if (e instanceof ToolError) throw e
        throw new ToolError(ctx.signal.aborted ? "interrupted by the user" : `the capture failed: ${(e as Error).message}`)
      } finally {
        stop?.()
      }
    },
  }
}
