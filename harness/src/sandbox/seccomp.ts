// El filtro seccomp de la jaula (SP8 §2.2): BPF clásico generado aquí, sin libseccomp. Niega `socket(AF_VSOCK, …)` con
// EAFNOSUPPORT (en WSL el vsock lleva al anfitrión de Windows, fuera de la jaula) y `io_uring_setup` con ENOSYS (con
// io_uring un IORING_OP_SOCKET crearía el socket sin pasar por el filtro; quien lo usa, como libuv, vuelve a las llamadas
// normales). Todo lo demás pasa (permitir por omisión), también en arquitecturas que el filtro no conoce.
//
// Arquitecturas: x86_64 (y su ABI x32), i386 (las de 32 bits en un kernel de 64), aarch64 y arm. En i386 `socketcall`
// lleva los argumentos en memoria (el filtro no los ve): se niega su SYS_SOCKET entero (glibc de 32 bits sin socket
// directo se queda sin crear sockets; en WSL casi no hay binarios de 32 bits).
//
// bwrap lo lee de un descriptor (`--seccomp FD`): el programa se escribe a un archivo (prepareSandbox) y cada comando
// abre el suyo (openSeccomp), porque bwrap lo lee hasta el final y la posición del archivo se comparte.
import { endianness } from "node:os"

const AUDIT_ARCH_X86_64 = 0xc000003e
const AUDIT_ARCH_I386 = 0x40000003
const AUDIT_ARCH_AARCH64 = 0xc00000b7
const AUDIT_ARCH_ARM = 0x40000028
const X32_BIT = 0x40000000

const AF_VSOCK = 40
const SYS_SOCKET = 1 // la subllamada de socketcall
const EAFNOSUPPORT = 97
const ENOSYS = 38

const SECCOMP_RET_ALLOW = 0x7fff0000
const SECCOMP_RET_ERRNO = 0x00050000

// clases y modos de BPF
const LD_W_ABS = 0x20 // BPF_LD | BPF_W | BPF_ABS
const JEQ_K = 0x15 // BPF_JMP | BPF_JEQ | BPF_K
const RET_K = 0x06 // BPF_RET | BPF_K

/** El descriptor con el que bwrap recibe el filtro (`--seccomp 3`): el cuarto de `stdio` al lanzar. */
export const SECCOMP_FD = 3

/** Una instrucción con saltos por etiqueta (se resuelven al ensamblar). */
interface Ins {
  label?: string
  code: number
  k: number
  jt?: string
  jf?: string
}

/** struct seccomp_data: nr (0), arch (4), instruction_pointer (8), args[6] (16…, de 8 bytes). */
const OFF_NR = 0
const OFF_ARCH = 4

/**
 * El programa (struct sock_filter[]: code u16, jt u8, jf u8, k u32, en el orden de bytes de la máquina). `le` elige el
 * orden (por omisión el de esta máquina); la mitad baja de args[0] está en 16 (little endian) o en 20 (big endian).
 */
export function seccompProgram(le = endianness() === "LE"): Uint8Array {
  const arg0 = le ? 16 : 20
  const ld = (off: number, label?: string): Ins => ({ label, code: LD_W_ABS, k: off })
  const jeq = (k: number, jt: string, label?: string): Ins => ({ label, code: JEQ_K, k, jt, jf: undefined })
  const ret = (k: number, label?: string): Ins => ({ label, code: RET_K, k })
  const allow = ret(SECCOMP_RET_ALLOW)
  const prog: Ins[] = [
    ld(OFF_ARCH),
    jeq(AUDIT_ARCH_X86_64, "x86_64"),
    jeq(AUDIT_ARCH_AARCH64, "aarch64"),
    jeq(AUDIT_ARCH_I386, "i386"),
    jeq(AUDIT_ARCH_ARM, "arm"),
    allow,
    ld(OFF_NR, "x86_64"),
    jeq(41, "domain"),
    jeq(X32_BIT | 41, "domain"),
    jeq(425, "nosys"),
    jeq(X32_BIT | 425, "nosys"),
    { ...allow },
    ld(OFF_NR, "aarch64"),
    jeq(198, "domain"),
    jeq(425, "nosys"),
    { ...allow },
    ld(OFF_NR, "i386"),
    jeq(359, "domain"),
    jeq(102, "socketcall"),
    jeq(425, "nosys"),
    { ...allow },
    ld(OFF_NR, "arm"),
    jeq(281, "domain"),
    jeq(425, "nosys"),
    { ...allow },
    ld(arg0, "domain"),
    jeq(AF_VSOCK, "noaf"),
    { ...allow },
    ld(arg0, "socketcall"),
    jeq(SYS_SOCKET, "noaf"),
    { ...allow },
    ret(SECCOMP_RET_ERRNO | EAFNOSUPPORT, "noaf"),
    ret(SECCOMP_RET_ERRNO | ENOSYS, "nosys"),
  ]
  const at = new Map<string, number>()
  prog.forEach((ins, i) => {
    if (ins.label) at.set(ins.label, i)
  })
  const jump = (i: number, label: string | undefined): number => {
    if (label === undefined) return 0 // la siguiente instrucción
    const to = at.get(label)
    if (to === undefined || to <= i || to - i - 1 > 255) throw new Error(`seccomp: bad jump to ${label}`)
    return to - i - 1
  }
  const out = new Uint8Array(prog.length * 8)
  const v = new DataView(out.buffer)
  prog.forEach((ins, i) => {
    v.setUint16(i * 8, ins.code, le)
    v.setUint8(i * 8 + 2, jump(i, ins.jt))
    v.setUint8(i * 8 + 3, jump(i, ins.jf))
    v.setUint32(i * 8 + 4, ins.k >>> 0, le)
  })
  return out
}

/** Lo que el filtro responde a una llamada (para las pruebas: corre el programa sobre un struct seccomp_data). */
export function seccompVerdict(prog: Uint8Array, d: { arch: number; nr: number; args?: number[] }, le = true): number {
  const v = new DataView(prog.buffer, prog.byteOffset, prog.byteLength)
  const data = new DataView(new ArrayBuffer(64))
  data.setUint32(OFF_NR, d.nr >>> 0, le)
  data.setUint32(OFF_ARCH, d.arch >>> 0, le)
  ;(d.args ?? []).forEach((a, i) => {
    const off = 16 + i * 8
    data.setUint32(le ? off : off + 4, a >>> 0, le)
  })
  let acc = 0
  for (let pc = 0; pc * 8 < prog.byteLength; ) {
    const code = v.getUint16(pc * 8, le)
    const jt = v.getUint8(pc * 8 + 2)
    const jf = v.getUint8(pc * 8 + 3)
    const k = v.getUint32(pc * 8 + 4, le)
    if (code === LD_W_ABS) {
      acc = data.getUint32(k, le)
      pc++
    } else if (code === JEQ_K) pc += 1 + (acc === k ? jt : jf)
    else if (code === RET_K) return k
    else throw new Error(`seccomp: unknown instruction ${code}`)
  }
  throw new Error("seccomp: fell off the end")
}

export const SECCOMP = { AUDIT_ARCH_X86_64, AUDIT_ARCH_I386, AUDIT_ARCH_AARCH64, AUDIT_ARCH_ARM, SECCOMP_RET_ALLOW, SECCOMP_RET_ERRNO, EAFNOSUPPORT, ENOSYS, AF_VSOCK }
