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
modelo como `local/qwen3-vl-4b-q4` con visión. Para un GGUF ya descargado, pega
la ruta del modelo y del `mmproj` en «Usar un modelo ya descargado».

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
