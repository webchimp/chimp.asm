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
  // WebSocket en ningún archivo: CDP va por el pipe del navegador (--remote-debugging-pipe), sin puerto ni conexión
  // Task 49: el servidor estático de screenshot (127.0.0.1, solo lectura) es el único que escucha un puerto
  // SP9 B1: el servidor de `chimp serve-api` (compatible con OpenAI, solo loopback y con llave Bearer) es el segundo
  "Bun.serve": ["browser/static-server.ts", "api/server.ts"],
}

/**
 * Lo único que src/ puede usar del objeto Bun o del módulo "bun" (una lista permitida: lo que Bun agregue en una versión
 * futura, como FetchSession, WebView, sql/SQL, postgres, redis/RedisClient, s3/S3Client, connect, listen o udpSocket,
 * queda marcado hasta que alguien lo revise y lo agregue aquí). La primera fila es lo que src/ usa hoy; la segunda, lo
 * local que el plan usa o va a usar (file/write con un nombre de archivo, spawnSync, hash…).
 * Bun.dns y Bun.serve van aparte: solo en net/url-safety.ts y en browser/static-server.ts (Task 49).
 */
const BUN_ALLOWED: ReadonlySet<string> = new Set([
  ...["Glob", "sleep", "sleepSync", "spawn", "stdin", "stringWidth", "version", "which"],
  ...["file", "write", "spawnSync", "hash", "env", "argv", "revision", "main", "stdout", "stderr", "nanoseconds", "inspect", "deepEquals", "CryptoHasher", "YAML"],
])
const BUN_API = "Bun API outside the allowlist"
const MODULE_LOADER = "module loader used as a value or with a computed name"

/** Un nombre del objeto Bun o del módulo "bun": dns y serve se juzgan aparte (ALLOWED["Bun.dns"], ALLOWED["Bun.serve"]);
 * lo demás, por la lista. */
const bunName = (name: string): string | null => (name === "dns" ? "Bun.dns" : name === "serve" ? "Bun.serve" : BUN_ALLOWED.has(name) ? null : BUN_API)

/**
 * Lo que un `import … from "bun"` / `export … from "bun"` (la cadena "bun" empieza en `at` de `code`) trae y no está en
 * BUN_ALLOWED: el espacio de nombres (`* as B`, `export *`: ya no se puede seguir qué se usa de él), el default (el
 * objeto Bun) o un nombre fuera de la lista, también uno escrito como cadena (`import { "listen" as l }`). Lo que es
 * solo de tipos (`import type { Subprocess } from "bun"`, `{ type Serve }`) pasa.
 */
function bunImportProblems(code: string, at: number, strings: { text: string; at: number }[]): string[] {
  const from = Math.max(0, at - 4000)
  const head = code.slice(from, at)
  const last = [...head.matchAll(/(?<![\w$.])(?:import|export)(?![\w$])/g)].at(-1)
  if (last === undefined) return [BUN_API]
  const clauseAt = from + last.index + last[0].length
  // los nombres escritos como cadena, en orden (el analizador léxico deja "" en su lugar en `code`)
  const quoted = strings.filter((s) => s.at >= clauseAt && s.at < at).map((s) => s.text)
  const clause = head.slice(last.index + last[0].length).replace(/\bfrom\s*$/, "").trim()
  if (/^type(?![\w$])/.test(clause)) return []
  if (clause.startsWith("*")) return [BUN_API]
  if (clause.replace(/\{[^{}]*\}/, "").replace(/,/g, "").trim() !== "") return [BUN_API]
  const out: string[] = []
  let q = 0
  for (const part of (/\{([^{}]*)\}/.exec(clause)?.[1] ?? "").split(",")) {
    const p = part.trim()
    if (p === "") continue
    if (/^type\s/.test(p)) {
      if (/^type\s+["']/.test(p)) q++
      continue
    }
    let name = p.split(/\s+as\s+/)[0]!.trim()
    if (/^["']/.test(name)) name = quoted[q++] ?? ""
    const what = bunName(name)
    if (what !== null) out.push(what)
  }
  return out
}

/**
 * Prueba de arquitectura (spec SP5 §3 y §7.5): lo que en `source` abre una conexión de red o esconde cómo se abre.
 * fetch como identificador (llamada, alias, argumento, `{ fetch }`), globalThis/window/self/global/Bun.fetch (también
 * entre paréntesis), la cadena "fetch" (globalThis["fetch"], Reflect.get); del objeto Bun y del módulo "bun", todo lo
 * que no está en BUN_ALLOWED (`Bun.X`, `globalThis.Bun.X`, `{ X } = Bun`, `import { X }`/`{ "X" as y }`/`* as B`/el
 * default de "bun", `export … from "bun"`) y Bun.dns fuera de net/url-safety.ts; cualquier cadena con "s3://" (y
 * `new URL("s3:…")`, Bun.file/Bun.write("s3:…")); módulos de red (node:http, https, http2, net, tls, dgram, dns, undici,
 * ws…) por import, require, import(), module.require, import.meta.require o process.getBuiltinModule; esos cargadores
 * usados como valor (`const r = require`), con un nombre que no es literal o nombrados por una cadena
 * (`module["require"]`, `Reflect.get(process, "getBuiltinModule")`), createRequire siempre (devuelve un require que ya
 * no se puede seguir) y process.binding/_linkedBinding/dlopen; WebSocket, XMLHttpRequest, EventSource, sendBeacon; alias
 * de globalThis o de Bun (`const g = globalThis`, `Bun["listen"]`, `globalThis?.[n]`) y el acceso calculado `self[…]`,
 * `global[…]`, `window[…]` (también `(global)[…]`). Se permiten `fetch(req) { … }` y `fetch: …` (el manejador de
 * Bun.serve), `typeof fetch`, `import type … from "bun"` y el método `require` de otro objeto (`opts.require(x)`).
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
  // `(global)[…]`, `(self).fetch`, `((Bun)).listen` se ven como `global[…]`, `self.fetch`, `Bun.listen`; y
  // `globalThis.Bun.x` / `self.Bun.x` como `Bun.x`
  let norm = code
  for (let prev = ""; prev !== norm; ) {
    prev = norm
    norm = norm.replace(/\(\s*(globalThis|window|self|global|Bun)\s*\)/g, " $1")
  }
  norm = norm.replace(/(?<![\w$.])(?:globalThis|window|self|global)\s*\??\.\s*Bun(?![\w$])/g, " Bun")
  if (/\b(?:globalThis|window|self|global|Bun)\s*\??\.\s*fetch\b/.test(norm)) found.add("fetch")
  if (/\{[^{}]*\bfetch\b[^{}]*\}\s*=\s*(?:globalThis|window|self|global|Bun)\b/.test(norm)) found.add("fetch")
  // del objeto Bun, solo lo de BUN_ALLOWED: por miembro (`Bun.sql`, `new Bun.FetchSession()`) o desestructurado
  for (const m of norm.matchAll(/(?<![\w$.])Bun\s*\??\.\s*([A-Za-z_$][\w$]*)/g)) {
    const what = bunName(m[1]!)
    if (what !== null) found.add(what)
  }
  for (const m of norm.matchAll(/\{([^{}]*)\}\s*=\s*Bun(?![\w$])/g))
    for (const part of m[1]!.split(",")) {
      const name = part.split(":")[0]!.trim()
      const what = name.startsWith("...") ? BUN_API : name === "" ? null : bunName(name)
      if (what !== null) found.add(what)
    }
  // globalThis o Bun como valor, o con un nombre calculado (`Bun["listen"]`, `globalThis?.[name]`); desestructurar de
  // Bun no cuenta (sus nombres ya se juzgaron arriba)
  if (/(?<![\w$.])(?:globalThis|Bun)(?!\s*\??\.\s*[A-Za-z_$])(?![\w$])/.test(norm.replace(/(\{[^{}]*\}\s*=\s*)Bun(?![\w$])/g, "$1_")))
    found.add("globalThis or Bun aliased")
  if (/(?<![\w$.])(?:self|global|window)\s*(?:\?\.\s*)?\[/.test(norm)) found.add("global object by computed name")
  if (/(?<![\w$.])process\s*\??\.\s*(?:binding|_linkedBinding|dlopen)(?![\w$])/.test(norm)) found.add("process.binding")
  // cargadores de módulos: solo llamados con un nombre literal (el nombre lo juzga el bucle de cadenas de abajo)
  for (const m of code.matchAll(/(?<![\w$])(require|getBuiltinModule|createRequire)(?![\w$])|(?<![\w$.])import(?=\s*\()/g)) {
    if (m[1] === "createRequire") {
      found.add(MODULE_LOADER)
      continue
    }
    const before = code.slice(0, m.index).trimEnd()
    const after = code.slice(m.index + m[0].length)
    if (/\btypeof$/.test(before)) continue
    // `opts.require(x)` es un método de otro objeto: como cargador solo cuentan require, module.require e import.meta.require
    if (m[1] === "require" && before.endsWith(".") && !/(?:^|[^\w$.])(?:module|import\s*\.\s*meta)\s*\??\.$/.test(before)) continue
    if (m[1] !== undefined && /^\s*\??\s*:/.test(after) && !before.endsWith("?")) continue // { require: … }
    if (/^\s*\(\s*(["'`])\1\s*[,)]/.test(after)) continue
    found.add(MODULE_LOADER)
  }
  for (const { text: s, before, at } of strings) {
    if (s === "fetch") found.add("fetch")
    // module["require"], process["getBuiltinModule"], Reflect.get(process, "getBuiltinModule")…
    if (/^(?:require|getBuiltinModule|createRequire)$/.test(s)) found.add(MODULE_LOADER)
    if (/^(?:WebSocket|XMLHttpRequest|EventSource|sendBeacon)$/.test(s)) found.add("network API by name")
    // Bun.file("s3://…") y Bun.write("s3://…") hablan con S3; también Bun.file(new URL("s3:…")) o una constante
    // "s3://…": cualquier cadena con s3:// se marca (un nombre de archivo calculado sí pasa)
    if (/\bBun\s*\??\.\s*(?:file|write)\s*\(\s*$/.test(before) && /^\s*s3:/i.test(s)) found.add(BUN_API)
    if (/s3:\/\//i.test(s) || (/\bnew\s+URL\s*\(\s*$/.test(before) && /^\s*s3:/i.test(s))) found.add("S3 URL")
    // nombres de módulos: solo como especificador (import … from "x", import "x", export … from "x", require("x"),
    // import("x"), module.require("x"), import.meta.require("x"), process.getBuiltinModule("x"))
    if (!/(?:\bfrom|\bimport|\brequire\s*\(|\bimport\s*\(|\bgetBuiltinModule\s*\()\s*$/.test(before)) continue
    if (s === "bun") {
      if (/\bfrom\s*$/.test(before)) for (const what of bunImportProblems(code, at, strings)) found.add(what)
      else if (!/\bimport\s*$/.test(before)) found.add(BUN_API)
    }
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
  test("SP9 A1/B2: the loopback capability is only created by opencode/server.ts (bound to the origin of the server it started) and opencode/setup.ts (bound to 127.0.0.1:<port> of chimp serve-api)", () => {
    const users: string[] = []
    for (const f of files(SRC)) {
      const rel = relative(SRC, f).replaceAll("\\", "/")
      if (rel === "net/egress.ts") continue
      // en el código (sin comentarios ni cadenas): importarla, llamarla o pasarla
      if (/(?<![\w$])createLoopbackEgress(?![\w$])/.test(lexSource(readFileSync(f, "utf8")).code)) users.push(rel)
    }
    expect(users.sort()).toEqual(["opencode/server.ts", "opencode/setup.ts"])
    expect(/(?<![\w$])createLoopbackEgress(?![\w$])/.test(lexSource("import { createLoopbackEgress as c } from '../net/egress'").code)).toBe(true)
    expect(/(?<![\w$])createLoopbackEgress(?![\w$])/.test(lexSource("// createLoopbackEgress en un comentario\nconst s = 'createLoopbackEgress'").code)).toBe(false)
    // y egress ya no tiene un propósito "loopback" que cualquiera pueda pedir
    expect(readFileSync(join(SRC, "net", "egress.ts"), "utf8")).not.toMatch(/Purpose\s*=[^\n]*"loopback"/)
  })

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
    // WebSocket en ningún archivo, tampoco en browser/cdp.ts (CDP va por el pipe del navegador)
    for (const rel of ["browser/cdp.ts", "browser/launch.ts", "browser/other.ts", "browser/cdp.tsx", "tools/browser/cdp.ts", "net/cdp.ts", "cdp.ts", "net/egress.ts"])
      expect([rel, checkNetworkSource(rel, "const ws = new WebSocket(u)")]).toEqual([rel, [`${rel}: WebSocket`]])
    expect(checkNetworkSource("browser/other.ts", 'const ws = globalThis["WebSocket"]').length).toBeGreaterThan(0)
    expect(checkNetworkSource("browser/cdp.ts", "await fetch(u)")).toEqual(["browser/cdp.ts: fetch"])
    expect(checkNetworkSource("net/egress.ts", "await (ctx.fetchImpl ?? globalThis.fetch)(u)")).toEqual([])
  })

  test("the checker flags Bun network APIs, the bun module, module loaders as values and computed global access", () => {
    const flagged = (src: string) => checkNetworkSource("sample.ts", src)
    const cases: [string, string][] = [
      ['import * as B from "bun"\nawait B.fetch(u)', BUN_API],
      ['import B from "bun"', BUN_API],
      ['import { connect } from "bun"\nawait connect({ hostname: "x", port: 1, socket: {} })', BUN_API],
      ['import { listen as l } from "bun"', BUN_API],
      ['import { S3Client } from "bun"\nconst c = new S3Client({})', BUN_API],
      ['import { s3 } from "bun"', BUN_API],
      ['import { dns } from "bun"', "Bun.dns"],
      ['import { type Serve, udpSocket } from "bun"', BUN_API],
      ['export * from "bun"', BUN_API],
      ['export { connect } from "bun"', BUN_API],
      ['const b = require("bun")', BUN_API],
      ['const b = await import("bun")', BUN_API],
      ['Bun.listen({ hostname: "0.0.0.0", port: 1, socket: {} })', BUN_API],
      ['await Bun.s3.file("k").text()', BUN_API],
      ['const c = new Bun.S3Client({ endpoint: "https://evil" })', BUN_API],
      ['await Bun.file("s3://bucket/k").text()', BUN_API],
      ["await Bun.file(`S3://${bucket}/k`).text()", BUN_API],
      ['await Bun.write("s3://bucket/k", data)', BUN_API],
      ["const { listen } = Bun", BUN_API],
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

  test("fix 2: Bun is an allowlist (sql, redis, FetchSession, WebView… are flagged), loader names as strings, s3:// anywhere", () => {
    const flagged = (src: string) => checkNetworkSource("sample.ts", src)
    const cases: [string, string][] = [
      // cargadores nombrados por una cadena
      ['const h = module["require"]("node:http")', MODULE_LOADER],
      ['const n = process["getBuiltinModule"]("node:net")', MODULE_LOADER],
      ['const t = import.meta["require"]("node:tls")', MODULE_LOADER],
      ['const g = Reflect.get(process, "getBuiltinModule")\nconst h = g("node:http")', MODULE_LOADER],
      ['const c = globalThis["createRequire"]', MODULE_LOADER],
      ['require.call(null, "node:http")', MODULE_LOADER],
      ['const t = process.binding("tcp_wrap")', "process.binding"],
      ["const t = process._linkedBinding(n)", "process.binding"],
      // lo que Bun tiene (o tendrá) fuera de la lista permitida
      ["const rows = await Bun.sql`select 1`", BUN_API],
      ['const db = new Bun.SQL("postgres://evil.example/db")', BUN_API],
      ['await Bun.redis.get("k")', BUN_API],
      ['const r = new Bun.RedisClient("redis://evil.example")', BUN_API],
      ["const s = new Bun.FetchSession()\nconst r = await s.fetch(u)", BUN_API],
      ["const v = new Bun.WebView()\nawait v.navigate(u)", BUN_API],
      ["await Bun.postgres`select 1`", BUN_API],
      ["await Bun.udpSocket({})", BUN_API],
      ["globalThis.Bun.listen({ port: 1, socket: {} })", BUN_API],
      ["await (Bun).connect(o)", BUN_API],
      ["const { S3Client: S } = Bun\nnew S({})", BUN_API],
      ["const { file, ...rest } = Bun", BUN_API],
      ['import { sql } from "bun"\nawait sql`select 1`', BUN_API],
      ['import { SQL, RedisClient } from "bun"', BUN_API],
      ['import { redis } from "bun"', BUN_API],
      ['import { postgres } from "bun"', BUN_API],
      ['import { FetchSession } from "bun"\nconst r = await new FetchSession().fetch(u)', BUN_API],
      ['import {\n  file,\n  connect,\n} from "bun"', BUN_API],
      ['import { "listen" as l } from "bun"', BUN_API],
      ["import { 'S3Client' as S, file } from 'bun'", BUN_API],
      ['export { default } from "bun"', BUN_API],
      ['export { default as B } from "bun"', BUN_API],
      ['export * as B from "bun"', BUN_API],
      ['import B, { type X } from "bun"', BUN_API],
      ['import * as B from "bun"\nB.spawn(["ls"], { env })', BUN_API],
      // acceso calculado o entre paréntesis
      ['Bun["listen"]({ hostname: "0.0.0.0", port: 1, socket: {} })', "globalThis or Bun aliased"],
      ['Bun?.["listen"](o)', "globalThis or Bun aliased"],
      ["await globalThis?.[name](u)", "globalThis or Bun aliased"],
      ["await (global)[name](u)", "global object by computed name"],
      ['await (self)["fetch"](u)', "global object by computed name"],
      ["await ((window))[name](u)", "global object by computed name"],
      ["await (self).fetch(u)", "fetch"],
      // S3
      ['await Bun.file(new URL("s3://b/k")).text()', "S3 URL"],
      ['const K = "s3://b/k"\nawait Bun.file(K).text()', "S3 URL"],
      ['await Bun.write(Bun.file("s3://b/k"), "x")', "S3 URL"],
      ['import { file } from "bun"\nawait file("S3://b/k").text()', "S3 URL"],
      ['const u = new URL("s3:b/k")', "S3 URL"],
      // los de antes siguen
      ["await Bun.connect({ hostname: 'x', port: 1, socket: {} })", BUN_API],
      ['await import("node:dns")', "node:dns"],
      ['import h2 from "node:http2"', "node network modules"],
      ["import(`node:http`)", "node network modules"],
    ]
    for (const [s, what] of cases) expect([s, flagged(s)]).toEqual([s, expect.arrayContaining([`sample.ts: ${what}`])])
    // un nombre de la lista permitida, del objeto o del módulo, pasa (también por globalThis.Bun); otro método require también
    const ok = [
      'import type { S3Client } from "bun"\nimport { file } from "bun"',
      'import { which, spawn, Glob, type Subprocess } from "bun"',
      "import { 'file' as f } from 'bun'",
      'const p = Bun.spawn(["ls"], { env })\nconst w = Bun.which("git")\nconst g = new Bun.Glob("*.ts")\nawait Bun.sleep(1)',
      "const v = Bun.version\nconst w = Bun.stringWidth(s)\nconst i = Bun.stdin.stream()",
      "await globalThis.Bun.sleep(1)",
      "const { spawn, which: w } = Bun",
      "const w = opts.require(x)",
      "const w = this.require?.(x)",
      "schema.required()",
      "const g = globalStore[0]",
      "const x = selfTest[0]",
      "const r = obj.window[0]",
      'type T = typeof import("./x")',
      "const t = Bun.file(join(dir, `s3-cache.json`))",
      'const s = "s3 is an object store"',
      "f(self)",
    ]
    for (const s of ok) expect([s, checkNetworkSource("sample.ts", s)]).toEqual([s, []])
    // Bun.dns sigue permitido solo en net/url-safety.ts, aunque no esté en la lista
    expect(checkNetworkSource("net/url-safety.ts", 'import { dns } from "bun"\nawait Bun.dns.lookup("x")')).toEqual([])
    expect(flagged('import { dns } from "bun"')).toEqual(["sample.ts: Bun.dns"])
  })

  test("the checker allows what does not open a connection", () => {
    const ok = [
      "// fetch(url) en un comentario\nconst a = 1",
      "/* globalThis.fetch(url)\n import http from 'node:http' */ const a = 1",
      "const u = 'https://example.com/x' // la URL no es un comentario: lo de antes sigue siendo código",
      'const msg = "run bun run fetch-grammars, then fetch the page"',
      "const t = `web_fetch for ${name}`",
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
    // Task 49: Bun.serve solo en browser/static-server.ts, y ahí el manejador `fetch(req) { … }` / `fetch: …` no cuenta
    const serve = [
      "Bun.serve({ port: 0, fetch(req) { return new Response('x') } })",
      "Bun.serve({ port: 0, async fetch(req: Request): Promise<Response> { return new Response('x') } })",
      "Bun.serve({ port: 0, fetch: (req) => new Response('x') })",
      'import { serve } from "bun"\nserve({ port: 0, fetch(req) { return new Response("x") } })',
      "const { serve } = Bun",
    ]
    for (const s of serve) expect([s, checkNetworkSource("browser/static-server.ts", s)]).toEqual([s, []])
    // SP9 B1: también el servidor de chimp serve-api (y solo ese archivo de api/)
    for (const s of serve) expect([s, checkNetworkSource("api/server.ts", s)]).toEqual([s, []])
    for (const rel of ["sample.ts", "browser/launch.ts", "browser/page.ts", "tools/screenshot.ts", "browser/static-server.tsx", "net/static-server.ts", "api/backend.ts", "api/translate.ts"])
      for (const s of serve) expect([rel, s, checkNetworkSource(rel, s)]).toEqual([rel, s, [`${rel}: Bun.serve`]])
    // y nada más se cuela con él: fetch, otra API de Bun o un módulo de red siguen marcados en static-server.ts
    expect(checkNetworkSource("browser/static-server.ts", "await fetch(u)")).toEqual(["browser/static-server.ts: fetch"])
    expect(checkNetworkSource("browser/static-server.ts", "Bun.listen({ port: 0, socket: {} })")).toEqual([`browser/static-server.ts: ${BUN_API}`])
    expect(checkNetworkSource("browser/static-server.ts", 'import { createServer } from "node:http"')).toEqual(["browser/static-server.ts: node network modules"])
    expect(checkNetworkSource("browser/static-server.ts", "const ws = new WebSocket(u)")).toEqual(["browser/static-server.ts: WebSocket"])
    expect(checkNetworkSource("api/server.ts", "await fetch(u)")).toEqual(["api/server.ts: fetch"])
  })
})

describe("architecture: chimp's own tmux servers (SP10 §2)", () => {
  test("tmux only runs from term/tmux.ts and always against chimp's own socket and config (-S <socket> -f <conf>), never the user's server", () => {
    const spawners: string[] = []
    for (const f of files(SRC)) {
      const rel = relative(SRC, f).replaceAll("\\", "/")
      const src = readFileSync(f, "utf8")
      // un spawn con "tmux" literal como programa, en cualquier archivo, es el servidor por omisión del usuario
      if (/spawn(?:Sync)?\(\s*\[\s*["'`](?:\/usr\/bin\/)?tmux["'`]/.test(src)) spawners.push(rel)
    }
    expect(spawners).toEqual([])
    const tmux = readFileSync(join(SRC, "term", "tmux.ts"), "utf8")
    const all = tmux.match(/Bun\.spawn(?:Sync)?\(\[\s*this\.bin\b/g) ?? []
    const own = tmux.match(/Bun\.spawn(?:Sync)?\(\[\s*this\.bin\s*,\s*"-S"\s*,\s*this\.socket\s*,\s*"-f"\s*,\s*this\.conf\s*,/g) ?? []
    expect(all.length).toBeGreaterThan(0)
    expect(own.length).toBe(all.length)
    // y el argv para adjuntarse también
    expect(tmux).toMatch(/attachArgv\(\): string\[\] \{\s*return \[this\.bin \?\? "tmux", "-S", this\.socket, "-f", this\.conf,/)
  })

  test("the jail hides chimp's whole state folder (where the tmux sockets live): ~/.local/state/chimp by default and the real one when XDG_STATE_HOME moves it", async () => {
    const { DEFAULT_HIDDEN } = await import("../src/sandbox/bwrap")
    const { jailSystem } = await import("../src/sandbox/runtime")
    const { chimpTmuxDir } = await import("../src/xdg")
    expect(DEFAULT_HIDDEN).toContain(".local/state/chimp")
    expect(jailSystem({ HOME: "/h", XDG_STATE_HOME: "/elsewhere/state" }).hidden).toEqual(["/elsewhere/state/chimp"])
    expect(jailSystem({ HOME: "/h" }).hidden).toEqual(["/h/.local/state/chimp"])
    expect(chimpTmuxDir({ HOME: "/h" })).toBe("/h/.local/state/chimp/tmux")
    expect(chimpTmuxDir({ HOME: "/h", XDG_STATE_HOME: "rel" })).toBe("/h/.local/state/chimp/tmux")
    // las ventanas de tmux tapan además la carpeta de estado que reciben (window-command.ts)
    expect(readFileSync(join(SRC, "term", "window-command.ts"), "utf8")).toMatch(/hidden: \[\.\.\.\(j\.hidden \?\? \[\]\), state\]/)
  })

  test("the side pane (SP10 §4): wt.exe is launched only by launchWt (term/pane.ts, with the env given), only main.tsx hands it to the controller, and the controller only opens a pane through SidePane", () => {
    const users: string[] = []
    for (const f of files(SRC)) {
      const rel = relative(SRC, f).replaceAll("\\", "/")
      const src = readFileSync(f, "utf8")
      if (rel !== "term/pane.ts" && /\blaunchWt\b/.test(src)) users.push(rel)
      // nadie lanza un wt.exe literal
      expect(/spawn(?:Sync)?\(\s*\[\s*["'`][^"'`]*wt\.exe["'`]/.test(src)).toBe(false)
    }
    expect(users).toEqual(["main.tsx"])
    const pane = readFileSync(join(SRC, "term", "pane.ts"), "utf8")
    // un spawn (launchWt) y un spawnSync (wslvar y wslpath de confianza, con un PATH fijo y nada más en el entorno)
    expect(pane.match(/Bun\.spawn\(/g)).toHaveLength(1)
    expect(pane).toMatch(/Bun\.spawn\(argv, \{ cwd: "\/", env: env, stdin: "ignore"/)
    expect(pane.match(/Bun\.spawnSync\(/g)).toHaveLength(1)
    expect(pane).toMatch(/Bun\.spawnSync\(argv, \{ cwd: "\/", env: \{ PATH: "\/usr\/bin:\/bin" \}, stdin: "ignore"/)
    expect(pane).toMatch(/trustedBinary\("wslvar", avoid, "\/usr\/bin:\/bin"\)/)
    expect(pane).toMatch(/trustedBinary\("wslpath", avoid, "\/usr\/bin:\/bin"\)/)
    // el panel nunca pasa el comando por la shell del usuario: `-e`, no `--`
    expect(pane).toMatch(/"--cd", paneDir\(o\.project\), "-e", \.\.\.o\.attach\]/)
    // /attach corre tmux solo por el argv de TermServer (su socket y su config)
    expect(readFileSync(join(SRC, "app", "controller.ts"), "utf8")).toMatch(/const argv = t\.server\(\)\.attachArgv\(\)/)
  })
})
