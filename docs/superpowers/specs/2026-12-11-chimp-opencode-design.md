# chimp ↔ opencode (sub-proyecto 9)

**Fecha:** 2026-12-11
**Estado:** diseño aprobado por dirección (Rodrigo: "lo quiero como ambos"; "primero opencode y luego tmux")
**Base:** `.superpowers/research/2026-12-11-opencode-integration.md`, `.superpowers/research/opencode-spike/RESULT.md`
(prueba real del 11 dic: opencode 2.5.1 en WSL dentro de la jaula de chimp, Zen gratis sin cuenta, permisos por sesión).

## 1. Objetivo

- **A. opencode como trabajador:** un subagente `opencode` dentro de chimp, para usar los modelos gratis de OpenCode Zen
  (sin cuenta) en tareas completas, con la tarjeta de subagente, los diálogos de permiso de chimp y la jaula.
- **B. chimp como proveedor:** un endpoint compatible con OpenAI (`chimp serve-api`) con el ruteo de chimp detrás (modelos
  gratis con fallback), para que opencode (u otra herramienta) lo use como proveedor.

Términos de Zen: "Free-tier chat models require OpenCode" → A está permitido (los usa opencode); **B nunca reexpone modelos
de Zen** (no son proveedores de chimp; el ruteo de B solo usa los proveedores de chimp).

## 2. A — subagente `opencode`

### 2.1 Configuración
`opencode: { enabled: "auto" | true | false, bin: "~/.opencode/bin/opencode", version: "2.5.1", model:
"opencode/deepseek-v4.1-flash-free", jail: true }` (solo configuración del usuario). `auto`: disponible si `bin` existe y
`--version` coincide con `version` (versión fija: la API del servidor cambió en 2.0 y 2.4.4).

### 2.2 Herramienta
`task` gana `type: "opencode"` (además de `explore`/`general`). Corre solo (escribe en el proyecto), como `general`. En el
modo plan no está permitido. Rechazo sin correr nada si: nivel `local`; el modelo de opencode no es `opencode/*`; en nivel
`no-train` solo modelos de retención cero (lista en el código: `deepseek-v4.1-flash-free`, `hy4-flash-free`, revisable).

### 2.3 Servidor
- Uno por sesión de chimp, perezoso (al primer `task` opencode), reutilizado: `opencode serve --stdio --port 0` con
  `OPENCODE_PASSWORD` aleatoria (se pasa DESPUÉS del filtro de entorno de la jaula), dentro de la jaula de chimp (mismo
  plan que bash, red encendida; `jail: false` solo si el usuario lo pide) con `XDG_{DATA,CONFIG,CACHE,STATE}_HOME` en la
  carpeta temporal de la sesión (no ve `~/.config/opencode` del usuario).
- Arranque: leer la línea `{"url":…}`; `GET /api/info` debe dar la versión fija (si no, error claro); sondear `/api/model`
  hasta que liste el modelo pedido (tope ~10 s). Autenticación Basic `opencode:<password>`.
- Apagado: cerrar su stdin al salir chimp (también en `fatal()`); con `--die-with-parent` de la jaula.

### 2.4 Una tarea
1. `POST /api/session` con `location.directory = proyecto`, `model {providerID:"opencode", id}`, `permissions`:
   `ask` para `shell`, `edit`, `external_directory`, `webfetch` (la acción de shell se llama `shell` en 2.5.1 — una prueba
   lo fija), `metadata` con el `toolId` de chimp.
2. Suscribirse a `GET /api/event` (SSE, global: filtrar por `sessionID` y sesiones hijas).
3. `POST /api/session/{id}/prompt` con `{id: "msg_…", text: prompt + nota de que trabaja solo y debe terminar con un
   resumen}`.
4. Eventos → eventos de subagente envueltos (`{type:"subagent", toolId, event}`): texto del asistente, herramientas (nombre
   de `session.tool.input.started`), modelo (`route`), errores; la tarjeta es la de los subagentes (tipo `opencode`).
5. `permission.asked` → el diálogo de chimp (cola) con `⑂ opencode · <descripción>` y la vista previa (diff de `edit`,
   comando de `shell`); la respuesta vuelve con `POST …/permission/{per}/reply` (`once`/`reject` con mensaje). En bypass,
   como todo, "once".
6. Fin con `session.execution.succeeded|failed` (no `session.idle`); el texto final con `GET …/message?order=desc`.
   Resultado como `SubagentResult` (`toolUses`, modelo, ms, reason).
7. Esc → `POST …/interrupt` y reason `interrupted`. Tope de tiempo de la tarea (config `subagents.maxSteps` no aplica:
   tope de 30 min).
8. `/undo`: el árbol del proyecto se respalda antes y después de la tarea con el mismo mecanismo que bash (snapshots de
   árbol), dentro del punto de control abierto del padre. Después, la red de seguridad de git (`afterCommand`).

## 3. B — `chimp serve-api`

- Proceso aparte: `chimp serve-api [--port 4141] [--host 127.0.0.1]` (solo loopback). Carga la configuración, llaves,
  consentimientos y el ruteo; no carga el motor local salvo `--local` (expone `chimp/local`).
- Llave: `~/.config/chimp/api-key` (0600, generada la primera vez); `Authorization: Bearer <llave>` obligatorio.
- `GET /v1/models`: `chimp/auto` (cadena heavy), `chimp/fast`, `chimp/vision` (si hay) y `chimp/local` (con `--local`), con
  `context_length` reales.
- `POST /v1/chat/completions` (stream y no stream): traduce mensajes OpenAI (incl. `tool_calls`, `tool` results, imágenes
  `data:`) a la petición del ruteo de chimp; responde con chunks OpenAI: `delta.content`, `delta.reasoning_content`,
  `tool_calls` por pedazos, `finish_reason` siempre, `usage` al final; lee `max_completion_tokens`/`max_tokens`. Fallback
  entre proveedores solo antes del primer token; un fallo a medio stream corta con un evento de error y 503/429 si aún no
  empezó.
- Privacidad: nivel y consentimientos de la configuración; sin preguntas interactivas (un proveedor sin consentimiento
  guardado no se usa). Nunca reexpone Zen (no está entre los proveedores de chimp).
- Bucles: B rechaza peticiones con `X-Chimp-Depth` ≥ 1; esa cabecera la pone chimp en sus propias peticiones a modelos,
  así que solo cubre chimp → proveedor propio → serve-api. Un opencode lanzado por A NO la manda (revisión final SP9):
  el bucle A → B lo impiden el XDG privado del trabajador (no ve el `opencode.json` del usuario con `providers.chimp`;
  se vacía en cada arranque), la jaula que oculta `~/.config/chimp` y la llave, y que A solo acepta modelos `opencode/*`
  (rechaza `chimp/*`).
- `chimp --setup-opencode`: agrega a `~/.config/opencode/opencode.json` (2.x: `providers`, `package:
  "@opencode/ai/providers/openai-compatible"`, `settings.baseURL`, `models` con `capabilities` y `limit`) el proveedor
  `chimp` con la llave (respaldo antes; idempotente).
- `test/architecture.test.ts`: `Bun.serve` permitido también en el servidor de la API.

## 4. Pruebas
A: cliente contra un servidor falso de opencode (rutas y eventos del spike) — arranque, versión, espera de modelos, sesión,
prompt, eventos → tarjeta, permiso → diálogo → reply, fin, interrupt, apagado; integración opcional en vivo
(`CHIMP_LIVE=1`) con opencode real en la jaula. B: traducción ida y vuelta, streaming con tool_calls, auth, models,
errores, sin Zen, profundidad; en vivo: opencode 2.5.1 configurado con `chimp` contesta un prompt con herramienta.
