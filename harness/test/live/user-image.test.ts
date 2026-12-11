// En vivo (SP6 §3.2): una imagen del usuario llega en línea a un proveedor propio que la declara en `vision` (freeai en
// la configuración de Rodrigo) y el modelo la describe. Solo con CHIMP_LIVE=1, la llave y un modelo con visión en la
// configuración; una petición.
import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { defaultConfig } from "../../src/config"
import type { ContentPart } from "../../src/core/conversation"
import { Agent } from "../../src/core/loop"
import { storeImage } from "../../src/images"
import { PermissionPolicy } from "../../src/permissions"
import { CloudSession } from "../../src/providers/cloud"
import { ToolRegistry } from "../../src/tools/registry"
import { pinnedRouter } from "../fixtures/pinned-router"
import { startFake, tempDir } from "../helpers"
import { config, hasProvider, live, liveProvider } from "./common"

const seeing = Object.entries(config.providers).flatMap(([id, p]) => (p.vision?.length && hasProvider(id) ? [{ id, model: p.vision[0]! }] : []))

describe.skipIf(!live || seeing.length === 0)("live: a user image reaches a custom provider that sees", () => {
  test("the model describes site/assets/og.png", async () => {
    const { id, model } = seeing[0]!
    const p = liveProvider(id)
    await p.refreshModels()
    const dir = tempDir()
    const ref = storeImage(new Uint8Array(readFileSync(join(import.meta.dir, "..", "..", "..", "site", "assets", "og.png"))), join(dir, "images"))
    const cfg = defaultConfig({ HOME: dir })
    const engine = await startFake({ responses: [], ctx: 32768 })
    const agent = new Agent({ engine, tools: new ToolRegistry(), policy: new PermissionPolicy(cfg.permissions, dir), config: cfg, cwd: dir, system: "x", ask: async () => "once", emit: () => {} })
    try {
      await agent.init()
      const router = pinnedRouter(p, `${id}:${model}`)
      agent.useSession((h) => new CloudSession(h, { router, system: () => "You are a helpful assistant.", maxTokens: 2048, outputLimit: () => ({ chars: 4000, lines: 200 }) }))
      expect(p.sees(model)).toBe(true)
      const parts: ContentPart[] = [{ type: "image", ref, alt: "Image #1" }]
      const reason = await agent.send("What project name is written in [Image #1]? Answer in one short sentence.", { parts })
      const answer = agent.messages.at(-1)!.content
      console.log(`live ${id}:${model} user image → ${answer.slice(0, 200)}`)
      expect(reason).toBe("done")
      expect(answer.toLowerCase()).toContain("chimp")
    } finally {
      await engine.quit()
    }
  }, 180_000)
})
