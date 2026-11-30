# chimp.asm — prefill rápido: lotes, caché de prefijo y especulación (sub-proyecto 3)

**Fecha:** 2026-11-30
**Estado:** diseño (pendiente de aprobación)
**Relacionado:** `2026-11-27-qwen3-moe-asm-design.md` (el motor), `2026-11-30-chimp-agent-design.md`
(§3 protocolo `--serve`, §5 resumen de este sub-proyecto), `docs/benchmarks/llama-cpp-baseline.md`,
`.superpowers/sdd/agent/h/task-11-smoke.md` (sesión real del agente)

## 1. Objetivo

Dejar de leer el prompt token por token, **sin cambiar el modelo** (mismos pesos Q4_K_M, mismo
`.asmbin` v3, misma aritmética). Hoy `session_feed` llama a `moe_forward` una vez por token, así que
leer cuesta lo mismo que generar (~10–13 tok/s). En la sesión real del agente (task 11, con la CPU
compartida con otro proceso pesado) el prompt de sistema con las 7 herramientas (1,361 tokens) tardó
**205.6 s** (6.62 tok/s) y los 27 `MFEED` de la sesión sumaron 1,878 tokens en 270 s: el usuario
espera 3.4 minutos antes de poder preguntar y cada resultado de herramienta (25–100 tokens) cuesta
3–12 s más.

Tres partes, que se diseñan aquí y se implementan por etapas:

| # | Parte | Qué gana | Etapa |
|---|---|---|---|
| 1 | **Prefill por lotes**: B tokens por pasada, GEMM sobre Q4_K/Q6_K con activaciones Q8_K, MoE agrupado por experto, atención causal por bloque | Leer prompts y resultados de herramientas varias veces más rápido | Primer plan |
| 2 | **Caché de prefijo persistente**: `SAVE` / `LOAD` de la caché KV a un archivo validado; el agente guarda sistema + herramientas en `~/.cache/chimp/` | Arranque del agente casi instantáneo (sin releer el prompt de sistema) | Primer plan |
| 3 | **Decodificación especulativa por n-gramas** (prompt lookup) verificada con el forward por lotes | Generar más rápido cuando el modelo copia texto (ediciones, rutas, JSON) | Plan posterior |

## 2. Principio central: equivalencia exacta

**Para cada token, el forward por lotes produce exactamente los mismos bits que `moe_forward`:**
los mismos `k`/`v` en la caché, el mismo `x` en cada capa, los mismos expertos y pesos, los mismos
logits. No "dentro de una tolerancia": idénticos byte a byte, con cualquier B y cualquier número de
hilos.

Es posible porque cada valor de salida que hoy calcula un kernel por token (un producto punto Q4_K×Q8_K
de una fila, una puntuación de atención, un `saxpy_f16`, una normalización) se puede calcular en un
kernel por lotes con **la misma secuencia de operaciones de punto flotante para ese valor**: las
partes enteras (`vpmaddubsw`, `vpmaddwd`, `vpaddd`) son exactas en cualquier orden, y las partes
flotantes (la escala por superbloque, la acumulación en 8 carriles, la reducción horizontal, las
FMA por posición) se repiten en el mismo orden por cada par (fila, token). Lo que cambia es cuántas
veces se leen y desempacan los pesos, no la aritmética.

Consecuencias, todas deseables:

- **Validación trivial y fuerte.** El nivel 2 pasa a "el `--dump` con `--batch 256` es idéntico
  (`cmp`) al de `--batch 1`", además de seguir pasando `tools/ref_numpy.py`. El nivel 3 contra
  llama.cpp da exactamente los mismos tokens y márgenes que hoy (regla de empate sin cambios).
- **El protocolo no cambia de semántica.** `FEED "ab"` y `FEED "a"` + `FEED "b"` (con los mismos ids)
  dejan la misma caché; `TRUNC` + `FEED` sigue reproduciendo la misma salida; el determinismo con
  cualquier `-t` se conserva.
- **Las cachés guardadas (parte 2) no dependen de B ni de `-t`**: un archivo hecho con prefill por
  lotes es el mismo que uno hecho token por token.
- **La especulación (parte 3) da exactamente la misma salida** que la generación normal, también con
  temperatura (§12.3).

Costo: los kernels no pueden reordenar sumas flotantes entre superbloques ni entre posiciones (por
ejemplo, el reempaquetado de llama.cpp en `Q4_Kx8` o un softmax en línea estilo flash attention).
Se estima en menos de un 10–15 % de rendimiento frente a un kernel libre, porque la estructura "suma
entera por bloque → escala flotante por bloque" es inherente a Q4_K/Q6_K de todos modos. Si en el
plan una optimización medida de más del 10 % exigiera romper la equivalencia, se decide aparte con
Rodrigo; este spec no la permite.

## 3. Metas medibles

Todas con `-t 8`, en WSL2 (40 GB, 12 CPUs) sobre el 5700G, comparando **en la misma sesión** (la
máquina tiene ruido de otros procesos: ver M5 en `llama-cpp-baseline.md`), cada motor calentado con
dos corridas que no se cuentan, 5 corridas, media ± desviación y mediana.

| Métrica | Hoy | Mínimo para cerrar | Meta |
|---|---|---|---|
| pp512 (512 ids desde la posición 0) / el mismo FEED con `--batch 1` | 1× (~10–13 tok/s) | ≥ 6× | ≥ 10× |
| pp512 de asm-moe / `llama-bench -p 512 -n 0` de llama.cpp | sin medir (llama-bench pp no está registrado) | ≥ 0.6× | ≥ 1.0× |
| pp512 a profundidad 8,192 (`--depth 8192` / `llama-bench -d 8192`) / `--batch 1` a la misma profundidad | — | ≥ 4× | ≥ 8× |
| FEED de 25–100 tokens (resultados de herramientas), a ~2k de contexto | ~8 tok/s | ≥ 2× | ≥ 4× |
| Prompt de sistema del agente (1,361 tokens), sin caché, máquina sin otra carga | ~105 s estimados a 13 tok/s (205.6 s medidos con carga) | ≤ 20 s | ≤ 12 s |
| Arranque del agente con caché de prefijo (de `READY` a poder preguntar) | 205.7 s (task 11) | ≤ 2 s | ≤ 0.5 s |
| Generación tg64 | 13.09 tok/s (M4) | sin regresión > 3 % en A/B de la misma sesión | — |
| Equivalencia | — | dumps y logits idénticos (`--batch 1` vs `B`, `-t 1/8/12`) | — |
| Memoria anónima extra (B = 256, 8 hilos, ctx 32k) | — | ≤ 150 MiB | ~80 MiB |

La línea base de llama.cpp para el prefill **se mide en el hito P0** (§15): `llama-bench -p 512,1024 -n 0
-t 8 -r 5` y `-p 512 -d 4096,8192`, con sus valores por omisión (caché KV f16, flash attention `auto`,
repack, `-b 2048 -ub 512`), registrados en `docs/benchmarks/prefill.md` con el entorno (`nproc`,
`free -g`, carga promedio). `llama-bench` b12818 tiene `-d/--n-depth` (verificado con `--help`). Los
dos archivos de 18.6 GB no caben juntos en la page cache de 40 GB: se alterna motor por motor y se
calienta cada uno antes de medir. Además del benchmark con ids aleatorios (como `llama-bench`), se
mide texto natural: el prompt de sistema del agente por `--serve` contra `llama-server`
(`timings.prompt_per_second`) con el mismo texto.

## 4. Análisis de memoria y elección de B

### 4.1 Bytes de pesos por capa

| Tensor | Filas × bytes por fila | Bytes |
|---|---|---|
| `attn_q` (Q4_K, K = 2048) | 4,096 × 1,152 | 4.72 MB |
| `attn_k` (Q4_K) | 512 × 1,152 | 0.59 MB |
| `attn_v` (Q4_K / Q6_K) | 512 × 1,152 / 1,680 | 0.59 / 0.86 MB |
| `attn_output` (Q4_K, K = 4096) | 2,048 × 2,304 | 4.72 MB |
| `ffn_gate_inp` (F32) | 128 × 8,192 | 1.05 MB |
| Un experto: gate + up (Q4_K) + down (Q4_K / Q6_K, K = 768) | 768 × 1,152 × 2 + 2,048 × 432 / 630 | 2.65 / 3.06 MB |
| 128 expertos | | 340 / 392 MB |

Por token (camino actual): ~11.8 MB densos + 8 expertos × 2.86 MB ≈ 34.7 MB por capa → **1.66 GB
por token** en 48 capas (más 255 MB de `output` cuando se piden logits). A ~13 tok/s eso es ~22–25 GB/s:
la generación está limitada por memoria.

### 4.2 Expertos distintos por bloque

Con n tokens y elección uniforme, el número esperado de expertos distintos por capa es
E(n) = 128 · (1 − (120/128)ⁿ). El tráfico de pesos por token de un bloque es
48 · (11.8 + 2.86 · E(n)) / n MB:

| n | E(n) | MB de pesos por token | Techo por memoria a ~25 GB/s |
|---:|---:|---:|---:|
| 1 | 8.0 | 1,664 | 15 tok/s |
| 8 | 51.6 | 955 | 26 tok/s |
| 25 | 102.5 | 585 | 43 tok/s |
| 64 | 125.6 | 278 | 90 tok/s |
| 128 | 128.0 | 142 | 177 tok/s |
| 256 | 128.0 | 71 | 353 tok/s |
| 512 | 128.0 | 35 | 706 tok/s |

Desde n ≈ 64 cada bloque lee prácticamente todos los expertos (~18.1 GB por bloque): el costo de
memoria se reparte entre más tokens cuanto mayor es B. El ruteo real no es uniforme (hay expertos más
usados y correlación entre tokens vecinos), lo que solo mejora estos números.

### 4.3 Techo de cómputo

Por token: 2.73 G MAC de pesos (atención densa 18.9 M + 8 expertos × 4.7 M por capa) más la
atención, 32 · 256 · L MAC por capa con L tokens de contexto (≈ 0.39 M · L por token en 48 capas:
0.55 G MAC a L = 1,400; 3.2 G MAC a L = 8,192). En Zen 3 sin VNNI, el camino int8 es
`vpmaddubsw` + `vpmaddwd` (dos multiplicaciones por cada 32 pares, dos puertos de multiplicación):
techo ~28 MAC/ciclo/núcleo para Q4_K con las escalas incluidas; un microkernel realista logra la
mitad o un poco más, ~60 G MAC/s por núcleo, ~400–500 G MAC/s con 8 hilos → **150–180 tok/s** solo
de pesos a contexto corto. El kernel actual por fila da 21.1 Gpesos/s en un hilo (`bench_kernels.py`):
el producto punto vuelve a desempacar los nibbles y las escalas por cada token, que es justo lo que el
GEMM amortiza.

### 4.4 Elección

Con B = 256 el bloque queda limitado por cómputo (memoria ~0.6–0.7 s por bloque, cómputo ~1.5–1.8 s),
cada experto recibe en promedio 8 · 256 / 128 = 16 tokens (dos mosaicos completos del microkernel de
8 tokens, §7.2) y las activaciones Q8_K del bloque (256 × 2,336 B = 598 KB con K = 2048) viven en
la L3 de 16 MB compartida. B = 512 apenas mejora la memoria y duplica el búfer; B = 128 deja muchos
expertos con menos de 8 tokens.

- **Por omisión B = 256**, opción `--batch N` con 1 ≤ N ≤ 512 (`--batch 1` = camino actual token por
  token, para comparar y para pruebas). El hito de afinación (P7) mide 128 / 256 / 512 y fija el valor.
- Un FEED de n tokens se procesa en bloques de min(B, lo que queda); el último bloque puede tener
  cualquier tamaño ≥ 1. Un bloque de 1 token usa `moe_forward` (idéntico de todos modos).

## 5. Arquitectura del forward por bloques

### 5.1 Datos

- **Sin cambios** en el `.asmbin` v3, en los pesos ni en la caché KV (f16,
  `[capa][kv_head][pos][head_dim]`, 96 KiB por token).
- **Nuevos búferes por token del bloque**, en orden token-mayor (`[t][...]`), dentro de la arena
  (`model3_alloc` recibe B y el número de hilos):

| Búfer | Por token | Contenido |
|---|---:|---|
| `BX` | 8 KiB | residual `x` (f32[dim]) |
| `BXB` | 8 KiB | `xb` normalizado / salida de `Wo` |
| `BXQ` | 4,672 B | Q8_K de `xb` o de `att` (max(dim, q_dim) valores) |
| `BQ`, `BATT` | 16 KiB c/u | `q` y la salida de la atención (f32[q_dim]) |
| `BK`, `BV` | 2 KiB c/u | `k`, `v` del token antes de guardarlos en f16 |
| `BCS` | 512 B | cos / sin de RoPE de la posición del token |
| `BROUTER`, `BSEL` | 512 + 64 B | logits del enrutador; 8 índices + 8 pesos |
| `BGU` | 48 KiB | gate y up de los 8 expertos del token (f32[8][2][768]) |
| `BHQ` | 7,008 B | Q8_K de `h` de cada experto (8 × 876 B: 3 bloques de 292 B) |
| `BY` | 64 KiB | salida de cada experto (f32[8][dim]) |
| Total | **~176.5 KiB** | B = 256 → 45 MiB; B = 512 → 90 MiB |

- **Listas de asignaciones del MoE** (§7.5): `count[128]`, `off[129]` y `A[8·B]` = (token u32,
  ranura u32) → 16 KiB con B = 256.
- **Memoria de trabajo de la atención por hilo** (§7.6): puntuaciones de 8 cabezas × Tq consultas ×
  `max_seq` f32 (Tq = 4: 4 MiB por hilo con 32k) y dos mosaicos f32 de K/V (32 KiB).
- **Historial de tokens** `BTOKS` u32[`max_seq`] (128 KiB con 32k): el id de cada posición de la
  caché. Lo escriben `session_feed` y la generación (cada token reenviado); lo usan `SAVE` (§10) y la
  búsqueda de n-gramas (§12). `TRUNC` no lo toca (lo que hay más allá de `pos` no vale).

### 5.2 Un bloque de n tokens en las posiciones p0 … p0+n−1

`forward_block(ids, n, p0, logits)` reemplaza el bucle por token de `session_feed`. Cada paso es un
trabajo del pool (§8) o una función por token que corre repartida entre hilos ("ROWFN", §7.7); entre
paréntesis, la función del camino actual que da exactamente el mismo resultado.

0. ROWFN por token: `BX[t] = dequant(token_embd[id_t])` (`dequant_row_q4_k`); cos/sin de `p0+t`
   (`compute_rope_cs`). Escribe `BTOKS[p0+t]`.
1. Por capa l:
   1. ROWFN: `BXB[t] = RMSNorm(BX[t], attn_norm)`; `BXQ[t] = Q8_K(BXB[t])`.
   2. GEMM (§7.4) de `Wq`, `Wk`, `Wv` sobre los n tokens → `BQ`, `BK`, `BV`.
   3. ROWFN: QK-Norm + RoPE de `BQ[t]`, `BK[t]` con el cos/sin del token (`qk_norm_rope`, versión por
      punteros); guardar `BK[t]`, `BV[t]` en la caché en `p0+t` (`kv_store`, por punteros).
      **Todo el bloque se guarda antes de la atención**: la máscara causal del bloque se reduce a que
      la consulta t lee las posiciones [0, p0+t], igual que el camino por token.
   4. Atención por bloque (§7.6) → `BATT`.
   5. ROWFN: `BXQ[t] = Q8_K(BATT[t])`.
   6. GEMM de `Wo` → `BXB`.
   7. ROWFN: `BX[t] += BXB[t]` (`vec_add_avx2`); dump `x_att`; `BXB[t] = RMSNorm(BX[t], ffn_norm)`;
      enrutador `gemv_f32_range` + `router_topk` → `BSEL[t]`; `BXQ[t] = Q8_K(BXB[t])`.
   8. Hilo principal: agrupar por experto (§7.5).
   9. GEMM de expertos gate + up (§7.5) → `BGU[t][i]`.
   10. ROWFN: por ranura i = 0..7: `SiLU(gate) ⊙ up` (`silu_mul_avx2`); `BHQ[t][i] = Q8_K(h)`.
   11. GEMM de expertos down → `BY[t][i]`.
   12. ROWFN: `BX[t] += Σ_i w_i · BY[t][i]` en orden de ranura (`saxpy_f32_avx2`); dump índices, pesos
       y `x_moe`.
2. Si se piden logits: solo para el último token del FEED, `RMSNorm` final, Q8_K y el trabajo de
   `output` de hoy (en la parte 3, para todos los tokens del bloque, §12.2).

Son ~10 barreras por capa (hoy 5); con bloques de cientos de tokens su costo (microsegundos) es
despreciable. Las funciones por token de hoy que leen búferes globales (`qk_norm_rope`, `kv_store`,
`compute_rope_cs` → `CTX_BUF_COS/SIN`) se pasan a una versión que recibe punteros, con **el mismo
código**; el camino por token la llama con los búferes globales.

### 5.3 SIGINT, errores y estado

- `session_feed` revisa la bandera de interrupción antes de cada bloque y `forward_block` al empezar
  cada capa (latencia ≤ una capa, ~40 ms con B = 256). Al interrumpir: `pos` vuelve a su valor de
  entrada y se responde `ERR INT`, igual que hoy. Los logits no se tocan hasta el final del FEED, así
  que `CTX_BUF_LOGITS` conserva los de antes (y `gen=` no cambia), como hoy.
- `ERR CTX` se decide antes de procesar nada, como hoy.
- `-p`, `--chat` y `--serve` usan `session_feed`: los tres ganan el prefill por lotes sin cambios.
  `FEED` y `MFEED` difieren solo en la tokenización.

### 5.4 `--dump`

El dump es por token (registro de 16 B + por capa `x_att`, índices, pesos, `x_moe`, y logits solo
en el último token del FEED), pero el bloque calcula capa por capa. Cada registro tiene tamaño fijo
(16 + 48 · (8·dim + 8·n_used) bytes; el último del FEED agrega los logits al final), así que el
bloque escribe cada parte con `pwrite64` en su desplazamiento. **El archivo es idéntico byte a byte
al de `--batch 1`**: es la prueba principal de equivalencia (§13).

## 6. Activaciones: Q8_K con productos enteros (decisión)

Se descartan dos alternativas:

- **Descomprimir los pesos a f32 y multiplicar con FMA.** Cambia la aritmética (las activaciones ya no
  pasan por Q8_K, a diferencia del camino por token y de llama.cpp, así que se pierde la equivalencia
  y el nivel 2 necesitaría otro modo), el pico f32 de Zen 3 es 16 MAC/ciclo contra ~28–64 del camino
  int8, y el mosaico descomprimido ocupa 7× más caché.
- **Reempaquetar los pesos** (como `Q4_Kx8` de llama.cpp) al cargar o en un `.asmbin` v4: una copia
  anónima de 17 GB no cabe junto a la page cache del modelo en 40 GB, y un formato nuevo rompe la
  cadena de validación contra el GGUF (y cambia el orden de suma). Queda para después, solo si la
  distancia medida con llama.cpp lo justifica.

Se elige **Q8_K por token** (`quantize_q8_k`, ya idéntico byte a byte a `quantize_row_q8_K_ref`) y
productos `vpmaddubsw` (u8 × s8 → pares en int16) + `vpmaddwd` (× escala → int32), igual que los
kernels actuales y que llama.cpp: misma aritmética (equivalencia exacta), 4 bytes de activación por
cada 4 pesos en lugar de 16, y el doble de densidad de multiplicaciones que FMA f32. No hay riesgo de
saturación nuevo: `vpmaddubsw` con nibbles ≤ 15 o valores Q6 ≤ 63 por |q8| ≤ 127 da a lo más
2 · 63 · 127 = 16,002 < 32,767 (y son las mismas instrucciones con los mismos operandos que hoy).

## 7. Kernels

Firmas indicativas (System V); el plan las fija. Todos en `moe/gemm.asm`, `moe/attn_block.asm` y
`moe/forward_block.asm` (nuevos) salvo donde se indica.

| Función | Qué hace |
|---|---|
| `kq_row_x8_q4k`, `kq_row_x8_q6k` | Una fila Q4_K/Q6_K contra hasta 8 vectores Q8_K (punteros), 8 salidas (punteros) |
| `gemm_kq_unit` | Una unidad de trabajo de un GEMM (panel de filas × lista de tokens) |
| `moe_group` | Agrupa las asignaciones del bloque por experto |
| `attn_block_unit` | Atención de un grupo GQA (8 cabezas) para hasta Tq consultas |
| `qk_norm_rope_p`, `kv_store_p`, `rope_cs_p` | Las funciones de hoy, por punteros |
| `rowfn_*` | Las etapas por token del §5.2 |
| `forward_block` | El bloque completo |

### 7.1 Invariante de cada kernel

Para cada valor de salida, la secuencia de operaciones flotantes que lo produce es la de su kernel por
token: `dot_q4_k_q8_k`, `dot_q6_k_q8_k`, `dot_f32_f16`, `softmax_avx2`, `saxpy_f16`. Los kernels por
lotes pueden reordenar libremente **lo entero** (sumas `vpaddd` dentro de un superbloque) y **qué
valores se calculan juntos**, pero no la cadena flotante de cada valor. Por eso el resultado de un par
(fila, token) no depende de con qué otros tokens comparte mosaico ni de qué hilo lo calcula.

### 7.2 Microkernel Q4_K: 1 fila × hasta 8 tokens

Por superbloque (256 pesos, 144 B), en el orden de bloques de la fila:

```
fila:   d_w = cvtph2ps(w.d), dmin_w = cvtph2ps(w.dmin)
        Q4K_UNPACK_SCALES → sc[8], m[8] en la pila;  mins8 = vpmovzxbd m   (una vez por fila y bloque)
        8 vectores de escala (vpbroadcastw sc[j]) en la pila (L1), operandos de memoria de vpmaddwd
trozo c = 0..3 (64 valores):
        L = qs[32c..] & 0x0F ;  H = (qs[32c..] >> 4) & 0x0F          (1 carga, 1 vpsrlw, 2 vpand)
        token j < nt:  a = vpmaddubsw L, [q8_j + 64c]      ; b = vpmaddubsw H, [q8_j + 64c + 32]
                       a = vpmaddwd a, [esc 2c]            ; b = vpmaddwd b, [esc 2c+1]
                       isum_j += a ; isum_j += b                                   (vpaddd)
token j: d  = d_w · q8_j.d  (vmulss, como hoy) → vbroadcastss
         acc_j  = vfmadd231ps(d,  cvtdq2ps(isum_j), acc_j)                   (acc_j en la pila)
         mn = vpmaddwd [q8_j.bsums], unos ; mn = vpmulld mn, mins8
         accm_j = vfmadd231ps(dmin_w · q8_j.d, cvtdq2ps(mn), accm_j)
fin:    out_j = HSUM_PS(acc_j − accm_j)
```

Registros: L, H, 8 sumas `isum`, 2 temporales y la máscara: 13 de 16 `ymm`. Desempacar nibbles y
escalas se hace una vez por fila y se reutiliza en 8 tokens (hoy se repite por token). Las sumas
flotantes `acc_j`/`accm_j` van en la pila (32 B c/u): una carga y un guardado por token y bloque frente
a ~30 operaciones enteras. Es exactamente `dot_q4_k_q8_k` por par (mismos carriles: el carril k de
`isum_j` suma los mismos productos que el carril k de `ymm4` hoy, y la suma entera es exacta en
cualquier orden). Con nt < 8 se omiten los tokens que faltan (variante por conteo o máscara de bucle);
el resultado de cada token no cambia.

### 7.3 Microkernel Q6_K: 1 fila × hasta 8 tokens

```
fila y bloque: d_w = cvtph2ps(w.d @208) ; sc16 = vpmovsxbw scales (16 × int16)
               8 vectores Q6K_SCALE_PAIR en la pila (hoy se arman por token: se mueven fuera)
token j:       isum_j = 0 − (vpmaddwd(sc16, [q8_j.bsums]) << 5)
mitad n = 0,1 (128 valores): armar q6_0..q6_3 de ql/qh (las ~14 operaciones de hoy, una vez por fila)
        token j: 4 × vpmaddubsw q6_x, [q8_j + 128n + 32x] ; 4 × vpmaddwd con [par x] ; isum_j += …
token j:       acc_j = vfmadd231ps(d_w · q8_j.d, cvtdq2ps(isum_j), acc_j)
fin:           out_j = HSUM_PS(acc_j)
```

Si las 8 sumas más los 4 `q6` y las máscaras no caben en 16 registros, el plan usa 1 × 6 o deja las
sumas enteras en la pila; la equivalencia no cambia. `attn_v` y `ffn_down_exps` son Q6_K en 24 capas;
`output` es Q6_K (parte 3).

### 7.4 GEMM densa (`Wq`, `Wk`, `Wv`, `Wo`)

- Unidad de trabajo = **panel de 32 filas** de una matriz × **todos los tokens del bloque**. Dentro:
  para cada mosaico de 8 tokens (activaciones 8 × 2,336 B = 18.7 KB en L1), para cada fila del panel
  (36 KB Q4_K, en L2 tras la primera pasada), el microkernel. Prefetch de la fila siguiente como
  `matmul_kq_range`.
- Unidades por capa: QKV 128 + 16 + 16 = 160, `Wo` 64; con 8 hilos y reparto dinámico (§8) sobra
  granularidad.
- Salida `out[t][fila]`: un panel escribe 32 floats contiguos (128 B alineados) por token, así que dos
  hilos nunca comparten una línea de caché.

### 7.5 MoE agrupado por experto

Agrupación (hilo principal, O(8·n), determinista):

```
count[e] = 0
para t = 0..n−1, i = 0..7:  count[sel[t].idx[i]] += 1
off[0] = 0;  off[e+1] = off[e] + count[e]          (e ascendente)
fill = off
para t = 0..n−1, i = 0..7:  e = sel[t].idx[i];  A[fill[e]++] = (t, i)
```

Cada experto e queda con sus asignaciones en orden de token ascendente (un token elige a cada experto a
lo más una vez). El orden no afecta el resultado (cada par se calcula aparte), pero lo fija para que el
patrón de acceso sea reproducible.

- **gate + up:** unidades = (experto e con `count[e]` > 0, panel de 32 de sus 1,536 filas: 768 de
  gate y 768 de up). Entrada: `BXQ[t]` de cada asignación (lectura indirecta por la lista). Salida:
  `BGU[t][i][0 | 1][fila]`. Hasta 128 × 48 = 6,144 unidades por capa.
- **down:** unidades = (e, panel de 32 de sus 2,048 filas). Entrada `BHQ[t][i]`, salida `BY[t][i]`.
  Hasta 8,192 unidades.
- El panel de un experto (32 filas × 1,152 B = 36 KB) se lee de la RAM una vez y se reutiliza en
  todos sus tokens: es la ganancia principal (§4.2).
- La suma ponderada se hace después, por token y en orden de ranura (paso 12), como hoy. Por eso se
  guardan las 8 salidas `BY[t][i]` (64 KiB por token) en lugar de acumular al vuelo: acumular en el
  orden de los expertos cambiaría el redondeo.
- Un experto con 1 token cuesta lo mismo que hoy (lectura de 2.7 MB); uno con 40 tokens, 5 mosaicos con
  la misma lectura. El costo por unidad es proporcional a `count[e]`: el reparto dinámico lo absorbe.

### 7.6 Atención por bloque

Unidad = (grupo GQA g, mosaico de Tq = 4 consultas) → 8 cabezas × 4 consultas; con n = 256, 4 × 64 =
256 unidades. La consulta t (posición P_t = p0+t) lee las posiciones [0, P_t] de la cabeza KV g.

```
para cada mosaico de 32 llaves [k0, k0+32) con k0 ≤ max P_t:
    KF = cvtph2ps(K[g][k0..k0+32))          (f16 → f32 es exacto; 16 KiB en L1)
    para cada (cabeza h del grupo, consulta t) y llave k ≤ P_t:
        s[h][t][k] = escala · dot(q[t][h], KF[k])
          (4 acumuladores de 8 carriles, trozos de 32, la misma reducción que dot_f32_f16:
           (a0+a1)+(a2+a3), mitad alta + baja, hadd, hadd; luego vmulss por la escala)
para cada (h, t): softmax_avx2(s[h][t], P_t + 1)            (la misma función)
para cada mosaico de 32 posiciones: VF = cvtph2ps(V[g][…])
    para cada (h, t), por mitades de 64 valores en 8 registros:
        out[h][t][i] = vfmadd231ps(s[h][t][k], VF[k][i], out[h][t][i])   (k ascendente, out inicia en 0)
```

- Cada puntuación es la misma cadena de FMA que `dot_f32_f16` (la llave ya convertida, el producto
  conmutado es el mismo redondeo) y cada salida la misma cadena por posición que `saxpy_f16`:
  equivalencia exacta.
- Ahorros frente a hoy: la conversión f16 → f32 se hace una vez por llave y grupo (hoy, una vez por
  cabeza y consulta: 8 × n veces), sin llamadas ni `push`/`pop` por posición, y la salida queda en
  registros a lo largo de las posiciones en lugar de cargarse y guardarse en cada una.
- El costo por unidad crece con P_t (máscara causal): reparto dinámico.
- Microkernel de puntuaciones sugerido: 1 consulta × 2 llaves (8 acumuladores, la consulta por trozos
  como operando de memoria); el plan lo afina.
- **Escalonado:** en P3 (§15) la atención por bloque llama a los kernels actuales por (h, t)
  (`dot_f32_f16`, `softmax_avx2`, `saxpy_f16` sobre la caché f16), ya equivalente; el kernel con
  mosaicos entra en P6, cuando la medición a profundidad lo pida.

### 7.7 Funciones por token (ROWFN)

Las etapas 0, 1.1, 1.3, 1.5, 1.7, 1.10 y 1.12 llaman, por token, a las mismas funciones del camino
actual (`rmsnorm_avx2`, `quantize_q8_k`, `qk_norm_rope_p`, `kv_store_p`, `vec_add_avx2`,
`gemv_f32_range`, `router_topk`, `silu_mul_avx2`, `saxpy_f32_avx2`, `dequant_row_q4_k`,
`rope_cs_p`). Un trabajo ROWFN reparte los tokens entre los hilos (unidad = 1 token). El enrutador por
token relee 1 MB de pesos F32 desde la L3: es el 0.5 % de los MAC y no justifica un GEMM f32.

### 7.8 `output` para varios tokens

Solo lo usa la parte 3 (logits de K+1 posiciones): GEMM Q6_K de 151,936 filas × hasta 17 tokens con el
microkernel de §7.3 (unidades de 32 filas: 4,748). El prefill (partes 1 y 2) sigue calculando logits
solo del último token con el trabajo de hoy.

## 8. Hilos y determinismo

- **Reparto dinámico.** Los trabajos nuevos (GEMM, MoE, atención, ROWFN) se describen como una lista de
  unidades de composición fija. `pool_run_dyn(job)`: cada hilo (también el principal) toma la siguiente
  unidad con `lock xadd` sobre un contador del trabajo hasta agotarlas; la espera de fin es la de hoy
  (ranuras de 64 B por hilo). Los trabajos del camino por token conservan el reparto estático de hoy
  (sin cambios en la generación).
- **Por qué sigue siendo determinista con cualquier N:** el resultado de una unidad no depende del hilo
  que la corre ni del orden en que se corren (§7.1), y dos unidades nunca escriben los mismos bytes.
  Cambia qué hilo hace qué; no cambia ningún bit.
- El reparto dinámico absorbe el desbalance (expertos con 1 o 40 tokens, consultas causales cortas o
  largas) y el ruido de WSL (otros procesos en los 12 CPUs virtuales).
- Cada hilo recibe su índice para usar su propia memoria de trabajo de atención.
- Hilos por omisión: 8, como hoy; el plan vuelve a medir 6 / 8 / 12 para el prefill (el óptimo puede
  diferir del de la generación, que está limitada por memoria). Si difiere, `--serve` no gana una
  segunda opción de hilos en este sub-proyecto: se documenta el número.

## 9. Memoria

| Concepto | Tamaño |
|---|---|
| Modelo (page cache, `mmap`) | 18.56 GB |
| Caché KV, 32k (`mmap` anónimo; se ocupa al usarse: 263 MB a 2,770 tokens en task 11) | 3 GiB |
| Búferes por token del bloque (§5.1), B = 256 / 512 | 45 / 90 MiB |
| Memoria de trabajo de atención, 8 hilos, ctx 32k (Tq = 4) | 32.5 MiB (escala con hilos y ctx) |
| Historial de tokens, 32k | 128 KiB |
| Parte 3: logits de hasta 17 posiciones + tablas de n-gramas | 10.3 MiB + 0.5 MiB |
| `SAVE` / `LOAD` | 0 (leen y escriben directo de/a la caché) |

La arena es una sola asignación al arrancar (`model3_alloc(ctx, batch, hilos)`), sin crecimiento
posterior: ~80 MiB más con los valores por omisión, ~22 GB en total con `--serve` y 32k lleno, dentro de
los 40 GB de WSL. Si la arena no cabe, el mensaje de hoy (código 5) sugiere también un `--batch`
menor. El agente (Bun) agrega ~300 MB.

## 10. Protocolo y línea de comandos

### 10.1 Sin cambios de gramática

`FEED`, `MFEED`, `TOKENIZE`, `MTOKENIZE`, `GEN`, `TRUNC`, `RESET`, `QUIT` y `READY` no cambian.
`FEED`/`MFEED` usan el prefill por lotes de forma transparente (mismas respuestas, mismos errores, misma
caché). `INFO` agrega campos al final (el agente ya los lee como `clave=valor`):

`INFO pos=<p> ctx=<c> vocab=<v> threads=<t> gen=<0|1> batch=<B> kvfmt=<k> model=<id>`
(y en la parte 3, `spec=<K> drafted=<d> accepted=<a>`).

- `model` = identidad del modelo cargado (§10.3), entero decimal de 64 bits.
- `kvfmt` = versión de la aritmética que produce la caché KV (constante `KVFMT` en
  `moe_constants.inc`, empieza en 1). **Regla:** se sube cuando cambia cualquier cosa que altere un bit
  de `k`/`v` (embedding, kernels, normas, RoPE, redondeo f16). Una prueba de huella (§13) la hace
  cumplir.

### 10.2 `SAVE` y `LOAD`

| Comando | Respuesta | Efecto |
|---|---|---|
| `SAVE <count> <n>` + n bytes (ruta) | `SAVED <count> <bytes> <hash>` | Escribe las posiciones [0, count) de la caché y sus ids en el archivo de la ruta |
| `LOAD <n>` + n bytes (ruta) | `LOADED <count> <hash>` | Reemplaza la caché: posiciones [0, count) del archivo; `pos = count` |

- La ruta va como carga útil (como el texto de `FEED`): admite espacios y cualquier byte salvo `0x00`;
  1 ≤ n ≤ 4,096. Debe ser absoluta (una relativa se resuelve contra el directorio del motor; el agente
  siempre manda absolutas).
- `hash` = FNV-1a de 64 bits de los ids [0, count) como u32 little endian, en decimal. El cliente lo
  compara con el de los ids que espera (§11).
- `SAVE`: 1 ≤ count ≤ `pos` (si no, `ERR ARG`). Escribe en `<ruta>.tmp<pid>` (creado con
  `O_CREAT | O_EXCL | O_WRONLY | O_CLOEXEC`, modo 0600) y al final `rename` a la ruta: un lector nunca
  ve un archivo a medias y dos agentes que guardan la misma clave no se pisan. Sin `fsync` (es una
  caché). Ante cualquier falla borra el temporal y responde `ERR IO <errno>`. No toca la caché ni `pos`.
- `LOAD`: abre, revisa tamaño y encabezado, lee los ids a un búfer temporal y los valida (< vocab, hash
  igual al del encabezado) **antes de tocar la caché**. Si algo falla hasta ahí, la caché y `pos` quedan
  como estaban. Luego lee K y V directo a la caché (384 `read`, uno por capa, K/V y cabeza KV). Si una
  lectura falla a la mitad, la caché queda vacía (`pos = 0`, `gen = 0`) y responde `ERR IO <errno>`.
  Al terminar: `pos = count`, historial [0, count) = ids del archivo, `gen = 0` (el archivo no guarda
  logits: el cliente siempre alimenta algo después; `GEN` antes de eso es `ERR STATE`, como tras
  `TRUNC`). Funciona con cualquier `--ctx` ≥ count, `-t` y `--batch`.
- Errores nuevos: `ERR IO <errno>` (abrir, leer, escribir, renombrar), `ERR FORMAT` (magic, versión,
  hash del encabezado, desplazamientos, tamaño declarado ≠ real, count = 0, ids ≥ vocab o hash de ids
  distinto), `ERR MODEL` (identidad o tamaño del modelo, `kvfmt`, dimensiones o tipo distintos a los
  del motor), `ERR CTX <count> <ctx>` (no cabe). También `ERR CMD`, `ERR ARG` y `ERR BIG 4096` (ruta
  más larga: se lee y se descarta) como en el resto del protocolo.
- **SIGINT:** `SAVE` y `LOAD` no la atienden (duran < 1 s con prompts de sistema: 128 MiB por cada
  1,361 tokens); una SIGINT durante ellos se ignora como entre comandos y no aborta el siguiente.
- Seguridad: el motor escribe donde el cliente le dice (el cliente es quien lo lanzó, igual que su
  entrada). Un archivo manipulado solo puede meter valores f16 arbitrarios en la caché (salida basura),
  nunca leer o escribir fuera de los búferes: count está acotado por `ctx`, cada lectura por su tramo.

### 10.3 Archivo de caché KV (`.kvc`, versión 1)

| Offset | Tipo | Campo |
|---|---|---|
| 0 | 4 B | magic `CKVC` |
| 4 | u32 | versión = 1 |
| 8 | u64 | identidad del modelo |
| 16 | u64 | tamaño del `.asmbin` |
| 24 | u32 | `kvfmt` |
| 28 | u32 | `n_layers` |
| 32 | u32 | `n_kv_heads` |
| 36 | u32 | `head_dim` |
| 40 | u32 | `vocab_size` |
| 44 | u32 | tipo de elemento (1 = f16) |
| 48 | u64 | count (tokens) |
| 56 | u64 | hash de los ids |
| 64 | u64 | offset de los ids (4,096) |
| 72 | u64 | offset de K |
| 80 | u64 | offset de V |
| 88 | u64 | tamaño del archivo |
| 96 | u64 | FNV-1a 64 de los bytes 0–95 |
| 104–4,095 | — | ceros |

Después: ids u32[count] (relleno hasta múltiplo de 4,096); K como `[capa][kv_head][count][head_dim]`
f16 (compacto: no depende del `ctx` del motor que lo guardó), alineado a 4,096; V igual. Tamaño:
4,096 + ids + count × 96 KiB (1,361 tokens → 127.6 MiB).

**Identidad del modelo:** FNV-1a de 64 bits sobre el encabezado de 256 B del `.asmbin` (que incluye
`file_size`), la tabla de tensores completa (48 × 192 B), los primeros 64 B de cada tensor (las 576
entradas de la tabla más `token_embd`, `output` y `output_norm`) y los últimos 4,096 B del archivo. Se
calcula al cargar (microsegundos: ~47 KB de páginas que la precarga ya trajo). Distingue otro
cuantizado del mismo modelo aunque tenga las mismas dimensiones. No es criptográfica: el agente además
incluye el hash del binario del motor en su clave (§11).

### 10.4 Línea de comandos

| Opción | Modos | Qué hace |
|---|---|---|
| `--batch N` | `-p`, `--chat`, `--serve`, `--bench`, `--bench-pp` | Tokens por bloque del prefill, 1–512; por omisión 256 (lo fija P7). 1 = token por token |
| `--bench-pp N` | solo, con `-t`, `--ctx`, `--batch`, `--depth` | Procesa N ids pseudoaleatorios (uniformes en [0, vocab), xorshift64* con semilla fija, como `llama-bench`) y escribe `bench-pp: n=N depth=D batch=B threads=T ms=M tok_s=X.XX` |
| `--depth D` | solo con `--bench-pp` | Antes de medir procesa D ids (sin contar el tiempo), para medir a profundidad como `llama-bench -d` |
| `--spec K` | `-p`, `--chat`, `--serve` (parte 3) | Tokens especulados por pasada, 0–16; 0 = apagado |

Las combinaciones sin sentido (por ejemplo `--depth` sin `--bench-pp`, N + D > ctx) son error de uso
(código 1) antes de abrir el modelo, como hoy.

## 11. Agente: caché de prefijo

### 11.1 Qué se guarda

El primer `MFEED` de toda conversación (y tras `/clear`, una compactación, un reinicio del motor o
`/resume`) es el mensaje de sistema renderizado con las herramientas (`renderSystem(...)` en la forma
para el motor, con los especiales marcados): ~1,361 tokens hoy. Ese texto exacto es el prefijo.

- **Clave** = SHA-256 de `"chimp-prefix-v1\0"` ‖ SHA-256 del binario del motor ‖ `model` ‖ `kvfmt`
  (de `INFO`) ‖ los bytes exactos de la carga del `MFEED`. El mensaje de sistema incluye el directorio
  de trabajo, la fecha y si es repo git, así que hay una entrada por proyecto y día; con el prefill por
  lotes la primera sesión del día en un proyecto paga ~10–15 s y las siguientes arrancan al instante.
  (Mover el bloque `# Environment` después de las herramientas subiría los aciertos pero se aparta de la
  plantilla de Qwen3; no se hace aquí, ver §16.)
- **Archivo:** `$XDG_CACHE_HOME/chimp/prefix/<clave>.kvc` (solo si la variable es absoluta, como en la
  configuración) o `~/.cache/chimp/prefix/<clave>.kvc`; carpeta 0700, archivos 0600 (los crea el motor).

### 11.2 Flujo

1. Tras `READY` y `loadSpecials`, el agente pide `INFO`. Sin `model=` o `kvfmt=` (un motor viejo) la
   caché queda apagada.
2. `MTOKENIZE` del prefijo (milisegundos) → n ids y su hash FNV-1a 64 (en TypeScript con `BigInt`).
3. Si existe el archivo: `LOAD` → `LOADED n' h'`. Con n' = n y h' = h: `pos = n`, el preámbulo cuenta
   como alimentado, se actualiza el `mtime` del archivo (LRU). Cualquier otra respuesta (`ERR …` o
   n'/h' distintos): `RESET`, se borra el archivo y se sigue en 4.
4. Si no: `MFEED` del prefijo como hoy → `FED n pos`; luego `SAVE n <ruta>` (una falla de `SAVE` solo
   se registra en el log de depuración; la sesión sigue).
5. Desalojo: después de cada `SAVE`, si la carpeta pasa de `prefixCacheMaxMB`, se borran los `.kvc` más
   viejos por `mtime`; también los temporales `*.tmp*` de más de una hora.

El mismo flujo sirve después de compactar (`RESET` + prefijo + resumen: el prefijo sale de la caché y
solo se lee el resumen). Un archivo cuyo `count` es mayor que lo que coincide también se podría usar
con `LOAD` + `TRUNC` al prefijo común (la KV de una posición solo depende de los tokens anteriores);
el agente no lo necesita hoy y no se implementa.

### 11.3 Cambios en `harness/`

- `src/engine/protocol.ts`: `encodeSave(count, path)`, `encodeLoad(path)` y los eventos `saved` /
  `loaded` (hoy una línea desconocida da `unknown`).
- `src/engine/client.ts`: `save()`, `load()`, `info()` con los campos nuevos.
- `src/engine/fake-engine.ts`: `SAVE`/`LOAD` con un archivo que serializa su estado falso (para las
  pruebas sin modelo), con los mismos errores.
- `src/engine/prefix-cache.ts` (nuevo): clave, rutas, validación, desalojo; `feedPrefix(text)` que el
  agente usa en lugar de `feed` para el preámbulo.
- `src/config.ts`: `prefixCache` (booleano, por omisión `true`) y `prefixCacheMaxMB` (256–65,536, por
  omisión 2,048 ≈ 15 entradas de 128 MiB). Valores fuera de rango son error al arrancar, como las demás
  claves.
- `chimp --doctor`: carpeta de la caché, entradas y tamaño.
- La TUI muestra en el arranque "prompt de sistema: desde la caché (1,361 tokens, 0.1 s)" o el tiempo
  de lectura.
- **Límites que dependían de la lectura lenta** (`stripThinkingMaxRefeed` 256, `maxRefeedTokens`,
  `toolOutputMaxChars` 12,000, retomar sesiones resumiendo): se revisan con las mediciones de P7 y se
  cambian solo con números (por ejemplo, releer sin el razonamiento hasta ~2,000 tokens si leer cuesta
  < 20 s).

## 12. Parte 3 (etapa posterior): decodificación especulativa por n-gramas

### 12.1 Borrador

Sin modelo borrador (eso sería un segundo modelo): los tokens propuestos salen del propio historial
(`BTOKS` [0, pos) + el token pendiente). Busca la aparición anterior más reciente del sufijo de largo
m = 4, 3 o 2 (en ese orden; tablas hash de m-gramas → última posición, actualizadas al agregar cada
token) y propone los K tokens que la siguieron. Útil justo donde el agente pierde tiempo copiando:
`old_string` de `edit_file` copiado de un `read_file`, rutas, JSON de llamadas repetidas, código que
se reescribe. Determinista.

### 12.2 Verificación

Una pasada de `forward_block` sobre [y₀, d₁ … d_K] en las posiciones p … p+K (y₀ = el último token
emitido, aún no reenviado), con logits de las K+1 posiciones (§7.8). Por la equivalencia exacta, la
fila j de logits es idéntica a la que daría `moe_forward` tras y₀, d₁ … d_j.

### 12.3 Aceptación y por qué la salida es exacta

Para j = 0, 1, …: se elige el token y_{j+1} = `sample_logits(logits_j)` **con el mismo generador** que
la generación normal (greedy: argmax; con temperatura: una extracción de xorshift64* por token, como
hoy). Si y_{j+1} = d_{j+1} y j < K, se acepta y se sigue; si no (o j = K), y_{j+1} se emite como token
corregido (o de bonificación) y la pasada termina.

- **Greedy:** se emite exactamente la secuencia de argmax que daría la generación normal.
- **Con temperatura y top-p:** cada token emitido se sortea de la misma distribución, con la misma
  extracción del generador y en el mismo orden que en la generación normal (las extracciones solo se
  consumen por tokens emitidos; tras el primer rechazo no se sortea nada más). Por lo tanto, **la
  secuencia es idéntica byte a byte a la de `--spec 0` con la misma semilla**, no solo igual en
  distribución.
- Equivale al muestreo especulativo estándar (Leviathan et al. 2023; Chen et al. 2023) con una
  distribución borrador q determinista (q(d) = 1): se acepta d con probabilidad min(1, p(d)/q(d)) = p(d)
  y, al rechazar, se sortea del residuo normalizado max(0, p − q) = p sin d. Entonces
  P(salida = d) = p(d) y P(salida = y ≠ d) = (1 − p(d)) · p(y)/(1 − p(d)) = p(y): la distribución es
  exactamente p. El esquema de "sortear y comparar" tiene la misma probabilidad de aceptación, p(d), y
  además conserva el flujo de números aleatorios.

### 12.4 Caché, paro e interrupción

- Si se aceptan m borradores y se emite y: quedaron válidos y₀, d₁ … d_m (posiciones p … p+m), nueva
  `pos` = p+m+1, y queda pendiente (como hoy). Las entradas de los borradores rechazados quedan más allá
  de `pos` y se sobrescriben después; el historial solo registra los aceptados.
- EOS, ids de paro, `max` y caché llena se revisan **token por token** en el orden de emisión, igual que
  hoy; K se recorta a min(K, max − emitidos − 1, ctx − pos − 1).
- SIGINT se revisa antes de cada pasada y antes de emitir cada token aceptado: al cortar en d_j, los
  emitidos ya están en la caché (reenviados en la pasada) y los logits de la fila j se copian a
  `CTX_BUF_LOGITS` (`gen=1`). Se conservan todas las garantías de `GEN`: cada token emitido está en la
  caché al responder `END`.
- Protocolo: sin cambios en `GEN`/`TOK`/`END`; `--spec K` al arrancar e `INFO` con los contadores.

### 12.5 Cuándo conviene en un MoE

Verificar K+1 tokens lee los expertos de todos ellos: con pesos uniformes, una pasada de 4 tokens lee
~2.5× los bytes de una de 1 token (E(4) = 29.3 expertos por capa) y una de 8 tokens ~4.1×. Con
aceptación por token α, se emiten (1 − α^{K+1})/(1 − α) tokens por pasada: α = 0.9, K = 7 → 5.7 tokens
por 4.1× → 1.39×; α = 0.7, K = 3 → 2.53 por 2.52× → empate. Por eso:

- Solo se especula si hay coincidencia de largo ≥ 3 (o ≥ 2 con racha de aceptación alta).
- K se adapta con una regla determinista según la aceptación reciente (duplica hasta 16 si se aceptó
  todo, se reduce a la mitad hasta 2 si no se aceptó nada). Solo afecta la velocidad: la salida es la
  misma con cualquier K.
- **Criterio para encenderlo por omisión:** ≥ 1.3× de tok/s en una repetición de sesiones del agente con
  ediciones (transcripciones guardadas, mismos prompts y semilla) y ≥ 0.98× en texto libre. Si no, queda
  como `--spec` opcional.

## 13. Validación

### Nivel 1 — kernels (`tests/test_kernels.asm` + `tests/tools/test_kernels.py`)
- `kq_row_x8_q4k` / `_q6k` contra `dot_q4_k_q8_k` / `dot_q6_k_q8_k`: **salidas f32 idénticas bit a
  bit** con bloques reales del GGUF, nt = 1…8, K = 768 / 2048 / 4096, punteros de entrada en cualquier
  orden (lectura indirecta) y valores extremos de Q8_K (±127, bloques en cero).
- `gemm_kq_unit` con listas de tokens y paneles: idéntico a `matmul_kq_range` por token.
- `attn_block_unit` contra `gqa_attn_range` por (cabeza, consulta): idéntico, con P_t cruzando
  mosaicos de 32, Tq parcial y la máscara causal dentro del bloque.
- `moe_group`: contra una referencia Python, incluidos los casos extremos (todos los tokens al mismo
  experto, un token por experto).

### Nivel 2 — capa por capa
- **Equivalencia:** `--dump` con `--batch 1` y con `--batch B` idénticos con `cmp`, en los dos modelos
  sintéticos (`FWD_DIMS`, `FWD_DIMS2`), con prompts de 1, B−1, B, B+1 y 2B+3 tokens, B ∈ {2, 3, 8, 256}
  y `-t` ∈ {1, 2, 3, 8}. Los mismos dumps pasan `ref_numpy.py` (forced y free) como hoy.
- **Modelo real (pesada):** un prompt de ~600 tokens (cruza dos bloques de 256): dumps idénticos con
  `--batch 1` y `--batch 256`, y con `-t 1 / 8 / 12`.
- **Huella de `kvfmt`:** el hash de la caché KV del modelo sintético tras un FEED fijo es un valor
  guardado en la prueba; si cambia, la prueba falla y obliga a decidir si se sube `kvfmt`.

### Nivel 3 — contra llama.cpp
`tools/compare.py` sin cambios, misma regla de empate (`--tie 1.0`). Como los logits son idénticos a
los del camino por token, debe salir exactamente lo registrado el 30 de noviembre: tokenización igual,
4 generaciones iguales (márgenes mínimos 1.0758, 0.1390, 0.8731, 0.8380) y el empate del prompt de
Python con margen 0.2072. Cualquier diferencia es un error.

### Protocolo (`tests/tools/test_serve.py`, `test_kvfile.py` nuevo, modelo sintético)
- Un FEED largo contra el mismo texto en varios FEED partidos en fronteras de tokens: mismo `FED`, misma
  `pos` y mismo `GEN` greedy y con semilla; `--batch 1` contra `256`.
- SIGINT a la mitad de un FEED por lotes: `ERR INT`, `pos` restaurada, `gen` sin cambio; el `GEN`
  siguiente igual al de antes del FEED.
- `SAVE`/`LOAD`: FEED + `SAVE` + `RESET` + `LOAD` + FEED + `GEN` da lo mismo que sin guardar; `LOAD`
  con otro `--ctx` (menor ≥ count y mayor), otro `-t` y otro `--batch`; `LOAD` + `TRUNC m` + FEED del
  resto; `LOADED`/`SAVED` con el hash de `MTOKENIZE`; archivo de otro modelo sintético → `ERR MODEL`;
  truncado, con un byte del encabezado cambiado o con un id ≥ vocab → `ERR FORMAT` sin tocar la caché;
  inexistente → `ERR IO 2`; carpeta sin permiso → `ERR IO 13` sin temporales; count > pos o 0 → `ERR
  ARG`; count > ctx → `ERR CTX`; modo 0600; `INFO` con los campos nuevos; SIGINT durante `SAVE`/`LOAD`
  ignorada.
- Parte 3: `GEN` con `--spec 0` y `--spec 8` idénticos (greedy y con semilla, `-t 1/8`), con prompts que
  repiten texto (mucha aceptación) y sin repetición; paro por EOS, id de paro, `max` y `ctx` a la mitad
  de una racha aceptada; SIGINT a la mitad de una racha.

### Agente (`cd harness && bun test`)
Con el motor falso: fallo de caché → `MFEED` + `SAVE` + archivo creado; acierto → `LOAD` y ningún
`MFEED` del sistema; hash o conteo distinto → `RESET` + `MFEED` + archivo reemplazado; `ERR MODEL` /
`ERR FORMAT` / `ERR IO` → mismo camino; motor sin `model=` → caché apagada; desalojo LRU por tamaño;
dos agentes guardando la misma clave; configuración inválida. Con el modelo sintético (integración):
el mismo flujo contra el motor real. Humo con el modelo grande: tiempo de `READY` a "listo" con y sin
caché.

### Determinismo
Igual que hoy (misma semilla y cualquier `-t` → misma salida) y además con cualquier `--batch` y
`--spec`.

## 14. Riesgos

| Riesgo | Mitigación |
|---|---|
| La equivalencia exacta limita los kernels y no se llega a la meta | El costo se estima < 15 %; el plan mide el microkernel aislado (P4) antes de construir encima; romperla se decide aparte |
| El 5700G resulta limitado por los puertos de multiplicación (~60 tok/s reales) | Metas en dos niveles (mínimo / meta); afinación de B, paneles, prefetch y forma del mosaico (1×8, 2×4, 1×6) en P7 |
| Atención a contextos largos domina (3.2 G MAC por token a 8k) | Kernel por mosaicos en P6 medido a profundidad 4,096 / 8,192 |
| Ruido de medición (otros agentes y procesos en WSL) | Misma sesión, corridas alternadas, mediana, carga promedio registrada |
| Los dos modelos no caben juntos en la page cache | Medir un motor a la vez y calentar antes |
| Una caché de prefijo vieja reutilizada por error | Identidad del modelo + `kvfmt` + hash del binario del motor + hash de ids comprobado con `MTOKENIZE`; prueba de huella de `kvfmt` |
| Disco: 128 MiB por entrada | Tope LRU configurable (2 GiB por omisión) |
| El ruteo real concentra tokens en pocos expertos | Reparto dinámico por unidades de 32 filas; prueba con todos los tokens a un experto |
| La especulación hace más lento un MoE | Solo con coincidencias fuertes, K adaptativo y criterio medido para encenderla por omisión |
| `--dump` con escritura fuera de orden | `pwrite64` a desplazamientos fijos; prueba `cmp` contra `--batch 1` |
| Más código en ensamblador (el binario pasa de ~38 KB a ~60 KB) | Mismas convenciones, pruebas por kernel, revisión por tarea |

## 15. Hitos

Orden recomendado: P0 → P1 → P2 (la caché de prefijo es la ganancia más visible y no depende del
prefill por lotes; los archivos son los mismos antes y después de él) → P3 … P7. La parte 3 va en un
plan aparte (P8).

| Hito | Entregable | Pruebas | Medición | Hecho cuando |
|---|---|---|---|---|
| P0 Línea base | `--bench-pp`, `--depth` (camino por token); `tools/bench_moe.py --pp N --depth D`; `compare.py` corre `llama-bench -p … -n 0` | CLI de las opciones nuevas | llama.cpp pp512 / pp1024 / `-d 4096,8192`; asm-moe `--batch 1` pp128 y a profundidad; perfil por etapa del forward | Números y entorno en `docs/benchmarks/prefill.md` |
| P1 Caché en el motor | Historial de tokens, identidad del modelo, `INFO` nuevo, `moe/kvfile.asm` (`SAVE`/`LOAD`), syscalls `read`/`renameat`/`unlinkat`/`pwrite64` | `test_kvfile.py`, `test_serve.py` actualizado | `SAVE`/`LOAD` de 1,361 tokens con el modelo real (ligera) | Todo pasa; `LOAD` < 0.5 s con el archivo en page cache |
| P2 Caché en el agente | `prefix-cache.ts`, protocolo, motor falso, config, `--doctor`, TUI | `bun test`, integración sintética | Humo real: `READY` → listo con acierto | ≤ 2 s con acierto |
| P3 Andamiaje del bloque | `forward_block` con los kernels por token dentro de trabajos por lotes, ROWFN, `pool_run_dyn`, `--batch`, dump con `pwrite64`, atención con los kernels de hoy | Nivel 2 de equivalencia (sintéticos, todos los B y `-t`), protocolo con FEED partidos, SIGINT | pp512 (ganancia pequeña esperada: solo amortiza barreras) | Dumps idénticos |
| P4 Microkernels | `kq_row_x8_q4k`, `kq_row_x8_q6k`, `gemm_kq_unit`; GEMM densa (QKV, `Wo`) | Nivel 1 bit a bit | `bench_kernels.py`: G MAC/s por núcleo del 1×8 contra el producto punto; pp512 | Bit a bit y ≥ 2.5× por núcleo frente a `dot_q4_k_q8_k` |
| P5 MoE agrupado | `moe_group`, GEMM de expertos | Nivel 1 de `moe_group`; dumps idénticos; caso con todos los tokens a un experto | pp512 | ≥ mínimo de pp512 de §3 a profundidad 0 |
| P6 Atención por bloque | `attn_block_unit` | Nivel 1 contra `gqa_attn_range`; dumps idénticos | pp512 con `--depth 4096` y `8192` | ≥ mínimo a profundidad 8,192 |
| P7 Afinación y cierre | B, tamaño de panel, Tq, prefetch, hilos; pruebas pesadas reales (dump idéntico, determinismo, nivel 3 con los márgenes de siempre, tg64 sin regresión); revisión de límites del agente; README, sitio, specs | Suite completa + pesadas | Tabla final contra llama.cpp en la misma sesión | Metas mínimas de §3 cumplidas |
| P8 Especulación (plan aparte) | Tablas de n-gramas, verificación con logits de K+1, `--spec`, contadores en `INFO`, GEMM de `output` multi-token | §13 parte 3 | Repetición de sesiones del agente con ediciones; texto libre | Salida idéntica a `--spec 0`; criterio de §12.5 para el valor por omisión |

## 16. Fuera de alcance

- Cambiar el modelo, sus pesos o el `.asmbin` (incluido reempaquetar los pesos en otro orden), otros
  tipos de cuantización, cuantizar la caché KV.
- GPU, huge pages, flash attention con softmax en línea u otro reordenamiento de sumas (rompe la
  equivalencia exacta).
- Modelos borradores, cabezas extra (Medusa, EAGLE) u otra especulación que no sea por n-gramas del
  historial.
- Generar varias secuencias a la vez (lotes de generación).
- Un BPE sin costo cuadrático por fragmento: el spec del agente (§3.3.1) y el README lo ubicaban en este
  sub-proyecto; pasa a "para después" y el plan actualiza esos dos textos.
- Eventos de avance durante un `FEED` largo (`PROG`), persistir la caché KV de sesiones completas para
  `/resume` (el protocolo `SAVE`/`LOAD` ya lo permitiría) y mover el bloque `# Environment` del prompt
  de sistema para compartir la caché de prefijo entre proyectos.
- Un número de hilos distinto para prefill y generación en `--serve`.

## 17. Documentos que cambian al terminar

- `README.md`: prefill por lotes y `--batch`, `--bench-pp`, `--depth` (y `--spec` en la etapa 3);
  `SAVE`/`LOAD` y los campos de `INFO` en la sección de `--serve`; caché de prefijo del agente;
  tabla de rendimiento de pp contra llama.cpp; quitar "No hay prefill por lotes" de las limitaciones y
  el aviso de "leer cuesta lo mismo que generar".
- `docs/superpowers/specs/2026-11-27-qwen3-moe-asm-design.md` §1 ("No incluye … prefill por lotes") y
  §12, y `2026-11-30-chimp-agent-design.md` §3.3.1 y §5: remitir a este spec.
- `docs/benchmarks/prefill.md` (nuevo): línea base de P0 y tabla final de P7 con el entorno.
- El sitio (`site/`, español e inglés): la página de rendimiento y la del protocolo.
