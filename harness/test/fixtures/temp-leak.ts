// Una corrida de bun test en miniatura (temp-cleanup.test.ts la lanza con su propio TMPDIR): crea temporales con
// tempDir() y fakeCommand(), uno con una subcarpeta sin permiso de escritura, y no borra nada por su cuenta.
import { expect, test } from "bun:test"
import { chmodSync, existsSync, mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { fakeCommand, tempDir } from "../helpers"

test("leaves temporary folders behind", () => {
  const a = tempDir()
  writeFileSync(join(a, "f.txt"), "x")
  const b = tempDir("chimp-ro-")
  mkdirSync(join(b, "locked"))
  writeFileSync(join(b, "locked", "f.txt"), "x")
  chmodSync(join(b, "locked"), 0o500)
  fakeCommand({ responses: ["hi"] })
  expect(existsSync(a) && existsSync(b)).toBe(true)
})
