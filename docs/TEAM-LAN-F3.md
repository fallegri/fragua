# F3 — Visión y «Mi IA» por usuario

> Objetivo: que **cada usuario trabaje con su propio modelo** (en su PC o en la
> nube) mientras el servidor central mantiene el workspace, las sesiones
> privadas y las tools. Caso guía: el owner usa Qwen2.5-Coder 7B en el
> servidor; el dev de frontend usa Qwen3-VL 4B en su portátil, con su GPU, y
> ambos comparten proyecto y workspace. Los PDFs (incluidos escaneos) se
> pueden leer con el modelo que tenga visión.

## 1. Decisión de arquitectura

- El **loop del agente y las tools siguen en el servidor**: necesitan el
  workspace, los permisos y la aprobación.
- El **modelo puede vivir en otra máquina**. El servidor solo necesita un
  endpoint compatible con OpenAI:
  - `POST /v1/chat/completions` con streaming SSE,
  - visión por `image_url` con data URL base64,
  - tool calling (llama-server con `--jinja`).
- **v1: URL directa en la LAN** (`http://<ip-del-cliente>:8123/v1`), con
  `--host 0.0.0.0 --api-key <secreto>`. Simple: en el cliente solo hace falta
  llama.cpp, no otra app.
- **v2 (F5): companion** con WebSocket saliente, para no abrir puertos y
  sobrevivir a IPs dinámicas. El diseño de datos lo deja preparado, pero no es
  necesario para F3.

Consecuencias que hay que asumir:

- Si el dueño de un modelo apaga su PC, **solo sus chats** fallan; el resto
  sigue con sus modelos. El error debe decirlo claro («tu IA no responde»).
- El modelo del cliente **solo infiere**: no ve archivos directamente. Todo lo
  que necesite leer pasa por las tools del servidor.
- El **workspace sigue compartido**; el aislamiento por worktrees es F2.
- Una sola GPU por máquina: cargar el VL descarga el Coder en esa máquina. Si
  el Coder está en el servidor y el VL en el portátil, **no compiten**.

## 2. Datos

Tabla nueva en `team.db`:

```sql
CREATE TABLE user_providers (
  id          TEXT PRIMARY KEY,
  user_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  label       TEXT NOT NULL,
  kind        TEXT NOT NULL,              -- openai | anthropic
  base_url    TEXT NOT NULL,
  models      TEXT NOT NULL,              -- JSON: [{ id, label, vision, context }]
  api_key_enc TEXT,                       -- AES-256-GCM (clave derivada de auth.key)
  created     TEXT NOT NULL,
  updated     TEXT NOT NULL
);
```

- La clave se cifra con AES-256-GCM y una clave derivada de `auth.key`
  (`scrypt` o HKDF). Nunca se devuelve al frontend; solo `hasKey`.
- Para endpoints locales sin clave se permite `api_key_enc = NULL`.

## 3. Refs y resolución

| Ref | Infiere en | Visibilidad |
|---|---|---|
| `openai/gpt-4.1-mini` | proveedor global del servidor | todos |
| `local/qwen2.5-coder-7b-q4` | `llama-server` del servidor | todos |
| `mine/<slug>/<modelo>` | provider personal del usuario | solo su dueño |

- `GET /api/models` devuelve globales + los del usuario, con
  `scope: "global" | "mine"`, `vision: boolean` y `online` si se pudo sondear.
- `resolve(ref, userId)`:
  - `mine/*` → busca solo en `user_providers` de ese usuario; si no existe,
    error claro (nunca cae a un provider global con el mismo nombre).
  - resto → registry global como hoy.
- Las sesiones ya guardan el `model`; al abrir una sesión cuyo provider fue
  borrado, la UI avisa y deja elegir otro, sin perder el historial.
- Un provider personal **no se comparte** en v1. Compartir GPU («presta tu
  modelo al equipo») queda como extensión con un flag `shared`, fuera de F3.

## 4. Visión y PDF

### 4.1 Mensajes

- `ChatAttachment` gana `kind: "text" | "image" | "pdf"`, `mime`, `pages` e
  `images` (páginas renderizadas).

### 4.2 Capacidad

- Cada modelo declara `vision: true|false`: los de «Mi IA» con un checkbox y los
  locales cuando el runtime carga un `mmproj` (Qwen3-VL ya viene así).
- La UI muestra «· visión» en el selector de modelos.
- Si el modelo no tiene visión, las imágenes y PDFs escaneados se rechazan con
  un mensaje claro; los PDFs digitales se responden con su texto.
- Qué se envía al modelo: OpenAI usa `content` con partes `text` + `image_url`
  (data URL base64); Anthropic usa bloques `image` base64. Los archivos siguen
  en `<workspace>/.fragua/uploads/<sesión>/` y se validan igual que antes.

### 4.3 Subida de PDF

1. **Texto**: `unpdf` extrae la capa de texto, se guarda `nombre.pdf.txt` y se
   genera el preview actual (8 KB / 60 líneas).
2. **Imágenes**: `pdfjs-dist` + `@napi-rs/canvas` renderizan hasta **5
   páginas** a PNG de **1280 px** al subir el archivo (una sola vez). Solo se
   envían al modelo si declara visión.
3. El chip muestra `factura.pdf · 12 pág.`; las imágenes y el texto se guardan
   en `.fragua/uploads/<sesión>/` junto a un `.meta.json`.
4. Si no hay texto y el modelo no tiene visión: error explícito («este PDF es
   un escaneo; elige un modelo con visión»). Nunca fingir que se leyó.

Límites: 20 MB por archivo, 5 páginas por PDF, 5 adjuntos por mensaje, preview
de 8 KB. El texto completo queda en `.fragua/uploads/` para `read_file`.

## 5. Fases

| Fase | Contenido | Estado |
|---|---|---|
| **F3.1** | Providers por usuario: tabla, cifrado, CRUD `/api/me/providers`, registry por usuario, selector «Mi IA» en la UI | ✅ |
| **F3.2** | Imágenes en el chat: `kind: image`, content parts en ambos providers, badge de visión, envío desde la UI | ✅ |
| **F3.3** | PDF: extracción de texto (`unpdf`) + render de páginas (`pdfjs-dist` + canvas), decisión por capacidad | ✅ |
| **F3.4** | `mmproj` en el runtime del servidor: Qwen3-VL desde el catálogo, visión local y descarga conjunta modelo + proyector | ✅ |
| **F3.5** | Companion WebSocket (F5): sin puertos abiertos, IPs dinámicas | ⏳ |
| **F3.6** | Cargador dual: modelo principal en GPU + ayudante en RAM/CPU (`-ngl 0 --threads`), `helper/<id>` y tool `ask_helper` | ✅ |
| **F3.7** | Comprobación de actualización de llama.cpp al iniciar (con aviso y botón) y buscador de GGUF/`mmproj` en el equipo servidor | ✅ |
| **F3.8** | Progreso visible al actualizar llama.cpp + mini dashboard de carga/estado + botones Detener modelo / Parar servicio | ✅ |

Orden recomendado: **F3.1 → F3.2 → F3.3 → F3.4**. Así el dev de frontend puede
probar su Qwen3-VL en su PC en cuanto termine F3.2, F3.3 añade los PDFs
escaneados y F3.4 permite cargar el mismo VL en el servidor sin otra app.

## 6. Puesta en marcha en el PC del cliente

Descargar del repo `Qwen/Qwen3-VL-4B-Instruct-GGUF`:

- `Qwen3VL-4B-Instruct-Q4_K_M.gguf` (~2,33 GB)
- `mmproj-Qwen3VL-4B-Instruct-Q8_0.gguf` (~0,43 GB)

Arrancar (build reciente de llama.cpp con soporte Qwen3-VL):

```powershell
llama-server `
  -m Qwen3VL-4B-Instruct-Q4_K_M.gguf `
  --mmproj mmproj-Qwen3VL-4B-Instruct-Q8_0.gguf `
  -c 8192 -ngl 99 --jinja `
  --host 0.0.0.0 --port 8123 --api-key "una-clave-larga"
```

Abrir el puerto solo en red privada:

```powershell
New-NetFirewallRule -DisplayName "fragua modelo 8123" `
  -Direction Inbound -Protocol TCP -LocalPort 8123 -Action Allow -Profile Private
```

Comprobar desde el servidor:

```powershell
Test-NetConnection <ip-del-cliente> -Port 8123
```

En Fragua: **Mi IA → Añadir endpoint** → `http://<ip-del-cliente>:8123/v1`,
clave, y marcar el modelo como «visión». El modelo aparecerá como
`mine/<slug>/Qwen3VL-4B-Instruct`.

### Alternativa F3.4: VL en el servidor, sin otra app

Si el modelo va a vivir en la máquina del servidor, ya no hace falta arrancarlo
a mano: **⚙ Modelos locales → Qwen3-VL 4B → Descargar**. Fragua baja el GGUF y
el `mmproj`, arranca `llama-server --model … --mmproj … --jinja` y publica el
modelo como `local/qwen3-vl-4b-q4` con visión. Para un GGUF ya descargado, usa
**Buscar…** (explorador del equipo servidor) o pega la ruta del modelo y del
`mmproj` en «Usar un modelo ya descargado».

### F3.6: cargador dual y ayudante en RAM

El servidor puede mantener **dos** `llama-server` independientes:

- **Principal (GPU)**: el flujo de siempre, `local/<id>`, con `-ngl 99` (o el
  configurado), `--jinja` y `mmproj` si el modelo tiene visión.
- **Ayudante (RAM/CPU)**: segundo supervisor con `-ngl 0 --threads <mitad de
  lógicos>`, contexto 4096 por defecto, puerto libre desde 8124, sin `mmproj`
  ni *probe* de tools. Solo se publica como `helper/<id>` («Ayudante (RAM)»,
  sin visión) cuando está `ready`, y desaparece al descargarlo.

Gestión (owner/admin del servidor; los miembros ven el panel en modo lectura y
pueden **usar** los modelos ya cargados):

- `PUT /api/models/helper/config`: `modelId`, `context` (512..131072),
  `threads` (1..cores lógicos), `port` (1024..65535), `autostart` (por defecto
  `false`). Persiste en `config.json` → `local.helper`.
- `POST /api/models/helper/load` y `POST /api/models/helper/unload`.
- `GET /api/info` y `GET /api/models` exponen `helper` y `helperConfig`.
- SSE: `helper_status` y `helper_log` (sin romper `status`/`model`/`log`).
- La carga y descarga de modelos (`/api/models/*`) está reservada a
  owner/admin; `/api/config` sigue siendo solo del owner.

La herramienta no mutante `ask_helper` solo se ofrece al modelo principal
cuando el ayudante está `ready` y la sesión **no** usa `helper/...`. El modelo
principal decide si la llama; no es un router oculto ni un fallback. La llamada
va al endpoint del ayudante **sin tools, archivos ni visión** y devuelve solo
texto. En tareas de proyecto, `defaultTaskScope()` incluye `ask_helper` como
una tool más (sin `run_bash`).

Defaults aprobados: cualquier GGUF instalado, contexto 4096, hilos = mitad de
los lógicos, puerto libre desde 8124, sin `mmproj`, `autostart` desactivado.
El apagado del servidor descarga ambos runtimes (`runtime.unloadAll()`).

### F3.7: actualización de llama.cpp y buscador de GGUF

- **Comprobación al iniciar**: al arrancar el servidor se consulta en segundo
  plano (timeout corto, sin bloquear) el último release de llama.cpp compatible
  con SO/arquitectura y se compara con el build detectado en la ruta
  (`bin/<tag>-<backend>/`). Sin internet queda `offline`; nunca rompe el
  arranque. Se desactiva con `FRAGUA_UPDATE_CHECK=off`.
- **Estado y acciones**: `llamaUpdate` (`idle`, `checking`, `up-to-date`,
  `available`, `not-installed`, `unknown`, `offline`, `error`) se expone en
  `/api/info` y `/api/models` y por SSE (`llama_update`). `POST
  /api/models/binary/check-update` fuerza la comprobación (owner/admin); tras
  instalar/actualizar llama.cpp se vuelve a comprobar. En la tarjeta
  **Principal (GPU)** se muestra el estado y los botones «Buscar actualización»
  y «Actualizar a …» (los miembros solo ven el estado).
- **Buscador**: `GET /api/models/browse?path=…` (owner/admin) lista unidades,
  accesos rápidos (Inicio, Descargas, Escritorio, Documentos, Modelos de
  Fragua, LM Studio, Workspace), carpetas y archivos `.gguf` con tamaño (máx.
  500 entradas con aviso de truncado). Solo devuelve metadatos; no lee el
  contenido. En «Usar un modelo ya descargado», **Buscar…** abre un modal para
  elegir el GGUF y, en otro campo, el `mmproj`; el archivo se sigue usando en
  su sitio.

### F3.8: progreso de actualización, dashboard y parar servicio

- **Progreso de llama.cpp**: `installLlamaServer()` acepta `onProgress` y
  `beforeExtract`; reporta `resolving`, `downloading` (bytes/total, también
  para el runtime CUDA), `extracting` y `done`. El servidor mantiene
  `llamaInstall` (`idle`, `resolving`, `downloading`, `extracting`,
  `restarting`, `done`, `error`) con versión, backend, asset, progreso, error
  y resultado del reinicio; se expone en `/api/info`, `/api/models` y por SSE
  (`llama_install`). `POST /api/models/binary/install` devuelve `409` si ya
  hay una instalación en curso. Antes de extraer se detienen principal y
  ayudante (archivos bloqueados en Windows) y se recargan al terminar con el
  mismo modelo/configuración; si falla la extracción se intenta restaurarlos.
  `POST /api/models/:id/load` devuelve `409` si hay carga o instalación en
  curso. En la UI: barra, texto de fase, spinner, botones deshabilitados,
  aviso final de éxito/error y chip de actualización en el topbar.
- **Carga y dashboard**: `RuntimeStatus` añade `pid`, `startedAt`, `context`,
  `ngl`, `threads`, `modelLabel` y `modelFile`; el supervisor notifica cambios
  en vivo (`onStatus`). Al cargar un modelo el panel permanece abierto con
  «Cargando `<modelo>` en GPU/RAM…» y spinner/tiempo; el topbar muestra
  `GPU: cargando…` / `RAM: cargando…`. La tarjeta **Principal (GPU)** tiene un
  mini dashboard 2×2: **Modelo**, **Contexto** (`-ngl`), **VRAM** (uso/total,
  GPU y temperatura vía `GET /api/gpu` cacheado, o VRAM detectada como
  fallback) y **Uptime/PID**.
- **Detener / parar**: **Detener modelo** (o «Cancelar carga» si está
  cargando) libera solo el principal; cancelar durante `loading` deja `idle`
  (no `error`). **Parar servicio** nuevo `POST /api/models/stop` (owner/admin)
  descarga principal y ayudante (`unloadAll`) sin apagar Fragua. Ambos botones
  quedan ocultos para miembros; `GET /api/gpu` es solo lectura.

### Tamaño según GPU del cliente

| VRAM | Modelo recomendado | Contexto |
|---|---|---|
| 8 GB | Qwen3-VL-4B Q4_K_M + mmproj Q8 (~2,8 GB) | 8k |
| 12–16 GB | Qwen3-VL-8B Q4_K_M + mmproj F16 (~5,8 GB) | 8k–16k |
| 24 GB+ | Qwen3-VL-8B Q8 o 30B-A3B | 16k+ |

## 7. Seguridad y límites

- El endpoint del cliente queda accesible en la LAN: **usar `--api-key`** y,
  si se puede, limitar el firewall a la IP del servidor.
- Sin TLS: LAN de confianza, como el resto de Fragua.
- Las API keys personales se guardan cifradas y no salen del servidor.
- El registro sigue abierto en F1; un usuario con cuenta puede añadir su
  provider, pero no ver ni usar los de otro.
- No hay cuota por usuario: un provider lento bloquea solo su sesión.

## 8. Criterios de aceptación

- [x] Alice añade su endpoint LAN; Bob no lo ve en `/api/models` ni puede usarlo
      por ref (`mine/...` → 403/404).
- [x] Alice elige su modelo y chatea; la inferencia ocurre en su PC (se ve en
      el log de su `llama-server`).
- [x] Si el endpoint de Alice está apagado, el error es legible y Bob no se ve
      afectado.
- [x] Un PNG adjunto llega a Qwen3-VL y el modelo lo describe.
- [x] Un PDF digital se responde con su texto sin usar visión.
- [x] Un PDF escaneado se envía como imágenes al modelo con visión (máx. 5
      páginas) y se avisa si el modelo no tiene visión.
- [x] `npm run typecheck`, `smoke:api` y `build:web` en verde; smoke nuevo con
      dos usuarios y un endpoint simulado.
- [x] El catálogo local descarga Qwen3-VL + `mmproj`, lo carga con `--mmproj` y
      lo expone como `local/qwen3-vl-4b-q4` con visión; si falta el proyector,
      el modelo no se marca como listo y la carga da un error claro.
- [x] F3.6: dual loader con defaults del ayudante (4096, mitad de hilos, 8124,
      sin `mmproj`, `autostart` off); `helper/<id>` sin visión solo en `ready`;
      `ask_helper` visible solo con ayudante listo y oculto en sesiones
      `helper/...`; permisos owner/admin y panel en modo lectura para miembros;
      SSE `helper_status`/`helper_log`; apagado dual. Verificado con
      `smoke:runtime` y `smoke:helper` (supervisor falso, sin binario real).
- [x] F3.7: build detectado desde la ruta; chequeo con fetch simulado
      (disponible, al día, offline, error HTTP, desconocido, no instalado);
      `/api/info` y `/api/models` exponen `llamaUpdate`; SSE `llama_update`;
      permisos owner/admin en `check-update` y `browse`; explorador lista
      carpetas y `.gguf` con tamaño y rechaza rutas inexistentes. Verificado
      con `smoke:models` y `smoke:security`; `check` y `build:web` en verde.
- [x] F3.8: `installLlama` simulado reporta fases/progreso por SSE, `409` en
      instalación/carga concurrente, se detienen y recargan principal y ayudante
      con el mismo modelo/configuración, `llamaInstall` en `/api/info` y
      `/api/models`; cancelar una carga deja `idle` y expone `pid`/contexto/
      y `startedAt`; `POST /api/models/stop` (owner/admin) deja ambos `idle`;
      `GET /api/gpu` responde a miembros. Verificado con `smoke:runtime`,
      `smoke:models`, `smoke:security`, `check` y `build:web` en verde.

## 8b. Implementación (estado)

Archivos principales:

- `packages/core/src/user-providers.ts`: tabla `user_providers`, cifrado
  AES-256-GCM, refs `mine/<provider>/<modelo>`, construcción del provider.
- `packages/core/src/attachments.ts`: `kind: text | image | pdf`, extracto,
  imágenes de PDF y lectura base64 con cache.
- `packages/core/src/provider/openai.ts` / `anthropic.ts`: content parts con
  `image_url` / `image` solo si el modelo declara visión.
- `apps/server/src/pdf.ts`: texto con `unpdf` y render de páginas con
  `pdfjs-dist` + `@napi-rs/canvas`.
- `apps/server/src/routes.ts`: CRUD `/api/me/providers`, `/test`, subida con
  metadatos (`<archivo>.meta.json`) y validación de visión.
- `apps/web/src/components/MyAIPanel.tsx`: alta/edición de endpoints y flag
  «visión».
- `packages/runtime/src/catalog.ts`: entrada `qwen3-vl-4b-q4` y detección del
  `mmproj-*.gguf` del repo.
- `packages/runtime/src/store.ts`: `mmprojFile()`; «descargado» exige modelo y
  proyector completos.
- `packages/runtime/src/manager.ts`: descarga y valida los dos GGUF, y el
  import acepta una ruta de `mmproj`.
- `packages/runtime/src/supervisor.ts`: `buildLlamaArgs()` añade `--mmproj` y
  falla con mensaje claro si falta.
- `apps/server/src/state.ts`: el provider `local` se registra con `vision`
  cuando el runtime está listo.
- F3.6:
  - `packages/runtime/src/supervisor.ts`: `--threads`, `LlamaLoadOptions`
    (`ngl`, `context`, `threads`, `includeMmproj`, `port`).
  - `packages/runtime/src/manager.ts`: `helperSupervisor`, `helperStatus()`,
    `loadHelper()`, `unloadHelper()`, `unloadAll()`, eventos
    `helper_status`/`helper_log`.
  - `packages/core/src/config.ts`: `HelperConfig`, `defaultHelperConfig()`,
    `normalizeHelperConfig()` y merge de `local.helper`.
  - `packages/core/src/tools/helper.ts`: tool `ask_helper` (no mutante,
    timeout 120 s, solo texto, `max_tokens: 1024`).
  - `packages/core/src/provider/index.ts`: `Registry.add()` acepta `label`.
  - `apps/server/src/routes.ts`: endpoints helper, permisos owner/admin,
    publicación `helper/<id>`, filtrado de `ask_helper` en chat y limpieza de
    `local.helper.modelId` al borrar el modelo.
  - `apps/server/src/state.ts` / `index.ts`: runtime dual, registro
    `helper/<id>`, tools, config y apagado con `unloadAll()`.
  - `apps/web/src/App.tsx`, `ModelsPanel.tsx`, `types.ts`, `api.ts`,
    `styles.css`: dos tarjetas (Principal GPU / Ayudante RAM), formulario de
    configuración, chips `GPU: …` / `RAM: …`, grupo «Ayudante (RAM)» y panel en
    modo lectura para miembros.
  - `scripts/smoke-runtime.ts`, `scripts/smoke-helper.ts`: argumentos, config
    dual, supervisor falso, API, permisos, persistencia, SSE, registro
    `helper/<id>` y tool `ask_helper`.
  - F3.7:
    - `packages/runtime/src/binary.ts`: `buildFromBinaryPath()`,
      `isNewerLlamaBuild()`, `checkLlamaUpdate()` y `fetch` inyectable en
      `findRelease()`/`installLlamaServer()`.
    - `packages/runtime/src/manager.ts`: `RuntimeEvent` incluye `llama_update`
      y `resolveBinary()`.
    - `apps/server/src/state.ts` / `index.ts`: `llamaUpdate`,
      `checkLlamaUpdate()` deduplicado, aviso al iniciar (salvo
      `FRAGUA_UPDATE_CHECK=off`).
    - `apps/server/src/model-browser.ts` y `routes.ts`:
      `GET /api/models/browse`, `POST /api/models/binary/check-update`,
      `llamaUpdate` en `/api/info` y `/api/models`.
    - `apps/web/src/components/ModelBrowser.tsx`, `ModelsPanel.tsx`, `App.tsx`,
      `api.ts`, `types.ts`, `styles.css`: aviso/botones de actualización y
      modal de búsqueda de GGUF/`mmproj`.
    - `scripts/smoke-models.ts`, `scripts/smoke-security.ts`: cobertura nueva.
  - F3.8:
    - `packages/runtime/src/binary.ts`: `LlamaInstallProgress`,
      `LlamaInstallState`, `onProgress`/`beforeExtract` en
      `installLlamaServer()`.
    - `packages/runtime/src/supervisor.ts`: metadatos de carga (`pid`,
      `startedAt`, `context`, `ngl`, `threads`, `modelLabel`, `modelFile`) y
      `onStatus`.
    - `packages/runtime/src/manager.ts`: eventos de estado en vivo, cancelación
      de carga principal a `idle`, `createSupervisor` para pruebas y evento
      `llama_install`.
    - `packages/runtime/src/hardware.ts`: `readGpuUsage()` (`nvidia-smi`).
    - `apps/server/src/state.ts`: `llamaInstall`, `startInstall()`,
      `installLlama` inyectable, parada/reinicio de modelos en la instalación.
    - `apps/server/src/routes.ts`: `llamaInstall` en `/api/info` y
      `/api/models`, `409` en instalación/carga concurrente, `POST
      /api/models/stop`, `GET /api/gpu` cacheado.
    - `apps/web/src/components/ModelsPanel.tsx`, `App.tsx`, `api.ts`,
      `types.ts`, `styles.css`: barra de progreso, dashboard 2×2, avisos de
      carga, chips del topbar y botones Detener modelo / Parar servicio.
    - `scripts/smoke-runtime.ts`, `scripts/smoke-models.ts`,
      `scripts/smoke-security.ts`: cobertura nueva.

  - F3.9 (chat compartido por proyecto):
    - `apps/server/src/routes.ts`: los miembros de un proyecto pueden leer,
      escribir (`POST /api/sessions/:id/chat`), adjuntar, cambiar modo/modelo
      (`PATCH`) y aprobar/cancelar runs en las sesiones con `projectId` del
      proyecto; borrar sigue reservado al dueño. `GET /api/sessions/:id`
      devuelve `running`.
    - `apps/web/src/App.tsx`: refresco periódico de proyectos/sesiones y de la
      sesión compartida abierta (mensajes y ejecución en curso), selector de
      modelo válido para cada miembro, aviso de «compartido» y bloqueo del
      envío mientras otro miembro ejecuta.
    - `apps/web/src/components/Sidebar.tsx`: marca de chat compartido y botón
      de borrar solo en sesiones propias.
    - `scripts/smoke-projects.ts`: miembro escribe/lee/adjunta en el chat del
      owner, no borra su tarea; no miembro y chats privados siguen aislados.

  - F3.10 (endpoint LAN de modelos locales):
    - `packages/runtime/src/network.ts`: detección de la IPv4 de LAN con
      `os.networkInterfaces()` (prioriza RFC 1918 físicas y evita interfaces
      virtuales), override `FRAGUA_LAN_IP`/`CODEAI_LAN_IP` y `off` para
      desactivar; `endpointForPort()` separa `baseURL` publicado (IP LAN,
      `--host 0.0.0.0`) de `localURL` interno (`127.0.0.1`).
    - `packages/runtime/src/supervisor.ts`: `llama-server` escucha en `0.0.0.0`
      cuando hay IP de LAN, publica `http://<IP>:<puerto>/v1` en `baseURL` y
      guarda `http://127.0.0.1:<puerto>/v1` en `localURL`; el puerto libre se
      comprueba en la misma interfaz de escucha.
    - `apps/server/src/state.ts`, `packages/core/src/tools/helper.ts`,
      `packages/runtime/src/manager.ts`: el registro global y la tool
      `ask_helper` usan `localURL` (loopback) para las llamadas internas del
      servidor; la UI muestra `baseURL` con la IP de LAN.
    - `scripts/smoke-runtime.ts` y `scripts/smoke-helper.ts`: pruebas de
      detección de IP, override/off, endpoint publicado vs loopback y uso de
      `localURL` por el servidor.

Notas de comportamiento:

- El PDF se procesa **una vez al subirlo**: texto en `<archivo>.pdf.txt`,
  páginas en `<archivo>.pdf.pN.png` y metadatos en `<archivo>.meta.json`.
- El chat no reanaliza el PDF; solo lee los metadatos y decide texto/imágenes.
- Si el modelo es de texto y el PDF tiene capa de texto, se usa el extracto y
  el `.txt` completo queda disponible para `read_file` (sin visión).
- `@napi-rs/canvas` es binario nativo: en instalaciones sin binario para la
  plataforma, el PDF digital sigue funcionando y el escaneo devuelve un error
  claro.


## 9. Fuera de alcance (F3)

- Worktrees por usuario y merge requests (F2).
- Compartir un modelo entre usuarios o prestar GPU.
- OCR dedicado (Tesseract) para escaneos sin modelo de visión.
- TLS, cuotas y auditoría por usuario.
- Descargar modelos en el PC del cliente desde la UI: los gestiona el usuario
  con llama.cpp; Fragua solo consume el endpoint. (En el servidor sí se
  descargan desde el panel, incluido el `mmproj`.)
