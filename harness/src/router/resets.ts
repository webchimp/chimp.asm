// Reinicios de cuotas diarias (spec SP5 §8.6): Gemini a medianoche del Pacífico (con horario de verano), Cloudflare y
// OpenRouter a las 00:00 UTC; los demás, 24 h después (o lo que diga su encabezado, que gana en applyError).
// Módulo hoja: el perfil de OpenRouter importa nextUtcMidnight de aquí (una sola fuente).

/** Desfase del Pacífico en minutos (−480 o −420) en el instante `t`. */
function pacificOffsetMin(t: number): number {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone: "America/Los_Angeles", timeZoneName: "shortOffset" }).formatToParts(new Date(t))
  const m = /GMT([+-]\d+)(?::(\d+))?/.exec(parts.find((p) => p.type === "timeZoneName")?.value ?? "")
  return m ? Number(m[1]) * 60 + Math.sign(Number(m[1])) * Number(m[2] ?? 0) : -480
}

export function nextPacificMidnight(now: number): number {
  const off = pacificOffsetMin(now)
  const local = new Date(now + off * 60_000)
  const midnightLocal = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate() + 1)
  // el desfase puede cambiar esa noche: se recalcula en el instante resultante
  return midnightLocal - pacificOffsetMin(midnightLocal - off * 60_000) * 60_000
}

export function nextUtcMidnight(now: number): number {
  const d = new Date(now)
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1)
}

export function dailyResetAt(provider: string, now: number): number {
  if (provider === "gemini") return nextPacificMidnight(now)
  if (provider === "cloudflare" || provider === "openrouter") return nextUtcMidnight(now)
  return now + 86_400_000
}
