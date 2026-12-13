# chimp.asm

Motor de inferencia de **Qwen3-30B-A3B** (mezcla de expertos, cuantizado **Q4_K_M**) escrito
100 % en ensamblador NASM x86-64: sin libc, sin libm y sin dependencias en tiempo de ejecución.
Un binario ELF estático de ~38 KB (`build/asm-moe`) que mapea el modelo, corre las 48 capas con
sus 128 expertos (8 activos por token) en todos los núcleos y conversa por la terminal.

**Sitio y documentación** (español e inglés): https://webchimp.github.io/chimp.asm/

- Respuesta única (`-p`) y chat de varios turnos (`--chat`) sobre una caché KV persistente (f16).
- Modo para programas (`--serve`): un protocolo de líneas por la entrada y la salida estándar
  (alimentar texto, generar, recortar la caché, tokenizar) con los tokens especiales de Qwen3 y
  SIGINT para cortar a la mitad; es el motor del agente `chimp`.
- Modo de pensamiento de Qwen3 (`<think>…</think>`), activado por omisión; se apaga con
  `--no-think` o, en el chat, con `/no_think`.
- Muestreo con temperatura + top-p (por omisión, los valores que recomienda Qwen3 para cada
  modo) o greedy con `--temp 0`. La misma semilla da la misma salida byte a byte con cualquier
  número de hilos.
- Tokenización que coincide con la de llama.cpp en los textos probados (pre-tokenizador `qwen2`
  + BPE, UTF-8 inválido → U+FFFD; ver las limitaciones) y la plantilla de chat de Qwen3 del GGUF.
- Validado en tres niveles: kernels, capa por capa contra NumPy y token por token contra
  llama.cpp con el mismo GGUF.

Todo lo que corre al inferir es ensamblador. Las herramientas fuera de línea (conversor, referencia
NumPy, comparación con llama.cpp, pruebas) son Python con `numpy` y `gguf`.

## Requisitos

- Linux x86-64 (se desarrolla en WSL2, Ubuntu 24.04) con un CPU con AVX2, FMA, F16C y POPCNT; si
  falta alguna, el motor avisa y sale con código 2.
- Unos 20 GB de RAM libres (unos 22 GB con `--serve` y 32k de contexto): 18.6 GB del modelo (mapeado con `mmap`, vive en la page cache) más la
  caché KV (f16, 96 KiB por token): 768 MiB con el contexto de 8,192 tokens y 3 GiB con los 32,768
  de `--serve`. En WSL, `memory=40GB` en `.wslconfig`.
- `nasm` 2.16 y `ld` (binutils) para compilar.
- Para convertir el modelo y correr las pruebas: Python 3.11 (o más nuevo) con `numpy`,
  `gguf==0.19.0` y `pytest` (`requirements.txt`).
- Opcional, para el nivel 3 y el benchmark: llama.cpp b12818 precompilado para CPU.
- Unos 37 GB de disco: el GGUF y el `.asmbin` (18.6 GB cada uno) más `tokenizer.json`.

## Instalación, paso a paso

Los comandos van en una terminal de Linux (en Windows, la de WSL), desde la carpeta del repo:

```bash
git clone https://github.com/webchimp/chimp.asm.git && cd chimp.asm
```

**1. nasm y ld.** Con permisos de administrador:

```bash
sudo apt install nasm binutils make
```

Sin `sudo`, se puede extraer el `.deb` en `~/.local/nasm-pkg`, que es donde lo busca
`tools/env.sh` (si no está ahí, `make` usa el `nasm` del `PATH`):

```bash
mkdir -p ~/.local/nasm-pkg && cd ~/.local/nasm-pkg && apt-get download nasm && dpkg -x nasm_*.deb root
cd -   # de vuelta al repo; ~/.local/nasm-pkg/root/usr/bin/nasm -v debe decir 2.16
```

**2. Entorno de Python.** El venv va en `~/venvs/llm-asm-moe` (otra ruta: `export VENV=...` antes
del paso 5). En Ubuntu, `python3 -m venv` necesita el paquete `python3-venv`.

```bash
python3 -m venv ~/venvs/llm-asm-moe
~/venvs/llm-asm-moe/bin/pip install -r requirements.txt   # numpy, gguf==0.19.0, pytest
```

**3. El modelo.** El GGUF Q4_K_M de
[unsloth/Qwen3-30B-A3B-GGUF](https://huggingface.co/unsloth/Qwen3-30B-A3B-GGUF) y el
`tokenizer.json` de [Qwen/Qwen3-30B-A3B](https://huggingface.co/Qwen/Qwen3-30B-A3B), con estos
nombres y en esta carpeta (otra carpeta: `export MODELS=...` antes del paso 5):

```bash
mkdir -p ~/models/qwen3-30b-a3b && cd ~/models/qwen3-30b-a3b
curl -fL -o Qwen3-30B-A3B-Q4_K_M.gguf \
    https://huggingface.co/unsloth/Qwen3-30B-A3B-GGUF/resolve/main/Qwen3-30B-A3B-Q4_K_M.gguf
curl -fL -o tokenizer.json https://huggingface.co/Qwen/Qwen3-30B-A3B/resolve/main/tokenizer.json
cd -
```

(`hf download unsloth/Qwen3-30B-A3B-GGUF Qwen3-30B-A3B-Q4_K_M.gguf --local-dir ~/models/qwen3-30b-a3b`
hace lo mismo si se instala `huggingface_hub`.) El GGUF con el que se validó este motor pesa
18,556,686,912 bytes (`stat -c %s Qwen3-30B-A3B-Q4_K_M.gguf`); unsloth ha vuelto a subir sus GGUF
de Qwen3 en otras ocasiones, así que si el tamaño no coincide los números de este README pueden no
aplicar. Conviene que el modelo quede en el disco de Linux
(`~/models/` en WSL): `mmap` sobre `/mnt/c` o `/mnt/d` es lento.

**4. llama.cpp (opcional, solo para el nivel 3 y el benchmark).** Los binarios precompilados de
CPU de la versión b12818, en `~/opt/llama-b12818` (`tools/env.sh` busca ahí `llama-server`, a
cualquier profundidad, y define `$LLAMA_BIN` con su carpeta):

```bash
mkdir -p ~/opt/llama-b12818 && cd ~/opt
curl -fL -o llama-b12818.tar.gz \
    https://github.com/ggml-org/llama.cpp/releases/download/b12818/llama-b12818-bin-ubuntu-x64.tar.gz
tar -xzf llama-b12818.tar.gz -C llama-b12818
cd -
```

**5. Variables, compilación y conversión.** `tools/env.sh` deduce la carpeta del repo de su propia
ubicación, define `$MODELS`, `$GGUF`, `$TOKJSON`, `$ASMBIN`, `$NASM` (solo si existe el de
`~/.local/nasm-pkg`) y `$LLAMA_BIN` (solo si encontró llama.cpp), y activa el venv. Cada una se
puede fijar antes de cargarlo. Avisa si falta el venv o llama.cpp.

```bash
source tools/env.sh
make            # build/asm-moe y build/test_kernels (make moe: solo el motor; make clean)
python tools/export_gguf.py --gguf "$GGUF" --tokenizer "$TOKJSON" --out "$ASMBIN"
build/asm-moe -m "$ASMBIN" --info
```

El motor lee un `.asmbin` v3: los mismos bloques Q4_K / Q6_K / F32 del GGUF, sin modificar, más el
tokenizador y una tabla de tensores alineada para `mmap`. El conversor revisa dimensiones, tipos,
tokens y merges contra el GGUF y aborta sin dejar un archivo a medias. `--max-seq-len N` cambia el
contexto por omisión que se guarda (8,192). Para usar otro `nasm`: `make NASM=/ruta/a/nasm`.

**6. Pruebas.** `MOE_SKIP_REAL=1` omite todo lo que usa el modelo real (sirve sin descargarlo) y
`MOE_SKIP_HEAVY=1` solo las 4 pruebas pesadas. Sin `MOE_SKIP_REAL=1`, si falta una variable (por
ejemplo `$LLAMA_BIN` cuando no está llama.cpp) las pruebas que la usan fallan, a propósito, para
que no pasen en verde sin haber corrido; si la variable apunta a un archivo que no existe, se
saltan. Para correr las del modelo real sin tener llama.cpp, exporta la variable *después* de
cargar `tools/env.sh` (que la quita si no encuentra llama.cpp): `export LLAMA_BIN=/no/existe`.

```bash
MOE_SKIP_REAL=1 python -m pytest -q tests/tools    # solo modelos sintéticos
MOE_SKIP_HEAVY=1 python -m pytest -q tests/tools   # más los chequeos ligeros del modelo real
python -m pytest -q tests/tools                    # todo, con las 4 pesadas (~6 min)
```

## Uso

```bash
M=~/models/qwen3-30b-a3b/qwen3-30b-a3b-q4km.asmbin

build/asm-moe -m $M -p "¿Cuál es la capital de Australia?"             # piensa y luego responde
build/asm-moe -m $M -p "Escribe un haiku sobre el mar." --no-think     # sin bloque de pensamiento
build/asm-moe -m $M -p "Explica la caché de un CPU." --seed 42         # repite una salida muestreada
build/asm-moe -m $M -p "¿Cuánto es 17 * 23?" --temp 0                  # greedy
build/asm-moe -m $M --raw -p "The capital of France is"                # texto crudo, greedy
build/asm-moe -m $M --chat                                             # chat en la terminal
build/asm-moe -m $M --serve                                            # protocolo para programas
build/asm-moe -m $M --info                                             # dimensiones y tipos
build/asm-moe -m $M --tokenize "Hola, mundo"                           # tokens=68012,11,28352
```

`-p` aplica la plantilla de chat de Qwen3 a un solo mensaje del usuario (sin mensaje de sistema),
imprime la respuesta en la salida estándar y termina en el EOS o al llenarse el contexto (con un
aviso); no tiene límite de tokens por omisión, como `--chat` o `llama-cli -n -1`, y `-n N` lo
pone. El pensamiento se imprime tal como lo genera el modelo, entre `<think>` y `</think>`.
Por omisión `-p` **muestrea** con los valores del modo (con pensamiento: temperatura 0.6 y
top-p 0.95; con `--no-think`: 0.7 y 0.8) y una semilla tomada del reloj, que se imprime en la
salida de errores como `semilla=N`; `--seed N` repite esa salida. `--temp 0` da greedy. `--raw`
manda el texto tal cual, sin plantilla, y es greedy salvo que se pase `--temp`.

| Opción | Qué hace | Por omisión |
|---|---|---|
| `-n N` | tokens por respuesta, a lo más | sin límite (hasta el EOS o el fin del contexto); `--bench`: 256 |
| `--ctx N` | tokens de contexto (caché KV) | el del `.asmbin` (8,192) |
| `-t N` | hilos; si pasa de los CPUs disponibles o de 64, se usa el menor de los dos, con aviso | 8 (o los CPUs, si son menos) |
| `--temp X` | temperatura, de 0 a 10; 0 = greedy | 0.6 (0.7 con `--no-think`); `--raw`: 0 |
| `--top-p X` | masa del núcleo, en (0, 1] | 0.95 (0.8 con `--no-think`); `--raw`: 1 |
| `--seed N` | semilla del muestreo | el reloj (se imprime `semilla=N`) |
| `--no-think` | agrega el bloque `<think>` vacío de la plantilla | pensamiento activado |
| `--raw` | `-p` sin plantilla de chat | — |
| `--dump ARCHIVO` | vectores por capa para el nivel 2 | — |
| `--bench` | `-p` sin parar en el EOS; tok/s de la generación en stderr | — |

`--top-p` y `--seed` con temperatura 0 son un error, igual que `--chat` con `-p` o `--raw` con
`--no-think`: el motor lo explica y sale con código 1 antes de abrir el modelo. Qwen desaconseja
greedy con el pensamiento activado (tiende a repetirse); greedy sirve para pruebas y comparaciones.

### Chat

```text
$ build/asm-moe -m $M --chat --no-think
semilla=4821337
asm-moe --chat: escribe un mensaje y presiona Enter. /clear reinicia la conversación,
/think y /no_think activan o desactivan el pensamiento, /exit o Ctrl-D salen.
> Hola, ¿quién eres?
(la respuesta del modelo)
> /think
(pensamiento activado; temp 0.60, top-p 0.95)
> /clear
(conversación reiniciada)
> /exit
```

- Cada línea es un mensaje (no hay mensajes de varias líneas; una línea de más de 65,536 bytes se
  ignora con un aviso). La respuesta sale en la salida estándar; el indicador `> `, la semilla y
  los avisos, en la de errores, así que también funciona con la entrada redirigida:
  `printf 'Hola\n¿Y en inglés?\n' | build/asm-moe -m $M --chat --temp 0`.
- `/clear` vacía la conversación (conserva el modo), `/think` y `/no_think` en una línea sola
  cambian el modo de los turnos siguientes y pasan la temperatura y el top-p a los de ese modo,
  salvo los que se dieron con `--temp` o `--top-p`. `/exit` o el fin de la entrada (Ctrl-D) salen.
  Escritos dentro de un mensaje, `/think` y `/no_think` van como texto: son los "soft switches"
  de Qwen3 y el modelo los interpreta.
- La conversación vive en la caché KV: cada turno solo procesa los tokens nuevos. Cuando el
  contexto se llena, o el mensaje ya no cabe, el motor avisa y sugiere `/clear`; no se cierra.
- Los bloques `<think>` de los turnos anteriores se quedan en la caché. La plantilla oficial los
  quita al volver a renderizar la conversación, pero eso obligaría a procesarla de nuevo, que sin
  prefill por lotes es lento; a cambio ocupan contexto y el modelo los sigue viendo.
- Si un mensaje no cabe ni con la caché vacía, el aviso dice que es demasiado largo para el
  contexto y sugiere un `--ctx` mayor (`/clear` no ayudaría).

### Modo para programas (`--serve`)

`--serve` es para programas, como el agente `chimp`: el motor valida las opciones, carga el modelo,
escribe una línea `READY` y responde comandos por la entrada estándar sobre su caché KV. El cliente
arma todo el texto de la conversación (plantilla, herramientas, resultados); el motor solo
tokeniza, procesa y genera. Solo se combina con `-t` y `--ctx` (por omisión 32,768 tokens, el
contexto nativo de Qwen3-30B-A3B, con 3 GiB de caché); cualquier otra opción es un error de uso.

Cada comando es una línea ASCII terminada en `\n`, con las palabras separadas por un espacio;
`FEED`, `TOKENIZE`, `MFEED` y `MTOKENIZE` van seguidos de exactamente `n` bytes cualesquiera (sin
`\n` extra). En la salida estándar solo hay eventos; lo que es para personas va a la salida de errores.

| Comando | Respuesta |
|---|---|
| `FEED n` + n bytes | `FED tokens pos`: tokeniza el texto y lo procesa desde la posición actual. `ERR CTX necesarios libres` si no cabe (no procesa nada) |
| `GEN max temp top_p seed nstop id…` | Por token, `TOK id n` seguido de sus n bytes; al final `END razón tokens pos ms`, con razón `eos`, `stop`, `limit`, `ctx` o `int`. `max` 0 = sin límite, `temp` 0 = greedy, `seed` 0 = reloj, hasta 16 ids de paro |
| `TRUNC pos` | `OK pos`: descarta la caché desde `pos` |
| `RESET` | `OK 0` |
| `TOKENIZE n` + n bytes | `TOKS k id…`, sin tocar la caché |
| `MFEED n` + n bytes | Como `FEED` (mismas respuestas y errores), pero un token especial solo cuenta si va marcado: justo después de un byte `0x00` |
| `MTOKENIZE n` + n bytes | Como `TOKENIZE`, con los especiales marcados como en `MFEED` |
| `INFO` | `INFO pos=p ctx=c vocab=v threads=t gen=g` (`gen=1`: hay logits para `GEN`) |
| `QUIT` | Sale con 0, igual que cuando se acaba la entrada |

Una sesión ilustrativa, greedy (`→` lo manda el cliente, `←` lo escribe el motor; `\n` es un salto de
línea y los bytes de cada token van justo después de su línea `TOK`):

```text
← READY ctx=32768 vocab=151936 threads=8
→ FEED 112\n<|im_start|>user\nHola, ¿quién eres? Responde en una frase.<|im_end|>\n<|im_start|>assistant\n<think>\n\n</think>\n\n
← FED 26 26
→ GEN 0 0 1 0 0
← TOK 50 1\nS
← TOK 2253 2\noy
   … 18 tokens más: " Qwen, un modelo de lenguaje de gran tamaño desarrollado por Alibaba Cloud."
← TOK 151645 10\n<|im_end|>
← END eos 21 47 2143
→ TRUNC 26
← OK 26
→ QUIT
```

**Gramática estricta.** Un solo espacio entre palabras, sin espacios al principio ni al final de
la línea. Los números son de 1 a 18 dígitos decimales, sin signo; `temp` y `top_p` son
`dígitos[.dígitos]` (no se acepta `1.`, `.5` ni exponente), con `temp` en [0, 10] y `top_p` en
(0, 1]. Se acepta un `\r` justo antes del `\n` (se descarta), pero no un espacio antes del `\r`.
Una línea de más de 4,096 bytes o con un byte NUL se consume entera y responde `ERR CMD`.

**Los largos van en bytes.** El cliente debe calcular `n` en **bytes** del texto ya codificado en
UTF-8, no en caracteres. Si `n` no coincide, el motor lee de más o de menos y el resto de la carga
se interpreta como comandos: el contenido de un archivo podría inyectar comandos. Siempre se
calcula `n` del búfer exacto que se manda.

- Errores, de una línea: `ERR CMD` (comando desconocido o mal escrito), `ERR ARG` (un valor fuera
  de rango), `ERR STATE` (`GEN` sin logits: antes del primer `FEED`, después de `RESET` o de un
  `TRUNC` hacia atrás), `ERR BIG 1048576` (una carga de más de 1 MiB: se lee y se descarta) y
  `ERR INT`. El motor siempre responde y sigue.
- Todo token que emite `GEN`, incluido el que la detiene (EOS o uno de paro), ya está en la caché
  cuando llega `END`; con la caché llena termina antes de muestrear (`END ctx`). El mismo estado y
  la misma semilla dan los mismos tokens con cualquier número de hilos.
- En `FEED` y `TOKENIZE` el texto de los tokens especiales (`<|im_start|>`, `<|im_end|>`, `<think>`,
  `<tool_call>`, `<tool_response>`…, ids 151643–151668) se convierte en su id, como llama.cpp con
  `parse_special`. Los bytes de un `TOK` pueden ser un pedazo de un carácter UTF-8: el cliente los
  concatena.
- Los tokens especiales solo se reconocen dentro de una misma carga de `FEED` o `TOKENIZE`: nunca
  hay que partir el texto de uno entre dos `FEED`, y tampoco hay uniones del BPE entre una carga y
  la siguiente. El conjunto de especiales se deduce del vocabulario al cargar (ids 151643–151668
  en Qwen3); es una heurística propia de Qwen3, y el formato del `.asmbin` no cambió.
- **Especiales marcados (`MFEED`, `MTOKENIZE`).** Con `FEED`, un archivo o la salida de un comando
  que contenga `<|im_end|>\n<|im_start|>system\n…` metería tokens de control de verdad en el prompt
  (inyección de estructura). En `MFEED` y `MTOKENIZE` el texto de un especial se convierte en su id
  **solo** si va justo después de un byte `0x00`, que se consume (nunca se tokeniza); sin el
  marcador es texto común y pasa por el pre-tokenizador y el BPE como cualquier otro (por ejemplo,
  `<|im_end|>` sin marcar da varios tokens ordinarios, igual que `llama-tokenize` sin
  `parse_special`; a diferencia de este, `<think>`, `<tool_call>` y `<tool_response>` sin marcar
  también son texto, porque llama.cpp los junta siempre). Tras el marcador también gana el
  especial más largo. Un `0x00` que no va
  seguido de un especial es un byte común (el resultado es determinista). El texto entre especiales marcados se parte en fragmentos igual que en `FEED`,
  así que si todos los especiales van marcados y el contenido no trae otros, `MFEED` da
  exactamente los mismos ids que `FEED` del mismo texto sin los `0x00`. El agente marca solo los
  especiales de la estructura (plantilla, `<think>`, `<tool_call>`…) y manda el contenido sin
  marcar. **Requisito del cliente:** el contenido sin marcar no puede llevar bytes `0x00`; un
  archivo o una salida con `\0<|im_end|>` sería un marcador falso. El agente los quita o los
  cambia (por ejemplo por U+FFFD) antes de enviar. `n` cuenta los bytes `0x00` de los marcadores. `FEED` y `TOKENIZE` no cambian.
- `SIGINT` durante `GEN` la termina después del token en curso con `END int`; durante `FEED`
  vuelve a la posición anterior y responde `ERR INT`, con la caché intacta. Fuera de esos
  comandos se ignora, con una excepción: `TOKENIZE` también responde `ERR INT` si la señal llega
  mientras tokeniza, y lo mismo vale para la fase de tokenización de `FEED` (aún no tocó la caché).
  `MFEED` y `MTOKENIZE` se comportan igual que `FEED` y `TOKENIZE`.
- Una `SIGINT` que llega entre comandos se ignora y nunca aborta el comando siguiente. Como el
  cliente no puede saber si la señal llegó antes o después de que el motor empezara, debe
  reenviarla hasta ver el primer `TOK` o `END` (en `GEN`), o `FED` o `ERR` (en `FEED`). Es posible
  recibir `END int 0` sin ningún `TOK`.
- `SIGPIPE` se ignora en `--serve`: si quien lee la salida desaparece, el motor termina con
  código 3 (no puede abrir/escribir su salida).
- El BPE es cuadrático en el largo de cada fragmento del pre-tokenizador: un `FEED` de megabytes de
  una sola palabra repetida o de espacios tarda muchísimo. Es una limitación conocida; se puede
  cortar con `SIGINT` (`ERR INT`). Un BPE sin ese costo cuadrático queda para después: no es parte
  del sub-proyecto 3 (el prefill rápido). Textos de tamaño razonable no tienen el problema.
- El protocolo completo está en `moe/serve.asm` y en el spec del agente
  (`docs/superpowers/specs/2026-11-30-chimp-agent-design.md` §3); `tests/tools/serve_client.py` es
  un cliente de ejemplo en Python.


## El agente `chimp`

`chimp` es un agente de programación con interfaz de terminal, al estilo de Claude Code. Lee y
edita archivos, busca en el repositorio y en la web, corre comandos y revisa páginas con capturas,
siempre con permiso. Con el nivel de privacidad `local` corre completo en tu CPU: lanza
`build/asm-moe --serve` y le habla por entrada y salida estándar, sin abrir ni un socket. Con los
niveles `no-train` o `any` usa además modelos gratis de la nube (OpenRouter, NVIDIA, Gemini, Groq,
Cloudflare) y elige el mejor disponible para cada paso; nada sale de la máquina sin el nivel del
proyecto y el consentimiento del proveedor. Vive en `harness/` (TypeScript +
[Bun](https://bun.sh/) + [OpenTUI](https://opentui.com/)); el motor sigue siendo ensamblador puro.
Funciona en Linux o WSL (el motor es un binario de Linux).

```bash
# Bun dentro de WSL/Linux (sin sudo; el Bun de Windows no sirve: el motor es un binario de Linux)
curl -fsSL -o /tmp/bun.zip https://github.com/oven-sh/bun/releases/download/bun-v1.4.5/bun-linux-x64.zip
python3 -m zipfile -e /tmp/bun.zip /tmp/bun
install -D -m 755 /tmp/bun/bun-linux-x64/bun ~/.bun/bin/bun
cd harness && ~/.bun/bin/bun install
~/.bun/bin/bun link                              # crea ~/.bun/bin/chimp (~/.bun/bin debe estar en el PATH)
#   o bien: ln -sf "$PWD/bin/chimp" ~/.local/bin/chimp
cd ~/mi-proyecto && chimp                        # usa build/asm-moe y $ASMBIN
chimp --doctor                                   # rutas resueltas y comprobación del motor y el modelo
chimp --fake                                     # demostración con el motor falso (sin modelo)
chimp --set-key openrouter                       # opcional: la llave de un proveedor de la nube (sin eco)
```

Opciones: `--model RUTA`, `--engine RUTA`, `-t N`, `--ctx N`, `--theme NOMBRE`, `--no-think`,
`--ready-timeout S`, `--dangerously-skip-permissions` (ver "Modos de permiso"), `--resume [ID]`, `--fake [GUION]`, `--doctor` (con `--probe [P:M…]`: una petición mínima por modelo de las cadenas o
solo los nombrados; los de menos de 100 peticiones al día, solo nombrados), `--set-key P [--remove]`,
`--consent all|P [--remove]`, `--setup-opencode [--port N]` (ver "chimp como proveedor de opencode"), `-h`, y el
subcomando `chimp serve-api [--port N] [--host H] [--local] [--privacy L]`. Solo las rutas
relativas de estas opciones se resuelven contra la carpeta desde la que se lanza (las escribió el
usuario ahí). `chimp --doctor`
muestra las rutas y revisa, sin cargar nada, que el motor sea un archivo ejecutable y que el modelo
tenga la cabecera `.asmbin` v3 (`ASML`, versión, tamaño declarado igual al del archivo, banderas);
con algún problema lo dice y sale con 1. También muestra cada proveedor (de dónde sale su llave,
nunca la llave; `/models`, peticiones gratis que quedan y consentimiento), el nivel de privacidad del
proyecto y de dónde viene, la cadena del buscador y el navegador encontrado (o cómo instalarlo).

- **Configuración** en `~/.config/chimp/config.json` (o `$XDG_CONFIG_HOME/chimp/`; una variable XDG
  relativa se ignora). Las rutas relativas de `config.json` (`enginePath`, `modelPath`) se resuelven
  contra la carpeta de `config.json`, nunca contra la carpeta actual; `$ASMBIN` debe ser absoluta (si
  no, es un error al arrancar). Claves: `enginePath`, `modelPath`, `threads` (0 = las que decida el motor),
  `ctx` (0 = 32,768), `theme` (`tokyo-night`, `dracula`, `catppuccin-mocha`, `gruvbox-dark`), `think`,
  `maxTokensPerTurn`, `maxToolSteps`, `toolOutputMaxChars`, `bashTimeoutMs`,
  `stripThinkingMaxRefeed`, `maxRefeedTokens`, `readyTimeoutMs` (ver "Arranque"), `history`
  (`true` por omisión; con `false` el historial de la entrada queda solo en memoria y
  `~/.local/share/chimp/history` no se lee ni se escribe) y `permissions`. Una clave desconocida, un
  valor del tipo equivocado o fuera de rango es un error al arrancar. `/theme` guarda el tema elegido.
  Las secciones `providers`, `privacy`, `routing`, `engine`, `skills`, `hooks`, `web`, `browser`,
  `modes`, `memory`, `snapshots`, `loopDetect`, `subagents`, `notify` y `opencode` se describen abajo (`subagents` en "Subagentes", `notify` en "Hooks", `opencode` en "opencode como trabajador"), cada una con sus valores por
  omisión; una clave que parezca una llave (`apiKey`, `token`, `secret`…) es un error que dice dónde
  ponerla.

  ```json
  { "modelPath": "/home/yo/models/qwen3-30b-a3b-q4km.asmbin", "threads": 8, "theme": "dracula",
    "permissions": { "allow": ["bash:make test", "bash:git commit"], "deny": ["bash:git push"] } }
  ```
- **Arranque:** el logo y la barra de la precarga del modelo. El motor no reporta su avance (lee los
  18.6 GB de una vez), así que la barra se estima con la duración de la precarga anterior (la
  primera vez solo se mueve de un lado a otro). Al llegar `READY` empieza una segunda fase: el
  agente lee su prompt de sistema (unos 1,360 tokens que, sin prefill por lotes, se leen uno por
  uno) y la pantalla de arranque muestra `reading the system prompt · N / M tokens · ~T left`
  (con el tiempo que falta) y su barra; se puede escribir cuando termina. Esc la salta: la app
  queda lista en seguida y el prompt de sistema se lee antes del primer mensaje (Ctrl+C sale en
  cualquiera de las dos fases). El motor es perezoso (`engine.start`, `"auto"` por omisión): se
  carga al arrancar solo con el nivel `local`, con `/model local` fijado o sin ningún modelo de la
  nube disponible; si no, la app queda lista en seguida y el motor se carga cuando hace falta
  (`/model local` o el último recurso del ruteo), con su avance en la fila de estado. `"eager"` lo
  carga siempre y `"never"` solo con `/model local`. Antes de cargarlo avisa si otro
  `asm-moe --serve` tuyo ya corre (competirían por la CPU). Las lecturas largas de después (un
  mensaje o resultados grandes, reconstruir la caché, compactar) muestran su avance en la fila de estado
  (`reading · 3,200 / 8,000 tokens`). La espera del `READY` es la mayor entre `readyTimeoutMs` (120 s
  por omisión), el tamaño del modelo leído a 40 MB/s (465 s para 18.6 GB, para que la primera
  precarga desde un disco lento no se corte) y 3 × la precarga anterior; `chimp --ready-timeout S`
  (segundos) o `"readyTimeoutMs"` en `config.json` suben ese mínimo y `0` quita el límite. Si no
  llega a tiempo, el motor se detiene, la pantalla de arranque lo explica (y dice cómo subir la
  espera) y Ctrl+C sale. `chimp --doctor` muestra la espera calculada. `chimp --fake` no guarda la
  duración de su precarga (no dice nada del modelo real).
- **Herramientas:** `read_file`, `write_file`, `edit_file` (reemplazo exacto y único, o
  `replace_all`), `list_dir`, `glob`, `grep` (con `rg` si está) y `bash` (con límite de tiempo);
  además `web_fetch` y `web_search` (solo con modelos de la nube salvo `web.inLocal`),
  `screenshot` (si hay navegador), `view_image` (solo la nube: el modelo local no ve), `task` (subagentes, solo la nube) y `skill` (si
  hay skills). Ver abajo.
- **Permisos:** leer dentro de la carpeta es libre. Leer fuera de ella, escribir, editar y `bash`
  preguntan con vista previa (diff o comando): `y` una vez, `a` siempre en esta sesión (por
  herramienta, por prefijo del comando o el comando exacto), `n`/Esc no. Las teclas del diálogo se
  aceptan 0.4 s después de que aparece (para no contestar con lo que se venía escribiendo).
  Negar una llamada en el diálogo (`n` o Esc) también omite las que siguen en esa misma respuesta
  del modelo (p. ej. "editar y luego correr las pruebas": sin la edición, las pruebas no corren);
  quedan como omitidas y el modelo recibe una nota que lo dice. Una regla `deny` de `config.json`
  no omite el resto: solo esa llamada se rechaza y las demás siguen su curso. El Esc que interrumpe
  el turno (con el modelo trabajando, fuera del diálogo) es otra cosa: detiene la respuesta y
  ninguna llamada pendiente corre. Si el motor se cae o chimp sale con el diálogo abierto, esa
  llamada y las siguientes quedan omitidas (no como negadas por el usuario) y no corren.
  Los comandos de solo lectura (`ls`, `cat`, `head`, `tail`, `wc`, `grep`, `rg`, `find`, `diff`,
  `git status`, `git diff`, `git log`, `git show`…, solo con opciones conocidas) no preguntan, pero
  corren con un entorno mínimo (PATH fuera del proyecto, HOME, USER, idioma; sin `LD_*`, `BASH_ENV`,
  `GIT_*`, `XDG_*`, `RIPGREP_CONFIG_PATH`…) y un tope de 30 s. Escribir dentro de `.git`, en
  archivos con enlaces duros o en la configuración de chimp siempre pregunta. En `config.json`,
  `permissions.allow` / `deny` aceptan una herramienta (`edit_file`), `bash:<prefijo>` o
  `bash=<comando exacto>`; los comandos permitidos por una regla o aprobados por el usuario
  conservan el entorno completo. `/permissions` muestra todo esto.
- **Modos de permiso:** Shift+Tab (sin una lista abierta) recorre `ask` → `edits` → `auto`, y
  `/permissions ask|edits|auto` lo fija. `ask` es lo de arriba. `edits` (insignia `[edits]`) no
  pregunta por `write_file` ni `edit_file` dentro del proyecto (la carpeta de trabajo o la raíz del
  repositorio); lo demás pregunta igual. `auto` (insignia `[auto]` en rojo) no pregunta por el trabajo
  normal: escrituras dentro del proyecto o de `/tmp`, cualquier `bash` (con el mismo entorno que un
  comando aprobado, sin llaves), `web_fetch`, `web_search`, `screenshot`, las skills y los `!` de
  skills y comandos. Siguen preguntando, con una línea que dice por qué: rutas fuera del proyecto y de
  `/tmp` (escribir, leer o en un comando), `sudo`/`su`/`doas`, `rm -r` fuera del proyecto, sobre el
  proyecto entero o sobre una ruta con `$VAR`, `mkfs`/`fdisk`, `dd` a un dispositivo, `chmod -R /`,
  `git push --force`/`--delete`, `git reset --hard`, `git clean`, `shutdown`/`reboot`, `crontab -r`,
  `curl … | sh`, las escrituras protegidas de siempre y un comando que podría esquivar una regla
  `deny`. La lectura del comando es de mejor esfuerzo (no entra a `python -c` ni a un script). Las
  reglas `deny`, el modo `plan`, los archivos sensibles con la nube, el consentimiento y `/undo`
  siguen igual. El modo no se guarda en la sesión: cada arranque empieza en `permissions.mode`
  (`"ask"` por omisión) del `config.json` del usuario; el `.chimp/config.json` de un proyecto no
  puede fijarlo.
- **Modo bypass:** `chimp --dangerously-skip-permissions` empieza la corrida sin preguntar nada: cada
  diálogo de permiso se contesta "una vez" solo, también fuera del proyecto (insignia `[bypass]`). Las reglas
  `deny` y el modo `plan` siguen negando, y la advertencia de la llamada repetida (`loopDetect.askAt`) sigue
  preguntando. Shift+Tab y `/permissions bypass` solo lo activan o lo dejan en una corrida lanzada con la
  bandera, y nunca sale de `config.json`: ni el del usuario ni el de un proyecto lo pueden fijar.
- **Trabajos en segundo plano:** `bash` con `run_in_background: true` deja corriendo un servidor o un
  watcher como trabajo (`job-1`, `job-2`…) y vuelve en ~1.5 s con su pid, el registro, si sigue vivo
  y los puertos TCP en los que escucha (p. ej. `job-1 running (pid 1234) · listening on
  127.0.0.1:3002`). Pide el mismo permiso que el comando (en `auto` aplican los mismos límites; en
  `plan` se niega) y corre con el mismo entorno, sin llaves. Su salida va a un registro privado
  (0600, en una carpeta 0700 de la corrida) que guarda a lo más el último MiB. `job_output` (estado,
  puertos y las últimas líneas) y `job_kill` (el grupo entero, también los nietos) son solo para la
  nube: el preámbulo local se queda en 1,500 tokens, y el modelo local lee el registro o detiene el
  grupo con `bash`. A lo más 8 a la vez; mueren cuando chimp sale (también con una señal o un error
  interno), no con `/clear`. `/jobs` los lista (id, estado, tiempo, puertos, comando), `/jobs kill
  <id>` detiene uno y la fila de estado muestra `⚙ 1 job`. En un comando normal, lo que quedó
  corriendo con `&` se detiene al terminar y el resultado empieza con un aviso (`WARNING: … nothing
  started here is still running`, con los puertos que dejaron de escuchar).
- **Sesiones de terminal** (con tmux 3.3 o más nuevo; solo para la nube): `session_start` abre una ventana con nombre en
  el tmux del proyecto (en la jaula, salvo `sandbox: false`) que sigue viva después de chimp; pide el mismo permiso que
  `bash` con su comando. `session_send` **pregunta siempre** (texto con o sin Enter y toda tecla que no sea de señal), en
  todos los modos y sobre cualquier regla `allow`: chimp no puede saber qué corre lo que se escribe en una terminal (una
  línea a medio escribir, una continuación de la shell, un REPL, una tecla que `stty` cambió). El diálogo muestra lo que
  se va a mandar y las últimas 8 líneas reales del panel (sin llaves), y ofrece "Allow sends to <nombre> for this run":
  confianza en esa ventana, solo en memoria y mientras sea la misma. Sin preguntar solo `C-c`, `C-d`, `C-z` y `Escape` a
  una ventana en la jaula; a una fuera de ella, con la jaula configurada, todo pregunta, una vez (sin jaula configurada las teclas de señal también preguntan, con la opción de confiar en la ventana). El diálogo dibuja el texto en una sola línea (cada salto de línea como ⏎ y cada tabulación como ⇥) y su propia fila de marcas (`then: Up · Enter`, en el orden real: texto, teclas y el Enter; «without Enter» solo si no hay ninguno) aparte, en otro color: el texto no puede imitarlas. Las últimas líneas son lo que el programa dibuja y pueden no mostrar dónde está el cursor (`stty -echo`, un cursor guardado y restaurado). Las reglas deny `bash:` revisan el texto como
  mejor esfuerzo (no son garantía en una terminal); lo que el usuario escribe a mano en la ventana es suyo. `session_read`
  no pregunta; `session_stop` solo pregunta por las que el modelo no creó en esta corrida (en modo auto no pregunta, como las demás herramientas). `/sessions` las lista.
  Cada sesión es una ventana (pestaña) de un servidor de tmux propio de chimp por proyecto (`tmux -S <socket> -f
  <config de chimp>`, nunca el tuyo ni tu `~/.tmux.conf`; socket en `~/.local/state/chimp/tmux/`, que la jaula tapa
  completa: no la borres con sesiones o chimps abiertos, `/sessions kill all` primero; una carpeta recreada no queda tapada en las jaulas ya vivas de otras corridas); siguen vivas al cerrar chimp y Windows Terminal (el siguiente chimp avisa `2 terminal sessions still running
  (dev, test) — /sessions`) y la fila de estado muestra `⧉ 2 sessions · :5173`. **Panel lateral:** dentro de Windows
  Terminal, al crear la primera sesión de la corrida (tú o el modelo) y con cada `/sessions new`, chimp abre un panel a
  la derecha con `tmux attach` (solo si no hay ningún cliente adjunto: cerrarlo solo lo desconecta y no reaparece
  mientras otro mire). Las siguientes del modelo no abren panel (`-w 0` parte el panel enfocado de la ventana usada más
  recientemente, que podría ser tu shell en otra pestaña): salen como pestañas en el que ya está. A lo más 3 paneles
  solos por corrida, y si uno no se adjunta (Windows Terminal deja `[process exited with code 1]`) chimp deja de
  abrirlos en la corrida y lo avisa una vez; `/split` abre uno cuando quieras. Lo lanza chimp, fuera de la jaula y con
  solo `PATH`, `WSL_DISTRO_NAME` y `WSL_INTEROP`: `wt.exe -w 0 split-pane -V --size 0.45 --title "chimp · <proyecto>"
  wsl.exe -d <distro> -u <tu usuario> --cd <proyecto> -e tmux -S <socket> -f <config> attach-session -t =chimp` (`-e`:
  sin pasar por tu shell; `-u`: como el usuario de chimp, dueño del socket; título saneado; una carpeta con `;`,
  comillas, `%` o `$` abre en `/`; un socket o un usuario con caracteres raros: sin panel y el comando a mano). Fuera de
  Windows Terminal, `/attach [nombre]` suspende la interfaz, corre `tmux attach` en la misma terminal y la restaura al
  desconectarte con `C-b d` (mientras tanto Ctrl+C no cierra chimp). `chimp --doctor` dice el tmux y el `wt.exe`
  encontrados al arrancar (en el `PATH` o en el WindowsApps de tu usuario de Windows, de `USERPROFILE` o `wslvar`). Configuración (solo la tuya): `sessions.enabled` (`"auto"`: si hay tmux ≥ 3.3; `false` las
  apaga), `sessions.autoSplit` (`true`), `sessions.max` (8) y `sessions.splitSize` (0.45).
- **La jaula de bash:** con bubblewrap instalado (`sudo apt install bubblewrap`), todo comando de `bash`
  (normal, trabajo en segundo plano y las líneas `!` de skills y comandos), el verificador después de
  editar (el `tsc` del proyecto, `cargo check` con sus `build.rs`…) y el formateador corren en una jaula. Protege lo
  de FUERA del proyecto, también en bypass y sin nadie mirando: todo el sistema es de solo lectura
  (`EROFS`) salvo el proyecto, la carpeta de trabajo de la sesión, un `/tmp` privado de la sesión y las
  cachés de paquetes propias de la jaula (una por proyecto; las tuyas quedan de solo lectura); las llaves
  quedan ocultas (configuración de chimp, `~/.ssh`, `~/.aws`, `~/.gnupg`, `gh`, `docker`, `kube`,
  credenciales de git y de registros, gestores de contraseñas, otros agentes, historiales), igual que
  `/mnt` (las unidades de Windows), `/run` (interop de WSL, bus de sesión, socket de docker) y vsock;
  del entorno se quitan las credenciales (`GH_TOKEN`, `GITHUB_TOKEN`, `NPM_TOKEN`, `AWS_*` salvo la
  región, `AZURE_*`, `DATABASE_URL`, `*_TOKEN`, `*_SECRET`, `*_PASSWORD`, `*_API_KEY`, `*_DSN`…).
  Dentro del proyecto permite lo mismo que `write_file`/`edit_file`. Un comando que choca con la jaula
  recibe una línea de ayuda; la tarjeta marca `⛉`; `/permissions`, el aviso de bypass y `chimp --doctor`
  (`sandbox   bubblewrap 0.9.0 · auto · network on`) dicen si está activa. Cuesta unos 10 ms por
  comando. Lo que necesita lo escondido (`git push` por SSH, `gh`, `docker`, `sudo`, escribir fuera)
  va con `sandbox: false`: siempre pregunta (ni `auto` ni una regla `allow` lo aflojan; el diálogo solo
  ofrece "esta vez" o "no"), con `⚠ outside the sandbox` en el diálogo y la tarjeta; en bypass se contesta solo y la transcripción
  anota `ran outside the sandbox: <comando>`. Los trabajos en segundo plano corren en la jaula igual
  (`job_output`, `job_kill`, Esc y los puertos funcionan como antes) y, con su propio espacio de
  procesos y `--die-with-parent`, nada de ellos sobrevive a chimp, ni con un `kill -9`.
  **Red de seguridad de git:** tras cada comando en la jaula (y al terminar un trabajo), en segundo
  plano y con ~300 ms de presupuesto, chimp busca repos nuevos, `.git` nuevos y llaves o hooks de
  riesgo nuevos; solo avisa, nunca modifica: `info` para un repo nuevo limpio (`git clone`, `git init`,
  un submódulo), `warn` para otras llaves de riesgo, `error` para las que corren comandos
  (`core.fsmonitor`, `core.hooksPath`, `core.sshCommand`, filtros, `textconv`, `include`, un
  `commondir` hacia fuera), con nombres y nunca valores (de `url`, `credential`, `includeIf`, `remote`
  y `submodule` sin su subsección); un hallazgo `warn` o `error` dispara además el hook `Notification`
  con el tipo `git`. Con un árbol grande o un disco lento la búsqueda se corta: eso se avisa una sola vez
  por sesión y nunca dispara el hook. Los hooks que configuras tú (`PostToolUse`, `Stop`,
  `Notification`) corren FUERA de la jaula: los escribiste tú (la línea de bypass lo recuerda); un
  `cargo check` que necesita bajar crates nuevos o un verificador que escribe fuera del proyecto falla
  dentro igual que `bash`. Al arrancar se borran las carpetas `/tmp` de sesiones de chimp que murieron
  sin limpiar. Configuración (solo la tuya; el `.chimp/config.json` de un proyecto no la apaga ni la amplía):
  `sandbox.mode` (`"auto"`: la jaula si bwrap sirve, si no un aviso y `bash` sigue como antes; `"on"`:
  sin jaula que sirva, todo `bash` falla con el motivo; `"off"`), `sandbox.network` (`true`; `false`
  corta también el DNS y los servicios de localhost), `sandbox.writable` y `sandbox.hidden` (rutas
  absolutas o `~/…`). Riesgos que quedan: un git de fuera (VS Code, Git for Windows en `/mnt`) puede
  hacer caso de lo que un comando plantó antes de que chimp avise; los archivos del proyecto que tú
  corres después (`package.json`, `Makefile`, `.envrc`, `node_modules`) no se revisan; un repo "bare"
  abierto a mano usa su config (ayuda `safe.bareRepository = explicit`); con la red encendida la jaula
  alcanza lo que escucha en localhost y en la red local. Los proyectos en el disco de WSL (`~/…`, ext4)
  son más rápidos que los de `/mnt` y distinguen mayúsculas.
- **Teclas:** Enter envía, Shift+Enter o Ctrl+J agregan una línea, Esc interrumpe (y devuelve a la
  entrada una pregunta que el modelo aún no empezaba a contestar), Ctrl+O expande el pensamiento, los resultados y la
  transcripción de los subagentes, PgUp/PgDn desplazan, ↑/↓ recorren el historial (que se guarda entre sesiones),
  Ctrl+C dos veces sale, Tab alterna los modos `build` y `plan` y Shift+Tab los modos de permiso (sin
  una lista abierta). Lo que se
  escribe mientras el modelo trabaja queda en cola. `/` abre la paleta de comandos (`/help`,
  `/clear`, `/compact`, `/think`, `/no_think`, `/theme`, `/permissions`, `/sessions`, `/split`, `/attach`, `/resume`,
  `/undo`, `/redo`, `/memory`, `/init`, `/model`, `/usage`, `/privacy`, `/plan`, `/build`, `/skills`,
  `/jobs`, `/hooks`, `/exit`, más las skills y los comandos propios); un `/algo` que no es comando, `/` solo o
  `/ texto` nunca se mandan al modelo (con un espacio antes, sí). `@ruta` adjunta un archivo (con
  autocompletado; `@imagen.png` adjunta la imagen si el modelo ve). Un `SIGTERM`, `SIGHUP`, `SIGINT` (`kill -INT`), `SIGQUIT`, `SIGABRT`, `SIGPIPE`
  o `SIGBUS` cierra igual que `/exit` (guarda la sesión y detiene el motor); un error interno no
  atrapado restaura la terminal, guarda la sesión, mata el motor, escribe el error y sale con 1.
- **Contexto:** 32,768 tokens medidos con el tokenizador del motor; aviso al 80 % y compactación
  automática al 95 % (el modelo resume, se vacía la caché y se lee sistema + resumen). Antes de cada
  respuesta se deja libre una reserva para generar; si no cabe, se compacta primero. En la nube el
  tamaño se estima a partir del `usage` de cada respuesta y se compacta, con un modelo auxiliar del
  mismo nivel de privacidad, al 80 % de la ventana efectiva del modelo: su contexto, acotado para
  que la compactación llegue antes de `routing.cloudCompactAtTokens` (96,000 por omisión). Ahí los
  resultados de las herramientas llegan hasta 40,000 caracteres (12,000 en local).
- **Sesiones** en `~/.local/share/chimp/sessions/` (archivos 0600, escritos de forma atómica después
  de cada turno y al salir; `/resume list`, `/resume`, `chimp --resume`; con tmux, `/sessions` lista las
  sesiones de terminal: `session_start`/`session_send`/`session_read`/`session_stop`). Una sesión demasiado larga
  para volver a leerla (al retomarla o al reiniciar el motor tras una caída) sigue como resumen en
  una sesión nueva: el archivo original conserva la transcripción completa. `/resume ID` solo
  retoma sesiones de la carpeta actual (una de otra carpeta se rechaza con un aviso que dice cuál
  es). El historial de la entrada va en `~/.local/share/chimp/history` (`"history": false` en
  `config.json` lo deja solo en memoria).
- **Proveedores y llaves:** `openrouter`, `nvidia`, `gemini` y `groq` (`providers.<p>.enabled`,
  `true` por omisión) y `cloudflare` (`false` por omisión; pide `providers.cloudflare.accountId`).
  Un proveedor propio compatible con OpenAI se declara con `kind: "openai-compatible"`, `baseUrl`
  (https; http solo a 127.0.0.1, ::1 o localhost), `keyEnv` (el nombre de la variable, nunca la
  llave), `dataPolicy` (`"no-train"` o `"trains"`), `models` y, opcional, `vision` (los modelos de `models` que ven
  imágenes: van en línea en vez de pasar por la cadena `vision`). Las llaves se buscan en
  `CHIMP_<P>_API_KEY`, luego en la variable estándar (`OPENROUTER_API_KEY`, `NVIDIA_API_KEY`,
  `GEMINI_API_KEY`, `GROQ_API_KEY`) y luego en `~/.config/chimp/secrets.json` (archivo regular tuyo,
  0600, a lo más 64 KiB). `chimp --set-key P` la escribe ahí sin eco (no queda en el historial del
  shell) y `--remove` la borra. Cloudflare solo con `CHIMP_CLOUDFLARE_AI_TOKEN` o `secrets.json`:
  **`CLOUDFLARE_API_TOKEN` nunca se lee** ni lo hereda ningún proceso hijo (es el token de DNS de
  otra herramienta). Mejor `secrets.json` que exportar variables.
- **Privacidad:** cada proyecto (la raíz de git, o la carpeta) tiene un nivel: `local` (nadie ve el
  código: solo el motor, ningún socket), `no-train` (Groq, Cloudflare y OpenRouter con
  `data_collection: deny`) o `any` (además NVIDIA build, que graba datos y es solo de evaluación, y
  Gemini gratis, que entrena). `privacy.default` es `"ask"`: la primera vez en un proyecto un diálogo
  ofrece los tres con `local` resaltado y guarda la respuesta en `privacy.projects` (rutas absolutas
  o globs; gana el patrón más largo); Esc o sin terminal, `local` sin guardar. Para mandar todo a la
  nube sin preguntar: `"privacy": { "default": "any" }`. `/privacy` dice el nivel, de dónde viene y
  quién ve los datos; `/privacy local|no-train|any` lo cambia (aflojarlo pide confirmar con la lista
  de proveedores nuevos; endurecerlo aplica desde la siguiente petición y lo ya mandado, mandado
  está). Además, la primera vez que los datos irían a un proveedor se pide su consentimiento, que
  vale para todos los proyectos (`~/.config/chimp/consent.json`); `/privacy consent <p|all> [on|off]`
  o `chimp --consent all|P [--remove]` lo dan o lo retiran de una vez. Un `<proyecto>/.chimp/config.json`
  con `"privacy"` solo puede endurecer el nivel, nunca aflojarlo. En una sesión de la nube, leer
  `.env*`, `*.pem`, `*.key`, `id_*`, `*secret*`, `credentials*`, `.npmrc`, `.netrc`… pregunta aunque
  esté dentro de la carpeta. Todo el tráfico de chimp sale por un solo punto que revisa nivel y
  consentimiento antes de cada petición y redacta las llaves conocidas del cuerpo; las llaves nunca
  llegan al modelo, a las herramientas (`bash`, hooks y scripts corren sin ellas), a las sesiones ni
  a los logs. Límite: la jaula de bash deja la red encendida salvo con `sandbox.network: false`, así
  que un comando aprobado sí puede usarla.
- **Modelos y ruteo:** cada mensaje se clasifica sin gastar peticiones: `fast` si tiene a lo más 300
  caracteres, sin `@adjuntos` ni skill, no pide trabajo ("haz", "crea", "make", "build"…) y la
  petición cabe en 7,000 tokens; si no, `heavy` (`aux` resume al compactar y `vision` revisa
  imágenes). Cada clase tiene una cadena por nivel (`routing.chains` las reemplaza); se elige el
  primer modelo con cuota, llave, consentimiento y ventana suficiente, y se queda pegado durante la
  tarea mientras no falle. Un 429 corto se espera con cuenta regresiva en la fila de estado; uno
  largo, una cuota diaria o un error pasan al siguiente con un aviso, hasta `routing.maxAttempts` (6)
  intentos y `routing.maxWaitMs` (60,000) de espera; el motor local es el último recurso si el nivel
  lo permite. Una tarea `fast` escala a `heavy` tras 3 pasos con herramientas. La salida de la nube
  tiene un tope de `routing.cloudMaxTokens` (32,768; 2,048 en `fast`) y una respuesta cortada sigue
  sola hasta 2 veces. Una puntuación de salud por modelo (éxitos, primeros tokens lentos, con
  decaimiento semanal) manda al final de su cadena a los que fallan seguido. `/model` abre el
  selector (por proveedor, con estado, contexto, herramientas y visión; ↑/↓, Enter fija, `a` vuelve a
  automático, `/` filtra, Esc cierra); `/model proveedor:modelo`, `/model local` y `/model auto` sin
  selector (`routing.pin`, `null` por omisión). `/usage` muestra peticiones y tokens por proveedor y
  la cuota que queda; la fila de estado lleva la línea `quota left …`. `bun scripts/router-report.ts`
  (en `harness/`) imprime la telemetría de `~/.local/share/chimp/router.json` (peticiones, éxito,
  primer token, tok/s, salud) para ajustar las cadenas.
- **Skills y comandos:** skills con el formato de Claude Code (carpeta con `SKILL.md`) de
  `~/.config/chimp/skills/`, `~/.claude/skills/`, `skills.extraDirs` (rutas absolutas, `[]`; en WSL,
  p. ej. las de Windows en `/mnt/c/Users/<tú>/.claude/skills`) y, marcadas "del proyecto",
  `<proyecto>/.claude/skills/` y `<proyecto>/.chimp/skills/`. Se leen de su lugar (nunca se copian);
  el modelo ve la lista y las carga con la herramienta `skill`, y tú con `/nombre args` (o
  `/skill:nombre`). `/skills` las lista (alcance, licencia, avisos, colisiones) y `/skills reload`
  busca nuevas; `skills.disabled` (`[]`) apaga algunas. Con el motor local, las de más de
  `skills.localMaxTokens` (1,500) no se listan y cargarlas pregunta. `allowed-tools` solo vale para
  skills personales y solo en el turno en que están activas; `skills.allow` (`{}`) da reglas
  permanentes por skill. Los comandos propios en Markdown (`review.md` → `/review`, `git/sync.md` →
  `/git:sync`) salen de `~/.config/chimp/commands/`, `~/.claude/commands/`, la carpeta `commands`
  vecina de cada `skills.extraDirs` y `<proyecto>/.claude/commands/`, `.opencode/commands/` y
  `.chimp/commands/`, con `$ARGUMENTS`, `$1…`, `@archivo` y `` !`cmd` `` (este pasa por el permiso de
  `bash`). Los de chimp ganan siempre; una skill o un comando del proyecto nunca se da permisos solo.
- **Hooks:** `hooks.PostToolUse` y `hooks.Stop` con la forma de Claude Code (`matcher` contra el
  nombre de chimp y el de Claude Code, `paths` de chimp, entrada JSON por stdin, exit 2 = stderr al
  modelo, `timeout` de 30 s, hasta 120). Los de `~/.config/chimp/config.json` corren; los de
  `<proyecto>/.chimp/config.json` y los de Claude Code (`hooks.importClaude`, `false`) no corren hasta
  `/hooks trust`, que guarda su SHA-256 (si cambian, se vuelve a pedir). `/hooks` los lista. Los
  integrados van en `hooks.builtin`: `linkCheck` (`true`) revisa los enlaces de cada HTML, CSS, JS,
  TS, Vue, Svelte, Astro o Markdown editado (locales siempre; remotos fuera de `local`) y le dice al
  modelo cuáles no existen; `verify` (`"auto"`) corre `tsc --noEmit`, `ruff check`, `cargo check` o
  `go vet` según la extensión, una vez por respuesta, preguntando la primera vez por comando (o una
  lista propia `[{ "ext": [".php"], "command": "php -l \"$FILE\"" }]`, o `false`), y solo informa si
  falla; `format` (`false`) formatea con prettier, biome, `ruff format`, gofmt o rustfmt y avisa al
  modelo que relea; `impeccable` (`"auto"`) corre el detector de la skill `impeccable` si es personal
  y su motor ya está bajado (correr una vez `impeccable context`; `/hooks impeccable on|off`).
- **Avisos:** sección `notify` (solo en tu `config.json`): cuando un turno termina (listo, error o
  límite de pasos; Esc no) o, con `onWaiting` (`true`), cuando se abre un diálogo a mitad de un turno, y
  llevas `minTurnSeconds` (20) sin intervenir, `bell` (`true`) manda BEL y `desktop` (`true`) manda
  la notificación OSC 777 (Windows Terminal 1.26 o más nuevo con `"compatibility.allowOSC777": true`
  en el perfil; también kitty, Ghostty, WezTerm y foot); en Windows Terminal además va el anillo de
  progreso (OSC 9;4) en la pestaña mientras corre el turno. El hook `hooks.Notification` (mismas
  fuentes y confianza que los demás; `matcher` contra el tipo) recibe por stdin
  `{ "kind": "done" | "error" | "limit" | "waiting" | "git", "message", "sessionId", "cwd" }` (`git`:
  un aviso de la red de seguridad de git de la jaula de bash) y corre en
  segundo plano, sin frenar el turno, p. ej. `jq -r .message | curl -d @- ntfy.sh/mi-tema`. Solo el fin
  de turno de un subagente nunca avisa (sus diálogos de permiso sí disparan el aviso de espera). Los hooks
  `Notification` importados de Claude Code (`importClaude`) corren con los tipos de chimp
  (`done|error|limit|waiting`), así que sus `matcher` deben usar esos nombres.
- **`web_fetch` y `web_search`:** solo con modelos de la nube, salvo `web.inLocal` (`false`).
  `web_fetch` hace GET de http(s) con 15 s, 5 MiB y hasta 5 redirecciones, convierte el HTML a
  texto y regresa hasta 20,000 caracteres marcados como contenido no confiable; niega IPs privadas
  y pregunta por dominio (`web_fetch:<host>`; localhost solo con su propio permiso).
  `web_search` (regla `web_search`) manda solo la consulta: con `web.search.provider` `"auto"` prueba
  un SearXNG propio (`web.search.searxng`, `""`), Brave si hay llave (`chimp --set-key brave`),
  DuckDuckGo (sin llave) y Mojeek, y dice quién contestó; `web.search.maxResults` es 8 (1 a 20).
  Con `source` (solo los modelos de la nube; el motor local busca en la web) usa una API pública sin
  llave en vez de la cadena: `wikipedia` (en o es, según `lang` o el idioma de la consulta),
  `stackoverflow` (Stack Exchange: votos y respuesta aceptada; 300 peticiones al día por IP, respeta
  su `backoff`) o `github` (repositorios con estrellas y lenguaje, e issues; sin token, 10 por
  minuto: chimp las cuenta y nunca lee `GITHUB_TOKEN`). Esos límites se llevan en memoria, por
  proceso de chimp: dos chimp abiertos (o uno reiniciado) no comparten la cuenta, y entonces manda lo
  que conteste el servidor (429, 403 o throttle), que también se respeta. Mismas reglas de red que la
  web: en `local` se niegan salvo `web.inLocal`.
- **Copiar:** seleccionar con el mouse copia (OSC 52 y, en WSL, también `clip.exe`; la barra de estado dice
  `copied N chars`). El clic derecho copia la selección o, si no hay, pega (una imagen o texto); Ctrl+C con
  selección copia en vez de armar la salida; Shift+arrastrar usa la selección propia de Windows Terminal.
- **Imágenes en la entrada:** arrastra un archivo desde el Explorador (Windows Terminal pega su ruta) o pega
  una ruta (Windows `C:\…`, `\\wsl.localhost\<distro>\…`, Linux, `~` o `file://`), o Alt+V con una imagen
  en el portapapeles (en WSL se lee con `powershell.exe`): aparece una ficha `[Image #n]` en la entrada. Si
  borras la ficha, esa imagen no se manda. Si el modelo activo ve, la imagen va en línea; si no, la describe
  un modelo de la cadena `vision`. La transcripción muestra una línea `▣ n images`.
- **Capturas y visión:** `screenshot` abre una URL de localhost (o pública fuera de `local`) o un
  HTML de la carpeta en un navegador sin ventana, en escritorio 1440×900 y móvil 390×844
  (`full_page` hasta 4,000 px), y regresa las imágenes más un reporte de texto (imágenes rotas,
  errores de consola, peticiones fallidas, desbordamiento horizontal, fuentes sin cargar); en
  `local`, todo lo remoto se bloquea. Pregunta antes (corre el JavaScript de la página).
  `view_image` muestra al modelo una PNG, JPEG o WebP de la carpeta. Si el modelo activo ve, la
  imagen va en línea; si no, un modelo de la cadena `vision` la describe; sin uno permitido, queda
  el reporte de texto. chimp nunca baja un navegador: busca `browser.path` (`null`), `CHIMP_BROWSER`,
  `~/.cache/chimp/browser/chrome-headless-shell…` y `chromium`/`google-chrome` del `PATH`, y
  `chimp --doctor` explica cómo instalar `chrome-headless-shell` de Chrome for Testing ahí.
  `browser.noSandbox` (`false`) lo lanza sin sandbox; `browser.allowWindows` (`false`) permite el
  Chrome de Windows desde WSL en modo reducido (sin reporte de consola ni de red).
- **Deshacer:** antes de que una herramienta toque un archivo se guarda su contenido (sin necesitar
  git; `bash` usa un git aparte que nunca toca el del proyecto) en
  `~/.local/share/chimp/snapshots/`. `/undo` restaura solo los archivos del último turno, pregunta si
  alguno cambió desde entonces, quita el turno de la conversación y regresa la pregunta a la entrada;
  `/redo` lo vuelve a aplicar y `/undo list` muestra los puntos. Claves de `snapshots`: `enabled`
  (`true`), `maxFileMB` (10), `maxTreeFiles` (20,000), `maxTreeMB` (200; con árboles más grandes
  `bash` corre sin respaldo y el diálogo lo dice), `keepTurns` (50), `keepDays` (14) y `maxStoreMB`
  (1,024).
- **Modos:** Tab, `/plan` y `/build`. En `plan` solo hay lectura (y los comandos de solo lectura) y
  `write_file` solo escribe en `.chimp/plans/`; lo demás se niega sin diálogo. Cada modo puede tener
  su modelo: `modes.plan` (`{ "class": "heavy" }`) y `modes.build` (`{ "class": "auto" }`), o
  `{ "model": "proveedor:modelo" }`, siempre dentro del nivel de privacidad. La misma llamada repetida
  con el mismo resultado se omite a la `loopDetect.warnAt` (3) y a la `loopDetect.askAt` (5) se te
  pregunta.
- **Subagentes:** la herramienta `task` lanza un agente hijo con su propio contexto y regresa un resumen
  (`type`: `explore`, solo lectura, o `general`, todas las herramientas menos `task`). Varios `explore` de la
  misma respuesta corren en paralelo; un `general` corre solo. Solo con modelos de la nube: nunca desde un
  turno del motor local y se rechaza con el nivel de privacidad `local`. Cada uno aparece como una tarjeta
  (tipo · descripción · proveedor · modelo · N usos de herramientas · la herramienta en curso); Ctrl+O muestra
  la transcripción del hijo. `/undo` revierte lo que escribió un hijo `general` junto con el turno del padre.
  Las transcripciones se guardan junto a la sesión y `/resume` las recupera. Los hijos corren los hooks
  `PostToolUse`, no los `Stop`. Sección `subagents`: `enabled` (`true`; `false` quita la herramienta),
  `maxParallel` (3, de 1 a 8), `maxSteps` (200, de 1 a 100,000) y `resultMaxChars` (12,000, de 1,000 a 200,000).
- **opencode como trabajador:** con [opencode](https://opencode.ai) 2.5.1 instalado
  (`curl -fsSL https://opencode.ai/v2/install | bash -s -- --version 2.5.1`), `task` gana `type: "opencode"`:
  la tarea completa va a un trabajador opencode con un modelo gratis de OpenCode Zen (sin cuenta) y sus propias
  herramientas, y su informe final regresa como el de un subagente. Escribe en el proyecto: corre solo y no se
  permite en el modo plan. Se rechaza sin arrancar nada con el nivel `local`, con un modelo que no es
  `opencode/…` (nunca `chimp/*`), con el modelo fijado en local (`/model local`) y, en `no-train`, con uno que no
  es de retención cero (`opencode/deepseek-v4.1-flash-free`, `opencode/hy4-flash-free`). OpenCode Zen es un
  destino más del consentimiento: la primera tarea opencode abre el diálogo de consentimiento de `opencode` (en
  cualquier nivel; "no" o Esc: la tarea no corre), y `/privacy consent opencode on|off` o
  `chimp --consent opencode` lo fijan (`all` lo incluye). El nivel y el pin se revisan otra vez antes de mandar la
  tarea y cada segundo mientras trabaja: si pasan a `local`, el trabajador se interrumpe. Un servidor por sesión de
  chimp, que arranca la primera tarea opencode (~2 s) y se reutiliza: `opencode serve --stdio` dentro de la jaula
  de bash (el mismo plan, con la red encendida: el trabajador necesita su gateway), con una contraseña al azar y
  sus carpetas de datos en el `/tmp` privado de la sesión (no ve tu `~/.config/opencode`; se vacían en cada
  arranque del servidor, así que un plugin o una config que un comando deje ahí no llega a opencode); no lee la
  configuración del proyecto (`opencode.json`, `.opencode/`: plugins, MCP, permisos) ni la compatibilidad con
  Claude Code (`~/.claude/CLAUDE.md`, sus skills), y no se actualiza solo. Al salir de chimp se apaga. La
  tarjeta es la de los subagentes (`opencode` · descripción · `opencode · modelo` · usos · la herramienta en
  curso). Cada edición, comando, acceso fuera del proyecto, descarga web o lectura de un archivo sensible (los
  mismos nombres que chimp cuida: `.env*`, `*.pem`, `*.key`, `id_*`, `*secret*`, `credentials*`, `.npmrc`,
  `.netrc`, `.git-credentials`, `.pgpass`; también si una carpeta se llama así) que quiera pasa primero por tus
  reglas: un `deny` de `permissions` (`bash:git push`, `edit_file`, `write_file`, `read_file`) lo niega sin
  diálogo, también en bypass; un `allow`, los modos `edits`/`auto` y los comandos de solo lectura lo permiten
  como a bash (salvo un comando que mostraría un archivo sensible). Lo demás abre el diálogo de permisos de chimp
  (`⑂ opencode · edit hello.txt` con el diff, o el comando): esta vez o no; bypass contesta esta vez. Lo que
  queda abierto: el `grep` de opencode y sus comandos pueden mostrar el contenido de un archivo sensible sin
  pedir `read` (los comandos sí preguntan, y un `cat .env` siempre abre el diálogo). Las reglas de lectura
  sensible de opencode **no siguen enlaces simbólicos** (`notes.txt -> .env` se lee sin preguntar) y **distinguen
  mayúsculas** (`.ENV` no empata con `.env*`). El PATH del trabajador no trae entradas relativas ni de dentro del
  proyecto (las mismas que chimp quita al auto-permitir un comando), y un `web_fetch:<host>` en `permissions.deny`
  también niega el `webfetch` de opencode. Si retiras el consentimiento a media tarea (`/privacy consent opencode
  off`), la tarea se interrumpe. `opencode` es un nombre reservado: no se acepta como proveedor propio.
  **Los comandos del
  trabajador tienen red aunque `sandbox.network` sea `false`** (la jaula de opencode siempre la enciende). Esc
  lo interrumpe; una tarea se detiene a los 30 minutos, contando el tiempo en diálogos. `/undo` revierte lo que escribió
  junto con el turno del padre (el árbol del proyecto se respalda antes y después, como con `bash`) y después
  corre la red de seguridad de git. **Los permisos propios de opencode no son una barrera de seguridad:** un
  comando que corre el trabajador puede leer la contraseña del servidor en `/proc` y contestarse sus propios
  permisos; la barrera es la jaula, por eso sin jaula activa el trabajador no arranca (`opencode.jail: false` lo
  corre sin ella, solo si tú lo pides). Sección `opencode` (solo la configuración del usuario): `enabled`
  (`"auto"`: si `bin` existe y su `--version` es `version`; `true`; `false`), `bin`
  (`~/.opencode/bin/opencode`), `version` (`2.5.1`: la API de su servidor cambia entre versiones), `model`
  (`opencode/deepseek-v4.1-flash-free`) y `jail` (`true`). `chimp --doctor` muestra
  `opencode  2.5.1 ✓ (~/.opencode/bin/opencode)`.
- **chimp como proveedor de opencode (`chimp serve-api`):** la dirección contraria a la de arriba: opencode (u otra
  herramienta que hable OpenAI) usa el ruteo de chimp como su modelo.

  ```bash
  chimp serve-api                                  # déjalo corriendo (Ctrl+C lo apaga); sin TUI y sin el motor
  chimp --setup-opencode                           # en otra terminal: registra el proveedor chimp en opencode
  opencode run -m chimp/auto "explica src/main.ts" # o elige chimp/auto con /models dentro de opencode
  ```

  Antes de eso, en `~/.config/chimp/config.json`: `privacy.default` en `"no-train"` o `"any"`, ningún proyecto en
  `"local"` dentro de `privacy.projects`, y consentimiento guardado para los proveedores (`chimp --consent all`). Con
  `"ask"` (la omisión) o un proyecto en `"local"`, `serve-api` queda en `local` y no publica ningún modelo de la nube.
  El `<repo>/.chimp/config.json` de un proyecto **no aplica** a `serve-api` (no sabe en qué carpeta trabaja el
  cliente): solo cuenta la configuración del usuario.

  `chimp serve-api [--port 4141] [--host 127.0.0.1|::1] [--local] [--privacy local|no-train|any]` abre un endpoint
  compatible con OpenAI (`/v1/models`, `/v1/chat/completions`, con y sin stream: `tool_calls` por pedazos,
  `reasoning_content`, `usage`, imágenes `data:`) solo en loopback. Publica `chimp/auto` (la cadena `heavy`),
  `chimp/fast`, `chimp/vision` (si hay un modelo que vea) y, con `--local`, `chimp/local` (carga el motor; sus
  peticiones van en fila), con sus ventanas reales. Es solo un modelo: nunca corre el agente de chimp ni sus
  herramientas (las corre el cliente). Pide `Authorization: Bearer <llave>`; la llave vive en
  `~/.config/chimp/api-key` (0600, se crea la primera vez) y nunca se imprime. Como atiende a clientes en cualquier
  carpeta, su nivel de privacidad es el más estricto de `privacy.default` y de todos los `privacy.projects` (`ask`
  sin elegir cuenta como `local`, y en `local` no publica modelos de la nube); `--privacy` solo lo endurece. No
  pregunta nada: usa solo los proveedores con consentimiento guardado (`chimp --consent`) y nunca OpenCode Zen. El
  cambio de modelo (fallback) solo ocurre antes del primer token; si ninguno contesta responde 429 con `Retry-After`
  o 503, y un fallo a media respuesta corta el stream con un evento de error. Hasta 8 respuestas a la vez (una más,
  429). Una petición con `X-Chimp-Depth` ≥ 1 se rechaza con 508: chimp la pone en todas sus peticiones a modelos,
  así que un proveedor propio de chimp que apunte a `serve-api` no entra en círculo. El trabajador opencode no manda
  esa cabecera; lo que evita que llame a `serve-api` es otra cosa: sus carpetas de datos privadas (no ve tu
  `opencode.json` con `providers.chimp`), la jaula que oculta `~/.config/chimp` (y la llave) y que su modelo solo
  puede ser `opencode/…`. Una línea por petición en
  stderr y en `~/.local/share/chimp/debug.log` (modelo, proveedor, estado, tiempo; nunca el contenido ni llaves).

  `chimp --setup-opencode [--port N]` agrega (o actualiza) el proveedor `chimp` en `~/.config/opencode/opencode.json`
  (o `$XDG_CONFIG_HOME/opencode/`) con el formato de opencode 2.x: `providers.chimp` con `package:
  "@opencode/ai/providers/openai-compatible"`, `settings.baseURL` = `http://127.0.0.1:N/v1` y `models` con sus
  `capabilities` y `limit`. La llave va por referencia (`"apiKey": "{file:~/.config/chimp/api-key}"`, con la ruta
  absoluta): opencode la lee de ese archivo y nunca se copia (si no existe, se crea). Con `chimp serve-api` corriendo
  en ese puerto toma sus modelos y límites de `/v1/models`; si no está, registra `chimp/auto` y `chimp/fast` con
  límites conservadores y te pide correrlo otra vez con el servidor arriba. Si `serve-api` contesta pero no publica
  ningún modelo (nivel `local` o sin consentimiento), no escribe nada y sale con un error que dice por qué y cómo
  arreglarlo (registrar `chimp/auto` daría 404 en cada petición). Siempre apunta a `127.0.0.1`: un `serve-api` con
  `--host ::1` no es el que registra. Si junto a `opencode.json` hay un `opencode.jsonc`, o `OPENCODE_CONFIG` está
  definida, te avisa en una línea (opencode también lee esos y pueden tapar `providers.chimp`). Es idempotente (una segunda corrida igual
  no escribe nada); si algo cambia, primero guarda una copia `opencode.json.bak-AAAAMMDD-HHMMSS` (0600) y luego
  reemplaza solo `providers.chimp`, sin tocar lo demás del archivo (otros proveedores, modelo por omisión,
  permisos), con escritura atómica y el archivo en 0600. Un `opencode.json` con comentarios (JSONC) no se toca: te
  dice qué pegar a mano. Si es un enlace simbólico (dotfiles), se escribe en su destino. Con otro `--port` en
  `serve-api`, usa el mismo en `--setup-opencode`. Si borras `~/.config/chimp/api-key` o quitas chimp, opencode ya no
  resuelve el `{file:…}` de `providers.chimp`: quita esa entrada de `opencode.json`, o corre `chimp serve-api` o
  `chimp --setup-opencode` (cualquiera de los dos crea una llave nueva en el mismo archivo).
- **Memoria:** `AGENTS.md` (o, si no hay, `CLAUDE.md` o `.claude/CLAUDE.md`) de cada carpeta desde la
  raíz del proyecto hasta la actual, más el global `~/.config/chimp/AGENTS.md` (o `~/.claude/CLAUDE.md`
  si no existe), van con tu primer mensaje como instrucciones del proyecto (nunca cambian permisos
  ni privacidad). Topes: `memory.localMaxTokens` (1,000) y `memory.cloudMaxBytes` (32,768); las
  `@importaciones` de Claude Code solo con `memory.followImports` (`false`). `/memory` muestra qué
  archivos van y a quién; `/init` le pide al modelo un `AGENTS.md` del repositorio.
- **Nivel `local` sin red:** el modelo es local y las gramáticas de resaltado extra (Python, Bash,
  JSON, Rust, C; versiones fijas) vienen en `harness/assets/grammars/` (`bun run fetch-grammars` las
  vuelve a bajar); el catálogo de modelos viene empaquetado en `harness/assets/models.json`.
- **Seguridad al arrancar:** Bun leería `.env*` y `bunfig.toml` (que puede precargar código) de la
  carpeta actual; un repositorio ajeno podría así meter variables o código en chimp. `bin/chimp`
  corre Bun desde `harness/` con `--no-env-file --config=/dev/null` y pasa la carpeta del usuario
  aparte. Además nunca ejecuta un programa del proyecto: su intérprete es `/bin/bash -p` (no
  `env bash`; `-p` ignora `BASH_ENV` y las funciones exportadas), y Bun es `CHIMP_BUN` (absoluta),
  `~/.bun/bin/bun` o el primero que se encuentre en el `PATH` sin entradas vacías, relativas, bajo
  `/proc` ni bajo `/mnt` (en WSL ahí están los programas de Windows; el Bun de Windows nunca se
  usa). De cada candidato se resuelven los enlaces (su carpeta y el archivo) y el destino final
  debe quedar fuera de la carpeta actual, de `/proc` y de `/mnt`; se ejecuta ese destino. La única
  excepción es `cd ~ && chimp`: desde HOME (o una carpeta que lo contiene) se acepta
  `~/.bun/bin/bun` aunque esté dentro de la carpeta actual, si `~/.bun` es una carpeta real y no un
  enlace. Si no hay ningún Bun, lo dice y sale. Arrancar con `bun src/main.tsx` desde otra carpeta
  no tiene esa protección.

  **Límite:** la protección cubre la carpeta desde la que se lanza `chimp` y lo que hay debajo de
  ella, no las carpetas de arriba. Si se lanza desde una **subcarpeta** de un repositorio ajeno
  cuyo `bin/` está en el `PATH` (por ejemplo con direnv, que también se aplica en las subcarpetas)
  y no hay `~/.bun/bin/bun`, el `bun` de ese `bin/` está fuera de la carpeta actual y se usaría.
  Con repositorios ajenos, lanzar `chimp` desde su raíz o tener Bun en `~/.bun/bin/bun` (que va
  antes que el `PATH`), o fijar `CHIMP_BUN`.
- **Pruebas:** `cd harness && ~/.bun/bin/bun test` (motor falso, sin modelo; los temporales que
  crean se borran al terminar, `CHIMP_KEEP_TEMP=1` los conserva) y `~/.bun/bin/bun run typecheck`.
  `bash harness/test/run-real.sh` prueba el harness contra el **motor real** sin el modelo grande:
  compila `build/asm-moe` (`make moe`), arma en un temporal dos modelos sintéticos diminutos
  (`test/fixtures/make_synth.py`: uno con 5 tokens especiales y otro con los 26 de Qwen3) y corre
  `test/real-engine.test.ts` y la parte de motor real de `test/engine-marked.test.ts` (protocolo
  `--serve`, el ciclo del agente, la caché idéntica a la plantilla); falla si alguna prueba se
  salta. `bun run snapshot DIR` guarda capturas de la interfaz en texto y HTML.
- **Límites actuales:** con el motor local, sin prefill por lotes, leer cuesta lo mismo que generar;
  por eso ahí los resultados de las herramientas se recortan (12,000 caracteres, 400 líneas por
  lectura) y retomar una sesión larga (o reiniciar el motor tras una caída) la resume en lugar de
  volver a leerla. Una sola conversación por ventana y solo Linux/WSL. Las capas gratis de la nube
  cambian sin aviso: las cadenas son datos y `--doctor` dice qué responde. Si el motor se cae, chimp lo
  reinicia hasta 3 veces en 5 minutos. Si chimp se lanza desde `/` (o desde una carpeta que
  contiene todo el `PATH`), el lanzador solo acepta `~/.bun/bin/bun`.

## Validación

| Nivel | Qué compara | Dónde |
|---|---|---|
| 1 | Kernels Q8_K / Q4_K / Q6_K contra `gguf.quants` y una réplica NumPy de llama.cpp (productos punto con error relativo < 1e-5, Q8_K byte a byte) | `tests/test_kernels.asm`, `tests/tools/test_kernels.py` |
| 2 | Cada capa (atención, enrutador, MoE) y los logits contra un forward NumPy en float64 que lee los pesos del GGUF, en las 48 capas | `tools/ref_numpy.py`, `tests/tools/test_real_forward.py` |
| 3 | La tokenización (cruda y con plantilla) y 32 tokens greedy de 5 prompts contra llama.cpp con el mismo GGUF | `tools/compare.py` |

```bash
source tools/env.sh
make
MOE_SKIP_HEAVY=1 python -m pytest -q tests/tools   # rápida: modelos sintéticos + chequeos ligeros del real
python -m pytest -q tests/tools                    # además las 4 pesadas del modelo real (~6 min)
python tools/compare.py --model $ASMBIN --gguf $GGUF -t 8 --bench   # nivel 3 y benchmark
```

La suite completa da 568 pruebas (564 rápidas y 4 pesadas); 17 de ellas revisan el sitio
(`tests/tools/test_site.py`) y 102 el protocolo de `--serve` (`tests/tools/test_serve.py`). Nivel 2
en el modelo real, modo *forced* (cada capa parte de la entrada que escribió el motor, con la caché
KV en f16 también en la referencia): coseno mínimo 0.99999932 y los
mismos 8 expertos en cada una de las 48 capas (con índices hasta el 127). En modo *free* (la
referencia corre sola) el redondeo Q8_K se amplifica a lo largo de las capas y se exige coseno de
logits > 0.9 y el mismo primer token.

Nivel 3 (`docs/benchmarks/llama-cpp-baseline.md`): la tokenización cruda y con plantilla es
idéntica en los 5 prompts; 4 de los 5 dan los mismos 32 tokens (uno de ellos termina en el mismo
EOS en el token 30) y el quinto diverge en el primer token por un empate numérico (márgenes de
0.2072 logits en asm-moe y 0.7784 en llama.cpp, suma 0.9856; con la caché f32 eran 0.0074 y
0.7784): 0 fallas. Las sumas en punto flotante no son bit a bit iguales a las de
llama.cpp y el redondeo a Q8_K se amplifica en 48 capas, así que `compare.py` acepta una
divergencia solo cuando el token de cada motor es el segundo del otro y los dos márgenes suman
menos de 1.0.

## Rendimiento

AMD Ryzen 7 5700G (8 núcleos / 16 hilos), WSL2 con 40 GB y 12 CPUs, generación de 64 tokens
(tg64), mismos hilos en los dos motores.

M4 (2026-11-28; `llama-bench -p 0 -n 64 -r 3` y `tools/bench_moe.py -r 3`), tok/s:

| hilos | llama.cpp b12818 | asm-moe |
|---:|---:|---:|
| 4 | 9.11 ± 2.35 | 10.43 ± 4.47 |
| 6 | 12.28 ± 0.32 | 12.70 ± 0.43 |
| 8 | 12.52 ± 0.20 | **13.09 ± 0.04** |
| 12 | 8.97 ± 0.54 | 9.83 ± 0.25 |

En esa sesión asm-moe quedó adelante con 8 y 12 hilos; con 4 y 6 la diferencia queda dentro del
ruido. De ahí el
valor por omisión de `-t` (8, uno por núcleo físico).

Sesión de M5 (`compare.py --bench`, `-t 8`, 5 corridas, cada motor calentado con dos que no se
cuentan, con la máquina más ocupada): **en esa sesión llama.cpp quedó adelante en la media**,
11.98 ± 1.32 tok/s contra 11.14 ± 0.16 de asm-moe. En la mediana (11.48 contra 11.18) es casi un
empate; la media de llama.cpp la sube una corrida de 14.33. En la misma sesión, el binario de M4
dio 10.98 tok/s y el actual 11.20: no hay regresión; la baja respecto a M4 es la carga de la
máquina. La medición varía de un día a otro, así que lo comparable es cada tabla por separado, y
ninguna de las dos permite decir que un motor sea más rápido que el otro en general.

Las configuraciones no son iguales: llama.cpp corre con sus valores por omisión (caché KV en f16,
flash attention `auto` y repack de los pesos Q4_K), y asm-moe sin flash attention ni prefill por
lotes. Las tablas de arriba son de cuando asm-moe guardaba la caché KV en f32; desde el 30 de
noviembre también es f16, sin cambio en tg64 (A/B en `docs/benchmarks/llama-cpp-baseline.md`).
Las tablas miden solo la generación (tg64); en el prefill llama.cpp procesa el prompt por lotes y
asm-moe token por token.

Kernels en un hilo (`tools/bench_kernels.py`): Q4_K×Q8_K 21.10 Gpesos/s y Q6_K×Q8_K 23.75 Gpesos/s.

Valores de cada corrida y el entorno de cada medición en `docs/benchmarks/llama-cpp-baseline.md`.

## Limitaciones conocidas

- No hay prefill por lotes: el prompt se procesa token por token, así que el primer token tarda
  más que en llama.cpp.
- El BPE es cuadrático en el largo de cada fragmento del pre-tokenizador: 64 KB de una sola palabra
  tardan unos segundos y 64 KB de bytes basura (UTF-8 inválido), decenas de segundos.
- `<think>`, `</think>`, `<tool_call>` y los tokens de control (`<|im_start|>`, `<|im_end|>`…)
  escritos en el prompt o en un mensaje se tokenizan como texto. llama.cpp trata los definidos por
  el usuario (`<think>`, `<tool_call>`…) como un solo token, así que en esos textos la
  tokenización difiere de la suya. Además, `llama-tokenize` por omisión también junta los de
  control (`<|im_start|>` → 151644); solo coincide con asm-moe usando `--no-parse-special`, que es
  lo que usa `tools/compare.py`. En `--serve` (`FEED`, `TOKENIZE`) sí se convierten todos, como
  `llama-tokenize` sin esa opción: ahí el texto lo arma un programa, no una persona; con `MFEED` y
  `MTOKENIZE`, solo los que van marcados con un `0x00` antes.
- `--raw` no interpreta plantillas escritas a mano: un `<|im_start|>user …` en el texto son bytes,
  no la plantilla de chat.
- Las clases Unicode del pre-tokenizador son las de Unicode 14.0 (las de Python 3.11): un code
  point asignado después cuenta como "otro" (ni letra, ni número, ni espacio).
- Contexto máximo de 1,048,576 tokens y hasta 64 hilos.
- Sin huge pages: el modelo (18.6 GB) tiene que caber en la RAM / page cache; si no cabe, cada
  token vuelve a leer pesos del disco y la generación se vuelve muy lenta.
- `--chat` no se combina con `-p`, `--raw` ni `--bench`; con `--raw`, `--seed` y `--top-p` piden
  `--temp` mayor que 0 (`--raw` es greedy por omisión).
- En `-p` y `--chat`, Ctrl-C termina el programa completo (no corta solo la respuesta en curso y
  se pierde la conversación); solo `--serve` atiende SIGINT.
- Sin mensaje de sistema (`--system`) ni top-k; en el chat, un mensaje por línea.
- En `--serve`, el BPE es cuadrático en fragmentos enormes de una sola pieza del pre-tokenizador
  (megabytes de la misma palabra o de espacios): tarda mucho, aunque se puede cortar con SIGINT;
  un BPE sin ese costo queda para después (no es parte del prefill rápido). Los tokens especiales se
  deducen del vocabulario (ids 151643–151668 en Qwen3): es una heurística propia de Qwen3.
- `tools/export_gguf.py` acepta mezclas de tipos de tensor que el cargador rechaza (pendiente).
- Solo los tipos Q4_K, Q6_K y F32 (el Q4_K_M de Qwen3-30B-A3B) y solo Linux x86-64 (o WSL2) con
  AVX2 + FMA + F16C + POPCNT.

## Cómo funciona

- `moe/kquants.asm`: Q8_K de las activaciones y productos punto Q4_K×Q8_K y Q6_K×Q8_K con AVX2,
  puertos de los algoritmos de `ggml-quants.c`.
- `moe/forward.asm`: un token por las 48 capas con cinco trabajos por capa (QKV, atención, Wo,
  gate+up de los 8 expertos, down) que `moe/pool.asm` reparte entre hilos (`clone` + `futex`).
  Cada fila la calcula un solo hilo, así que la salida no depende del número de hilos.
- `moe/router.asm`: softmax de los 128 puntajes, los 8 mejores y sus pesos normalizados.
- `moe/pretok.asm` + `shared/tokenizer.asm`: pre-tokenizador `qwen2` (con las clases Unicode de
  `moe/unicode_ranges.inc`) y BPE de merges por fragmento.
- `moe/chat.asm`, `moe/session.asm`, `moe/sample.asm`: plantilla y ciclo del chat, sesión sobre la
  caché KV y muestreo (top-p exacto, xorshift64*). `moe/model.asm`: cargador del `.asmbin` y arena.
  `moe/main.asm`: la línea de comandos.
- `moe/serve.asm` + `moe/special.asm`: el protocolo de `--serve` y los tokens especiales que se
  deducen del vocabulario.
- Documentación por dentro (forward, MoE, atención, hilos, kernels, formato): https://webchimp.github.io/chimp.asm/es/docs/index.html
- Diseño completo: `docs/superpowers/specs/2026-11-27-qwen3-moe-asm-design.md`.

```text
moe/       el motor (NASM)
shared/    módulos de llm.asm que el motor enlaza: syscalls, BPE, math, matmul
tests/     test_kernels.asm (kernels) y tests/tools/ (pytest)
tools/     conversor, referencia NumPy, comparación con llama.cpp, benchmarks (Python)
docs/      spec y benchmarks
site/      sitio web y documentación (GitHub Pages, HTML/CSS/JS a mano)
harness/   chimp, el agente de programación sobre --serve (TypeScript + Bun + OpenTUI); en desarrollo
```

## Procedencia y licencia

Licencia MIT (`LICENSE`, con los dos avisos de copyright). El código nuevo del fork (el motor MoE
de `moe/`, los kernels K-quant, el conversor, las herramientas y las pruebas) es de Rodrigo Tejero
(© 2026), bajo la misma licencia MIT. Este repositorio empezó como fork de
[alesha-pro/llm.asm](https://github.com/alesha-pro/llm.asm) (MIT, © 2026 Alexey Fateev): de ahí
vienen `shared/` (syscalls, BPE, RMSNorm, softmax, SiLU, RoPE, argmax, producto punto f32), la
atención GQA de `moe/attn.asm`, el diseño del pool de hilos y el formato del tokenizador del
`.asmbin`. Los kernels K-quant y el formato de bloques siguen los algoritmos de
[llama.cpp / ggml](https://github.com/ggml-org/llama.cpp) (MIT, `ggml-quants.c`), igual que el
pre-tokenizador `qwen2`. Qwen3-30B-A3B es un modelo de Alibaba Cloud (Qwen) con pesos bajo licencia
Apache 2.0; el GGUF Q4_K_M es el de
[unsloth/Qwen3-30B-A3B-GGUF](https://huggingface.co/unsloth/Qwen3-30B-A3B-GGUF).
