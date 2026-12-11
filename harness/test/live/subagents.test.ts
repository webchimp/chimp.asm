// En vivo (SP6 §4): el controlador real con la configuración, las llaves y el consentimiento del usuario; el modelo pide
// dos subagentes explore en una misma respuesta y corren en paralelo contra la nube. Solo con CHIMP_LIVE=1 y alguna
// llave; varias peticiones. Trabaja sobre una copia mínima del proyecto (solo lectura).
import { afterAll, describe, expect, test } from "bun:test"
import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { Controller } from "../../src/app/controller"
import { Catalog } from "../../src/catalog/models-dev"
import { createEgress } from "../../src/net/egress"
import { ConsentStore, consentPath, PrivacyState } from "../../src/privacy"
import { ProviderSet } from "../../src/providers/registry"
import { SessionStore } from "../../src/sessions"
import { initialState, UiStore, type UiAction } from "../../src/ui/state"
import { fakeCommand, tempDir } from "../helpers"
import { config, live, secrets } from "./common"

const controllers: Controller[] = []
afterAll(async () => {
  for (const c of controllers) await c.exit()
})

describe.skipIf(!live || !secrets || secrets.values().length === 0)("live: subagents", () => {
  test("two explore tasks in one response run in parallel and their reports reach the parent", async () => {
    const root = tempDir()
    mkdirSync(join(root, "src"))
    writeFileSync(join(root, "src", "alpha.ts"), "export const ALPHA_CODE = 'mango-7'\n")
    writeFileSync(join(root, "src", "beta.py"), "BETA_CODE = 'kiwi-42'\n")
    const store = new UiStore(initialState({ cwd: root, model: "live", theme: "tokyo-night", think: false, expectedLoadMs: 1000, now: 0 }))
    const actions: UiAction[] = []
    const dispatch = store.dispatch
    store.dispatch = (a) => {
      actions.push(a)
      dispatch(a)
    }
    const consent = new ConsentStore(consentPath())
    const privacy = new PrivacyState({ level: "any", source: "live test" })
    const egress = createEgress({ level: () => privacy.level, consent: async (p) => consent.get(p) === true, secretValues: () => secrets!.values(), webInLocal: false })
    const home = tempDir()
    const catalog = new Catalog({ bundledPath: join(home, "none.json"), cachePath: join(home, "cache.json"), level: () => privacy.level })
    const providers = new ProviderSet({ secrets: secrets!, egress, level: () => privacy.level, catalog, config })
    const c = new Controller({
      config: { ...config, engine: { start: "never" } },
      cwd: root,
      engineCommand: fakeCommand({ responses: [], ctx: 32768 }),
      store,
      sessions: new SessionStore(join(tempDir(), "sessions")),
      statePath: join(tempDir(), "state.json"),
      dataDir: tempDir("chimp-data-"),
      protectedDirs: [join(home, ".config", "chimp")],
      secrets: secrets!,
      privacy,
      consent,
      egress,
      catalog,
      providers,
      onExit: () => {},
    })
    controllers.push(c)
    await c.start()
    const t0 = performance.now()
    c.submit(
      "Use the task tool TWICE in your next response, in parallel, both with type explore: one subagent must read src/alpha.ts and report the value of ALPHA_CODE; the other must read src/beta.py and report the value of BETA_CODE. Then tell me both values.",
    )
    const until = Date.now() + 240_000
    await Bun.sleep(50)
    while (Date.now() < until) {
      const p = store.getState().permission
      if (p) c.answerPermission("once")
      if (!c.busy && !p) break
      await Bun.sleep(50)
    }
    const wall = Math.round(performance.now() - t0)
    const starts = actions.filter((a) => a.type === "tool-start" && (a as { name?: string }).name === "task")
    const subs = actions.filter((a) => a.type === "subagent")
    const answer = c.agent!.messages.at(-1)!.content
    console.log(`live subagents: ${starts.length} task calls · ${subs.length} wrapped child events · ${wall} ms · answer: ${answer.slice(0, 200)}`)
    for (const m of c.agent!.messages.filter((x) => x.role === "tool")) console.log(`  result: ${m.content.split("\n").at(-1)}`)
    expect(starts.length).toBeGreaterThanOrEqual(2)
    expect(answer).toContain("mango-7")
    expect(answer).toContain("kiwi-42")
  }, 300_000)
})
