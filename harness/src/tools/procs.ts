// Procesos de un comando de bash (su sesión, creada con setsid) y los puertos TCP en los que escuchan. Todo es de mejor
// esfuerzo y solo de Linux: se lee /proc (sin /proc, las listas salen vacías y se usa solo el grupo de procesos).
//
// - Miembros: los procesos cuya sesión o grupo es el pid del líder (setsid hace que pid = sesión = grupo). Un proceso que
//   llama a setsid otra vez (un demonio) ya no cuenta: ni se lista ni se mata. Los zombis no cuentan.
// - Puertos: /proc/net/tcp y /proc/net/tcp6 en estado LISTEN (0A), cruzados por inodo con los sockets abiertos en
//   /proc/<pid>/fd de cada miembro.
import { readdirSync, readFileSync, readlinkSync } from "node:fs"

/** Grupo, sesión y estado de un proceso (de /proc/<pid>/stat; el nombre va entre paréntesis y puede tener espacios). */
function procStat(pid: number): { state: string; pgrp: number; session: number } | null {
  let s: string
  try {
    s = readFileSync(`/proc/${pid}/stat`, "utf8")
  } catch {
    return null
  }
  const end = s.lastIndexOf(")")
  if (end < 0) return null
  const f = s.slice(end + 2).split(" ")
  // f[0] = estado, f[1] = ppid, f[2] = grupo, f[3] = sesión
  const pgrp = Number(f[2])
  const session = Number(f[3])
  if (!Number.isInteger(pgrp) || !Number.isInteger(session)) return null
  return { state: f[0] ?? "", pgrp, session }
}

/** ¿Hay /proc? (en Linux y WSL sí). */
export function hasProc(): boolean {
  try {
    readFileSync("/proc/self/stat")
    return true
  } catch {
    return false
  }
}

/** ¿`leader` puede ser el líder de una sesión o un grupo nuestro? Un entero mayor que 1: con 0, `kill(-0)` es el grupo
 * del que llama, y con 1, `kill(-1)` manda la señal a TODOS los procesos del usuario. */
export function validLeader(leader: number): boolean {
  return Number.isSafeInteger(leader) && leader > 1
}

/** Lanza si `leader` no es validLeader (antes de cualquier señal o consulta). */
function mustLeader(leader: number): void {
  if (!validLeader(leader)) throw new Error(`refusing to signal or watch process group ${String(leader)}: only a process group leader above 1`)
}

/** Los procesos vivos (no zombis) de la sesión o del grupo `leader` (ninguno si `leader` no es validLeader). */
export function sessionMembers(leader: number): number[] {
  if (!validLeader(leader)) return []
  let names: string[]
  try {
    names = readdirSync("/proc")
  } catch {
    return []
  }
  const out: number[] = []
  for (const n of names) {
    if (!/^\d+$/.test(n)) continue
    const pid = Number(n)
    const st = procStat(pid)
    if (!st || st.state === "Z" || st.state === "X") continue
    if (st.session === leader || st.pgrp === leader) out.push(pid)
  }
  return out
}

/** ¿Queda alguien en el grupo `pid`? (señal 0; cuenta zombis). */
export function groupAlive(pid: number): boolean {
  mustLeader(pid)
  try {
    process.kill(-pid, 0)
    return true
  } catch {
    return false
  }
}

/** ¿Queda algún proceso vivo de la sesión o del grupo? Con /proc, sin zombis; sin /proc, por el grupo. Lanza si `leader`
 * no es validLeader. */
export function sessionAlive(leader: number): boolean {
  mustLeader(leader)
  return hasProc() ? sessionMembers(leader).length > 0 : groupAlive(leader)
}

/** Manda `sig` al grupo y a cada miembro de la sesión (un hijo que cambió de grupo también la recibe). Lanza si `leader`
 * no es validLeader (nunca `kill(-1)` ni `kill(0)`). */
export function signalSession(leader: number, sig: NodeJS.Signals): void {
  mustLeader(leader)
  try {
    process.kill(-leader, sig)
  } catch {
    // el grupo ya no existe
  }
  for (const pid of sessionMembers(leader)) {
    try {
      process.kill(pid, sig)
    } catch {
      // ya terminó
    }
  }
}

/** Dirección IPv4 de /proc/net/tcp ("0100007F" → "127.0.0.1": 32 bits en orden del host, little-endian). */
function ipv4(hex: string): string {
  const n = parseInt(hex, 16) >>> 0
  return [n & 255, (n >>> 8) & 255, (n >>> 16) & 255, n >>> 24].join(".")
}

/** Dirección IPv6 de /proc/net/tcp6 (cuatro palabras de 32 bits, cada una little-endian), en forma corta. */
function ipv6(hex: string): string {
  const bytes: number[] = []
  for (let w = 0; w < 4; w++) {
    const word = hex.slice(w * 8, w * 8 + 8)
    for (let b = 3; b >= 0; b--) bytes.push(parseInt(word.slice(b * 2, b * 2 + 2), 16))
  }
  // ::ffff:a.b.c.d (un socket de IPv4 en uno de IPv6)
  if (bytes.slice(0, 10).every((b) => b === 0) && bytes[10] === 255 && bytes[11] === 255) return `::ffff:${bytes.slice(12).join(".")}`
  const groups: string[] = []
  for (let i = 0; i < 16; i += 2) groups.push(((bytes[i]! << 8) | bytes[i + 1]!).toString(16))
  // la racha más larga de ceros se escribe ::
  let best = -1
  let bestLen = 0
  for (let i = 0; i < 8; ) {
    if (groups[i] !== "0") {
      i++
      continue
    }
    let j = i
    while (j < 8 && groups[j] === "0") j++
    if (j - i > bestLen) {
      best = i
      bestLen = j - i
    }
    i = j
  }
  if (bestLen < 2) return groups.join(":")
  return `${groups.slice(0, best).join(":")}::${groups.slice(best + bestLen).join(":")}`
}

/** Sockets en LISTEN de /proc/net/tcp{,6}: inodo → "dirección:puerto" (IPv6 entre corchetes). */
function listeningSockets(): Map<string, string> {
  const out = new Map<string, string>()
  for (const [file, v6] of [
    ["/proc/net/tcp", false],
    ["/proc/net/tcp6", true],
  ] as const) {
    let text: string
    try {
      text = readFileSync(file, "utf8")
    } catch {
      continue
    }
    for (const line of text.split("\n").slice(1)) {
      const f = line.trim().split(/\s+/)
      // sl local rem st tx:rx tr:when retrnsmt uid timeout inode
      if (f.length < 10 || f[3] !== "0A") continue
      const [addr, port] = f[1]!.split(":")
      if (!addr || !port) continue
      const ip = v6 ? `[${ipv6(addr)}]` : ipv4(addr)
      const inode = f[9]!
      if (inode !== "0") out.set(inode, `${ip}:${parseInt(port, 16)}`)
    }
  }
  return out
}

/** Las direcciones en las que escuchan los procesos `pids` (sin repetir, ordenadas por puerto). */
export function listeningOf(pids: number[]): string[] {
  if (pids.length === 0) return []
  const socks = listeningSockets()
  if (socks.size === 0) return []
  const found = new Set<string>()
  for (const pid of pids) {
    let fds: string[]
    try {
      fds = readdirSync(`/proc/${pid}/fd`)
    } catch {
      continue
    }
    for (const fd of fds) {
      let link: string
      try {
        link = readlinkSync(`/proc/${pid}/fd/${fd}`)
      } catch {
        continue
      }
      const m = /^socket:\[(\d+)\]$/.exec(link)
      const a = m ? socks.get(m[1]!) : undefined
      if (a) found.add(a)
    }
  }
  return [...found].sort((x, y) => portOf(x) - portOf(y) || x.localeCompare(y))
}

/** El puerto de "dirección:puerto". */
export function portOf(addr: string): number {
  return Number(addr.slice(addr.lastIndexOf(":") + 1))
}

/** Las direcciones en las que escucha la sesión de `leader`. */
export function sessionPorts(leader: number): string[] {
  return listeningOf(sessionMembers(leader))
}
