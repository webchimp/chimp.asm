# chimp — copiar, imágenes en la entrada y subagentes (sub-proyecto 6)

**Fecha:** 2026-12-10
**Estado:** diseño aprobado por dirección ("sí, dale"); se construye en tres partes en este orden: A, B, C
**Relacionado:** `2026-11-30-chimp-agent-design.md`, `2026-11-30-chimp-multimodel-design.md` (§22: subagentes,
SP6), `.superpowers/research/2026-11-30-opencode-and-peers.md` (§1.3, backlog #10)

## 1. Objetivo

Tres cosas que Rodrigo pidió para usar chimp como usa Claude Code, en Windows Terminal + WSL:

| # | Parte | Qué gana |
|---|---|---|
| A | **Copiar**: al seleccionar con el mouse se copia; clic derecho copia (o pega si no hay selección); Ctrl+C con selección copia | Sacar texto de la TUI (hoy OpenTUI captura el mouse y nada llega al portapapeles) |
| B | **Imágenes en la entrada**: arrastrar un archivo (Windows Terminal pega su ruta), pegar una ruta o Alt+V con una imagen en el portapapeles → `[Image #1]` en la entrada; el modelo la ve | Mostrarle capturas y diseños al modelo |
| C | **Subagentes**: herramienta `task` que lanza agentes hijos con contexto propio en la nube, en paralelo, y regresa un resumen | Tareas largas sin llenar el contexto principal; investigar varias cosas a la vez |

Fuera de alcance: subagentes en el motor local (una sola caché; §22 sigue igual), tipos de subagente definidos
por el usuario en Markdown, subagentes que lanzan subagentes, imágenes en `/skill` y en comandos propios.

## 2. Parte A — copiar

### 2.1 Portapapeles (`src/clipboard.ts`, nuevo)

- `writeText(text)`: siempre OSC 52 por el renderer (`renderer.copyToClipboardOSC52`). En WSL además
  `clip.exe` con el texto en UTF-16LE con BOM por stdin (sin eso los acentos salen mal). WSL = existe
  `/proc/sys/fs/binfmt_misc/WSLInterop` o `WSL_DISTRO_NAME`.
- `readText()` (solo WSL): `powershell.exe -NoProfile -NonInteractive -Command` con salida UTF-8 y
  `Get-Clipboard -Raw`; se quitan los `\r`. Fuera de WSL: `null` (Windows Terminal no contesta lecturas OSC 52).
- `readImage()` (solo WSL): PowerShell `Get-Clipboard -Format Image`, guardado como PNG y escrito en base64 por
  stdout; `null` si no hay imagen. Los bytes van a `storeImage` (Parte B).
- Los ejecutables se buscan primero en `/mnt/c/Windows/System32/` (`clip.exe`,
  `WindowsPowerShell/v1.0/powershell.exe`) y luego en PATH (WSL puede tener `appendWindowsPath=false`).
- Cada proceso: `env` explícito mínimo (regla de `secrets.test.ts`), tope de 5 s, sin shell. Un fallo nunca
  rompe la TUI: devuelve `false`/`null` y la interfaz lo dice en la barra de estado.

### 2.2 Interacciones (`App.tsx`, `main.tsx`)

- **Copiar al seleccionar:** `renderer.on("selection")` → `getSelectedText()`; si no está vacío, `writeText` y un
  aviso breve en la barra de estado ("copied 123 chars"), nunca en la transcripción. La selección se queda
  pintada hasta el siguiente clic (como opencode).
- **Clic derecho** (`onMouseDown` con `button === 2` en la caja raíz): con selección → copiar y limpiarla; sin
  selección → pegar: si el portapapeles tiene imagen, se adjunta (Parte B); si no, el texto se inserta en la
  entrada (`insertText`, por el mismo camino que un pegado normal, así que una ruta de imagen pegada así también
  se adjunta).
- **Ctrl+C con selección:** copia y limpia; no arma la salida. Sin selección, lo de siempre.
- **Colores de la selección** desde el tema (`selectionBg`/`selectionFg` del renderer).
- `/help` menciona: seleccionar copia, clic derecho copia/pega, Shift+arrastrar usa la selección de Windows Terminal.

## 3. Parte B — imágenes en la entrada

### 3.1 Adjuntos en la entrada

- La entrada lleva una lista de adjuntos del mensaje en curso: `Map<n, ImageRef>`; el texto muestra la ficha
  `[Image #n]` donde se insertó (n empieza en 1 por mensaje).
- **Pegar** (`onPaste` del textarea): se decodifica el texto; si TODO lo pegado (sin espacios a los lados) son
  una o más rutas de imagen existentes, se previene el pegado normal y se inserta una ficha por imagen. Si no,
  pegado normal. Formas de ruta (Windows Terminal pega así lo arrastrado, varias separadas por espacios y entre
  comillas si llevan espacios):
  - `C:\…` y `"C:\…"` → `/mnt/c/…` (`wslpath -u` si existe; si no, conversión directa de la letra de unidad);
  - `\\wsl.localhost\<distro>\…` y `\\wsl$\<distro>\…` → `/…` cuando `<distro>` es `WSL_DISTRO_NAME`;
  - rutas absolutas de Linux, `~/…`, y `file:///…`.
  Una ruta pegada no tiene la regla de "dentro del proyecto" de `@`: el usuario eligió el archivo. Sí: archivo
  regular, PNG/JPEG/WebP (`storeImage`), hasta `IMAGE_MAX_BYTES`. Un archivo que falla (no existe, muy grande,
  otro formato) → pegado normal del texto + aviso de una línea con el motivo.
- **Alt+V:** `readImage()` → `storeImage` → ficha. Sin imagen: aviso "no image in the clipboard". Un pegado vacío
  (Windows Terminal con solo una imagen en el portapapeles) intenta lo mismo en silencio.
- **Enviar:** las fichas que siguen en el texto se vuelven `ContentPart` de imagen en ese orden (alt
  `Image #n`); una ficha borrada del texto suelta su adjunto. El texto que ve el modelo conserva `[Image #n]`.
  `submit(text, images)`; la cola guarda las partes con el mensaje.
- **Transcripción:** el mensaje del usuario muestra el texto con sus fichas y una línea tenue `▣ 2 images`; al
  hacer `/resume` se reconstruye desde `parts`.

### 3.2 Qué ve el modelo

- Modelo que ve → la imagen va en línea (camino de hoy en `openai-translate.ts`).
- **Proveedores propios:** nueva clave opcional `vision: [modelos]` en `providers.<id>` (subconjunto de
  `models`); esos modelos se marcan `vision: true` en el catálogo. freeai: los tres `auto/*` ven (probado el
  2026-12-10 con `site/assets/og.png`), así que la configuración de Rodrigo los declara.
- Modelo que no ve (el local, o uno de la nube sin visión) → `describeImages` con un **prompt nuevo para
  imágenes del usuario** (describir todo lo visible: texto literal, interfaz, código, errores, diagramas), no el
  de revisar páginas web (`VISION_PROMPT` queda para screenshot).

## 4. Parte C — subagentes

### 4.1 La herramienta `task`

- Parámetros: `description` (3–6 palabras, para la tarjeta), `prompt` (la tarea completa y autosuficiente),
  `type`: `explore` | `general`.
  - `explore`: solo lectura — `read_file`, `list_dir`, `glob`, `grep`, `web_search`,
    `web_fetch`, `view_image`. Sin bash ni escrituras.
  - `general`: las herramientas base del agente menos `task` (sin recursión).
- Solo nube (`cloudOnly`). Error de herramienta (sin correr nada) si el nivel es `local`, el pin es `local` o no
  hay proveedor de la nube; en modo plan solo `explore`.
- El resultado: el último mensaje del hijo (se le pide un resumen final con hallazgos, archivos y cambios),
  cortado a `subagents.resultMaxChars`, más una línea `(subagent: N steps, <modelo>, <tiempo>)`. Si el hijo
  llega a su tope de pasos o lo interrumpen, el resultado lo dice y trae su último texto.

### 4.2 El hijo (`src/app/subagents.ts`, nuevo)

- Un `Agent` nuevo: `engine: null`, su propio `Router` sobre las **mismas** `RouteDeps` (estado de salud,
  limitador, consentimiento y uso compartidos; `pin`, `stick` y clase propios), su propia `CloudSession` con un
  prompt de sistema de subagente (el de la nube + "trabajas solo; no preguntes al usuario; termina con un
  resumen"). Clase `heavy`; si el padre tiene un pin de la nube, el hijo lo hereda.
- Misma `PermissionPolicy` con `child: true` (el hijo no borra las reglas del turno del padre), mismo nivel de
  privacidad (getter del padre), su propio `LoopDetector` y `PlanModeGuard`, y **guardias nuevas por hijo**
  (archivos sensibles, formateador, verificador, link-check, impeccable) desde una fábrica del controlador.
- `/undo`: un `general` escribe dentro del punto de control abierto del turno del padre (una variante de
  `SnapshotGuard` cuyos `turnStart`/`turnEnd` no hacen nada); `explore` no respalda nada.
- Tope de pasos `subagents.maxSteps`. Esc del padre → `interrupt()` de todos los hijos.

### 4.3 Paralelo

- En `ToolRunner.run`, las llamadas `task` `explore` consecutivas de una misma respuesta corren a la vez (hasta
  `subagents.maxParallel`; las demás esperan turno) y sus resultados se guardan por índice. Un `general` corre solo (escribe en el punto de control del padre, cuyo respaldo no es seguro con escritores en paralelo). El resto de las
  llamadas sigue en orden, como hoy.

### 4.4 Permisos

- `controller.ask` pasa a una **cola FIFO**: una petición nueva ya no cancela la abierta (solo Esc, salir o motor
  caído cancelan). El diálogo de un hijo lleva `⑂ <description>` en el resumen. El modo bypass aplica igual.

### 4.5 Eventos e interfaz

- Evento nuevo `{ type: "subagent", toolId, event: AgentEvent }`: el controlador envuelve TODO evento del hijo;
  nunca llega crudo al store (los ids del hijo chocarían y su `turn-end`, `status`, `context`, `route`,
  `privacy` o `compacted` pisarían los del padre).
- La tarjeta de `task` guarda `sub: { type, model?, steps, current?, items[] }`. Mientras corre:
  `⑂ explore · <description> · <modelo> · 7 steps · <lo que hace ahora>`. Con Ctrl+O (expandido) muestra la
  transcripción del hijo sangrada debajo.
- Persistencia: los mensajes del hijo se guardan junto a la sesión en `<sesión>.subagents/<callId>.json`;
  `/resume` reconstruye la tarjeta con el resumen y, expandida, la transcripción.

### 4.6 Configuración

`subagents: { enabled: true, maxParallel: 3, maxSteps: 200, resultMaxChars: 12000 }` (validada como las demás
secciones; `enabled: false` quita la herramienta).

## 5. Pruebas

- A: `clipboard.ts` con ejecutables falsos (argv, env mínimo, UTF-16LE con BOM, tope de tiempo, fallos);
  en la TUI, selección → copia, clic derecho con y sin selección, Ctrl+C con selección no arma la salida.
- B: conversión de rutas (todas las formas, comillas, varias), pegado de imagen / no imagen / archivo malo,
  Alt+V con imagen falsa, fichas borradas, cola, transcripción y `/resume`; `vision` de proveedores propios;
  prompt nuevo cuando el modelo no ve; en vivo con freeai (opt-in).
- C: con el servidor falso de la nube: un hijo `explore` (solo lectura, resultado resumido), un `general` que
  escribe y `/undo` lo revierte, dos en paralelo (cola de permisos, resultados por índice), Esc, tope de pasos,
  nivel local → error, recursión imposible, eventos envueltos sin pisar al padre, `/resume`.

## 6. Orden de trabajo

A (chico, independiente) → B (toca entrada, controlador y catálogo) → C (núcleo del agente, el más grande).
Cada parte con su plan en `.superpowers/plans/` y bitácora en `.superpowers/sdd/sp6/progress.md`.
