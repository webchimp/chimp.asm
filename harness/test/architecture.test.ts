import { describe, expect, test } from "bun:test"
import { readdirSync, readFileSync, statSync } from "node:fs"
import { join, relative } from "node:path"

const SRC = join(import.meta.dir, "..", "src")
function files(dir: string): string[] {
  return readdirSync(dir).flatMap((f) => {
    const p = join(dir, f)
    return statSync(p).isDirectory() ? files(p) : /\.(ts|tsx)$/.test(f) ? [p] : []
  })
}

const REGEX_BEFORE = new Set([..."(,=:[!&|?{};+-*%>~^"])
const REGEX_AFTER_WORD = new Set(["return", "typeof", "instanceof", "in", "of", "new", "delete", "void", "throw", "case", "do", "else", "yield", "await"])

/**
 * Analizador léxico mínimo: quita los comentarios y devuelve el código con el contenido de cadenas, plantillas y regex
 * vaciado (una URL "https://…" no se toma por comentario y un texto que dice fetch no cuenta), más la lista de cadenas
 * con el código que las precede (para los nombres de módulos de import/require y los accesos por nombre como
 * globalThis["fetch"]). Las expresiones ${…} de las plantillas se analizan como código. Una cadena o regex que llega al fin
 * de la línea sin cerrar se corta ahí.
 */
export function lexSource(src: string): { code: string; strings: { text: string; before: string }[] } {
  let code = ""
  const strings: { text: string; before: string }[] = []
  const tpl: number[] = [] // profundidad de llaves en la que se abrió cada ${ todavía abierto
  let depth = 0
  let prev = "" // último carácter significativo del código
  let word = "" // última palabra del código (para return /re/)
  let i = 0
  const n = src.length
  const template = (before: string) => {
    let s = ""
    while (i < n) {
      const c = src[i]!
      if (c === "\\") {
        s += src.slice(i, i + 2)
        i += 2
      } else if (c === "`") {
        i++
        strings.push({ text: s, before })
        code += "`"
        prev = "`"
        word = ""
        return
      } else if (c === "$" && src[i + 1] === "{") {
        i += 2
        strings.push({ text: s, before })
        code += "${"
        tpl.push(depth++)
        prev = "{"
        word = ""
        return
      } else {
        s += c
        i++
      }
    }
    strings.push({ text: s, before })
  }
  while (i < n) {
    const c = src[i]!
    const d = src[i + 1]
    if (c === "/" && d === "/") {
      while (i < n && src[i] !== "\n") i++
      continue
    }
    if (c === "/" && d === "*") {
      const e = src.indexOf("*/", i + 2)
      i = e < 0 ? n : e + 2
      code += " "
      continue
    }
    if (c === '"' || c === "'") {
      let j = i + 1
      let s = ""
      while (j < n && src[j] !== c && src[j] !== "\n") {
        if (src[j] === "\\") {
          s += src.slice(j, j + 2)
          j += 2
        } else s += src[j++]
      }
      strings.push({ text: s, before: code.slice(-40) })
      code += c + c
      i = j + 1
      prev = c
      word = ""
      continue
    }
    if (c === "`") {
      i++
      const before = code.slice(-40)
      code += "`"
      template(before)
      continue
    }
    if (c === "/" && (prev === "" || REGEX_BEFORE.has(prev) || REGEX_AFTER_WORD.has(word))) {
      let j = i + 1
      let cls = false
      let closed = false
      while (j < n && src[j] !== "\n") {
        const ch = src[j]!
        if (ch === "\\") {
          j += 2
          continue
        }
        if (ch === "[") cls = true
        else if (ch === "]") cls = false
        else if (ch === "/" && !cls) {
          closed = true
          break
        }
        j++
      }
      if (closed) {
        j++
        while (j < n && /[a-z]/i.test(src[j]!)) j++
        code += "/r/"
        i = j
        prev = ")"
        word = ""
        continue
      }
    }
    if (c === "{") depth++
    else if (c === "}") {
      if (tpl.length > 0 && tpl.at(-1) === depth - 1) {
        tpl.pop()
        depth--
        i++
        code += "}"
        template(code.slice(-40))
        continue
      }
      depth--
    }
    code += c
    if (/[\w$]/.test(c)) {
      word = i > 0 && /[\w$]/.test(src[i - 1]!) ? word + c : c
      prev = c
    } else if (!/\s/.test(c)) {
      prev = c
      word = ""
    }
    i++
  }
  return { code, strings }
}

/** Qué archivo de src/ puede usar cada cosa (rutas relativas a src/). */
const ALLOWED: Record<string, string[]> = {
  fetch: ["net/egress.ts"],
  "node:dns": ["net/url-safety.ts"],
  WebSocket: ["browser/cdp.ts"],
}

/**
 * Prueba de arquitectura (spec SP5 §3 y §7.5): lo que en `source` abre una conexión de red o esconde cómo se abre.
 * fetch como identificador (llamada, alias, argumento, `{ fetch }`), globalThis/window/self/global/Bun.fetch, la cadena
 * "fetch" (globalThis["fetch"], Reflect.get), Bun.connect/udpSocket, módulos de red (node:http, https, http2, net, tls,
 * dgram, dns, undici, ws…) por import, require o import(), import()/require() con un nombre que no es literal,
 * WebSocket, XMLHttpRequest, EventSource, sendBeacon, y alias de globalThis o de Bun (`const g = globalThis`).
 * Se permiten `fetch(req) { … }` y `fetch: …` (el manejador de Bun.serve) y `typeof fetch`.
 */
export function checkNetworkSource(rel: string, source: string): string[] {
  const { code, strings } = lexSource(source)
  const found = new Set<string>()
  for (const m of code.matchAll(/(?<![\w$.])fetch(?![\w$])/g)) {
    const before = code.slice(0, m.index).trimEnd()
    const after = code.slice(m.index + 5)
    if (/\btypeof$/.test(before)) continue
    if (/^\s*\??\s*:/.test(after) && !before.endsWith("?")) continue
    if (/^\s*\([^()]*\)\s*(?::[^{};=]*)?\{/.test(after) && /(?:^|[{},;]|\basync)$/.test(before)) continue
    found.add("fetch")
  }
  if (/\b(?:globalThis|window|self|global|Bun)\s*\??\.\s*fetch\b/.test(code)) found.add("fetch")
  if (/\{[^{}]*\bfetch\b[^{}]*\}\s*=\s*(?:globalThis|window|self|global|Bun)\b/.test(code)) found.add("fetch")
  if (/\bBun\s*\??\.\s*(?:connect|udpSocket)\b/.test(code) || /\{[^{}]*\b(?:connect|udpSocket)\b[^{}]*\}\s*=\s*Bun\b/.test(code)) found.add("Bun.connect")
  if (/(?<![\w$.])(?:globalThis|Bun)(?!\s*\??\.)(?![\w$])/.test(code)) found.add("globalThis or Bun aliased")
  if (/(?<![\w$.])(?:import|require)\s*\(\s*(?!(["'`])\1\s*[,)])/.test(code)) found.add("dynamic import with a computed name")
  for (const { text: s, before } of strings) {
    if (s === "fetch") found.add("fetch")
    if (/^(?:WebSocket|XMLHttpRequest|EventSource|sendBeacon)$/.test(s)) found.add("network API by name")
    // nombres de módulos: solo como especificador (import … from "x", import "x", export … from "x", require("x"), import("x"))
    if (!/(?:\bfrom|\bimport|\brequire\s*\(|\bimport\s*\()\s*$/.test(before)) continue
    if (/^(?:node:)?(?:http|https|http2|net|tls|dgram)(?:\/.*)?$/.test(s) || /^(?:undici|ws|node-fetch|axios|got|cross-fetch|isomorphic-ws)(?:\/.*)?$/.test(s)) found.add("node network modules")
    if (/^(?:node:)?dns(?:\/promises)?$/.test(s)) found.add("node:dns")
  }
  for (const [what, re] of [
    ["WebSocket", /\bWebSocket\b/],
    ["XMLHttpRequest", /\bXMLHttpRequest\b/],
    ["EventSource", /\bEventSource\b/],
    ["sendBeacon", /\bsendBeacon\b/],
  ] as const)
    if (re.test(code)) found.add(what)
  return [...found].filter((what) => !(ALLOWED[what] ?? []).includes(rel)).map((what) => `${rel}: ${what}`)
}

describe("architecture: the single HTTP egress (spec §3, §7.5)", () => {
  test("no file outside net/egress.ts opens a connection", () => {
    const bad: string[] = []
    let n = 0
    for (const f of files(SRC)) {
      bad.push(...checkNetworkSource(relative(SRC, f).replaceAll("\\", "/"), readFileSync(f, "utf8")))
      n++
    }
    expect(bad).toEqual([])
    expect(n).toBeGreaterThan(50)
    // egress sí llama a fetch: si el detector dejara de verlo, esta prueba no protegería nada
    expect(checkNetworkSource("x.ts", readFileSync(join(SRC, "net", "egress.ts"), "utf8"))).toEqual(["x.ts: fetch"])
    expect(checkNetworkSource("x.ts", readFileSync(join(SRC, "net", "url-safety.ts"), "utf8"))).toEqual(["x.ts: node:dns"])
  })

  test("the checker flags calls, aliases, module imports and network APIs (in-memory samples)", () => {
    const flagged = (src: string) => checkNetworkSource("sample.ts", src)
    const bad = [
      "await fetch(url)",
      "const r = await fetch (\n  url,\n  { method: 'POST' })",
      "const f = fetch\nf(url)",
      "const o = { fetch }",
      "run(fetch)",
      "const r = cond ? fetch : other",
      "globalThis.fetch(url)",
      "globalThis ?. fetch(url)",
      "window.fetch(url)",
      "self.fetch(url)",
      "Bun.fetch(url)",
      'globalThis["fetch"](url)',
      "Reflect.get(globalThis, 'fetch')",
      "const { fetch: f } = globalThis",
      "const g = globalThis\ng.fetch(url)",
      "const B = Bun\nB.connect({ hostname: 'x', port: 1 })",
      "Bun.connect({ hostname: 'x', port: 1, socket: {} })",
      "const { connect } = Bun",
      "Bun.udpSocket({})",
      'import http from "node:http"',
      "import { request } from 'https'",
      'import * as net from "node:net"',
      'import { connect } from "node:tls"',
      'import dgram from "dgram"',
      'import { lookup } from "node:dns/promises"',
      'import { request } from "undici"',
      'const h = require("node:http2")',
      'const m = await import("node:net")',
      "const m = await import(name)",
      "const m = await import(`node:${'net'}`)",
      "const ws = new WebSocket(u)",
      "const x = new XMLHttpRequest()",
      "const es = new EventSource(u)",
      "navigator.sendBeacon(u, data)",
      "const s = `${await fetch(u)}`",
      'const u = "https://example.com"; fetch(u)',
      "const re = /a\\/b/; fetch(u)",
    ]
    for (const s of bad) expect([s, flagged(s).length > 0]).toEqual([s, true])
    expect(flagged('export * from "node:net"')).toEqual(["sample.ts: node network modules"])
    expect(flagged('globalThis["fetch"](url)').sort()).toEqual(["sample.ts: fetch", "sample.ts: globalThis or Bun aliased"])
    expect(flagged('import { lookup } from "node:dns/promises"')).toEqual(["sample.ts: node:dns"])
    expect(checkNetworkSource("net/url-safety.ts", 'import { lookup } from "node:dns/promises"')).toEqual([])
    expect(checkNetworkSource("browser/cdp.ts", "const ws = new WebSocket(u)")).toEqual([])
    expect(checkNetworkSource("net/egress.ts", "await (ctx.fetchImpl ?? globalThis.fetch)(u)")).toEqual([])
  })

  test("the checker allows what does not open a connection", () => {
    const ok = [
      "// fetch(url) en un comentario\nconst a = 1",
      "/* globalThis.fetch(url)\n import http from 'node:http' */ const a = 1",
      "const u = 'https://example.com/x' // la URL no es un comentario: lo de antes sigue siendo código",
      'const msg = "run bun run fetch-grammars, then fetch the page"',
      "const t = `web_fetch for ${name}`",
      "Bun.serve({ port: 0, fetch(req) { return new Response('x') } })",
      "Bun.serve({ port: 0, async fetch(req: Request): Promise<Response> { return new Response('x') } })",
      "Bun.serve({ port: 0, fetch: (req) => new Response('x') })",
      "class S {\n  fetch(req: Request) {\n    return 1\n  }\n}",
      "interface E { fetchImpl?: typeof fetch; fetch?: (u: string) => Promise<Response> }",
      "const remote = { fetch: { sub: false } }",
      "git.fetch(remote)",
      "const x = a / b / c",
      "const re = /fetch\\(/g",
      "if (x) return /globalThis.fetch/.test(s)",
      "Bun.spawn(['curl'], { env })",
      'import { readFileSync } from "node:fs"',
      'import { isIP } from "./net-utils"',
      "const T = typeof import('./x')",
      'const http = "http:"',
      'const opts = ["unix", "proxy", "tls"]',
      "const p = { net: 'net', https: true }",
    ]
    for (const s of ok) expect([s, checkNetworkSource("sample.ts", s)]).toEqual([s, []])
  })
})
