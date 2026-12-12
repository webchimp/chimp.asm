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
  solo tapa lo que existe.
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
| `session_send {name, text?, keys?, enter?}` | escribe `text` (literal, `send-keys -l`) y/o teclas (`C-c`, `C-d`, `Enter`, `Up`… lista cerrada); `enter` por omisión true con `text` | como `bash` con **la línea que la terminal va a correr** (abajo); `C-c`, `C-d`, `C-z`, `C-l`, `Escape`: sin preguntar |
| `session_read {name?, lines?}` | sin `name`: lista (nombre, comando, vivo/código de salida, puertos); con `name`: pantalla + últimas `lines` (por omisión 60, tope 400) con `capture-pane -p -J`, recortado a `toolOutputMaxChars` | lectura (sin preguntar) |
| `session_stop {name}` | mata la ventana (y su jaula) y borra su `/tmp` | como `job_kill` para las que el modelo creó en esta corrida; las de una corrida anterior o de `/sessions new` preguntan (regla `session_stop`) |

**La línea que corre (session_send).** La política evalúa exactamente lo que la terminal va a ejecutar, no el pedazo de
cada llamada (`term/send-plan.ts`):

- Por ventana, chimp recuerda lo que escribió sin Enter (el *pendiente*: vacío al arrancar; desconocido para una ventana
  de otra corrida o tras una tecla que edita). El texto nuevo se evalúa junto con el pendiente: con Enter (o `\n`/`\r` en
  el texto) es la línea que corre; con `enter: false`, la que queda escrita (en un programa que lee tecla por tecla, como
  `read -n1` o vim, el texto actúa sin Enter: por eso también se evalúa). Así `r` sin Enter y luego `m -rf build` es
  `rm -rf build` (lo niega `bash:rm`).
- Preguntan siempre, una vez (nota "edits or re-runs a line chimp can not see", también en auto y sobre cualquier regla
  allow): `Up`, `Down`, `Tab`, `Left`, `Right`, `BSpace`; `Enter` sin texto (y un Enter sobre una línea vacía, que contesta
  lo que el programa pregunte); texto con caracteres de control (`\t` completa, `\x1b[A` es Up, `\x10` el historial…);
  texto escrito sobre un pendiente desconocido (se limpia con `C-c`); la expansión del historial (`!!`, `!rm`, `^a^b`,
  `fc`). Lo que se ve de la línea sigue pasando antes por las reglas deny.
- Sin preguntar solo las teclas que no pueden ejecutar una línea nueva: `C-c` (vacía el pendiente), `C-d`, `C-z`, `C-l`,
  `Escape`. `C-d`/`C-z` sobre una línea con texto y `Escape` (prefijo Meta de readline: `Esc .` inserta el último
  argumento) dejan el pendiente desconocido.
- Lo que cambia la shell para las líneas siguientes (`alias`, funciones, `trap`, `bind`, `PROMPT_COMMAND`, `PS1`,
  `source`/`.`, `enable`, `complete`) pregunta siempre (se puede recordar exacta): después, una línea inocente correría lo
  que esconde.
- **Carpeta:** la de las reglas de prefijo y los modos es la carpeta con la que arrancó la ventana (`@chimp_cwd`, escrita
  por chimp); una línea con `cd`/`pushd`/`popd`, un `source` o una línea que chimp no ve la olvidan (también en tmux, para
  otra corrida) y desde ahí todo texto pregunta en auto y las reglas de prefijo no valen. Fuera del proyecto, como bash.
- **REPL y otros programas:** chimp no sabe qué programa lee la línea (una shell, un REPL, un servidor, vim), así que
  siempre la evalúa como un comando de bash: en un REPL casi nada coincide con una regla `bash:` y pregunta (el lado
  seguro); una regla deny `bash:rm` niega también una línea de REPL que empiece con `rm` (sin daño). La jaula de la ventana
  encierra lo que el programa haga. Lo que el usuario escribe a mano en la ventana (adjuntado) no lo ve chimp: es suyo.
- **Decisión y ejecución:** la decisión lleva lo que la política supo de la ventana (pid, jaula, carpeta, pendiente,
  origen; también en una pregunta aprobada) y la herramienta no escribe ni detiene nada si cambió desde entonces (otra
  instancia la creó otra vez, el sondeo la vio fuera de la jaula…): el error pide repetir la llamada para volver a decidir.
- Solo cuentan las reglas `bash:` para `session_start` y `session_send`: una regla allow `session_start` no permite nada;
  una deny con el nombre de la herramienta la niega.

- Lo que pasa en el panel no entra a la conversación salvo por `session_read`. La salida leída pasa por `redactSecrets`.
- En modo plan: `session_start` y `session_send` no están permitidos; `session_read` sí.
- Subagentes `explore`: solo `session_read`; `general`: todas.
- Sin tmux (no instalado) las herramientas no se ofrecen y `--doctor` explica cómo instalarlo.
- Las cuatro solo van a la nube (no caben en el preámbulo local de 1,500 tokens). Nunca el auto-permiso de los comandos de
  solo lectura (una sesión no tiene su tope de tiempo ni su entorno mínimo). `session_send` con texto hacia una ventana que
  corre fuera de la jaula (o que no se sabe) pregunta siempre, como `sandbox: false`. Con la nube activa, un comando o una
  línea (la completa, con el pendiente) que mostraría un archivo sensible pregunta (como bash). /undo no cubre lo que corre
  en una sesión (el punto de control queda parcial, con el comando). La lista (session_read sin nombre y `/sessions`) pasa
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
  `wt.exe -w 0 split-pane -V --size 0.45 --title "chimp · <proyecto>" wsl.exe -d <WSL_DISTRO_NAME> --cd <proyecto> --
  tmux -S <sock> attach -t chimp` (lanzado con `env` explícito; la ruta de `wt.exe` se resuelve una vez y se muestra en
  `--doctor`).
- **Cuándo se abre:** `/split` (siempre), o solo al crear una sesión (el usuario o el agente) si `sessions.autoSplit` (true
  por omisión) y NO hay ningún cliente adjunto al servidor (`tmux list-clients`): cerrar el panel no lo hace reaparecer
  mientras haya otro cliente, y no se abren paneles de más. Cerrar el panel solo desconecta el cliente; las sesiones
  siguen.
- **Fuera de Windows Terminal** (SSH, otra terminal): sin panel. `/attach [nombre]` suspende la interfaz de chimp, corre
  `tmux attach` en la misma terminal y al desconectarse (`C-b d`) la restaura. Si la suspensión no es posible, chimp
  muestra el comando para correrlo en otra terminal.
- **Pruebas:** el lanzador del panel es inyectable; las pruebas nunca abren paneles reales.

## 5. Comandos y fila de estado

- `/sessions` lista (nombre, comando, vivo o `exit N`, puertos, desde cuándo). `/sessions new <nombre> <comando>` crea una
  (pasa por la misma política que `session_start`, con el usuario como autor: pregunta solo lo que preguntaría `!`).
  `/sessions kill <nombre>|all`. `/split` abre el panel. `/attach [nombre]` (fuera de Windows Terminal, o si el usuario lo
  prefiere).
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
