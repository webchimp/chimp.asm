# chimp.asm

Motor de inferencia de **Qwen3-30B-A3B** (mezcla de expertos, cuantizado **Q4_K_M**) escrito
100 % en ensamblador NASM x86-64: sin libc, sin libm y sin dependencias en tiempo de ejecución.
Un binario ELF estático de ~34 KB (`build/asm-moe`) que mapea el modelo, corre las 48 capas con
sus 128 expertos (8 activos por token) en todos los núcleos y conversa por la terminal.

**Sitio y documentación** (español e inglés): https://webchimp.github.io/chimp.asm/

- Respuesta única (`-p`) y chat de varios turnos (`--chat`) sobre una caché KV persistente.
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
- Unos 20 GB de RAM libres: 18.6 GB del modelo (mapeado con `mmap`, vive en la page cache) más la
  caché KV, de 1.5 GiB con el contexto de 8,192 tokens. En WSL, `memory=40GB` en `.wslconfig`.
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
`MOE_SKIP_HEAVY=1` solo las 3 pruebas pesadas. Sin `MOE_SKIP_REAL=1`, si falta una variable (por
ejemplo `$LLAMA_BIN` cuando no está llama.cpp) las pruebas que la usan fallan, a propósito, para
que no pasen en verde sin haber corrido; si la variable apunta a un archivo que no existe, se
saltan. Para correr las del modelo real sin tener llama.cpp, exporta la variable *después* de
cargar `tools/env.sh` (que la quita si no encuentra llama.cpp): `export LLAMA_BIN=/no/existe`.

```bash
MOE_SKIP_REAL=1 python -m pytest -q tests/tools    # solo modelos sintéticos
MOE_SKIP_HEAVY=1 python -m pytest -q tests/tools   # más los chequeos ligeros del modelo real
python -m pytest -q tests/tools                    # todo, con las 3 pesadas (~5 min)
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
python -m pytest -q tests/tools                    # además las 3 pesadas del modelo real (~5 min)
python tools/compare.py --model $ASMBIN --gguf $GGUF -t 8 --bench   # nivel 3 y benchmark
```

La suite completa da 444 pruebas (441 rápidas y 3 pesadas); 17 de ellas revisan el sitio
(`tests/tools/test_site.py`). Nivel 2 en el modelo real, modo
*forced* (cada capa parte de la entrada que escribió el motor): coseno mínimo 0.99999969 y los
mismos 8 expertos en cada una de las 48 capas (con índices hasta el 127). En modo *free* (la
referencia corre sola) el redondeo Q8_K se amplifica a lo largo de las capas y se exige coseno de
logits > 0.9 y el mismo primer token.

Nivel 3 (`docs/benchmarks/llama-cpp-baseline.md`): la tokenización cruda y con plantilla es
idéntica en los 5 prompts; 4 de los 5 dan los mismos 32 tokens (uno de ellos termina en el mismo
EOS en el token 30) y el quinto diverge en el primer token por un empate numérico (margen de
0.0074 logits en asm-moe): 0 fallas. Las sumas en punto flotante no son bit a bit iguales a las de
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
flash attention `auto` y repack de los pesos Q4_K), y asm-moe con la caché KV en f32 y sin
prefill por lotes. Las tablas miden solo la generación (tg64); en el prefill llama.cpp procesa el
prompt por lotes y asm-moe token por token.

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
  lo que usa `tools/compare.py`.
- `--raw` no interpreta plantillas escritas a mano: un `<|im_start|>user …` en el texto son bytes,
  no la plantilla de chat.
- Las clases Unicode del pre-tokenizador son las de Unicode 14.0 (las de Python 3.11): un code
  point asignado después cuenta como "otro" (ni letra, ni número, ni espacio).
- Contexto máximo de 1,048,576 tokens y hasta 64 hilos.
- Sin huge pages: el modelo (18.6 GB) tiene que caber en la RAM / page cache; si no cabe, cada
  token vuelve a leer pesos del disco y la generación se vuelve muy lenta.
- `--chat` no se combina con `-p`, `--raw` ni `--bench`; con `--raw`, `--seed` y `--top-p` piden
  `--temp` mayor que 0 (`--raw` es greedy por omisión).
- Ctrl-C termina el programa completo (no hay manejador de SIGINT): en el chat no corta solo la
  respuesta en curso, se pierde la conversación.
- Sin mensaje de sistema (`--system`) ni top-k; en el chat, un mensaje por línea.
- Caché KV en f32.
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
- Documentación por dentro (forward, MoE, atención, hilos, kernels, formato): https://webchimp.github.io/chimp.asm/es/docs/index.html
- Diseño completo: `docs/superpowers/specs/2026-11-27-qwen3-moe-asm-design.md`.

```text
moe/       el motor (NASM)
shared/    módulos de llm.asm que el motor enlaza: syscalls, BPE, math, matmul
tests/     test_kernels.asm (kernels) y tests/tools/ (pytest)
tools/     conversor, referencia NumPy, comparación con llama.cpp, benchmarks (Python)
docs/      spec y benchmarks
site/      sitio web y documentación (GitHub Pages, HTML/CSS/JS a mano)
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
