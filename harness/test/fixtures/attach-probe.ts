// /attach con un renderer real (test/term-pane.test.ts lo corre dentro de un pty de `script`): runSuspended suspende
// OpenTUI, corre un hijo que lee 6 bytes de la terminal (en lugar de `tmux attach`) y la restaura; después, las teclas
// vuelven a OpenTUI. Escribe en $OUT.json lo que vio cada uno.
import { createCliRenderer } from "@opentui/core"
import { runSuspended } from "../../src/ui/suspend"

const out = process.env.OUT!
const r = await createCliRenderer({ exitOnCtrlC: false, useMouse: true, targetFps: 30 })
const keys: string[] = []
r.keyInput.on("keypress", (k: { sequence?: string; name?: string }) => keys.push(k.sequence ?? k.name ?? "?"))
await Bun.sleep(300)
// avisa al lado de la prueba cuándo mandar la entrada del hijo y cuándo la de chimp
await Bun.write(out + ".suspending", "1")
const code = await runSuspended(r, ["/bin/sh", "-c", 'stty raw -echo; head -c 6 > "$OUT.child"; stty sane; exit 7'], { PATH: "/usr/bin:/bin", OUT: out })
await Bun.write(out + ".resumed", "1")
const until = Date.now() + 5000
while (keys.join("") !== "xyz" && Date.now() < until) await Bun.sleep(50)
r.destroy()
await Bun.write(out + ".json", JSON.stringify({ code, keys }))
process.exit(0)
