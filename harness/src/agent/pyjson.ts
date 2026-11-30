// JSON como lo escribe `json.dumps(x, ensure_ascii=False)` de Python (el filtro `tojson` de la
// plantilla de Qwen3): separadores ", " y ": ", sin escapar lo que no es ASCII.

/** Número como lo escribe Python: enteros seguros como `int`; el resto como `repr(float)`
 * (`1.5`, `1e-07`, `1e+21`, `1e+16`; exponente cuando exp < -4 o >= 16).
 * Limitación: tras JSON.parse JS no distingue 1 de 1.0, así que 1.0 sale "1". Por eso las llamadas
 * que vienen del modelo se re-renderizan con su texto crudo (`rawArguments`), no con esto. */
export function pyNumber(n: number): string {
  if (Number.isSafeInteger(n)) return Object.is(n, -0) ? "-0.0" : String(n)
  const [mant, ex] = n.toExponential().split("e") as [string, string]
  const e = Number(ex)
  const neg = mant.startsWith("-")
  const digits = mant.replace("-", "").replace(".", "")
  const sign = neg ? "-" : ""
  if (e < -4 || e >= 16) {
    const m = digits.length > 1 ? digits[0] + "." + digits.slice(1) : digits
    return `${sign}${m}e${e < 0 ? "-" : "+"}${String(Math.abs(e)).padStart(2, "0")}`
  }
  if (e < 0) return `${sign}0.${"0".repeat(-e - 1)}${digits}`
  if (digits.length <= e + 1) return `${sign}${digits}${"0".repeat(e + 1 - digits.length)}.0`
  return `${sign}${digits.slice(0, e + 1)}.${digits.slice(e + 1)}`
}

export function pyJson(value: unknown): string {
  if (value === null || value === undefined) return "null"
  if (typeof value === "string") return JSON.stringify(value)
  if (typeof value === "boolean") return value ? "true" : "false"
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return value > 0 ? "Infinity" : value < 0 ? "-Infinity" : "NaN"
    return pyNumber(value)
  }
  if (Array.isArray(value)) return "[" + value.map(pyJson).join(", ") + "]"
  if (typeof value === "object") {
    const parts = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .map(([k, v]) => JSON.stringify(k) + ": " + pyJson(v))
    return "{" + parts.join(", ") + "}"
  }
  return JSON.stringify(String(value))
}
