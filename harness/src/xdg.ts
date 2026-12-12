// Carpetas base XDG de chimp. Módulo hoja (solo node:*): config.ts y secrets.ts lo importan sin crear un ciclo
// (config.ts → tools/registry → tools/bash.ts → secrets.ts).
import { homedir } from "node:os"
import { isAbsolute, join } from "node:path"

/** Una variable XDG_* solo vale si es una ruta absoluta (especificación XDG): una relativa ("XDG_CONFIG_HOME=.cfg",
 * p. ej. desde un .env del proyecto) apuntaría a una carpeta del repositorio, así que se ignora. */
export function xdgBase(v: string | undefined): string | undefined {
  return v && isAbsolute(v) ? v : undefined
}

/** La carpeta de configuración de chimp: $XDG_CONFIG_HOME/chimp (solo si es absoluta) o ~/.config/chimp. */
export function chimpConfigDir(env: Record<string, string | undefined> = process.env): string {
  return join(xdgBase(env.XDG_CONFIG_HOME) ?? join(env.HOME ?? homedir(), ".config"), "chimp")
}

/** La carpeta de datos de chimp: $XDG_DATA_HOME/chimp (solo si es absoluta) o ~/.local/share/chimp. */
export function chimpDataDir(env: Record<string, string | undefined> = process.env): string {
  return join(xdgBase(env.XDG_DATA_HOME) ?? join(env.HOME ?? homedir(), ".local", "share"), "chimp")
}

/** La carpeta de estado de chimp: $XDG_STATE_HOME/chimp (solo si es absoluta) o ~/.local/state/chimp. La jaula la tapa
 * entera (ahí viven los sockets de tmux de las sesiones de terminal). */
export function chimpStateDir(env: Record<string, string | undefined> = process.env): string {
  return join(xdgBase(env.XDG_STATE_HOME) ?? join(env.HOME ?? homedir(), ".local", "state"), "chimp")
}

/** La carpeta de los servidores de tmux de chimp (un socket y una carpeta de ventanas por proyecto): <estado>/tmux. */
export function chimpTmuxDir(env: Record<string, string | undefined> = process.env): string {
  return join(chimpStateDir(env), "tmux")
}
