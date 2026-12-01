// El error de una petición negada por la salida única (net/egress.ts). Vive aparte para que url-safety.ts lo use sin ciclo.
export class EgressDenied extends Error {
  constructor(readonly reason: string) {
    super(`network access denied: ${reason}`)
    this.name = "EgressDenied"
  }
}
