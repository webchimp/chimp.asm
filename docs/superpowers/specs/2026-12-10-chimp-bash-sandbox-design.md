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

### 2.4 Ajuste (11 dic): la red de seguridad solo avisa — REEMPLAZA las acciones de §2.3

La revisión de la red de seguridad mostró que desactivar repos "nuevos" rompe usos legítimos (`git submodule update
--init` dejó el submódulo desactivado; un `git clone` del agente quedaría sin su config) y que cada acción que modifica
archivos abre carreras y casos raros. Decisión del controlador (Rodrigo puede revertirla): **la red de seguridad nunca
modifica nada**. Tras cada comando detecta repos nuevos (por `dev:ino`, nombres sin distinguir mayúsculas), punteros
`.git` nuevos, `commondir` nuevos y llaves o hooks peligrosos nuevos o cambiados, y AVISA con el detalle (nombres de llaves
y rutas, sin valores): un aviso en la transcripción con su nivel — "info" para un repo nuevo sin nada de riesgo (lo normal
de `git clone`, `git init` o un submódulo) y para un `.git` nuevo que lleva a un repo conocido; "warn" para otras llaves de
riesgo; "error" si hay llaves que ejecutan código (fsmonitor, hooksPath, sshCommand, filtros, textconv, include,
`commondir` hacia fuera) — y, con "warn" o "error", el hook `Notification` (kind nuevo `"git"`). El usuario decide. De las
llaves cuya subsección puede llevar un secreto (`url`, `credential`, `includeIf`, `remote`, `submodule`) el aviso solo da
la sección y el nombre (`url.<…>.insteadof`), y todo nombre lleva tope (~120 caracteres).

### 2.3 Decisión final sobre git (11 dic, Rodrigo: "Simplificar") — REEMPLAZA lo de git de §2.1 y §2.2

La cuarta revisión probó que en `/mnt` (drvfs, sin distinguir mayúsculas) `.GIT` brinca cualquier montaje sobre `.git`
(y sobre máscaras dentro del proyecto), que forzar el tope de la búsqueda deja todo abierto, y que la "neutralización"
podía borrar la configuración de repos reales. Además la jaula no puede ser más estricta que `write_file`/`edit_file`
(sin jaula; en bypass escriben `.git/config` sin preguntar). Decisión:

- **La jaula protege lo de FUERA del proyecto** (llaves, `~/.ssh`, Windows, sistema, sockets, `/run`, vsock, cachés del
  usuario, `~/.cache/chimp`). Eso quedó verificado en cuatro rondas.
- **Dentro del proyecto rige lo mismo que para las herramientas de archivos:** el proyecto (con su `.git`) es escribible;
  no hay perfil "git", ni `.git` de solo lectura, ni carpeta vacía en la raíz, ni búsqueda de `.git` anidados antes de
  cada comando.
- **Red de seguridad ligera (después de cada comando, asíncrona, con presupuesto de tiempo):**
  - Un registro por sesión de los repos conocidos (por `dev:ino` del `.git` resuelto), sembrado al arrancar con una
    búsqueda acotada que no bloquea la interfaz; los nombres se comparan sin distinguir mayúsculas.
  - Repo NUEVO (un `.git` cuyo `dev:ino` no estaba en el registro y que el comando creó): se desactiva moviendo su
    `config` a `config.chimp-disabled` y su `hooks` a `hooks.chimp-disabled` (nunca se borra nada) y se avisa.
  - Repo EXISTENTE con llaves peligrosas nuevas en su configuración (`core.fsmonitor`, `core.hooksPath`,
    `core.sshCommand`, `core.pager`, `filter.*`, `diff.*.textconv`/`command`, `include*`, `alias.*` nuevos, hooks nuevos
    o cambiados, un rebase/sequencer con `exec` nuevos): SOLO se avisa (aviso en la transcripción + hook `Notification`)
    con el detalle; chimp nunca modifica un repo que ya existía.
  - Un enlace o archivo `.git` nuevo que apunta a un repo existente: se quita el enlace/archivo nuevo (no el repo).
- **Riesgo residual documentado:** mientras corre un comando, un `git` de fuera (VS Code, el de Windows en `/mnt`) puede
  honrar lo que el comando planta antes de que chimp avise; archivos del proyecto que el usuario ejecuta después.
  Recomendación: proyectos en el disco de WSL (`~/…`, ext4) son más rápidos y distinguen mayúsculas.

### 2.2 Segunda revisión de seguridad (11 dic) y decisiones de Rodrigo

- **Git aparte (decisión de Rodrigo):** dentro de la jaula `.git` (y todo `.git` anidado o de submódulo, y `.git/modules`) es
  de solo lectura. Los comandos git que escriben (`add`, `commit`, `checkout`, `switch`, `restore`, `reset`, `stash`,
  `merge`, `rebase`, `cherry-pick`, `revert`, `tag`, `branch`, `fetch`, `pull`, `push`, `clone`, `init`, `rm`, `mv`,
  `apply`, `am`, `worktree`, `submodule`, `config`…) cuando el comando de bash es SOLO git (una o varias llamadas a git
  unidas por `&&`/`;`, sin otras herramientas) corren en un perfil "git" de la jaula con `.git` escribible; al terminar
  chimp revisa la integridad: sin `commondir`/`gitdir` nuevos o cambiados, sin `.git` nuevos en el árbol, `config` e
  `hooks` iguales (hash antes/después; si cambiaron, se restauran y se avisa), `info/attributes` sin filtros nuevos. Un
  comando mixto (git + otras cosas) corre en la jaula normal (`.git` de solo lectura) y, si falla por eso, la ayuda dice
  que separe el git.
- **Git, cuarta revisión (11 dic):** un `.git` que es enlace se clasifica y se vigila por su destino real (como lo monta
  bwrap) y, si la jaula cambia el enlace, vuelve a su destino. En el perfil git también quedan de solo lectura `commondir`,
  `gitdir` y `config.worktree` (los propios y los de cada worktree). La carpeta a la que lleva un archivo `.git` anidado
  también es de solo lectura. La búsqueda de `.git` nuevos recorre todo el árbol a lo ancho, solo con nombres de
  carpetas (en paralelo y sin bloquear en /mnt, tope de 300 ms; de las carpetas de dependencias solo mira su propio
  `.git`); si se corta, se avisa. Todo `.git` nuevo (carpeta, o el destino de un archivo/enlace dentro del proyecto) y
  toda carpeta de git nueva debajo de la del proyecto (submódulo, worktree) se **neutraliza**: se le quitan las llaves de
  config que corren algo (`core.fsmonitor`, `core.hooksPath`, `core.sshCommand`, `core.pager`, `core.editor`,
  `core.askPass`, `alias.*`, `filter.*`, `diff.*.textconv`, `diff.external`, `credential.helper`, `include.path`,
  `includeIf.*`, `uploadpack.packObjectsHook`, `sequence.editor`, `hook.*` y otras; con el git del sistema, fuera de la
  jaula; si git no la lee, la config se aparta entera) y se vacía su carpeta de hooks; un archivo o enlace `.git` que
  lleva fuera del proyecto (o a nada) se borra. Un proyecto sin `.git` recibe una carpeta vacía de solo lectura en su
  lugar (sin `git init` en la raíz; chimp quita la carpeta vacía al terminar), salvo `git init` / `git clone .` en el
  perfil git. Mientras un comando vive, `gitWatch` repite la revisión cada ~2 s. Después de un comando del perfil git, un
  `rebase-merge/`, `rebase-apply/` o `sequencer/` nuevo (o que ganó líneas `exec`) se termina con `--quit` (git del
  sistema, entorno mínimo, sin hooks ni fsmonitor): HEAD y los archivos quedan como están. La caché de la búsqueda de
  `.git` anidados (60 s) se renueva con cada foto y se vacía si aparece un `.git`.
- **Bypass (decisión de Rodrigo):** `sandbox: false` se aprueba solo como el resto de bypass, marcado `⚠ outside the
  sandbox` en la tarjeta y con el aviso de `notify`.
- **Enlaces en HOME:** un oculto que es enlace (p. ej. `~/.aws` → `/mnt/c/...`) se resuelve con `lstat`/`realpath`; si el
  destino ya queda tapado (dentro de `/mnt` o de otra máscara) no se monta nada encima; si no, se tapa el destino real. La
  prueba de arranque usa los montajes reales del usuario.
- **Lo de chimp, de solo lectura:** `<XDG_CACHE_HOME|~/.cache>/chimp` (navegador, caché de prefijo) nunca es escribible
  en la jaula.
- **Cachés de la jaula aparte:** los comandos de la jaula usan cachés propias, una por proyecto, en
  `<cache>/chimp-jail/<16 hex del sha256 de la raíz del proyecto>/` (un proyecto no envenena la caché de otro; variables
  `XDG_CACHE_HOME`, `npm_config_cache`, `BUN_INSTALL_CACHE_DIR`, `YARN_CACHE_FOLDER`, `npm_config_store_dir` (pnpm),
  `GOCACHE`, `GOMODCACHE`, `PIP_CACHE_DIR`, `UV_CACHE_DIR`, `GRADLE_USER_HOME`); las cachés reales del usuario quedan de
  solo lectura. `CARGO_HOME` y `MAVEN_OPTS` **no** se cambian a propósito (en `~/.cargo` viven también los binarios y la
  config de cargo): `~/.cargo/registry` y `~/.m2` quedan de solo lectura y bajar algo nuevo ahí necesita
  `sandbox: false`. Nada de fuera ejecuta desde `chimp-jail`.
- **`/run` tapado** con tmpfs de solo lectura; cubre `docker-cli.sock`, snapd, bus del sistema, journal. Con la red
  encendida vuelve el DNS (`/run/systemd/resolve` y el destino real de `/etc/resolv.conf`); **sin red, nada**: el socket
  varlink de resolved (`io.systemd.Resolve`) resuelve nombres fuera del espacio de red de la jaula (un canal para sacar
  datos por DNS).
- **vsock:** un filtro seccomp (BPF clásico generado por chimp para x86_64/aarch64) niega `socket(AF_VSOCK)`.
- **`--unshare-pid`** si `sessionMembers`/puertos/`job_kill` siguen funcionando desde el `/proc` de fuera (verificar);
  así ningún nieto `setsid` sobrevive a la jaula.
- **Ocultos:** + `~/.claude.json`, `~/.openclaw`, `~/.hermes`, `~/.config/opencode`, `~/.local/share/pki`, todos los
  `~/.*_history`.
- **`tmpDir` y el archivo vacío** fuera de todo lo escribible (y sin enlaces), para evitar carreras.
- **Navegador de screenshot** (fuera del sandbox de bash pero alcanzable): CDP por `--remote-debugging-pipe`, no por puerto.
- **Riesgo residual documentado:**
  - Archivos del proyecto que el usuario ejecuta después (`.envrc`, scripts de `package.json`, `Makefile`,
    `.vscode/tasks.json`); también lo que hay dentro de `node_modules`, `.venv`, `target`… (por eso la búsqueda de
    `.git` solo mira el `.git` propio de esas carpetas: un `.git` más adentro no agrega riesgo al de su código).
  - **La ventana:** la revisión de git corre cada ~2 s mientras el comando vive y al terminar; un git de fuera (`git
    status` de VS Code, el git del usuario en otra terminal) que lea un `.git` anidado plantado en ese lapso puede correr
    su `core.fsmonitor`, sus hooks o sus filtros antes de que chimp lo neutralice. La raíz sin `.git` no tiene ventana
    (carpeta vacía de solo lectura); un `.git` existente tampoco (de solo lectura).
  - **Repositorios que no se llaman `.git`:** una carpeta con `HEAD`, `objects/`, `refs/` y `config` (un repositorio
    "bare") que el usuario abra a mano (`cd` ahí y `git …`, `git --git-dir=…`, `GIT_DIR`) usa su config; chimp solo sigue
    los que algún `.git` señala. Mitigación del usuario: `safe.bareRepository = explicit` en su config global.
  - **Red encendida = servicios del host:** sin `--unshare-net` la jaula alcanza todo lo que escucha en localhost del host
    (bases de datos, paneles, el puerto de depuración de un navegador, otros agentes) y la red local. `network: false`
    los corta (y quita el DNS).
  - **El git de Windows sobre /mnt:** un proyecto en `/mnt/<unidad>` lo ven también Git for Windows, VS Code y otras
    herramientas de Windows, fuera de WSL y de toda jaula; respetan un `.git` plantado en la ventana de arriba igual que el
    git de Linux (y Windows no ve los montajes de solo lectura de la jaula: para él solo existen los archivos).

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
