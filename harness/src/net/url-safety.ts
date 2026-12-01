// Direcciones que una petición de la web nunca debe alcanzar (spec SP5 §12): privadas, de enlace local, loopback,
// reservadas y metadatos de nube. Se comprueba cada dirección que resuelve el nombre y cada salto de una redirección
// (net/egress.ts sigue las redirecciones a mano y vuelve a llamar a checkPublicUrl en cada una).
//
// Riesgo residual (DNS rebinding): entre esta resolución y la conexión de fetch hay una ventana (TOCTOU). fetch vuelve a
// resolver el nombre y un DNS hostil con TTL corto puede contestar una dirección privada la segunda vez. El fetch de Bun no
// deja fijar la IP ya resuelta sin romper TLS (habría que conectar a la IP y validar el certificado y el SNI con el nombre),
// así que no se intenta: queda como límite conocido. Las direcciones literales (sin DNS) no tienen esa ventana.
import { lookup } from "node:dns/promises"
import { EgressDenied } from "./egress-error"

export type Resolver = (host: string) => Promise<string[]>
export const defaultResolver: Resolver = async (host) => (await lookup(host, { all: true, verbatim: true })).map((a) => a.address)

/** Host normalizado: sin corchetes de IPv6, en minúsculas y sin puntos finales ("LocalHost." = "localhost"). */
export function normalizeHost(host: string): string {
  return host.replace(/^\[|\]$/g, "").toLowerCase().replace(/\.+$/, "")
}

/**
 * IPv4 en las formas que aceptan inet_aton y el analizador de URL: de 1 a 4 partes en decimal, octal (0…) o hexadecimal
 * (0x…); la última llena los bytes que faltan ("127.1", "0x7f000001", "0177.0.0.1", "2130706433"). null si no es IPv4.
 */
export function parseIPv4(s0: string): number[] | null {
  const parts = s0.split(".")
  if (parts.length > 1 && parts.at(-1) === "") parts.pop()
  if (parts.length > 4) return null
  const nums: number[] = []
  for (const p of parts) {
    let n: number
    if (/^0x[0-9a-f]*$/i.test(p)) n = p.length === 2 ? 0 : parseInt(p.slice(2), 16)
    else if (/^0[0-7]*$/.test(p)) n = p.length === 1 ? 0 : parseInt(p.slice(1), 8)
    else if (/^[1-9][0-9]*$/.test(p)) n = Number(p)
    else return null
    if (!Number.isSafeInteger(n)) return null
    nums.push(n)
  }
  const last = nums.pop()!
  if (nums.some((n) => n > 255) || last >= 256 ** (4 - nums.length)) return null
  for (let i = 3 - nums.length; i >= 0; i--) nums.push(Math.floor(last / 256 ** i) % 256)
  return nums
}

/** IPv6 (con o sin corchetes, con "::", con la IPv4 final en puntos y sin el %zona) en 8 grupos de 16 bits; null si no es. */
export function parseIPv6(s0: string): number[] | null {
  let s = s0.replace(/^\[|\]$/g, "").toLowerCase()
  const pct = s.indexOf("%")
  if (pct >= 0) s = s.slice(0, pct)
  if (!s.includes(":")) return null
  const halves = s.split("::")
  if (halves.length > 2) return null
  const groups = (part: string, dottedOk: boolean): number[] | null => {
    if (part === "") return []
    const out: number[] = []
    const items = part.split(":")
    for (let i = 0; i < items.length; i++) {
      const it = items[i]!
      if (dottedOk && i === items.length - 1 && it.includes(".")) {
        const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(it)
        const b = m ? m.slice(1).map(Number) : []
        if (!m || b.some((x) => x > 255)) return null
        out.push(b[0]! * 256 + b[1]!, b[2]! * 256 + b[3]!)
      } else if (/^[0-9a-f]{1,4}$/.test(it)) out.push(parseInt(it, 16))
      else return null
    }
    return out
  }
  const a = groups(halves[0]!, halves.length === 1)
  const b = halves.length === 2 ? groups(halves[1]!, true) : []
  if (!a || !b) return null
  if (halves.length === 1) return a.length === 8 ? a : null
  const fill = 8 - a.length - b.length
  return fill < 1 ? null : [...a, ...new Array<number>(fill).fill(0), ...b]
}

function v4Private([a, b, c]: number[]): boolean {
  return (
    a === 0 || a === 10 || a === 127 || a! >= 224 || // "esta red", privada, loopback, multicast, reservada y difusión
    (a === 100 && b! >= 64 && b! <= 127) || // CGNAT
    (a === 169 && b === 254) || // enlace local y metadatos de nube (169.254.169.254)
    (a === 172 && b! >= 16 && b! <= 31) ||
    (a === 192 && b === 168) ||
    (a === 192 && b === 0 && (c === 0 || c === 2)) || // asignaciones del IETF y TEST-NET-1
    (a === 192 && b === 88 && c === 99) || // relevo 6to4
    (a === 198 && (b === 18 || b === 19)) || // pruebas de rendimiento
    (a === 198 && b === 51 && c === 100) ||
    (a === 203 && b === 0 && c === 113) // TEST-NET-2 y 3
  )
}

function v6Private(g: number[]): boolean {
  const v4at = (i: number) => [g[i]! >> 8, g[i]! & 255, g[i + 1]! >> 8, g[i + 1]! & 255]
  const zero = (from: number, to: number) => g.slice(from, to).every((x) => x === 0)
  // ::ffff:a.b.c.d (mapeada), ::ffff:0:a.b.c.d (traducida) y 64:ff9b::/96 (NAT64): decide la IPv4 incrustada
  if (zero(0, 5) && g[5] === 0xffff) return v4Private(v4at(6))
  if (zero(0, 4) && g[4] === 0xffff && g[5] === 0) return v4Private(v4at(6))
  if (g[0] === 0x64 && g[1] === 0xff9b && zero(2, 6)) return v4Private(v4at(6))
  // 2002::/16 (6to4): la IPv4 va en los bits 16 a 47
  if (g[0] === 0x2002) return v4Private(v4at(1))
  // fuera de 2000::/3 (unicast global) nada es público: ::, ::1, ::a.b.c.d, fc00::/7, fe80::/10, fec0::/10, ff00::/8…
  if ((g[0]! & 0xe000) !== 0x2000) return true
  // dentro: 2001::/23 (Teredo y demás asignaciones del IETF), 2001:db8::/32 y 3fff::/20 (documentación)
  return (g[0] === 0x2001 && (g[1]! < 0x200 || g[1] === 0xdb8)) || (g[0] === 0x3fff && g[1]! < 0x1000)
}

/** ¿Es una dirección privada, loopback, de enlace local, reservada o de metadatos? (v4 en cualquier forma y v6, también las
 *  que llevan una IPv4 incrustada). Lo que no es una dirección cuenta como no pública: no se puede comprobar. */
export function isPrivateAddress(ip0: string): boolean {
  const ip = normalizeHost(ip0)
  const v6 = parseIPv6(ip)
  if (v6) return v6Private(v6)
  const v4 = parseIPv4(ip)
  return v4 ? v4Private(v4) : true
}

export const isIpLiteral = (host: string): boolean => parseIPv6(host) !== null || parseIPv4(normalizeHost(host)) !== null

/** localhost, *.localhost y las direcciones loopback (127/8, ::1 y ::ffff:127.x), en cualquier forma. */
export function isLoopbackHost(host: string): boolean {
  const h = normalizeHost(host)
  if (h === "localhost" || h.endsWith(".localhost")) return true
  const v6 = parseIPv6(h)
  if (v6) return (v6.slice(0, 7).every((x) => x === 0) && v6[7] === 1) || (v6.slice(0, 5).every((x) => x === 0) && v6[5] === 0xffff && v6[6]! >> 8 === 127)
  return parseIPv4(h)?.[0] === 127
}

/** Nombres de los servicios de metadatos de las nubes (además de su dirección, que ya es de enlace local). */
const METADATA_HOSTS = new Set(["metadata.google.internal", "metadata.goog", "metadata", "instance-data", "instance-data.ec2.internal"])

async function resolveOrDeny(host: string, resolve: Resolver): Promise<string[]> {
  let addrs: string[]
  try {
    addrs = await resolve(host)
  } catch (e) {
    // con el código del resolutor (ENOTFOUND, EAI_AGAIN…): link-check distingue un nombre que no existe de una falla pasajera
    const code = (e as { code?: unknown } | null)?.code
    throw new EgressDenied(`cannot resolve ${host}${typeof code === "string" && /^[A-Z0-9_]{2,40}$/.test(code) ? ` (${code})` : ""}`)
  }
  if (addrs.length === 0) throw new EgressDenied(`cannot resolve ${host}`)
  return addrs
}

/** Lanza EgressDenied si la URL apunta (o resuelve) a una dirección no pública. `allowLoopback`: localhost con permiso explícito. */
export async function checkPublicUrl(url: URL, o: { resolve: Resolver; allowLoopback?: boolean }): Promise<void> {
  const host = normalizeHost(url.hostname)
  if (!host) throw new EgressDenied("the URL has no host")
  const literal = isIpLiteral(host)
  if (isLoopbackHost(host)) {
    if (!o.allowLoopback) throw new EgressDenied(`localhost needs an explicit permission (${url.host})`)
    if (literal || host === "localhost") return
    // "algo.localhost" lo resuelve el sistema (puede preguntar al DNS): solo vale si todas sus direcciones son loopback
    const addrs = await resolveOrDeny(host, o.resolve)
    if (!addrs.every(isLoopbackHost)) throw new EgressDenied(`${host} does not point to this machine (private or public address)`)
    return
  }
  if (METADATA_HOSTS.has(host)) throw new EgressDenied(`${host} is a cloud metadata address (private)`)
  if (literal) {
    if (isPrivateAddress(host)) throw new EgressDenied(`${host} is a private or reserved address`)
    return
  }
  const addrs = await resolveOrDeny(host, o.resolve)
  const bad = addrs.find(isPrivateAddress)
  if (bad !== undefined) throw new EgressDenied(`${host} points to a private or reserved address (${bad})`)
}
