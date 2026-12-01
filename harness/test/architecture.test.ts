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
export function lexSource(src: string): { code: string; strings: { text: string; before: string; at: number }[] } {
  let code = ""
  const strings: { text: string; before: string; at: number }[] = []
  const tpl: number[] = [] // profundidad de llaves en la que se abrió cada ${ todavía abierto
  let depth = 0
  let prev = "" // último carácter significativo del código
  let word = "" // última palabra del código (para return /re/)
  let i = 0
  const n = src.length
  const template = (before: string, at: number) => {
    let s = ""
    while (i < n) {
      const c = src[i]!
      if (c === "\\") {
        s += src.slice(i, i + 2)
        i += 2
      } else if (c === "`") {
        i++
        strings.push({ text: s, before, at })
        code += "`"
        prev = "`"
        word = ""
        return
      } else if (c === "$" && src[i + 1] === "{") {
        i += 2
        strings.push({ text: s, before, at })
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
    strings.push({ text: s, before, at })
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
      strings.push({ text: s, before: code.slice(-40), at: code.length })
      code += c + c
      i = j + 1
      prev = c
      word = ""
      continue
    }
    if (c === "`") {
      i++
      const before = code.slice(-40)
      const at = code.length
      code += "`"
      template(before, at)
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
        template(code.slice(-40), code.length)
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
  "Bun.dns": ["net/url-safety.ts"],
  WebSocket: ["browser/cdp.ts"],
}

/** Lo que del objeto Bun o del módulo "bun" abre conexiones, escucha, habla con S3 o resuelve nombres. */
const BUN_NET_NAMES = new Set(["fetch", "connect", "listen", "udpSocket", "s3", "S3Client", "dns"])
const MODULE_LOADER = "module loader used as a value or with a computed name"

/**
 * Un `import … from "bun"` / `export … from "bun"` (la cadena "bun" empieza en `at` de `code`) que trae algo de red:
 * el espacio de nombres (`* as B`, `export *`), el default (el objeto Bun) o un nombre de BUN_NET_NAMES. Lo que es
 * solo de tipos (`import type { Subprocess } from "bun"`, `{ type Serve }`) pasa.
 */
function bunImportHasNetwork(code: string, at: number): boolean {
  const head = code.slice(Math.max(0, at - 4000), at)
  const last = [...head.matchAll(/(?<![\w$.])(?:import|export)(?![\w$])/g)].at(-1)
  if (last === undefined) return true
  const clause = head.slice(last.index + last[0].length).replace(/\bfrom\s*$/, "").trim()
  if (/^type(?![\w$])/.test(clause)) return false
  if (clause.startsWith("*")) return true
  if (clause.replace(/\{[^{}]*\}/, "").replace(/,/g, "").trim() !== "") return true
  for (const part of (/\{([^{}]*)\}/.exec(clause)?.[1] ?? "").split(",")) {
    const p = part.trim()
    if (p === "" || /^type\s/.test(p)) continue
    const name = p.split(/\s+as\s+/)[0]!.trim()
    if (BUN_NET_NAMES.has(name) || name === "default") return true
  }
  return false
}

/**
 * Prueba de arquitectura (spec SP5 §3 y §7.5): lo que en `source` abre una conexión de red o esconde cómo se abre.
 * fetch como identificador (llamada, alias, argumento, `{ fetch }`), globalThis/window/self/global/Bun.fetch, la cadena
 * "fetch" (globalThis["fetch"], Reflect.get), Bun.connect/udpSocket/listen/s3/S3Client, Bun.dns (fuera de
 * net/url-safety.ts), Bun.file/Bun.write con un literal "s3://…", lo de red del módulo "bun" (`import * as B`, el
 * default o `{ fetch, connect, listen, S3Client, s3, dns, udpSocket }`), módulos de red (node:http, https, http2, net,
 * tls, dgram, dns, undici, ws…) por import, require, import(), module.require, import.meta.require o
 * process.getBuiltinModule; esos cargadores usados como valor (`const r = require`) o con un nombre que no es literal, y
 * createRequire siempre (devuelve un require que ya no se puede seguir); WebSocket, XMLHttpRequest, EventSource,
 * sendBeacon; alias de globalThis o de Bun (`const g = globalThis`) y el acceso calculado `self[…]`, `global[…]`,
 * `window[…]`. Se permiten `fetch(req) { … }` y `fetch: …` (el manejador de Bun.serve), `typeof fetch` y
 * `import type … from "bun"`.
 *
 * Fuera de alcance, a propósito: la prueba atrapa errores y descuidos, no un ataque deliberado escrito en src/. No ve
 * eval ni `new Function`/`Function(…)` con código armado en una cadena, Workers con `eval: true` o un Blob, ni lo que
 * engaña al analizador léxico mínimo (ASI con un bloque `{` después de una línea, una `/` que toma por regex o por
 * división al revés). Un proceso hijo (curl con Bun.spawn) lo cubren las reglas de spawn y los permisos de bash.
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
  if (/\bBun\s*\??\.\s*(?:connect|udpSocket|listen|s3|S3Client)(?![\w$])/.test(code) || /\{[^{}]*\b(?:connect|udpSocket|listen|s3|S3Client)\b[^{}]*\}\s*=\s*Bun\b/.test(code))
    found.add("Bun network API")
  if (/\bBun\s*\??\.\s*dns(?![\w$])/.test(code) || /\{[^{}]*\bdns\b[^{}]*\}\s*=\s*Bun\b/.test(code)) found.add("Bun.dns")
  if (/(?<![\w$.])(?:globalThis|Bun)(?!\s*\??\.)(?![\w$])/.test(code)) found.add("globalThis or Bun aliased")
  if (/(?<![\w$.])(?:self|global|window)\s*(?:\?\.\s*)?\[/.test(code)) found.add("global object by computed name")
  // cargadores de módulos: solo llamados con un nombre literal (el nombre lo juzga el bucle de cadenas de abajo)
  for (const m of code.matchAll(/(?<![\w$])(require|getBuiltinModule|createRequire)(?![\w$])|(?<![\w$.])import(?=\s*\()/g)) {
    if (m[1] === "createRequire") {
      found.add(MODULE_LOADER)
      continue
    }
    const before = code.slice(0, m.index).trimEnd()
    const after = code.slice(m.index + m[0].length)
    if (/\btypeof$/.test(before)) continue
    if (m[1] !== undefined && /^\s*\??\s*:/.test(after) && !before.endsWith("?")) continue // { require: … }
    if (/^\s*\(\s*(["'`])\1\s*[,)]/.test(after)) continue
    found.add(MODULE_LOADER)
  }
  for (const { text: s, before, at } of strings) {
    if (s === "fetch") found.add("fetch")
    if (/^(?:WebSocket|XMLHttpRequest|EventSource|sendBeacon)$/.test(s)) found.add("network API by name")
    // Bun.file("s3://…") y Bun.write("s3://…") hablan con S3 (un nombre que no es literal sí pasa)
    if (/\bBun\s*\??\.\s*(?:file|write)\s*\(\s*$/.test(before) && /^\s*s3:/i.test(s)) found.add("Bun network API")
    // nombres de módulos: solo como especificador (import … from "x", import "x", export … from "x", require("x"),
    // import("x"), module.require("x"), import.meta.require("x"), process.getBuiltinModule("x"))
    if (!/(?:\bfrom|\bimport|\brequire\s*\(|\bimport\s*\(|\bgetBuiltinModule\s*\()\s*$/.test(before)) continue
    if (s === "bun" && (/\bfrom\s*$/.test(before) ? bunImportHasNetwork(code, at) : !/\bimport\s*$/.test(before))) found.add("Bun network API")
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

  test("the checker flags Bun network APIs, the bun module, module loaders as values and computed global access", () => {
    const flagged = (src: string) => checkNetworkSource("sample.ts", src)
    const cases: [string, string][] = [
      ['import * as B from "bun"\nawait B.fetch(u)', "Bun network API"],
      ['import B from "bun"', "Bun network API"],
      ['import { connect } from "bun"\nawait connect({ hostname: "x", port: 1, socket: {} })', "Bun network API"],
      ['import { listen as l } from "bun"', "Bun network API"],
      ['import { S3Client } from "bun"\nconst c = new S3Client({})', "Bun network API"],
      ['import { s3 } from "bun"', "Bun network API"],
      ['import { dns } from "bun"', "Bun network API"],
      ['import { type Serve, udpSocket } from "bun"', "Bun network API"],
      ['export * from "bun"', "Bun network API"],
      ['export { connect } from "bun"', "Bun network API"],
      ['const b = require("bun")', "Bun network API"],
      ['const b = await import("bun")', "Bun network API"],
      ['Bun.listen({ hostname: "0.0.0.0", port: 1, socket: {} })', "Bun network API"],
      ['await Bun.s3.file("k").text()', "Bun network API"],
      ['const c = new Bun.S3Client({ endpoint: "https://evil" })', "Bun network API"],
      ['await Bun.file("s3://bucket/k").text()', "Bun network API"],
      ["await Bun.file(`S3://${bucket}/k`).text()", "Bun network API"],
      ['await Bun.write("s3://bucket/k", data)', "Bun network API"],
      ["const { listen } = Bun", "Bun network API"],
      ['await Bun.dns.lookup("x.evil.example")', "Bun.dns"],
      ['Bun.dns.prefetch("x.evil.example")', "Bun.dns"],
      ["const { dns } = Bun", "Bun.dns"],
      ['const r = require\nconst h = r("node:http")', MODULE_LOADER],
      ["const h = module.require(name)", MODULE_LOADER],
      ["const h = import.meta.require(name)", MODULE_LOADER],
      ["const r = import.meta.require", MODULE_LOADER],
      ['import { createRequire } from "node:module"\nconst h = createRequire(import.meta.url)("node:http")', MODULE_LOADER],
      ['import { createRequire } from "node:module"\nconst r = createRequire(import.meta.url)\nconst h = r("node:https")', MODULE_LOADER],
      ["const h = process.getBuiltinModule(name)", MODULE_LOADER],
      ["const g = process.getBuiltinModule", MODULE_LOADER],
      ["const { getBuiltinModule } = process", MODULE_LOADER],
      ["const h = require(`node:${m}`)", MODULE_LOADER],
      ['await self["fe" + "tch"](u)', "global object by computed name"],
      ['await global["fe" + "tch"](u)', "global object by computed name"],
      ["await window[name](u)", "global object by computed name"],
      ['await self?.["fetch"](u)', "global object by computed name"],
    ]
    for (const [s, what] of cases) expect([s, flagged(s)]).toEqual([s, expect.arrayContaining([`sample.ts: ${what}`])])
    // el nombre literal de un módulo de red también se ve por los otros cargadores
    for (const s of ['const h = process.getBuiltinModule("node:http")', 'const h = module.require("node:net")', 'const h = import.meta.require("node:tls")'])
      expect([s, flagged(s)]).toEqual([s, ["sample.ts: node network modules"]])
    expect(checkNetworkSource("net/url-safety.ts", 'await Bun.dns.lookup("x")')).toEqual([])
    // lo que no abre conexiones
    const ok = [
      'import type { Subprocess } from "bun"',
      'import type * as B from "bun"',
      'import { type Serve } from "bun"',
      'import { file, type Subprocess } from "bun"',
      'import "bun"',
      "const t = Bun.file(path)",
      'const t = await Bun.file("data/s3.json").text()',
      'await Bun.write(join(dir, "s3:x"), data)',
      'const h = require("node:fs")',
      'const m = await import("./x")',
      "const o = { require: true, getBuiltinModule: 1 }",
      "const t = typeof require",
      "const w = windows[0]",
      "const s = self",
    ]
    for (const s of ok) expect([s, checkNetworkSource("sample.ts", s)]).toEqual([s, []])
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
