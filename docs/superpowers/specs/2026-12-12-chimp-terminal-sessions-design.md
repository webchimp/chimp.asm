# Sesiones de terminal tipo tmux, en un panel lateral (sub-proyecto 10)

**Fecha:** 2026-12-12
**Estado:** diseño aprobado por dirección (Rodrigo: "me gustaría que se pueda abrir como esta ventana lateral, división de
dos pantallas para correr cosas fuera de la conversación"; "venga")
**Base:** roadmap del 10 dic (sandbox → sesiones tipo tmux → opencode); `.superpowers/research/2026-12-10-feature-gaps.md`
(#9 sesiones que sobreviven al cierre de Windows Terminal). Entorno de Rodrigo: WSL Ubuntu 24.04 (`WSL_DISTRO_NAME=Ubuntu`),
tmux 3.4, Windows Terminal 1.25, `wt.exe` accesible por interop.

## 1. Objetivo

Terminales con nombre (un servidor de desarrollo, un watcher, un REPL, pruebas largas) que corren FUERA de la conversación:
el usuario las ve y las usa en un panel a la derecha de chimp (panel dividido de Windows Terminal) con una pestaña por
sesión; el agente las abre, les escribe y lee su pantalla con herramientas. Sobreviven al cierre de chimp y de Windows
Terminal. `run_in_background` y `/jobs` se quedan como están (comandos sin interacción).

Fuera de alcance: la página compañera en el navegador (diffs, vistas previas, opencode) — sub-proyecto aparte.

## 2. Backend: un servidor de tmux por proyecto

- **Servidor propio**, nunca el del usuario: `tmux -S <sock> -f <conf>`, con `<sock>` =
  `$XDG_STATE_HOME/chimp/tmux/<hash del proyecto>.sock` (por omisión `~/.local/state/chimp/tmux/`, carpetas 0700; el hash
  es el mismo esquema que las cachés por proyecto de la jaula). Un servidor por proyecto: listar, matar y adjuntarse no
  necesitan filtrar.
- **Una sesión de tmux `chimp`** por servidor; cada sesión de chimp es una **ventana** con su nombre (`dev`, `test`…): la
  barra de estado de tmux son las pestañas. Nombres `^[a-z0-9][a-z0-9_-]{0,23}$`, únicos por proyecto. Tope: 8 vivas por
  proyecto (config).
- **Config propia** (`harness/assets/tmux.conf`, nunca `~/.tmux.conf`): barra de estado arriba con las pestañas (colores
  del tema por omisión de chimp), `mouse on` (clic en pestañas, scroll), prefijo `C-b` sin cambios, `remain-on-exit on`
  (una ventana cuyo comando terminó se queda con su salida y el código; se cierra con `/sessions kill` o `session_stop`),
  `history-limit 10000`, `set-titles on` (título del panel = `chimp · <proyecto>`), sin `default-command` de login.
- **El servidor arranca** con `spawn` y `env` explícito (PATH, HOME, LANG, TERM `xterm-256color`, USER, SHELL), sin las
  variables de llaves (mismo filtro que bash: `scrubEnv`/`CHILD_ENV_DENY`) y sin `TMUX`.
- **Cada ventana corre en la jaula de chimp** (mismo plan que bash: `jailedCommand`; `sandbox.network` manda). Como tmux
  lanza el comando por su cuenta (sin heredar descriptores), la ventana corre un argv preparado:
  `env -i <entorno filtrado> bwrap … --seccomp 3 … -- bash -c -- <comando> 3< <filtro>` con el filtro seccomp guardado
  0444 (el que escribe `prepareSandbox`) junto a la carpeta `/tmp` de la ventana, dentro de su carpeta 0700, y con su propia carpeta `/tmp` (no la de la sesión de chimp, que se borra al salir):
  `~/.local/state/chimp/tmux/<hash>/<nombre>/tmp`, que se borra al matar la ventana. `sandbox: false` → pregunta siempre
  (bypass la aprueba marcada ⚠), como bash.
- **La jaula tapa `~/.local/state/chimp` completa.** Un socket de tmux en una montura de solo lectura se puede seguir
  usando (connect no respeta el solo lectura en sockets): un comando enjaulado que alcanzara el socket podría pedirle a
  tmux una ventana FUERA de la jaula. Prueba de arquitectura/seguridad que lo fija. La carpeta (y la que mueva
  `XDG_STATE_HOME`) se crea 0700 ANTES de lanzar cualquier jaula (`prepareHiddenState`): la jaula monta `/` en vivo y
  solo tapa lo que existe. **No borrar `~/.local/state/chimp` con sesiones o chimps abiertos** (`/sessions kill all`
  primero): una carpeta recreada no queda tapada en las jaulas que ya viven de otras corridas.
- **Solo los paneles de chimp.** `start` guarda en la ventana `@chimp_name`, `@chimp_pane`, `@chimp_pid` y
  `@chimp_jailed` (solo chimp escribe esas opciones: el socket no se ve desde la jaula); enviar, leer, seleccionar,
  reemplazar y matar apuntan a `-t %<panel>` y fallan (`"<name>" was not started by chimp`) si el panel ya no está o su
  pid cambió (ventana hecha a mano, panel partido por el usuario, `respawn-pane -k`).
- **La identidad sale solo de campos de tmux** (ids, pids, estados) y de las opciones `@chimp_*`; nada que un proceso
  controle entra al listado: `pane_current_command` es el argv[0] del proceso (con `\t` y `\n`, que tmux no sanea) y un
  `exec -a` falsificaba renglones; `window_name`/`pane_title` tampoco (y `allow-rename off`, `automatic-rename off`). Cada
  renglón se valida exacto (campos, formas, pid > 1, sin paneles repetidos); el nombre de una ventana ajena y su proceso
  se piden aparte (`display-message -p`) y solo se muestran. Justo antes de actuar, tmux re-confirma ventana, pid y marca
  del panel. Nunca una señal a un grupo ≤ 1 (`procs.ts` lanza: `kill(-1)` sería todo el usuario).
- **Carpeta de trabajo literal:** `run.sh` empieza con `cd -- '<carpeta>'`; a tmux (`-c`, que expande formatos: `#(cmd)`
  correría fuera de la jaula, y `##[` queda intacto) solo va la carpeta si no tiene `#`, y si no, `/`.
- **Matar** quita solo el panel de chimp (`kill-pane`): si el usuario le partió la ventana, sus paneles se quedan y la
  ventana deja de ser de chimp; si era el único panel, la ventana se cierra con él.
- **Vida:** las ventanas no mueren con chimp (es el objetivo). Al arrancar, chimp ve si el servidor del proyecto vive y
  avisa: `2 terminal sessions still running (dev, test) — /sessions`. Un servidor sin ventanas se apaga solo (tmux).
  `--die-with-parent` de bwrap queda atado al proceso de la ventana (hijo del servidor de tmux), no a chimp.
- **Puertos:** los de cada ventana salen de su pid de panel con `procs.ts` (`sessionPorts`), como en los trabajos.

## 3. Herramientas del agente

| Herramienta | Qué hace | Permiso |
|---|---|---|
| `session_start {name, command, cwd?, sandbox?}` | crea la ventana (o error si el nombre existe y vive) y devuelve las primeras líneas tras ~1 s | como `bash` con `command` (reglas `bash:` deny/allow, modos, rieles de auto, `sandbox:false` pide) |
| `session_send {name, text?, keys?, enter?}` | escribe `text` (literal, `send-keys -l`) y/o teclas (`C-c`, `C-d`, `Enter`, `Up`… lista cerrada); `enter` por omisión true con `text` | **pregunta siempre** (abajo), salvo "allow sends to <name> for this run"; `C-c`, `C-d`, `C-z`, `Escape` solos a una ventana en la jaula: sin preguntar |
| `session_read {name?, lines?}` | sin `name`: lista (nombre, comando, vivo/código de salida, puertos); con `name`: pantalla + últimas `lines` (por omisión 60, tope 400) con `capture-pane -p -J`, recortado a `toolOutputMaxChars` | lectura (sin preguntar) |
| `session_stop {name}` | mata la ventana (y su jaula) y borra su `/tmp` | como `job_kill` para las que el modelo creó en esta corrida; las de una corrida anterior o de `/sessions new` preguntan (regla `session_stop`); en modo auto no pregunta, como las demás herramientas |

**Escribir en una sesión (session_send).** chimp no puede saber qué corre lo que se escribe en una terminal, así que no lo
trata como un comando de bash (la ronda 2 de la revisión lo intentó, modelando la línea que la terminal iba a correr, y
no es fiable): `stty erase ^L`/`stty intr undef` cambian lo que hacen las teclas; una comilla abierta, una `\` final, un
here-doc o un `if` dejan a la shell esperando la continuación del comando anterior; `\alias`, `'trap'`, `c''d`,
`printf -v PROMPT_COMMAND` esquivan cualquier detector sobre el texto; un REPL o la pregunta de un programa (psql, un
`[y/N]`) no son bash. Por eso:

- **Pregunta siempre** `text` (con o sin Enter) y cualquier tecla que no sea de señal, en ask, edits y auto y sobre
  cualquier regla allow (`bash`, `bash:npm`… no la aprueban). En bypass se aprueba como todo lo demás (marcado ⚠ si la
  ventana corre fuera de la jaula).
- El diálogo ofrece, además de "una vez", **"Allow sends to <name> for this run"**: confianza explícita en ESA ventana,
  solo en memoria (nunca en `config.json`), atada a la identidad de su panel (pid y hora de arranque): se pierde al salir
  de chimp y si la ventana deja de ser la misma (se creó otra vez con ese nombre). No cubre una ventana fuera de la jaula con la jaula configurada (ahí pregunta una vez, sin la opción de confiar); sin jaula configurada sí se ofrece.
- **Sin preguntar** solo las teclas de señal (`C-c`, `C-d`, `C-z`, `Escape`) a una ventana **en la jaula**. `C-l` no es
  de señal (`stty erase ^L` la vuelve una tecla que borra). En una ventana sin jaula también las de señal preguntan (un
  `bind -x` del `.bashrc` del usuario podría correr con ellas fuera de la jaula); con la jaula configurada y la ventana
  fuera de ella (o sin conocerla), todo pregunta una vez, como `sandbox: false` (sin la opción de confiar).
- **El diálogo no se deja falsificar:** texto, Enter y teclas son campos aparte de la vista previa. El texto va en una sola línea (cada `\n`/`\r` se ve como ⏎, cada `\t` como ⇥, el resto de los controles neutralizados) y las marcas (`then Enter`/`without Enter`, `keys: …`) las dibuja el diálogo en su propia fila y otro color; el texto no puede imitarlas. Las últimas líneas del panel son lo que el programa dibuja: pueden no mostrar dónde está el cursor (`stty -echo`, cursor guardado y restaurado).
- **Reglas deny:** las `bash:` revisan el texto como mejor esfuerzo (niegan si coincide: `deny bash:rm` niega `rm -rf x`
  enviado); no son garantía en una terminal (un texto partido en dos llamadas, una tecla remapeada o un REPL las
  esquivan: por eso todo lo demás pregunta). Un texto que podría correr algo que una deny bloquea pregunta una vez. La
  regla `bash` en deny niega también las teclas que no son de señal; una deny con el nombre de la herramienta la niega.
- **Vista previa:** el diálogo muestra lo que se va a mandar (el texto y UNA fila de marcas en el orden real en que se escribe: `» then: Up · Enter` = texto, teclas y al final el Enter de `enter`; `» without Enter` solo si ni `enter` ni las teclas llevan Enter; sin texto, `» keys: …`) y las últimas 8
  líneas reales del panel (`capture-pane`, con `redactSecrets`): la línea a medio escribir, el prompt de un REPL o la
  continuación `>` de la shell donde cae el texto.
- **Programas que leen tecla por tecla** (vim, `read -n1`, un menú): el texto actúa sin Enter; pregunta igual.
- **Lo que el usuario escribe a mano** en la ventana adjuntada no lo ve chimp: es suyo.
- **Decisión y ejecución:** la decisión lleva lo que la política supo de la ventana (identidad del panel, jaula, origen;
  también en una pregunta aprobada) y la herramienta no escribe ni detiene nada si cambió desde entonces (otra instancia
  la creó otra vez, el sondeo la vio fuera de la jaula…): el error pide repetir la llamada para volver a decidir.
- Para `session_start` solo cuentan las reglas `bash:`: una regla allow `session_start` no permite nada; una deny con el
  nombre de la herramienta la niega.

- Lo que pasa en el panel no entra a la conversación salvo por `session_read`. La salida leída pasa por `redactSecrets`.
- En modo plan: `session_start` y `session_send` no están permitidos; `session_read` sí.
- Subagentes `explore`: solo `session_read`; `general`: todas.
- Sin tmux (no instalado) las herramientas no se ofrecen y `--doctor` explica cómo instalarlo.
- Las cuatro solo van a la nube (no caben en el preámbulo local de 1,500 tokens). Nunca el auto-permiso de los comandos de
  solo lectura (una sesión no tiene su tope de tiempo ni su entorno mínimo). Con la nube activa, un comando o un texto que
  mostraría un archivo sensible pregunta (como bash; también sobre "allow sends"). /undo no cubre lo que corre en una
  sesión (el punto de control queda parcial, con el comando, el texto o las teclas). La lista (session_read sin nombre y `/sessions`) pasa
  por `redactSecrets` como la pantalla: el comando de una fila puede llevar una llave.
- tmux nunca se toma de dentro del proyecto: al arrancar se evita la carpeta y la raíz más amplia posible sin correr git (la
  carpeta con `.git` más cercana); con la raíz ya resuelta, el servidor se niega si el tmux elegido queda dentro.
- Con la jaula activa, nada de tmux corre si la carpeta de los sockets no queda tapada por ella o si la carpeta de estado
  se borró y se creó otra vez desde que se levantó la jaula (BashJail guarda un descriptor de cada carpeta tapada: el
  inode viejo no se reusa): las jaulas vivas taparían la vieja. chimp lo dice y las sesiones quedan apagadas hasta
  reiniciar.

## 4. El panel lateral

- **Dentro de Windows Terminal** (`WT_SESSION` definido y `wt.exe` encontrado por interop): chimp abre un panel a la
  derecha en la ventana actual:
  `wt.exe -w 0 split-pane -V --size 0.45 --title "chimp · <proyecto>" wsl.exe -d <WSL_DISTRO_NAME> -u <usuario> --cd
  <proyecto> -e tmux -S <sock> -f <conf> attach-session -t =chimp` (lanzado con `env` explícito; la ruta de `wt.exe` se
  resuelve una vez y se muestra en `--doctor`; el detalle, abajo).
- **Cuándo se abre:** `/split` (siempre), o solo si `sessions.autoSplit` (true por omisión) al crear la primera sesión
  de la corrida o una del usuario (`/sessions new`), y NO hay ningún cliente adjunto al servidor (`tmux list-clients`):
  cerrar el panel no lo hace reaparecer mientras haya otro cliente, y no se abren paneles de más (tope de 3 por corrida;
  si uno no se adjunta, autoSplit se apaga en la corrida). Cerrar el panel solo desconecta el cliente; las sesiones
  siguen.
- **Fuera de Windows Terminal** (SSH, otra terminal): sin panel. `/attach [nombre]` suspende la interfaz de chimp, corre
  `tmux attach` en la misma terminal y al desconectarse (`C-b d`) la restaura. Si la suspensión no es posible, chimp
  muestra el comando para correrlo en otra terminal.
- **Pruebas:** el lanzador del panel es inyectable; las pruebas nunca abren paneles reales.
- **Lo decidido al implementarlo (tarea 3, `term/pane.ts`, `ui/suspend.ts`):**
  - El comando de tmux del panel es `TermServer.attachArgv()` (`<tmux de confianza> -S <sock> -f <conf> attach-session
    -t =chimp`), no un `tmux` del PATH de la sesión nueva: el mismo binario y la misma config que el servidor, y `=chimp`
    es la sesión exacta.
  - **El argv final** (revisión de la tarea 3): `wt.exe -w 0 split-pane -V --size <splitSize> --title "chimp ·
    <proyecto>" wsl.exe -d <WSL_DISTRO_NAME> -u <usuario de chimp> --cd <proyecto> -e <tmux> -S <sock> -f <conf>
    attach-session -t =chimp`. Con `wsl.exe --` el comando pasa por la shell por omisión del usuario (probado: `wsl.exe
    -- echo '$0' 'x=$((1+1))'` imprime `/bin/bash x=2`; con zsh, `=chimp` se expandiría como ruta); con `-e` llega
    literal (probado: `$0 x=$((1+1)) =chimp`). `-u` (el usuario de `os.userInfo()`, validado con
    `^[A-Za-z_][A-Za-z0-9._-]{0,31}$`; si no cuadra, no hay panel) hace que el panel corra como el usuario de chimp, dueño
    de la carpeta 0700 del socket, aunque el usuario por omisión de la distro sea otro (probado: `wsl.exe -d Ubuntu -u
    chimp --cd /tmp -e …` corre como `chimp` en `/tmp`).
  - `wt.exe` se busca una vez, al crear el panel (con el controlador, como checkTmux): `trustedBinary("wt.exe")` en el
    PATH (nunca dentro de la carpeta ni de la raíz del proyecto) o, si no, el alias
    `<USERPROFILE>/AppData/Local/Microsoft/WindowsApps/wt.exe` del usuario de Windows de esta sesión: `USERPROFILE` si
    WSLENV la comparte o, si no, `wslvar USERPROFILE` (wslu, por el interop; ~0.5 s, solo dentro de Windows Terminal y sin
    wt.exe en el PATH), las dos por `wslpath -u` (de confianza, entorno con solo `PATH=/usr/bin:/bin`, tope de 5 s). Si no
    se sabe con certeza, no hay panel: nunca se adivina entre los usuarios de `/mnt/c/Users`. Se lanza desde `/`, con
    `env` = `PATH`, `WSL_DISTRO_NAME` y `WSL_INTEROP` (el interop funciona sin este último, pero lo usa si está), con tope
    de 10 s; su código distinto de 0 se avisa.
  - La línea de comandos de Windows (el citado del interop, probado con `powershell.exe` imprimiendo su línea; el corte de
    wt.exe, según su código: nunca se lanzó wt.exe): WSL cita con `"` los argumentos con
    espacios y escapa `"` como `\"`; wt.exe parte subcomandos en todo `;` sin `\` (también dentro de un argumento) y arma
    de nuevo la línea del panel sin escapar comillas. Por eso la distro va solo con `^[A-Za-z0-9][A-Za-z0-9._-]*$`, el
    usuario como arriba, el título se sanea (letras, números, marcas, espacio y `._+@-`, 40 a lo más), `--cd` lleva el
    proyecto solo si es `^/[\p{L}\p{N}\p{M} ._+@=:,~#()[]{}/-]*$` (si no, `/`: tmux attach no necesita carpeta) y cada
    argumento del comando de tmux tiene que ser `[A-Za-z0-9._/+@=:,-]+` (defensa extra: con `-e` ninguna shell lo ve; si
    no cuadra, no hay panel y chimp muestra el comando para otra terminal). Se niega en vez de escapar `\;`.
  - **Regla de autoSplit** (revisión de la tarea 3): abre panel la primera sesión de la corrida (del modelo o del
    usuario) y las que crea el usuario (`/sessions new`); las siguientes del modelo no (`-w 0` parte la ventana usada más
    recientemente y su panel enfocado: si el usuario está en otra pestaña o ventana, partiría su shell; salen como
    pestañas del panel que ya está). Además: solo sin clientes adjuntos; no mientras uno se está abriendo ni en los 10 s
    siguientes (el cliente nuevo tarda en adjuntarse); **tope de 3 paneles abiertos solos por corrida** (`/split` no
    cuenta; al llegar, un aviso); y 4 s después de abrir uno solo, si `clients()` sigue en 0 (wsl.exe o tmux fallaron:
    WT deja `[process exited with code 1]`), autoSplit se apaga en la corrida y se avisa una vez con `/split` y el
    comando manual (si no, cada sesión nueva partiría otra vez el panel enfocado, el de chimp). Al abrirlo elige la
    ventana recién creada (con clientes adjuntos nunca cambia la que miran). Fuera de Windows Terminal, una sola pista
    por corrida (`/attach`); `/split` siempre dice por qué no.
  - El comando para otra terminal (`attachCommandText`) cita también los argumentos que empiezan con `=` o `~`
    (`-t '=chimp'`: zsh expande `=palabra`).
  - `/attach`: OpenTUI tiene `renderer.suspend()`/`resume()` (pantalla alternativa, modo crudo, ratón y lectura de la
    entrada); `tmux attach` corre con la entrada y la salida heredadas y `env` = el del servidor (`tmuxServerEnv`: sin
    llaves ni `TMUX`, así funciona aunque chimp corra dentro de otro tmux) con el `TERM` real. Probado en un pty: el hijo
    recibe toda la entrada y chimp la vuelve a recibir al restaurarse. Solo con el modelo quieto. Sin la opción (pruebas),
    muestra el comando. Desde antes de `suspend()` hasta después de `resume()` chimp ignora SIGINT y SIGQUIT (quita sus
    oyentes y los pone de nuevo, en orden): fuera del modo crudo un Ctrl+C antes de que tmux tome la terminal, o si tmux
    falla, cerraría chimp a media suspensión. Si `resume()` falla (p. ej. `setRawMode`), la interfaz ya no lee la
    entrada: `ResumeError` y el controlador sale por `fatal()`, que restaura la terminal (no un "Could not attach").
  - `--doctor`: una línea `pane` (el wt.exe encontrado, el tamaño y si se abre solo; o por qué no y `/attach`), sin
    lanzarlo.

## 5. Comandos y fila de estado

- `/sessions` lista (nombre, comando, vivo o `exit N`, puertos, desde cuándo). `/sessions new <nombre> <comando>` crea una
  (pasa por la misma política que `session_start`, con el usuario como autor: pregunta solo lo que preguntaría `!`).
  `/sessions kill <nombre>|all`. `/split` abre el panel. `/attach [nombre]` (fuera de Windows Terminal, o si el usuario lo
  prefiere). La lista de `/sessions` termina con cómo verlas: `/split`, `/attach` y el comando para otra terminal.
- `/sessions` ya listaba las conversaciones guardadas: ahora eso es `/resume list` (y `/sessions` sin tmux, o con
  `sessions.enabled` false, sigue mostrándolas).
- Fila de estado: `⧉ 2 sessions · :5173` cuando hay sesiones vivas del proyecto (se pone al día tras cada herramienta o
  comando y con un sondeo de 5 s mientras el último listado tenga ventanas).
- Configuración (solo la del usuario): `sessions: { enabled: "auto" | boolean, autoSplit: true, max: 8, splitSize: 0.45 }`.
  `auto` = si hay tmux ≥ 3.3.

## 6. Pruebas

- Backend contra tmux real con sockets en carpetas temporales (nunca el HOME real): crear, nombre repetido, enviar texto y
  teclas, leer pantalla, `remain-on-exit` con código de salida, matar, puertos, servidor que sigue tras "cerrar chimp"
  (nueva instancia del backend lo encuentra), tope de 8.
- Jaula: el comando de la ventana corre enjaulado (no escribe fuera del proyecto, no ve `~/.ssh`) y NO alcanza el socket
  de tmux; seccomp por descriptor 3 activo.
- Herramientas a través del controlador: permisos (deny, ask, bypass, plan), redacción, lista.
- Panel: el argv de `wt.exe` (lanzador falso), autoSplit con y sin clientes, fuera de Windows Terminal.
- En vivo opcional (`CHIMP_LIVE=1`): sesión real enjaulada con un servidor HTTP, `session_read` ve el puerto.
