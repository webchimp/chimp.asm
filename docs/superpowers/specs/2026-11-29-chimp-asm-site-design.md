# chimp.asm — sitio web y documentación

**Fecha:** 2026-11-29
**Estado:** diseño aprobado, pendiente de plan de implementación
**Relacionado:** `docs/superpowers/specs/2026-11-27-qwen3-moe-asm-design.md` (el motor)

## 1. Objetivo

Una página del proyecto y una documentación completa para **chimp.asm** (el motor de Qwen3-30B-A3B
en NASM puro), publicadas en GitHub Pages en **https://webchimp.github.io/chimp.asm/**, en inglés y
español, con la estética de [termcn](https://www.termcn.dev/): paleta neutra oscura estilo shadcn,
Geist / Geist Mono y ventanas de terminal.

**Hecho cuando:** el sitio está publicado, las ~16 páginas de documentación existen en los dos
idiomas, todo dato técnico coincide con el código y los benchmarks del repo, la prueba del sitio
pasa y cada página se revisó en el navegador (escritorio y celular).

### No incluye
Generadores de sitios (VitePress, MkDocs, Jekyll, etc.), frameworks de JS, CDN externos, analítica,
dominio propio, comentarios, blog, demo del modelo en el navegador y la app TUI con termcn (termcn
solo inspira el look; sus componentes son para terminal vía Ink/OpenTUI y no se usan).

## 2. Decisiones (Rodrigo, 2026-11-29)

| Tema | Decisión |
|---|---|
| Idioma | Bilingüe: `/en/` y `/es/`, mismas páginas |
| Tecnología | HTML, CSS y JS escritos a mano, sin paso de compilación |
| Estilo | Terminal (A) con la estética de termcn |
| Portada | Acomodo "dividida": texto a la izquierda, terminal a la derecha |
| Docs | Menú lateral, contenido, "En esta página" a la derecha (estilo docs de shadcn) |
| Diagramas | SVG a mano, con los colores del tema |
| Contenido | Guía de uso, Arquitectura por dentro, Formato y herramientas, Validación y benchmarks |
| Dirección | `webchimp.github.io/chimp.asm` (repo público `webchimp/chimp.asm`) |
| Historial | Se publica tal cual (los planes quitados siguen en commits viejos) |

## 3. Estructura

```
site/
├── index.html              # detecta el idioma del navegador y redirige a /en/ o /es/
├── 404.html
├── en/  y  es/             # mismo árbol en los dos idiomas
│   ├── index.html          # portada
│   └── docs/
│       ├── index.html                      # introducción y mapa de la doc
│       ├── guide/       install, cli, chat, sampling, troubleshooting
│       ├── architecture/ forward, moe, attention, threads, kernels
│       ├── format/      asmbin, converter, tokenizer
│       └── validation/  levels, benchmarks
└── assets/
    ├── site.css            # una sola hoja de estilos
    ├── site.js             # tema de terminal, copiar, búsqueda ⌘K, menú móvil, idioma
    ├── fonts/              # Geist y Geist Mono (woff2, licencia OFL, incluidas en el repo)
    ├── diagrams/en/, es/   # SVG a mano; uno por idioma (las etiquetas van traducidas)
    └── og.png              # imagen para compartir en redes
```

Las rutas de las páginas de docs usan el mismo nombre (en inglés) en los dos idiomas para que el
cambio ES/EN sea solo cambiar el prefijo. Todos los enlaces son relativos, para que funcionen bajo
`/chimp.asm/` y al abrir los archivos en local.

## 4. Portada

1. **Barra superior:** `chimp.asm`, Docs, Arquitectura, Benchmarks, botón ⌘K, ES/EN, GitHub.
2. **Hero dividido:**
   - Izquierda: "Un LLM de 30B en 34 KB de ensamblador." / "A 30B LLM in 34 KB of assembly.";
     subtítulo (Qwen3-30B-A3B MoE en NASM x86-64, sin libc ni dependencias, más rápido que
     llama.cpp en la misma máquina); comando `git clone https://github.com/webchimp/chimp.asm.git`
     con botón de copiar; botones "Empezar" (→ instalación) y "Cómo funciona" (→ arquitectura).
   - Derecha: ventana de terminal (tres puntos, título) que escribe una sesión real del chat:
     `asm-moe -m … --chat`, `semilla=…`, "¿Capital de Francia?" → "París", "¿Y de Italia?" →
     "Roma", línea de tok/s. Selector de tema: Tokyo Night (por omisión), Dracula, Catppuccin
     Mocha, Gruvbox Dark.
3. **Cifras clave:** 34 KB · 13.09 tok/s vs 12.52 de llama.cpp (8 hilos, M4) · 0 dependencias ·
   48 capas validadas contra NumPy · 0 fallas en el nivel 3.
4. **Tabla breve contra llama.cpp** (M4, 4/6/8/12 hilos) con la nota honesta de que en la sesión
   de M5 la máquina estaba más cargada y quedaron prácticamente empatados; enlace a Benchmarks.
5. **Cómo funciona en 4 pasos** (convertir GGUF → `.asmbin`, mapear, forward por capas con 8 de 128
   expertos, muestrear) con un diagrama SVG.
6. **Créditos:** fork de alesha-pro/llm.asm (MIT), algoritmos de kernels de llama.cpp / ggml (MIT),
   modelo Qwen3 de Alibaba (Apache 2.0), GGUF de unsloth; licencia MIT del proyecto.

## 5. Documentación

Cada página: migas (sección › página), título, contenido, "En esta página" (h2/h3), anterior /
siguiente, enlace "Editar en GitHub" al archivo de la página. Código con resaltado hecho a mano
(clases CSS en `<span>`; sin librería). Comandos con botón de copiar.

| Sección | Páginas | Contenido principal |
|---|---|---|
| Guía de uso | Instalación | Requisitos de CPU, nasm, venv (`requirements.txt`), descarga del GGUF (tamaño esperado 18,556,686,912 B) y `tokenizer.json`, conversión, llama.cpp opcional, `tools/env.sh`, pruebas (`MOE_SKIP_REAL`, `MOE_SKIP_HEAVY`) |
| | CLI | Todas las opciones de `asm-moe`, valores por omisión, combinaciones inválidas, códigos de salida (tabla del spec §9) |
| | Chat y pensamiento | `--chat`, `/clear` `/think` `/no_think` `/exit`, plantilla de Qwen3, `<think>` en la caché, contexto lleno |
| | Muestreo | Greedy, temperatura, top-p exacto, semilla y `semilla=N`, valores por modo, determinismo con cualquier `-t` |
| | Problemas comunes | CPU sin AVX2, archivo truncado, memoria/`.wslconfig`, `-t` mayor que los CPUs, Ctrl-C, prompts enormes (BPE cuadrático) |
| Arquitectura | El forward | Pipeline por token y por capa (spec §5), buffers de la arena, caché KV |
| | MoE y enrutador | Router F32, softmax, top-8 con desempate, renormalización, gate/up/down, suma ponderada; SVG del bloque |
| | Atención GQA | 32/4 cabezas, QK-Norm, RoPE NeoX, layout de la caché; SVG del agrupamiento |
| | Hilos deterministas | Trabajos por segmentos, pool clone + futex, reparto `ceil(tid·T/N)`, por qué la salida es idéntica con N hilos; SVG del reparto |
| | Kernels AVX2 | Q8_K, Q4_K, Q6_K: layout de bytes (SVG), producto punto con `vpmaddubsw`/`vpmaddwd`, escalas de 6 bits, fragmentos de `moe/kquants.asm` comentados, Gpesos/s medidos |
| Formato | .asmbin v3 | Encabezado de 256 B campo por campo, tokenizador, tabla de tensores, alineación; SVG del archivo |
| | Conversor | `tools/export_gguf.py`: qué valida, cómo copia los bloques sin modificar, escritura atómica |
| | Tokenizador | Pre-tokenizador Qwen2 (regex, tabla Unicode 14.0), BPE, U+FFFD para UTF-8 inválido, tokens especiales y sus límites |
| Validación | Niveles 1–3 | Kernels vs NumPy/gguf-py, capa por capa (forced/free) vs `ref_numpy.py`, contra llama.cpp con la regla de empate; resultados reales |
| | Benchmarks | Tablas M4, kernels de un hilo, sesión M5 con A/B contra el binario de M4, diferencias de configuración, cómo reproducir con `bench_moe.py` y `compare.py` |

**Fuente de verdad:** el código (`moe/`, `shared/`, `tools/`), el spec del motor,
`docs/benchmarks/llama-cpp-baseline.md` y el README. Cualquier número del sitio debe salir de ahí;
si algo no se puede verificar, no se escribe.

## 6. Diseño visual

- **Paleta:** la neutra de shadcn en modo oscuro (fondo `oklch(14.5% 0 0)` ≈ `#0a0a0a`, tarjetas
  `#171717`, bordes `#262626`, texto `#fafafa`, texto secundario `#a1a1a1`). Solo modo oscuro.
- **Tipografía:** Geist para texto, Geist Mono para código y terminales.
- **Terminales:** cuatro temas como variables CSS; el elegido se guarda en `localStorage`. Los
  colores de "comentario" de cada tema se aclaran lo necesario para cumplir contraste AA.
- **Diagramas:** SVG a mano con `currentColor` y variables del tema; texto del SVG como `<text>`
  real (seleccionable) y un `<title>`/`aria-label` por diagrama.
- **Celular:** el menú lateral se vuelve un panel desplegable; "En esta página" se oculta; el hero
  se apila (terminal debajo del texto).

## 7. Comportamiento (`site.js`, sin dependencias)

- Animación de la terminal del hero (escribe la sesión una vez; con `prefers-reduced-motion` se
  muestra completa sin animar).
- Selector de tema de terminal.
- Botón de copiar en bloques de código y comandos.
- Búsqueda ⌘K / Ctrl+K: al abrirla descarga las páginas del idioma actual (lista fija en el
  script), indexa títulos, encabezados y párrafos, y muestra resultados con navegación por teclado.
- Cambio ES/EN conservando la página actual.
- La página funciona completa sin JavaScript (salvo búsqueda, copiar y animación).

## 8. Calidad

- **Accesibilidad:** contraste AA en todo el texto, foco visible, navegación con teclado,
  `lang` correcto, texto alternativo en diagramas, landmarks (`header`, `nav`, `main`).
- **Peso:** portada < ~200 KB transferidos; sitio completo < 1 MB con fuentes (se subconjuntan si
  hace falta).
- **SEO / compartir:** `<title>` y `description` por página, `hreflang` en/es, Open Graph con
  `og.png`, `sitemap.xml`. Al cerrar se agregaron `twitter:image` y `robots.txt` (con la línea
  `Sitemap:`), y el workflow también corre `test_site.py` antes de publicar.

## 9. Pruebas

`tests/tools/test_site.py` (pytest, ligera, sin modelo ni red):
- Cada página de `site/en/` tiene su par en `site/es/` y viceversa.
- Todos los enlaces internos (`href`, `src`) apuntan a archivos que existen.
- Cada página tiene `<html lang>` correcto, `<title>`, `description` y enlaces `hreflang`.
- La lista de páginas que usa la búsqueda en `site.js` coincide con los archivos.
- HTML bien formado (parser de la biblioteca estándar).

Además, revisión en el navegador de cada página (escritorio y ancho de celular) antes de darla por
terminada.

## 10. Publicación

1. Crear el repo público `webchimp/chimp.asm` y subir `main` con su historial.
2. Workflow `.github/workflows/pages.yml`: en cada push a `main` que toque `site/`, sube `site/`
   con `actions/upload-pages-artifact` y lo publica con `actions/deploy-pages` (sin compilar).
3. Activar GitHub Pages con origen "GitHub Actions".
4. Agregar la dirección del sitio al README y a la descripción del repo.

## 11. Efectos visuales (VFX-JS)

**Decisión (Rodrigo, 2026-11-29):** la portada (`site/en/index.html` y `site/es/index.html`, y solo
ella) lleva efectos WebGL hechos con [VFX-JS](https://github.com/fand/vfx-js) (`@vfx-js/core`
1.7.0, MIT). Es la única dependencia de terceros del sitio y es una excepción acotada a "sin
dependencias" (§7): la página funciona igual sin ella.

- **Dónde:** el título del hero (glitch / desfase RGB breve al cargar y al pasar el mouse, menos de
  medio segundo, el texto se sigue leyendo); la terminal del hero (look CRT discreto: líneas de
  barrido, algo de resplandor y de aberración cromática); el logo del encabezado (glitch al pasar el
  mouse); las cifras clave (aparecen con un barrido al entrar en pantalla).
- **Copia local:** un solo módulo ES minificado en `site/assets/vendor/vfx.js`, compilado una vez con
  esbuild (solo exporta `VFX`), con `LICENSE-vfx-js.txt` y un `README.md` con versión, origen, el
  comando exacto y el SHA-256. Sin `package.json` en el repo ni solicitudes externas.
- **Carga:** `site/assets/fx.js` (módulo de ~1 KB, solo en las dos portadas) espera al evento `load`
  y a `requestIdleCallback`, y solo entonces importa `fx-effects.js` y `vendor/vfx.js`. No carga
  nada con `prefers-reduced-motion: reduce` ni sin WebGL 2; ante cualquier error deshace todo y la
  página queda como HTML normal. Si `prefers-reduced-motion` se activa con la página ya abierta,
  también se deshace todo (canvas, observadores, escuchas y `requestAnimationFrame`) y las cifras
  quedan visibles. La transferencia inicial de la portada sigue en ~158 KB; la carga diferida suma
  ~50 KB con gzip.
- **El HTML manda:** el título, la terminal y el logo siguen visibles, seleccionables y accesibles; el
  canvas de VFX-JS tiene `pointer-events: none` y solo dibuja encima. Las cifras se ocultan solo
  hasta terminar su barrido y luego se devuelven al HTML. El canvas no dibuja debajo del encabezado
  fijo.
- **Contraste de la terminal:** el CRT oscurece (líneas de barrido, viñeta) solo donde la foto no
  tiene texto, pero sí toca los píxeles del texto, poco: les suma un resplandor (a lo más 25 % del
  color vecino, ×0.3 sobre un trazo completo) y una banda que rueda (1.8 %), y el resplandor y las
  franjas de color aclaran el fondo pegado a las letras. Medido en los cuatro temas (oscuros) a 1x y
  2x: el texto más tenue (comentarios, 5.0:1 a 5.8:1 en CSS) pierde a lo más ~6 % de contraste y
  queda arriba de 4.5:1; el texto claro (9:1 o más) pierde hasta ~19 % a 2x.
- **Impresión:** una regla `@media print` agregada por `fx-effects.js` oculta el canvas y fuerza
  `opacity: 1` en las cifras, así que se imprime el HTML tal cual.
- **Fuentes:** VFX-JS fotografía cada elemento clonándolo (`cloneNode(true)`) y dibujando el
  `outerHTML` del clon como imagen SVG `<foreignObject>`, que no ve las fuentes web de la página. A
  cada elemento con efecto se le pone un `cloneNode` propio que agrega al clon (nunca al elemento
  vivo) un `<style>` con Geist y/o Geist Mono como `data:` (leídas de la caché del navegador) con
  sus nombres reales; el clon se descarta después de cada foto. El DOM vivo no lleva ese CSS y no se
  acumulan copias. En la foto de la terminal el cursor de escritura se oculta, para que no deje un
  resplandor fantasma donde estaba.
- **Fotos de la terminal:** cada foto es una tarea larga (copia los estilos de ~30 nodos y decodifica
  un SVG con la fuente). Mientras se escribe la sesión se toma una cuando aparece una línea y otra al
  final (600 ms sin cambios), no una por tecla; al desplazar de lado, como mucho una cada 300 ms; al
  cambiar de tema, enseguida. Mientras se escribe una línea, el texto nuevo todavía no está en la
  foto: le caen las líneas de barrido y no brilla hasta la siguiente foto.
- **Detalles de VFX-JS 1.7.0 que se asumen:** `add()` siempre usa la foto de un clon, nunca la API
  experimental HTML-in-Canvas (`drawElementImage`), que movería el elemento vivo dentro de un
  `<canvas>`; si alguna vez pasara, `fx-effects.js` lo detecta (el elemento cambió de padre) y deshace
  todo. La foto usa `window.devicePixelRatio` sin tope (VFX-JS no tiene opción para limitarlo): a 3x
  la textura de la terminal en un celular de 390 px (358 × 344 px CSS) mide 1,074 × 1,032 px. Si la
  imagen SVG no se puede decodificar, VFX-JS no rechaza la promesa: `add`/`update` se quedan
  pendientes y el elemento sigue como HTML normal (inofensivo, pero no pasa por el `catch`).
- **Batería:** se dibuja solo mientras el hero está en pantalla o corre un glitch o un barrido, a
  ~30 fps para el CRT; nada con la pestaña oculta; el canvas de WebGL limitado a
  `devicePixelRatio` 2.
- **Celular:** sin hover, así que ahí solo hay glitch al cargar, CRT y barrido de cifras; sin
  desbordamiento horizontal a 390 px.
