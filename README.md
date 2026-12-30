# fragua

Agente de código **local-first** con runtime propio de modelos (estilo Ollama) y
UI web. Cada dev con su IA, todos en la misma forja. Plan completo en
[`docs/PLAN.md`](docs/PLAN.md) y modo equipo en [`docs/TEAM-LAN.md`](docs/TEAM-LAN.md).

## Requisitos

- **Node ≥ 24** (usa `node:sqlite` y `fs.glob` nativos)
- Windows/macOS/Linux
- Para modelos locales: `llama-server` de llama.cpp y un GGUF (o descárgalo
  desde la UI)

## Arranque

```bash
npm install
npm run dev:server   # API en http://127.0.0.1:7317
npm run dev:web      # UI con recarga en http://127.0.0.1:5173
```

Abre `http://127.0.0.1:5173`.

Para usar el servidor solo (sirve la UI ya compilada, ideal para LAN):

```bash
npm run build:web    # genera apps/web/dist (no viene en git)
npm run dev:server   # http://<tu-IP-LAN>:7317
```

## Modo equipo (LAN)

El servidor escucha en `0.0.0.0:7317`, así que los demás se conectan desde el
navegador a `http://<IP-del-anfitrion>:7317` (la IP exacta se imprime al
arrancar). No hace falta instalar nada en sus máquinas.

- Sin usuarios, la app arranca en **modo local** (como siempre).
- El **primer usuario que se registra queda como owner** y activa la auth para
  todos (cookie `httpOnly` firmada con HMAC; el logout revoca el token).
- Cada usuario crea **proyectos** e invita por email a otros usuarios ya
  registrados, con rol `owner` · `admin` · `member`.
- **Historial privado y chats compartidos**: tus sesiones sin proyecto son
  privadas de tu cuenta. Los chats de un proyecto (tareas y planificación) se
  **comparten entre sus miembros**: todos ven y escriben en la misma sesión,
  ven los mensajes nuevos en unos segundos y comparten el modo Plan/Build.
  Solo el dueño de una sesión puede borrarla. Las conversaciones que ya
  existían antes de crear la primera cuenta pasan al owner (migración
  automática, sin pérdidas).
- **Miembros al día**: al añadirte a un proyecto, este y sus chats aparecen en
  tu sesión en unos segundos sin recargar. Si un chat compartido tiene una
  ejecución en curso, el compositor avisa y espera.
- **Adjuntar archivos al chat**: botón 📎 en el compositor. Los archivos se
  guardan en `<workspace>/.fragua/uploads/<sesión>/` (máx. 20 MB y 5 por
  mensaje; el `.fragua/` está en `.gitignore`). El modelo recibe un extracto
  inicial y la ruta para leer el resto con `read_file`/`bash`, así no revienta
  el contexto con datasets grandes.
- **PDFs**: se extrae su texto y se renderizan hasta 5 páginas a PNG. Con un
  modelo de texto responde sobre el contenido digital; con un modelo **VL**
  (visión) también puede leer escaneos, tablas e imágenes.
- **Mi IA**: cada usuario puede añadir su propio endpoint (llama-server en su
  PC, Ollama, LM Studio o la nube) y usarlo solo él. La inferencia ocurre en
  su hardware; el servidor mantiene el chat, las tools y el workspace.

Datos en `%APPDATA%\fragua` (`config.json`, `sessions.db`, `team.db`,
`auth.key`). Si vienes de la versión `codeAI`, la carpeta se migra sola la
primera vez.

### Variables de entorno

| Variable | Para qué | Antiguo alias |
|---|---|---|
| `FRAGUA_HOME` | directorio de datos/config | `CODEAI_HOME` |
| `FRAGUA_HOST` | interfaz de escucha (def. `0.0.0.0`) | `CODEAI_HOST` |
| `FRAGUA_WORKSPACE` | workspace del agente | `CODEAI_WORKSPACE` |
| `FRAGUA_MODEL` | modelo por defecto | `CODEAI_MODEL` |
| `FRAGUA_LLAMA_SERVER` | ruta a `llama-server` | `CODEAI_LLAMA_SERVER` |
| `FRAGUA_UPDATE_CHECK` | `off` desactiva la búsqueda de actualización de llama.cpp al iniciar | `CODEAI_UPDATE_CHECK` |
| `FRAGUA_LAN_IP` | IP que se publica en los endpoints de modelos locales; `off` publica solo en loopback | `CODEAI_LAN_IP` |

## Configuración

`%APPDATA%\fragua\config.json` (o `FRAGUA_HOME`):

```jsonc
{
  "defaultModel": "openai/gpt-4.1-mini",
  "workspace": "F:\\dev\\mi-proyecto",
  "autoApprove": false,
  "providers": [
    { "id": "openai", "kind": "openai", "baseURL": "https://api.openai.com/v1",
      "apiKeyEnv": "OPENAI_API_KEY", "models": ["gpt-4.1-mini", "gpt-4.1"] },
    { "id": "anthropic", "kind": "anthropic", "baseURL": "https://api.anthropic.com",
      "apiKeyEnv": "ANTHROPIC_API_KEY", "models": ["claude-sonnet-4-5"] },
    { "id": "ollama", "kind": "openai", "baseURL": "http://127.0.0.1:11434/v1",
      "apiKeyEnv": null, "models": ["qwen2.5-coder:7b"] }
  ],
  "local": {
    "llamaServerPath": "",
    "ngl": 99,
    "context": 8192,
    "helper": {
      "modelId": null,
      "context": 4096,
      "threads": 6,
      "port": 8124,
      "autostart": false
    }
  }
}
```

## Modelos locales

1. En la UI, abre **⚙ Modelos locales** y pulsa **Descargar llama.cpp**
   (elige `vulkan` si tienes una GTX 10xx; `auto` también elige Vulkan).
2. Descarga un GGUF del catálogo, o usa **Buscar…** en «Usar un modelo ya
   descargado» para elegir un `.gguf` (y su `mmproj` opcional) del equipo
   servidor, o pega la ruta a mano. Se usa en su sitio, no se copia. Enlaces a
   Hugging Face dentro del panel. La tarjeta muestra el porcentaje en vivo y
   permite **Cancelar**; al reanudar continúa desde el byte donde se quedó.
3. Pulsa **Cargar**. El modelo aparece como `local/<id>` y el agente lo usa
   como cualquier otro.

Al cargar un modelo local (principal o ayudante), Fragua detecta la IPv4 de
LAN del servidor (con `os.networkInterfaces()`, sin lanzar `ipconfig`/`ifconfig`;
prioriza redes privadas y evita adaptadores virtuales como WSL, Docker o
Hyper-V) y **publica el endpoint con esa IP**: `llama-server` escucha en
`0.0.0.0` y la tarjeta muestra `http://<IP-del-servidor>:<puerto>/v1`. Así otros
equipos de la LAN pueden usar ese endpoint (p. ej. en **Mi IA → Añadir
endpoint**). El propio servidor sigue llamando a `127.0.0.1` internamente. Si
la IP asignada cambia, recarga el modelo (o reinicia Fragua) para republicarlo.
Para forzar una IP: `FRAGUA_LAN_IP=192.168.1.50`; para no publicar en LAN:
`FRAGUA_LAN_IP=off` (solo loopback). El endpoint no lleva clave: úsalo solo en
una red privada de confianza y permite el puerto en el firewall solo para el
perfil privado.

Al iniciar el servidor se comprueba en segundo plano (si hay internet) si
existe una versión más nueva de `llama.cpp`; el estado queda en la tarjeta
**Principal (GPU)** con los botones **Buscar actualización** y **Actualizar a …**
(solo owner/admin). Sin conexión queda «sin conexión» sin afectar al arranque.
Para desactivarlo: `FRAGUA_UPDATE_CHECK=off`.

Al actualizar/instalar `llama.cpp` la tarjeta muestra la fase y una barra de
progreso (buscar release, descarga con MB y porcentaje, extracción y reinicio),
bloquea dobles clics con `409` y detiene principal/ayudante antes de extraer
(en Windows los archivos en uso no se pueden reemplazar) para recargarlos
después con el mismo modelo y configuración. El estado `llamaInstall` se expone
en `/api/info`, `/api/models` y por SSE (`llama_install`).

La tarjeta **Principal (GPU)** funciona como mini dashboard: estado en línea,
modelo, endpoint, contexto/`-ngl`, VRAM y temperatura/uso de GPU (`nvidia-smi`
si está disponible), uptime y PID. Al cargar un modelo el panel permanece
abierto con «Cargando …» y spinner; **Detener modelo** libera la VRAM o
cancela una carga en curso (queda `idle`), y **Parar servicio** detiene el
`llama-server` principal y el ayudante sin apagar Fragua. Solo owner/admin ve
los botones; los miembros siguen en modo lectura.

El catálogo incluye **Qwen3-VL 4B** (`Qwen/Qwen3-VL-4B-Instruct-GGUF`). Al
añadirlo descarga también su `mmproj`, arranca `llama-server --mmproj` y lo
marca como **visión**: sirve para adjuntar imágenes y PDFs escaneados sin
instalar Ollama ni LM Studio. Si prefieres un GGUF que ya tienes, pega la ruta
del modelo y la del `mmproj` en el mismo formulario. El panel avisa si falta el
`mmproj` y calcula la VRAM sumando ambos archivos.

Flujo verificado con un GGUF real: descarga del motor (39 MB Vulkan),
extracción, carga, chat y liberación de VRAM.

### Ayudante en RAM (F3.6)

En **Modelos locales** hay una segunda tarjeta, **Ayudante (RAM)**: carga otro
GGUF en CPU (`-ngl 0 --threads`, sin `mmproj`, puerto libre desde 8124) sin
quitar el modelo principal de la GPU. Por defecto contexto 4096, hilos = mitad
de los lógicos y `autostart` desactivado; se configura en `local.helper`.

Cuando está listo se publica como `helper/<id>` («Ayudante (RAM)», sin visión)
y el modelo principal puede consultarlo con la tool `ask_helper` (solo texto,
sin herramientas ni archivos). La tool se oculta si no hay ayudante o si la
sesión usa `helper/...`. La gestión (configurar, cargar, descargar, descargar
modelos, importar y borrar) es de **owner/admin** del servidor; los miembros
ven el panel en modo lectura y pueden usar los modelos ya cargados.

## Mi IA: un modelo por usuario

Para que un dev use su propia GPU sin quitarte la tuya, ejecuta el modelo en
**su** PC y añade el endpoint en Fragua (`🧠 Mi IA`). El servidor solo habla por
HTTP con ese endpoint; no instala nada allí.

En el PC que presta el modelo (ejemplo con Qwen3-VL 4B + visión):

```powershell
llama-server `
  -m Qwen3VL-4B-Instruct-Q4_K_M.gguf `
  --mmproj mmproj-Qwen3VL-4B-Instruct-Q8_0.gguf `
  -c 8192 -ngl 99 --jinja --host 0.0.0.0 --port 8123 --api-key "una-clave-larga"
```

1. Abre el puerto solo en la red privada (firewall de Windows: perfil privado).
2. En Fragua: **🧠 Mi IA → Añadir endpoint** →
   `http://<IP-del-cliente>:8123/v1`, la clave y el id del modelo.
3. Marca **visión** si cargaste un modelo VL con `--mmproj`: habilitará adjuntar
   imágenes y PDFs escaneados. Sin visión, los PDFs se leen por su texto.
4. El modelo aparece como `mine/<provider>/<modelo>` y **solo lo ve su dueño**.

La API key se guarda cifrada (AES-256-GCM con una clave derivada de
`auth.key`) y nunca se devuelve al navegador. Si el PC del modelo está apagado,
solo fallan los chats de su dueño, con un error legible.

## Estructura

```
packages/core      motor: loop, tools, permisos, sesiones, proveedores
packages/runtime   catálogo, descarga HF, supervisor de llama-server
apps/server        API REST + SSE
apps/web           UI React
scripts/           init-config, smokes
```

## Scripts

```bash
npm run init         # crea %APPDATA%\fragua\config.json
npm run typecheck    # TS en los 4 paquetes
npm run smoke         # tools: read/write/edit/glob/grep/bash + path jail
npm run smoke:runtime # catálogo, args de llama-server, mmproj, store y runtime dual
npm run smoke:helper  # ayudante en RAM: API, permisos, SSE, helper/<id> y ask_helper
npm run smoke:models  # actualización de llama.cpp (progreso/SSE/reinicio), buscador de GGUF y parar servicio
npm run smoke:agent   # loop del agente, plan/build, AGENTS.md y aprobaciones (LLM simulado)
npm run smoke:security # auth/roles, CORS, rate-limit, scrub de credenciales, WAL y errores UI
npm run smoke:api     # API + SSE + persistencia + AGENTS.md + Mi IA + PDF/visión de punta a punta
npm run smoke:f5      # Circuit Breaker (2 intentos + frontier + SKILL.md), auditoría, --parallel y cola justa
npm run check        # todo lo anterior
npm run build:web    # UI estática; el server la sirve en :7317
```

## Estado

| Hito | Estado |
|---|---|
| M0 · monorepo + capa de modelos | ✅ |
| M1 · runtime propio (catálogo, descarga, supervisor, probe) | ✅ probado con GGUF real |
| M1b · import safetensors → GGUF | ⏳ pendiente (pack Python opcional) |
| M2 · motor + tools + plan/build | ✅ |
| M3 · UI web | ✅ |
| M4 · repo map + git + evals | ⏳ |
| M5 · empaquetado Tauri | ⏳ |
| F1 · equipo en LAN (auth, proyectos y miembros) | ✅ |
| F1b · sesiones por usuario + adjuntos en el chat | ✅ |
| F3 · Mi IA por usuario + visión + PDFs | ✅ |
| F3.4 · VL local (Qwen3-VL + `mmproj` en el runtime) | ✅ |
| F3.6 · Cargador dual + ayudante en RAM (`ask_helper`) | ✅ |
| F3.7 · Actualización de llama.cpp al iniciar + buscador de GGUF | ✅ |
| F3.8 · Progreso de actualización + dashboard + detener/parar servicio | ✅ |
| F3.9 · Chat compartido por proyecto (miembros ven y escriben en la misma sesión) | ✅ |
| F3.10 · Endpoint de modelos locales publicado con la IP de LAN detectada | ✅ |
| F4 · Fundaciones y seguridad (scrub de credenciales, WAL, `AGENTS.md`, rutas modulares, errores UI) | ✅ |
| F5 · Circuit Breaker (2 intentos locales + frontier + `SKILL.md`), auditoría y cola justa (`--parallel`) | ✅ |

## Notas

- Los tests usan un LLM simulado; no requieren claves ni GPU.
- El workspace por defecto es el directorio desde el que arranca el server.
- El `run_bash` no está enjaulado: ejecuta en el workspace pero con los permisos
  del usuario. Requiere aprobación en modo build. Su entorno no hereda
  credenciales (`OPENAI_API_KEY`, `AWS_*`, `DATABASE_URL`, tokens, …).
- **`AGENTS.md`**: se descubren instrucciones en `<FRAGUA_HOME>/AGENTS.md`
  (global), desde la raíz git hasta el workspace y en subdirectorios del
  workspace (hasta profundidad 2, sin `node_modules` ni carpetas ocultas).
  Límites: 16 KiB por archivo y 24 000 caracteres en total. Se inyectan en el
  prompt del agente, pero no pueden desactivar el modo plan/build, los permisos
  ni las restricciones de seguridad.
- Las bases SQLite (`sessions.db`, `team.db`) usan **WAL** con
  `busy_timeout = 5000` para lecturas y escrituras concurrentes.
- La UI distingue servidor apagado/fuera de LAN, sesión caducada, permisos,
  límites y errores del servidor en lugar de mostrar `Failed to fetch`.
- **Circuit Breaker (F5)**: con un modelo local y comandos de verificación
  (`verify` o `checks` de `fragua.project.json`), el agente tiene hasta 2
  intentos locales con lint/tipos/tests determinísticos; si ambos fallan,
  escala una sola vez al modelo frontier (`escalation.model`) con
  micro-especificación, diff, stacktrace y versiones. El resultado queda en
  `llm_routing_events` y, si el frontier resuelve, la solución se guarda como
  `SKILL.md` en `<FRAGUA_HOME>/skills/`. El servidor encola peticiones por
  carril (`local`, `helper`, `external`) con límites visibles; `local.parallel`
  (`--parallel` de llama-server) no duplica los pesos, pero cada ranura añade
  KV/buffers y se valida contra el presupuesto de VRAM al cargar.

## Licencia

[MIT](LICENSE) © 2026 fallegri
