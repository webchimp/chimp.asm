# chimp — agente de programación sobre chimp.asm

**Fecha:** 2026-11-30
**Estado:** diseño aprobado
**Relacionado:** `2026-11-27-qwen3-moe-asm-design.md` (el motor), `2026-11-29-chimp-asm-site-design.md` (el sitio)

## 1. Objetivo

Un agente de programación de uso diario, al estilo de Claude Code, que corre **todo en local** sobre
chimp.asm (Qwen3-30B-A3B en NASM puro): lee y edita archivos, busca en repos completos, corre
comandos con permisos, busca en la web y conversa, con una interfaz de terminal **espectacular**
hecha con [OpenTUI](https://opentui.com/).

El motor sigue siendo ensamblador puro. El agente (`chimp`) es un programa aparte en TypeScript que
lanza el motor y le habla por entrada/salida estándar.

## 2. Sub-proyectos y orden

| # | Sub-proyecto | Lenguaje | Entregable |
|---|---|---|---|
| 1 | Modo para máquinas del motor (`--serve`) | NASM | Protocolo, tokens especiales, interrupción, caché KV f16, contexto 32k |
| 2 | Núcleo del agente `chimp` | TypeScript + OpenTUI | TUI, ciclo del agente, herramientas, permisos, compactación, sesiones |
| 3 | Prefill rápido | NASM + TypeScript | Prefill por lotes, caché de prefijo y especulación (spec propio) |
| 4 | Búsqueda web | TypeScript | Extracción avanzada (PDFs, lector) y fuentes especializadas (Wikipedia, Stack Exchange, GitHub); `web_fetch` y `web_search` pasaron al 5 |
| 5 | Multi-modelo | TypeScript | Modelos gratis de la nube junto al motor local, privacidad por proyecto, ruteo, skills, hooks, `web_fetch`/`web_search`, capturas y visión, `/undo`, modos, memoria (spec propio) |

Cada uno tiene su plan, su ejecución con revisión por tarea y su revisión final. Este documento
detalla 1 y 2; 3, 4 y 5 se detallan al empezar (con mediciones reales del agente funcionando). El 5
está en `2026-11-30-chimp-multimodel-design.md`.

## 3. Sub-proyecto 1: `asm-moe --serve`

### 3.1 Principio
El agente arma todo el texto de la conversación (plantilla de Qwen3, herramientas, respuestas de
herramienta); el motor solo ofrece primitivas sobre su caché KV. Así el formato vive en TypeScript
(fácil de cambiar) y el ensamblador queda chico y estable.

### 3.2 Arranque
`build/asm-moe -m MODELO.asmbin --serve [-t N] [--ctx N]` valida, mapea y precarga el modelo y
escribe una línea `READY ctx=<N> vocab=<V> threads=<T>`. Contexto por omisión en `--serve`: 32,768
(el nativo de Qwen3-30B-A3B). `--serve` solo se combina con `-t` y `--ctx`; cualquier otra opción (`-p`, `--chat`,
`--raw`, `--bench`, `--dump`…) es un error de uso.

### 3.3 Protocolo
Entrada: líneas ASCII terminadas en `\n`. Los comandos con carga útil indican su longitud en bytes y
van seguidos de exactamente esos bytes (sin `\n` extra), así que admiten cualquier contenido.
Salida (stdout): eventos de una línea; los que llevan bytes indican su longitud. Errores con `ERR`.
Diagnóstico humano solo en stderr.

| Comando | Respuesta | Efecto |
|---|---|---|
| `FEED <n>` + n bytes | `FED <tokens> <pos>` | Tokeniza (con tokens especiales) y los procesa a partir de la posición actual |
| `GEN <max> <temp> <top_p> <seed> <nstop> <id1> … <idk>` | `TOK <id> <n>` + n bytes, por token; al final `END <razón> <tokens> <pos> <ms>` | Genera; `razón` = `eos` \| `stop` \| `limit` \| `ctx` \| `int`. `max` 0 = sin límite; `temp` 0 = greedy; `seed` 0 = reloj. Todos los tokens emitidos quedan en la caché al responder `END` |
| `TRUNC <pos>` | `OK <pos>` | Descarta la caché desde `pos` (0 ≤ pos ≤ actual) |
| `RESET` | `OK 0` | Igual a `TRUNC 0` |
| `TOKENIZE <n>` + n bytes | `TOKS <k> <id1> … <idk>` | Cuenta/convierte sin tocar la caché |
| `MFEED <n>` + n bytes | Como `FEED` | Como `FEED`, pero con especiales marcados: el texto de un especial solo es su id justo después de un byte `0x00` (que se consume) |
| `MTOKENIZE <n>` + n bytes | Como `TOKENIZE` | Como `TOKENIZE`, con especiales marcados |
| `INFO` | `INFO pos=<p> ctx=<c> …` | Estado |
| `QUIT` | (sale con 0) | |

- `FEED` que no cabe en el contexto: `ERR CTX <necesarios> <libres>` y no procesa nada.
- Bytes de un `TOK` pueden ser un pedazo de un carácter UTF-8; el agente los concatena.
- **Interrupción:** `SIGINT` durante `GEN` termina tras el token en curso con `END int …`; durante
  `FEED` deshace hasta la posición previa y responde `ERR INT`. Fuera de esos comandos se ignora,
  con una excepción fijada al implementar: durante la tokenización de `FEED` y `TOKENIZE` también
  responde `ERR INT` (ver 3.3.1). `MFEED` / `MTOKENIZE` igual que `FEED` / `TOKENIZE`.
- **Tokens especiales:** al tokenizar, el texto de cada token de control o definido por el usuario
  del modelo (`<|im_start|>`, `<|im_end|>`, `<think>`, `<tool_call>`, `<tool_response>`…, ids
  151643–151668) se convierte en su id, igual que llama.cpp con `parse_special`.
- **Especiales marcados (`MFEED`, `MTOKENIZE`):** contra la inyección de estructura (un archivo o
  la salida de un comando que contenga `<|im_end|>\n<|im_start|>system\n…`). Misma gramática,
  límites, respuestas, errores, SIGINT y efecto en la caché que `FEED` / `TOKENIZE`; la única
  diferencia es que el texto de un especial se convierte en su id **solo** si va justo después de
  un byte `0x00`, que se consume y nunca se tokeniza (tras el marcador gana el especial más
  largo). Sin marcador, el texto de un especial es texto común (pre-tokenizador + BPE). Coincide
  con `llama-tokenize` sin `parse_special` para los 20 de control; los 6 definidos por el usuario
  (`<think>`, `<tool_call>`, `<tool_response>` y sus cierres) llama.cpp los junta aun así, y
  `MFEED` no. Un `0x00` que no va seguido de un especial es un byte
  común (el resultado es determinista). El texto entre especiales marcados
  se parte en fragmentos igual que en `FEED`, así que si todos los especiales van marcados (y el
  contenido no trae otros), `MFEED` da los mismos ids que `FEED` del texto sin los `0x00`. `n`
  incluye los bytes de los marcadores. El agente marca los especiales de la estructura y manda
  sin marcar todo el contenido (archivos, salidas de comandos, mensajes). **Requisito del
  cliente:** el contenido sin marcar no lleva bytes `0x00` (un `\0<|im_end|>` dentro de un
  archivo sería un marcador falso); el agente los quita o los cambia por U+FFFD antes de enviar.
  Oráculo:
  `encode_marked` de `tools/asmbin_tokenizer.py`.

### 3.3.1 Detalles fijados al implementar
- Las palabras de un comando van separadas por un espacio, sin espacios al principio ni al final;
  `temp` y `top_p` son `dígitos[.dígitos]` (sin `1.`, `.5` ni exponente). Una línea de más de 4,096
  bytes o con un byte NUL se consume entera y responde `ERR CMD`; se acepta un `\r` final (pero no
  un espacio antes de él).
- Los bytes de un `TOK` van justo después de su línea, sin `\n` final (igual que las cargas de
  entrada).
- Errores: `ERR CMD` (sintaxis), `ERR ARG` (rango: `temp` fuera de [0, 10], `top_p` fuera de
  (0, 1], más de 16 ids de paro o uno ≥ vocab, `TRUNC` más allá de la posición), `ERR STATE` (`GEN`
  sin logits: antes del primer `FEED`, tras `RESET` o un `TRUNC` hacia atrás), `ERR BIG 1048576`
  (carga de más de 1 MiB: se lee y se descarta), `ERR CTX`, `ERR INT`.
- `INFO pos=<p> ctx=<c> vocab=<v> threads=<t> gen=<0|1>`.
- `GEN` revisa antes de cada token `max` → `limit`, caché llena → `ctx` (sin muestrear), SIGINT →
  `int`; el token que la detiene por `eos` o `stop` se emite y queda en la caché. La semilla se
  aplica en cada `GEN`.
- **SIGINT, desviaciones de 3.3:** también se atiende durante la tokenización de `TOKENIZE` (responde
  `ERR INT`) y durante la fase de tokenización de `FEED` (`ERR INT`, caché intacta); fuera de eso
  se ignora. Una SIGINT entre comandos se ignora y nunca aborta el siguiente, así que el cliente
  la reenvía hasta ver el primer `TOK` / `END` (`GEN`) o `FED` / `ERR` (`FEED`); `END int 0` sin
  ningún `TOK` es posible.
- `SIGPIPE` se ignora: si el lector desaparece, el motor sale con código 3 (`EXIT_OPEN`).
- Los largos de carga son en **bytes**; uno equivocado hace que el resto de la carga se lea como
  comandos (inyección de comandos desde el contenido de archivos). El cliente los calcula siempre
  del búfer exacto que manda.
- Los tokens especiales solo se reconocen dentro de una misma carga: no se parte el texto de uno
  entre dos `FEED` ni hay uniones del BPE entre cargas.
- Los tokens especiales se deducen del vocabulario (ids `[min(eos_1, eos_2), vocab)` con bytes;
  151643–151668 en Qwen3): heurística específica de Qwen3; el formato del `.asmbin` no cambió.
- Limitación conocida: el BPE es cuadrático en fragmentos enormes de una sola pieza del
  pre-tokenizador (megabytes de la misma palabra o de espacios); se puede cortar con SIGINT. Un BPE
  sin costo cuadrático queda para después: no es parte del sub-proyecto 3 (ver
  `2026-11-30-chimp-prefill-design.md` §16).
- Cliente de referencia y pruebas: `tests/tools/serve_client.py`, `tests/tools/test_serve.py`,
  `tests/tools/test_real_serve.py`.

### 3.4 Caché KV en f16
La caché pasa a f16 (conversión con F16C al guardar y al leer en la atención): 96 KiB por token,
3 GiB con 32k. Aplica a todos los modos. Se revalidan el nivel 2 (forced estricto) y el nivel 3
(regla de empate) y el determinismo con cualquier número de hilos.

### 3.5 Pruebas
Protocolo con el modelo sintético (eventos exactos, `TRUNC` + `FEED` reproduce la misma salida,
`ERR CTX`, `SIGINT`), tokens especiales contra `llama-tokenize`, nivel 2/3 y benchmark tras f16.

## 4. Sub-proyecto 2: el agente `chimp`

### 4.1 Tecnología y ubicación
- Carpeta `harness/` en el mismo repo. TypeScript + **Bun** (runtime y paquetes) + **OpenTUI**
  (`@opentui/core` + `@opentui/react`). Corre en Linux/WSL (el motor es un ELF de Linux).
- Comando `chimp` (desde `harness/`, con `bun link` o un script) que abre la TUI en el directorio
  actual. Variables/config: `~/.config/chimp/config.json` (ruta del modelo, hilos, tema, permisos).

### 4.2 Interfaz (que se vea espectacular)
- **Arranque:** splash con el logo de chimp.asm en arte de bloques, barra de progreso de la precarga
  del modelo (18.6 GB) y datos del motor (38 KB, hilos, contexto).
- **Encabezado:** directorio de trabajo, modelo, medidor de contexto usado (barra con color según
  ocupación), tok/s en vivo y modo (pensamiento sí/no).
- **Transcripción con scroll:** mensajes con Markdown renderizado; bloques de código con resaltado;
  bloques de pensamiento plegables y atenuados; tarjetas de herramienta con ícono, argumentos,
  estado animado (girando / ✓ / ✗), duración y resultado plegable; ediciones mostradas como **diff**
  con colores.
- **Permisos:** diálogo modal para escribir/editar/ejecutar con vista previa (diff o comando):
  permitir una vez, permitir siempre en esta sesión, negar.
- **Entrada:** área de texto multilínea, historial, autocompletado de comandos `/` y de rutas `@`.
- **Comandos:** `/help`, `/clear`, `/compact`, `/think`, `/no_think`, `/theme`, `/permissions`,
  `/sessions`, `/resume`, `/exit`.
- **Temas:** los cuatro del sitio (Tokyo Night por omisión, Dracula, Catppuccin Mocha, Gruvbox Dark).
- **Pie:** atajos de teclado (Esc interrumpe, Ctrl+C dos veces sale, PgUp/PgDn, Ctrl+O expande).
- Animaciones sutiles (cursor de streaming, spinners, transiciones de tarjetas); nada que estorbe.

### 4.3 Ciclo del agente
- Prompt de sistema en inglés, corto y preciso (rol, reglas de herramientas, estilo), con las
  herramientas declaradas en el formato de Qwen3 (`<tools>…</tools>` en el mensaje de sistema).
- Llamadas `<tool_call>{"name": …, "arguments": …}</tool_call>`; respuestas como mensaje de
  herramienta (`<tool_response>…</tool_response>` en un turno de usuario, según la plantilla).
- Varias llamadas por turno; se ejecutan en orden; el ciclo sigue hasta una respuesta sin llamadas.
- Pensamiento activado por omisión con los valores recomendados por Qwen (0.6 / 0.95);
  `/no_think` usa 0.7 / 0.8. El razonamiento de turnos anteriores se quita con `TRUNC` + `FEED` de
  la respuesta limpia (como hace la plantilla oficial) para ahorrar contexto.
- JSON inválido en una llamada: se reporta al modelo como error de herramienta y se reintenta.

### 4.4 Herramientas
`read_file` (rango de líneas, límite de tamaño, numeración), `write_file`, `edit_file` (reemplazo
exacto y único, o `replace_all`), `list_dir`, `glob`, `grep` (usa `rg` si existe; si no, búsqueda
propia), `bash` (con timeout y directorio, salida truncada). Salidas largas se recortan con aviso.

### 4.5 Permisos
Lectura libre dentro del directorio de trabajo; fuera, se pregunta. Escribir, editar y `bash`
preguntan (con "siempre en esta sesión" por herramienta o por prefijo de comando). Lista de comandos
de solo lectura permitidos (ls, cat, git status, git diff…). Nunca se ejecuta nada sin pasar por
el diálogo o una regla explícita.

### 4.6 Contexto y sesiones
Medición con `TOKENIZE`; al pasar ~80 % del contexto se ofrece `/compact` (y se hace solo al 95 %):
el modelo resume, se hace `RESET` y se alimenta sistema + resumen. Sesiones guardadas en
`~/.local/share/chimp/sessions/` (JSON) para `/resume`.

### 4.7 Pruebas
Unitarias con un motor falso que habla el protocolo; integración contra el motor real con el modelo
sintético (rápido); pruebas de la TUI con el renderer de prueba de OpenTUI si existe (si no,
pruebas de componentes y capturas revisadas a mano); una sesión real con el modelo grande como
prueba de humo pesada.

## 5. Sub-proyectos 3, 4 y 5 (resumen)
- **3. Prefill rápido:** prefill por lotes con equivalencia exacta al camino token por token (GEMM
  sobre Q4_K/Q6_K, MoE agrupado por experto, atención causal por bloque), caché de prefijo
  persistente (`SAVE`/`LOAD`) para el prompt de sistema del agente y, en un plan posterior,
  decodificación especulativa por n-gramas. Diseño: `2026-11-30-chimp-prefill-design.md`. Un BPE
  sin costo cuadrático no es parte de este sub-proyecto.
- **4. Búsqueda web:** `web_fetch` y `web_search` ya llegaron con el sub-proyecto 5: `web_fetch`
  (GET de http(s), 15 s, 5 MiB, HTML a texto) y `web_search` (DuckDuckGo sin llave por omisión,
  Brave con `chimp --set-key brave`, Mojeek de respaldo y un SearXNG propio opcional). Al 4 le quedan
  la extracción avanzada (PDFs, modo lector) y las fuentes especializadas (Wikipedia, Stack
  Exchange, GitHub).
- **5. Multi-modelo:** el mismo agente con modelos gratis de la nube (OpenRouter, NVIDIA, Gemini,
  Groq, Cloudflare y proveedores propios compatibles con OpenAI) además del motor local, con nivel
  de privacidad por proyecto, consentimiento por proveedor y un solo punto de salida a la red;
  ruteo por clase de tarea, skills y comandos compatibles con Claude Code, hooks, capturas del
  navegador y visión, `/undo`/`/redo`, modos `plan`/`build` y memoria del proyecto. Diseño:
  `2026-11-30-chimp-multimodel-design.md`.

## 6. No incluye
GPU, servidor HTTP/OpenAI-compatible, IDE, multiagente, ejecución remota. (Otros modelos ya no
están fuera: el sub-proyecto 5 agrega los de la nube; el modelo local sigue siendo solo
Qwen3-30B-A3B.)
