// El error de una petición negada por la salida única (net/egress.ts). Vive aparte para que url-safety.ts lo use sin ciclo.
export class EgressDenied extends Error {
  /** `consent`: el proveedor cuyo consentimiento se negó (un "no" o un Esc en el diálogo): el ruteo lo deja fuera del turno. */
  constructor(
    readonly reason: string,
    readonly consent?: string,
  ) {
    super(`network access denied: ${reason}`)
    this.name = "EgressDenied"
  }
}
