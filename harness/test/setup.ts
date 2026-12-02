// Precargado por bunfig.toml en cada `bun test`: un `afterAll` aquí es global (corre una vez, cuando terminan todos los
// archivos) y borra los temporales de la corrida (ver tempDir() en helpers.ts).
import { afterAll } from "bun:test"
import { cleanupTempDirs } from "./helpers"

afterAll(cleanupTempDirs)
