# Línea base de llama.cpp — Qwen3-30B-A3B Q4_K_M

- Fecha: 2026-11-27
- CPU: AMD Ryzen 7 5700G
- RAM que ve WSL (`free -g` tomado justo antes del benchmark, con `memory=48GB` en `.wslconfig`, 2026-11-27):

```
               total        used        free      shared  buff/cache   available
Mem:              47           3          16           0          27          43
```

- llama.cpp: `1.1.0-dev (build 12818, commit a38695013)`, binario precompilado `llama-b12818-bin-ubuntu-x64`, solo CPU
- Modelo: `Qwen3-30B-A3B-Q4_K_M.gguf` (unsloth, 18556686912 bytes ≈ 18.56 GB)

## Benchmark (`llama-bench -p 0 -n 64 -t 4,8,16 -r 3 -o md`)

```
| model                          |       size |     params | backend    | threads |            test |                  t/s |
| ------------------------------ | ---------: | ---------: | ---------- | ------: | --------------: | -------------------: |
| qwen3moe 30B.A3B Q4_K - Medium |  17.28 GiB |    30.53 B | CPU        |       4 |            tg64 |         11.37 ± 0.34 |
| qwen3moe 30B.A3B Q4_K - Medium |  17.28 GiB |    30.53 B | CPU        |       8 |            tg64 |          9.72 ± 1.36 |
| qwen3moe 30B.A3B Q4_K - Medium |  17.28 GiB |    30.53 B | CPU        |      16 |            tg64 |          2.86 ± 0.83 |

build: a38695013 (12818)
```

### Notas sobre los hilos

El escalado de rendimiento es **invertido**: con 4 hilos se alcanza el mejor desempeño (11.37 ± 0.34 tok/s), mientras que con 8 hilos cae notablemente (9.72 ± 1.36 tok/s, con ruido) y con 16 hilos se degrada severa y ruidosamente (2.86 ± 0.83 tok/s). Esto ocurre porque el Ryzen 7 5700G tiene 8 núcleos físicos (16 hilos lógicos con SMT). Con 16 hilos, los hermanos SMT compiten por los mismos recursos (FPU, cachés) además del problema adicional del scheduler de WSL2. El número a superar para el motor MoE es el mejor: **11.37 tok/s con t=4**. Las mediciones son ruidosas porque la máquina estaba en uso normal de escritorio.

Flags del servidor sanity-check: `-t 8 -c 4096`.

La tabla registra 17.28 GiB de tamaño del modelo en llama-bench, que coincide con el tamaño de archivo de 18,556,686,912 bytes (≈18.56 GB).

## Prueba de cordura (llama-server, temperatura 0, 128 tokens máx.)

Prompt: `Explain how a CPU cache works in 3 concise sentences.` (sin thinking)

> A CPU cache is a small, fast memory located close to the processor to reduce access time to frequently used data. It stores copies of data from the main memory, allowing the CPU to retrieve it more quickly. The cache operates on the principle of locality, keeping recently or frequently accessed data for faster processing.

## Tokenización: asm-moe vs llama.cpp

Comparación informativa (`asm-moe --tokenize` contra `llama-tokenize --ids`, mismo modelo Qwen3-30B-A3B Q4_K_M):

```
== Hello world
tokens=9707,1879
[9707, 1879]
== Explain how a CPU cache works.
tokens=840,20772,1246,264,13940,6500,4278,13
[840, 20772, 1246, 264, 13940, 6500, 4278, 13]
== ¿Qué onda? Ñandú y café ☕
tokens=30182,65706,389,3235,30,1683,239,437,6654,379,51950,25125,243
[30182, 65706, 389, 3235, 30, 1683, 239, 437, 6654, 379, 51950, 25125, 243]
```

Resultado: los tres textos coinciden exactamente con llama.cpp. Aun así, el BPE del repo no separa el texto con la regex de Qwen antes de aplicar las merges, así que pueden aparecer diferencias en otros textos; el plan 3 compara pasándole a llama.cpp los mismos IDs. (Nota de antes del plan 3, ya resuelto con el pre-tokenizador `qwen2` de `moe/pretok.asm`.)

## Re-medición con memory=40GB processors=12 (2026-11-28)

Comando exacto:

```
timeout 3600 "$LLAMA_BIN/llama-bench" -m "$GGUF" -p 0 -n 64 -t 4,6,8,12 -r 3 -o md | tee /tmp/llama-bench-40g.md
```

Entorno (`nproc` y `free -g`):

```
12
               total        used        free      shared  buff/cache   available
Mem:              39           2           1           0          35          36
```

| model                          |       size |     params | backend    | threads |            test |                  t/s |
| ------------------------------ | ---------: | ---------: | ---------- | ------: | --------------: | -------------------: |
| qwen3moe 30B.A3B Q4_K - Medium |  17.28 GiB |    30.53 B | CPU        |       4 |            tg64 |          9.11 ± 2.35 |
| qwen3moe 30B.A3B Q4_K - Medium |  17.28 GiB |    30.53 B | CPU        |       6 |            tg64 |         12.28 ± 0.32 |
| qwen3moe 30B.A3B Q4_K - Medium |  17.28 GiB |    30.53 B | CPU        |       8 |            tg64 |         12.52 ± 0.20 |
| qwen3moe 30B.A3B Q4_K - Medium |  17.28 GiB |    30.53 B | CPU        |      12 |            tg64 |          8.97 ± 0.54 |

build: a38695013 (12818)

Cifra a superar: 12.52 tok/s con t=8

La mejor cambió respecto a la medición de 48 GB / 16 CPUs (11.37 con t=4): ahora es 12.52 con t=8, y t=4 bajó a 9.11 (con desviación alta, ±2.35) mientras t=12 cae a 8.97.

## asm-moe M4 (2026-11-28)

Commit medido: árbol de 5354de5 (el binario se compiló con ese código; `--bench` no toca el hot path). Entorno igual que arriba (WSL 40 GB / 12 CPUs).

Comando:

```
timeout 3600 python tools/bench_moe.py --model "$ASMBIN" -t 4,6,8,12 -r 3 -n 64 | tee /tmp/asm-moe-bench.md
```

| hilos | tok/s (tg64, 3 corridas) |
| ---: | ---: |
| 4 | 10.43 ± 4.47 |
| 6 | 12.70 ± 0.43 |
| 8 | 13.09 ± 0.04 |
| 12 | 9.83 ± 0.25 |

| hilos | llama.cpp tg64 | asm-moe tg64 |
| ---: | ---: | ---: |
| 4 | 9.11 ± 2.35 | 10.43 ± 4.47 |
| 6 | 12.28 ± 0.32 | 12.70 ± 0.43 |
| 8 | 12.52 ± 0.20 | 13.09 ± 0.04 |
| 12 | 8.97 ± 0.54 | 9.83 ± 0.25 |

Hilos por omisión elegido: 8 (decisión de Rodrigo). t=8 tiene la mejor media (13.09 ± 0.04) y es la más estable de las cuatro; coincide con la mejor fila de llama.cpp (t=8) y con los 8 núcleos físicos del 5700G. La regla de empate literal del plan (si la mejor media difiere de la de un `t` menor en menos que la mayor desviación, se toma el menor) elegiría t=4, pero solo por la desviación enorme de t=4 (±4.47), no porque t=4 sea igual de rápido; por eso se descartó y se eligió 8.

La mejor cifra de llama.cpp es 12.52 tok/s (t=8) y la de asm-moe es 13.09 tok/s (t=8), un 4.6 % más. La ventaja es clara con t=8 y t=12; con t=4 y t=6 la diferencia queda dentro del ruido de la medición.

## Kernels (un hilo)

`python tools/bench_kernels.py` (op 9 de `build/test_kernels`; K = 2048, 64 filas en caché, 3000 repeticiones, mejor de 3):

```
Q4_K:  11.87 GB/s de pesos,  21.10 Gpesos/s
Q6_K:  19.48 GB/s de pesos,  23.75 Gpesos/s
```

Regla de Task 12: (a) la mejor media de Task 11 es 13.09 tok/s, no < 12; (b) Q6_K procesa 23.75 Gpesos/s, más que Q4_K (21.10), así que no es el kernel lento por peso. No se cumple ninguna de las dos.

No se optimiza Q6K_SCALE_PAIR: no es cuello de botella (regla de Task 12 del plan 2).

## M5: nivel 3 y benchmark contra llama.cpp (2026-11-28)

Comandos (uno a la vez, nada más pesado en paralelo):

```
timeout 5400 python tools/compare.py --model "$ASMBIN" --gguf "$GGUF" -t 8 -n 32 | tee /tmp/nivel3.txt
timeout 5400 python tools/compare.py --model "$ASMBIN" --gguf "$GGUF" -t 8 -n 32 --bench -r 5 | tee /tmp/nivel3-bench.txt
```

Salida del nivel 3 (llama-server con sus valores por omisión: caché KV f16, flash attention
`auto`, repack de pesos):

```
## Tokenización
- igual: 'Explain how a CPU cache works in 3 concise sentences.' (13 tokens)
- igual: 'Escribe un haiku sobre el mar.' (9 tokens)
- igual: 'Write a Python function that checks whether a number is prime.' (12 tokens)
- igual: 'What is 17 * 23?' (10 tokens)
- igual: '¿Cuál es la capital de Australia y por qué no es Sídney?' (17 tokens)
- plantilla igual: 'Explain how a CPU cache works in 3 concise sentences.' pensamiento=no (25 tokens)
- plantilla igual: 'Escribe un haiku sobre el mar.' pensamiento=no (21 tokens)
- plantilla igual: 'Write a Python function that checks whether a number is prime.' pensamiento=no (24 tokens)
- plantilla igual: 'What is 17 * 23?' pensamiento=sí (18 tokens)
- plantilla igual: '¿Cuál es la capital de Australia y por qué no es Sídney?' pensamiento=sí (25 tokens)

## Generación greedy (32 tokens, -t 8)
- igual: 'Explain how a CPU cache works in 3 concise sentences.': 32 tokens idénticos, margen mínimo 0.6610
- igual: 'Escribe un haiku sobre el mar.': 30 tokens idénticos, margen mínimo 0.1554
- aviso: 'Write a Python function that checks whether a number is prime.': difieren en el token 0: asm=8420 llama=39814 margen asm=0.0074 llama=0.7784 (empate: cada uno es el top-2 del otro, 0.7858 < 1.0)
- igual: 'What is 17 * 23?': 32 tokens idénticos, margen mínimo 0.9599
- igual: '¿Cuál es la capital de Australia y por qué no es Sídney?': 32 tokens idénticos, margen mínimo 0.8974

0 fallas
```

(Se omiten las líneas `asm :` / `llama:` con los ids.) El haiku termina en EOS en el token 30 en los
dos motores. La divergencia del tercer prompt está en el primer token (8420 en asm-moe, 39814 en
llama.cpp), con un margen de 0.0074 logits en asm-moe. Pruebas al escribir el plan 3 sobre ese
prompt: con llama-server en `-ctk f32 -ctv f32 -fa off` su margen baja de 0.78 a 0.31 y sigue
eligiendo 39814; con además `--no-repack -ub 1` (prefill token a token, como asm-moe) elige 8420
igual que asm-moe y diverge después, en el token 3 (márgenes 0.12 y 0.28). Los logits de
dos motores correctos difieren ~0.1–0.4 por el redondeo Q8_K amplificado en 48 capas (el mismo
efecto que el modo free del nivel 2), de ahí la regla de empate (`--tie 1.0`).

Benchmark tg64 con `-t 8`, cada motor calentado con dos corridas de 64 tokens que no se cuentan
(los dos archivos, de 18.6 GB cada uno, no caben juntos en la page cache de 40 GB):

| motor | tok/s por corrida | media ± desv. est. |
| --- | --- | ---: |
| llama.cpp b12818 | 11.39, 11.57, 11.15, 14.33, 11.48 | 11.98 ± 1.32 |
| asm-moe | 11.18, 10.99, 11.30, 10.94, 11.27 | 11.14 ± 0.16 |

La varianza de llama.cpp es alta (una corrida a 14.33); medianas: llama.cpp 11.48, asm-moe 11.18.
A/B en la misma sesión (`-t 8`, 5 corridas alternadas de cada binario): el binario de M4 (88bd750)
promedia 10.98 tok/s y el actual 11.20, así que no hay regresión; los números absolutos más bajos
que los 13.09 de M4 son carga de la máquina (otras sesiones), no del código.
El nivel 3 de la corrida con `--bench` dio el mismo resultado (0 fallas, mismo aviso). Los comandos
fijan `--temp 0` en cada invocación de asm-moe, para que siga siendo greedy cuando `-p` use el
muestreo por modo de `--chat`.

## Caché KV en f16 (2026-11-30)

Desde el sub-proyecto 1 del agente (`docs/superpowers/specs/2026-11-30-chimp-agent-design.md` §3.4)
la caché KV es f16 en todos los modos: `kv_store` convierte `k` y `v` con `vcvtps2ph` (redondeo al
par más cercano) y la atención los lee con `vcvtph2ps` (`dot_f32_f16`, `saxpy_f16`). Son 96 KiB por
token en lugar de 192 KiB. `tools/ref_numpy.py` redondea `k` y `v` a f16 en los mismos puntos
(`kv16`), así que el nivel 2 *forced* sigue siendo estricto.

Comandos (uno a la vez, nada más pesado en paralelo): `.superpowers/sdd/s2-heavy.sh` corre
`test_real_forward.py` + `test_real_threads.py`, `compare.py -t 8 -n 32` y un A/B de
`bench_moe.py -t 8 -r 3` alternando el binario anterior (`e1cb6ed`, caché f32) y el nuevo, dos rondas.

- Nivel 2 real, *forced*: 0 fallas; coseno mínimo x_att 0.99999989, x_moe 0.99999932, logits
  0.99999999, expertos hasta el 127. *Free*: coseno de logits 0.989 (> 0.9) y el mismo primer token.
- Determinismo real: `-t 1`, `8` y `12` dan el mismo texto y el mismo `--dump` byte a byte
  (`3 passed` en 196 s).
- Nivel 3: tokenización idéntica en los 5 prompts (crudos y con plantilla); 4 generaciones idénticas
  (márgenes mínimos 1.0758, 0.1390 —el haiku termina en EOS en el token 30—, 0.8731 y 0.8380) y el
  mismo empate de M5 en el primer token del prompt de Python, ahora con margen 0.2072 en asm-moe y
  0.7784 en llama.cpp (suma 0.9856 < 1.0): 0 fallas. Con la caché f16 el margen de asm-moe en ese
  token pasó de 0.0074 a 0.2072; la regla de empate sigue aplicando, con menos holgura.
- A/B tg64 `-t 8` (tok/s, media ± desv. est. de 3 corridas; esta sesión corrió más lenta que la del
  prototipo, con ruido de la máquina):

| ronda | f32 (`e1cb6ed`) | f16 |
| ---: | ---: | ---: |
| 1 | 9.15 ± 0.33 | 10.24 ± 0.71 |
| 2 | 10.04 ± 0.50 | 9.26 ± 1.27 |

  Sin diferencia distinguible del ruido (las rondas se invierten): con 64 tokens de contexto la
  atención es una parte mínima del forward; la caché f16 lee la mitad de bytes, lo que ayuda en
  contextos largos.
