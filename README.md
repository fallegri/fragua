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
- **El historial es privado**: cada cuenta ve solo sus sesiones. Las
  conversaciones que ya existían antes de crear la primera cuenta pasan al
  owner (migración automática, sin pérdidas).
- **Adjuntar archivos al chat**: botón 📎 en el compositor. Los archivos se
  guardan en `<workspace>/.fragua/uploads/<sesión>/` (máx. 20 MB y 5 por
  mensaje para texto/CSV/JSON/código; el `.fragua/` está en `.gitignore`). El
  modelo recibe un extracto inicial y la ruta para leer el resto con
  `read_file`/`bash`, así no revienta el contexto con datasets grandes.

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
    "context": 8192
  }
}
```

## Modelos locales

1. En la UI, abre **⚙ Modelos locales** y pulsa **Descargar llama.cpp**
   (elige `vulkan` si tienes una GTX 10xx; `auto` también elige Vulkan).
2. Descarga un GGUF del catálogo, o pega la ruta de uno que ya tengas
   (se usa en su sitio, no se copia). Enlaces a Hugging Face dentro del panel.
3. Pulsa **Cargar**. El modelo aparece como `local/<id>` y el agente lo usa
   como cualquier otro.

Flujo verificado con un GGUF real: descarga del motor (39 MB Vulkan),
extracción, carga, chat y liberación de VRAM.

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
npm run smoke        # tools: read/write/edit/glob/grep/bash + path jail
npm run smoke:agent  # loop del agente, plan/build y aprobaciones (LLM simulado)
npm run smoke:api    # API + SSE + persistencia de punta a punta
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

## Notas

- Los tests usan un LLM simulado; no requieren claves ni GPU.
- El workspace por defecto es el directorio desde el que arranca el server.
- El `run_bash` no está enjaulado: ejecuta en el workspace pero con los permisos
  del usuario. Requiere aprobación en modo build.

## Licencia

[MIT](LICENSE) © 2026 fallegri
