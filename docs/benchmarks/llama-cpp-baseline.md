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

Resultado: los tres textos coinciden exactamente con llama.cpp. Aun así, el BPE del repo no separa el texto con la regex de Qwen antes de aplicar las merges, así que pueden aparecer diferencias en otros textos; el plan 3 compara pasándole a llama.cpp los mismos IDs.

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
