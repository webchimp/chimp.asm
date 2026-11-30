// JSON como lo escribe `json.dumps(x, ensure_ascii=False)` de Python (el filtro `tojson` de la
// plantilla de Qwen3): separadores ", " y ": ", sin escapar lo que no es ASCII.

export function pyJson(value: unknown): string {
  if (value === null || value === undefined) return "null"
  if (typeof value === "string") return JSON.stringify(value)
  if (typeof value === "boolean") return value ? "true" : "false"
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return value > 0 ? "Infinity" : value < 0 ? "-Infinity" : "NaN"
    return JSON.stringify(value)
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
