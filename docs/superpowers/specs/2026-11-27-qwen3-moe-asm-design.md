# llm-asm-moe — Qwen3-30B-A3B en ensamblador x86-64 puro

**Fecha:** 2026-11-27
**Estado:** implementado (planes 1–3, M0–M5)
**Base:** fork de [alesha-pro/llm.asm](https://github.com/alesha-pro/llm.asm) (MIT)

## 1. Objetivo

Motor de inferencia escrito 100% en NASM x86-64 (sin libc, sin libm, sin dependencias en
tiempo de ejecución) que corre **Qwen3-30B-A3B en Q4_K_M** en WSL2 (Ubuntu 24.04) sobre la
máquina de desarrollo (AMD Ryzen 7 5700G, 8 núcleos / 16 hilos, AVX2+FMA+F16C, 64 GB RAM).

**Criterio de terminado:** chat funcional con resultados validados contra llama.cpp
(mismos pesos) y velocidad de generación de 8–12 tok/s con el mejor número de hilos.

### Incluye
- Modo de respuesta única (`-p`) y modo chat multi-turno (`--chat`) con caché KV persistente.
  Ninguno de los dos tiene límite de tokens por omisión (como `llama-cli -n -1`): paran en el EOS
  o al llenarse el contexto, con aviso; `-n N` limita cada respuesta y `--bench`, que no para en
  el EOS, genera 256 si no se da `-n`. En `--chat` cada línea es un mensaje; `/clear`, `/think`, `/no_think` y `/exit` (o EOF). Los
  bloques `<think>` de los turnos anteriores se quedan en la caché (la plantilla oficial los quita
  al volver a renderizar, pero eso obligaría a procesar de nuevo toda la conversación).
- Modo de pensamiento de Qwen3 (`<think>…</think>`), activable/desactivable.
- Modo para programas (`--serve`, agregado con el agente; spec
  `2026-11-30-chimp-agent-design.md` §3): protocolo de líneas sobre la caché KV.
- Muestreo greedy, temperatura y top-p exacto con semilla (`moe/sample.asm`; `argmax_f32` y
  `softmax_avx2` del repo). `-p` y `--chat` muestrean por omisión con los valores que recomienda
  Qwen3 para cada modo (con pensamiento: temperatura 0.6 y top-p 0.95; sin él: 0.7 y 0.8) y una
  semilla del reloj que se imprime en stderr (`semilla=N`; `--seed N` la repite); `--temp 0` da
  greedy y `--raw -p` es greedy salvo que se pase `--temp`. En `--chat`, `/think` y `/no_think`
  pasan a los valores del modo los que no se dieron con `--temp` / `--top-p`.

### No incluye
Otros modelos o arquitecturas, otros tipos de cuantización GGUF (solo Q4_K, Q6_K y F32),
bare-metal, GPU, entrenamiento, Windows nativo, prefill por lotes y huge pages.

### Reglas de pureza
- Todo lo que corre al inferir es NASM: binario estático ELF enlazado con `ld`.
- Las herramientas offline (conversor, referencia, comparaciones, generación de pruebas) son
  Python con `numpy` y `gguf`. No se usa PyTorch.

## 2. Datos del modelo

Fuente: `unsloth/Qwen3-30B-A3B-GGUF`, archivo `Qwen3-30B-A3B-Q4_K_M.gguf` (18.56 GB, GGUF v3,
579 tensores, alineación 32). Tokenizador: `tokenizer.json` de `Qwen/Qwen3-30B-A3B`.

| Parámetro | Valor |
|---|---|
| Capas | 48 |
| `hidden` (dim) | 2048 |
| Cabezas Q / KV | 32 / 4 (GQA), `head_dim` 128 |
| Expertos | 128, 8 activos por token, `moe_intermediate` 768, sin experto compartido |
| `norm_topk_prob` | true |
| Vocabulario | 151,936 |
| RoPE | estilo NeoX (mitades), θ = 1,000,000 |
| RMSNorm ε | 1e-6 |
| Embeddings | **no** atados (`token_embd` y `output` son tensores distintos) |
| EOS | 151645 (`<|im_end|>`), 151643 (`<|endoftext|>`) |

Tipos de tensores en el Q4_K_M (verificado leyendo el encabezado):

| Tensor | Tipo | Dims GGUF (ne0, ne1, ne2) |
|---|---|---|
| `token_embd` | Q4_K | 2048 × 151936 |
| `blk.N.attn_norm`, `ffn_norm` | F32 | 2048 |
| `blk.N.attn_q` | Q4_K | 2048 × 4096 |
| `blk.N.attn_k` | Q4_K | 2048 × 512 |
| `blk.N.attn_v` | Q4_K en 24 capas, Q6_K en 24 | 2048 × 512 |
| `blk.N.attn_q_norm`, `attn_k_norm` | F32 | 128 |
| `blk.N.attn_output` | Q4_K | 4096 × 2048 |
| `blk.N.ffn_gate_inp` (enrutador) | F32 | 2048 × 128 |
| `blk.N.ffn_gate_exps`, `ffn_up_exps` | Q4_K | 2048 × 768 × 128 |
| `blk.N.ffn_down_exps` | Q4_K en 24 capas, Q6_K en 24 | 768 × 2048 × 128 |
| `output_norm` | F32 | 2048 |
| `output` | Q6_K | 2048 × 151936 |

Todas las dimensiones K (2048, 4096, 768) son múltiplos de 256, el tamaño de superbloque de K-quants.

## 3. Estructura del repositorio

```
llm-asm-moe/
├── shared/                 # del repo original (llm.asm), sin el código del motor Q8_0
│   ├── syscalls.asm        # syscalls, cadenas, números
│   ├── tokenizer.asm       # BPE de merges (por fragmento) y salida de tokens
│   ├── math.asm            # RMSNorm, softmax, SiLU, RoPE, argmax
│   ├── matmul.asm          # dot_f32_avx2, saxpy_f32_avx2
│   └── constants.inc       # syscalls, tokenizador, campos CTX_* de g_ctx
├── moe/                    # nuevo
│   ├── moe_constants.inc   # encabezado v3, descriptores, g_ctx extra, trabajos, dump
│   ├── kquants.asm         # Q8_K, Q4_K, Q6_K (AVX2)
│   ├── router.asm          # enrutador MoE
│   ├── attn.asm            # atención GQA (de transformer.asm), QK-Norm + RoPE, caché KV f16
│   ├── jobs.asm            # trabajos por segmentos
│   ├── pool.asm            # pool clone + futex para trabajos (adaptado de threads.asm)
│   ├── forward.asm         # forward de un token
│   ├── dump.asm            # --dump (nivel 2)
│   ├── model.asm           # cargador .asmbin v3 + arena + pre-carga (madvise)
│   ├── pretok.asm          # pre-tokenizador qwen2 + BPE por fragmento (tok_encode)
│   ├── unicode_ranges.inc  # clases Unicode (generado por tools/gen_unicode_ranges.py)
│   ├── sample.asm          # greedy, temperatura + top-p, xorshift64*
│   ├── session.asm         # sesión sobre la caché KV: alimentar tokens y generar
│   ├── chat.asm            # plantilla de chat de Qwen3 y el ciclo de --chat
│   ├── special.asm         # tokens especiales del vocabulario en texto (--serve)
│   ├── serve.asm           # protocolo de --serve y SIGINT
│   └── main.asm            # CLI: validación, -p, --chat, --serve, --info, --tokenize
├── tests/
│   ├── test_kernels.asm    # binario de prueba de kernels, enrutador y trabajos
│   └── tools/              # pruebas pytest (niveles 1 y 2, CLI, determinismo)
├── tools/
│   ├── env.sh              # rutas del modelo, nasm, llama.cpp y el venv (source tools/env.sh)
│   ├── export_gguf.py      # GGUF Q4_K_M → .asmbin v3
│   ├── asmbin.py           # constantes y empaquetado del contenedor .asmbin v3
│   ├── asmbin_tokenizer.py # sección de tokenizador del .asmbin y oráculos Python (BPE, qwen2)
│   ├── kquants_ref.py      # referencias NumPy de los kernels (nivel 1)
│   ├── ref_numpy.py        # forward de referencia en NumPy (nivel 2)
│   ├── moe_dump.py         # formato de --dump
│   ├── bench_moe.py        # tok/s de asm-moe
│   ├── bench_kernels.py    # Gpesos/s por kernel
│   ├── gen_unicode_ranges.py # genera moe/unicode_ranges.inc
│   ├── llama_cpp.py        # llama-tokenize y llama-server (nivel 3)
│   └── compare.py          # nivel 3 y benchmark contra llama.cpp
├── docs/
│   ├── benchmarks/         # llama-cpp-baseline.md: mediciones y entorno de cada una
│   └── superpowers/        # specs/ (este documento) y plans/
├── Makefile
├── requirements.txt        # numpy, gguf==0.19.0, pytest
├── README.md
└── LICENSE                 # MIT (Alexey Fateev y Rodrigo Tejero)
```

Se eliminaron del fork `02-baremetal-os/`, `03-minigpt-train/` y `04-ring1-kernel-surgeon/`, y en
el plan 3 el motor de referencia (`01-qwen3-inference/`, `FAST_Q8`, los kernels Q8_0,
`shared/transformer.asm`, `shared/threads.asm`, `scripts/` y `assets/`). La atención
(`gqa_attn_range`) se había copiado a `moe/attn.asm` y el pool se reescribió en `moe/pool.asm`;
de `shared/` quedan `syscalls`, `tokenizer`, `math` y `matmul`, que `asm-moe` enlaza.

**Ubicación:**
- El código vive en `D:\Work\llm-asm-moe` (Windows) y se compila desde WSL vía `/mnt/d/...`.
- Los modelos viven en `~/models/` dentro del ext4 de WSL, porque `mmap` sobre `/mnt/d` es lento.
- En la máquina de desarrollo `nasm` está en `~/.local/nasm-pkg` (extraído sin sudo);
  `tools/env.sh` lo exporta como `NASM` solo si existe y, si no, `make` usa el `nasm` del `PATH`.
  El Makefile acepta `NASM=...`.

## 4. Formato `.asmbin` v3

Un solo archivo (18,560,699,712 bytes, ~18.6 GB, con el GGUF Q4_K_M de unsloth) pensado para
`mmap` de solo lectura. Todos los offsets son absolutos desde el inicio del archivo, y cada
sección y tensor está alineado a 64 bytes.

### 4.1 Encabezado (256 bytes)

| Offset | Tipo | Campo |
|---|---|---|
| 0 | u32 | magic `ASML` (0x4C4D5341) |
| 4 | u32 | versión = 3 |
| 8 | u32 | `dim` (2048) |
| 12 | u32 | `n_layers` (48) |
| 16 | u32 | `n_heads` (32) |
| 20 | u32 | `n_kv_heads` (4) |
| 24 | u32 | `head_dim` (128) |
| 28 | u32 | `vocab_size` (151936) |
| 32 | u32 | `n_experts` (128) |
| 36 | u32 | `n_experts_used` (8) |
| 40 | u32 | `expert_ff` (768) |
| 44 | u32 | `max_seq_len` por defecto (8192) |
| 48 | f32 | `rms_eps` |
| 52 | f32 | `rope_theta` |
| 56 | u32 | `eos_1` (151645) |
| 60 | u32 | `eos_2` (151643) |
| 64 | u32 | `ht_mask` del tokenizador |
| 68 | u32 | flags (bit 0: `QK_NORM`, bit 1: `NORM_TOPK_PROB`) |
| 72 | u64 | `off_tokenizer` |
| 80 | u64 | `off_tensor_table` |
| 88 | u64 | `off_token_embd` |
| 96 | u32 | tipo de `token_embd` |
| 100 | u32 | reservado |
| 104 | u64 | `off_output` |
| 112 | u32 | tipo de `output` |
| 116 | u32 | reservado |
| 120 | u64 | `off_output_norm` |
| 128 | u64 | `file_size` |
| 136–255 | — | ceros (reservado) |

Códigos de tipo: los mismos de GGUF (`F32` = 0, `Q4_K` = 12, `Q6_K` = 14).

### 4.2 Tokenizador

Mismo formato de sección que `.asmbin` v1/v2 del repo (encabezado de 64 B, byte→token, offsets,
bytes y tabla hash de merges de 2^19 entradas), generado a partir de `tokenizer.json` por
`tools/export_gguf.py` con el código de `tools/asmbin_tokenizer.py` (el de tokenizador del repo
original). El conversor verifica que los 151,936 tokens coincidan con
`tokenizer.ggml.tokens` del GGUF (los ids que `tokenizer.json` no define deben ser el relleno
`[PAD<id>]`) y que las merges coincidan con `tokenizer.ggml.merges`. El motor no aplica las
merges a todo el texto: primero lo parte con el pre-tokenizador `qwen2` de llama.cpp (la regex
de Qwen2, en `moe/pretok.asm`, con las clases Unicode de `moe/unicode_ranges.inc`) y aplica el
BPE a cada fragmento; así los ids son los de `llama-tokenize`. Como en llama.cpp, cada byte de
UTF-8 inválido se vuelve un U+FFFD antes de pre-tokenizar. El BPE es cuadrático en el largo de
cada fragmento (64 KB de una sola palabra tardan unos segundos; 64 KB de UTF-8 inválido, decenas
de segundos). El cargador revisa que los ids del tokenizador (byte→token, tabla de merges) sean
< vocabulario y que los offsets no bajen.

### 4.3 Tabla de tensores

`n_layers` entradas de 12 descriptores cada una, en este orden fijo:
`attn_norm, attn_q, attn_k, attn_v, attn_q_norm, attn_k_norm, attn_output, ffn_norm,
ffn_gate_inp, ffn_gate_exps, ffn_up_exps, ffn_down_exps`.

Descriptor (16 bytes): `u64 offset`, `u32 tipo`, `u32 row_bytes` (bytes por fila de K
elementos; para F32 es `4·K`).

### 4.4 Pesos

Bloques GGUF copiados **sin modificar**:
- Q4_K: superbloque de 256 pesos = 144 B (`d` f16, `dmin` f16, `scales[12]` con escalas y
  mínimos de 6 bits empacados, `qs[128]` nibbles).
- Q6_K: 256 pesos = 210 B (`ql[128]`, `qh[64]`, `scales[16]` int8, `d` f16).

Las filas son contiguas en el mismo orden que en GGUF. En los tensores de expertos (`ne2` =
128), el experto *e* ocupa el bloque `[e · rows · row_bytes, (e+1) · rows · row_bytes)`.

### 4.5 `tools/export_gguf.py`

- Lee con la librería `gguf` (gguf-py de llama.cpp) y valida con `numpy`.
- Comprueba todas las dimensiones contra la tabla de la sección 2 y que cada tensor sea F32,
  Q4_K o Q6_K. Ante cualquier discrepancia aborta con un mensaje claro y sin dejar un archivo
  parcial: escribe a `*.tmp` y renombra al final.
- Imprime un resumen de offsets y tamaños, como el exportador original.

## 5. Forward pass (por token)

Estado: `x` (f32[2048]), caché KV f16 con layout `[capa][kv_head][pos][head_dim]` (`k` y `v` se
calculan en f32 y se guardan redondeados a f16; la atención los lee con F16C y suma en f32).

1. `x = dequant_row(token_embd, token)` (Q4_K → f32).
2. Por cada capa `l`:
   1. `xb = RMSNorm(x, attn_norm)`; `xq = quantize_q8_k(xb)`.
   2. `q = Wq·xq` (4096), `k = Wk·xq` (512), `v = Wv·xq` (512), con el kernel que indique
      el tipo de cada tensor.
   3. QK-Norm por cabeza (RMSNorm sobre 128 con `attn_q_norm` / `attn_k_norm`).
   4. RoPE NeoX sobre `q` y `k` en la posición `pos`.
   5. Guardar `k`, `v` en la caché; atención GQA (32 cabezas, 4 KV, escala `1/√128`) →
      `att` (4096).
   6. `attq = quantize_q8_k(att)`; `x += Wo·attq`.
   7. `xb = RMSNorm(x, ffn_norm)`.
   8. **Enrutador:** `r = Wr·xb` (F32, 128 salidas) → `p = softmax(r)` → top-8 índices
      (desempate: índice menor) → `w_i = p_i / Σ p_top8`.
   9. `xq = quantize_q8_k(xb)`.
   10. Para cada experto elegido `e_i`: `g = Wg[e_i]·xq`, `u = Wu[e_i]·xq` (768);
       `h = SiLU(g) ⊙ u`; `hq = quantize_q8_k(h)`; `y_i = Wd[e_i]·hq` (2048).
   11. `x += Σ w_i · y_i`.
3. `xb = RMSNorm(x, output_norm)`; `xq = quantize_q8_k(xb)`; `logits = Wout·xq` (Q6_K,
   151,936 filas).
4. Muestreo (`moe/sample.asm`): argmax con temperatura 0; si no, `softmax(logits / T)` y top-p
   exacto con los empates del umbral incluidos (el núcleo es {i : p_i ≥ u}, con u la mayor
   probabilidad cuya cola Σ_{p_j ≥ u} p_j todavía suma ≥ p: el menor conjunto de los tokens más
   probables con masa ≥ p, más todos los empatados con la menor probabilidad incluida), sorteado
   con xorshift64* sembrado con `--seed` (o con el reloj).

Lectura de memoria por token: ~1.9 GB (≈33 MB por capa + 255 MB de `output`).

## 6. Kernels (`moe/kquants.asm`)

Todos son ports a NASM de los algoritmos AVX2 de `ggml-quants.c` de llama.cpp (MIT), con la
misma aritmética para que los resultados coincidan con llama.cpp hasta el redondeo de las sumas.

| Función | Firma (System V) | Descripción |
|---|---|---|
| `quantize_q8_k` | `(const float *x, void *out, u64 K)` | f32 → bloques Q8_K de 292 B (`d` f32, `qs[256]` int8, `bsums[16]` int16) |
| `dot_q4_k_q8_k` | `(const void *w_row, const void *xq, u64 K) → xmm0` | Producto punto de una fila Q4_K |
| `dot_q6_k_q8_k` | `(const void *w_row, const void *xq, u64 K) → xmm0` | Producto punto de una fila Q6_K |
| `matmul_kq_range` | `(const void *W, u32 type, u32 row_bytes, const void *xq, float *out, u64 K, u64 r0, u64 r1)` | Filas `[r0, r1)`, con despacho por tipo y prefetch de la fila siguiente |
| `dequant_row_q4_k` | `(const void *row, float *out, u64 K)` | Para el embedding |
| `gemv_f32_range` | `(const float *W, const float *x, float *out, u64 K, u64 r0, u64 r1)` | Enrutador; usa `dot_f32_avx2` |

## 7. Hilos

El pool de `moe/pool.asm` (`clone` + `futex`, adaptado de `threads.asm`) ejecuta trabajos por
segmentos (`moe/jobs.asm`). Trabajos paralelos por capa:

| Trabajo | Reparto |
|---|---|
| QKV | 5,120 filas combinadas de `Wq`, `Wk`, `Wv` (cada segmento con su tipo) |
| Atención | 32 cabezas |
| Wo | 2,048 filas |
| Expertos gate+up | 12,288 filas = 8 expertos × (768 gate + 768 up) |
| Expertos down | 16,384 filas = 8 expertos × 2,048 |

Un trabajo describe una lista de segmentos (`W`, tipo, `row_bytes`, entrada, salida, filas) y
el pool reparte el rango global de filas en partes iguales. El enrutador, `SiLU ⊙`, la
cuantización de `h` y la suma ponderada corren en el hilo principal entre trabajos.
Resultado: ~5 barreras por capa. Cada fila la calcula un solo hilo, con el mismo orden de suma
sin importar cuántos hilos haya, así que la salida es idéntica con 1 o con N hilos.

Hilos por defecto: 8, medido en M4 (ver `docs/benchmarks/llama-cpp-baseline.md`): la mejor media
(13.09 ± 0.04 tok/s) y la más estable, igual que la mejor fila de llama.cpp y que los 8 núcleos
físicos del 5700G. Se puede cambiar con `-t`.

## 8. Memoria y entorno

- El modelo se mapea con `mmap(PROT_READ, MAP_PRIVATE)` y, ya validados los argumentos y el
  prompt, se pre-carga con `madvise(MADV_POPULATE_READ)` (lo mismo que `MAP_POPULATE`).
- Caché KV en f16: 48 · 2 · 512 · 2 B = 98,304 B (96 KiB) por token. Con 8,192 por defecto son
  768 MiB y con los 32,768 de `--serve`, 3 GiB; se cambia con `--ctx N`.
- Buffers de trabajo en una arena con `mmap` anónimo, como en el repo.
- **`.wslconfig`:** `C:\Users\<usuario>\.wslconfig` con `[wsl2]` / `memory=40GB` /
  `processors=12` (así se midieron M3 y M4). Cambiarlo requiere `wsl --shutdown`, que también
  detiene Docker Desktop, y confirmación de Rodrigo.

## 9. Manejo de errores

| Condición | Comportamiento |
|---|---|
| CPU sin AVX2/FMA/F16C/POPCNT (`cpuid`) | Mensaje y salida con código 2 |
| Archivo inexistente o ilegible | Mensaje con la ruta, código 3 |
| Magic o versión incorrectos, `file_size` del encabezado ≠ tamaño real, o cualquier otra revisión del cargador | Un solo mensaje, "error: no es un .asmbin v3 válido o está truncado: RUTA" (`msg_err_hdr` de `moe/main.asm`), código 4 |
| Falla `mmap` (memoria) | Mensaje sugiriendo revisar `.wslconfig`, código 5 |
| Se llena el contexto | Deja de generar, avisa en stderr y en chat sugiere `/clear` |
| En `--chat`, el mensaje no cabe en lo que queda del contexto | Aviso que sugiere `/clear`; no sale |
| En `--chat`, el mensaje no cabe ni con la caché vacía | Aviso de que es demasiado largo para el contexto, que sugiere un `--ctx` mayor; no sale |
| En `--chat`, una línea de más de 65,536 bytes | Aviso; se ignora la línea |
| Opciones sin sentido juntas (p. ej. `--chat` con `-p`, `--top-p` con temperatura 0) | Mensaje, código 1, antes de abrir el modelo |
| `-t` mayor que los CPUs del proceso (`sched_getaffinity`) o que 64 | Aviso; se usa el menor de los dos (no es error de uso) |
| El vocabulario no tiene los tokens de la plantilla de chat | Mensaje (sugiere `--raw`), código 1 |
| No se puede escribir la salida estándar | Mensaje, código 3 |
| Prompt vacío, de más de 65,536 bytes o que no cabe en el contexto | Mensaje, código 1 |
| No se puede crear o escribir el archivo de `--dump` | Mensaje (con la ruta si no se pudo crear), código 3 |
| No hay memoria para la arena del contexto pedido | Mensaje sugiriendo un `--ctx` menor, código 5 |

## 10. Validación

### Nivel 1 — kernels (`tests/test_kernels.asm` + `tests/tools/test_kernels.py`)
Python extrae bloques reales Q4_K y Q6_K del GGUF y genera vectores f32 de entrada. El
binario de prueba corre los kernels y escribe sus salidas. Python calcula la referencia
con `gguf.quants.dequantize` (productos punto acumulados en float64) y una implementación NumPy
en float32 que replica `quantize_row_q8_K_ref` de llama.cpp.
**Criterio:** error relativo < 1e-5 en productos punto (relativo a Σ|w|·|x| de cada fila);
dequantización Q4_K con error < 1e-6 del máximo de la fila; Q8_K idéntico byte a byte.

### Nivel 2 — capa por capa (`--dump` + `tools/ref_numpy.py`)
- `--dump FILE` escribe por token y por capa: `x` después de la atención, los 8 índices y
  pesos del enrutador y `x` después del MoE, más los logits de los tokens que los calculan
  (formato en `tools/moe_dump.py`).
- `ref_numpy.py` lee los pesos del GGUF (no del `.asmbin`), cuantiza las activaciones a Q8_K
  igual que el motor y calcula lo demás en float64, descomprimiendo solo los tensores y
  expertos que se usan. Corre dos modos: *forced* (cada capa parte de la entrada que escribió
  el motor) y *free* (la referencia corre sola desde los embeddings).
- **Criterio:** en modo forced, coseno > 0.9999 en todos los vectores y en los logits y los
  mismos 8 expertos en cada capa durante 16 tokens; si el margen entre la 8.ª y la 9.ª
  probabilidad del enrutador es < 1e-4 (`SEL_MARGIN` de `tools/ref_numpy.py`), una diferencia en la selección cuenta como aviso y no como falla. En modo free, en
  el modelo real: coseno de logits > 0.9 y el mismo primer token generado (el redondeo Q8_K se
  amplifica a lo largo de 48 capas; con un motor correcto se midió 0.98). En el modelo
  sintético de las pruebas se exige el criterio completo también en modo free.

### Nivel 3 — contra llama.cpp (`tools/compare.py`)
- Binario precompilado de llama.cpp para Linux x64 (CPU), sin sudo.
- 5 prompts fijos con la plantilla de chat (3 sin pensamiento, 2 con), greedy (`compare.py` pasa
  `--temp 0` a `asm-moe`, porque `-p` muestrea por omisión), con el mismo GGUF;
  llama-server genera a partir de los mismos ids que `asm-moe -p` (leídos de su `--dump`), y la
  tokenización de cada prompt, cruda y con plantilla, se compara con `llama-tokenize`.
- **Criterio:** los primeros 32 tokens generados (o hasta EOS) son idénticos en los 5. La primera
  divergencia se tolera como empate numérico, con aviso, solo si el token de cada motor es el
  top-2 del otro y margen_asm + margen_llama < 1.0 (margen = logit top-1 − top-2; el de
  llama.cpp sale de sus log-probabilidades). Medido al escribir el plan 3: 4 de 5 prompts
  idénticos y uno empatado en el primer token (margen 0.0074 en asm-moe, 0.78 en llama.cpp; con la
  caché KV en f16, desde el 30 de noviembre, 0.2072 y 0.78, suma 0.9856);
  aun con llama.cpp en caché KV f32, sin flash attention ni repack y prefill token a token, los
  logits de los dos motores difieren ~0.1–0.4, porque el redondeo Q8_K se amplifica en 48 capas
  (lo mismo que el modo free del nivel 2).
- Benchmark de generación (64 tokens) con los mismos hilos en ambos motores, cada uno calentado
  con dos corridas que no se cuentan, y los valores de cada corrida en el reporte.

### Determinismo
Con la misma semilla y cualquier número de hilos, la salida es idéntica byte a byte.

## 11. Fases

| Fase | Entregable | Hecho cuando |
|---|---|---|
| M0 Preparación | Fork limpio, `.wslconfig`, GGUF y `tokenizer.json` en `~/models/`, llama.cpp precompilado | llama.cpp responde y su velocidad quedó registrada |
| M1 Conversor + cargador | `export_gguf.py`, `.asmbin` v3, el motor imprime la info del modelo | Dimensiones, tipos y offsets correctos |
| M2 Kernels | `kquants.asm` + pruebas | Pasa el nivel 1 |
| M3 Forward, 1 hilo | El motor genera texto | Pasa el nivel 2 en las 48 capas |
| M4 Multihilo | Pool con trabajos por segmentos y afinación | Misma salida con 1 y 8 hilos; 8–12 tok/s |
| M5 Producto | `-p`, `--chat`, modo de pensamiento, muestreo, README con benchmarks | Pasa el nivel 3 |

## 12. Para después (fuera de este alcance)

Prefill por lotes agrupando tokens por experto, pesos en huge pages anónimas y otros tipos de
cuantización (Q5_K, IQ4). También un BPE sin costo cuadrático por fragmento,
mensaje de sistema (`--system`), top-k y mensajes de varias líneas en `--chat`.
