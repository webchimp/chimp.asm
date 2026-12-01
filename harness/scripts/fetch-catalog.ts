// Genera assets/models.json desde https://models.dev/api.json (MIT), filtrado a los proveedores de chimp. Uso:
// bun run fetch-catalog. La licencia de models.dev va en assets/models.LICENSE.
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import { MODELS_DEV_URL, parseModelsDev } from "../src/catalog/models-dev"

const r = await fetch(MODELS_DEV_URL)
if (!r.ok) throw new Error(`models.dev: HTTP ${r.status}`)
const providers = parseModelsDev(await r.json())
const out = { source: MODELS_DEV_URL, license: "MIT (see models.LICENSE)", fetchedAt: new Date().toISOString().slice(0, 10), providers }
writeFileSync(join(import.meta.dir, "..", "assets", "models.json"), JSON.stringify(out, null, 1) + "\n")
console.log(Object.entries(providers).map(([p, m]) => `${p}: ${Object.keys(m).length}`).join(", "))
