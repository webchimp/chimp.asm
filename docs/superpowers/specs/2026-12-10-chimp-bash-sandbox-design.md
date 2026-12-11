# chimp — sandbox para bash (sub-proyecto 8)

**Fecha:** 2026-12-10
**Estado:** diseño aprobado por dirección (Rodrigo: "sandbox para bash me encanta"); se construye después de SP7 bloque 1
**Relacionado:** `.superpowers/research/2026-12-10-feature-gaps.md` (#3), `harness/src/tools/bash.ts` (`launch()`),
`harness/src/tools/jobs.ts`, `harness/src/permissions.ts`

## 1. Objetivo

Que un comando de `bash` que corre el modelo (también en modo bypass, con 1000 pasos y sin nadie mirando) no pueda
dañar nada fuera del proyecto ni leer secretos, sin estorbar el trabajo normal (instalar dependencias, compilar, correr
pruebas, levantar servidores). Hoy la única barrera es la lectura del texto del comando (`bashRail`), que es de mejor
esfuerzo.

Comprobado en la máquina de Rodrigo (10 dic): Ubuntu 24.04.4 en WSL2 (kernel 6.18), `bwrap` 0.9.0 corre sin
privilegios (`bwrap --ro-bind / / --dev /dev true` → 0).

Fuera de alcance: sandbox para hooks, verificadores y formateadores (los configura el usuario), Windows nativo, macOS
(seatbelt), filtrado de red por dominio (posible después con un proxy).

## 2. La jaula

Todo comando de la herramienta `bash` — normal, `run_in_background` (trabajos) y las líneas `!` de skills y comandos —
corre como `setsid bwrap <opciones> -- bash -c -- <comando>` (el `setsid` de hoy queda por fuera, así `killGroup`,
`sessionMembers` y los puertos siguen funcionando: NO se separa el espacio de procesos).

- Sistema de archivos: `--ro-bind / /` (todo de solo lectura, incluido `/mnt/c`), `--dev /dev`, `--proc /proc`.
- Escribibles (`--bind X X`): la raíz del proyecto, la carpeta de trabajo si está fuera de ella, `/tmp`, y las cachés de
  herramientas que existan en HOME (lista por omisión: `~/.cache`, `~/.npm`, `~/.bun/install/cache`, `~/.yarn`,
  `~/.pnpm-store`, `~/.cargo/registry`, `~/.cargo/git`, `~/go/pkg`, `~/.m2`, `~/.gradle`) + `sandbox.writable` del usuario.
- Ocultos (`--tmpfs` encima, el comando ve una carpeta vacía): la configuración de chimp (`~/.config/chimp`, llaves y
  consentimiento), `~/.ssh`, `~/.aws`, `~/.gnupg`, `~/.config/gh`, `~/.docker`, `~/.kube`, `~/.netrc` (archivo: se
  enmascara con un archivo vacío) + `sandbox.hidden` del usuario. Los datos de chimp (`~/.local/share/chimp`, sesiones y
  respaldos de /undo) quedan de solo lectura.
- Red: encendida por omisión (`npm install`, `curl`); `sandbox.network: false` agrega `--unshare-net`.
- `--die-with-parent`: si chimp muere, la jaula también (los trabajos en segundo plano ya se manejan aparte: revisar que
  sigan funcionando como hoy).
- El entorno es el de hoy (sin llaves; `launch()` ya lo limpia).

### 2.1 Endurecimiento tras la revisión de seguridad (10 dic, salidas comprobadas en WSL)

- **Interop de WSL:** `--tmpfs /run/WSL` y sin `WSL_INTEROP`/`WSLENV` en el entorno (dentro de la jaula `cmd.exe` corría sin
  jaula). Los `.exe` de Windows no corren en la jaula; para eso, `sandbox: false`.
- **Bus de sesión y runtime del usuario:** `--tmpfs` sobre `XDG_RUNTIME_DIR` (`/run/user/<uid>`) y sin
  `DBUS_SESSION_BUS_ADDRESS`/`XDG_RUNTIME_DIR` (`systemd-run --user` salía de la jaula).
- **Sockets:** `/var/run/docker.sock` y `/run/docker.sock` tapados; sin `DOCKER_HOST`, `SSH_AUTH_SOCK`, `TMUX`,
  `VSCODE_IPC_HOOK*`, `DISPLAY`, `WAYLAND_DISPLAY` en el entorno.
- **`/mnt` (Windows) oculto entero** con tmpfs, salvo el proyecto/la carpeta de trabajo si viven ahí (se montan encima).
  Ahí están `C:\Users\<u>\.ssh` y otras llaves de Windows.
- **`/tmp` privado por sesión:** una carpeta de chimp por sesión (`$TMPDIR/chimp-sbx-<sesión>`) se monta como `/tmp` (la
  comparten los comandos y trabajos de la misma sesión); el `/tmp` real no se ve.
- **Escribibles:** solo la raíz del proyecto y la carpeta de trabajo de la SESIÓN. El parámetro `cwd` de la herramienta
  solo cambia el directorio (`--chdir`), nunca agrega escritura.
- **Persistencia:** `<proyecto>/.git/hooks` y `<proyecto>/.git/config` de solo lectura; de `~/.gradle` solo `caches` y
  `wrapper`; `~/.npm/_npx` fuera de los escribibles.
- **Ocultos ampliados:** además de los de §2, `~/.claude`, `~/.git-credentials`, `~/.config/git/credentials`, `~/.npmrc`,
  `~/.yarnrc.yml`, `~/.pypirc`, `~/.cargo/credentials.toml`, `~/.config/gcloud`, `~/.azure`, `~/.vault-token`,
  `~/.local/share/keyrings`, `~/.password-store`, `~/.config/op`, `~/.terraform.d`, `~/.bash_history`, y la carpeta REAL de
  configuración de chimp (`chimpConfigDir()`, respeta `XDG_CONFIG_HOME`). Las máscaras son de solo lectura; los archivos
  ocultos se tapan con un archivo vacío de solo lectura.
- `--disable-userns`; la prueba de arranque también prueba `--unshare-net` cuando la red está apagada.
- `sandboxHint` reconoce también "Host key verification failed", "Could not resolve host" y "Network is unreachable".

## 3. Configuración

`sandbox: { mode: "auto" | "on" | "off", network: true, writable: [], hidden: [] }` (solo configuración del usuario; la
del proyecto no puede apagarlo ni ampliarlo).

- `auto` (por omisión): se usa si `bwrap` existe y pasa una prueba rápida al arrancar (una vez, cacheada); si no, un aviso
  una sola vez ("bash runs without a sandbox: install bubblewrap") y se sigue sin jaula.
- `on`: si `bwrap` no sirve, los comandos de `bash` fallan con el motivo (para quien no quiere correr sin jaula).
- `off`: como hoy.
- `--doctor` dice el estado del sandbox (disponible, modo, red).

## 4. Salir de la jaula

Algunos comandos necesitan lo que la jaula esconde (`git push` por SSH, `gh`, `docker`, `sudo`, escribir fuera del
proyecto). La herramienta `bash` gana el parámetro `sandbox: false` (en inglés en la descripción: "run outside the
sandbox; always asks the user"):

- Pide permiso SIEMPRE (pregunta "sticky": ni `auto` ni una regla `allow` la aflojan; en bypass se contesta sola pero el
  diálogo/registro dice "⚠ outside the sandbox").
- Cuando un comando falla dentro de la jaula con señales típicas (EROFS "Read-only file system", "Permission denied" en
  una ruta fuera de los escribibles, una carpeta oculta), la salida agrega una línea: "This ran inside chimp's sandbox
  (read-only outside the project; ~/.ssh and keys hidden). If it really needs that, rerun with sandbox: false (asks the
  user)."

## 5. Interfaz

- La tarjeta de bash muestra `⛉` (o similar) cuando corrió en la jaula y `⚠ unsandboxed` cuando no.
- La cabecera / `/permissions` dicen si el sandbox está activo; el aviso de arranque del modo bypass menciona si hay jaula.

## 6. Pruebas

- Unidad: armado de argumentos de `bwrap` (escribibles existentes, ocultos, red, rutas con espacios, proyecto fuera de
  HOME, cwd fuera del proyecto), modo auto/on/off, `sandbox: false` siempre pregunta (también en auto y con reglas allow;
  bypass contesta y marca).
- Integración real (se saltan si `bwrap` no sirve): escribir en el proyecto funciona; escribir en `$HOME/x` o en `/mnt/c`
  falla con EROFS y la línea de ayuda; leer `~/.config/chimp/secrets.json` no encuentra el archivo; `~/.ssh` vacío; con
  `network: false` un `curl` a 127.0.0.1 de un servidor de prueba falla; un trabajo en segundo plano corre en la jaula y
  `job_kill`/Esc lo matan; los puertos de un servidor en la jaula se siguen detectando.
- Rendimiento: el costo de arrancar `bwrap` por comando (medir; esperado < 20 ms).
