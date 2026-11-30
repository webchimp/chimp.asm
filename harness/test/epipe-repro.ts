// Repro del revisor, ejecutado como proceso aparte por client-robustness.test.ts: un motor que muere
// sin leer un FEED de 4 MiB no debe dejar rechazos no manejados ni tumbar el proceso.
import { EngineClient, EngineCrashed } from "../src/engine/client"

process.on("unhandledRejection", (e) => console.log("unhandledRejection:", String(e)))
process.on("uncaughtException", (e) => console.log("uncaughtException:", String(e)))
const c = await EngineClient.start({ command: ["bash", "-c", "echo 'READY ctx=8 vocab=1 threads=1'; sleep 0.2; exit 4"] })
const e = await c.feed("x".repeat(4 * 1024 * 1024)).catch((x) => x)
console.log("feed ->", e instanceof EngineCrashed ? "EngineCrashed " + (e as Error).message : e)
await Bun.sleep(300)
console.log("proceso sigue vivo")
